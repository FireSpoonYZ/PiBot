import type { PendingRecord } from '../../../host-core/index.js';
import type { ChatComposerAttempt, ChatComposerHandle, ChatComposerState } from './chatComposer';
import type { DesktopIdentity, DesktopViewApi } from './types';

type DeliveryResult =
  | { kind: 'not-sent' | 'enqueue-unknown' | 'send-unknown'; error: unknown }
  | { kind: 'enqueue-empty' }
  | { kind: 'queued-offline' }
  | { kind: 'record'; record: PendingRecord };

export async function deliverComposerAttempt(
  api: DesktopViewApi,
  identity: DesktopIdentity,
  composer: ChatComposerState,
  { handle, attempt }: { handle: ChatComposerHandle; attempt: ChatComposerAttempt },
  onQueued: (record: PendingRecord) => void,
  isCurrent?: () => boolean,
): Promise<DeliveryResult> {
  let queued: PendingRecord;
  try {
    // A stale handler can start an attempt with a newer owner for the same target. Never borrow that generation.
    queued = await api.pending(identity, 'pending_enqueue', { input: attempt.input });
  } catch (error) {
    const notSent = error !== null && typeof error === 'object' && 'outcome' in error && error.outcome === 'not-sent';
    return { kind: notSent ? 'not-sent' : 'enqueue-unknown', error };
  }

  if (!queued) return { kind: 'enqueue-empty' };
  // Publish the durable ID before checking the live connection; a view exception is not an RPC failure.
  const id = queued.id;
  composer.setPending(handle, id);
  onQueued(queued);
  if (!api.transportConnected || (isCurrent && !isCurrent())) return { kind: 'queued-offline' };

  try {
    return { kind: 'record', record: await api.pending(identity, 'pending_send', { id }) };
  } catch (error) {
    return { kind: 'send-unknown', error };
  }
}
