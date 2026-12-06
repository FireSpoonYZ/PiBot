// Scheduled turn UI & Scheme A grouping/folding (shared across desktop & mobile).
// - Strips internal schedule protocol prefixes (`Scheduled task; not an authenticated human message`
//   and `Load these skills with the read tool before executing: [...]`) cleanly while keeping raw text
//   behind a secondary debug disclosure.
// - Renders schedule triggers as sleek collapsed 1-line strips (never fake assistant prose bubbles),
//   grouped with their paired assistant reply inside `.pb-sched-run`.
// - Folds 2+ earlier consecutive completed scheduled runs into `.pb-sched-fold` while keeping the
//   latest scheduled run, streaming runs, failed runs, and runs with pending prompts expanded.
import { useId, useState, type ReactNode } from 'react';
import { ChevronDown, Clock, Sparkles } from 'lucide-react';
import {
  resolveAssistantCopyText,
  type ChatTurn,
} from './chatTurnModel';
import {
  MARKDOWN_LINE_PREFIX_RE,
  groupScheduleTurnsForDisplay,
  hasRunningTool,
  isScheduleTriggerTurn,
  parseScheduledTurnText,
  truncateChars,
  type DisplayTurnGroup,
  type GroupScheduleTurnsOptions,
  type ParsedScheduledTurnText,
  type ScheduleRunItem,
} from './scheduleTurnHelpers.ts';
import { useText } from './ui';
import './schedule-turn-ui.css';

const MAX_INLINE_SKILLS = 2;

export {
  groupScheduleTurnsForDisplay,
  isScheduleTriggerTurn,
  parseScheduledTurnText,
};
export type {
  DisplayTurnGroup,
  GroupScheduleTurnsOptions,
  ParsedScheduledTurnText,
  ScheduleRunItem,
};

export interface ScheduleTriggerStripProps {
  turn: ChatTurn;
  /** Force-expand the trigger body (e.g. active chat search). */
  forceExpand?: boolean;
  /** Whether the trigger starts collapsed (default: true). */
  defaultCollapsed?: boolean;
  className?: string;
  /** Optional extra content rendered inside the expanded trigger panel (e.g. attachments). */
  extraContent?: ReactNode;
}

export interface ScheduleRunGroupProps {
  run: ScheduleRunItem;
  /** Render callback for the paired assistant reply turn when present. */
  renderReply?: (replyTurn: ChatTurn, replyIndex: number) => ReactNode;
  /** Alternative to `renderReply`: supply pre-rendered reply JSX directly. */
  children?: ReactNode;
  /** Force-expand the trigger strip (e.g. active chat search). */
  forceExpandTrigger?: boolean;
  /** Whether the trigger strip starts collapsed (default: true). */
  defaultTriggerCollapsed?: boolean;
  /** Optional extra content rendered inside the expanded trigger strip. */
  triggerExtraContent?: ReactNode;
  /** True when rendered inside an expanded `ScheduleFoldGroup`. */
  nested?: boolean;
  className?: string;
}

export interface ScheduleFoldGroupProps {
  /** Optional stable group id from `DisplayTurnGroup`. */
  id?: string;
  runs: readonly ScheduleRunItem[];
  /** Renders the reply turn of each run when expanded. */
  renderReply?: (replyTurn: ChatTurn, replyIndex: number, run: ScheduleRunItem) => ReactNode;
  /** Optional full custom run renderer; defaults to `<ScheduleRunGroup nested ... />`. */
  renderRun?: (run: ScheduleRunItem, indexInGroup: number) => ReactNode;
  /** Force-expand the fold group and inner triggers (e.g. active chat search). */
  forceExpand?: boolean;
  /** Whether the fold group starts collapsed (default: true). */
  defaultCollapsed?: boolean;
  /** Optional extra content rendered inside each run's expanded trigger strip. */
  renderTriggerExtra?: (triggerTurn: ChatTurn, run: ScheduleRunItem) => ReactNode;
  className?: string;
}

function resolveTurnTimestampMs(timestamp: number | undefined, createdAt: string | undefined): number | null {
  if (typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0) {
    return timestamp;
  }
  if (typeof createdAt === 'string' && createdAt.trim() !== '') {
    const parsed = Date.parse(createdAt);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function formatScheduleTime(timestamp: number | undefined, createdAt: string | undefined): string {
  const ms = resolveTurnTimestampMs(timestamp, createdAt);
  if (ms === null) return '';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  const hhmm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const now = new Date();
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return hhmm;
  }
  const mmdd = `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  if (date.getFullYear() === now.getFullYear()) {
    return `${mmdd} ${hhmm}`;
  }
  return `${date.getFullYear()}-${mmdd} ${hhmm}`;
}

function compactMarkdownPreview(raw: string | undefined, maxLen = 72): string {
  if (!raw) return '';
  const flattened = raw
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .split(/\r?\n/)
    .map((line) => line.trim().replace(MARKDOWN_LINE_PREFIX_RE, ''))
    .filter(Boolean)
    .join(' ')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flattened) return '';
  return truncateChars(flattened, maxLen);
}

function summarizeScheduleReplyPreview(
  replyTurn: ChatTurn | undefined,
  t: (zh: string, en: string) => string,
): string {
  if (!replyTurn) return '';
  const copyText = resolveAssistantCopyText(replyTurn);
  const textPreview = compactMarkdownPreview(copyText);
  if (textPreview) return textPreview;
  const fileCount = replyTurn.publishedFiles?.length ?? 0;
  if (fileCount > 0) {
    return t(`生成了 ${fileCount} 个文件`, `${fileCount} file(s)`);
  }
  const toolCount = replyTurn.tools?.length ?? 0;
  if (toolCount > 0) {
    return t(`执行了 ${toolCount} 步工具`, `Used ${toolCount} tool(s)`);
  }
  return '';
}

export function ScheduleTriggerStrip({
  turn,
  forceExpand = false,
  defaultCollapsed = true,
  className = '',
  extraContent,
}: ScheduleTriggerStripProps) {
  const t = useText();
  const bodyId = useId();
  const rawPanelId = useId();
  const [prevDefaultCollapsed, setPrevDefaultCollapsed] = useState(defaultCollapsed);
  const [prevForceExpand, setPrevForceExpand] = useState(forceExpand);
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [showRaw, setShowRaw] = useState(false);

  if (prevDefaultCollapsed !== defaultCollapsed || prevForceExpand !== forceExpand) {
    setPrevDefaultCollapsed(defaultCollapsed);
    setPrevForceExpand(forceExpand);
    setUserOpen(null);
  }

  const expanded = userOpen ?? (!defaultCollapsed || forceExpand);
  const parsed = parseScheduledTurnText(turn.text, turn.attribution);
  const kindLabel = t('定时任务', 'Schedule');
  const timeLabel = formatScheduleTime(turn.timestamp, turn.createdAt);
  const inlineSkills = parsed.skills.slice(0, MAX_INLINE_SKILLS);
  const extraSkillCount = Math.max(0, parsed.skills.length - inlineSkills.length);

  const summaryAria = [
    kindLabel,
    parsed.title,
    timeLabel,
  ]
    .filter(Boolean)
    .join(' · ');

  const rootCls = [
    'pb-sched-trigger-strip',
    expanded ? 'is-expanded' : 'is-collapsed',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={rootCls}
      data-turn-id={turn.id}
      data-expanded={expanded ? 'true' : 'false'}
    >
      <button
        type="button"
        className="pb-sched-trigger-bar"
        aria-expanded={expanded}
        aria-controls={bodyId}
        aria-label={summaryAria}
        onClick={() => setUserOpen(!expanded)}
      >
        <span className="pb-sched-trigger-icon" aria-hidden="true">
          <Clock size={12} strokeWidth={2.2} />
        </span>
        <span className="pb-sched-trigger-heading">
          <span className="pb-sched-trigger-kind">{kindLabel}</span>
          {parsed.title ? (
            <>
              <span className="pb-sched-trigger-sep" aria-hidden="true">·</span>
              <span className="pb-sched-trigger-title" title={parsed.title}>
                {parsed.title}
              </span>
            </>
          ) : null}
        </span>
        {inlineSkills.length > 0 ? (
          <span className="pb-sched-trigger-skills" aria-hidden="true">
            {inlineSkills.map((skill) => (
              <span key={skill} className="pb-sched-skill-chip" title={skill}>
                {skill}
              </span>
            ))}
            {extraSkillCount > 0 ? (
              <span className="pb-sched-skill-chip is-more">+{extraSkillCount}</span>
            ) : null}
          </span>
        ) : null}
        {timeLabel ? (
          <span className="pb-sched-trigger-time tabular-nums">{timeLabel}</span>
        ) : null}
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={`pb-sched-trigger-chevron${expanded ? ' is-open' : ''}`}
        />
      </button>

      {expanded ? (
        <div id={bodyId} className="pb-sched-trigger-body">
          {parsed.skills.length > 0 ? (
            <div className="pb-sched-trigger-skills-row">
              <span className="pb-sched-trigger-skills-label">{t('加载技能', 'Skills')}</span>
              {parsed.skills.map((skill) => (
                <span key={skill} className="pb-sched-skill-chip" title={skill}>
                  <Sparkles size={10} strokeWidth={2} aria-hidden="true" />
                  {skill}
                </span>
              ))}
            </div>
          ) : null}

          <div className={`pb-sched-trigger-prompt${parsed.cleanPrompt ? '' : ' is-empty'}`}>
            {parsed.cleanPrompt || t('（无触发正文）', '(Empty trigger prompt)')}
          </div>

          {extraContent}

          {parsed.rawPrompt.trim() ? (
            <div className="pb-sched-raw-section">
              <button
                type="button"
                className="pb-sched-raw-toggle"
                aria-expanded={showRaw}
                aria-controls={rawPanelId}
                onClick={() => setShowRaw((prev) => !prev)}
              >
                {showRaw
                  ? t('收起原始协议文本', 'Hide raw trigger')
                  : t('查看原始协议文本', 'View raw trigger')}
              </button>
              {showRaw ? (
                <pre id={rawPanelId} className="pb-sched-raw-pre">
                  {parsed.rawPrompt}
                </pre>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function ScheduleRunGroup({
  run,
  renderReply,
  children,
  forceExpandTrigger = false,
  defaultTriggerCollapsed = true,
  triggerExtraContent,
  nested = false,
  className = '',
}: ScheduleRunGroupProps) {
  const isStreaming = Boolean(
    run.triggerTurn.isStreaming || run.replyTurn?.isStreaming || hasRunningTool(run.replyTurn?.tools),
  );
  const isError = Boolean(run.triggerTurn.error || run.replyTurn?.error);
  const replyContent =
    children !== undefined
      ? children
      : run.replyTurn && renderReply
        ? renderReply(run.replyTurn, run.replyIndex ?? run.startIndex + 1)
        : null;

  const cls = [
    'pb-sched-run',
    nested ? 'is-nested' : '',
    isStreaming ? 'is-streaming' : '',
    isError ? 'is-error' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={cls}
      data-schedule-run-id={run.id}
      data-trigger-turn-id={run.triggerTurn.id}
      data-reply-turn-id={run.replyTurn?.id}
    >
      <ScheduleTriggerStrip
        turn={run.triggerTurn}
        forceExpand={forceExpandTrigger}
        defaultCollapsed={defaultTriggerCollapsed}
        extraContent={triggerExtraContent}
      />
      {replyContent ? <div className="pb-sched-run-reply">{replyContent}</div> : null}
    </div>
  );
}

export function ScheduleFoldGroup({
  id,
  runs,
  renderReply,
  renderRun,
  forceExpand = false,
  defaultCollapsed = true,
  renderTriggerExtra,
  className = '',
}: ScheduleFoldGroupProps) {
  const t = useText();
  const bodyId = useId();
  const [prevDefaultCollapsed, setPrevDefaultCollapsed] = useState(defaultCollapsed);
  const [prevForceExpand, setPrevForceExpand] = useState(forceExpand);
  const [userOpen, setUserOpen] = useState<boolean | null>(null);

  if (prevDefaultCollapsed !== defaultCollapsed || prevForceExpand !== forceExpand) {
    setPrevDefaultCollapsed(defaultCollapsed);
    setPrevForceExpand(forceExpand);
    setUserOpen(null);
  }

  if (runs.length === 0) return null;

  const expanded = userOpen ?? (!defaultCollapsed || forceExpand);
  const latestRun = runs[runs.length - 1];
  const latestParsed = parseScheduledTurnText(
    latestRun.triggerTurn.text,
    latestRun.triggerTurn.attribution,
  );
  const latestTime = formatScheduleTime(
    latestRun.replyTurn?.timestamp ?? latestRun.triggerTurn.timestamp,
    latestRun.replyTurn?.createdAt ?? latestRun.triggerTurn.createdAt,
  );
  const latestTitle = latestParsed.title;
  const latestPreview = summarizeScheduleReplyPreview(latestRun.replyTurn, t);

  const countLabel = t(`较早的 ${runs.length} 次定时运行`, `${runs.length} earlier scheduled runs`);
  const latestPrefix = t('最近：', 'Latest: ');
  const latestHead = [latestTime, latestTitle].filter(Boolean).join(' ');
  const hasLatestSummary = Boolean(latestHead || latestPreview);

  const ariaSummary = [
    countLabel,
    hasLatestSummary
      ? `${latestPrefix}${latestHead}${latestHead && latestPreview ? ' — ' : ''}${latestPreview}`
      : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const rootCls = [
    'pb-sched-fold',
    expanded ? 'is-expanded' : 'is-collapsed',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={rootCls}
      data-schedule-fold-id={id}
      data-run-count={runs.length}
      data-expanded={expanded ? 'true' : 'false'}
    >
      <button
        type="button"
        className="pb-sched-fold-header"
        aria-expanded={expanded}
        aria-controls={bodyId}
        aria-label={ariaSummary}
        onClick={() => setUserOpen(!expanded)}
      >
        <span className="pb-sched-fold-badge" aria-hidden="true">
          <Clock size={13} strokeWidth={2.2} />
        </span>
        <span className="pb-sched-fold-summary">
          <span className="pb-sched-fold-count">{countLabel}</span>
          {!expanded && hasLatestSummary ? (
            <>
              <span className="pb-sched-fold-sep" aria-hidden="true">·</span>
              <span className="pb-sched-fold-latest">
                <span>{latestPrefix}</span>
                {latestTime ? (
                  <span className="pb-sched-fold-latest-time tabular-nums">
                    {latestTime}
                    {latestTitle ? ' ' : ''}
                  </span>
                ) : null}
                {latestTitle ? (
                  <span className="pb-sched-fold-latest-title">{latestTitle}</span>
                ) : null}
                {latestPreview ? (
                  <span className="pb-sched-fold-latest-preview">
                    {latestHead ? ' — ' : ''}
                    {latestPreview}
                  </span>
                ) : null}
              </span>
            </>
          ) : null}
        </span>
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={`pb-sched-fold-chevron${expanded ? ' is-open' : ''}`}
        />
      </button>

      {expanded ? (
        <div id={bodyId} className="pb-sched-fold-body">
          {runs.map((run, idx) =>
            renderRun ? (
              <div key={run.id}>{renderRun(run, idx)}</div>
            ) : (
              <ScheduleRunGroup
                key={run.id}
                run={run}
                nested
                forceExpandTrigger={forceExpand}
                renderReply={
                  renderReply
                    ? (replyTurn, replyIndex) => renderReply(replyTurn, replyIndex, run)
                    : undefined
                }
                triggerExtraContent={renderTriggerExtra?.(run.triggerTurn, run)}
              />
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}
