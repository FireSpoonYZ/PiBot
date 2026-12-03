// host-core/browser-setup-protocol.js
// Shared validation for the authenticated owner browserControl RPC.

import { messageError } from './message-protocol.js';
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
