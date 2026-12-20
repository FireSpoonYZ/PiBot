import {
  extractCenterFileRefs,
  isUuid,
  normalizeBodyParts,
} from '../../center-contract/files.js';
import { centerText as t } from '../../web/src/center-admin/transport.ts';
import { isMessageWriteRejection } from '../../host-core/message-write-rejection.js';
import { terminalPendingRejection } from '../../host-core/pending-record-state.js';
import {
  matchesComposerSubmission,
  matchesSubmissionOwner,
  sameComposerInput,
} from '../../web/src/connection/composerReceipt.ts';
import { sameBusinessKey } from '../../web/src/connection/identity.ts';
import { DesktopRemoteError, toError } from '../../web/src/connection/remoteError.ts';
import type {
  BodyPart,
  PendingCursor,
  PendingListPage,
  PendingRecord,
  PendingState,
  PrimarySubmission,
  RemoteControlOutcome,
} from '../../web/src/connection/types.ts';
import type {
  ImageAttachment,
  PendingBusinessKey,
  PendingEnqueueInput,
  TurnDeliveryMode,
} from '../../host-core/index.js';
import { assertId, invalidArg, isPlainObject, isValidId, isWellFormedString, rejectUnknownFields, utf8Bytes } from './validation.ts';

export const MAX_PENDING_RECORDS = 200;

const MAX_TEXT_BYTES = 262_144;
const MAX_RECEIPT_BYTES = 1_048_576; // 1 MiB
const MAX_ATTACHMENTS = 16;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 200;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png']);
const VALID_STATES = new Set<PendingState>(['pending', 'sending', 'unconfirmed', 'accepted', 'rejected']);
const PRIMARY_ENQUEUE_KEYS = new Set([
  'kind',
  'targetDeviceId',
  'botId',
  'requestId',
  'text',
  'attachments',
  'delivery',
  'bodyParts',
]);
const PRIMARY_KEY_FIELDS = new Set(['kind', 'targetDeviceId', 'botId', 'requestId']);
const LIST_OPTION_KEYS = new Set(['state', 'limit', 'cursor']);
const CURSOR_KEYS = new Set(['deviceId', 'state', 'afterId']);

export type PrimaryPendingRecord = Extract<PendingRecord, { kind: 'primary' }>;
type PrimaryEnqueueInput = Extract<PendingEnqueueInput, { kind: 'primary' }>;
type PrimaryBusinessKey = Extract<PendingBusinessKey, { kind: 'primary' }>;

export interface PrimarySubmitParams {
  botId: string;
  requestId: string;
  text: string;
  attachments?: string[];
  delivery?: TurnDeliveryMode;
  bodyParts?: BodyPart[];
}

export type PrimaryPendingRemoteCall = {
  (targetDeviceId: string, method: 'submit', params: PrimarySubmitParams): Promise<unknown>;
  (
    targetDeviceId: string,
    method: 'getSubmission',
    params: { botId: string; requestId: string },
  ): Promise<unknown>;
};

export interface MemoryPendingOutbox {
  enqueue(input: unknown): Promise<PrimaryPendingRecord>;
  get(id: unknown): Promise<PrimaryPendingRecord | null>;
  getByKey(key: unknown): Promise<PrimaryPendingRecord | null>;
  list(options?: unknown): Promise<PendingListPage>;
  send(id: unknown): Promise<PrimaryPendingRecord>;
  reconcile(id: unknown): Promise<PrimaryPendingRecord>;
  cancel(id: unknown): Promise<PrimaryPendingRecord>;
  close(): void;
}

export interface MemoryPendingOutboxOptions {
  clientId: string;
  call: PrimaryPendingRemoteCall;
  maxRecords?: number;
}

function closedError(outcome: RemoteControlOutcome = 'not-sent'): DesktopRemoteError {
  return new DesktopRemoteError({ code: 'NOT_CONNECTED', message: t('聊天会话已结束', 'The chat session has ended'), outcome });
}

function assertUuid(value: unknown, name: string): string {
  if (!isUuid(value)) {
    throw invalidArg(`${name} must be a UUID`);
  }
  return value;
}

function normalizeAttachments(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ATTACHMENTS) {
    throw invalidArg(`attachments must be an array of 1-${MAX_ATTACHMENTS} attachment IDs`);
  }
  const out: string[] = [];
  for (const id of value) {
    if (typeof id !== 'string' || !SHA256_HEX_RE.test(id)) {
      throw invalidArg('attachments[] must be lowercase 64-character hex SHA-256 IDs');
    }
    out.push(id);
  }
  return out;
}

function normalizePrimaryEnqueueInput(raw: unknown): PrimaryEnqueueInput {
  if (!isPlainObject(raw)) {
    throw invalidArg('enqueue input must be an object');
  }
  if (raw.kind !== 'primary') {
    throw invalidArg("web pending outbox only supports kind 'primary'");
  }
  rejectUnknownFields(raw, PRIMARY_ENQUEUE_KEYS, 'enqueue input');
  const targetDeviceId = assertId(raw.targetDeviceId, 'targetDeviceId');
  const botId = assertId(raw.botId, 'botId');
  const requestId = assertId(raw.requestId, 'requestId');

  if (raw.delivery !== undefined && raw.delivery !== 'followUp' && raw.delivery !== 'steer') {
    throw invalidArg("delivery must be 'followUp' or 'steer'");
  }
  if (typeof raw.text !== 'string' || !isWellFormedString(raw.text) || utf8Bytes(raw.text) > MAX_TEXT_BYTES) {
    throw invalidArg(`text must be a well-formed string of at most ${MAX_TEXT_BYTES} UTF-8 bytes`);
  }
  const attachments = raw.attachments === undefined ? undefined : normalizeAttachments(raw.attachments);
  let bodyParts: BodyPart[] | undefined;
  if (raw.bodyParts !== undefined) {
    try {
      bodyParts = normalizeBodyParts(raw.bodyParts, raw.text);
    } catch (err) {
      throw invalidArg(err instanceof Error ? err.message : 'invalid bodyParts');
    }
  }
  const hasAttachments = attachments !== undefined && attachments.length > 0;
  const hasFileRefs = bodyParts !== undefined && extractCenterFileRefs(bodyParts).length > 0;
  if (!hasAttachments && !hasFileRefs && raw.text.trim() === '') {
    throw invalidArg(`text must be a well-formed non-blank string of at most ${MAX_TEXT_BYTES} UTF-8 bytes`);
  }

  const normalized: PrimaryEnqueueInput = {
    kind: 'primary',
    targetDeviceId,
    botId,
    requestId,
    text: raw.text,
  };
  if (attachments !== undefined) normalized.attachments = attachments;
  if (raw.delivery === 'steer') normalized.delivery = 'steer';
  if (bodyParts !== undefined) normalized.bodyParts = bodyParts;
  return normalized;
}

function normalizePrimaryBusinessKey(raw: unknown): PrimaryBusinessKey {
  if (!isPlainObject(raw) || raw.kind !== 'primary') {
    throw invalidArg("pending key must be an object with kind 'primary'");
  }
  rejectUnknownFields(raw, PRIMARY_KEY_FIELDS, 'pending key');
  return {
    kind: 'primary',
    targetDeviceId: assertId(raw.targetDeviceId, 'targetDeviceId'),
    botId: assertId(raw.botId, 'botId'),
    requestId: assertId(raw.requestId, 'requestId'),
  };
}

function normalizeListOptions(
  raw: unknown,
  clientId: string,
): { limit: number; state: PendingState | null; cursor: PendingCursor | null } {
  const options = raw === undefined ? {} : raw;
  if (!isPlainObject(options)) {
    throw invalidArg('list options must be an object');
  }
  rejectUnknownFields(options, LIST_OPTION_KEYS, 'list options');

  let limit = DEFAULT_LIST_LIMIT;
  if (options.limit !== undefined) {
    if (typeof options.limit !== 'number' || !Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > MAX_LIST_LIMIT) {
      throw invalidArg(`limit must be a positive integer between 1 and ${MAX_LIST_LIMIT}`);
    }
    limit = options.limit;
  }

  let state: PendingState | null = null;
  if (options.state !== undefined && options.state !== null) {
    if (typeof options.state !== 'string' || !VALID_STATES.has(options.state as PendingState)) {
      throw invalidArg('state must be one of pending, sending, unconfirmed, accepted, rejected');
    }
    state = options.state as PendingState;
  }

  let cursor: PendingCursor | null = null;
  if (options.cursor !== undefined && options.cursor !== null) {
    if (!isPlainObject(options.cursor)) {
      throw invalidArg('cursor must be an object');
    }
    rejectUnknownFields(options.cursor, CURSOR_KEYS, 'cursor');
    const cursorDeviceId = assertId(options.cursor.deviceId, 'cursor.deviceId');
    if (cursorDeviceId !== clientId) {
      throw invalidArg('cursor deviceId does not match pending client device');
    }
    const rawCursorState = options.cursor.state;
    if (rawCursorState !== null && rawCursorState !== undefined) {
      if (typeof rawCursorState !== 'string' || !VALID_STATES.has(rawCursorState as PendingState)) {
        throw invalidArg('cursor.state must be null or one of pending, sending, unconfirmed, accepted, rejected');
      }
    }
    if ((rawCursorState ?? null) !== state) {
      throw invalidArg('cursor state must equal the list state filter');
    }
    const afterId = assertUuid(options.cursor.afterId, 'cursor.afterId');
    cursor = { deviceId: cursorDeviceId, state, afterId };
  }

  return { limit, state, cursor };
}

function isValidAttachmentMeta(value: unknown): value is ImageAttachment {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== 'string' || !SHA256_HEX_RE.test(value.id)) return false;
  if (typeof value.name !== 'string' || !isWellFormedString(value.name)) return false;
  if (typeof value.mimeType !== 'string' || !IMAGE_MIME_TYPES.has(value.mimeType)) return false;
  for (const field of ['size', 'width', 'height'] as const) {
    const n = value[field];
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return false;
  }
  return true;
}

type ReceiptValidation =
  | { kind: 'accepted'; receipt: Record<string, unknown> }
  | { kind: 'contradiction' }
  | { kind: 'malformed' };

function validatePrimaryReceipt(value: unknown, record: PrimaryPendingRecord): ReceiptValidation {
  if (!isPlainObject(value)) return { kind: 'malformed' };
  if (!isValidId(value.botId) || !isValidId(value.requestId)) return { kind: 'malformed' };
  if (!matchesSubmissionOwner(value, value.botId, value.requestId)) return { kind: 'malformed' };

  const echoed = value as PrimarySubmission & {
    targetDeviceId?: unknown;
    text?: unknown;
    delivery?: unknown;
  };
  if (echoed.conversationId !== null && !isValidId(echoed.conversationId)) return { kind: 'malformed' };
  if (echoed.answerText !== null && !isWellFormedString(echoed.answerText)) return { kind: 'malformed' };
  if (echoed.reason !== null && !isWellFormedString(echoed.reason)) return { kind: 'malformed' };

  const admission = echoed.admission;
  if (admission?.error && (!isWellFormedString(admission.error.code) || !isWellFormedString(admission.error.message))) {
    return { kind: 'malformed' };
  }

  let normalizedAttachments: ImageAttachment[] | undefined;
  if (echoed.attachments !== undefined && echoed.attachments !== null) {
    if (!Array.isArray(echoed.attachments) || echoed.attachments.length > MAX_ATTACHMENTS) {
      return { kind: 'malformed' };
    }
    normalizedAttachments = [];
    for (const item of echoed.attachments) {
      if (!isValidAttachmentMeta(item)) return { kind: 'malformed' };
      normalizedAttachments.push({
        id: item.id,
        name: item.name,
        mimeType: item.mimeType,
        size: item.size,
        width: item.width,
        height: item.height,
      });
    }
  }

  let normalizedBodyParts: BodyPart[] | undefined;
  if (echoed.bodyParts !== undefined && echoed.bodyParts !== null) {
    try {
      normalizedBodyParts = normalizeBodyParts(echoed.bodyParts);
    } catch {
      return { kind: 'malformed' };
    }
  }

  if (echoed.targetDeviceId !== undefined && !isValidId(echoed.targetDeviceId)) return { kind: 'malformed' };
  if (echoed.text !== undefined && (typeof echoed.text !== 'string' || !isWellFormedString(echoed.text))) {
    return { kind: 'malformed' };
  }
  if (echoed.delivery !== undefined && echoed.delivery !== 'followUp' && echoed.delivery !== 'steer') {
    return { kind: 'malformed' };
  }

  if (!matchesComposerSubmission(echoed, record)) {
    return { kind: 'contradiction' };
  }

  const receipt: Record<string, unknown> = {
    botId: echoed.botId,
    conversationId: echoed.conversationId,
    requestId: echoed.requestId,
    submissionId: echoed.submissionId,
    status: echoed.status,
    answerText: echoed.answerText,
    reason: echoed.reason,
  };
  if (admission !== undefined && admission !== null) {
    receipt.admission = {
      requestId: admission.requestId,
      phase: admission.phase,
      ...(admission.source !== undefined ? { source: admission.source } : {}),
      ...(admission.error !== undefined
        ? { error: { code: admission.error.code, message: admission.error.message } }
        : {}),
    };
  }
  if (normalizedAttachments !== undefined) receipt.attachments = normalizedAttachments;
  if (normalizedBodyParts !== undefined) receipt.bodyParts = normalizedBodyParts;

  if (utf8Bytes(JSON.stringify(receipt)) > MAX_RECEIPT_BYTES) {
    return { kind: 'malformed' };
  }
  return { kind: 'accepted', receipt };
}

function classifyCallError(err: unknown): { code: string; outcome: RemoteControlOutcome } {
  const remote = toError(err);
  return { code: remote.code, outcome: remote.outcome };
}

export function createMemoryPendingOutbox(options: MemoryPendingOutboxOptions): MemoryPendingOutbox {
  const clientId = assertId(options.clientId, 'clientId');
  const maxRecords =
    typeof options.maxRecords === 'number' && Number.isSafeInteger(options.maxRecords) && options.maxRecords >= 1
      ? options.maxRecords
      : MAX_PENDING_RECORDS;
  const call = options.call;

  const records = new Map<string, PrimaryPendingRecord>();
  const locks = new Map<string, Promise<unknown>>();
  let closed = false;

  function assertOpen(): void {
    if (closed) throw closedError('not-sent');
  }

  function findByBusinessKey(key: PrimaryBusinessKey): PrimaryPendingRecord | null {
    for (const record of records.values()) {
      if (sameBusinessKey(record, key)) return record;
    }
    return null;
  }

  // Only settled history records may be evicted; unresolved rows stay intact until reconciled or cancelled.
  function evictOneIfNeeded(): boolean {
    if (records.size < maxRecords) return true;
    for (const record of records.values()) {
      if (locks.has(record.id)) continue;
      if (record.state === 'accepted' || terminalPendingRejection(record) !== null) {
        records.delete(record.id);
        return true;
      }
    }
    for (const record of records.values()) {
      if (locks.has(record.id)) continue;
      if (record.state === 'rejected' && record.lastError?.outcome !== 'unconfirmed') {
        records.delete(record.id);
        return true;
      }
    }
    return false;
  }

  // Serialize send/reconcile/cancel per record so concurrent calls for one requestId never double-submit.
  function scheduleRowOperation<T>(id: string, task: () => Promise<T>): Promise<T> {
    const prev = locks.get(id) ?? Promise.resolve();
    const run = prev.then(() => task());
    const guarded = run.catch(() => {});
    locks.set(id, guarded);
    void guarded.then(() => {
      if (locks.get(id) === guarded) locks.delete(id);
    });
    return run;
  }

  function updateRecord(
    record: PrimaryPendingRecord,
    patch: {
      state?: PendingState;
      receipt?: Record<string, unknown> | null;
      lastError?: { code: string; outcome: RemoteControlOutcome } | null;
    },
  ): PrimaryPendingRecord {
    if (record.state === 'accepted' && patch.state !== undefined && patch.state !== 'accepted') {
      return record;
    }
    if (patch.state !== undefined) record.state = patch.state;
    if (patch.receipt !== undefined) record.receipt = patch.receipt;
    if (patch.lastError !== undefined) record.lastError = patch.lastError;
    record.updatedAt = new Date().toISOString();
    return record;
  }

  type ReadRemoteResult =
    | { action: 'accepted'; receipt: Record<string, unknown> }
    | { action: 'contradiction' }
    | { action: 'missing' }
    | { action: 'failure'; error: { code: string; outcome: RemoteControlOutcome } };

  async function readRemote(record: PrimaryPendingRecord): Promise<ReadRemoteResult> {
    let result: unknown;
    try {
      result = await call(record.targetDeviceId, 'getSubmission', {
        botId: record.botId,
        requestId: record.requestId,
      });
    } catch (err) {
      if (closed) throw closedError('unconfirmed');
      const classified = classifyCallError(err);
      if (classified.code === 'SUBMISSION_NOT_FOUND' && classified.outcome === 'responded') {
        return { action: 'missing' };
      }
      return { action: 'failure', error: classified };
    }
    if (closed) throw closedError('unconfirmed');
    if (result === null) return { action: 'missing' };
    if (result === undefined) {
      return { action: 'failure', error: { code: 'BAD_RESPONSE', outcome: 'responded' } };
    }
    const validated = validatePrimaryReceipt(result, record);
    if (validated.kind === 'accepted') return { action: 'accepted', receipt: validated.receipt };
    if (validated.kind === 'contradiction') return { action: 'contradiction' };
    return { action: 'failure', error: { code: 'BAD_RESPONSE', outcome: 'responded' } };
  }

  async function reconcileOnce(
    record: PrimaryPendingRecord,
  ): Promise<{ action: ReadRemoteResult['action']; record: PrimaryPendingRecord }> {
    const res = await readRemote(record);
    if (res.action === 'accepted') {
      return {
        action: 'accepted',
        record: updateRecord(record, { state: 'accepted', receipt: res.receipt, lastError: null }),
      };
    }
    if (res.action === 'contradiction') {
      return {
        action: 'contradiction',
        record: updateRecord(record, {
          state: 'rejected',
          receipt: null,
          lastError: { code: 'REQUEST_CONFLICT', outcome: 'responded' },
        }),
      };
    }
    if (res.action === 'failure') {
      // Preserve original rejection evidence on read failures.
      if (record.state === 'rejected') return { action: 'failure', record };
      return {
        action: 'failure',
        record: updateRecord(record, { state: record.state, receipt: null, lastError: res.error }),
      };
    }
    return { action: 'missing', record };
  }

  async function doReconcile(id: string): Promise<PrimaryPendingRecord> {
    assertOpen();
    const record = records.get(id);
    if (!record) throw invalidArg('pending record not found');
    if (record.state === 'accepted' || terminalPendingRejection(record) !== null) {
      return structuredClone(record);
    }
    const { record: updated } = await reconcileOnce(record);
    return structuredClone(updated);
  }

  async function doSend(id: string): Promise<PrimaryPendingRecord> {
    assertOpen();
    let record = records.get(id);
    if (!record) throw invalidArg('pending record not found');
    if (record.state === 'accepted' || terminalPendingRejection(record) !== null) {
      return structuredClone(record);
    }
    // A failed lookup never authorizes retrying a rejected row with an unconfirmed error.
    if (record.state === 'rejected' && record.lastError?.outcome === 'unconfirmed') {
      return structuredClone(record);
    }
    if (record.state === 'unconfirmed' || record.state === 'sending') {
      const { action, record: reconciled } = await reconcileOnce(record);
      record = reconciled;
      if (action !== 'missing') return structuredClone(record);
    }
    assertOpen();

    updateRecord(record, { state: 'sending' });

    const submitParams: PrimarySubmitParams = {
      botId: record.botId,
      requestId: record.requestId,
      text: record.text,
      ...(record.attachments !== undefined ? { attachments: [...record.attachments] } : {}),
      ...(record.delivery === 'steer' ? { delivery: 'steer' } : {}),
      ...(record.bodyParts !== undefined ? { bodyParts: structuredClone(record.bodyParts) } : {}),
    };

    let dispatched: unknown;
    try {
      dispatched = await call(record.targetDeviceId, 'submit', submitParams);
    } catch (err) {
      if (closed) throw closedError('unconfirmed');
      const lastError = classifyCallError(err);
      const nextState: PendingState =
        lastError.outcome === 'not-sent'
          ? 'pending'
          : isMessageWriteRejection('primary', lastError)
            ? 'rejected'
            : 'unconfirmed';
      updateRecord(record, { state: nextState, receipt: null, lastError });
      return structuredClone(record);
    }

    if (closed) throw closedError('unconfirmed');

    const validated = validatePrimaryReceipt(dispatched, record);
    if (validated.kind === 'accepted') {
      updateRecord(record, { state: 'accepted', receipt: validated.receipt, lastError: null });
    } else if (validated.kind === 'contradiction') {
      updateRecord(record, {
        state: 'rejected',
        receipt: null,
        lastError: { code: 'REQUEST_CONFLICT', outcome: 'responded' },
      });
    } else {
      updateRecord(record, {
        state: 'unconfirmed',
        receipt: null,
        lastError: { code: 'BAD_RESPONSE', outcome: 'responded' },
      });
    }
    return structuredClone(record);
  }

  async function doCancel(id: string): Promise<PrimaryPendingRecord> {
    assertOpen();
    const record = records.get(id);
    if (!record) throw invalidArg('pending record not found');
    if (terminalPendingRejection(record) === 'cancelled') {
      return structuredClone(record);
    }
    if (record.state !== 'pending') {
      throw new DesktopRemoteError({
        code: 'REQUEST_CONFLICT',
        message: `cannot cancel pending record in state ${record.state}`,
        outcome: 'responded',
      });
    }
    updateRecord(record, {
      state: 'rejected',
      receipt: null,
      lastError: { code: 'CANCELLED', outcome: 'not-sent' },
    });
    return structuredClone(record);
  }

  return {
    async enqueue(rawInput: unknown): Promise<PrimaryPendingRecord> {
      assertOpen();
      const normalized = normalizePrimaryEnqueueInput(rawInput);
      const existing = findByBusinessKey(normalized);
      if (existing) {
        if (sameComposerInput(existing, normalized)) {
          return structuredClone(existing);
        }
        throw new DesktopRemoteError({
          code: 'REQUEST_CONFLICT',
          message: 'requestId already used with different text, attachments, or bodyParts',
          outcome: 'responded',
        });
      }
      if (!evictOneIfNeeded()) {
        throw new DesktopRemoteError({
          code: 'STORE_FAILED',
          message: t('发送记录已满，请先处理待发送或未确认的消息。', 'Send records are full. Resolve unsent or unconfirmed messages first.'),
          outcome: 'not-sent',
        });
      }
      const now = new Date().toISOString();
      const record: PrimaryPendingRecord = {
        id: crypto.randomUUID(),
        deviceId: clientId,
        ...normalized,
        state: 'pending',
        receipt: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      };
      records.set(record.id, record);
      return structuredClone(record);
    },

    async get(rawId: unknown): Promise<PrimaryPendingRecord | null> {
      assertOpen();
      const id = assertUuid(rawId, 'id');
      const record = records.get(id);
      return record ? structuredClone(record) : null;
    },

    async getByKey(rawKey: unknown): Promise<PrimaryPendingRecord | null> {
      assertOpen();
      const key = normalizePrimaryBusinessKey(rawKey);
      const record = findByBusinessKey(key);
      return record ? structuredClone(record) : null;
    },

    async list(rawOptions?: unknown): Promise<PendingListPage> {
      assertOpen();
      const { limit, state, cursor } = normalizeListOptions(rawOptions, clientId);
      const ordered = [...records.values()]
        .filter((record) => {
          if (state !== null && record.state !== state) return false;
          if (cursor !== null && !(record.id > cursor.afterId)) return false;
          return true;
        })
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      const hasMore = ordered.length > limit;
      const pageRows = hasMore ? ordered.slice(0, limit) : ordered;
      const nextCursor: PendingCursor | null = hasMore
        ? { deviceId: clientId, state, afterId: pageRows[pageRows.length - 1].id }
        : null;
      return {
        items: structuredClone(pageRows),
        nextCursor,
      };
    },

    async send(rawId: unknown): Promise<PrimaryPendingRecord> {
      assertOpen();
      const id = assertUuid(rawId, 'id');
      return scheduleRowOperation(id, () => doSend(id));
    },

    async reconcile(rawId: unknown): Promise<PrimaryPendingRecord> {
      assertOpen();
      const id = assertUuid(rawId, 'id');
      return scheduleRowOperation(id, () => doReconcile(id));
    },

    async cancel(rawId: unknown): Promise<PrimaryPendingRecord> {
      assertOpen();
      const id = assertUuid(rawId, 'id');
      return scheduleRowOperation(id, () => doCancel(id));
    },

    close(): void {
      if (closed) return;
      closed = true;
      records.clear();
      locks.clear();
    },
  };
}
