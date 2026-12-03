// host-core/browser-setup-protocol.js
// Shared validation for the authenticated owner browserControl and googleSetupControl RPCs.

import { assertId, messageError } from './message-protocol.js';
import { GOOGLE_SERVICE_CHOICES } from '../center-contract/google-workspace.js';
import { normalizeNativeBrowserControl } from './bot-browser/native-control.js';
import {
  BROWSER_CONTROL_ACTIONS,
  BROWSER_ERROR_CODES as RAW_BROWSER_ERROR_CODES,
  BROWSER_MAX_FRAME_BASE64_BYTES,
  normalizeControlInput,
  safeBrowserError,
} from './bot-browser/protocol.js';
export { BROWSER_CONTROL_ACTIONS };

// Domain-specific error codes added to CONTROL_ERROR_CODES / LOCAL_DOMAIN_CODES.
export const BROWSER_ERROR_CODES = Object.freeze(
  RAW_BROWSER_ERROR_CODES.filter((code) => code.startsWith('BROWSER_')),
);
export const SETUP_ERROR_CODES = Object.freeze([
  'SETUP_FORBIDDEN',
  'SETUP_SECRET_REJECTED',
  'SETUP_BACKGROUND_FORBIDDEN',
  'SETUP_NOT_FOUND',
  'SETUP_INVALID_STATE',
  'SETUP_CENTER_UNAVAILABLE',
]);
export const BROWSER_SETUP_ERROR_CODES = Object.freeze([
  ...BROWSER_ERROR_CODES,
  ...SETUP_ERROR_CODES,
]);
export const GOOGLE_SETUP_CONTROL_ACTIONS = Object.freeze([
  'status',
  'start',
  'syncConsole',
  'advance',
  'cancel',
]);
export const GOOGLE_SETUP_STEPS = Object.freeze([
  'project',
  'apis',
  'auth_platform',
  'client',
  'connect',
]);
const GOOGLE_SETUP_STEP_SET = new Set(GOOGLE_SETUP_STEPS);
const GOOGLE_SERVICE_CHOICE_SET = new Set(GOOGLE_SERVICE_CHOICES);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WIRE_GOOGLE_SETUP_FIELDS = Object.freeze({
  status: new Set(['action', 'botId']),
  start: new Set(['action', 'botId', 'services', 'replaceClient', 'account']),
  syncConsole: new Set(['action', 'botId', 'runId', 'url']),
  advance: new Set(['action', 'botId', 'runId', 'step', 'projectId', 'services', 'keyMissedReason']),
  cancel: new Set(['action', 'botId', 'runId']),
});
const WIRE_BROWSER_FIELDS = Object.freeze({
  status: new Set(['action', 'botId', 'scopeId', 'pageId', 'lease']),
  open: new Set(['action', 'botId', 'scopeId', 'pageId', 'revision', 'url', 'lease', 'placement']),
  navigate: new Set(['action', 'botId', 'scopeId', 'pageId', 'url', 'lease', 'revision']),
  back: new Set(['action', 'botId', 'scopeId', 'pageId', 'lease', 'revision']),
  forward: new Set(['action', 'botId', 'scopeId', 'pageId', 'lease', 'revision']),
  reload: new Set(['action', 'botId', 'scopeId', 'pageId', 'lease', 'revision', 'ignoreCache']),
  select: new Set(['action', 'botId', 'scopeId', 'pageId', 'lease', 'revision']),
  closeTab: new Set(['action', 'botId', 'scopeId', 'pageId', 'lease', 'revision']),
  frame: new Set(['action', 'botId', 'scopeId', 'pageId', 'sessionId', 'lease', 'revision', 'sinceSeq', 'format', 'quality', 'maxWidth', 'maxHeight', 'maxBytes', 'stream', 'waitMs']),
  takeover: new Set(['action', 'botId', 'scopeId', 'pageId', 'lease', 'revision', 'shared', 'force', 'preempt', 'resume', 'holderLabel']),
  input: new Set(['action', 'botId', 'scopeId', 'pageId', 'lease', 'revision', 'frameSeq', 'event']),
  handback: new Set(['action', 'botId', 'scopeId', 'pageId', 'lease', 'revision']),
  release: new Set(['action', 'botId', 'scopeId', 'pageId', 'lease', 'revision', 'force', 'preempt']),
});

const FORBIDDEN_IDENTITY_OR_SECRET_KEYS = new Set([
  'authority',
  'actor',
  'caller',
  'callerid',
  'clientid',
  'fromdeviceid',
  'trusted',
  'trustedowner',
  'owner',
  'role',
  'principalid',
  'clientsecret',
  'client_secret',
  'clientfile',
  'client_file',
  'refreshtoken',
  'refresh_token',
  'accesstoken',
  'access_token',
  'idtoken',
  'id_token',
  'password',
  'masterpassword',
  'master_password',
  'token',
  'cookies',
  'cookie',
  'eval',
  'script',
  'cdp',
]);

const BROWSER_EXTRA_PASSTHROUGH = Object.freeze({
  UNAUTHORIZED: 'Control authentication failed.',
  ORIGIN_FORBIDDEN: 'Request origin is not permitted.',
  BOT_ARCHIVED: 'Bot is archived and read-only.',
  FORBIDDEN: 'Action is not permitted.',
  CENTER_OFFLINE: 'Center is offline.',
  SCOPE_NOT_FOUND: 'Scope was not found.',
  SCOPE_FORBIDDEN: 'Scope access is not permitted.',
  WORK_CONTEXT_NOT_FOUND: 'Work context was not found.',
});

function invalid(message) {
  return messageError('INVALID_ARGUMENT', message);
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function rejectUnknownOrForbiddenFields(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_IDENTITY_OR_SECRET_KEYS.has(key.toLowerCase()) || !allowed.has(key)) {
      throw invalid(`${label} has unsupported field`);
    }
  }
}

/**
 * Normalize and strictly validate owner browserControl params across wire & HTTP.
 * Delegates core action/input validation to bot-browser/protocol.js so both sides
 * agree on coordinates, keys, modifiers, frame limits, and forbidden fields.
 */
export function normalizeBrowserControl(input, maxFrameBase64Bytes = BROWSER_MAX_FRAME_BASE64_BYTES) {
  if (!isPlainObject(input)) {
    throw invalid('browserControl params must be a plain object');
  }
  const native = normalizeNativeBrowserControl(input, maxFrameBase64Bytes);
  if (native) return native;
  const action = input.action;
  if (typeof action !== 'string' || !Object.hasOwn(WIRE_BROWSER_FIELDS, action)) {
    throw invalid('browserControl action is unsupported');
  }
  rejectUnknownOrForbiddenFields(input, WIRE_BROWSER_FIELDS[action], `browserControl.${action}`);

  // Keep the control wire flat across broker, relay and Host; frameLimits is service-internal.
  const { frameLimits, ...wire } = normalizeControlInput(input, maxFrameBase64Bytes);
  return frameLimits ? { ...wire, ...frameLimits } : wire;
}

export function browserControlError(code) {
  if (Object.hasOwn(BROWSER_EXTRA_PASSTHROUGH, code)) {
    return messageError(code, BROWSER_EXTRA_PASSTHROUGH[code]);
  }
  return safeBrowserError({ code }, 'BROWSER_UNAVAILABLE');
}

export function safeBrowserControlError(error) {
  if (error?.name === 'AbortError') return browserControlError('CANCELLED');
  if (typeof error?.code === 'string' && Object.hasOwn(BROWSER_EXTRA_PASSTHROUGH, error.code)) {
    return messageError(error.code, BROWSER_EXTRA_PASSTHROUGH[error.code]);
  }
  return safeBrowserError(error, 'BROWSER_UNAVAILABLE');
}

const GOOGLE_SETUP_ERROR_MESSAGES = Object.freeze({
  INVALID_ARGUMENT: 'Google setup control request is invalid.',
  BOT_NOT_FOUND: 'Bot was not found.',
  BOT_ARCHIVED: 'Bot is archived and read-only.',
  UNAUTHORIZED: 'Control authentication failed.',
  ORIGIN_FORBIDDEN: 'Request origin is not permitted.',
  FORBIDDEN: 'Action is not permitted.',
  CENTER_OFFLINE: 'Center is offline.',
  RUNTIME_BUSY: 'Host runtime is busy.',
  CANCELLED: 'Google setup control request was cancelled.',
  SETUP_FORBIDDEN: 'Google setup action requires owner authority.',
  SETUP_SECRET_REJECTED: 'Sensitive credential material is not permitted in Google setup control.',
  SETUP_BACKGROUND_FORBIDDEN: 'Google setup cannot run during background turns.',
  SETUP_NOT_FOUND: 'Google setup run was not found.',
  SETUP_INVALID_STATE: 'Google setup run is not in a valid state for this action.',
  SETUP_CENTER_UNAVAILABLE: 'Center Google status is currently unavailable.',
});

function normalizeSetupString(value, field, { maxLength, minLength = 1 }) {
  if (typeof value !== 'string' || !value.isWellFormed() || CONTROL_CHAR_RE.test(value)) {
    throw invalid(`googleSetupControl ${field} must be a valid string`);
  }
  const text = value.trim();
  if (text.length < minLength || text.length > maxLength) {
    throw invalid(`googleSetupControl ${field} length is out of range`);
  }
  return text;
}

function normalizeSetupServices(value) {
  if (!Array.isArray(value) || value.length > GOOGLE_SERVICE_CHOICES.length) {
    throw invalid('googleSetupControl services must be an array of at most 4 items');
  }
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || !GOOGLE_SERVICE_CHOICE_SET.has(item) || seen.has(item)) {
      throw invalid('googleSetupControl services must contain unique gmail, calendar, files or contacts values');
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

/**
 * Normalize and strictly validate owner googleSetupControl params across wire & HTTP.
 */
export function normalizeGoogleSetupControl(input) {
  if (!isPlainObject(input)) {
    throw invalid('googleSetupControl params must be a plain object');
  }
  const action = input.action;
  if (typeof action !== 'string' || !Object.hasOwn(WIRE_GOOGLE_SETUP_FIELDS, action)) {
    throw invalid('googleSetupControl action is unsupported');
  }
  rejectUnknownOrForbiddenFields(input, WIRE_GOOGLE_SETUP_FIELDS[action], `googleSetupControl.${action}`);
  assertId(input.botId, 'botId');

  const out = { action, botId: input.botId };
  if (action === 'status') return out;

  if (action === 'start') {
    if (input.services !== undefined) out.services = normalizeSetupServices(input.services);
    if (input.replaceClient !== undefined) {
      if (typeof input.replaceClient !== 'boolean') {
        throw invalid('googleSetupControl replaceClient must be a boolean');
      }
      out.replaceClient = input.replaceClient;
    }
    if (input.account !== undefined) {
      out.account = normalizeSetupString(input.account, 'account', { maxLength: 320, minLength: 1 });
    }
    return out;
  }

  if (action === 'syncConsole') {
    out.runId = normalizeSetupString(input.runId, 'runId', { maxLength: 200, minLength: 1 });
    out.url = normalizeSetupString(input.url, 'url', { maxLength: 4096, minLength: 1 });
    return out;
  }

  if (action === 'advance') {
    out.runId = normalizeSetupString(input.runId, 'runId', { maxLength: 200, minLength: 1 });
    if (typeof input.step !== 'string' || !GOOGLE_SETUP_STEP_SET.has(input.step)) {
      throw invalid('googleSetupControl step is invalid');
    }
    out.step = input.step;
    if (input.projectId !== undefined) {
      out.projectId = normalizeSetupString(input.projectId, 'projectId', { maxLength: 128, minLength: 1 });
    }
    if (input.services !== undefined) out.services = normalizeSetupServices(input.services);
    if (input.keyMissedReason !== undefined) {
      out.keyMissedReason = normalizeSetupString(input.keyMissedReason, 'keyMissedReason', { maxLength: 500, minLength: 0 });
    }
    return out;
  }

  if (input.runId !== undefined) {
    out.runId = normalizeSetupString(input.runId, 'runId', { maxLength: 200, minLength: 1 });
  }
  return out;
}

export function safeGoogleSetupError(error) {
  if (error?.name === 'AbortError') {
    return messageError('CANCELLED', GOOGLE_SETUP_ERROR_MESSAGES.CANCELLED);
  }
  const code = typeof error?.code === 'string' ? error.code : null;
  if (code && Object.hasOwn(GOOGLE_SETUP_ERROR_MESSAGES, code)) {
    return messageError(code, GOOGLE_SETUP_ERROR_MESSAGES[code]);
  }
  return messageError('SETUP_INVALID_STATE', GOOGLE_SETUP_ERROR_MESSAGES.SETUP_INVALID_STATE);
}
