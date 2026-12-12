import { useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown, Copy, X } from 'lucide-react';
import { GOOGLE_APPROVAL_PRESENTATION_KIND } from '../../center-contract/google-workspace.js';
import type { ChatToolCallItem } from './chatTurnModel';
import {
  collectBotDmSendToTools,
  formatTurnDuration,
  pendingToolPrompts,
  resolveToolPresentationActive,
} from './chatTurnModel';
import { BotDmFoldCard } from './BotDmCard';
import { resolveToolDisplayParts } from './botToolActivity';
import { copyToClipboard } from './center-admin/primitives';
import { LabelStack } from './layout';
import {
  readToolPresentation,
  ToolPresentationCard,
  type GoogleApprovalSubmitPayload,
  type GoogleChatCardContext,
  type QuestionnaireSubmitPayload,
  type VaultUnlockSubmitPayload,
} from './ToolPresentation';
import { useText } from './ui';
import { useCoarsePointer } from './useCoarsePointer';
import './tool-call-card.css';

const COMPACT_ARG_VALUE_LIMIT = 80;

function ToolSectionCopyButton({
  value,
  ariaLabel,
  t,
}: {
  value: string;
  ariaLabel: string;
  t: (zh: string, en: string) => string;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'error'>('idle');
  const mountedRef = useRef(true);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const handleCopy = () => {
    void copyToClipboard(value).then((ok) => {
      if (!mountedRef.current) return;
      setState(ok ? 'copied' : 'error');
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current) setState('idle');
      }, 1_600);
    });
  };

  const idleText = t('复制', 'Copy');
  const copiedText = t('已复制', 'Copied');
  const errorTextLabel = t('失败', 'Failed');
  const activeText = state === 'copied' ? copiedText : state === 'error' ? errorTextLabel : idleText;

  return (
    <button
      type="button"
      className="tool-call-copy-btn"
      data-find-skip="true"
      data-copied={state === 'copied' || undefined}
      data-copy-error={state === 'error' || undefined}
      aria-label={state === 'copied' ? copiedText : state === 'error' ? t('复制失败', 'Copy failed') : ariaLabel}
      onClick={handleCopy}
    >
      {state === 'copied' ? (
        <Check size={11} aria-hidden="true" />
      ) : state === 'error' ? (
        <X size={11} aria-hidden="true" />
      ) : (
        <Copy size={11} aria-hidden="true" />
      )}
      <LabelStack active={activeText} labels={[idleText, copiedText, errorTextLabel]} />
    </button>
  );
}

function formatCompactArgValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function isLongCompactArgValue(formatted: string): boolean {
  return formatted.length > COMPACT_ARG_VALUE_LIMIT || formatted.includes('\n');
}

function previewCompactArgValue(formatted: string): string {
  const firstLine = formatted.split(/\r?\n/, 1)[0] ?? '';
  if (firstLine.length > COMPACT_ARG_VALUE_LIMIT) {
    return `${firstLine.slice(0, COMPACT_ARG_VALUE_LIMIT - 1)}…`;
  }
  return formatted.includes('\n') ? `${firstLine}…` : firstLine;
}

export interface ToolCallCardProps {
  tool: ChatToolCallItem;
  scopeKey: string;
  active: boolean;
  isLatestTurn?: boolean;
  disabled?: boolean;
  variant?: 'mobile' | 'desktop';
  requesterName?: string;
  collapseOutput: boolean;
  /** 默认折叠 Bot 间私聊（发往 DM 的 send_to 卡片）。 */
  collapseBotDm?: boolean;
  /** 位于外层已折叠的 DM 执行轮内部时为 true，避免二次折叠。 */
  insideBotDmTurn?: boolean;
  /** 会话搜索时展开折叠的 DM 卡片，并显示详情里的工具参数。 */
  forceExpandBotDm?: boolean;
  /** 仅作初始展开态（省略时回退 !collapseOutput）；用户手动切换后不再被自动覆写。 */
  defaultOpen?: boolean;
  presentationOnly?: boolean;
  /** 是否因包含嵌套 DM send_to 而自动展开父调用（默认 true；DM 详情页可传 false 以遵守折叠设置）。 */
  autoExpandSendTo?: boolean;
  /** 内部嵌套层级计数（默认 0），用于限制最大缩进 2 层。 */
  depth?: number;
  /** 当进行中的待回答问卷已提升到输入框上方 Dock 时，传入其唯一键以抑制行内重复渲染。 */
  suppressedQuestionnaireKey?: string;
  googleContext?: GoogleChatCardContext;
  onSubmitQuestionnaire?: (installationId: string, input: QuestionnaireSubmitPayload) => Promise<unknown>;
  onSubmitVaultUnlock?: (input: VaultUnlockSubmitPayload) => Promise<unknown>;
  onRespondGoogleApproval?: (input: GoogleApprovalSubmitPayload) => Promise<unknown>;
  onOpenLink?: (href: string) => void | Promise<unknown>;
  onOpenTask?: (taskId: string, openEdit?: boolean) => void;
  onConfirmTaskPlan?: (taskId: string) => Promise<void> | void;
  onAnswerTaskPrompt?: (taskId: string, answer: string) => Promise<void> | void;
}

/** One model call, its script-owned children, and its own result stay in one flat trace block. */
export function ToolCallCard({
  tool,
  scopeKey,
  active,
  isLatestTurn = false,
  disabled = false,
  variant,
  requesterName,
  collapseOutput,
  collapseBotDm = false,
  insideBotDmTurn = false,
  forceExpandBotDm = false,
  defaultOpen,
  presentationOnly = false,
  autoExpandSendTo = true,
  depth = 0,
  suppressedQuestionnaireKey,
  googleContext,
  onSubmitQuestionnaire,
  onSubmitVaultUnlock,
  onRespondGoogleApproval,
  onOpenLink,
  onOpenTask,
  onConfirmTaskPlan,
  onAnswerTaskPrompt,
}: ToolCallCardProps) {
  const t = useText();
  const panelId = useId();
  const isCoarse = useCoarsePointer();
  const mobileCompact = isCoarse && variant !== 'desktop';
  const [argsOpen, setArgsOpen] = useState(false);
  const [expandedArgKeys, setExpandedArgKeys] = useState<Record<string, boolean>>({});
  const [showRawArgs, setShowRawArgs] = useState(false);

  const presentation = readToolPresentation(tool.presentation);
  const codemode = tool.name === 'codemode';
  const script = codemode && typeof tool.args?.code === 'string' ? tool.args.code : undefined;
  const args = tool.args && Object.keys(tool.args).length > 0 ? tool.args : undefined;
  const incomplete = tool.status === 'done' && tool.outcome !== 'ok';

  const statusLabel = tool.status === 'settling' ? t('同步中', 'Syncing')
    : tool.status === 'running' ? t('调用中', 'Calling')
    : tool.status === 'error' ? t('失败', 'Failed')
      : tool.status === 'cancelled' ? t('已取消', 'Cancelled')
        : tool.status === 'interrupted' ? t('已中断', 'Interrupted')
          : incomplete ? t('结果不完整', 'Outcome unavailable') : t('已完成', 'Done');

  const icon = tool.status === 'running' || tool.status === 'settling' ? '…'
    : tool.status === 'error' ? '✕'
      : tool.status === 'cancelled' ? '⊘'
        : tool.status === 'interrupted' || incomplete ? '—' : '✓';

  const duration = tool.durationMs === undefined ? undefined
    : tool.durationMs < 1000 ? `${Math.round(tool.durationMs)}ms`
      : formatTurnDuration(tool.durationMs, (_zh, en) => en);

  const presentationKey = presentation
    ? presentation.kind === 'todo'
      ? tool.id
      : presentation.kind === 'task'
        ? presentation.taskId
        : presentation.kind === GOOGLE_APPROVAL_PRESENTATION_KIND
          ? presentation.challengeId
          : presentation.kind === 'google-setup'
            ? tool.id
            : presentation.kind === 'google-account-select'
              ? (presentation.requestId ?? tool.id)
              : presentation.kind === 'google-browser-takeover'
                ? (presentation.pageId ?? tool.id)
                : presentation.kind === 'google-readiness'
                  ? `${presentation.account ?? ''}:${presentation.service ?? ''}:${tool.id}`
                  : presentation.kind === 'questionnaire'
                    ? `${presentation.installationId}:${presentation.conversationId}:${presentation.requestId}`
                    : presentation.requestId
    : tool.id;

  const sendTo = tool.name === 'send_to' ? tool.sendTo : undefined;
  const isDmSendTo = Boolean(
    tool.name === 'send_to' &&
      (sendTo?.scopeKind === 'dm' || (insideBotDmTurn && sendTo?.scopeKind !== 'room')),
  );
  const sendToTarget = sendTo
    ? (sendTo.targetName ||
       (sendTo.scopeKind === 'room' ? t('群聊', 'Group chat') : t('对端 Bot', 'Peer Bot')))
    : undefined;
  const sendToAction = sendTo
    ? (sendTo.silentPass
        ? t('静默跳过', 'Silent pass')
        : sendTo.category === 'reply'
          ? t('回传结果', 'Reply')
          : sendTo.category === 'request'
            ? t('派发任务', 'Dispatch')
            : sendTo.category === 'public'
              ? t('群聊发言', 'Room message')
              : sendTo.category === 'notice'
                ? t('通知', 'Notice')
                : t('发送消息', 'Message'))
    : undefined;

  const hasDetails = codemode || args !== undefined || tool.output !== undefined || tool.outputTruncated ||
    (tool.parentCallId !== undefined && tool.argSummary !== undefined);
  const hasVisibleChildPresentation = Boolean(
    tool.children && (
      (tool.status === 'running' && tool.children.some(child => {
        const childPres = readToolPresentation(child.presentation);
        return child.presentationLive === true && childPres !== null && childPres.kind !== 'google-setup';
      })) ||
      pendingToolPrompts(tool.children, tool.status === 'running').length > 0
    ),
  );
  const hasVisibleChildSendTo = Boolean(
    autoExpandSendTo &&
      tool.children &&
      collectBotDmSendToTools(tool.children, insideBotDmTurn ? { dmChannel: true as const } : undefined).length > 0 &&
      (insideBotDmTurn || !collapseBotDm || forceExpandBotDm),
  );
  const shouldAutoExpandForChild = hasVisibleChildPresentation || hasVisibleChildSendTo;

  // 严格把 defaultOpen / !collapseOutput 作为初始态，在渲染期同步推导自动展开；
  // 一旦用户手动切换展开/收起，永不再由 props 或异步子调用变化自动覆盖。
  const [initialOpen] = useState<boolean>(() => defaultOpen ?? !collapseOutput);
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [autoExpandedForChild, setAutoExpandedForChild] = useState<boolean>(
    () => shouldAutoExpandForChild,
  );
  if (shouldAutoExpandForChild && !autoExpandedForChild && userOpen === null) {
    setAutoExpandedForChild(true);
  }

  const expanded = userOpen ?? (initialOpen || autoExpandedForChild);
  const hasPanelContent = hasDetails || Boolean(
    tool.error ||
    tool.children?.length ||
    tool.nestedCallsTruncated ||
    (!sendTo && tool.argSummary) ||
    (codemode && tool.status !== 'running' && tool.children === undefined),
  );

  const presentationActive = resolveToolPresentationActive(tool, presentation, active, disabled, isLatestTurn);
  const questionnaireInterrupted = presentation?.kind === 'questionnaire' && presentation.status === 'pending' &&
    (tool.status === 'error' || tool.status === 'interrupted' || tool.status === 'cancelled');
  const suppressInlinePresentation = Boolean(
    suppressedQuestionnaireKey &&
      presentation?.kind === 'questionnaire' &&
      presentation.status === 'pending' &&
      presentationActive &&
      presentationKey === suppressedQuestionnaireKey,
  );

  const presentationCard = presentation && !suppressInlinePresentation ? (
    <ToolPresentationCard
      key={`${scopeKey}:${tool.id}:${presentation.kind}:${presentationKey}`}
      presentation={presentation}
      active={presentationActive}
      disabled={disabled}
      questionnaireInterrupted={questionnaireInterrupted}
      variant={variant === 'desktop' ? 'desktop' : undefined}
      requesterName={requesterName}
      googleContext={googleContext}
      onSubmit={presentation.kind === 'questionnaire' && onSubmitQuestionnaire
        ? input => onSubmitQuestionnaire(presentation.installationId, input)
        : undefined}
      onSubmitVaultUnlock={onSubmitVaultUnlock}
      onRespondGoogleApproval={onRespondGoogleApproval}
      onOpenLink={onOpenLink}
      onOpenTask={onOpenTask}
      onConfirmTaskPlan={onConfirmTaskPlan}
      onAnswerTaskPrompt={onAnswerTaskPrompt}
    />
  ) : null;

  if (presentationOnly && !isDmSendTo) return presentationCard;
  if (presentation?.kind === 'google-setup') {
    return (
      <div key={`${scopeKey}:${tool.id}`} role="listitem" className="gws-history-listitem">
        {presentationCard}
      </div>
    );
  }

  const renderChildren = () =>
    tool.children && tool.children.length > 0 ? (
      <div
        className={`tool-call-children${depth >= 2 ? ' is-depth-capped' : ''}`}
        role="list"
        aria-label={t('脚本子调用', 'Nested tool calls')}
      >
        {tool.children.map(child => (
          <ToolCallCard
            key={child.id}
            tool={child}
            scopeKey={scopeKey}
            active={active && tool.status === 'running'}
            isLatestTurn={isLatestTurn}
            disabled={disabled}
            variant={variant}
            requesterName={requesterName}
            collapseOutput={collapseOutput}
            collapseBotDm={collapseBotDm}
            insideBotDmTurn={insideBotDmTurn}
            forceExpandBotDm={forceExpandBotDm}
            autoExpandSendTo={autoExpandSendTo}
            defaultOpen={defaultOpen}
            depth={depth + 1}
            suppressedQuestionnaireKey={suppressedQuestionnaireKey}
            googleContext={googleContext}
            onSubmitQuestionnaire={onSubmitQuestionnaire}
            onSubmitVaultUnlock={onSubmitVaultUnlock}
            onRespondGoogleApproval={onRespondGoogleApproval}
            onOpenLink={onOpenLink}
            onOpenTask={onOpenTask}
            onConfirmTaskPlan={onConfirmTaskPlan}
            onAnswerTaskPrompt={onAnswerTaskPrompt}
          />
        ))}
      </div>
    ) : null;

  const sendToSummary = sendTo
    ? [sendToTarget, sendToAction].filter(Boolean).join(' · ')
    : undefined;
  const mcpDisplay = !sendTo ? resolveToolDisplayParts(tool.name, tool.displayName) : null;

  const rowContent = (
    <>
      <span className="tool-call-icon" aria-hidden="true">{icon}</span>
      {sendTo ? (
        <span className="tool-call-name is-prose">{sendToSummary || tool.name}</span>
      ) : mcpDisplay ? (
        <span className="tool-call-name" title={isCoarse ? undefined : tool.name}>
          <span className="tool-call-mcp-server">{mcpDisplay.server}</span>
          <span className="tool-call-mcp-sep" aria-hidden="true">/</span>
          <span>{mcpDisplay.tool}</span>
        </span>
      ) : (
        <span className="tool-call-name">{tool.displayName || tool.name}</span>
      )}
      {!sendTo && tool.argSummary ? (
        <span className="tool-call-summary" title={isCoarse ? undefined : tool.argSummary}>
          {tool.argSummary}
        </span>
      ) : null}
      <span className="tool-call-state">{statusLabel}</span>
      {duration ? <span className="tool-call-duration tabular-nums">{duration}</span> : null}
      {hasPanelContent ? (
        <ChevronDown
          size={13}
          aria-hidden="true"
          className={`tool-call-chevron${expanded ? ' is-open' : ''}`}
        />
      ) : null}
    </>
  );

  // Live calls can have only a preview until history supplies the full arguments.
  const foldArgs = collapseOutput && !forceExpandBotDm && Boolean((args || tool.argSummary) && tool.output) &&
    !tool.error && (tool.status === 'running' || tool.status === 'settling' || tool.outcome === 'ok') &&
    !codemode && tool.name !== 'send_to' && !presentation && depth === 0 &&
    tool.parentCallId === undefined && !tool.children?.length && !tool.nestedCallsTruncated;
  const argsId = `${panelId}-args`;
  const renderArguments = () => {
    const value = args ? JSON.stringify(args, null, 2) : tool.argSummary;
    if (!value) return null;
    return (
      <div id={argsId} className="tool-call-section">
        <div className="tool-call-section-head">
          <span className="tool-call-label">{args ? t('参数', 'Arguments') : t('参数摘要', 'Argument preview')}</span>
          <ToolSectionCopyButton
            value={value}
            ariaLabel={args ? t('复制参数', 'Copy arguments') : t('复制参数摘要', 'Copy argument preview')}
            t={t}
          />
        </div>
        {mobileCompact && args ? (
          <>
            <dl className="tool-call-kv-list">
              {Object.entries(args).map(([key, rawValue]) => {
                const formatted = formatCompactArgValue(rawValue);
                const isLong = isLongCompactArgValue(formatted);
                const isValExpanded = Boolean(expandedArgKeys[key]);
                return (
                  <div key={key} className="tool-call-kv-row">
                    <dt className="tool-call-kv-key">{key}</dt>
                    <dd className="tool-call-kv-val-cell">
                      {isLong ? (
                        <button
                          type="button"
                          className={`tool-call-kv-val-toggle${isValExpanded ? ' is-expanded' : ''}`}
                          aria-expanded={isValExpanded}
                          onClick={() => {
                            if (!isValExpanded) setArgsOpen(true);
                            setExpandedArgKeys(prev => ({ ...prev, [key]: !prev[key] }));
                          }}
                        >
                          <span className="tool-call-kv-val-text">
                            {isValExpanded ? formatted : previewCompactArgValue(formatted)}
                          </span>
                          <span className="tool-call-kv-val-action">
                            {isValExpanded ? t('收起', 'Collapse') : t('展开', 'Expand')}
                          </span>
                        </button>
                      ) : (
                        <span className="tool-call-kv-val">{formatted}</span>
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
            <div className="tool-call-raw-wrap">
              <button
                type="button"
                className="tool-call-raw-toggle"
                aria-expanded={showRawArgs}
                onClick={() => {
                  if (!showRawArgs) setArgsOpen(true);
                  setShowRawArgs(v => !v);
                }}
              >
                {showRawArgs ? t('收起原文', 'Hide raw') : t('查看原文', 'View raw')}
              </button>
              {showRawArgs ? <pre className="tool-call-code">{value}</pre> : null}
            </div>
          </>
        ) : (
          <pre className="tool-call-code">{value}</pre>
        )}
      </div>
    );
  };

  const renderDetailPanel = () => (
    <div id={panelId} className="tool-call-panel">
      {tool.error ? (
        <div className="tool-call-section">
          <div className="tool-call-section-head">
            <span className="tool-call-label">{t('错误', 'Error')}</span>
            <ToolSectionCopyButton value={tool.error} ariaLabel={t('复制错误信息', 'Copy error')} t={t} />
          </div>
          <pre className="tool-call-error">{tool.error}</pre>
        </div>
      ) : null}

      {script !== undefined ? (
        <div className="tool-call-section">
          <div className="tool-call-section-head">
            <span className="tool-call-label">{t('脚本', 'Script')}</span>
            {script.length > 0 ? (
              <ToolSectionCopyButton value={script} ariaLabel={t('复制脚本', 'Copy script')} t={t} />
            ) : null}
          </div>
          <pre className="tool-call-code">{script}</pre>
        </div>
      ) : codemode && !args ? (
        <p className="tool-call-notice">{t('此记录未保留脚本。', 'The script is not available in this record.')}</p>
      ) : !foldArgs ? renderArguments() : null}

      {tool.children && tool.children.length > 0 ? (
        <div className="tool-call-section">
          <span className="tool-call-label">{t('子调用', 'Nested calls')}</span>
          {renderChildren()}
        </div>
      ) : null}
      {tool.nestedCallsTruncated ? (
        <p className="tool-call-notice">{t('子调用摘要已截断，部分信息未显示。', 'Nested call summaries are truncated; some information is not shown.')}</p>
      ) : null}
      {codemode && tool.status !== 'running' && tool.children === undefined ? (
        <p className="tool-call-notice">{t('此记录未保留子调用摘要。', 'No nested call summaries were recorded.')}</p>
      ) : null}

      {tool.output !== undefined ? (
        <div className="tool-call-section">
          <div className="tool-call-section-head">
            <span className={foldArgs ? 'tool-call-label tool-call-output-label' : 'tool-call-label'}>
              {tool.status === 'running' ? t('实时输出', 'Live output') : t('输出', 'Output')}
            </span>
            {foldArgs ? (
              <button
                type="button"
                className="tool-call-args-toggle"
                aria-expanded={argsOpen}
                aria-controls={argsOpen ? argsId : undefined}
                aria-label={argsOpen ? t('收起参数', 'Hide arguments') : t('展开参数', 'Show arguments')}
                onClick={() => setArgsOpen(!argsOpen)}
              >
                {t('参数', 'Arguments')}
                <ChevronDown size={11} aria-hidden="true" className={`tool-call-chevron${argsOpen ? ' is-open' : ''}`} />
              </button>
            ) : null}
            {tool.output.length > 0 ? (
              <ToolSectionCopyButton value={tool.output} ariaLabel={t('复制输出', 'Copy output')} t={t} />
            ) : null}
          </div>
          {tool.output.length > 0 || tool.status === 'running' ? (
            <pre className="tool-call-code">{tool.output}</pre>
          ) : (
            <p className="tool-call-notice">{t('（空输出）', '(Empty output)')}</p>
          )}
        </div>
      ) : codemode ? (
        <p className="tool-call-notice">{t('暂无记录的文本输出。', 'No recorded text output is available.')}</p>
      ) : null}
      {tool.outputTruncated ? (
        <p className="tool-call-notice">{t('输出已截断。', 'Output is truncated.')}</p>
      ) : null}
      {foldArgs && argsOpen ? renderArguments() : null}
    </div>
  );

  if (isDmSendTo && depth === 0) {
    const dmPeer = sendTo?.targetName?.trim() || t('对端 Bot', 'Peer bot');
    const dmPeerLabel =
      sendTo?.category === 'reply'
        ? t(`回复 ${dmPeer}`, `Reply to ${dmPeer}`)
        : t(`发给 ${dmPeer}`, `To ${dmPeer}`);
    const dmStatus: 'idle' | 'running' | 'error' =
      tool.status === 'error' ? 'error' : tool.status === 'running' ? 'running' : 'idle';
    const dmTag =
      tool.status === 'running'
        ? t('发送中…', 'Sending…')
        : tool.status === 'error'
          ? t('发送失败', 'Send failed')
          : sendToAction ?? t('私聊发送', 'DM sent');
    const dmPreview = sendTo?.silentPass
      ? t('本次无需回复（pass）', 'No reply needed (pass)')
      : (sendTo?.text || (sendTo?.fileCount && sendTo.fileCount > 0 ? t(`${sendTo.fileCount} 个附件`, `${sendTo.fileCount} file(s)`) : ''));
    const dmMetaParts = [
      sendTo?.fileCount && sendTo.fileCount > 0 ? t(`${sendTo.fileCount} 个附件`, `${sendTo.fileCount} file(s)`) : '',
      !presentationOnly && duration ? duration : '',
    ].filter(Boolean);
    const showRawToggle = !presentationOnly && hasPanelContent;
    const rawDetailsOpen = userOpen === true;
    return (
      <div
        key={`${scopeKey}:${tool.id}`}
        role="listitem"
        className={`tool-call-card is-${tool.status}${incomplete ? ' is-incomplete' : ''} is-send-to is-dm-send-to`}
      >
        <BotDmFoldCard
          direction="outgoing"
          peerLabel={dmPeerLabel}
          tag={dmTag}
          preview={dmPreview ? dmPreview.replace(/\s+/g, ' ').trim() : undefined}
          meta={dmMetaParts.join(' · ') || undefined}
          status={dmStatus}
          silent={Boolean(sendTo?.silentPass)}
          inline
          defaultCollapsed={insideBotDmTurn ? false : collapseBotDm}
          forceExpand={forceExpandBotDm}
        >
          {sendTo?.silentPass ? (
            <p className="bot-dm-send-to-silent">{t('本次无需回复（pass）', 'No reply needed (pass)')}</p>
          ) : sendTo?.text ? (
            <div className="bot-dm-send-to-text">{sendTo.text}</div>
          ) : tool.error ? (
            <pre className="tool-call-error">{tool.error}</pre>
          ) : (
            <p className="bot-dm-send-to-silent">
              {tool.status === 'running' ? t('正在发送私聊消息…', 'Sending direct message…') : t('已发送私聊消息', 'Direct message sent')}
            </p>
          )}
          {showRawToggle ? (
            <div className="bot-dm-send-to-details-bar">
              <button
                type="button"
                className="bot-dm-send-to-details-btn"
                aria-expanded={rawDetailsOpen}
                aria-controls={panelId}
                onClick={() => setUserOpen(!rawDetailsOpen)}
              >
                <span>{rawDetailsOpen ? t('收起调用详情', 'Hide call details') : t('查看调用详情', 'View call details')}</span>
                <ChevronDown size={12} aria-hidden="true" className={`tool-call-chevron${rawDetailsOpen ? ' is-open' : ''}`} />
              </button>
            </div>
          ) : null}
          {showRawToggle && rawDetailsOpen ? renderDetailPanel() : null}
        </BotDmFoldCard>
        {presentationCard}
      </div>
    );
  }

  return (
    <div
      key={`${scopeKey}:${tool.id}`}
      role="listitem"
      className={`tool-call-card is-${tool.status}${incomplete ? ' is-incomplete' : ''}${tool.parentCallId ? ' is-nested' : ''}${sendTo ? ' is-send-to' : ''}${mobileCompact ? ' is-mobile-compact' : ''}`}
    >
      {hasPanelContent ? (
        <button
          type="button"
          className={`tool-call-header tool-call-toggle${expanded ? ' is-expanded' : ''}`}
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={() => setUserOpen(!expanded)}
        >
          {rowContent}
        </button>
      ) : (
        <div className="tool-call-header">
          {rowContent}
        </div>
      )}

      {sendTo && (sendTo.text || sendTo.silentPass || (sendTo.fileCount && sendTo.fileCount > 0)) ? (
        <div className={`tool-send-to-preview${sendTo.silentPass ? ' is-silent' : ''}`}>
          <div className="tool-send-to-meta">
            <span className="tool-send-to-target">{sendToTarget}</span>
            {sendToAction ? (
              <>
                <span className="tool-send-to-sep" aria-hidden="true">·</span>
                <span className="tool-send-to-action">{sendToAction}</span>
              </>
            ) : null}
            {sendTo.fileCount && sendTo.fileCount > 0 ? (
              <>
                <span className="tool-send-to-sep" aria-hidden="true">·</span>
                <span className="tool-send-to-files tabular-nums">
                  {t(`${sendTo.fileCount} 个附件`, `${sendTo.fileCount} file(s)`)}
                </span>
              </>
            ) : null}
          </div>
          {sendTo.silentPass ? (
            <p className="tool-send-to-silent">{t('本次无需回复（pass）', 'No reply needed (pass)')}</p>
          ) : sendTo.text ? (
            <div className="tool-send-to-body">{sendTo.text}</div>
          ) : null}
        </div>
      ) : null}

      {expanded && hasPanelContent ? renderDetailPanel() : null}

      {presentationCard}
    </div>
  );
}
