import type { BodyPart } from '../../../center-contract/files.js';
import {
  decorateBodyPartsForSend, hasCenterFileRefs, trimBodyPartsForSend,
} from '../center-files/bodyParts.ts';
import { serializeMessageWithTextAttachments, type PastedTextAttachment } from './textAttachmentHelpers.ts';
import { parseSlashCommand, parseUiSlashCommand, type SlashCommandName, type UiSlashCommandName } from './unifiedSlash.ts';

interface PrimaryChatDraft {
  text: string;
  bodyParts: readonly BodyPart[];
  attachments: readonly { id: string }[];
  pastedTexts: readonly PastedTextAttachment[];
  quoteText?: string;
  filePathLines?: readonly string[];
  taskPrefix?: string;
}

type PrimaryChatSend =
  | { kind: 'command'; command: SlashCommandName }
  | { kind: 'shortcut'; command: UiSlashCommandName }
  | { kind: 'message'; rawText: string; payload: { text: string; bodyParts?: BodyPart[]; attachments?: string[] } };

export function formatQuoteReplyPrefix(text?: string): string {
  const raw = text?.trim();
  return raw ? raw.split(/\r\n|\r|\n/, 6).map(line => `> ${line}`).join('\n') + '\n\n' : '';
}

/** An automatic task prefix isn't user-supplied content and doesn't mask a bare command. */
export function canDispatchPrimaryChatSlash(draft: Omit<PrimaryChatDraft, 'text' | 'taskPrefix'>): boolean {
  return !draft.quoteText?.trim() && !draft.attachments.length && !draft.pastedTexts.length &&
    !draft.filePathLines?.length && !hasCenterFileRefs(draft.bodyParts);
}

export function preparePrimaryChatSend(
  draft: PrimaryChatDraft,
  { includeModel = true, includeContext = true } = {},
): PrimaryChatSend | null {
  const body = hasCenterFileRefs(draft.bodyParts) ? trimBodyPartsForSend(draft.bodyParts) : { text: draft.text.trim() };
  const rawText = body.text;
  if (!rawText && !draft.attachments.length && !draft.pastedTexts.length) return null;

  if (rawText.startsWith('/') && canDispatchPrimaryChatSlash(draft)) {
    const command = parseSlashCommand(rawText);
    if (command) return { kind: 'command', command };
    const shortcut = parseUiSlashCommand(rawText);
    if ((shortcut === '/model' && includeModel) || (shortcut === '/context' && includeContext)) {
      return { kind: 'shortcut', command: shortcut };
    }
  }

  const prefix = (draft.taskPrefix ?? '') + formatQuoteReplyPrefix(draft.quoteText);
  const pasted = serializeMessageWithTextAttachments('', draft.pastedTexts);
  // A paste-only draft goes directly after the prefix; it isn't a separated second paragraph.
  const base = rawText ? body : { text: pasted };
  const pasteSuffix = rawText && pasted ? `\n\n${pasted}` : '';
  const paths = draft.filePathLines?.join('\n');
  const pathSuffix = paths ? (prefix || base.text ? '\n' : '') + paths : '';
  const payload = decorateBodyPartsForSend(base, { prefix, suffix: pasteSuffix + pathSuffix });
  return {
    kind: 'message', rawText,
    payload: { ...payload, ...(draft.attachments.length ? { attachments: draft.attachments.map(a => a.id) } : {}) },
  };
}
