export const TEXT_PILL_MAX_CHARS = 420;
export const TEXT_PILL_MAX_LINES = 8;

export interface PastedTextAttachment {
  id: string;
  name: string;
  lines: number;
  chars: number;
  content: string;
}

export function countTextLines(text: string): number {
  if (typeof text !== 'string' || !text) return 0;
  return text.split(/\r\n|\r|\n/).length;
}

/**
 * Returns true when pasted text is long enough to collapse into a compact
 * composer text-attachment pill (`text.length > 420 || lineCount > 8`).
 */
export function shouldConvertPasteToTextPill(text: string): boolean {
  if (typeof text !== 'string' || !text) return false;
  return text.length > TEXT_PILL_MAX_CHARS || countTextLines(text) > TEXT_PILL_MAX_LINES;
}

function createAttachmentId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `paste-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Convenience factory for creating a `PastedTextAttachment` from clipboard text. */
export function createPastedTextAttachment(
  content: string,
  index: number,
  namePrefix = 'pasted-text',
): PastedTextAttachment {
  const safeIndex = Number.isFinite(index) && index >= 1 ? Math.floor(index) : 1;
  return {
    id: createAttachmentId(),
    name: `${namePrefix}-${safeIndex}`,
    lines: countTextLines(content),
    chars: content.length,
    content,
  };
}

export function safeBacktickFence(content: string): string {
  const matches = content.match(/`+/g);
  let longest = 2;
  if (matches) {
    for (const run of matches) {
      if (run.length > longest) longest = run.length;
    }
  }
  return '`'.repeat(longest + 1);
}

/**
 * Appends pasted text attachments to the outgoing message using dynamically
 * sized Markdown code fences so backend/protocol requires zero changes.
 */
export function serializeMessageWithTextAttachments(
  text: string,
  attachments: readonly PastedTextAttachment[],
): string {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return text;
  }
  const blocks = attachments.map((att, idx) => {
    const label = att.name.trim() || `pasted-text-${idx + 1}`;
    const lines = att.lines > 0 ? att.lines : countTextLines(att.content);
    const chars = att.chars >= 0 ? att.chars : att.content.length;
    const fence = safeBacktickFence(att.content);
    return `[${label} · ${lines} lines, ${chars} chars]\n${fence}\n${att.content}\n${fence}`;
  });
  const body = typeof text === 'string' ? text.trimEnd() : '';
  return body.length > 0 ? `${body}\n\n${blocks.join('\n\n')}` : blocks.join('\n\n');
}
