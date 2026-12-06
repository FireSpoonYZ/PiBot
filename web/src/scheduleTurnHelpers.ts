// Pure helpers for automated message attribution & Scheme A scheduled turn grouping/parsing.
// Kept React-, JSX-, and CSS-free so Node 26 tests can import it directly alongside Vite/tsc.
import {
  isBotDmTurn,
  pendingToolPrompts,
  type ChatToolCallItem,
  type ChatTurn,
  type MessageAttribution,
} from './chatTurnModel.ts';

export type AutomatedSourceKind = 'schedule' | 'webhook' | 'google-workspace-rule' | 'task_dispatch';

const GENERIC_SCHEDULE_NAMES = new Set(['定时任务', 'scheduled task', 'schedule']); // i18n-ok
const SCHEDULE_PREFIX_RE = /^(?:定时任务|scheduled\s+task|schedule)\s*[·:：-]\s*/i; // i18n-ok

const SCHEDULE_SOURCE_PREFIX_RE =
  /^Scheduled task;\s*not an authenticated human message(?:[.:：-]?[ \t]*\r?\n+|：[ \t]*|[.:-]?[ \t]+|[.:：-]?[ \t]*$)/i;
const SCHEDULE_SKILLS_LINE_RE =
  /^Load these skills with the read tool before executing:[ \t]*([^\r\n]*)(?:\r?\n+|$)/i;
export const MARKDOWN_LINE_PREFIX_RE = /^(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+[.)]\s+)/;
const MAX_DERIVED_TITLE_CHARS = 36;

export interface ParsedScheduledTurnText {
  title: string;
  skills: string[];
  cleanPrompt: string;
  rawPrompt: string;
  hasProtocolPrefix: boolean;
}

export interface ScheduleRunItem {
  id: string;
  triggerTurn: ChatTurn;
  replyTurn?: ChatTurn;
  /** Index of `triggerTurn` in the input `turns` array. */
  startIndex: number;
  /** Index of `replyTurn` in the input `turns` array when paired. */
  replyIndex?: number;
}

export type DisplayTurnGroup =
  | { kind: 'single'; turn: ChatTurn; index: number }
  | ({ kind: 'schedule-run' } & ScheduleRunItem)
  | { kind: 'schedule-fold-group'; id: string; runs: ScheduleRunItem[] };

export interface GroupScheduleTurnsOptions {
  /** When true (e.g. active chat search), keep earlier consecutive scheduled runs unfolded. */
  forceExpand?: boolean;
}

type RawDisplayEntry =
  | { kind: 'single'; turn: ChatTurn; index: number }
  | { kind: 'run'; run: ScheduleRunItem };

/**
 * Extract a user-facing schedule title from `attribution.name` without repeating
 * the generic schedule label; returns empty string when absent or generic.
 */
export function extractScheduleTitleFromName(rawName: string | undefined): string {
  const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
  if (!trimmed) return '';
  if (GENERIC_SCHEDULE_NAMES.has(trimmed.toLowerCase())) return '';
  const stripped = trimmed.replace(SCHEDULE_PREFIX_RE, '').trim();
  if (!stripped || GENERIC_SCHEDULE_NAMES.has(stripped.toLowerCase())) return '';
  return stripped;
}

// Legacy history lacks sourceType; only its Host/primary attribution name is a fallback, never message text.
export function getAutomatedSourceKind(
  a: MessageAttribution | undefined,
): AutomatedSourceKind | null {
  if (a?.kind !== 'host') return null;
  if (
    a.sourceType === 'schedule' ||
    a.sourceType === 'webhook' ||
    a.sourceType === 'google-workspace-rule' ||
    a.sourceType === 'task_dispatch'
  ) {
    return a.sourceType;
  }
  if (a.sourceType === undefined && a.channel === 'primary' && /^Webhook · \S/.test(a.name ?? '')) {
    return 'webhook';
  }
  return null;
}

// Legacy compatibility wrapper: returns true for any user-visible automated Host source.
export function isWebhookAttribution(a: MessageAttribution | undefined): boolean {
  return getAutomatedSourceKind(a) !== null;
}

export function truncateChars(value: string, maxLen: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxLen) return value;
  return `${chars.slice(0, Math.max(1, maxLen - 1)).join('').trimEnd()}…`;
}

function deriveShortTitleFromPrompt(cleanPrompt: string, maxLen = MAX_DERIVED_TITLE_CHARS): string {
  if (!cleanPrompt) return '';
  const firstLine = cleanPrompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return '';
  const cleaned = firstLine
    .replace(MARKDOWN_LINE_PREFIX_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return truncateChars(cleaned, maxLen);
}

function appendUniqueSkills(target: string[], candidate: unknown): boolean {
  if (!Array.isArray(candidate)) return false;
  for (const item of candidate) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed && !target.includes(trimmed)) {
        target.push(trimmed);
      }
    }
  }
  return true;
}

/**
 * Strip internal scheduled-task protocol headers and skill-loading directives,
 * returning a readable title, deduplicated skill names, and clean prompt while
 * preserving the verbatim original text in `rawPrompt`.
 */
export function parseScheduledTurnText(
  rawText: string,
  attribution?: MessageAttribution,
): ParsedScheduledTurnText {
  const rawPrompt = typeof rawText === 'string' ? rawText : '';
  let rest = rawPrompt.trimStart();
  let hasProtocolPrefix = false;
  const skills: string[] = [];

  const prefixMatch = SCHEDULE_SOURCE_PREFIX_RE.exec(rest);
  if (prefixMatch) {
    hasProtocolPrefix = true;
    rest = rest.slice(prefixMatch[0].length);
  }

  const skillsLineMatch = SCHEDULE_SKILLS_LINE_RE.exec(rest);
  if (skillsLineMatch) {
    const payload = skillsLineMatch[1].trim();
    let matchedFullLine = false;
    if (payload.startsWith('[')) {
      try {
        if (appendUniqueSkills(skills, JSON.parse(payload))) {
          matchedFullLine = true;
        }
      } catch {
        // Handle single-line variant: `Load these skills...: ["a"] <prompt>`
        const closeIdx = payload.indexOf(']');
        if (closeIdx > 0) {
          try {
            if (appendUniqueSkills(skills, JSON.parse(payload.slice(0, closeIdx + 1)))) {
              hasProtocolPrefix = true;
              const trailingOnSameLine = payload.slice(closeIdx + 1).trimStart();
              const afterLine = rest.slice(skillsLineMatch[0].length);
              rest = trailingOnSameLine && afterLine
                ? `${trailingOnSameLine}\n${afterLine}`
                : trailingOnSameLine || afterLine;
            }
          } catch {
            if (payload.endsWith(']')) matchedFullLine = true;
          }
        }
      }
    }
    if (matchedFullLine) {
      hasProtocolPrefix = true;
      rest = rest.slice(skillsLineMatch[0].length);
    }
  }

  const cleanPrompt = rest.trim();
  const attrTitle = extractScheduleTitleFromName(attribution?.name);
  const title = attrTitle || deriveShortTitleFromPrompt(cleanPrompt);

  return {
    title,
    skills,
    cleanPrompt,
    rawPrompt,
    hasProtocolPrefix,
  };
}

export function isScheduleTriggerTurn(turn: ChatTurn | undefined): boolean {
  return Boolean(
    turn &&
      turn.role === 'user' &&
      !isBotDmTurn(turn) &&
      getAutomatedSourceKind(turn.attribution) === 'schedule',
  );
}

export function hasRunningTool(tools: readonly ChatToolCallItem[] | undefined): boolean {
  if (!tools || tools.length === 0) return false;
  return tools.some(
    (tool) => tool.status === 'running' || (tool.children ? hasRunningTool(tool.children) : false),
  );
}

function isScheduleRunMustStayExpanded(run: ScheduleRunItem, isLatestScheduleRun: boolean): boolean {
  if (isLatestScheduleRun) return true;
  if (run.triggerTurn.isStreaming || run.replyTurn?.isStreaming) return true;
  if (run.triggerTurn.error || run.replyTurn?.error) return true;
  if (hasRunningTool(run.replyTurn?.tools)) return true;
  if (pendingToolPrompts(run.replyTurn?.tools ?? []).length > 0) return true;
  return false;
}

function canPairScheduleReply(triggerTurn: ChatTurn, candidate: ChatTurn | undefined): boolean {
  if (!candidate || candidate.role !== 'assistant' || isBotDmTurn(candidate)) return false;
  const triggerMsgId = triggerTurn.attribution?.messageId;
  const replyTo = candidate.attribution?.replyTo;
  if (triggerMsgId && replyTo && replyTo !== triggerMsgId) return false;
  return true;
}

/**
 * Scheme A scheduled-task grouping & folding:
 * - Pairs each `schedule` trigger turn with its immediately following non-DM assistant reply.
 * - Always keeps expanded: the latest scheduled run, streaming/running-tool runs, error runs,
 *   and runs with pending interactive tool prompts.
 * - Folds 2+ consecutive earlier completed scheduled runs (with no intervening human/DM/other
 *   turns) into a single `schedule-fold-group` unless `forceExpand` is set.
 */
export function groupScheduleTurnsForDisplay(
  turns: readonly ChatTurn[],
  options?: GroupScheduleTurnsOptions,
): DisplayTurnGroup[] {
  const rawEntries: RawDisplayEntry[] = [];
  let i = 0;
  while (i < turns.length) {
    const turn = turns[i];
    if (isScheduleTriggerTurn(turn)) {
      const nextTurn = turns[i + 1];
      if (canPairScheduleReply(turn, nextTurn)) {
        rawEntries.push({
          kind: 'run',
          run: {
            id: `sched-run:${turn.id}:${nextTurn.id}`,
            triggerTurn: turn,
            replyTurn: nextTurn,
            startIndex: i,
            replyIndex: i + 1,
          },
        });
        i += 2;
      } else {
        rawEntries.push({
          kind: 'run',
          run: {
            id: `sched-run:${turn.id}`,
            triggerTurn: turn,
            startIndex: i,
          },
        });
        i += 1;
      }
      continue;
    }
    rawEntries.push({ kind: 'single', turn, index: i });
    i += 1;
  }

  let lastScheduleRunPos = -1;
  for (let pos = rawEntries.length - 1; pos >= 0; pos -= 1) {
    if (rawEntries[pos].kind === 'run') {
      lastScheduleRunPos = pos;
      break;
    }
  }

  const forceExpand = Boolean(options?.forceExpand);
  const result: DisplayTurnGroup[] = [];
  let foldableStreak: ScheduleRunItem[] = [];

  const flushFoldableStreak = () => {
    if (foldableStreak.length === 0) return;
    if (!forceExpand && foldableStreak.length >= 2) {
      result.push({
        kind: 'schedule-fold-group',
        id: `sched-fold:${foldableStreak[0].id}:${foldableStreak[foldableStreak.length - 1].id}`,
        runs: foldableStreak,
      });
    } else {
      for (const run of foldableStreak) {
        result.push({ kind: 'schedule-run', ...run });
      }
    }
    foldableStreak = [];
  };

  for (let pos = 0; pos < rawEntries.length; pos += 1) {
    const entry = rawEntries[pos];
    if (entry.kind === 'single') {
      flushFoldableStreak();
      result.push(entry);
      continue;
    }
    const isLatest = pos === lastScheduleRunPos;
    if (forceExpand || isScheduleRunMustStayExpanded(entry.run, isLatest)) {
      flushFoldableStreak();
      result.push({ kind: 'schedule-run', ...entry.run });
    } else {
      foldableStreak.push(entry.run);
    }
  }
  flushFoldableStreak();

  return result;
}
