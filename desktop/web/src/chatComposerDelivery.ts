import type { PendingEnqueueInput, PendingRecord } from '../../../host-core/index.js';
import { composerRecordDisposition, matchesComposerInput } from '../../../web/src/connection/composerReceipt.ts';
import type { HostSubmission } from '../../../web/src/native';
import type { ChatComposerAttempt, ChatComposerHandle, ChatComposerState } from './chatComposer';
import type { DesktopIdentity, DesktopViewApi } from './types';

type Started = { handle: ChatComposerHandle; attempt: ChatComposerAttempt };
type DeliveryResult =
  | { kind: 'not-sent' | 'enqueue-unknown' | 'send-unknown'; error: unknown }
  | { kind: 'enqueue-empty' }
  | { kind: 'queued-offline' }
  | { kind: 'record'; record: PendingRecord };

export function composerConnectionCurrent(api: DesktopViewApi, identity: DesktopIdentity): boolean {
  const current = api.identity;
  return current?.kind === identity.kind && current.profileId === identity.profileId &&
    current.generation === identity.generation && (current.kind === 'relay' || current.targetDeviceId === identity.targetDeviceId);
}

function matchesDelivery(record: PendingRecord | null, input: PendingEnqueueInput, clientId?: string, id?: string): record is PendingRecord {
  return !!record && !Array.isArray(record) && typeof record.id === 'string' && !!record.id.trim() &&
    (clientId === undefined || record.deviceId === clientId) && (id === undefined || record.id === id) && matchesComposerInput(record, input);
}

export async function deliverComposerAttempt(
  api: DesktopViewApi,
  identity: DesktopIdentity,
  composer: Pick<ChatComposerState, 'setPending'> & Partial<Pick<ChatComposerState, 'hasAttempt'>>,
  { handle, attempt }: Started,
  onQueued: (record: PendingRecord) => void,
  isCurrent?: () => boolean,
): Promise<DeliveryResult> {
  const clientId = api.snapshot?.clientId;
  let queued: PendingRecord;
  try {
    // Never borrow a newer attempt owner's connection generation for an old handler.
    queued = await api.pending(identity, 'pending_enqueue', { input: attempt.input });
  } catch (error) {
    const notSent = error !== null && typeof error === 'object' && 'outcome' in error && error.outcome === 'not-sent';
    return { kind: notSent ? 'not-sent' : 'enqueue-unknown', error };
  }
  if (!queued) return { kind: 'enqueue-empty' };
  if (!matchesDelivery(queued, attempt.input, clientId)) return { kind: 'enqueue-unknown', error: new Error('Unmatched pending_enqueue record') };
  if (composer.hasAttempt?.(handle) === false) return { kind: 'record', record: queued };
  const id = queued.id;
  composer.setPending(handle, id);
  onQueued(queued);
  // Idempotent enqueue can return an older row. Never dispatch a retry from the composer.
  if (queued.state !== 'pending') return { kind: 'record', record: queued };
  if (!api.transportConnected || (isCurrent && !isCurrent()) || !composerConnectionCurrent(api, identity)) {
    return { kind: 'queued-offline' };
  }
  try {
    const sent = await api.pending(identity, 'pending_send', { id });
    if (!matchesDelivery(sent, attempt.input, queued.deviceId, id)) throw new Error('Unmatched pending_send record');
    return { kind: 'record', record: sent };
  } catch (error) {
    return { kind: 'send-unknown', error };
  }
}

type Settlement =
  | { kind: 'superseded' }
  | { kind: 'not-sent'; error: unknown }
  | { kind: 'unconfirmed'; error?: unknown }
  | { kind: 'queued' | 'rejected'; record: PendingRecord }
  | { kind: 'accepted'; record: PendingRecord; receipt: HostSubmission | null };

/** A matching durable row settles the lock. Only matching Host details may update the optimistic turn/admission. */
function acceptedSubmission(record: PendingRecord): HostSubmission | null {
  const receipt = record.receipt as Partial<HostSubmission> | null;
  if (record.kind !== 'primary' || !receipt || receipt.botId !== record.botId || receipt.requestId !== record.requestId) return null;
  if (!['queued', 'placed', 'done', 'unanswered'].includes(receipt.status ?? '')) return null;
  if (receipt.conversationId !== null && !(typeof receipt.conversationId === 'string' && receipt.conversationId.trim())) return null;
  if (receipt.submissionId !== null && !(typeof receipt.submissionId === 'number' && Number.isSafeInteger(receipt.submissionId) && receipt.submissionId > 0)) return null;
  if (receipt.answerText !== null && typeof receipt.answerText !== 'string') return null;
  if (receipt.reason !== null && typeof receipt.reason !== 'string') return null;
  const admission = receipt.admission;
  if (admission != null && (admission.requestId !== record.requestId || !['queued', 'checking', 'synchronizing', 'failed'].includes(admission.phase) ||
      (admission.source !== undefined && admission.source !== 'primary' && admission.source !== 'background') ||
      (admission.error !== undefined && (typeof admission.error?.code !== 'string' || typeof admission.error?.message !== 'string')))) return null;
  return receipt as HostSubmission;
}

/** Execute one user send. Settle the original handle before returning any result to view callbacks. */
export async function settleComposerAttempt(
  api: DesktopViewApi,
  identity: DesktopIdentity,
  composer: ChatComposerState,
  started: Started,
  onQueued: (record: PendingRecord) => void,
  isCurrent: () => boolean,
  beforeEnqueue?: () => Promise<void>,
): Promise<Settlement> {
  const { handle } = started;
  const ownsAttempt = () => composer.hasAttempt(handle);
  let result: DeliveryResult | undefined;
  let published: PendingRecord | undefined;
  if (beforeEnqueue) {
    if (!ownsAttempt()) return { kind: 'superseded' };
    try {
      await beforeEnqueue();
      if (!isCurrent() || !composerConnectionCurrent(api, identity) || !api.transportConnected) throw new Error('Connection or editor changed before enqueue');
    } catch (error) { result = { kind: 'not-sent', error }; }
  }
  if (!ownsAttempt()) return { kind: 'superseded' };
  if (!result) {
    try {
      result = await deliverComposerAttempt(api, identity, composer, started, record => {
        published = record;
        if (ownsAttempt() && composerConnectionCurrent(api, identity)) onQueued(record);
      }, () => ownsAttempt() && isCurrent());
    } catch (error) {
      // A view callback stopped dispatch. Its exception is not evidence that enqueue failed.
      result = published ? { kind: 'record', record: published } : { kind: 'enqueue-unknown', error };
      if (published) {
        try { if (isCurrent()) api.reportError(error); } catch { /* Diagnostics cannot change delivery evidence. */ }
      }
    }
  }
  if (!ownsAttempt()) return { kind: 'superseded' };
  if (result.kind === 'not-sent' && composer.releaseIfNotSent(handle, true).ok) return { kind: 'not-sent', error: result.error };
  const record = result.kind === 'record' ? result.record : result.kind === 'queued-offline' ? published : undefined;
  if (record) {
    const kind = composerRecordDisposition(record.state);
    if (kind !== 'unconfirmed') {
      composer.finishSend(handle, kind === 'rejected' && record.lastError?.code !== 'CANCELLED');
      return kind === 'accepted' ? { kind, record, receipt: acceptedSubmission(record) } : { kind, record };
    }
  }
  composer.markUnconfirmed(handle);
  return { kind: 'unconfirmed', error: 'error' in result ? result.error : undefined };
}
