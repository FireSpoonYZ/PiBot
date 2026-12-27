import { createRef, Fragment, PureComponent, useCallback, useId, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, ChevronUp, TriangleAlert } from 'lucide-react';
import { REVEAL_MATCH_EVENT } from './chat-enhancements/findHighlight';
import {
  formatTurnDuration,
  groupProcessTimelineSteps,
  partitionAssistantTurnBlocks,
  pendingToolPrompts,
  resolveTurnNoticeText,
  type ChatToolCallItem,
  type ChatTurn,
  type ChatTurnBlock,
  type TurnNotice,
} from './chatTurnModel';
import {
  collectRunningTools,
  collectToolsFromBlocks,
  summarizeToolCalls,
} from './chat-enhancements/semanticTools';
import {
  readToolPresentation,
  type GoogleApprovalSubmitPayload,
  type GoogleChatCardContext,
  type QuestionnaireSubmitPayload,
  type VaultUnlockSubmitPayload,
} from './ToolPresentation';
import { Markdown, type MarkdownProps } from './Markdown';
import { ToolCallCard } from './ToolCallCard';
import { TurnToolCallsSection } from './hub/shared';
import './turn-process-rail.css';

function useProcessDisclosure(defaultOpen: boolean) {
  const bodyId = useId();
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const expanded = userOpen ?? defaultOpen;
  const collapseRef = useCallback((el: HTMLDivElement | null) => {
    // Search also fires reveal on already-open matches. Don't pin those open after search.
    if (!el || expanded) return;
    const onRevealMatch = () => setUserOpen(true);
    el.addEventListener(REVEAL_MATCH_EVENT, onRevealMatch);
    return () => el.removeEventListener(REVEAL_MATCH_EVENT, onRevealMatch);
  }, [expanded]);

  return {
    expanded,
    close: () => setUserOpen(false),
    triggerProps: {
      'aria-expanded': expanded,
      'aria-controls': bodyId,
      onClick: () => setUserOpen(!expanded),
    },
    bodyProps: {
      ref: collapseRef,
      id: bodyId,
      'aria-hidden': !expanded || undefined,
      inert: !expanded,
    },
  };
}

function ThinkingDisclosure({
  text,
  t,
}: {
  text: string;
  t: (zh: string, en: string) => string;
}) {
  return (
    <details className="bot-chat-thinking turn-thinking-disclosure">
      <summary>
        <ChevronRight size={12} aria-hidden="true" className="turn-thinking-chevron" />
        <span>{t('思考过程', 'Thinking')}</span>
      </summary>
      <pre tabIndex={0}>{text}</pre>
    </details>
  );
}

export interface ProcessStepSummary {
  summaryText: string;
  durationLabel: string | null;
  thinkingCount: number;
  toolCount: number;
  errorCount: number;
  hasStepRunning: boolean;
}

export function summarizeProcessStep(
  blocks: readonly ChatTurnBlock[],
  isLive: boolean,
  t: (zh: string, en: string) => string,
): ProcessStepSummary {
  let thinkingCount = 0;
  for (const block of blocks) {
    if (block.kind === 'thinking') thinkingCount += 1;
  }

  const stepTools = collectToolsFromBlocks(blocks);
  const runningTools = isLive ? collectRunningTools(stepTools) : [];
  const hasStepRunning = isLive && runningTools.length > 0;

  const settledSummary =
    stepTools.length > 0 ? summarizeToolCalls(stepTools, t, { isLive: false }) : null;
  const semanticSummary = hasStepRunning
    ? summarizeToolCalls(runningTools, t, { isLive: true })
    : settledSummary;
  const stepErrorCount = settledSummary?.errorCount ?? 0;

  let summaryText: string;
  if (hasStepRunning) {
    summaryText = semanticSummary?.phrase || t('执行中', 'Working');
  } else {
    const summaryParts: string[] = [];
    if (thinkingCount > 0) {
      summaryParts.push(
        thinkingCount === 1
          ? t('思考过程', 'Thinking')
          : t(`${thinkingCount} 次思考`, `${thinkingCount} thoughts`),
      );
    }
    if (stepTools.length > 0 && semanticSummary?.phrase) {
      summaryParts.push(semanticSummary.phrase);
    }
    summaryText =
      summaryParts.length > 0
        ? summaryParts.join(' · ')
        : isLive
          ? t('执行中', 'Working')
          : t('过程记录', 'Process');
  }

  let totalDurationMs = 0;
  if (!hasStepRunning && stepTools.length > 0) {
    for (const tool of stepTools) {
      if (
        typeof tool.durationMs === 'number' &&
        Number.isFinite(tool.durationMs) &&
        tool.durationMs > 0
      ) {
        totalDurationMs += tool.durationMs;
      }
    }
  }

  const durationLabel =
    !hasStepRunning && totalDurationMs > 0
      ? totalDurationMs < 1000
        ? `${Math.round(totalDurationMs)}ms`
        : formatTurnDuration(totalDurationMs, (_zh, en) => en)
      : null;

  return {
    summaryText,
    durationLabel,
    thinkingCount,
    toolCount: settledSummary?.totalCount ?? stepTools.length,
    errorCount: stepErrorCount,
    hasStepRunning,
  };
}

interface TurnProcessStepProcessProps {
  blocks: readonly ChatTurnBlock[];
  isLive: boolean;
  forceExpand?: boolean;
  renderToolBlock: (block: Extract<ChatTurnBlock, { kind: 'tools' }>) => ReactNode;
  t: (zh: string, en: string) => string;
}

function TurnProcessStepProcess({
  blocks,
  isLive,
  forceExpand,
  renderToolBlock,
  t,
}: TurnProcessStepProcessProps) {
  const { expanded, triggerProps, bodyProps } = useProcessDisclosure(Boolean(forceExpand));
  const {
    summaryText,
    durationLabel,
    errorCount: stepErrorCount,
    hasStepRunning,
  } = summarizeProcessStep(blocks, isLive, t);

  const errorLabel =
    stepErrorCount > 0 ? t(`${stepErrorCount} 失败`, `${stepErrorCount} failed`) : '';
  const titleParts = [
    summaryText,
    !hasStepRunning && durationLabel ? durationLabel : '',
    errorLabel,
  ].filter(Boolean);

  return (
    <div
      className={`turn-process-step-process${hasStepRunning ? ' is-running' : ''}${stepErrorCount > 0 ? ' is-error' : ''}`}
    >
      <button
        type="button"
        className="turn-process-step-toggle"
        {...triggerProps}
        title={titleParts.join(' · ')}
      >
        <ChevronRight
          size={12}
          aria-hidden="true"
          className={`turn-process-step-chevron${expanded ? ' is-open' : ''}`}
        />
        <span className="turn-process-step-summary">{summaryText}</span>
        {!hasStepRunning && durationLabel ? (
          <>
            <span className="turn-process-step-sep" aria-hidden="true">·</span>
            <span className="turn-process-step-duration tabular-nums">{durationLabel}</span>
          </>
        ) : null}
        {stepErrorCount > 0 ? (
          <>
            <span className="turn-process-step-sep" aria-hidden="true">·</span>
            <span className="turn-process-step-error tabular-nums">{errorLabel}</span>
          </>
        ) : null}
      </button>

      <div
        {...bodyProps}
        className={`turn-process-step-collapse${expanded ? ' is-open' : ''}`}
      >
        <div className="turn-process-step-body">
          {blocks.map((block) =>
            block.kind === 'thinking' ? (
              <ThinkingDisclosure key={block.id} text={block.text} t={t} />
            ) : block.kind === 'tools' ? (
              <Fragment key={block.id}>{renderToolBlock(block)}</Fragment>
            ) : null,
          )}
        </div>
      </div>
    </div>
  );
}

export interface TurnProcessRailProps {
  collapseToolOutput?: boolean;
  blocks: readonly ChatTurnBlock[];
  isLive: boolean;
  forceExpand?: boolean;
  renderToolBlock: (block: Extract<ChatTurnBlock, { kind: 'tools' }>) => ReactNode;
  onOpenLink?: (href: string) => void | Promise<unknown>;
  trackEntryIds?: boolean;
  t: (zh: string, en: string) => string;
}

export function TurnProcessRail({
  collapseToolOutput = true,
  blocks,
  isLive,
  forceExpand,
  renderToolBlock,
  onOpenLink,
  trackEntryIds,
  t,
}: TurnProcessRailProps) {
  const { expanded, close, triggerProps, bodyProps } = useProcessDisclosure(
    Boolean(forceExpand) || (isLive && !collapseToolOutput),
  );
  const steps = groupProcessTimelineSteps(blocks);
  if (steps.length === 0) return null;

  const narrationCount = blocks.filter((block) => block.kind === 'text').length;
  const { phrase, genericOnly, totalCount, errorCount } = summarizeToolCalls(
    collectToolsFromBlocks(blocks),
    t,
  );
  const settledPhrase = !isLive && !genericOnly ? phrase : null;
  const titleLabel = settledPhrase || t('过程记录', 'Process');
  const parts: string[] = [];
  if (narrationCount > 0) {
    parts.push(t(`${narrationCount} 步`, narrationCount === 1 ? '1 step' : `${narrationCount} steps`));
  }
  if (!settledPhrase && totalCount > 0) {
    parts.push(t(`${totalCount} 次工具`, totalCount === 1 ? '1 tool' : `${totalCount} tools`));
  }
  if (!narrationCount && !totalCount) parts.push(t('思考过程', 'Thinking'));
  const metaLabel = parts.join(' · ');
  const errorLabel = errorCount > 0 ? t(`${errorCount} 失败`, `${errorCount} failed`) : '';

  return (
    <div className="turn-process-rail">
      <button
        type="button"
        className="turn-process-trigger"
        {...triggerProps}
        title={[titleLabel, metaLabel, errorLabel].filter(Boolean).join(' · ')}
      >
        <svg className="turn-process-icon" viewBox="0 0 14 14" width="14" height="14" fill="none" aria-hidden="true">
          <circle cx="3.25" cy="3.75" r="1.35" fill="currentColor" />
          <circle cx="3.25" cy="10.25" r="1.35" fill="currentColor" />
          <path d="M3.25 5.1v3.8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
          <path d="M6.25 3.75h5.25M6.25 10.25h3.75" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
        </svg>
        <span className="turn-process-title">{titleLabel}</span>
        {metaLabel ? (
          <>
            <span className="turn-process-sep" aria-hidden="true">·</span>
            <span className="turn-process-meta tabular-nums">{metaLabel}</span>
          </>
        ) : null}
        {errorLabel ? (
          <span className="turn-process-error tabular-nums">{errorLabel}</span>
        ) : null}
        <ChevronDown
          size={16}
          aria-hidden="true"
          className={`turn-process-chevron${expanded ? ' is-open' : ''}`}
        />
      </button>

      <div
        {...bodyProps}
        className={`turn-process-collapse${expanded ? ' is-open' : ''}`}
      >
        <div className="turn-process-timeline">
          {steps.map((step, idx) => (
            <div
              key={step.id}
              className={`turn-process-step${isLive && idx === steps.length - 1 ? ' is-active' : ''}`}
            >
              <span className="turn-process-step-dot" aria-hidden="true" />
              {step.text ? (
                <div
                  className="turn-process-step-text"
                  data-assistant-entry-id={trackEntryIds ? step.entryId : undefined}
                >
                  <Markdown text={step.text} onOpenLink={onOpenLink} />
                </div>
              ) : null}
              {step.blocks.length > 0 ? (
                <div className="turn-process-step-extras">
                  {step.blocks.length === 1 && step.blocks[0].kind === 'thinking' ? (
                    <ThinkingDisclosure key={step.blocks[0].id} text={step.blocks[0].text} t={t} />
                  ) : (
                    <TurnProcessStepProcess
                      blocks={step.blocks}
                      isLive={isLive}
                      forceExpand={forceExpand}
                      renderToolBlock={renderToolBlock}
                      t={t}
                    />
                  )}
                </div>
              ) : null}
            </div>
          ))}
        </div>
        {steps.length >= 5 ? (
          <div className="turn-process-footer">
            <button
              type="button"
              className="turn-process-footer-btn"
              onClick={close}
            >
              <span>{t('收起过程', 'Collapse')}</span>
              <ChevronUp size={12} aria-hidden="true" />
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

interface FinalAnswerProps extends MarkdownProps {
  entryId?: string;
  insideDm: boolean;
}

interface AnswerSelection {
  node: Text;
  prefix: string;
  anchorOffset: number;
  focusOffset: number;
}

// Snapshot before React writes nodeValue; a layout effect would already see the collapsed selection.
class FinalAnswer extends PureComponent<FinalAnswerProps, object, AnswerSelection | null> {
  private readonly root = createRef<HTMLDivElement>();

  private readSelection() {
    const root = this.root.current;
    if (!root) return null;
    const doc = root.ownerDocument;
    const selection = doc.getSelection?.();
    const node = selection?.anchorNode;
    const controls = 'input, textarea, select, [contenteditable]';
    if (
      selection?.rangeCount !== 1 || !(node instanceof Text) ||
      node !== selection.focusNode || !root.contains(node) ||
      node.parentElement?.closest(`mark, button, ${controls}`) || doc.activeElement?.closest(controls)
    ) return null;
    return { selection, node };
  }

  getSnapshotBeforeUpdate(prev: FinalAnswerProps): AnswerSelection | null {
    const { insideDm, text } = this.props;
    if (insideDm || text.length <= prev.text.length) return null;
    const current = this.readSelection();
    if (!current || current.selection.isCollapsed || !text.startsWith(prev.text)) return null;
    const { node, selection } = current;
    const { anchorOffset, focusOffset } = selection;
    return { node, prefix: node.data, anchorOffset, focusOffset };
  }

  componentDidUpdate(_prev: FinalAnswerProps, _state: object, snapshot?: AnswerSelection | null) {
    if (!snapshot) return;
    const current = this.readSelection();
    if (!current || current.node !== snapshot.node) return;
    const { node, selection } = current;
    // React 写回 nodeValue 时，浏览器可能把原选区两端都重置到节点开头。
    if (!selection.isCollapsed || selection.anchorOffset !== 0) return;
    if (!node.data.startsWith(snapshot.prefix)) return;
    try {
      selection.setBaseAndExtent?.(node, snapshot.anchorOffset, node, snapshot.focusOffset);
    } catch {
      // WebView 拒绝修改选区时保留原生行为。
    }
  }

  render() {
    const { entryId, text, onOpenLink } = this.props;
    return (
      <div ref={this.root} className="turn-final-answer" data-assistant-entry-id={entryId}>
        <Markdown text={text} onOpenLink={onOpenLink} />
      </div>
    );
  }
}

export function TurnNoticesList({
  notices,
  isLive = false,
  t,
}: {
  notices: readonly TurnNotice[] | undefined;
  isLive?: boolean;
  t: (zh: string, en: string) => string;
}) {
  if (!notices || notices.length === 0) return null;
  return (
    <div className="turn-notices" aria-label={t('本轮状态提示', 'Turn notices')}>
      {notices.map((notice) => (
        <div
          key={notice.code}
          className="turn-notice-item"
          data-turn-notice-code={notice.code}
          data-turn-notice-impact={notice.impact}
          role={isLive ? 'status' : 'note'}
          aria-live={isLive ? 'polite' : undefined}
        >
          <TriangleAlert size={15} className="turn-notice-icon" aria-hidden="true" />
          <span className="turn-notice-text">{resolveTurnNoticeText(notice, t)}</span>
        </div>
      ))}
    </div>
  );
}

export interface AssistantTurnBodyProps {
  turn: ChatTurn;
  isLive: boolean;
  insideDm: boolean;
  collapseToolOutput: boolean;
  hideToolOutput: boolean;
  collapseBotDm: boolean;
  forceExpand?: boolean;
  scopeKey: string;
  active: boolean;
  isLatestTurn?: boolean;
  disabled?: boolean;
  variant?: 'mobile' | 'desktop';
  requesterName?: string;
  trackEntryIds?: boolean;
  /** 进行中问卷已提升到输入框 Dock 时传入其 key，抑制行内重复渲染。 */
  suppressedQuestionnaireKey?: string;
  googleContext?: GoogleChatCardContext;
  onOpenLink?: (href: string) => void | Promise<unknown>;
  onSubmitQuestionnaire?: (installationId: string, input: QuestionnaireSubmitPayload) => Promise<unknown>;
  onSubmitVaultUnlock?: (input: VaultUnlockSubmitPayload) => Promise<unknown>;
  onRespondGoogleApproval?: (input: GoogleApprovalSubmitPayload) => Promise<unknown>;
  onOpenTask?: (taskId: string, openEdit?: boolean) => void;
  onConfirmTaskPlan?: (taskId: string) => Promise<void> | void;
  onAnswerTaskPrompt?: (taskId: string, answer: string) => Promise<void> | void;
  t: (zh: string, en: string) => string;
}

function hasPromotedTool(item: ChatToolCallItem, insideDm: boolean): boolean {
  if (readToolPresentation(item.presentation) !== null) {
    return true;
  }
  if (
    item.name === 'send_to' &&
    (item.sendTo?.scopeKind === 'dm' ||
      insideDm ||
      Boolean(
        item.sendTo &&
          (item.sendTo.text ||
            item.sendTo.silentPass ||
            (item.sendTo.fileCount && item.sendTo.fileCount > 0)),
      ))
  ) {
    return true;
  }
  return Boolean(item.children?.some((child) => hasPromotedTool(child, insideDm)));
}

export function AssistantTurnBody({
  turn,
  isLive,
  insideDm,
  collapseToolOutput,
  hideToolOutput,
  collapseBotDm,
  forceExpand,
  scopeKey,
  active,
  isLatestTurn = false,
  disabled,
  variant,
  requesterName,
  trackEntryIds,
  suppressedQuestionnaireKey,
  googleContext,
  onOpenLink,
  onSubmitQuestionnaire,
  onSubmitVaultUnlock,
  onRespondGoogleApproval,
  onOpenTask,
  onConfirmTaskPlan,
  onAnswerTaskPrompt,
  t,
}: AssistantTurnBodyProps) {
  const toolCardProps = {
    collapseOutput: collapseToolOutput,
    collapseBotDm: insideDm ? false : collapseBotDm,
    insideBotDmTurn: insideDm,
    forceExpandBotDm: Boolean(forceExpand),
    presentationOnly: hideToolOutput,
    scopeKey,
    active,
    isLatestTurn,
    disabled,
    variant,
    requesterName,
    suppressedQuestionnaireKey,
    googleContext,
    onSubmitQuestionnaire,
    onSubmitVaultUnlock,
    onRespondGoogleApproval,
    onOpenLink,
    onOpenTask,
    onConfirmTaskPlan,
    onAnswerTaskPrompt,
  };

  const renderTools = (tools: ChatToolCallItem[], key?: string) => (
    <TurnToolCallsSection key={key} tools={tools} {...toolCardProps} t={t} />
  );

  const renderProcessToolBlock = (block: Extract<ChatTurnBlock, { kind: 'tools' }>) => {
    if (!hideToolOutput) {
      return (
        <div
          key={block.id}
          className="bot-chat-tools"
          role="list"
          aria-label={t('工具调用', 'Tool calls')}
        >
          {block.tools.map((tool) => (
            <ToolCallCard key={tool.id} tool={tool} {...toolCardProps} />
          ))}
        </div>
      );
    }
    return renderTools(block.tools, block.id);
  };

  if (turn.blocks) {
    const isPromotedToolBlock = (tools: readonly ChatToolCallItem[]): boolean =>
      pendingToolPrompts(tools).length > 0 || tools.some((tool) => hasPromotedTool(tool, insideDm));

    const segments = partitionAssistantTurnBlocks(turn.blocks, {
      isLive,
      isPromotedToolBlock,
    });

    return (
      <>
        {segments.map((segment) => {
          if (segment.kind === 'process') {
            return (
              <TurnProcessRail
                key={segment.id}
                blocks={segment.blocks}
                collapseToolOutput={collapseToolOutput}
                isLive={isLive}
                forceExpand={forceExpand}
                renderToolBlock={renderProcessToolBlock}
                onOpenLink={onOpenLink}
                trackEntryIds={trackEntryIds}
                t={t}
              />
            );
          }
          const { block } = segment;
          if (block.kind === 'tools') {
            return renderTools(block.tools, block.id);
          }
          if (block.kind === 'thinking') {
            return <ThinkingDisclosure key={block.id} text={block.text} t={t} />;
          }
          return (
            <FinalAnswer
              key={block.id}
              entryId={trackEntryIds ? block.entryId : undefined}
              insideDm={insideDm}
              text={block.text}
              onOpenLink={onOpenLink}
            />
          );
        })}
        <TurnNoticesList notices={turn.notices} isLive={isLive} t={t} />
      </>
    );
  }

  return (
    <>
      {turn.thinking ? <ThinkingDisclosure text={turn.thinking} t={t} /> : null}
      {turn.tools && turn.tools.length > 0 ? renderTools(turn.tools) : null}
      {turn.text && trackEntryIds ? (
        <div data-assistant-entry-id={turn.assistantTextEntryIds?.at(-1) ?? turn.entryId}>
          <Markdown text={turn.text} onOpenLink={onOpenLink} foldLongCode />
        </div>
      ) : turn.text ? <Markdown text={turn.text} onOpenLink={onOpenLink} foldLongCode /> : null}
      <TurnNoticesList notices={turn.notices} isLive={isLive} t={t} />
    </>
  );
}
