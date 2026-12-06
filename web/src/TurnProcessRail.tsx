import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, ChevronUp } from 'lucide-react';
import {
  groupProcessTimelineSteps,
  partitionAssistantTurnBlocks,
  pendingToolPrompts,
  type ChatToolCallItem,
  type ChatTurn,
  type ChatTurnBlock,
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
import { Markdown } from './Markdown';
import { ToolCallCard } from './ToolCallCard';
import { TurnToolCallsSection } from './hub/shared';
import './turn-process-rail.css';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
const REVEAL_MATCH_EVENT = 'pibot:reveal-match';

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
      <pre>{text}</pre>
    </details>
  );
}

export interface TurnProcessRailProps {
  blocks: readonly ChatTurnBlock[];
  isLive: boolean;
  forceExpand?: boolean;
  renderToolBlock: (block: Extract<ChatTurnBlock, { kind: 'tools' }>) => ReactNode;
  onOpenLink?: (href: string) => void | Promise<unknown>;
  trackEntryIds?: boolean;
  t: (zh: string, en: string) => string;
}

export function TurnProcessRail({
  blocks,
  isLive,
  forceExpand,
  renderToolBlock,
  onOpenLink,
  trackEntryIds,
  t,
}: TurnProcessRailProps) {
  const bodyId = useId();
  const collapseRef = useRef<HTMLDivElement | null>(null);
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const expanded = userOpen ?? (isLive || Boolean(forceExpand));

  useIsomorphicLayoutEffect(() => {
    const el = collapseRef.current;
    if (!el) return;
    (el as HTMLDivElement & { inert?: boolean }).inert = !expanded;
    if (!expanded) {
      el.setAttribute('inert', '');
    } else {
      el.removeAttribute('inert');
    }
  }, [expanded]);

  useEffect(() => {
    const el = collapseRef.current;
    if (!el) return;
    const onRevealMatch = () => {
      setUserOpen(true);
    };
    el.addEventListener(REVEAL_MATCH_EVENT, onRevealMatch);
    return () => {
      el.removeEventListener(REVEAL_MATCH_EVENT, onRevealMatch);
    };
  }, []);

  const steps = groupProcessTimelineSteps(blocks);
  if (steps.length === 0) return null;

  let narrationCount = 0;
  let toolCount = 0;
  for (const block of blocks) {
    if (block.kind === 'text') narrationCount += 1;
    else if (block.kind === 'tools') toolCount += block.tools.length;
  }

  const allTools = collectToolsFromBlocks(blocks);
  const runningTools = isLive ? collectRunningTools(allTools) : [];
  const hasActiveRunningTools = isLive && runningTools.length > 0;
  const semanticSummary =
    allTools.length > 0
      ? summarizeToolCalls(hasActiveRunningTools ? runningTools : allTools, t, {
          isLive: hasActiveRunningTools,
        })
      : null;
  const hasSpecializedPhrase = Boolean(semanticSummary?.phrase && !semanticSummary.genericOnly);

  const stepEn = narrationCount === 1 ? '1 step' : `${narrationCount} steps`;
  const toolEn = toolCount === 1 ? '1 tool' : `${toolCount} tools`;

  let titleLabel: string;
  let metaLabel = '';

  if (hasActiveRunningTools && semanticSummary?.phrase) {
    titleLabel = semanticSummary.phrase;
    const parts: string[] = [];
    if (narrationCount > 0) parts.push(t(`${narrationCount} 步`, stepEn));
    if (allTools.length > runningTools.length) {
      parts.push(t(`共 ${toolCount} 次工具`, `${toolCount} total`));
    }
    if (semanticSummary.errorCount > 0) {
      parts.push(t(`${semanticSummary.errorCount} 失败`, `${semanticSummary.errorCount} failed`));
    }
    metaLabel = parts.join(' · ');
  } else if (isLive && hasSpecializedPhrase && semanticSummary?.phrase) {
    titleLabel = t('推进中', 'Working');
    const parts = [semanticSummary.phrase];
    if (semanticSummary.errorCount > 0) {
      parts.push(t(`${semanticSummary.errorCount} 失败`, `${semanticSummary.errorCount} failed`));
    }
    metaLabel = parts.join(' · ');
  } else if (!isLive && hasSpecializedPhrase && semanticSummary?.phrase) {
    titleLabel = semanticSummary.phrase;
    const parts: string[] = [];
    if (narrationCount > 0) parts.push(t(`${narrationCount} 步`, stepEn));
    if (semanticSummary.errorCount > 0) {
      parts.push(t(`${semanticSummary.errorCount} 失败`, `${semanticSummary.errorCount} failed`));
    }
    metaLabel = parts.join(' · ');
  } else {
    titleLabel = isLive ? t('推进中', 'Working') : t('过程记录', 'Process');
    metaLabel =
      narrationCount > 0 && toolCount > 0
        ? t(`${narrationCount} 步 · ${toolCount} 次工具`, `${stepEn} · ${toolEn}`)
        : narrationCount > 0
          ? t(`${narrationCount} 步`, stepEn)
          : toolCount > 0
            ? t(`${toolCount} 次工具`, toolEn)
            : t('思考过程', 'Thinking');
  }

  return (
    <div className={`turn-process-rail${isLive ? ' is-live' : ''}`}>
      <button
        type="button"
        className="turn-process-trigger"
        aria-expanded={expanded}
        aria-controls={bodyId}
        title={metaLabel ? `${titleLabel} · ${metaLabel}` : titleLabel}
        onClick={() => setUserOpen(!expanded)}
      >
        <span className="turn-process-icon" aria-hidden="true">
          {isLive ? (
            <span className="turn-process-live-dot" />
          ) : (
            <svg viewBox="0 0 14 14" width="14" height="14" fill="none" aria-hidden="true">
              <circle cx="3.25" cy="3.75" r="1.35" fill="currentColor" />
              <circle cx="3.25" cy="10.25" r="1.35" fill="currentColor" />
              <path d="M3.25 5.1v3.8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
              <path d="M6.25 3.75h5.25M6.25 10.25h3.75" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
            </svg>
          )}
        </span>
        <span className="turn-process-title">{titleLabel}</span>
        {metaLabel ? (
          <>
            <span className="turn-process-sep" aria-hidden="true">·</span>
            <span className="turn-process-meta tabular-nums">{metaLabel}</span>
          </>
        ) : null}
        <ChevronDown
          size={13}
          aria-hidden="true"
          className={`turn-process-chevron${expanded ? ' is-open' : ''}`}
        />
      </button>

      <div
        ref={collapseRef}
        id={bodyId}
        className={`turn-process-collapse${expanded ? ' is-open' : ''}`}
        aria-hidden={!expanded || undefined}
      >
        <div className="turn-process-collapse-inner">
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
                    {step.blocks.map((block) =>
                      block.kind === 'thinking' ? (
                        <ThinkingDisclosure key={block.id} text={block.text} t={t} />
                      ) : block.kind === 'tools' ? (
                        <Fragment key={block.id}>{renderToolBlock(block)}</Fragment>
                      ) : null,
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
                onClick={() => setUserOpen(false)}
              >
                <span>{t('收起过程', 'Collapse')}</span>
                <ChevronUp size={12} aria-hidden="true" />
              </button>
            </div>
          ) : null}
        </div>
      </div>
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
    if (block.tools.length < 3 && !hideToolOutput) {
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
            <div
              key={block.id}
              className="turn-final-answer"
              data-assistant-entry-id={trackEntryIds ? block.entryId : undefined}
            >
              <Markdown text={block.text} onOpenLink={onOpenLink} />
            </div>
          );
        })}
      </>
    );
  }

  return (
    <>
      {turn.thinking ? <ThinkingDisclosure text={turn.thinking} t={t} /> : null}
      {turn.tools && turn.tools.length > 0 ? renderTools(turn.tools) : null}
      {turn.text ? <Markdown text={turn.text} onOpenLink={onOpenLink} /> : null}
    </>
  );
}
