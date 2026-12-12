import { terminalPendingRejection } from '../../host-core/pending-record-state.js';
import { compactComposerParts, flattenBodyParts, hasCenterFileRefs, mergeBodyPartsList, plainTextToBodyParts } from './center-files/bodyParts.ts';
import type { BodyPart } from '../../center-contract/index.js';
import type {
  AbortBotResult, ImageAttachment, PendingCursor, PendingListPage, PendingRecord,
  WithdrawnTurnItem, WithdrawQueuedResult,
} from '../../host-core/index.js';
import {
  composerReceiptIdentityCurrent, matchesComposerInput, matchesComposerSubmission,
} from './connection/composerReceipt.ts';
import type { DesktopIdentity, DesktopViewApi } from './connection/types.ts';
import {
  IMAGE_MAX_COUNT, IMAGE_MAX_TOTAL_BYTES, mergeWithdrawnIntoDraft, resolveAttachmentMetasByIds, type UnifiedQueuedStripItem,
} from './composerFlowControl.ts';

type PendingPrimary = Extract<PendingRecord, { kind: 'primary' }>;
export type QueueRecallItem = Pick<UnifiedQueuedStripItem, 'source' | 'requestId' | 'outboxRecord'>;
type RecalledInput = Pick<WithdrawnTurnItem, 'requestId' | 'text' | 'attachments' | 'bodyParts'>;

function samePendingRow(rec: PendingRecord | null | undefined, row: PendingPrimary, clientId?: string): rec is PendingPrimary {
  return !!rec && rec.kind === 'primary' && rec.id === row.id && rec.deviceId === row.deviceId &&
    (clientId === undefined || rec.deviceId === clientId) && matchesComposerInput(rec, row);
}

function isConfirmedHostHandoff(rec: PendingPrimary): boolean {
  return rec.state === 'accepted' && matchesComposerSubmission(rec.receipt, rec);
}

export function mergeRecalledParts(
  existingText: string, existingParts: readonly BodyPart[], recalledTexts: readonly string[],
  recalledParts: readonly (readonly BodyPart[] | undefined)[] = [],
): { text: string; bodyParts: BodyPart[] } {
  const chunks: BodyPart[][] = [];
  for (let i = 0; i < Math.max(recalledTexts.length, recalledParts.length); i++) {
    const text = recalledTexts[i];
    const parts = compactComposerParts(recalledParts[i] ?? []);
    const flat = flattenBodyParts(parts);
    if ((!text || flat === text) && (hasCenterFileRefs(parts) || flat.trim())) chunks.push(parts);
    else if (text?.trim()) chunks.push(plainTextToBodyParts(text));
  }
  if (!hasCenterFileRefs(existingParts) && !chunks.some(hasCenterFileRefs)) {
    const text = mergeWithdrawnIntoDraft(existingText, chunks.map(flattenBodyParts));
    return { text, bodyParts: plainTextToBodyParts(text) };
  }
  const existing = existingParts.length ? existingParts : plainTextToBodyParts(existingText);
  if (!chunks.length || hasCenterFileRefs(existing) || flattenBodyParts(existing).trim()) chunks.push([...existing]);
  const bodyParts = compactComposerParts(mergeBodyPartsList(chunks, '\n'));
  return { text: flattenBodyParts(bodyParts), bodyParts };
}

export interface QueueRecallEditor {
  focus?(): void;
  current(): boolean;
  attachments(): readonly ImageAttachment[];
  merge(texts: string[], images: ImageAttachment[], parts: (BodyPart[] | undefined)[]): void;
  /** pending_cancel is idempotent; overlapping stop/recall replies may confirm the same original input. */
  handled: Set<string>;
}

export type QueueRecallMode = 'manual' | 'stop';

/** Stop restores withdrawn queued input to the owning normal draft even while a history edit is open. */
export function isQueueRecallEditorCurrent(
  mode: QueueRecallMode,
  draftCurrent: () => boolean,
  isEditingHistory: () => boolean,
): boolean {
  return draftCurrent() && (mode === 'stop' || !isEditingHistory());
}

interface OutboxTarget {
  api: DesktopViewApi;
  identity: DesktopIdentity;
  botId: string;
}
export type CaptureRemoteQueueEditor = (
  target: OutboxTarget,
  current: () => boolean,
  mode?: QueueRecallMode,
  restore?: boolean,
) => QueueRecallEditor | null;

interface QueueRecallTarget {
  botId: string;
  editor: QueueRecallEditor | null;
  outbox?: OutboxTarget;
  fetchAttachment: Parameters<typeof resolveAttachmentMetasByIds>[1];
  onConfirmed?(requestId: string): void;
  t(zh: string, en: string): string;
}

export async function listPendingForRecall({ api, identity, botId }: OutboxTarget) {
  const records: PendingPrimary[] = [];
  let cursor: PendingCursor | null = null;
  for (let i = 0; i < 10; i++) {
    const page: PendingListPage = await api.pending(identity, 'pending_list', { options: { state: 'pending', limit: 50, cursor } });
    for (const rec of page.items) {
      if (rec.kind === 'primary' && rec.state === 'pending' && rec.targetDeviceId === identity.targetDeviceId && rec.botId === botId) records.push(rec);
    }
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  return { records, truncated: Boolean(cursor) };
}

function fittingImages(ids: readonly string[], fetched: Map<string, ImageAttachment>, existing: readonly ImageAttachment[]) {
  const occupied = new Map(existing.map(image => [image.id, image]));
  let bytes = [...occupied.values()].reduce((sum, image) => sum + image.size, 0);
  const images: ImageAttachment[] = [];
  for (const id of new Set(ids)) {
    const image = fetched.get(id);
    if (!image) continue;
    if (!occupied.has(id)) {
      if (occupied.size >= IMAGE_MAX_COUNT || bytes + image.size > IMAGE_MAX_TOTAL_BYTES) continue;
      occupied.set(id, image);
      bytes += image.size;
    }
    images.push(image);
  }
  return images;
}

function matchesOutboxTarget(row: PendingPrimary, target: QueueRecallTarget, outbox: OutboxTarget): boolean {
  const clientId = outbox.api.snapshot?.clientId;
  return row.kind === 'primary' && typeof row.id === 'string' && Boolean(row.id.trim()) &&
    typeof row.requestId === 'string' && Boolean(row.requestId.trim()) &&
    outbox.botId === target.botId && row.botId === target.botId &&
    row.targetDeviceId === outbox.identity.targetDeviceId &&
    (clientId === undefined || row.deviceId === clientId);
}

/** One user action. Keep confirmed local input even if a later Host request fails. */
function collectRecall(target: QueueRecallTarget, restore: boolean) {
  const { editor, outbox, t } = target;
  const local = new Map<string, PendingPrimary>();
  const host = new Map<string, WithdrawnTurnItem>();
  const verified = new Map<string, ImageAttachment>();
  const issues = new Set<string>();
  const outboxSessionCurrent = () => !outbox || composerReceiptIdentityCurrent(outbox.api, outbox.identity);
  const current = () => editor?.current() === true && outboxSessionCurrent();
  const problem = (label: string, error: unknown) => issues.add(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  async function fetchImages(ids: readonly string[]) {
    const known = new Map(verified);
    const needed = [...new Set(ids)].filter(id => !known.has(id)).slice(0, IMAGE_MAX_COUNT);
    for (const image of await resolveAttachmentMetasByIds(needed, target.fetchAttachment)) known.set(image.id, image);
    return known;
  }
  async function prepareImages(row: PendingPrimary): Promise<ImageAttachment[] | null> {
    if (!restore || !row.attachments?.length) return [];
    if (!editor || !current()) return null;
    const ids = row.attachments;
    if (new Set([...editor.attachments().map(a => a.id), ...verified.keys(), ...ids]).size <= IMAGE_MAX_COUNT) {
      const known = await fetchImages(ids);
      if (!current()) return null;
      const images = fittingImages(ids, known, [...editor.attachments(), ...verified.values()]);
      if (images.length === new Set(ids).size) return images;
    }
    issues.add(t('图片不可读取或输入框容量不足，包含这些图片的待发送记录未取消。', 'Images unavailable or composer full; affected pending messages were not cancelled.'));
    return null;
  }
  function reserveImages(images: ImageAttachment[]) {
    for (const image of images) verified.set(image.id, image);
  }
  async function cancelPending(row: PendingPrimary, onHandedOff?: (requestId: string) => void) {
    if (!editor || !current()) return;
    if (!outbox || !matchesOutboxTarget(row, target, outbox)) {
      issues.add(t('待发送记录已变化，未再次取消。', 'Pending record changed; not cancelled again.'));
      return;
    }
    const { api, identity } = outbox;
    const clientId = api.snapshot?.clientId;
    try {
      // A stale strip row is not a new successful cancellation (cancel alone also returns old terminal rows).
      const rec = await api.pending(identity, 'pending_get', { id: row.id });
      if (!current()) return;
      if (!samePendingRow(rec, row, clientId)) {
        issues.add(t('待发送记录已变化，未再次取消。', 'Pending record changed; not cancelled again.'));
        return;
      }
      if (isConfirmedHostHandoff(rec)) {
        if (onHandedOff) onHandedOff(row.requestId);
        else issues.add(t('待发送记录已变化，未再次取消。', 'Pending record changed; not cancelled again.'));
        return;
      }
      if (rec.state !== 'pending') {
        issues.add(t('待发送记录已变化，未再次取消。', 'Pending record changed; not cancelled again.'));
        return;
      }
      const images = await prepareImages(rec);
      if (!images || !current()) return;
      let result: PendingRecord | null = null;
      try {
        result = await api.pending(identity, 'pending_cancel', { id: rec.id });
      } catch (cancelError) {
        if (!current()) return;
        if (onHandedOff) {
          const latest = await api.pending(identity, 'pending_get', { id: rec.id }).catch(() => null);
          if (!current()) return;
          if (samePendingRow(latest, row, clientId) && isConfirmedHostHandoff(latest)) {
            onHandedOff(row.requestId);
            return;
          }
        }
        if (!current()) return;
        problem(t('本机取消未确认', 'Local cancellation not confirmed'), cancelError);
        return;
      }
      if (samePendingRow(result, rec, clientId) && terminalPendingRejection(result) === 'cancelled') {
        local.set(result.requestId, result);
        reserveImages(images);
        return;
      }
      if (!current()) return;
      if (onHandedOff && samePendingRow(result, row, clientId) && isConfirmedHostHandoff(result)) {
        onHandedOff(row.requestId);
        return;
      }
      issues.add(t('未确认待发送记录已在本机取消。', 'Local pending cancellation not confirmed.'));
    } catch (error) {
      if (!current()) return;
      problem(t('本机取消未确认', 'Local cancellation not confirmed'), error);
    }
  }
  function addHost(result: AbortBotResult, requestId?: string) {
    if (!result || result.botId !== target.botId) throw new Error(t('Host 回复目标不匹配。', 'Host reply target mismatch.'));
    for (const item of result.withdrawn ?? []) {
      if (item.requestId && (requestId === undefined || item.requestId === requestId)) host.set(item.requestId, item);
    }
  }
  async function finish() {
    const items = new Map<string, RecalledInput>(host);
    for (const [id, row] of local) if (!items.has(id)) items.set(id, row);
    if (editor && current()) {
      for (const id of items.keys()) target.onConfirmed?.(id);
      const rows = [...items.values()].filter(row => !editor.handled.has(row.requestId));
      if (restore && rows.length) {
        const ids = [...new Set(rows.flatMap(row => row.attachments ?? []))];
        // Reserve verified local images first; a stop can return more Host images than the editor can accept.
        const ordered = [...ids.filter(id => verified.has(id)), ...ids.filter(id => !verified.has(id))];
        const known = await fetchImages(ordered);
        if (current()) {
          const fresh = rows.filter(row => !editor.handled.has(row.requestId));
          const freshIds = new Set(fresh.flatMap(row => row.attachments ?? []));
          const images = fittingImages(ordered.filter(id => freshIds.has(id)), known, editor.attachments());
          if (images.length !== freshIds.size) issues.add(t('消息已撤回，部分图片不可读取或输入框容量不足，未能回填。', 'Messages withdrawn; some images were unavailable or did not fit in the composer.'));
          if (fresh.length) {
            editor.merge(fresh.map(row => row.text), images, fresh.map(row => row.bodyParts));
            for (const row of fresh) editor.handled.add(row.requestId);
          }
        }
      } else if (!restore) {
        for (const row of rows) editor.handled.add(row.requestId);
      }
    }
    if (restore && items.size && !current()) issues.add(t('消息已撤回，原输入框已切换，未回填。', 'Messages withdrawn; the original composer changed and was not updated.'));
    if (issues.size) throw new Error([...issues].join('\n'));
    return [...items.keys()];
  }
  return { cancelPending, prepareImages, reserveImages, addHost, hasHost: (id: string) => host.has(id), current, finish, issues, problem };
}

/** Freeze the clicked request IDs; follow confirmed outbox-to-Host handoffs by exact requestId only. */
export async function recallQueuedSnapshot(
  target: QueueRecallTarget, items: readonly QueueRecallItem[],
  withdraw: (requestId: string) => Promise<WithdrawQueuedResult>, restore = true,
) {
  const snapshot = structuredClone(items);
  const recall = collectRecall(target, restore);
  const hostIds = new Set(snapshot.filter(item => item.source === 'host' && item.requestId?.trim()).map(item => item.requestId));
  const restoreInputs = new Map<string, PendingPrimary>();
  const checked = new Set<string>();
  for (const { source, requestId, outboxRecord } of snapshot) {
    if (!recall.current()) break;
    if (outboxRecord && requestId && outboxRecord.requestId === requestId) {
      if (target.outbox && matchesOutboxTarget(outboxRecord, target, target.outbox)) restoreInputs.set(requestId, outboxRecord);
      if (!checked.has(outboxRecord.id)) {
        checked.add(outboxRecord.id);
        await recall.cancelPending(outboxRecord, id => hostIds.add(id));
      }
    } else if (source === 'outbox') {
      recall.issues.add(target.t('待发送记录已变化，未再次取消。', 'Pending record changed; not cancelled again.'));
    }
  }
  for (const id of hostIds) {
    if (!recall.current()) break;
    try {
      const row = restoreInputs.get(id);
      const images = row ? await recall.prepareImages(row) : [];
      if (!images || !recall.current()) continue;
      const res = await withdraw(id);
      recall.addHost(res, id);
      if (recall.hasHost(id)) recall.reserveImages(images);
      else recall.issues.add(target.t('Host 未确认撤回该消息。', 'Host did not confirm withdrawal of this message.'));
    } catch (error) {
      recall.problem(target.t('远端撤回未确认', 'Host withdrawal not confirmed'), error);
    }
  }
  return recall.finish();
}

/** Abort targets the whole Bot, even when outbox enumeration, preflight or cancellation fails. */
export async function stopWithQueueRecall(target: QueueRecallTarget, abort: () => Promise<AbortBotResult>) {
  const recall = collectRecall(target, true);
  const handedOff = new Set<string>();
  // Dispatch against the just-confirmed task, before any outbox or attachment I/O.
  const stopped = (async () => {
    try { recall.addHost(await abort()); }
    catch (error) { recall.problem(target.t('停止未确认', 'Stop not confirmed'), error); }
  })();
  if (target.outbox && recall.current()) {
    try {
      const { records, truncated } = await listPendingForRecall(target.outbox);
      for (const row of records) {
        if (!recall.current()) break;
        await recall.cancelPending(row, id => handedOff.add(id));
      }
      if (truncated) recall.issues.add(target.t('待发送记录超出本次扫描范围，其余记录未取消。', 'Pending scan limit reached; remaining records were not cancelled.'));
    } catch (error) { recall.problem(target.t('读取待发送记录失败', 'Pending scan failed'), error); }
  } else if (target.outbox) {
    recall.issues.add(target.t('原输入框不可用，未取消本机待发送消息。', 'Original composer unavailable; local pending messages were not cancelled.'));
  }
  await stopped;
  for (const id of handedOff) {
    if (!recall.hasHost(id)) {
      recall.issues.add(target.t('待发送记录已变化，未再次取消。', 'Pending record changed; not cancelled again.'));
    }
  }
  return recall.finish();
}
