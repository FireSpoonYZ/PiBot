import { matchesComposerSubmission } from './connection/composerReceipt.ts';
import type {
  ImageAttachment,
  PendingRecord,
  QueuedTurnItem,
  RemoteControlMethodMap,
  SubmissionInput,
  TurnDeliveryMode,
} from '../../host-core/index.js';
import type { ChatTurn } from './chatTurnModel.ts';

export const HOST_ATTACHED_IMAGE_LINE_PREFIX =
  'Attached image on this Host (use this path to read or send the file): ';

export const IMAGE_MAX_COUNT = 16;
export const IMAGE_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_PREVIEW_CODEPOINTS = 80;

type Submit = RemoteControlMethodMap['submit'];

/** An explicit retry replays the frozen submit fields, never an outbox transition or a new message. */
export async function submitAdmissionRetry(
  botId: string,
  original: SubmissionInput,
  currentAdmission: () => { requestId: string; phase: string } | null,
  submit: (params: Submit['params']) => Promise<Submit['result']>,
): Promise<Submit['result'] | null> {
  const { requestId, text, bodyParts, attachments, delivery } = original;
  const failed = currentAdmission();
  if (!requestId || failed?.requestId !== requestId || failed.phase !== 'failed') return null;
  try {
    const receipt = await submit({
      botId, requestId, text,
      ...(bodyParts?.length ? { bodyParts } : {}),
      ...(attachments?.length ? { attachments } : {}),
      ...(delivery ? { delivery } : {}),
    });
    // The Host may publish queued/checking for this request before submit returns.
    return currentAdmission()?.requestId === requestId && matchesComposerSubmission(receipt, { ...original, botId }) ? receipt : null;
  } catch (error) {
    const current = currentAdmission();
    if (current?.requestId === requestId && current.phase === 'failed') throw error;
    return null;
  }
}

export interface UnifiedQueuedStripItem {
  requestId: string;
  preview: string;
  delivery: TurnDeliveryMode;
  attachmentCount: number;
  source: 'host' | 'outbox';
  outboxRecord?: Extract<PendingRecord, { kind: 'primary' }>;
}

/**
 * Strip Host-appended `Attached image on this Host ...` lines (and any blank
 * separator lines right before them) when hydrating an image-bearing historical
 * user message back into the bottom composer for editing.
 */
export function extractEditableUserText(rawText: string): string {
  if (typeof rawText !== 'string' || !rawText) return '';
  const lines = rawText.split('\n');
  let end = lines.length;
  let strippedAttachmentLine = false;
  while (end > 0) {
    const line = lines[end - 1].replace(/\r$/, '');
    if (line.startsWith(HOST_ATTACHED_IMAGE_LINE_PREFIX)) {
      strippedAttachmentLine = true;
      end -= 1;
      continue;
    }
    if (strippedAttachmentLine && line.trim() === '') {
      end -= 1;
      continue;
    }
    break;
  }
  return strippedAttachmentLine ? lines.slice(0, end).join('\n') : rawText;
}

/**
 * Identify whether a single line is a Host-generated image path note
 * (`Attached image on this Host ...: {"name":...,"path":...}` or legacy path line).
 */
export function isHostInjectedAttachmentLine(line: string): boolean {
  if (typeof line !== 'string' || !line.startsWith(HOST_ATTACHED_IMAGE_LINE_PREFIX)) return false;
  const payload = line.slice(HOST_ATTACHED_IMAGE_LINE_PREFIX.length).trim();
  if (!payload) return false;
  if (payload.startsWith('{') && payload.endsWith('}')) {
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      return Boolean(
        parsed &&
          typeof parsed === 'object' &&
          typeof parsed.path === 'string' &&
          typeof parsed.name === 'string',
      );
    } catch {
      return false;
    }
  }
  return payload.startsWith('/') || /^[A-Za-z]:[\\/]/.test(payload);
}

/**
 * Strip only trailing Host-injected image path lines (and blank separator lines
 * right before them) up to `maxLines`, preserving user-written paths and text.
 */
export function stripTrailingHostAttachmentLines(rawText: string, maxLines = Number.POSITIVE_INFINITY): string {
  if (typeof rawText !== 'string' || !rawText || maxLines <= 0) return rawText || '';
  const lines = rawText.split('\n');
  let end = lines.length;
  let stripped = 0;
  while (end > 0 && stripped < maxLines) {
    const line = lines[end - 1].replace(/\r$/, '');
    if (isHostInjectedAttachmentLine(line)) {
      stripped += 1;
      end -= 1;
      continue;
    }
    if (stripped > 0 && line.trim() === '') {
      end -= 1;
      continue;
    }
    break;
  }
  while (stripped > 0 && end > 0 && lines[end - 1].replace(/\r$/, '').trim() === '') {
    end -= 1;
  }
  return stripped > 0 ? lines.slice(0, end).join('\n') : rawText;
}

/**
 * Only persisted primary-channel user messages are eligible for historical edit.
 * Optimistic bubbles (non-integer IDs), streaming turns, and room/dm/host turns
 * are never editable.
 */
export function isEditablePrimaryUserTurn(
  turn: Pick<ChatTurn, 'role' | 'entryId' | 'attribution' | 'isStreaming'> | null | undefined,
): boolean {
  if (!turn || turn.role !== 'user' || turn.isStreaming) return false;
  if (!Number.isSafeInteger(turn.entryId) || turn.entryId <= 0) return false;
  if (!turn.attribution) return true;
  return turn.attribution.kind === 'user' && turn.attribution.channel === 'primary';
}

/**
 * Merge withdrawn queued message texts ahead of any unsent draft currently in
 * the input box so the user never loses half-typed work.
 */
export function mergeWithdrawnIntoDraft(
  currentDraft: string,
  withdrawnTexts: readonly string[],
): string {
  const recalledParts = withdrawnTexts
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
  if (recalledParts.length === 0) return currentDraft;
  const recalledBlock = recalledParts.join('\n\n');
  if (typeof currentDraft !== 'string' || currentDraft.trim().length === 0) {
    return recalledBlock;
  }
  return `${recalledBlock}\n\n${currentDraft}`;
}

/**
 * Prepend recalled attachment metadata ahead of existing composer attachments,
 * deduplicating by attachment ID and respecting maxCount.
 */
export function dedupeAttachmentMetas(
  existing: readonly ImageAttachment[],
  incoming: readonly ImageAttachment[],
  maxCount = IMAGE_MAX_COUNT,
): ImageAttachment[] {
  const seen = new Set<string>();
  const out: ImageAttachment[] = [];
  for (const list of [incoming, existing]) {
    for (const item of list) {
      if (!item || typeof item.id !== 'string' || !item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
      if (out.length >= maxCount) return out;
    }
  }
  return out;
}

/**
 * Resolve already-uploaded Host attachment IDs back into `ImageAttachment`
 * metadata so recalled queued messages keep their thumbnails without re-upload.
 */
export async function resolveAttachmentMetasByIds(
  ids: readonly string[] | undefined,
  fetchAttachment:
    | ((attachmentId: string) => Promise<ImageAttachment | { attachment?: ImageAttachment }>)
    | null,
): Promise<ImageAttachment[]> {
  if (!ids || ids.length === 0 || !fetchAttachment) return [];
  const uniqueIds = [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  const settled = await Promise.allSettled(
    uniqueIds.map(async id => {
      const res = await fetchAttachment(id);
      const raw: ImageAttachment | undefined =
        res && 'attachment' in res && res.attachment ? res.attachment : (res as ImageAttachment);
      if (!raw || raw.id !== id || typeof raw.name !== 'string' || !raw.name.trim() ||
          (raw.mimeType !== 'image/png' && raw.mimeType !== 'image/jpeg') ||
          ![raw.size, raw.width, raw.height].every(n => Number.isSafeInteger(n) && n > 0)) return null;
      return {
        id: raw.id,
        name: raw.name,
        mimeType: raw.mimeType,
        size: raw.size,
        width: raw.width,
        height: raw.height,
      } satisfies ImageAttachment;
    }),
  );
  const resolved: ImageAttachment[] = [];
  for (const item of settled) {
    if (item.status === 'fulfilled' && item.value) {
      resolved.push(item.value);
    }
  }
  return resolved;
}

function summarizeSingleLinePreview(rawText: string, attachmentCount: number): string {
  const normalized = rawText.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return attachmentCount > 0 ? `[图片 ×${attachmentCount}]` : '';
  }
  const codepoints = Array.from(normalized);
  if (codepoints.length <= MAX_PREVIEW_CODEPOINTS) return normalized;
  return `${codepoints.slice(0, MAX_PREVIEW_CODEPOINTS - 1).join('')}…`;
}

/**
 * Combine Host-published `live.queuedItems` with unsent client-side `pending`
 * primary outbox records into a single deduplicated strip list.
 */
export function mergeQueuedStripItems(
  hostItems: readonly QueuedTurnItem[] | null | undefined,
  outboxRecords?: readonly PendingRecord[] | null,
  botId?: string | null,
  targetDeviceId?: string | null,
): UnifiedQueuedStripItem[] {
  const items = new Map<string, UnifiedQueuedStripItem>();
  if (Array.isArray(hostItems)) {
    for (const item of hostItems) {
      if (!item || typeof item.requestId !== 'string' || !item.requestId || items.has(item.requestId)) {
        continue;
      }
      const attachmentCount =
        typeof item.attachmentCount === 'number' && item.attachmentCount > 0
          ? item.attachmentCount
          : 0;
      items.set(item.requestId, {
        requestId: item.requestId,
        preview: item.preview || (attachmentCount > 0 ? `[图片 ×${attachmentCount}]` : ''),
        delivery: item.delivery === 'steer' ? 'steer' : 'followUp',
        attachmentCount,
        source: 'host',
      });
    }
  }
  if (Array.isArray(outboxRecords)) {
    for (const rec of outboxRecords) {
      if (rec.kind !== 'primary' || rec.state !== 'pending') continue;
      if (botId && rec.botId !== botId) continue;
      if (targetDeviceId && rec.targetDeviceId !== targetDeviceId) continue;
      const existing = items.get(rec.requestId);
      if (existing) {
        existing.outboxRecord ??= rec;
        continue;
      }
      const attachmentCount = Array.isArray(rec.attachments) ? rec.attachments.length : 0;
      items.set(rec.requestId, {
        requestId: rec.requestId,
        preview: summarizeSingleLinePreview(rec.text, attachmentCount),
        delivery: rec.delivery === 'steer' ? 'steer' : 'followUp',
        attachmentCount,
        source: 'outbox',
        outboxRecord: rec,
      });
    }
  }
  return [...items.values()];
}
