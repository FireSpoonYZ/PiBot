// host-core/remote-live-protocol.js
// Module 14 pure boundary parsers for remote live preview over the relay.
// Directional frame readers only: no ws/network/Runtime/database. Imports
// message-protocol.js (ids) and the control error code table. Snapshot state
// mirrors the existing BotLiveState projection exactly; unknown fields and
// raw docs/task memory/thinking/arguments/signatures are rejected here;
// nested-call argument previews are a separate bounded string whitelist.

import { messageError, assertId, normalizeScope } from './message-protocol.js';
import {
  MAX_SCOPE_DIRECTORY_ITEMS,
  MAX_SCOPE_DIRECTORY_DELETED,
  MAX_SCOPE_LIVE_JSON_BYTES,
  normalizeScopeSummary,
} from './scope-protocol.js';
import { normalizeDeviceName, normalizeDevicePlatform } from './device-metadata.js';
import { CONTROL_ERROR_CODES } from './remote-control-protocol.js';
import { normalizeLeaseToken, normalizePageId } from './bot-browser/protocol.js';
import { isBrowserStreamId, isBrowserStreamSeq } from './bot-browser/stream-packet.js';
import { normalizeToolPresentation, projectToolPresentation } from './tool-presentation.js';
import { GOOGLE_APPROVAL_PRESENTATION_KIND } from '../center-contract/google-workspace.js';
import { normalizeBodyParts, CENTER_FILE_PRESENTATION_KIND } from '../center-contract/files.js';
import {
  MAX_NESTED_CALLS, MAX_NESTED_CALLS_BYTES, MAX_NESTED_CALL_ID_UNITS,
  MAX_NESTED_CALL_NAME_UNITS, MAX_TOOL_ARGS_PREVIEW_UNITS, MAX_TOOL_ERROR_UNITS,
  NESTED_CALL_STATUSES, TOOL_OUTCOMES, isToolDuration,
} from './tool-call-summary.js';
import { TURN_NOTICE_CODES, TURN_NOTICE_IMPACTS } from './turn-notices.js';

const INVALID_ARGUMENT = 'INVALID_ARGUMENT';

export const LIVE_MAX_CLIENT_SUBSCRIPTIONS = 8;
export const LIVE_MAX_HOST_SUBSCRIPTIONS = 8;
export const LIVE_MAX_SUBSCRIPTIONS = 128;
// Scope directory watches use a separate bounded quota so one directory stream
// per online Host never starves primary / work / browser live slots.
export const LIVE_MAX_CLIENT_SCOPE_SUBSCRIPTIONS = 32;
export const LIVE_MAX_HOST_SCOPE_SUBSCRIPTIONS = 16;
export const LIVE_MAX_SCOPE_SUBSCRIPTIONS = 256;
export const LIVE_OPEN_TIMEOUT_MS = 20000;
export const MAX_LIVE_JSON_BYTES = 8388608; // 8 MiB per frame, UTF-8 bytes
export { MAX_SCOPE_LIVE_JSON_BYTES };

// Backwards-compatible WebSocket HTTP Upgrade header negotiation for rolling
// upgrades. Legacy peers ignore unknown request headers and omit the response
// header, so new peers cleanly detect legacy peers before any frame is sent.
export const LIVE_EXTENSIONS_HEADER = 'x-pibot-live-extensions';
export const LIVE_EXTENSIONS_HEADER_WIRE = 'X-PiBot-Live-Extensions';
export const LIVE_EXT_DURABLE_WAITS = 'durable-waits-v1';
export const LIVE_EXT_HOST_SOURCES = 'host-sources-v1';
export const LIVE_EXT_BROWSER_SCREENCAST = 'browser-screencast-v1';
export const LIVE_EXT_SHOWER_VIDEO = 'shower-rustdesk-v2';
export const LIVE_EXT_GOOGLE_APPROVAL = 'google-approval-v1';
export const LIVE_EXT_CENTER_FILES = 'center-files-v1';
// Primary chat field deltas: first frame is a full snapshot, later frames may be
// strict field-replacement updates chained by baseSequence. Only routes where the
// relay saw both hops negotiate it (live-request delta:true) ever carry updates.
export const LIVE_EXT_PRIMARY_DELTA = 'primary-delta-v1';
// Host-scoped directory summaries & change hints (bounded preview, local watermark,
// revision, tombstones) over authenticated Host/Relay routes; never broadcast globally.
export const LIVE_EXT_SCOPE_DIRECTORY = 'scope-directory-v1';
// Non-blocking per-turn notices attached to assistant history items.
export const LIVE_EXT_TURN_NOTICES = 'turn-notices-v1';
const TRUSTED_CENTER_FILE_PUBLISH_TOOL = 'center_file_upload_workspace';
export const SUPPORTED_LIVE_EXTENSIONS = Object.freeze([
  LIVE_EXT_DURABLE_WAITS,
  LIVE_EXT_HOST_SOURCES,
  LIVE_EXT_BROWSER_SCREENCAST,
  LIVE_EXT_SHOWER_VIDEO,
  LIVE_EXT_GOOGLE_APPROVAL,
  LIVE_EXT_CENTER_FILES,
  LIVE_EXT_PRIMARY_DELTA,
  LIVE_EXT_SCOPE_DIRECTORY,
  LIVE_EXT_TURN_NOTICES,
]);
export const NO_LIVE_EXTENSIONS = Object.freeze({
  durableWaits: false,
  hostSources: false,
});
export const ALL_LIVE_EXTENSIONS = Object.freeze({
  durableWaits: true,
  hostSources: true,
  browserScreencast: true,
  showerVideo: true,
  googleApproval: true,
  centerFiles: true,
  primaryDelta: true,
  scopeDirectory: true,
  turnNotices: true,
});

const MAX_LIVE_EXTENSIONS_HEADER_BYTES = 512;
const MAX_LIVE_EXTENSIONS_TOKENS = 32;

export function normalizeLiveExtensions(value) {
  if (!value || typeof value !== 'object') return NO_LIVE_EXTENSIONS;
  const durableWaits = value.durableWaits === true;
  const hostSources = value.hostSources === true;
  const browserScreencast = value.browserScreencast === true;
  const showerVideo = value.showerVideo === true;
  const googleApproval = value.googleApproval === true;
  const centerFiles = value.centerFiles === true;
  const primaryDelta = value.primaryDelta === true;
  const scopeDirectory = value.scopeDirectory === true;
  const turnNotices = value.turnNotices === true;
  if (
    !durableWaits &&
    !hostSources &&
    !browserScreencast &&
    !showerVideo &&
    !googleApproval &&
    !centerFiles &&
    !primaryDelta &&
    !scopeDirectory &&
    !turnNotices
  ) {
    return NO_LIVE_EXTENSIONS;
  }
  if (
    durableWaits &&
    hostSources &&
    browserScreencast &&
    showerVideo &&
    googleApproval &&
    centerFiles &&
    primaryDelta &&
    scopeDirectory &&
    turnNotices
  ) {
    return ALL_LIVE_EXTENSIONS;
  }
  return Object.freeze({
    durableWaits,
    hostSources,
    ...(browserScreencast ? { browserScreencast } : {}),
    ...(showerVideo ? { showerVideo } : {}),
    ...(googleApproval ? { googleApproval } : {}),
    ...(centerFiles ? { centerFiles } : {}),
    ...(primaryDelta ? { primaryDelta } : {}),
    ...(scopeDirectory ? { scopeDirectory } : {}),
    ...(turnNotices ? { turnNotices } : {}),
  });
}

export function parseLiveExtensionsHeader(raw) {
  let joined;
  if (typeof raw === 'string') {
    joined = raw;
  } else if (Array.isArray(raw)) {
    if (raw.length > 16 || raw.some((item) => typeof item !== 'string')) return NO_LIVE_EXTENSIONS;
    joined = raw.join(',');
  } else {
    return NO_LIVE_EXTENSIONS;
  }
  if (!joined || !joined.isWellFormed() || Buffer.byteLength(joined, 'utf8') > MAX_LIVE_EXTENSIONS_HEADER_BYTES) {
    return NO_LIVE_EXTENSIONS;
  }
  let durableWaits = false;
  let hostSources = false;
  let browserScreencast = false;
  let showerVideo = false;
  let googleApproval = false;
  let centerFiles = false;
  let primaryDelta = false;
  let scopeDirectory = false;
  let turnNotices = false;
  const parts = joined.split(',');
  if (parts.length > MAX_LIVE_EXTENSIONS_TOKENS) return NO_LIVE_EXTENSIONS;
  for (const part of parts) {
    const token = part.trim();
    if (token === LIVE_EXT_DURABLE_WAITS) durableWaits = true;
    else if (token === LIVE_EXT_HOST_SOURCES) hostSources = true;
    else if (token === LIVE_EXT_BROWSER_SCREENCAST) browserScreencast = true;
    else if (token === LIVE_EXT_SHOWER_VIDEO) showerVideo = true;
    else if (token === LIVE_EXT_GOOGLE_APPROVAL) googleApproval = true;
    else if (token === LIVE_EXT_CENTER_FILES) centerFiles = true;
    else if (token === LIVE_EXT_PRIMARY_DELTA) primaryDelta = true;
    else if (token === LIVE_EXT_SCOPE_DIRECTORY) scopeDirectory = true;
    else if (token === LIVE_EXT_TURN_NOTICES) turnNotices = true;
  }
  return normalizeLiveExtensions({
    durableWaits,
    hostSources,
    browserScreencast,
    showerVideo,
    googleApproval,
    centerFiles,
    primaryDelta,
    scopeDirectory,
    turnNotices,
  });
}

export function formatLiveExtensionsHeader(extensions) {
  const ext = normalizeLiveExtensions(extensions);
  const tokens = [];
  if (ext.durableWaits) tokens.push(LIVE_EXT_DURABLE_WAITS);
  if (ext.hostSources) tokens.push(LIVE_EXT_HOST_SOURCES);
  if (ext.browserScreencast) tokens.push(LIVE_EXT_BROWSER_SCREENCAST);
  if (ext.showerVideo) tokens.push(LIVE_EXT_SHOWER_VIDEO);
  if (ext.googleApproval) tokens.push(LIVE_EXT_GOOGLE_APPROVAL);
  if (ext.centerFiles) tokens.push(LIVE_EXT_CENTER_FILES);
  if (ext.primaryDelta) tokens.push(LIVE_EXT_PRIMARY_DELTA);
  if (ext.scopeDirectory) tokens.push(LIVE_EXT_SCOPE_DIRECTORY);
  if (ext.turnNotices) tokens.push(LIVE_EXT_TURN_NOTICES);
  return tokens.length > 0 ? tokens.join(',') : null;
}

export function intersectLiveExtensions(local, remote) {
  const a = normalizeLiveExtensions(local);
  const b = normalizeLiveExtensions(remote);
  return normalizeLiveExtensions({
    durableWaits: a.durableWaits && b.durableWaits,
    hostSources: a.hostSources && b.hostSources,
    browserScreencast: a.browserScreencast && b.browserScreencast,
    showerVideo: a.showerVideo && b.showerVideo,
    googleApproval: a.googleApproval && b.googleApproval,
    centerFiles: a.centerFiles && b.centerFiles,
    primaryDelta: a.primaryDelta && b.primaryDelta,
    scopeDirectory: a.scopeDirectory && b.scopeDirectory,
    turnNotices: a.turnNotices && b.turnNotices,
  });
}

function resolveValidationExtensions(options) {
  if (options && options.liveExtensions !== undefined) {
    return normalizeLiveExtensions(options.liveExtensions);
  }
  return ALL_LIVE_EXTENSIONS;
}

const END_REASONS = new Set([
  'stopped',
  'cancelled',
  'session_closed',
  'retired',
  'listener_error',
  'session_failed',
  'error',
]);

const DEFAULT_DIRECTORY_LIMIT = 20;
const MAX_DIRECTORY_LIMIT = 200;
const MAX_DIRECTORY_ITEMS = 200;

const LEGACY_STATE_KEYS = new Set([
  'history',
  'historyTruncated',
  'lastEntryId',
  'generation',
  'tools',
  'toolsTruncated',
  'busy',
  'queuedCount',
  'queuedItems',
  'turnAdmission',
  'activity',
  'learning',
]);
const EXTENDED_STATE_KEYS = new Set([...LEGACY_STATE_KEYS, 'durableWaits']);
const HISTORY_ITEM_KEYS = new Set(['id', 'kind', 'messages', 'attribution']);
const EXTENDED_HISTORY_ITEM_KEYS = new Set([...HISTORY_ITEM_KEYS, 'turnNotices']);
const TURN_NOTICE_KEYS = new Set(['capability', 'code', 'impact']);

function normalizeLiveTurnNotices(value, label) {
  if (!Array.isArray(value) || value.length > TURN_NOTICE_CODES.size) {
    throw invalid(`${label} must be an array of at most ${TURN_NOTICE_CODES.size} notices`);
  }
  const seen = new Set();
  return value.map((item) => {
    if (!isPlainObject(item)) throw invalid(`${label} item must be a plain object`);
    rejectUnknownFields(item, TURN_NOTICE_KEYS, `${label} item`);
    if (item.capability !== 'hindsight' || !TURN_NOTICE_CODES.has(item.code) || !TURN_NOTICE_IMPACTS.has(item.impact)) {
      throw invalid(`${label} item must have an allowed capability, code and impact`);
    }
    if (seen.has(item.code)) throw invalid(`${label} contains duplicate code`);
    seen.add(item.code);
    return { capability: 'hindsight', code: item.code, impact: item.impact };
  });
}
// Live attribution is already a safe projection (Host-side whitelist + bounds in
// runtime-live-projection); validate the exact shape here so a forged Host cannot
// attach arbitrary metadata to history items.
const ATTRIBUTION_KEYS = new Set([
  'kind', 'botId', 'deviceId', 'name', 'sourceType', 'channel', 'scopeId',
  'messageId', 'replyTo', 'rootId', 'category', 'direction', 'createdAt',
]);
const ATTRIBUTION_KINDS = new Set(['user', 'bot', 'host']);
const ATTRIBUTION_CHANNELS = new Set(['primary', 'dm', 'room']);
const ATTRIBUTION_CATEGORIES = new Set(['public', 'notice', 'request', 'reply']);
const ATTRIBUTION_DIRECTIONS = new Set(['incoming', 'outgoing']);
const LEGACY_HOST_SOURCE_TYPES = new Set(['webhook', 'google-workspace-rule']);
const EXTENDED_HOST_SOURCE_TYPES = new Set(['webhook', 'google-workspace-rule', 'google-workspace-assistant', 'schedule', 'task_dispatch']);
const ATTRIBUTION_STRING_KEYS = new Set([
  'botId', 'deviceId', 'name', 'scopeId', 'messageId', 'replyTo', 'rootId', 'createdAt',
]);
const MAX_ATTRIBUTION_CHARS = 256;

function normalizeLiveAttribution(value, ext = ALL_LIVE_EXTENSIONS) {
  if (!isPlainObject(value)) throw invalid('history item attribution must be a plain object');
  rejectUnknownFields(value, ATTRIBUTION_KEYS, 'history item attribution');
  if (!ATTRIBUTION_KINDS.has(value.kind)) {
    throw invalid("attribution kind must be 'user', 'bot' or 'host'");
  }
  if (!ATTRIBUTION_CHANNELS.has(value.channel)) {
    throw invalid("attribution channel must be 'primary', 'dm' or 'room'");
  }
  const out = { kind: value.kind, channel: value.channel };
  if (value.sourceType !== undefined) {
    const allowedSources = ext.hostSources ? EXTENDED_HOST_SOURCE_TYPES : LEGACY_HOST_SOURCE_TYPES;
    if (value.kind !== 'host' || !allowedSources.has(value.sourceType)) {
      throw invalid('attribution sourceType must be a known Host event source');
    }
    out.sourceType = value.sourceType;
  }
  for (const key of ATTRIBUTION_STRING_KEYS) {
    if (value[key] === undefined) continue;
    assertText(value[key], 'attribution ' + key);
    if (value[key].length > MAX_ATTRIBUTION_CHARS) {
      throw invalid('attribution ' + key + ' exceeds the bound');
    }
    out[key] = value[key];
  }
  if (value.category !== undefined) {
    if (!ATTRIBUTION_CATEGORIES.has(value.category)) {
      throw invalid("attribution category must be 'public', 'notice', 'request' or 'reply'");
    }
    out.category = value.category;
  }
  if (value.direction !== undefined) {
    if (!ATTRIBUTION_DIRECTIONS.has(value.direction)) {
      throw invalid("attribution direction must be 'incoming' or 'outgoing'");
    }
    out.direction = value.direction;
  }
  return out;
}
const LEGACY_MESSAGE_KEYS = new Set([
  'role',
  'text',
  'truncated',
  'toolName',
  'toolCallId',
  'isError',
  'timestamp',
  'durationMs',
  'toolCalls',
  'nestedCalls',
  'nestedCallsTruncated',
  'presentation',
  'attachments',
  'blocks',
]);
const EXTENDED_MESSAGE_KEYS = new Set([...LEGACY_MESSAGE_KEYS, 'durableWait']);
// User messages may carry uploaded image metadata only (no base64 data, no
// paths); bounds mirror the upload contract in attachments.js.
const ATTACHMENT_KEYS = new Set(['id', 'name', 'mimeType', 'size', 'width', 'height']);
const ATTACHMENT_ID_RE = /^[0-9a-f]{64}$/;
const ATTACHMENT_MIME_TYPES = new Set(['image/jpeg', 'image/png']);
const MAX_MESSAGE_ATTACHMENTS = 16;
const MAX_ATTACHMENT_NAME_BYTES = 256;
const MAX_ATTACHMENT_SIZE = 16777216;
const MAX_ATTACHMENT_DIMENSION = 16384;
// 每条消息图片解码总字节上限（64MiB）：极端异常兜底。
const MAX_ATTACHMENTS_TOTAL_BYTES = 67108864;

function normalizeLiveAttachments(value) {
  if (!Array.isArray(value) || value.length > MAX_MESSAGE_ATTACHMENTS) {
    throw invalid('message attachments must be an array of at most 16 items');
  }
  let totalBytes = 0;
  const out = value.map((item) => {
    if (!isPlainObject(item)) throw invalid('message attachment must be a plain object');
    rejectUnknownFields(item, ATTACHMENT_KEYS, 'message attachment');
    if (typeof item.id !== 'string' || !ATTACHMENT_ID_RE.test(item.id)) {
      throw invalid('attachment id must be a lowercase 64-character hex SHA-256');
    }
    if (
      typeof item.name !== 'string' ||
      !item.name.isWellFormed() ||
      item.name.trim() === '' ||
      Buffer.byteLength(item.name, 'utf8') > MAX_ATTACHMENT_NAME_BYTES
    ) {
      throw invalid('attachment name must be a well-formed non-blank string of at most 256 UTF-8 bytes');
    }
    if (!ATTACHMENT_MIME_TYPES.has(item.mimeType)) {
      throw invalid('attachment mimeType must be image/jpeg or image/png');
    }
    if (!Number.isSafeInteger(item.size) || item.size < 1 || item.size > MAX_ATTACHMENT_SIZE) {
      throw invalid('attachment size must be a positive safe integer of at most 16 MiB');
    }
    totalBytes += item.size;
    if (totalBytes > MAX_ATTACHMENTS_TOTAL_BYTES) {
      throw invalid('message attachments exceed the 64 MiB total image byte limit');
    }
    for (const field of ['width', 'height']) {
      if (!Number.isSafeInteger(item[field]) || item[field] < 1 || item[field] > MAX_ATTACHMENT_DIMENSION) {
        throw invalid('attachment ' + field + ' must be a positive safe integer of at most 16384');
      }
    }
    return {
      id: item.id,
      name: item.name,
      mimeType: item.mimeType,
      size: item.size,
      width: item.width,
      height: item.height,
    };
  });
  return out;
}
const MESSAGE_TOOL_CALL_KEYS = new Set(['callId', 'name']);
const NESTED_CALL_KEYS = new Set([
  'callId', 'parentCallId', 'name', 'argsPreview', 'status', 'durationMs', 'error', 'presentation',
]);

function assertBoundedSummaryText(value, label, max, nonblank = false) {
  assertText(value, label);
  if (value.length > max || (nonblank && value.trim() === '')) {
    throw invalid(label + ' exceeds the bound or is blank');
  }
}

function checkToolSummaryFields(value, label) {
  if (value.argsPreview !== undefined) {
    assertBoundedSummaryText(value.argsPreview, label + ' argsPreview', MAX_TOOL_ARGS_PREVIEW_UNITS);
  }
  if (value.error !== undefined) {
    assertBoundedSummaryText(value.error, label + ' error', MAX_TOOL_ERROR_UNITS);
  }
  if (value.durationMs !== undefined && !isToolDuration(value.durationMs)) {
    throw invalid(label + ' durationMs must be a finite nonnegative number at most MAX_SAFE_INTEGER');
  }
}

function normalizePresentationForPeer(presentation, ext) {
  const normalized = normalizeToolPresentation(presentation);
  if (normalized.kind === GOOGLE_APPROVAL_PRESENTATION_KIND && !ext.googleApproval) {
    throw invalid('google-approval presentation requires google-approval-v1 extension');
  }
  return normalized;
}

function normalizeNestedCalls(value, parentCallId, ext = ALL_LIVE_EXTENSIONS) {
  if (!Array.isArray(value) || value.length > MAX_NESTED_CALLS) {
    throw invalid('message nestedCalls must be an array of at most ' + MAX_NESTED_CALLS + ' items');
  }
  assertBoundedSummaryText(parentCallId, 'nestedCalls parent callId', MAX_NESTED_CALL_ID_UNITS, true);
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_NESTED_CALLS_BYTES) {
    throw invalid('message nestedCalls exceeds the byte budget');
  }
  const ids = new Set();
  return value.map((call) => {
    if (!isPlainObject(call)) throw invalid('nested call must be a plain object');
    rejectUnknownFields(call, NESTED_CALL_KEYS, 'nested call');
    assertBoundedSummaryText(call.callId, 'nested call callId', MAX_NESTED_CALL_ID_UNITS, true);
    assertBoundedSummaryText(call.name, 'nested call name', MAX_NESTED_CALL_NAME_UNITS, true);
    if (call.parentCallId !== parentCallId) throw invalid('nested call parentCallId must match the result');
    if (ids.has(call.callId)) throw invalid('nested call callId must be unique');
    ids.add(call.callId);
    if (!NESTED_CALL_STATUSES.has(call.status)) throw invalid('nested call status must be a known outcome or running');
    checkToolSummaryFields(call, 'nested call');
    const out = { callId: call.callId, parentCallId, name: call.name, status: call.status };
    for (const key of ['argsPreview', 'durationMs', 'error']) {
      if (call[key] !== undefined) out[key] = call[key];
    }
    // Same whitelist as tool/message presentations; an invalid shape rejects the frame.
    if (call.presentation !== undefined) {
      const pres = normalizePresentationForPeer(call.presentation, ext);
      if (pres.kind === CENTER_FILE_PRESENTATION_KIND) {
        if (!ext.centerFiles) {
          throw invalid('center-file-published presentation requires center-files-v1 extension');
        }
        if (call.name !== TRUSTED_CENTER_FILE_PUBLISH_TOOL || call.status !== 'ok') {
          throw invalid('center-file-published presentation is allowed only on successful center_file_upload_workspace calls');
        }
      }
      out.presentation = pres;
    }
    return out;
  });
}
// Ordered content blocks: same safe fields as text/toolCalls, no args or thinking.
const MAX_MESSAGE_BLOCKS = 128;
const MAX_BLOCK_TEXT_CHARS = 65536;

function normalizeLiveBlocks(value, label) {
  if (!Array.isArray(value) || value.length > MAX_MESSAGE_BLOCKS) {
    throw invalid(label + ' must be an array of at most 128 blocks');
  }
  const out = value.map((block) => {
    if (!isPlainObject(block)) throw invalid(label + ' block must be a plain object');
    rejectUnknownFields(block, new Set(['type', 'text', 'callId', 'name']), label + ' block');
    if (block.type === 'text') {
      assertText(block.text, label + ' block text');
      if (block.text.length > MAX_BLOCK_TEXT_CHARS) {
        throw invalid(label + ' block text exceeds the bound');
      }
      return { type: 'text', text: block.text };
    }
    if (block.type === 'toolCall') {
      assertText(block.callId, label + ' block callId');
      assertText(block.name, label + ' block name');
      return { type: 'toolCall', callId: block.callId, name: block.name };
    }
    throw invalid(label + " block type must be 'text' or 'toolCall'");
  });
  return out;
}
const LEGACY_TOOL_KEYS = new Set([
  'callId',
  'name',
  'status',
  'output',
  'truncated',
  'droppedBytes',
  'droppedLines',
  'parentCallId',
  'entryId',
  'argsPreview',
  'outcome',
  'durationMs',
  'error',
  'presentation',
]);
const EXTENDED_TOOL_KEYS = new Set([...LEGACY_TOOL_KEYS, 'durableWait']);

function normalizeDurableWaits(value) {
  // Matches the Host wait store's per-Bot active limit. This is identity only,
  // not another copy of questions, answers, frozen routing or tool arguments.
  if (!Array.isArray(value) || value.length > 64) throw invalid('durableWaits must contain at most 64 identities');
  const seen = new Set();
  return value.map((item) => {
    if (!isPlainObject(item)) throw invalid('durableWait identity must be a plain object');
    rejectUnknownFields(item, new Set(['installationId', 'conversationId', 'requestId']), 'durableWait identity');
    for (const name of ['installationId', 'requestId']) {
      if (typeof item[name] !== 'string' || !item[name].trim() || !item[name].isWellFormed() || Buffer.byteLength(item[name], 'utf8') > 1024) {
        throw invalid(`durableWait ${name} must be a bounded id`);
      }
    }
    if (!Number.isSafeInteger(item.conversationId) || item.conversationId < 1) throw invalid('durableWait conversationId must be a positive safe integer');
    const key = JSON.stringify([item.installationId, item.conversationId, item.requestId]);
    if (seen.has(key)) throw invalid('duplicate durableWait identity');
    seen.add(key);
    return { installationId: item.installationId, conversationId: item.conversationId, requestId: item.requestId };
  });
}

function checkDurableWait(value, presentation, toolName) {
  if (value === undefined) return;
  if (typeof value !== 'boolean' || toolName !== 'ask_user_question' ||
      (value && (presentation?.kind !== 'questionnaire' || presentation.status !== 'pending'))) {
    throw invalid('durableWait is valid only on a pending questionnaire tool');
  }
}
// Roles emitted by the existing projection; no extra roles are invented here.
const MESSAGE_ROLES = new Set(['user', 'assistant', 'toolResult']);

// Turn admission status is metadata-only: bounded IDs/phases/error, never text.
const TURN_ADMISSION_KEYS = new Set(['requestId', 'phase', 'source', 'error']);
const TURN_ADMISSION_PHASES = new Set(['queued', 'checking', 'synchronizing', 'failed']);
const TURN_ADMISSION_ERROR_KEYS = new Set(['code', 'message']);
const MAX_TURN_ADMISSION_CHARS = 256;

const QUEUED_ITEM_KEYS = new Set(['requestId', 'delivery', 'preview', 'attachmentCount']);
const QUEUED_DELIVERY_MODES = new Set(['followUp', 'steer']);
const MAX_QUEUED_ITEMS = 32;
const MAX_QUEUED_PREVIEW_CHARS = 160;

function normalizeQueuedItems(value) {
  if (!Array.isArray(value) || value.length > MAX_QUEUED_ITEMS) {
    throw invalid(`state.queuedItems must be an array of at most ${MAX_QUEUED_ITEMS} items`);
  }
  const seen = new Set();
  return value.map((item) => {
    if (!isPlainObject(item)) throw invalid('queuedItem must be a plain object');
    rejectUnknownFields(item, QUEUED_ITEM_KEYS, 'queuedItem');
    assertId(item.requestId, 'queuedItem requestId');
    if (seen.has(item.requestId)) {
      throw invalid('queuedItem requestId must be unique');
    }
    seen.add(item.requestId);
    if (!QUEUED_DELIVERY_MODES.has(item.delivery)) {
      throw invalid("queuedItem delivery must be 'followUp' or 'steer'");
    }
    assertText(item.preview, 'queuedItem preview');
    if (item.preview.length > MAX_QUEUED_PREVIEW_CHARS) {
      throw invalid('queuedItem preview exceeds the bound');
    }
    assertNonNegativeSafeInteger(item.attachmentCount, 'queuedItem attachmentCount');
    if (item.attachmentCount > MAX_MESSAGE_ATTACHMENTS) {
      throw invalid(`queuedItem attachmentCount must be at most ${MAX_MESSAGE_ATTACHMENTS}`);
    }
    return {
      requestId: item.requestId,
      delivery: item.delivery,
      preview: item.preview,
      attachmentCount: item.attachmentCount,
    };
  });
}

// Unified Bot activity is metadata-only: phase/source enums, bounded nullable
// IDs, an ISO timestamp and a bounded safe failure diagnostic; it never carries
// text, credentials, tool args or raw provider error bodies.
const ACTIVITY_KEYS = new Set(['phase', 'source', 'scopeId', 'requestId', 'startedAt', 'error', 'webhookStopPending']);
const ACTIVITY_ERROR_KEYS = new Set(['code', 'message']);
const MAX_ACTIVITY_ERROR_CHARS = 256;
const ACTIVITY_PHASES = new Set([
  'idle',
  'queued',
  'preparing',
  'running',
  'compacting',
  'interrupting',
  'stopping',
  'stopped',
  'failed',
]);
const ACTIVITY_SOURCES = new Set(['primary', 'room', 'dm', 'background']);
const ACTIVITY_ID_KEYS = new Set(['scopeId', 'requestId']);
const ISO_MS_Z_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function normalizeBotActivity(value) {
  if (!isPlainObject(value)) throw invalid('state.activity must be a plain object');
  rejectUnknownFields(value, ACTIVITY_KEYS, 'state.activity');
  if (!ACTIVITY_PHASES.has(value.phase)) {
    throw invalid('activity phase must be a known Bot activity phase');
  }
  const activity = { phase: value.phase };
  if (value.webhookStopPending !== undefined) {
    if (typeof value.webhookStopPending !== 'boolean') throw invalid('activity webhookStopPending must be a boolean');
    activity.webhookStopPending = value.webhookStopPending;
  }
  if (value.source === null || ACTIVITY_SOURCES.has(value.source)) {
    activity.source = value.source;
  } else {
    throw invalid("activity source must be 'primary', 'room', 'dm', 'background' or null");
  }
  for (const key of ACTIVITY_ID_KEYS) {
    if (value[key] === undefined) {
      throw invalid('activity ' + key + ' must be present (id string or null)');
    }
    if (value[key] !== null) assertId(value[key], 'activity ' + key);
    activity[key] = value[key];
  }
  if (value.startedAt === undefined) {
    throw invalid('activity startedAt must be present (ISO timestamp or null)');
  }
  if (
    value.startedAt !== null &&
    (typeof value.startedAt !== 'string' ||
      !ISO_MS_Z_RE.test(value.startedAt) ||
      Number.isNaN(Date.parse(value.startedAt)) ||
      new Date(value.startedAt).toISOString() !== value.startedAt)
  ) {
    throw invalid('activity startedAt must be null or an ISO 8601 millisecond UTC string');
  }
  activity.startedAt = value.startedAt;
  // failure-family 诊断只随 failed 相存在：其余相的 error 一律拒绝，
  // 绝不把过期/误投诊断透传给客户端。
  if (value.error !== undefined) {
    if (value.phase !== 'failed') {
      throw invalid('activity error is allowed only on the failed phase');
    }
    if (!isPlainObject(value.error)) throw invalid('activity error must be a plain object');
    rejectUnknownFields(value.error, ACTIVITY_ERROR_KEYS, 'activity error');
    assertText(value.error.code, 'activity error code');
    assertText(value.error.message, 'activity error message');
    if (value.error.code.length > MAX_ACTIVITY_ERROR_CHARS ||
        value.error.message.length > MAX_ACTIVITY_ERROR_CHARS) {
      throw invalid('activity error exceeds the bound');
    }
    activity.error = { code: value.error.code, message: value.error.message };
  }
  return activity;
}

function normalizeTurnAdmissionStatus(value) {
  if (!isPlainObject(value)) throw invalid('state.turnAdmission must be a plain object or null');
  rejectUnknownFields(value, TURN_ADMISSION_KEYS, 'state.turnAdmission');
  assertText(value.requestId, 'turnAdmission requestId');
  if (value.requestId.length > MAX_TURN_ADMISSION_CHARS) {
    throw invalid('turnAdmission requestId exceeds the bound');
  }
  if (!TURN_ADMISSION_PHASES.has(value.phase)) {
    throw invalid('turnAdmission phase must be queued, checking, synchronizing or failed');
  }
  const status = { requestId: value.requestId, phase: value.phase };
  if (value.source !== undefined) {
    if (value.source !== 'primary' && value.source !== 'background') {
      throw invalid('turnAdmission source must be primary or background');
    }
    status.source = value.source;
  }
  if (value.error !== undefined) {
    if (!isPlainObject(value.error)) throw invalid('turnAdmission error must be a plain object');
    rejectUnknownFields(value.error, TURN_ADMISSION_ERROR_KEYS, 'turnAdmission error');
    for (const key of TURN_ADMISSION_ERROR_KEYS) {
      assertText(value.error[key], 'turnAdmission error ' + key);
      if (value.error[key].length > MAX_TURN_ADMISSION_CHARS) {
        throw invalid('turnAdmission error ' + key + ' exceeds the bound');
      }
    }
    status.error = { code: value.error.code, message: value.error.message };
  }
  return status;
}

function invalid(message) {
  return messageError(INVALID_ARGUMENT, message);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownFields(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw invalid(`${label} has unknown field: ${key}`);
    }
  }
}

function assertText(value, name) {
  if (typeof value !== 'string' || !value.isWellFormed()) {
    throw invalid(`${name} must be a well-formed string`);
  }
}

function assertNonNegativeSafeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid(`${name} must be a safe nonnegative integer`);
  }
}

/**
 * Normalize a live target. Exact {kind:'primary',botId} or
 * {kind:'work',botId,scopeId}; no caller native IDs. A UI that renders cards
 * requests googleApproval explicitly on a negotiated owner chat watch.
 */
export function normalizeLiveTarget(target) {
  if (!isPlainObject(target)) throw invalid('live target must be a plain object');
  if (target.kind === 'primary' || target.kind === 'work') {
    const work = target.kind === 'work';
    rejectUnknownFields(target, new Set(['kind', 'botId', 'googleApproval', ...(work ? ['scopeId'] : [])]), 'live target');
    assertId(target.botId, 'target.botId');
    if (work) assertId(target.scopeId, 'target.scopeId');
    if (target.googleApproval !== undefined && target.googleApproval !== true) {
      throw invalid('target.googleApproval must be true when present');
    }
    return { kind: target.kind, botId: target.botId, ...(work ? { scopeId: target.scopeId } : {}),
      ...(target.googleApproval === true ? { googleApproval: true } : {}) };
  }
  if (target.kind === 'shower') {
    rejectUnknownFields(target, new Set(['kind', 'botId', 'sessionId', 'codec', 'viewId', 'fps']), 'live target');
    const { botId, sessionId, viewId, codec, fps } = target;
    assertId(botId, 'target.botId');
    assertId(sessionId, 'target.sessionId');
    if (!isBrowserStreamId(viewId) || !['h264', 'jpeg'].includes(codec) || !Number.isInteger(fps) || fps < 1 || fps > 120) {
      throw invalid('invalid Shower stream options');
    }
    return { kind: 'shower', botId, sessionId, viewId, codec, fps };
  }
  if (target.kind === 'browser') {
    rejectUnknownFields(target, new Set(['kind', 'botId', 'pageId', 'sessionId', 'lease']), 'live target');
    assertId(target.botId, 'target.botId');
    assertId(target.sessionId, 'target.sessionId');
    return {
      kind: 'browser',
      botId: target.botId,
      pageId: normalizePageId(target.pageId),
      sessionId: target.sessionId,
      ...(target.lease === undefined ? {} : { lease: normalizeLeaseToken(target.lease) }),
    };
  }
  if (target.kind === 'scopes') {
    rejectUnknownFields(target, new Set(['kind', 'scopeKind', 'scopeId']), 'live target');
    let scopeKind;
    if (target.scopeKind !== undefined) {
      if (target.scopeKind !== 'room' && target.scopeKind !== 'dm') {
        throw invalid("target.scopeKind must be 'room' or 'dm'");
      }
      scopeKind = target.scopeKind;
    }
    let scopeId;
    if (target.scopeId !== undefined) {
      assertId(target.scopeId, 'target.scopeId');
      scopeId = target.scopeId;
    }
    if (scopeKind !== undefined && scopeId !== undefined) {
      throw invalid('target.scopeKind and target.scopeId are mutually exclusive');
    }
    return {
      kind: 'scopes',
      ...(scopeKind !== undefined ? { scopeKind } : {}),
      ...(scopeId !== undefined ? { scopeId } : {}),
    };
  }
  throw invalid("live target.kind must be 'primary', 'work', 'browser', 'shower' or 'scopes'");
}

const LEARNING_KEYS = new Set([
  'active',
  'jobId',
  'mode',
  'automatic',
  'phase',
  'toolName',
  'startedAt',
  'lastOutcome',
]);
const LEARNING_OUTCOME_KEYS = new Set([
  'seq',
  'jobId',
  'mode',
  'status',
  'finishedAt',
  'updatedSkills',
  'archivedSkills',
  'memoryUpdated',
  'summary',
]);
const LEARNING_MODES = new Set(['review', 'learn', 'curate']);
const LEARNING_PHASES = new Set(['idle', 'reviewing', 'writing']);
const LEARNING_OUTCOME_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const MAX_LEARNING_TOOL_CHARS = 128;
const MAX_LEARNING_SKILL_ITEMS = 32;
const MAX_LEARNING_SKILL_NAME_CHARS = 128;
const MAX_LEARNING_SUMMARY_CHARS = 512;

function normalizeLearningSkillNames(value, label) {
  if (!Array.isArray(value) || value.length > MAX_LEARNING_SKILL_ITEMS) {
    throw invalid(`${label} must be an array of at most ${MAX_LEARNING_SKILL_ITEMS} items`);
  }
  return value.map((item) => {
    assertText(item, label);
    if (item.length === 0 || item.length > MAX_LEARNING_SKILL_NAME_CHARS) {
      throw invalid(`${label} item must be 1..${MAX_LEARNING_SKILL_NAME_CHARS} chars`);
    }
    return item;
  });
}

function normalizeIsoTimestamp(value, label) {
  if (
    typeof value !== 'string' ||
    !ISO_MS_Z_RE.test(value) ||
    Number.isNaN(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    throw invalid(`${label} must be an ISO 8601 millisecond UTC string`);
  }
  return value;
}

function normalizeBotLearningState(value) {
  if (!isPlainObject(value)) throw invalid('state.learning must be null or a plain object');
  rejectUnknownFields(value, LEARNING_KEYS, 'state.learning');
  if (typeof value.active !== 'boolean') throw invalid('learning active must be a boolean');
  if (typeof value.automatic !== 'boolean') throw invalid('learning automatic must be a boolean');
  if (!LEARNING_PHASES.has(value.phase)) throw invalid("learning phase must be 'idle', 'reviewing' or 'writing'");
  if (value.jobId !== null) assertId(value.jobId, 'learning jobId');
  if (value.mode !== null && !LEARNING_MODES.has(value.mode)) {
    throw invalid("learning mode must be 'review', 'learn', 'curate' or null");
  }
  if (value.toolName !== null) {
    assertText(value.toolName, 'learning toolName');
    if (value.toolName.length === 0 || value.toolName.length > MAX_LEARNING_TOOL_CHARS) {
      throw invalid('learning toolName exceeds bound');
    }
  }
  const startedAt = value.startedAt === null ? null : normalizeIsoTimestamp(value.startedAt, 'learning startedAt');
  let lastOutcome = null;
  if (value.lastOutcome !== null && value.lastOutcome !== undefined) {
    const out = value.lastOutcome;
    if (!isPlainObject(out)) throw invalid('learning lastOutcome must be null or a plain object');
    rejectUnknownFields(out, LEARNING_OUTCOME_KEYS, 'learning lastOutcome');
    assertNonNegativeSafeInteger(out.seq, 'learning lastOutcome seq');
    assertId(out.jobId, 'learning lastOutcome jobId');
    if (!LEARNING_MODES.has(out.mode)) throw invalid('learning lastOutcome mode is invalid');
    if (!LEARNING_OUTCOME_STATUSES.has(out.status)) throw invalid('learning lastOutcome status is invalid');
    const finishedAt = normalizeIsoTimestamp(out.finishedAt, 'learning lastOutcome finishedAt');
    const updatedSkills = normalizeLearningSkillNames(out.updatedSkills, 'learning lastOutcome updatedSkills');
    const archivedSkills = normalizeLearningSkillNames(out.archivedSkills, 'learning lastOutcome archivedSkills');
    if (typeof out.memoryUpdated !== 'boolean') throw invalid('learning lastOutcome memoryUpdated must be a boolean');
    let summary = null;
    if (out.summary !== null && out.summary !== undefined) {
      assertText(out.summary, 'learning lastOutcome summary');
      if (out.summary.length > MAX_LEARNING_SUMMARY_CHARS) {
        throw invalid('learning lastOutcome summary exceeds bound');
      }
      summary = out.summary;
    }
    lastOutcome = {
      seq: out.seq,
      jobId: out.jobId,
      mode: out.mode,
      status: out.status,
      finishedAt,
      updatedSkills,
      archivedSkills,
      memoryUpdated: out.memoryUpdated,
      summary,
    };
  }
  return {
    active: value.active,
    jobId: value.jobId,
    mode: value.mode,
    automatic: value.automatic,
    phase: value.phase,
    toolName: value.toolName,
    startedAt,
    lastOutcome,
  };
}

function normalizeLiveState(state, ext = ALL_LIVE_EXTENSIONS) {
  if (!isPlainObject(state)) throw invalid('state must be a plain object');
  rejectUnknownFields(state, EXTENDED_STATE_KEYS, 'state');
  if (!ext.durableWaits && Object.prototype.hasOwnProperty.call(state, 'durableWaits')) {
    throw invalid('state has unknown field: durableWaits');
  }
  if (!Array.isArray(state.history)) throw invalid('state.history must be an array');
  const messageKeys = new Set(LEGACY_MESSAGE_KEYS);
  if (ext.durableWaits) messageKeys.add('durableWait');
  if (ext.centerFiles) messageKeys.add('bodyParts');
  const historyItemKeys = ext.turnNotices ? EXTENDED_HISTORY_ITEM_KEYS : HISTORY_ITEM_KEYS;
  for (const item of state.history) {
    if (!isPlainObject(item)) throw invalid('state.history items must be plain objects');
    rejectUnknownFields(item, historyItemKeys, 'history item');
    assertNonNegativeSafeInteger(item.id, 'history item id');
    assertText(item.kind, 'history item kind');
    if (item.attribution !== undefined && item.attribution !== null) {
      item.attribution = normalizeLiveAttribution(item.attribution, ext);
    }
    if (!Array.isArray(item.messages)) throw invalid('history item messages must be an array');
    for (const message of item.messages) {
      if (!isPlainObject(message)) throw invalid('history messages must be plain objects');
      rejectUnknownFields(message, messageKeys, 'history message');
      if (!MESSAGE_ROLES.has(message.role)) {
        throw invalid("message role must be 'user', 'assistant' or 'toolResult'");
      }
      assertText(message.text, 'message text');
      if (typeof message.truncated !== 'boolean') throw invalid('message truncated must be a boolean');
      if (message.toolName !== undefined) assertText(message.toolName, 'message toolName');
      if (message.toolCallId !== undefined) assertText(message.toolCallId, 'message toolCallId');
      if (message.isError !== undefined && typeof message.isError !== 'boolean') {
        throw invalid('message isError must be a boolean');
      }
      if (message.timestamp !== undefined) assertNonNegativeSafeInteger(message.timestamp, 'message timestamp');
      if (message.durationMs !== undefined) assertNonNegativeSafeInteger(message.durationMs, 'message durationMs');
      if (message.nestedCalls !== undefined || message.nestedCallsTruncated !== undefined) {
        if (message.role !== 'toolResult' || message.toolName !== 'codemode') {
          throw invalid('nested call summaries are allowed only on codemode tool results');
        }
        if (message.nestedCallsTruncated !== undefined && typeof message.nestedCallsTruncated !== 'boolean') {
          throw invalid('message nestedCallsTruncated must be a boolean');
        }
        if (message.nestedCalls !== undefined) {
          message.nestedCalls = normalizeNestedCalls(message.nestedCalls, message.toolCallId, ext);
        }
      }
      // Strict whitelist validation; replaces the value so any extra fields a
      // forged host added inside a presentation cannot reach clients.
      if (message.presentation !== undefined) {
        const pres = normalizePresentationForPeer(message.presentation, ext);
        if (pres.kind === CENTER_FILE_PRESENTATION_KIND) {
          if (!ext.centerFiles) {
            throw invalid('center-file-published presentation requires center-files-v1 extension');
          }
          if (message.role !== 'toolResult' || message.toolName !== TRUSTED_CENTER_FILE_PUBLISH_TOOL || message.isError === true) {
            throw invalid('center-file-published presentation is allowed only on successful center_file_upload_workspace tool results');
          }
        }
        message.presentation = pres;
      }
      if (ext.durableWaits) {
        if (message.durableWait !== undefined && message.role !== 'toolResult') throw invalid('durableWait is allowed only on tool results');
        checkDurableWait(message.durableWait, message.presentation, message.toolName);
      }
      // Metadata-only attachments are allowed on user messages; forged
      // attachments on assistant/toolResult messages are rejected.
      if (message.attachments !== undefined) {
        if (message.role !== 'user') throw invalid('attachments are allowed only on user messages');
        message.attachments = normalizeLiveAttachments(message.attachments);
      }
      if (message.bodyParts !== undefined) {
        if (message.role !== 'user') throw invalid('bodyParts are allowed only on user messages');
        message.bodyParts = message.truncated
          ? normalizeBodyParts(message.bodyParts)
          : normalizeBodyParts(message.bodyParts, message.text);
      }
      if (message.toolCalls !== undefined) {
        if (!Array.isArray(message.toolCalls)) throw invalid('message toolCalls must be an array');
        for (const call of message.toolCalls) {
          if (!isPlainObject(call)) throw invalid('message toolCalls items must be plain objects');
          rejectUnknownFields(call, MESSAGE_TOOL_CALL_KEYS, 'message toolCall');
          assertText(call.callId, 'message toolCall callId');
          assertText(call.name, 'message toolCall name');
        }
      }
      // Ordered interleaved blocks are assistant-only; older Hosts omit them and
      // clients fall back to text→toolCalls order for that message.
      if (message.blocks !== undefined) {
        if (message.role !== 'assistant') throw invalid('blocks are allowed only on assistant messages');
        message.blocks = normalizeLiveBlocks(message.blocks, 'message blocks');
      }
    }
    if (item.turnNotices !== undefined) {
      if (item.kind !== 'pi.assistant' && !item.messages.some((message) => message.role === 'assistant')) {
        throw invalid('turnNotices are allowed only on assistant history items');
      }
      item.turnNotices = normalizeLiveTurnNotices(item.turnNotices, 'history item turnNotices');
    }
  }
  for (const key of ['historyTruncated', 'toolsTruncated', 'busy']) {
    if (typeof state[key] !== 'boolean') throw invalid(`state.${key} must be a boolean`);
  }
  if (state.lastEntryId !== null) assertNonNegativeSafeInteger(state.lastEntryId, 'state.lastEntryId');
  if (state.generation !== null) {
    if (!isPlainObject(state.generation)) throw invalid('state.generation must be null or a plain object');
    rejectUnknownFields(state.generation, new Set(['text', 'truncated', 'attribution', 'blocks']), 'generation');
    assertText(state.generation.text, 'generation text');
    if (typeof state.generation.truncated !== 'boolean') throw invalid('generation truncated must be a boolean');
    if (state.generation.blocks !== undefined) {
      state.generation.blocks = normalizeLiveBlocks(state.generation.blocks, 'generation blocks');
    }
    if (state.generation.attribution !== undefined && state.generation.attribution !== null) {
      state.generation.attribution = normalizeLiveAttribution(state.generation.attribution, ext);
    }
  }
  if (!Array.isArray(state.tools)) throw invalid('state.tools must be an array');
  const toolKeys = ext.durableWaits ? EXTENDED_TOOL_KEYS : LEGACY_TOOL_KEYS;
  for (const tool of state.tools) {
    if (!isPlainObject(tool)) throw invalid('tools must be plain objects');
    rejectUnknownFields(tool, toolKeys, 'tool');
    assertText(tool.callId, 'tool callId');
    assertText(tool.name, 'tool name');
    assertText(tool.status, 'tool status');
    assertText(tool.output, 'tool output');
    if (typeof tool.truncated !== 'boolean') throw invalid('tool truncated must be a boolean');
    for (const key of ['droppedBytes', 'droppedLines']) {
      assertNonNegativeSafeInteger(tool[key], `tool ${key}`);
    }
    if (tool.parentCallId !== undefined) assertText(tool.parentCallId, 'tool parentCallId');
    if (tool.entryId !== undefined) assertNonNegativeSafeInteger(tool.entryId, 'tool entryId');
    checkToolSummaryFields(tool, 'tool');
    if (tool.outcome !== undefined && !TOOL_OUTCOMES.has(tool.outcome)) {
      throw invalid('tool outcome must be ok, error, cancelled or interrupted');
    }
    if (tool.presentation !== undefined) {
      const pres = normalizePresentationForPeer(tool.presentation, ext);
      if (pres.kind === CENTER_FILE_PRESENTATION_KIND) {
        if (!ext.centerFiles) {
          throw invalid('center-file-published presentation requires center-files-v1 extension');
        }
        if (tool.name !== TRUSTED_CENTER_FILE_PUBLISH_TOOL || tool.status !== 'done' || (tool.outcome !== undefined && tool.outcome !== 'ok')) {
          throw invalid('center-file-published presentation is allowed only on completed center_file_upload_workspace tools');
        }
      }
      tool.presentation = pres;
    }
    if (ext.durableWaits) checkDurableWait(tool.durableWait, tool.presentation, tool.name);
  }
  assertNonNegativeSafeInteger(state.queuedCount, 'state.queuedCount');
  if (state.queuedItems !== undefined) {
    state.queuedItems = normalizeQueuedItems(state.queuedItems);
  }
  // Optional on the wire: older Hosts omit it; null means nothing queued/waiting/failed.
  if (state.turnAdmission !== undefined && state.turnAdmission !== null) {
    state.turnAdmission = normalizeTurnAdmissionStatus(state.turnAdmission);
  }
  // Optional on the wire: older Hosts omit it; unlike turnAdmission there is no
  // null sentinel — an explicit null is malformed and rejected.
  if (state.activity !== undefined) {
    state.activity = normalizeBotActivity(state.activity);
  }
  // Optional on the wire: older Hosts and work watches omit it; null means idle/none.
  if (state.learning !== undefined && state.learning !== null) {
    state.learning = normalizeBotLearningState(state.learning);
  }
  if (ext.durableWaits) {
    if (state.durableWaits !== undefined) {
      state.durableWaits = normalizeDurableWaits(state.durableWaits);
    } else if (Object.prototype.hasOwnProperty.call(state, 'durableWaits')) {
      delete state.durableWaits;
    }
  }
  return state;
}

function downgradeAttributionForPeer(attribution, allowHostSources) {
  if (allowHostSources || !attribution || typeof attribution !== 'object' || attribution.kind !== 'host') {
    return attribution;
  }
  if (attribution.sourceType === 'schedule') {
    const { sourceType: _dropped, ...rest } = attribution;
    return rest;
  }
  if (attribution.sourceType === 'task_dispatch') {
    return { ...attribution, sourceType: 'webhook' };
  }
  if (attribution.sourceType === 'google-workspace-assistant') {
    return { ...attribution, sourceType: 'google-workspace-rule' };
  }
  return attribution;
}

function historyApprovalDetails(details, supported) {
  if (details?.presentation?.kind !== GOOGLE_APPROVAL_PRESENTATION_KIND) return details;
  const { presentation, ...rest } = details;
  // A salvaged tool result can contain its last live details after crash/abort. It is not a waiter.
  if (!supported || presentation.status === 'pending' || presentation.status === 'submitting') return rest;
  const safe = projectToolPresentation(details);
  return safe ? { ...rest, presentation: safe } : rest;
}

/** Project before history pagination/chunk serialization; covers both top-level and Code Mode results. */
export function projectGoogleApprovalHistoryEntry(entry, supported) {
  if (!Array.isArray(entry?.model)) return entry;
  const model = entry.model.map((message) => {
    if (message?.role !== 'toolResult' || !isPlainObject(message.details)) return message;
    let details = historyApprovalDetails(message.details, supported);
    if (Array.isArray(details.calls)) {
      const calls = details.calls.map((call) => historyApprovalDetails(call, supported));
      if (calls.some((call, index) => call !== details.calls[index])) details = { ...details, calls };
    }
    return details === message.details ? message : { ...message, details };
  });
  return model.some((message, index) => message !== entry.model[index]) ? { ...entry, model } : entry;
}

function omitPresentationForPeer(presentation, ext) {
  return (!ext.centerFiles && presentation?.kind === CENTER_FILE_PRESENTATION_KIND) ||
    (!ext.googleApproval && presentation?.kind === GOOGLE_APPROVAL_PRESENTATION_KIND);
}

/**
 * Project a live snapshot for a specific peer's negotiated wire extensions.
 * Never mutates the input snapshot. When a peer did not negotiate an extension:
 *  - durableWaits off: omits state.durableWaits and message/tool durableWait
 *    flags so legacy peers neither reject unknown fields nor receive live-only
 *    authority they cannot handle.
 *  - hostSources off: maps schedule -> legacy host (no sourceType),
 *    task_dispatch -> webhook, and google-workspace-assistant -> google-workspace-rule,
 *    while preserving google-workspace-rule and webhook markers expected on D.
 *  - centerFiles off: strips user message.bodyParts (leaving plain text) and
 *    center-file-published presentations on messages, nestedCalls, and tools.
 *  - googleApproval off: strips google-approval from the same presentation lanes.
 */
export function projectLiveSnapshotForPeer(snapshot, peerExtensions) {
  const ext = normalizeLiveExtensions(peerExtensions);
  if (ext.durableWaits && ext.hostSources && ext.googleApproval && ext.centerFiles && ext.turnNotices) return snapshot;
  if (!isPlainObject(snapshot) || !isPlainObject(snapshot.state)) return snapshot;
  const state = snapshot.state;
  let stateChanged = false;
  let nextState = state;
  const cloneState = () => {
    if (!stateChanged) {
      nextState = { ...state };
      stateChanged = true;
    }
    return nextState;
  };
  if (!ext.durableWaits && Object.prototype.hasOwnProperty.call(state, 'durableWaits')) {
    delete cloneState().durableWaits;
  }
  if ((!ext.durableWaits || !ext.hostSources || !ext.centerFiles || !ext.googleApproval || !ext.turnNotices) && Array.isArray(state.history) && state.history.length > 0) {
    let historyChanged = false;
    const nextHistory = state.history.map((item) => {
      if (!isPlainObject(item)) return item;
      let changed = false;
      const nextItem = { ...item };
      if (!ext.hostSources && item.attribution !== undefined && item.attribution !== null) {
        const nextAttr = downgradeAttributionForPeer(item.attribution, false);
        if (nextAttr !== item.attribution) {
          nextItem.attribution = nextAttr;
          changed = true;
        }
      }
      if (!ext.turnNotices && Object.prototype.hasOwnProperty.call(nextItem, 'turnNotices')) {
        delete nextItem.turnNotices;
        changed = true;
      }
      if ((!ext.durableWaits || !ext.centerFiles || !ext.googleApproval) && Array.isArray(item.messages)) {
        let msgsChanged = false;
        const nextMessages = item.messages.map((message) => {
          if (!isPlainObject(message)) return message;
          let msgChanged = false;
          let nextMessage = message;
          if (!ext.durableWaits && Object.prototype.hasOwnProperty.call(nextMessage, 'durableWait')) {
            const { durableWait: _dropped, ...rest } = nextMessage;
            nextMessage = rest;
            msgChanged = true;
          }
          if (!ext.centerFiles && Object.prototype.hasOwnProperty.call(nextMessage, 'bodyParts')) {
            const { bodyParts: _dropped, ...rest } = nextMessage;
            nextMessage = rest;
            msgChanged = true;
          }
          if (omitPresentationForPeer(nextMessage.presentation, ext)) {
            const { presentation: _dropped, ...rest } = nextMessage;
            nextMessage = rest;
            msgChanged = true;
          }
          if (Array.isArray(nextMessage.nestedCalls)) {
            const nested = nextMessage.nestedCalls.map((call) => {
              if (!omitPresentationForPeer(call?.presentation, ext)) return call;
              const { presentation: _dropped, ...rest } = call;
              return rest;
            });
            if (nested.some((call, index) => call !== nextMessage.nestedCalls[index])) {
              nextMessage = { ...nextMessage, nestedCalls: nested };
              msgChanged = true;
            }
          }
          if (msgChanged) msgsChanged = true;
          return nextMessage;
        });
        if (msgsChanged) {
          nextItem.messages = nextMessages;
          changed = true;
        }
      }
      if (changed) historyChanged = true;
      return changed ? nextItem : item;
    });
    if (historyChanged) cloneState().history = nextHistory;
  }
  if (!ext.hostSources && isPlainObject(state.generation) && state.generation.attribution !== undefined && state.generation.attribution !== null) {
    const nextAttr = downgradeAttributionForPeer(state.generation.attribution, false);
    if (nextAttr !== state.generation.attribution) {
      cloneState().generation = { ...state.generation, attribution: nextAttr };
    }
  }
  if ((!ext.durableWaits || !ext.centerFiles || !ext.googleApproval) && Array.isArray(state.tools) && state.tools.length > 0) {
    let toolsChanged = false;
    const nextTools = state.tools.map((tool) => {
      if (!isPlainObject(tool)) return tool;
      let toolChanged = false;
      let nextTool = tool;
      if (!ext.durableWaits && Object.prototype.hasOwnProperty.call(nextTool, 'durableWait')) {
        const { durableWait: _dropped, ...rest } = nextTool;
        nextTool = rest;
        toolChanged = true;
      }
      if (omitPresentationForPeer(nextTool.presentation, ext)) {
        const { presentation: _dropped, ...rest } = nextTool;
        nextTool = rest;
        toolChanged = true;
      }
      if (toolChanged) toolsChanged = true;
      return nextTool;
    });
    if (toolsChanged) cloneState().tools = nextTools;
  }
  return stateChanged ? { ...snapshot, state: nextState } : snapshot;
}

/**
 * Normalize a snapshot frame. Two strict variants are discriminated by the
 * presence of the scopeId field:
 *  - work: carries scopeId, always the target scopeId (a non-empty id; null
 *    is never allowed), and conversationId may be null until the work session
 *    is bound;
 *  - primary: has no scopeId field at all and conversationId is a non-empty
 *    id.
 * The 8 MiB JSON budget is enforced before any traversal of untrusted arrays,
 * so oversized frames are rejected before deep state validation. When a
 * target is supplied, botId and the scopeId presence/value must match exactly.
 */
export function normalizeLiveSnapshot(frame, target, options) {
  if (!isPlainObject(frame)) throw invalid('snapshot frame must be a plain object');
  rejectUnknownFields(frame, new Set(['type', 'botId', 'conversationId', 'sequence', 'state', 'scopeId']), 'snapshot frame');
  if (frame.type !== 'snapshot') throw invalid('snapshot frame type must be snapshot');
  assertId(frame.botId, 'botId');
  assertNonNegativeSafeInteger(frame.sequence, 'snapshot sequence');
  const isWork = frame.scopeId !== undefined;
  if (isWork) {
    assertId(frame.scopeId, 'scopeId'); // null scopeId is never valid
    if (frame.conversationId !== null) {
      assertId(frame.conversationId, 'conversationId');
    }
  } else {
    assertId(frame.conversationId, 'conversationId');
  }
  // Budget first: reject oversized frames before traversing untrusted arrays.
  let json;
  try {
    json = JSON.stringify({
      type: frame.type,
      botId: frame.botId,
      conversationId: frame.conversationId,
      sequence: frame.sequence,
      state: frame.state,
      scopeId: isWork ? frame.scopeId : undefined,
    });
  } catch {
    throw invalid('snapshot frame must be JSON-serializable');
  }
  if (Buffer.byteLength(json, 'utf8') > MAX_LIVE_JSON_BYTES) {
    throw messageError('REQUEST_TOO_LARGE', 'live frame exceeds 8 MiB');
  }
  const ext = resolveValidationExtensions(options);
  const snapshot = {
    type: 'snapshot',
    botId: frame.botId,
    conversationId: frame.conversationId,
    sequence: frame.sequence,
    state: normalizeLiveState(frame.state, ext),
  };
  if (isWork) snapshot.scopeId = frame.scopeId;
  if (target) {
    if (target.kind === 'browser' || target.kind === 'shower') throw invalid('video requires binary frame packets');
    if (target.kind === 'scopes') throw invalid('scopes routes require scope-snapshot or scope-update frames');
    if (frame.botId !== target.botId) throw invalid('snapshot botId does not match target');
    if (target.kind === 'work') {
      if (!isWork) throw invalid('work snapshot must carry scopeId');
      if (frame.scopeId !== target.scopeId) {
        throw invalid('snapshot scopeId does not match target scopeId');
      }
    } else if (isWork) {
      throw invalid('primary snapshot must not carry scopeId');
    }
  }
  return snapshot;
}

// Strict update envelope; primary-only (no scopeId), conversationId never null.
const UPDATE_FRAME_KEYS = new Set(['type', 'botId', 'conversationId', 'sequence', 'baseSequence', 'changes']);

// Smallest state accepted by normalizeLiveState; update changes are overlaid on
// it so each changed field gets exactly the same validation as in a snapshot.
function minimalLiveStateBase() {
  return {
    history: [],
    historyTruncated: false,
    lastEntryId: null,
    generation: null,
    tools: [],
    toolsTruncated: false,
    busy: false,
    queuedCount: 0,
  };
}

/**
 * Normalize a primary field-replacement update frame (primary-delta-v1 only).
 * Every changed key must be a known state field (extension-gated like a
 * snapshot) and each value is validated by the snapshot validator; there is
 * no removal semantics: a field that disappears forces a full snapshot.
 * sequence must advance past baseSequence; whether baseSequence matches the
 * receiver's last frame is checked by each hop, never repaired silently.
 */
export function normalizeLiveUpdate(frame, target, options) {
  if (!isPlainObject(frame)) throw invalid('update frame must be a plain object');
  rejectUnknownFields(frame, UPDATE_FRAME_KEYS, 'update frame');
  if (frame.type !== 'update') throw invalid('update frame type must be update');
  const ext = resolveValidationExtensions(options);
  if (!ext.primaryDelta) throw invalid('update frames require the primary-delta-v1 extension');
  assertId(frame.botId, 'botId');
  assertId(frame.conversationId, 'conversationId');
  assertNonNegativeSafeInteger(frame.sequence, 'update sequence');
  assertNonNegativeSafeInteger(frame.baseSequence, 'update baseSequence');
  if (frame.sequence <= frame.baseSequence) throw invalid('update sequence must advance past baseSequence');
  if (!isPlainObject(frame.changes)) throw invalid('update changes must be a plain object');
  let json;
  try {
    json = JSON.stringify({
      type: frame.type,
      botId: frame.botId,
      conversationId: frame.conversationId,
      sequence: frame.sequence,
      baseSequence: frame.baseSequence,
      changes: frame.changes,
    });
  } catch {
    throw invalid('update frame must be JSON-serializable');
  }
  if (Buffer.byteLength(json, 'utf8') > MAX_LIVE_JSON_BYTES) {
    throw messageError('REQUEST_TOO_LARGE', 'live frame exceeds 8 MiB');
  }
  const keys = Object.keys(frame.changes);
  for (const key of keys) {
    if (!EXTENDED_STATE_KEYS.has(key)) throw invalid(`update changes has unknown field: ${key}`);
    if (frame.changes[key] === undefined) throw invalid(`update change ${key} must carry a value`);
  }
  const merged = normalizeLiveState({ ...minimalLiveStateBase(), ...frame.changes }, ext);
  const changes = {};
  for (const key of keys) changes[key] = merged[key];
  if (target) {
    if (target.kind !== 'primary') throw invalid('update frames are allowed only on primary routes');
    if (frame.botId !== target.botId) throw invalid('update botId does not match target');
  }
  return {
    type: 'update',
    botId: frame.botId,
    conversationId: frame.conversationId,
    sequence: frame.sequence,
    baseSequence: frame.baseSequence,
    changes,
  };
}

const SCOPE_DIRECTORY_ENTRY_KEYS = new Set(['scope', 'authorityDeviceId', 'isAuthority', 'summary']);
const SCOPE_SNAPSHOT_FRAME_KEYS = new Set([
  'type',
  'deviceId',
  'sequence',
  'scopeKind',
  'scopeId',
  'items',
  'deletedScopeIds',
  'truncated',
]);
const SCOPE_UPDATE_FRAME_KEYS = new Set([
  'type',
  'deviceId',
  'sequence',
  'baseSequence',
  'scopeKind',
  'scopeId',
  'upsert',
  'removedScopeIds',
  'deletedScopeIds',
  'truncated',
]);

function normalizeScopeFilterFields(frame, label) {
  let scopeKind;
  if (frame.scopeKind !== undefined) {
    if (frame.scopeKind !== 'room' && frame.scopeKind !== 'dm') {
      throw invalid(`${label} scopeKind must be 'room' or 'dm'`);
    }
    scopeKind = frame.scopeKind;
  }
  let scopeId;
  if (frame.scopeId !== undefined) {
    assertId(frame.scopeId, `${label} scopeId`);
    scopeId = frame.scopeId;
  }
  if (scopeKind !== undefined && scopeId !== undefined) {
    throw invalid(`${label} scopeKind and scopeId are mutually exclusive`);
  }
  return { scopeKind, scopeId };
}

function assertScopeIdList(value, maxLen, label, expectedScopeId) {
  if (!Array.isArray(value) || value.length > maxLen) {
    throw invalid(`${label} must be an array of at most ${maxLen} scopeIds`);
  }
  const seen = new Set();
  const out = [];
  for (const raw of value) {
    assertId(raw, `${label} item`);
    if (seen.has(raw)) throw invalid(`${label} contains duplicate scopeId`);
    if (expectedScopeId !== undefined && raw !== expectedScopeId) {
      throw invalid(`${label} scopeId does not match frame scopeId filter`);
    }
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

export function normalizeScopeDirectoryEntry(entry, label = 'scope directory entry') {
  if (!isPlainObject(entry)) throw invalid(`${label} must be a plain object`);
  rejectUnknownFields(entry, SCOPE_DIRECTORY_ENTRY_KEYS, label);
  const scope = normalizeScope(entry.scope);
  if (scope.deletedAt !== undefined) {
    throw invalid(`${label} active entry must not carry deletedAt`);
  }
  const authorityDeviceId = entry.authorityDeviceId === null ? null : entry.authorityDeviceId;
  if (authorityDeviceId !== null) {
    assertId(authorityDeviceId, `${label}.authorityDeviceId`);
  }
  if (typeof entry.isAuthority !== 'boolean') {
    throw invalid(`${label}.isAuthority must be a boolean`);
  }
  const summary = normalizeScopeSummary(entry.summary, `${label}.summary`);
  return { scope, authorityDeviceId, isAuthority: entry.isAuthority, summary };
}

function normalizeScopeEntriesList(value, { scopeKind, scopeId }, label) {
  if (!Array.isArray(value) || value.length > MAX_SCOPE_DIRECTORY_ITEMS) {
    throw invalid(`${label} must be an array of at most ${MAX_SCOPE_DIRECTORY_ITEMS} entries`);
  }
  if (scopeId !== undefined && value.length > 1) {
    throw invalid(`${label} for a single scopeId must contain at most 1 entry`);
  }
  const seen = new Set();
  const out = [];
  for (const raw of value) {
    const entry = normalizeScopeDirectoryEntry(raw, label);
    const sid = entry.scope.scopeId;
    if (seen.has(sid)) throw invalid(`${label} contains duplicate scopeId`);
    if (scopeKind !== undefined && entry.scope.kind !== scopeKind) {
      throw invalid(`${label} entry kind does not match frame scopeKind filter`);
    }
    if (scopeId !== undefined && sid !== scopeId) {
      throw invalid(`${label} entry scopeId does not match frame scopeId filter`);
    }
    seen.add(sid);
    out.push(entry);
  }
  return out;
}

function assertScopeLiveTargetMatch(target, scopeKind, scopeId, label) {
  if (!target) return;
  if (target.kind !== 'scopes') throw invalid(`${label} is allowed only on scopes routes`);
  if (target.scopeKind !== scopeKind || target.scopeId !== scopeId) {
    throw invalid(`${label} filter does not match target`);
  }
}

export function normalizeScopeSnapshot(frame, target, options) {
  if (!isPlainObject(frame)) throw invalid('scope-snapshot frame must be a plain object');
  rejectUnknownFields(frame, SCOPE_SNAPSHOT_FRAME_KEYS, 'scope-snapshot frame');
  if (frame.type !== 'scope-snapshot') throw invalid('scope-snapshot frame type must be scope-snapshot');
  const ext = resolveValidationExtensions(options);
  if (!ext.scopeDirectory) {
    throw invalid('scope-snapshot frames require the scope-directory-v1 extension');
  }
  assertId(frame.deviceId, 'scope-snapshot deviceId');
  assertNonNegativeSafeInteger(frame.sequence, 'scope-snapshot sequence');
  const { scopeKind, scopeId } = normalizeScopeFilterFields(frame, 'scope-snapshot');
  if (typeof frame.truncated !== 'boolean') {
    throw invalid('scope-snapshot truncated must be a boolean');
  }
  let json;
  try {
    json = JSON.stringify({
      type: frame.type,
      deviceId: frame.deviceId,
      sequence: frame.sequence,
      ...(scopeKind !== undefined ? { scopeKind } : {}),
      ...(scopeId !== undefined ? { scopeId } : {}),
      items: frame.items,
      deletedScopeIds: frame.deletedScopeIds,
      truncated: frame.truncated,
    });
  } catch {
    throw invalid('scope-snapshot frame must be JSON-serializable');
  }
  if (Buffer.byteLength(json, 'utf8') > MAX_SCOPE_LIVE_JSON_BYTES) {
    throw messageError('REQUEST_TOO_LARGE', 'scope live frame exceeds 512 KiB');
  }
  const items = normalizeScopeEntriesList(frame.items, { scopeKind, scopeId }, 'scope-snapshot items');
  const deletedScopeIds = assertScopeIdList(
    frame.deletedScopeIds,
    MAX_SCOPE_DIRECTORY_DELETED,
    'scope-snapshot deletedScopeIds',
    scopeId
  );
  const itemIds = new Set(items.map((item) => item.scope.scopeId));
  for (const sid of deletedScopeIds) {
    if (itemIds.has(sid)) {
      throw invalid('scope-snapshot scopeId cannot be both active and deleted');
    }
  }
  assertScopeLiveTargetMatch(target, scopeKind, scopeId, 'scope-snapshot');
  return {
    type: 'scope-snapshot',
    deviceId: frame.deviceId,
    sequence: frame.sequence,
    ...(scopeKind !== undefined ? { scopeKind } : {}),
    ...(scopeId !== undefined ? { scopeId } : {}),
    items,
    deletedScopeIds,
    truncated: frame.truncated,
  };
}

export function normalizeScopeUpdate(frame, target, options) {
  if (!isPlainObject(frame)) throw invalid('scope-update frame must be a plain object');
  rejectUnknownFields(frame, SCOPE_UPDATE_FRAME_KEYS, 'scope-update frame');
  if (frame.type !== 'scope-update') throw invalid('scope-update frame type must be scope-update');
  const ext = resolveValidationExtensions(options);
  if (!ext.scopeDirectory) {
    throw invalid('scope-update frames require the scope-directory-v1 extension');
  }
  assertId(frame.deviceId, 'scope-update deviceId');
  assertNonNegativeSafeInteger(frame.sequence, 'scope-update sequence');
  assertNonNegativeSafeInteger(frame.baseSequence, 'scope-update baseSequence');
  if (frame.sequence <= frame.baseSequence) {
    throw invalid('scope-update sequence must advance past baseSequence');
  }
  const { scopeKind, scopeId } = normalizeScopeFilterFields(frame, 'scope-update');
  if (frame.truncated !== undefined && typeof frame.truncated !== 'boolean') {
    throw invalid('scope-update truncated must be a boolean');
  }
  let json;
  try {
    json = JSON.stringify({
      type: frame.type,
      deviceId: frame.deviceId,
      sequence: frame.sequence,
      baseSequence: frame.baseSequence,
      ...(scopeKind !== undefined ? { scopeKind } : {}),
      ...(scopeId !== undefined ? { scopeId } : {}),
      upsert: frame.upsert,
      removedScopeIds: frame.removedScopeIds,
      deletedScopeIds: frame.deletedScopeIds,
      ...(frame.truncated !== undefined ? { truncated: frame.truncated } : {}),
    });
  } catch {
    throw invalid('scope-update frame must be JSON-serializable');
  }
  if (Buffer.byteLength(json, 'utf8') > MAX_SCOPE_LIVE_JSON_BYTES) {
    throw messageError('REQUEST_TOO_LARGE', 'scope live frame exceeds 512 KiB');
  }
  const upsert = normalizeScopeEntriesList(frame.upsert, { scopeKind, scopeId }, 'scope-update upsert');
  const removedScopeIds = assertScopeIdList(
    frame.removedScopeIds,
    MAX_SCOPE_DIRECTORY_ITEMS,
    'scope-update removedScopeIds',
    scopeId
  );
  const deletedScopeIds = assertScopeIdList(
    frame.deletedScopeIds,
    MAX_SCOPE_DIRECTORY_DELETED,
    'scope-update deletedScopeIds',
    scopeId
  );
  const upsertIds = new Set(upsert.map((item) => item.scope.scopeId));
  const removedSet = new Set(removedScopeIds);
  for (const sid of removedScopeIds) {
    if (upsertIds.has(sid)) {
      throw invalid('scope-update scopeId cannot appear in both upsert and removedScopeIds');
    }
  }
  for (const sid of deletedScopeIds) {
    if (upsertIds.has(sid) || removedSet.has(sid)) {
      throw invalid('scope-update scopeId cannot appear in deletedScopeIds alongside upsert or removedScopeIds');
    }
  }
  assertScopeLiveTargetMatch(target, scopeKind, scopeId, 'scope-update');
  return {
    type: 'scope-update',
    deviceId: frame.deviceId,
    sequence: frame.sequence,
    baseSequence: frame.baseSequence,
    ...(scopeKind !== undefined ? { scopeKind } : {}),
    ...(scopeId !== undefined ? { scopeId } : {}),
    upsert,
    removedScopeIds,
    deletedScopeIds,
    ...(frame.truncated !== undefined ? { truncated: frame.truncated } : {}),
  };
}

/** Normalize a snapshot, primary-delta update, or scope-directory live frame. */
export function normalizeLiveFrame(frame, target, options) {
  if (isPlainObject(frame)) {
    if (frame.type === 'update') return normalizeLiveUpdate(frame, target, options);
    if (frame.type === 'scope-snapshot') return normalizeScopeSnapshot(frame, target, options);
    if (frame.type === 'scope-update') return normalizeScopeUpdate(frame, target, options);
  }
  return normalizeLiveSnapshot(frame, target, options);
}

/**
 * Project an update for a peer's negotiated extensions with the same rules as
 * projectLiveSnapshotForPeer, applied only to the changed fields. A field the
 * peer cannot see (e.g. durableWaits) is dropped; the result may be empty.
 */
export function projectLiveUpdateForPeer(update, peerExtensions) {
  if (!isPlainObject(update) || !isPlainObject(update.changes)) return update;
  const projected = projectLiveSnapshotForPeer({ state: update.changes }, peerExtensions);
  return projected.state === update.changes ? update : { ...update, changes: projected.state };
}

function normalizeLiveEnd(frame, label) {
  if (typeof frame.reason !== 'string' || !END_REASONS.has(frame.reason)) {
    throw invalid(`${label} reason must be an allowed live end reason`);
  }
  const normalized = { reason: frame.reason };
  if (frame.reason === 'error') {
    if (typeof frame.code !== 'string' || !CONTROL_ERROR_CODES.has(frame.code)) {
      throw invalid(`${label} code must be an allowed control error code`);
    }
    normalized.code = frame.code;
  } else if (frame.code !== undefined) {
    throw invalid(`${label} code is allowed only for the error reason`);
  }
  return normalized;
}

function normalizeDevicesListOptions(frame) {
  let limit = DEFAULT_DIRECTORY_LIMIT;
  if (frame.limit !== undefined) {
    if (!Number.isSafeInteger(frame.limit) || frame.limit < 1 || frame.limit > MAX_DIRECTORY_LIMIT) {
      throw invalid('limit must be a positive integer between 1 and 200');
    }
    limit = frame.limit;
  }
  let cursor = null;
  if (frame.cursor !== undefined && frame.cursor !== null) {
    if (!isPlainObject(frame.cursor)) throw invalid('cursor must be a plain JSON object or null');
    rejectUnknownFields(frame.cursor, new Set(['afterDeviceId']), 'devices-list cursor');
    assertId(frame.cursor.afterDeviceId, 'cursor.afterDeviceId');
    cursor = { afterDeviceId: frame.cursor.afterDeviceId };
  }
  return { limit, cursor };
}

// Relay SQLite side stores deviceId as BINARY; keyset continuation and page
// sort therefore use UTF-8 byte order, not JS UTF-16 code-unit comparison.
function compareDeviceIdAsc(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function normalizeDirectoryItem(item) {
  if (!isPlainObject(item)) throw invalid('device item must be an object');
  rejectUnknownFields(item, new Set(['deviceId', 'online', 'controlProtocol', 'scopeProtocol', 'displayName', 'platform']), 'device item');
  assertId(item.deviceId, 'item.deviceId');
  if (typeof item.online !== 'boolean') throw invalid('item online must be a boolean');
  if (![0, 1, 2].includes(item.controlProtocol) || ![0, 1].includes(item.scopeProtocol)) throw invalid('invalid device protocol');
  if (item.displayName !== undefined && item.displayName !== item.deviceId) normalizeDeviceName(item.displayName);
  if (item.platform !== undefined) normalizeDevicePlatform(item.platform);
  return { ...item, displayName: item.displayName ?? item.deviceId };
}

function normalizeDevicesResult(frame) {
  if (frame.ok === true) {
    rejectUnknownFields(frame, new Set(['type', 'callId', 'ok', 'items', 'nextCursor']), 'devices-result frame');
    assertId(frame.callId, 'callId');
    if (!Array.isArray(frame.items) || frame.items.length > MAX_DIRECTORY_ITEMS) {
      throw invalid('devices-result items must be an array of at most 200 devices');
    }
    const items = [];
    for (const item of frame.items) {
      items.push(normalizeDirectoryItem(item));
    }
    for (let i = 1; i < items.length; i += 1) {
      if (compareDeviceIdAsc(items[i - 1].deviceId, items[i].deviceId) >= 0) {
        throw invalid('devices-result items must ascend by deviceId in UTF-8 byte order');
      }
    }
    // nextCursor must be explicitly present on success (null allowed); a
    // missing field is malformed, never a normal end page.
    if (frame.nextCursor === undefined) {
      throw invalid('devices-result must carry nextCursor');
    }
    let nextCursor = null;
    if (frame.nextCursor !== null) {
      if (!isPlainObject(frame.nextCursor)) throw invalid('nextCursor must be a plain JSON object or null');
      rejectUnknownFields(frame.nextCursor, new Set(['afterDeviceId']), 'devices-result nextCursor');
      assertId(frame.nextCursor.afterDeviceId, 'nextCursor.afterDeviceId');
      if (items.length === 0 || frame.nextCursor.afterDeviceId !== items[items.length - 1].deviceId) {
        throw invalid('nextCursor must reflect the last returned item');
      }
      nextCursor = { afterDeviceId: frame.nextCursor.afterDeviceId };
    }
    return { type: 'devices-result', callId: frame.callId, ok: true, items, nextCursor };
  }
  if (frame.ok === false) {
    rejectUnknownFields(frame, new Set(['type', 'callId', 'ok', 'code']), 'devices-result frame');
    assertId(frame.callId, 'callId');
    if (typeof frame.code !== 'string' || !CONTROL_ERROR_CODES.has(frame.code)) {
      throw invalid('devices-result code must be an allowed control error code');
    }
    return { type: 'devices-result', callId: frame.callId, ok: false, code: frame.code };
  }
  throw invalid('devices-result ok must be a boolean');
}

function normalizeVideoAck(frame, idField, options) {
  rejectUnknownFields(frame, new Set(['type', idField, 'seq']), 'live-ack frame');
  const ext = resolveValidationExtensions(options);
  if (!ext.browserScreencast ||
      !isBrowserStreamId(frame[idField]) || !isBrowserStreamSeq(frame.seq)) {
    throw invalid('invalid stream acknowledgement');
  }
  return { type: 'live-ack', [idField]: frame[idField], seq: frame.seq };
}

function normalizeWireLiveTarget(frame, idField, options) {
  const target = normalizeLiveTarget(frame.target);
  const ext = resolveValidationExtensions(options);
  if (target.googleApproval && !ext.googleApproval) {
    throw invalid('googleApproval requires google-approval-v1 extension');
  }
  if (target.kind === 'shower' && (!ext.showerVideo || !isBrowserStreamId(frame[idField]))) {
    throw invalid('Shower video extension or stream ID is missing');
  }
  if (target.kind === 'browser' && (!ext.browserScreencast ||
      !isBrowserStreamId(frame[idField]))) {
    throw invalid('browser screencast extension or stream ID is missing');
  }
  if (target.kind === 'scopes' && !resolveValidationExtensions(options).scopeDirectory) {
    throw invalid('scope-directory-v1 extension is required for scopes live target');
  }
  return target;
}

/**
 * Parse live subscription and directory frames sent by a relay client.
 * Throws INVALID_ARGUMENT on any protocol violation.
 */
export function readLiveClientFrame(parsed, options) {
  if (!isPlainObject(parsed)) throw invalid('live frame must be an object');
  switch (parsed.type) {
    case 'live-open': {
      rejectUnknownFields(parsed, new Set(['type', 'watchId', 'targetDeviceId', 'target']), 'live-open frame');
      assertId(parsed.watchId, 'watchId');
      assertId(parsed.targetDeviceId, 'targetDeviceId');
      return {
        type: 'live-open',
        watchId: parsed.watchId,
        targetDeviceId: parsed.targetDeviceId,
        target: normalizeWireLiveTarget(parsed, 'watchId', options),
      };
    }
    case 'live-cancel': {
      rejectUnknownFields(parsed, new Set(['type', 'watchId']), 'live-cancel frame');
      assertId(parsed.watchId, 'watchId');
      return { type: 'live-cancel', watchId: parsed.watchId };
    }
    case 'live-ack':
      return normalizeVideoAck(parsed, 'watchId', options);
    case 'devices-list': {
      rejectUnknownFields(parsed, new Set(['type', 'callId', 'limit', 'cursor', 'names']), 'devices-list frame');
      assertId(parsed.callId, 'callId');
      const { limit, cursor } = normalizeDevicesListOptions(parsed);
      if (parsed.names !== undefined && parsed.names !== 1) throw invalid('names must be 1');
      return { type: 'devices-list', callId: parsed.callId, limit, cursor, names: parsed.names };
    }
    case 'device-rename': {
      rejectUnknownFields(parsed, new Set(['type', 'callId', 'deviceId', 'displayName']), 'device-rename frame');
      assertId(parsed.callId, 'callId');
      assertId(parsed.deviceId, 'deviceId');
      return { type: 'device-rename', callId: parsed.callId, deviceId: parsed.deviceId, displayName: normalizeDeviceName(parsed.displayName) };
    }
    default:
      throw invalid('unknown live client frame type');
  }
}

/**
 * Parse a live frame sent by a Host to the relay: live-frame(routeId) or
 * live-end(routeId). Throws INVALID_ARGUMENT on any protocol violation.
 */
export function readLiveHostFrame(parsed, options) {
  if (!isPlainObject(parsed)) throw invalid('live frame must be an object');
  switch (parsed.type) {
    case 'live-frame': {
      rejectUnknownFields(parsed, new Set(['type', 'routeId', 'frame']), 'live-frame frame');
      assertId(parsed.routeId, 'routeId');
      return { type: 'live-frame', routeId: parsed.routeId, frame: normalizeLiveFrame(parsed.frame, undefined, options) };
    }
    case 'live-end': {
      rejectUnknownFields(parsed, new Set(['type', 'routeId', 'reason', 'code']), 'live-end frame');
      assertId(parsed.routeId, 'routeId');
      return { type: 'live-end', routeId: parsed.routeId, ...normalizeLiveEnd(parsed, 'live-end') };
    }
    default:
      throw invalid('unknown live host frame type');
  }
}

/**
 * Parse a live frame sent by the relay server: live-request, live-cancel
 * (routeId), live-frame, live-end(watchId,targetDeviceId) or
 * devices-result. Throws INVALID_ARGUMENT on any protocol violation.
 */
export function readLiveServerFrame(parsed, options) {
  if (!isPlainObject(parsed)) throw invalid('live frame must be an object');
  switch (parsed.type) {
    case 'live-request': {
      rejectUnknownFields(parsed, new Set(['type', 'routeId', 'fromDeviceId', 'target', 'delta']), 'live-request frame');
      assertId(parsed.routeId, 'routeId');
      assertId(parsed.fromDeviceId, 'fromDeviceId');
      const target = normalizeWireLiveTarget(parsed, 'routeId', options);
      // delta:true is the relay's statement that both hops negotiated
      // primary-delta-v1 for this primary route; it is never implied.
      if (parsed.delta !== undefined &&
          (parsed.delta !== true || !resolveValidationExtensions(options).primaryDelta || target.kind !== 'primary')) {
        throw invalid('live-request delta requires primary-delta-v1 on a primary route');
      }
      return {
        type: 'live-request',
        routeId: parsed.routeId,
        fromDeviceId: parsed.fromDeviceId,
        target,
        ...(parsed.delta === true ? { delta: true } : {}),
      };
    }
    case 'live-cancel': {
      rejectUnknownFields(parsed, new Set(['type', 'routeId']), 'live-cancel frame');
      assertId(parsed.routeId, 'routeId');
      return { type: 'live-cancel', routeId: parsed.routeId };
    }
    case 'live-ack':
      return normalizeVideoAck(parsed, 'routeId', options);
    case 'live-frame': {
      rejectUnknownFields(parsed, new Set(['type', 'watchId', 'targetDeviceId', 'frame']), 'live-frame frame');
      assertId(parsed.watchId, 'watchId');
      assertId(parsed.targetDeviceId, 'targetDeviceId');
      return {
        type: 'live-frame',
        watchId: parsed.watchId,
        targetDeviceId: parsed.targetDeviceId,
        frame: normalizeLiveFrame(parsed.frame, undefined, options),
      };
    }
    case 'live-end': {
      rejectUnknownFields(parsed, new Set(['type', 'watchId', 'targetDeviceId', 'reason', 'code']), 'live-end frame');
      assertId(parsed.watchId, 'watchId');
      assertId(parsed.targetDeviceId, 'targetDeviceId');
      return {
        type: 'live-end',
        watchId: parsed.watchId,
        targetDeviceId: parsed.targetDeviceId,
        ...normalizeLiveEnd(parsed, 'live-end'),
      };
    }
    case 'devices-result':
      return normalizeDevicesResult(parsed);
    case 'device-renamed': {
      assertId(parsed.callId, 'callId');
      if (parsed.ok === true) {
        rejectUnknownFields(parsed, new Set(['type', 'callId', 'ok', 'item']), 'device-renamed frame');
        return { type: parsed.type, callId: parsed.callId, ok: true, item: normalizeDirectoryItem(parsed.item) };
      }
      rejectUnknownFields(parsed, new Set(['type', 'callId', 'ok', 'code']), 'device-renamed frame');
      if (parsed.ok !== false || (parsed.code !== 'DEVICE_NOT_FOUND' && !CONTROL_ERROR_CODES.has(parsed.code))) throw invalid('invalid device-renamed failure');
      return { type: parsed.type, callId: parsed.callId, ok: false, code: parsed.code };
    }
    default:
      throw invalid('unknown live server frame type');
  }
}
