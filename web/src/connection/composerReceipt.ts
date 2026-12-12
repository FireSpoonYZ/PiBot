import { terminalPendingRejection } from '../../../host-core/pending-record-state.js';
import { toError } from './remoteError.ts';
import { sameBrokerSession, sameBusinessKey } from './identity.ts';
import type {
  PendingBusinessKey, PendingCursor, PendingEnqueueInput, PendingListPage, PendingRecord, PendingState, PrimarySubmission,
} from '../../../host-core/index.js';
import { bodyPartsEqual, readBodyParts } from '../center-files/bodyParts.ts';
import type { DesktopIdentity, DesktopViewApi } from './types.ts';

type PrimaryInput = Extract<PendingEnqueueInput, { kind: 'primary' }>;
type SubmissionInput = Omit<PrimaryInput, 'kind' | 'targetDeviceId'> & { targetDeviceId?: string };
export type ComposerRecordDisposition = 'queued' | 'accepted' | 'rejected' | 'unconfirmed';

export function composerRecordDisposition(state: PendingState): ComposerRecordDisposition {
  switch (state) {
    case 'pending': return 'queued'; // Durable locally, not a Host submission.
    case 'accepted': case 'rejected': return state;
    default: return 'unconfirmed';
  }
}

export function shouldRestoreComposerRejection(record: PendingRecord): boolean {
  const terminal = terminalPendingRejection(record);
  return record.state === 'rejected' && (!terminal || terminal === 'conflict');
}

function sameIds(a: readonly string[] = [], b: readonly string[] = []): boolean {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((id, i) => id === b[i]);
}

function sameParts(value: unknown, input: Pick<PrimaryInput, 'text' | 'bodyParts'>): boolean {
  const parts = value == null ? [] : readBodyParts(value);
  const expected = input.bodyParts == null ? [] : readBodyParts(input.bodyParts, input.text);
  return !!parts && !!expected && bodyPartsEqual(parts, expected);
}

/** Voice is transcribed on the Host. Its client can verify the request and receipt, but not compare an invented transcript. */
export function matchesSubmissionOwner(value: unknown, botId: string, requestId: string): value is PrimarySubmission {
  if (!value || typeof value !== 'object' || !botId || !requestId) return false;
  const r = value as PrimarySubmission;
  return r.botId === botId && r.requestId === requestId &&
    ['queued', 'placed', 'done', 'unanswered'].includes(r.status) &&
    (r.conversationId === null || (typeof r.conversationId === 'string' && !!r.conversationId.trim())) &&
    (r.submissionId === null || Number.isSafeInteger(r.submissionId) && r.submissionId > 0) &&
    (r.answerText === null || typeof r.answerText === 'string') && (r.reason === null || typeof r.reason === 'string') &&
    (r.admission == null || (r.admission.requestId === requestId && ['queued', 'checking', 'synchronizing', 'failed'].includes(r.admission.phase) &&
      (r.admission.source === undefined || r.admission.source === 'primary' || r.admission.source === 'background') &&
      (r.admission.error === undefined || (typeof r.admission.error?.code === 'string' && typeof r.admission.error?.message === 'string'))));
}

/** Old Hosts omit payload echoes; a present echo must agree, even on a terminal receipt. */
export function matchesComposerSubmission(value: unknown, input: SubmissionInput): value is PrimarySubmission {
  if (!matchesSubmissionOwner(value, input.botId, input.requestId) || typeof input.text !== 'string') return false;
  if ((input.bodyParts != null && !readBodyParts(input.bodyParts, input.text)) ||
      (input.attachments != null && (!Array.isArray(input.attachments) || !input.attachments.every(id => typeof id === 'string' && id))) ||
      (input.delivery !== undefined && input.delivery !== 'followUp' && input.delivery !== 'steer')) return false;
  const r = value as PrimarySubmission & { targetDeviceId?: unknown; text?: unknown; delivery?: unknown };
  if ((r.targetDeviceId !== undefined && input.targetDeviceId !== undefined && r.targetDeviceId !== input.targetDeviceId) ||
      (r.text !== undefined && r.text !== input.text) || (r.delivery !== undefined && r.delivery !== (input.delivery ?? 'followUp'))) return false;
  if (r.bodyParts != null && !sameParts(r.bodyParts, input)) return false;
  return r.attachments == null || (Array.isArray(r.attachments) && sameIds(r.attachments.map(a => a?.id), input.attachments));
}

/** A native submission ID or a terminal status supersedes an old admission failure. */
export function matchesAwaitingAdmission(value: unknown, input: SubmissionInput): value is PrimarySubmission {
  return matchesComposerSubmission(value, input) && value.status === 'queued' && value.submissionId === null;
}

function sameSubmissionIdentity(a: PrimarySubmission, b: PrimarySubmission): boolean {
  return a.botId === b.botId && a.requestId === b.requestId &&
    (a.submissionId === null || b.submissionId === null || a.submissionId === b.submissionId) &&
    (a.conversationId === null || b.conversationId === null || a.conversationId === b.conversationId);
}

export function canAdvanceComposerSubmission(previous: PrimarySubmission | undefined, next: PrimarySubmission): boolean {
  if (!previous) return true;
  if (!sameSubmissionIdentity(previous, next) || previous.status === 'done' || previous.status === 'unanswered') return false;
  return next.status !== 'queued' || (previous.status === 'queued' && (previous.submissionId === null || next.submissionId !== null));
}

export function sameComposerInput(candidate: PendingEnqueueInput, input: PendingEnqueueInput): boolean {
  if (!sameBusinessKey(candidate, input) || candidate.text !== input.text || !sameParts(candidate.bodyParts, input)) return false;
  return input.kind === 'primary'
    ? candidate.kind === 'primary' && sameIds(candidate.attachments, input.attachments) && (candidate.delivery ?? 'followUp') === (input.delivery ?? 'followUp')
    : candidate.kind === 'room' && (candidate.replyTo ?? null) === (input.replyTo ?? null);
}

export function matchesComposerInput(record: PendingRecord, input: PendingEnqueueInput): boolean {
  return typeof record.id === 'string' && !!record.id.trim() && sameComposerInput(record, input);
}

/** The durable row settles delivery. Only a scoped, valid nested Host receipt can update the conversation. */
export function acceptedComposerSubmission(record: PendingRecord): PrimarySubmission | null {
  return record.kind === 'primary' && record.state === 'accepted' && matchesComposerSubmission(record.receipt, record)
    ? record.receipt : null;
}

export function composerReceiptIdentityCurrent(api: DesktopViewApi, identity: DesktopIdentity): boolean {
  return sameBrokerSession(api.identity, identity);
}

export interface ReconcileOutcome {
  action: 'finished' | 'kept' | 'unconfirmed';
  disposition: ComposerRecordDisposition;
  found: boolean;
  recordId: string | null;
  recordState: PendingState | null;
  errorCode: string | null;
  restoreRejected: boolean;
  receipt: PrimarySubmission | null;
  note: string | null;
}

export function keepComposerReceipt(note: string, action: 'kept' | 'unconfirmed' = 'kept'): ReconcileOutcome {
  return { action, disposition: 'unconfirmed', found: false, recordId: null, recordState: null, errorCode: null, restoreRejected: false, receipt: null, note };
}

function observed(record: PendingRecord | null, receipt: PrimarySubmission | null): ReconcileOutcome {
  const disposition = record && !receipt ? composerRecordDisposition(record.state) : 'accepted';
  return { action: disposition === 'unconfirmed' ? 'kept' : 'finished', disposition, found: true, recordId: record?.id ?? null,
    recordState: record?.state ?? null, errorCode: record?.lastError?.code ?? null,
    restoreRejected: disposition === 'rejected' && !!record && shouldRestoreComposerRejection(record), receipt, note: null };
}

/** null means absent. A stale or incomplete search must not authorize a weaker lookup. */
export async function findPendingRecord(
  api: DesktopViewApi,
  identity: DesktopIdentity,
  current: () => boolean,
  matches: (record: PendingRecord) => boolean,
  key?: PendingBusinessKey,
): Promise<PendingRecord | null | undefined> {
  const valid = () => current() && composerReceiptIdentityCurrent(api, identity);
  if (!valid()) return;
  if (key) {
    try {
      const row = await api.pending(identity, 'pending_get', { key });
      if (!valid()) return;
      if (row === null) return null;
      return row && matches(row) ? row : undefined;
    } catch (error) {
      // Only a legacy broker's explicit rejection of this field permits a bounded scan.
      const e = toError(error);
      if (e.code !== 'INVALID_ARGUMENT' || e.outcome !== 'not-sent' ||
          !e.message.endsWith('pending_get params has unknown field: key')) throw error;
    }
  }
  let cursor: PendingCursor | null = null;
  for (let n = 0; n < 20 && valid(); n++) {
    const page: PendingListPage = await api.pending(identity, 'pending_list', { options: { limit: 50, cursor } });
    if (!valid()) return;
    const record = page.items.find(matches);
    if (record) return record;
    if (!page.nextCursor) return null;
    cursor = page.nextCursor;
  }
}

/** Read only. A row is unique by business key; a conflicting row or incomplete search bars the weaker Host fallback. */
export async function readComposerReceipt(api: DesktopViewApi, identity: DesktopIdentity, input: PendingEnqueueInput,
  pendingId: string | null, current: () => boolean, knownReceipt?: PrimarySubmission): Promise<ReconcileOutcome> {
  const valid = () => current() && input.targetDeviceId === identity.targetDeviceId && composerReceiptIdentityCurrent(api, identity);
  const stale = () => keepComposerReceipt('连接、会话或发送请求已改变，未应用查询结果。');
  const conflict = () => keepComposerReceipt('找到的记录与冻结请求不符；保持未确认与锁，不会自动补发。');
  if (!valid()) return stale();
  if (knownReceipt && (input.kind !== 'primary' || !matchesComposerSubmission(knownReceipt, input))) return conflict();
  const clientId = api.snapshot?.clientId;
  const matches = (row: PendingRecord) => (clientId === undefined || row.deviceId === clientId) && matchesComposerInput(row, input);
  let record = pendingId ? await api.pending(identity, 'pending_get', { id: pendingId }) : null;
  if (!valid()) return stale();
  if (record === null) {
    const { kind, targetDeviceId } = input;
    const key: PendingBusinessKey = kind === 'primary'
      ? { kind, targetDeviceId, botId: input.botId, requestId: input.requestId }
      : { kind, targetDeviceId, scopeId: input.scopeId, messageId: input.messageId };
    const found = await findPendingRecord(api, identity, current,
      item => item.id === pendingId || sameBusinessKey(item, input), key);
    if (!valid()) return stale();
    if (found === undefined) return keepComposerReceipt('发送记录未核实，保持未确认与锁。', 'unconfirmed');
    record = found;
  }
  if (record !== null) {
    if (!record || (pendingId !== null && record.id !== pendingId) || !matches(record)) return conflict();
    if (!knownReceipt && api.transportConnected && (record.state === 'sending' || record.state === 'unconfirmed')) {
      const id = record.id;
      record = await api.pending(identity, 'pending_reconcile', { id });
      if (!valid()) return stale();
      if (!record || record.id !== id || !matches(record)) return conflict();
    }
    const receipt = acceptedComposerSubmission(record);
    if (knownReceipt && receipt && !sameSubmissionIdentity(knownReceipt, receipt)) return conflict();
    return observed(record, receipt && canAdvanceComposerSubmission(knownReceipt, receipt) ? receipt : knownReceipt ?? null);
  }
  if (knownReceipt) return observed(null, knownReceipt);
  if (input.kind === 'primary' && api.transportConnected) {
    const receipt = await api.call(identity, 'getSubmission', { botId: input.botId, requestId: input.requestId });
    if (!valid()) return stale();
    if (matchesComposerSubmission(receipt, input)) return observed(null, receipt);
    if (receipt) return conflict();
  }
  return keepComposerReceipt('未找到匹配的发送记录；保持未确认与锁，不会自动补发。', 'unconfirmed');
}
