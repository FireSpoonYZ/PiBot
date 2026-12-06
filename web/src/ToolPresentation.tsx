import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Circle,
  CircleDot,
  ClipboardList,
  ListTodo,
  MessageSquarePlus,
  Pencil,
  ShieldCheck,
  X,
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import type {
  ToolPresentation as HostToolPresentation,
  GoogleApprovalPresentation,
  GoogleApprovalResponseInput,
  TodoPresentation,
  QuestionnairePresentation,
  QuestionnaireAnswerPresentation,
  VaultUnlockPresentation,
} from '../../host-core/index.js';
import { GOOGLE_APPROVAL_PRESENTATION_KIND } from '../../center-contract/google-workspace.js';
import {
  isActiveDurableQuestionnaireTool,
  type ChatToolCallItem,
  type ChatTurn,
} from './chatTurnModel';
import { Markdown } from './Markdown';
import { ActionSlip, InlineBanner, type ActionSlipTone } from './components/ui';
import type { TaskStatus, TaskStepStatus } from './tasks/types';
import {
  GoogleAccountSelectCard,
  GoogleBrowserTakeoverCard,
  GoogleReadinessCard,
} from './google/GoogleChatCards';
import { GoogleSetupCard } from './google/GoogleSetupCard';
import { googleServiceLabel } from './google/googleCopy';
import type {
  GoogleAccountSelectPresentation,
  GoogleBrowserTakeoverPresentation,
  GoogleChatCardContext,
  GoogleReadinessPresentation,
  GoogleSetupPresentation,
  GoogleToolPresentation,
} from './google/types';
import { useText } from './ui';
import { VaultUnlockCard } from './vault/VaultUnlockCard';
import { PublishedFileCard } from './center-files/PublishedFileCard';
import { readCenterFilePublishedPresentation } from './center-files/bodyParts';
import type {
  CenterFilePublishedPresentation,
  CenterFileRecord,
} from './center-files/types';
import './tool-presentation.css';

/**
 * 工具交互呈现：消费 host LiveTool/LiveMessage 上有界白名单投影的 presentation。
 * live 帧已由 remote-live-protocol 严格校验；raw 历史直接读取 entry.model 的
 * toolResult.details.presentation 原文。这里按契约做最终把关：kind+version 严格
 * 匹配、字段类型核验、未知字段与畸形值整体拒绝——不 trim/filter/重排，
 * 选项索引与原文必须与服务端保存的问卷一一对应。
 * 类型 type-only 引用 host-core 契约，不维护重复接口。
 */

export interface TaskStepPreviewPresentation {
  id: string;
  text: string;
  status: TaskStepStatus;
  botName?: string;
}

export interface TaskPendingPromptPresentation {
  kind: 'plan' | 'question';
  botId: string;
  text: string;
  options?: string[];
}

export interface TaskPresentation {
  kind: 'task';
  version: 1;
  installationId: string;
  taskId: string;
  title: string;
  status: TaskStatus;
  cardLabel: string;
  summary?: string;
  stepCount: { done: number; total: number };
  pendingPrompt?: TaskPendingPromptPresentation | null;
  stepsPreview?: TaskStepPreviewPresentation[];
}

// Keep `center-file-published` outside inline tool-call cards so ToolCallCard never
// renders duplicate upload cards inside the process trace; Bot deliverables are collected
// and deduplicated per turn in chatTurnModel (`turn.publishedFiles`) via
// `readCenterFilePublishedPresentation` and rendered at the end of assistant turns.
export type ToolPresentation =
  | Exclude<HostToolPresentation, { kind: 'center-file-published' | 'google-setup' }>
  | TaskPresentation
  | GoogleToolPresentation;

export { readCenterFilePublishedPresentation };

export type {
  TodoPresentation,
  QuestionnairePresentation,
  VaultUnlockPresentation,
  CenterFilePublishedPresentation,
  GoogleChatCardContext,
  GoogleToolPresentation,
  GoogleSetupPresentation,
  GoogleAccountSelectPresentation,
  GoogleBrowserTakeoverPresentation,
  GoogleReadinessPresentation,
};

/** Private vaultControl response only; never submit through questionnaire or chat actions. */
export type VaultUnlockSubmitPayload =
  | { requestId: string; masterPassword: string; cancelled?: false }
  | { requestId: string; cancelled: true };

/** Approvals travel only through the private Host control channel. */
export type GoogleApprovalSubmitPayload = GoogleApprovalResponseInput;

/** 提交参数签名：宿主侧固定 callCapabilityAction 的 request 部分；deviceId/botId 由父级补。
 * 用对象 type alias（非 interface）声明，保持对 ActionRequest.input 的 JsonValue 可赋值。 */
export type QuestionnaireSubmitPayload = {
  conversationId: number;
  requestId: string;
  cancelled: boolean;
  answers: QuestionnaireSubmitAnswer[];
  globalNote?: string;
};

export type QuestionnaireSubmitAnswer = {
  questionIndex: number;
  selectedOptions?: number[];
  customText?: string;
  notes?: string;
};

const CUSTOM_TEXT_LIMIT = 2000;
const GLOBAL_NOTE_LIMIT = 2000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isOptString = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string';
const isInt = (v: unknown): v is number => Number.isSafeInteger(v);

/** 严格核验一条 todo 任务；任一字段不合规即整条记录拒绝（调用方整体 null）。 */
function checkTodoTask(task: unknown): boolean {
  if (!isRecord(task)) return false;
  if (!isInt(task.id) || (task.id as number) < 0) return false;
  if (!isNonEmptyString(task.subject)) return false;
  return task.status === 'pending' || task.status === 'in_progress' || task.status === 'completed';
}

function checkOption(option: unknown): boolean {
  if (!isRecord(option)) return false;
  if (!isNonEmptyString(option.label)) return false;
  if (!isOptString(option.description)) return false;
  return isOptString(option.preview);
}

function checkQuestion(question: unknown): boolean {
  if (!isRecord(question)) return false;
  if (!isNonEmptyString(question.question)) return false;
  if (!isNonEmptyString(question.header)) return false;
  if (question.multiSelect !== undefined && typeof question.multiSelect !== 'boolean') return false;
  if (!Array.isArray(question.options) || question.options.length < 1) return false;
  return question.options.every(checkOption);
}

function checkAnswer(answer: unknown): boolean {
  if (!isRecord(answer)) return false;
  if (!isInt(answer.questionIndex) || (answer.questionIndex as number) < 0) return false;
  if (!isNonEmptyString(answer.question)) return false;
  if (answer.kind !== 'option' && answer.kind !== 'custom' && answer.kind !== 'multi') return false;
  if (!(typeof answer.answer === 'string' || answer.answer === null)) return false;
  if (answer.selected !== undefined && !(Array.isArray(answer.selected) && answer.selected.every(isNonEmptyString))) return false;
  if (!isOptString(answer.notes) || !isOptString(answer.preview)) return false;
  return true;
}

function checkResult(result: unknown): boolean {
  if (!isRecord(result)) return false;
  if (!Array.isArray(result.answers) || !result.answers.every(checkAnswer)) return false;
  if (typeof result.cancelled !== 'boolean') return false;
  if (!isOptString(result.globalNote)) return false;
  if (result.unanswered !== undefined && !(Array.isArray(result.unanswered) && result.unanswered.every((i) => isInt(i) && i >= 0))) return false;
  return true;
}

const GOOGLE_APPROVAL_STATUSES = new Set(['pending', 'submitting', 'approved', 'denied', 'cancelled', 'expired', 'error']);
const GOOGLE_SETUP_TOP_KEYS = new Set([
  'kind',
  'version',
  'installationId',
  'botId',
  'runId',
  'state',
  'step',
  'projectId',
  'services',
  'replaceClient',
]);
const GOOGLE_SETUP_STATES = new Set(['running', 'done', 'cancelled', 'failed']);
const GOOGLE_SETUP_STEPS = new Set(['project', 'apis', 'auth_platform', 'client', 'connect']);
const GOOGLE_SETUP_SERVICES = new Set(['gmail', 'calendar', 'files', 'contacts']);
const TASK_STATUSES = new Set(['triaging', 'working', 'waiting', 'done', 'cancelled']);
const TASK_STEP_STATUSES = new Set(['unassigned', 'todo', 'working', 'waiting', 'blocked', 'done', 'cancelled']);

function checkTaskPendingPrompt(prompt: unknown): boolean {
  if (prompt === undefined || prompt === null) return true;
  if (!isRecord(prompt)) return false;
  if (prompt.kind !== 'plan' && prompt.kind !== 'question') return false;
  if (!isNonEmptyString(prompt.botId) || !isNonEmptyString(prompt.text)) return false;
  if (prompt.options !== undefined && !(Array.isArray(prompt.options) && prompt.options.every(isNonEmptyString))) return false;
  return true;
}

function checkTaskStepPreview(step: unknown): boolean {
  if (!isRecord(step)) return false;
  if (!isNonEmptyString(step.id) || !isNonEmptyString(step.text)) return false;
  if (typeof step.status !== 'string' || !TASK_STEP_STATUSES.has(step.status)) return false;
  return isOptString(step.botName);
}

/**
 * 从 live slot / 历史消息上识别 presentation；严格 kind+version 白名单核验，
 * 任何不合规结构整体返回 null——不裁剪、不填默认值，选项保持原文原序。
 * wire（live）值已过 normalizeToolPresentation，raw 历史值按同一契约把关。
 */
export function readToolPresentation(value: unknown): ToolPresentation | null {
  if (!isRecord(value) || value.version !== 1) return null;
  if (value.kind === 'todo') {
    if (!isNonEmptyString(value.installationId)) return null;
    if (!Array.isArray(value.tasks) || !value.tasks.every(checkTodoTask)) return null;
    return value as unknown as TodoPresentation;
  }
  if (value.kind === 'task') {
    if (!isNonEmptyString(value.installationId)) return null;
    if (!isNonEmptyString(value.taskId) || !isNonEmptyString(value.title) || !isNonEmptyString(value.cardLabel)) return null;
    if (typeof value.status !== 'string' || !TASK_STATUSES.has(value.status)) return null;
    if (!isOptString(value.summary)) return null;
    if (!isRecord(value.stepCount) || !isInt(value.stepCount.done) || value.stepCount.done < 0 || !isInt(value.stepCount.total) || value.stepCount.total < 0) return null;
    if (!checkTaskPendingPrompt(value.pendingPrompt)) return null;
    if (value.stepsPreview !== undefined && !(Array.isArray(value.stepsPreview) && value.stepsPreview.every(checkTaskStepPreview))) return null;
    return value as unknown as TaskPresentation;
  }
  if (value.kind === 'questionnaire') {
    if (!isNonEmptyString(value.installationId)) return null;
    if (!isNonEmptyString(value.requestId)) return null;
    if (value.status !== 'pending' && value.status !== 'answered' && value.status !== 'cancelled') return null;
    if (!isInt(value.conversationId)) return null;
    if (!Array.isArray(value.questions) || value.questions.length < 1 || !value.questions.every(checkQuestion)) return null;
    if (value.result !== undefined && !checkResult(value.result)) return null;
    return value as unknown as QuestionnairePresentation;
  }
  if (value.kind === 'vault-unlock') {
    if (!isNonEmptyString(value.installationId)) return null;
    if (Object.keys(value).some(key => !['kind', 'version', 'installationId', 'conversationId', 'requestId', 'mode', 'status', 'source', 'serverUrl'].includes(key))) return null;
    if (!isNonEmptyString(value.requestId) || !isInt(value.conversationId) || value.conversationId < 0) return null;
    if (value.mode !== 'initialize' && value.mode !== 'unlock') return null;
    if (value.status !== 'pending' && value.status !== 'unlocked' && value.status !== 'cancelled' && value.status !== 'interrupted') return null;
    if (value.source !== undefined && value.source !== 'local' && value.source !== 'vaultwarden') return null;
    if (value.serverUrl !== undefined && !isNonEmptyString(value.serverUrl)) return null;
    return value as unknown as VaultUnlockPresentation;
  }
  if (value.kind === 'google-setup') {
    if (Object.keys(value).some(key => !GOOGLE_SETUP_TOP_KEYS.has(key))) return null;
    if (!isOptString(value.installationId)) return null;
    if (!isOptString(value.botId) || !isOptString(value.projectId)) return null;
    // Tombstoned legacy `{ kind: 'google-setup', version: 1 }` without `runId` returns null
    // so blank legacy tombstones do not render an empty card.
    if (!isNonEmptyString(value.runId) || value.runId.trim() === '') return null;
    if (value.state !== undefined && (typeof value.state !== 'string' || !GOOGLE_SETUP_STATES.has(value.state))) {
      return null;
    }
    if (value.step !== undefined && (typeof value.step !== 'string' || !GOOGLE_SETUP_STEPS.has(value.step))) {
      return null;
    }
    if (value.services !== undefined) {
      if (!Array.isArray(value.services) || value.services.length > 4) return null;
      const seen = new Set<string>();
      for (const item of value.services) {
        if (typeof item !== 'string' || !GOOGLE_SETUP_SERVICES.has(item) || seen.has(item)) return null;
        seen.add(item);
      }
    }
    if (value.replaceClient !== undefined && typeof value.replaceClient !== 'boolean') return null;
    return value as unknown as GoogleSetupPresentation;
  }
  if (value.kind === GOOGLE_APPROVAL_PRESENTATION_KIND) {
    if (!isNonEmptyString(value.challengeId) || !isNonEmptyString(value.account) ||
      !isNonEmptyString(value.product) || !isNonEmptyString(value.toolName)) return null;
    if (typeof value.status !== 'string' || !GOOGLE_APPROVAL_STATUSES.has(value.status)) return null;
    if (!isOptString(value.title) || !isOptString(value.message) ||
      !isOptString(value.selectedChoice) || !isOptString(value.expiresAt)) return null;
    if (value.choices !== undefined && (!Array.isArray(value.choices) || !value.choices.every(choice =>
      isRecord(choice) && isNonEmptyString(choice.value) && isNonEmptyString(choice.label) &&
      choice.value.trim() && choice.label.trim(),
    ))) return null;
    return value as unknown as GoogleApprovalPresentation;
  }
  if (value.kind === 'google-account-select') {
    if (!isOptString(value.installationId)) return null;
    if (!isOptString(value.requestId) || !isOptString(value.botId) || !isOptString(value.actionLabel)) return null;
    if (!isOptString(value.toolName) || !isOptString(value.service) || !isOptString(value.reason) || !isOptString(value.selectedEmail)) return null;
    if (value.conversationId !== undefined && !isInt(value.conversationId)) return null;
    if (value.status !== undefined && value.status !== 'pending' && value.status !== 'selected' && value.status !== 'cancelled') return null;
    if (value.accounts !== undefined) {
      if (!Array.isArray(value.accounts)) return null;
      const valid = value.accounts.every(item =>
        isRecord(item) &&
        isNonEmptyString(item.email) &&
        isOptString(item.id) &&
        (item.status === undefined || item.status === 'connected' || item.status === 'reconnect'),
      );
      if (!valid) return null;
    }
    return value as unknown as GoogleAccountSelectPresentation;
  }
  if (value.kind === 'google-browser-takeover') {
    if (!isOptString(value.installationId)) return null;
    if (!isOptString(value.botId) || !isOptString(value.pageId) || !isOptString(value.phase)) return null;
    if (!isOptString(value.reason) || !isOptString(value.url) || !isOptString(value.step)) return null;
    if (value.canStreamInteract !== undefined && typeof value.canStreamInteract !== 'boolean') return null;
    return value as unknown as GoogleBrowserTakeoverPresentation;
  }
  if (value.kind === 'google-readiness') {
    if (!isOptString(value.installationId)) return null;
    if (!isOptString(value.account) || !isOptString(value.service) || !isOptString(value.detail) || !isOptString(value.enableUrl)) return null;
    if (value.state !== undefined && !['ready', 'needs-permission', 'api-disabled', 'blocked-by-admin', 'invalid-client', 'error', 'unconfigured', 'disconnected', 'reconnect', 'ambiguous-account'].includes(String(value.state))) return null;
    if (value.accounts !== undefined && !(Array.isArray(value.accounts) && value.accounts.every(isNonEmptyString))) return null;
    return value as unknown as GoogleReadinessPresentation;
  }
  return null;
}

export interface ActiveDockableQuestionnaire {
  turnId: string;
  toolId: string;
  tool: ChatToolCallItem;
  presentation: QuestionnairePresentation;
  /** Stable identity key (`installationId:conversationId:requestId`) for React keys & inline suppression. */
  key: string;
}

export interface FindActiveDockableQuestionnaireOptions {
  /** Whether live (non-durable) running tool slots are interactive (default true). */
  active?: boolean;
  /** When true (e.g. archived/offline), returns null so no dock card is hoisted. */
  disabled?: boolean;
}

function collectTurnTools(turn: ChatTurn): readonly ChatToolCallItem[] {
  if (turn.tools && turn.tools.length > 0) return turn.tools;
  if (!turn.blocks || turn.blocks.length === 0) return [];
  const out: ChatToolCallItem[] = [];
  for (const block of turn.blocks) {
    if (block.kind === 'tools') out.push(...block.tools);
  }
  return out;
}

function findPendingQuestionnaireInTools(
  tools: readonly ChatToolCallItem[],
  parentRunning: boolean,
  allowLive: boolean,
): { tool: ChatToolCallItem; presentation: QuestionnairePresentation } | null {
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const tool = tools[i];
    if (!tool) continue;
    const running = tool.status === 'running';
    if (tool.children && tool.children.length > 0 && parentRunning && running) {
      const nested = findPendingQuestionnaireInTools(tool.children, true, allowLive);
      if (nested) return nested;
    }
    const parsed = readToolPresentation(tool.presentation);
    if (!parsed || parsed.kind !== 'questionnaire' || parsed.status !== 'pending') {
      continue;
    }
    const isLiveRunning = allowLive && parentRunning && running && tool.presentationLive === true;
    const isDurable = isActiveDurableQuestionnaireTool(tool);
    if (isLiveRunning || isDurable) {
      return { tool, presentation: parsed };
    }
  }
  return null;
}

function questionnairePresentationKey(
  presentation: Pick<QuestionnairePresentation, 'installationId' | 'conversationId' | 'requestId'>,
): string {
  return `${presentation.installationId}:${presentation.conversationId}:${presentation.requestId}`;
}

/**
 * Find the latest active pending questionnaire in a transcript so desktop & mobile
 * integrators can hoist it into ConditionDock above the composer and hide only
 * that active pending card inline while keeping settled receipts in the transcript.
 */
export function findActiveDockableQuestionnaire(
  turns: readonly ChatTurn[],
  options?: FindActiveDockableQuestionnaireOptions,
): ActiveDockableQuestionnaire | null {
  if (options?.disabled) return null;
  const allowLive = options?.active !== false;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (!turn || turn.role !== 'assistant') continue;
    const tools = collectTurnTools(turn);
    if (tools.length === 0) continue;
    const found = findPendingQuestionnaireInTools(tools, true, allowLive);
    if (found) {
      const { tool, presentation } = found;
      return {
        turnId: turn.id,
        toolId: tool.id,
        tool,
        presentation,
        key: questionnairePresentationKey(presentation),
      };
    }
  }
  return null;
}

export interface ToolPresentationCardProps {
  presentation: ToolPresentation | CenterFilePublishedPresentation;
  /** 仅当前活跃工具的 pending 交互可提交；历史卡片一律只读。 */
  active: boolean;
  disabled?: boolean;
  questionnaireInterrupted?: boolean;
  variant?: 'desktop' | 'pet-bubble';
  /** Hoisted above the composer (e.g. inside ConditionDock): elevated surface + keyboard shortcuts. */
  docked?: boolean;
  /** Allows collapsing a pending questionnaire to its 1-line header strip. */
  collapsible?: boolean;
  /** Initial collapsed state when `collapsible` is true (uncontrolled). */
  defaultCollapsed?: boolean;
  /** Controlled collapsed state when `collapsible` is true. */
  collapsed?: boolean;
  /** Callback fired when collapse state toggles. */
  onCollapsedChange?: (collapsed: boolean) => void;
  requesterName?: string;
  googleContext?: GoogleChatCardContext;
  onSubmit?: (input: QuestionnaireSubmitPayload) => Promise<unknown>;
  onSubmitVaultUnlock?: (input: VaultUnlockSubmitPayload) => Promise<unknown>;
  onRespondGoogleApproval?: (input: GoogleApprovalSubmitPayload) => Promise<unknown>;
  onOpenLink?: (href: string) => void | Promise<unknown>;
  onOpenTask?: (taskId: string, openEdit?: boolean) => void;
  onConfirmTaskPlan?: (taskId: string) => Promise<void> | void;
  onAnswerTaskPrompt?: (taskId: string, answer: string) => Promise<void> | void;
  onPreviewFile?: (file: CenterFileRecord, presentation: CenterFilePublishedPresentation) => void;
  onDownloadFile?: (file: CenterFileRecord, presentation: CenterFilePublishedPresentation) => void;
  onDismissBubble?: () => void;
}

export function ToolPresentationCard({
  presentation,
  active,
  disabled = false,
  questionnaireInterrupted = false,
  variant,
  docked = false,
  collapsible = false,
  defaultCollapsed = false,
  collapsed,
  onCollapsedChange,
  requesterName,
  googleContext,
  onSubmit,
  onSubmitVaultUnlock,
  onRespondGoogleApproval,
  onOpenLink,
  onOpenTask,
  onConfirmTaskPlan: _onConfirmTaskPlan,
  onAnswerTaskPrompt: _onAnswerTaskPrompt,
  onPreviewFile,
  onDownloadFile,
  onDismissBubble,
}: ToolPresentationCardProps) {
  const t = useText();
  if (presentation.kind === 'center-file-published') {
    return (
      <PublishedFileCard
        presentation={presentation}
        onPreview={(file, pres) => onPreviewFile?.(file, pres)}
        onDownload={(file, pres) => onDownloadFile?.(file, pres)}
      />
    );
  }
  if (presentation.kind === 'todo') {
    return <TodoCard presentation={presentation} t={t} />;
  }
  if (presentation.kind === 'task') {
    return <TaskCard presentation={presentation} onOpenTask={onOpenTask} t={t} />;
  }
  if (presentation.kind === 'vault-unlock') {
    return <VaultUnlockCard presentation={presentation} active={active} disabled={disabled} requesterName={requesterName} onSubmit={onSubmitVaultUnlock} />;
  }
  if (presentation.kind === 'google-setup') {
    if (!presentation.runId) {
      return <p className="gws-history-line" role="note">{t('旧版 Google 配置记录（只读）。请在中心管理 → Google 完成配置。', 'Legacy Google setup (read-only). Use Center Management → Google to configure.')}</p>;
    }
    return (
      <GoogleSetupCard
        key={presentation.runId}
        presentation={presentation}
        active={active}
        disabled={disabled}
        googleContext={googleContext}
      />
    );
  }
  if (presentation.kind === GOOGLE_APPROVAL_PRESENTATION_KIND) {
    return <GoogleApprovalCard
      key={presentation.challengeId}
      presentation={presentation}
      active={active && !disabled}
      onRespondGoogleApproval={onRespondGoogleApproval}
      onOpenLink={onOpenLink}
    />;
  }
  if (presentation.kind === 'google-account-select') {
    return <GoogleAccountSelectCard presentation={presentation} active={active} disabled={disabled} googleContext={googleContext} />;
  }
  if (presentation.kind === 'google-browser-takeover') {
    return <GoogleBrowserTakeoverCard presentation={presentation} active={active} disabled={disabled} googleContext={googleContext} />;
  }
  if (presentation.kind === 'google-readiness') {
    return <GoogleReadinessCard presentation={presentation} active={active} disabled={disabled} googleContext={googleContext} />;
  }
  return (
    <QuestionnaireCard
      key={questionnairePresentationKey(presentation)}
      presentation={presentation}
      active={active && presentation.status === 'pending' && Boolean(onSubmit)}
      disabled={disabled}
      interrupted={questionnaireInterrupted && presentation.status === 'pending'}
      embeddedBubble={variant === 'pet-bubble'}
      docked={docked}
      collapsible={collapsible}
      defaultCollapsed={defaultCollapsed}
      collapsed={collapsed}
      onCollapsedChange={onCollapsedChange}
      onSubmit={onSubmit}
      onDismissBubble={onDismissBubble}
      t={t}
    />
  );
}

function GoogleApprovalCard({
  presentation,
  active,
  onRespondGoogleApproval,
  onOpenLink,
}: Pick<ToolPresentationCardProps, 'active' | 'onRespondGoogleApproval' | 'onOpenLink'> & {
  presentation: GoogleApprovalPresentation;
}) {
  const t = useText();
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const { challengeId, choices, message, title, account, product, toolName } = presentation;
  const status = presentation.status === 'pending' && active && submitting ? 'submitting' : presentation.status;
  const canRespond = Boolean(active && status === 'pending' && choices?.length && onRespondGoogleApproval);
  const labels: Record<GoogleApprovalPresentation['status'], string> = {
    pending: active ? t('等待审批', 'Awaiting approval') : t('未完成（只读）', 'Pending (read-only)'),
    submitting: t('正在提交', 'Submitting'),
    approved: t('已批准', 'Approved'),
    denied: t('已拒绝', 'Denied'),
    cancelled: t('已取消', 'Cancelled'),
    expired: t('已过期', 'Expired'),
    error: t('失败', 'Failed'),
  };

  async function respond(input: GoogleApprovalSubmitPayload) {
    if (!canRespond || !onRespondGoogleApproval) return;
    setFailed(false);
    setSubmitting(true);
    try {
      // An ACK is not a decision; only the Host projection can settle this card.
      await onRespondGoogleApproval(input);
    } catch {
      setSubmitting(false);
      setFailed(true);
    }
  }

  return (
    <ActionSlip
      className="tp-slip"
      tone={status === 'approved' ? 'live' : status === 'error' ? 'danger' : canRespond ? 'attention' : 'neutral'}
      ariaLabel={t('Google 操作审批', 'Google approval')}
      icon={<ShieldCheck size={16} aria-hidden="true" />}
      title={title || t('Google 需要你确认', 'Google requires approval')}
      meta={`${googleServiceLabel(product, t)} · ${account} · ${toolName}`}
      status={<span role="status">{labels[status]}</span>}
      footer={canRespond ? (
        <div className="tp-actions">
          {choices?.map(choice => (
            <button type="button" className="tp-btn" key={choice.value} onClick={() => void respond({ challengeId, choice: choice.value })}>
              {choice.label}
            </button>
          ))}
          <button type="button" className="tp-btn" onClick={() => void respond({ challengeId, cancelled: true })}>
            {t('取消', 'Cancel')}
          </button>
        </div>
      ) : undefined}
    >
      {/* The shared Markdown renderer skips raw HTML and renders only image alt text. */}
      {active && status === 'pending' && message ? <Markdown text={message} onOpenLink={onOpenLink} /> : null}
      {canRespond && failed ? (
        <InlineBanner compact tone="danger" role="alert" title={t('未能确认提交。请查看最新状态后再试。', 'Could not confirm submission. Check the current status before retrying.')} />
      ) : null}
    </ActionSlip>
  );
}

function taskTone(status: TaskStatus): ActionSlipTone {
  switch (status) {
    case 'done':
      return 'live';
    case 'waiting':
      return 'attention';
    case 'working':
      return 'info';
    default:
      return 'neutral';
  }
}

function TaskCard({
  presentation,
  onOpenTask,
  t,
}: {
  presentation: TaskPresentation;
  onOpenTask?: (taskId: string, openEdit?: boolean) => void;
  t: (zh: string, en: string) => string;
}) {
  const hasSteps = presentation.stepCount.total > 0;
  return (
    <ActionSlip
      className="tp-slip tp-task"
      tone={taskTone(presentation.status)}
      compact
      role="group"
      ariaLabel={presentation.title}
      icon={<ClipboardList size={16} aria-hidden="true" />}
      title={presentation.title}
      status={<span role="status">{presentation.cardLabel}</span>}
      meta={
        hasSteps ? (
          <span className="tabular-nums">
            {t(`已完成 ${presentation.stepCount.done}/${presentation.stepCount.total}`, `${presentation.stepCount.done}/${presentation.stepCount.total} done`)}
          </span>
        ) : undefined
      }
      headerExtra={
        onOpenTask ? (
          <button
            type="button"
            className="tp-btn tp-task-open-btn"
            onClick={() => onOpenTask(presentation.taskId)}
          >
            <span>{t('查看任务', 'View task')}</span>
            <ArrowRight size={14} aria-hidden="true" />
          </button>
        ) : undefined
      }
    />
  );
}

function TodoCard({ presentation, t }: { presentation: TodoPresentation; t: (zh: string, en: string) => string }) {
  const done = presentation.tasks.filter(task => task.status === 'completed').length;
  const total = presentation.tasks.length;
  const allDone = total > 0 && done === total;
  return (
    <ActionSlip
      className="tp-slip tp-todo"
      tone={allDone ? 'live' : 'neutral'}
      compact
      role="group"
      ariaLabel={t('任务列表', 'Task list')}
      icon={<ListTodo size={16} aria-hidden="true" />}
      title={t('任务列表', 'Tasks')}
      status={
        <span className="tabular-nums" role="status">
          {done}/{total}
        </span>
      }
    >
      <ul className="tp-todo-list">
        {presentation.tasks.map(task => (
          <li key={task.id} className={`tp-todo-item is-${task.status}`}>
            <span className="tp-todo-icon" aria-hidden="true">
              {task.status === 'completed' ? (
                <CheckCircle2 size={15} aria-hidden="true" />
              ) : task.status === 'in_progress' ? (
                <CircleDot size={15} aria-hidden="true" />
              ) : (
                <Circle size={15} aria-hidden="true" />
              )}
            </span>
            <span className="tp-todo-subject">{task.subject}</span>
          </li>
        ))}
        {total === 0 ? (
          <li className="tp-todo-empty">{t('暂无任务', 'No tasks')}</li>
        ) : null}
      </ul>
    </ActionSlip>
  );
}

/** preview 按 Markdown 渲染：skipHtml + 不加载图片，与上游 preview 语义一致。 */
function OptionPreview({ preview }: { preview: string }) {
  return (
    <div className="tp-preview markdown">
      <ReactMarkdown skipHtml components={{ img: () => null }}>{preview}</ReactMarkdown>
    </div>
  );
}

const RECOMMENDED_SUFFIX_RE = /\s*(?:\(\s*(?:recommended|\u63A8\u8350)\s*\)|\uFF08\s*(?:recommended|\u63A8\u8350)\s*\uFF09)\s*$/i;

function parseOptionLabel(label: string): { text: string; recommended: boolean } {
  const match = RECOMMENDED_SUFFIX_RE.exec(label);
  if (!match) return { text: label, recommended: false };
  const stripped = label.slice(0, match.index).trimEnd();
  if (!stripped) return { text: label, recommended: false };
  return { text: stripped, recommended: true };
}

export interface QuestionnaireCardProps {
  presentation: QuestionnairePresentation;
  active: boolean;
  disabled?: boolean;
  interrupted?: boolean;
  embeddedBubble?: boolean;
  docked?: boolean;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  onSubmit?: (input: QuestionnaireSubmitPayload) => Promise<unknown>;
  onDismissBubble?: () => void;
  t?: (zh: string, en: string) => string;
}

export function QuestionnaireCard({
  presentation,
  active,
  disabled = false,
  interrupted = false,
  embeddedBubble = false,
  docked = false,
  collapsible = false,
  defaultCollapsed = false,
  collapsed: controlledCollapsed,
  onCollapsedChange,
  onSubmit,
  onDismissBubble,
  t: propT,
}: QuestionnaireCardProps) {
  const fallbackT = useText();
  const t = propT ?? fallbackT;
  const errorId = useId();
  const questionTitleId = useId();
  const bodyRegionId = useId();
  const canInteract = active && presentation.status === 'pending' && Boolean(onSubmit) && !interrupted;
  const editable = canInteract && !disabled;
  const [localStatus, setLocalStatus] = useState<'settled' | null>(null);
  const [step, setStep] = useState(0);
  const [selectedMap, setSelectedMap] = useState<Record<number, number[]>>({});
  const [customTextMap, setCustomTextMap] = useState<Record<number, string>>({});
  const [customFocusIndex, setCustomFocusIndex] = useState<number | null>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const [globalNote, setGlobalNote] = useState('');
  const [error, setError] = useState('');
  const [showValidation, setShowValidation] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [uncontrolledCollapsed, setUncontrolledCollapsed] = useState(defaultCollapsed);
  /** 成功提交后保持锁定直到 live/历史终态卡片替换，防双击重复提交。 */
  const [submitted, setSubmitted] = useState(false);
  /** 同一 tick 内防重入：state 更新晚于同步 onChange 链。 */
  const submittingRef = useRef(false);
  const presentationKey = questionnairePresentationKey(presentation);
  const prevPresentationKeyRef = useRef(presentationKey);
  const autoAdvanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const customInputRefs = useRef<Record<number, HTMLInputElement | null>>({});
  const noteInputRef = useRef<HTMLInputElement | null>(null);
  const busy = submitting || submitted;

  const isCollapsed = collapsible
    ? (controlledCollapsed !== undefined ? controlledCollapsed : uncontrolledCollapsed)
    : false;
  const setCollapsed = (next: boolean) => {
    if (!collapsible) return;
    if (controlledCollapsed === undefined) setUncontrolledCollapsed(next);
    onCollapsedChange?.(next);
  };

  const totalQuestions = presentation.questions.length;
  const clampedStep = Math.min(Math.max(0, step), Math.max(0, totalQuestions - 1));
  const useStepper = totalQuestions > 1;

  const cancelAutoAdvance = () => {
    if (autoAdvanceTimerRef.current !== null) {
      clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
  };

  useEffect(() => cancelAutoAdvance, []);

  // Guard direct <QuestionnaireCard> callers that omit `key={docked.key}` from leaking
  // draft state across requests or across conversations that share a numeric requestId.
  useEffect(() => {
    if (prevPresentationKeyRef.current === presentationKey) return;
    prevPresentationKeyRef.current = presentationKey;
    cancelAutoAdvance();
    submittingRef.current = false;
    setLocalStatus(null);
    setStep(0);
    setSelectedMap({});
    setCustomTextMap({});
    setCustomFocusIndex(null);
    setNoteOpen(false);
    setGlobalNote('');
    setError('');
    setShowValidation(false);
    setSubmitting(false);
    setSubmitted(false);
    setUncontrolledCollapsed(defaultCollapsed);
  }, [presentationKey, defaultCollapsed]);

  const selectedFor = (index: number): number[] => selectedMap[index] ?? [];
  const isQuestionAnswered = (index: number): boolean =>
    selectedFor(index).length > 0 || Boolean((customTextMap[index] ?? '').trim());

  const clearError = () => {
    if (error) setError('');
  };

  const goToStep = (nextIndex: number) => {
    cancelAutoAdvance();
    setStep(Math.min(Math.max(0, nextIndex), Math.max(0, totalQuestions - 1)));
  };

  const toggleOption = (questionIndex: number, optionIndex: number, multi: boolean) => {
    cancelAutoAdvance();
    setSelectedMap(prev => {
      const current = prev[questionIndex] ?? [];
      const next = multi
        ? current.includes(optionIndex)
          ? current.filter(i => i !== optionIndex)
          : [...current, optionIndex]
        : [optionIndex];
      return { ...prev, [questionIndex]: next };
    });
    // 单选下 custom 与选项互斥：点选项即清掉已输入的自定义文本。
    if (!multi) {
      setCustomTextMap(prev => (prev[questionIndex] ? { ...prev, [questionIndex]: '' } : prev));
    }
    clearError();

    // 步进模式下：单选且无 preview 且下一题尚未作答时，轻柔前进到下一题；
    // 用户点击「上一题」修改旧选项时不会被打断抢跳。
    const chosenOption = presentation.questions[questionIndex]?.options[optionIndex];
    if (
      useStepper &&
      !multi &&
      !chosenOption?.preview &&
      questionIndex < totalQuestions - 1 &&
      !isQuestionAnswered(questionIndex + 1)
    ) {
      autoAdvanceTimerRef.current = setTimeout(() => {
        autoAdvanceTimerRef.current = null;
        setStep(current => (current === questionIndex ? questionIndex + 1 : current));
      }, 220);
    }
  };

  const changeCustomText = (questionIndex: number, multi: boolean, text: string) => {
    cancelAutoAdvance();
    setCustomTextMap(prev => ({ ...prev, [questionIndex]: text }));
    // 单选下输入 custom 即清空已选选项；multi 允许 selected + custom 并存。
    if (!multi && text !== '') {
      setSelectedMap(prev => ((prev[questionIndex] ?? []).length > 0 ? { ...prev, [questionIndex]: [] } : prev));
    }
    clearError();
  };

  const buildAnswers = () =>
    presentation.questions
      .map((_question, index) => {
        const selected = selectedFor(index);
        const customText = (customTextMap[index] ?? '').trim();
        if (selected.length === 0 && !customText) return null;
        const next: QuestionnaireSubmitPayload['answers'][number] = { questionIndex: index };
        if (selected.length > 0) next.selectedOptions = selected;
        if (customText) next.customText = customText;
        return next;
      })
      .filter((a): a is QuestionnaireSubmitPayload['answers'][number] => a !== null);

  const handleSubmit = async (cancelled: boolean) => {
    cancelAutoAdvance();
    if (!editable || !onSubmit || submittingRef.current || submitted) return;
    if (!cancelled) {
      const firstUnanswered = presentation.questions.findIndex((_q, idx) => !isQuestionAnswered(idx));
      const unansweredCount = presentation.questions.filter((_q, idx) => !isQuestionAnswered(idx)).length;
      if (unansweredCount > 0) {
        setShowValidation(true);
        if (isCollapsed) setCollapsed(false);
        if (useStepper && firstUnanswered >= 0) setStep(firstUnanswered);
        setError(t(`还有 ${unansweredCount} 道题未回答，请选择选项或填写自定义回答后再提交。`, `${unansweredCount} question(s) unanswered. Select an option or enter a custom answer before submitting.`));
        return;
      }
    }
    submittingRef.current = true;
    const payload: QuestionnaireSubmitPayload = cancelled
      ? { conversationId: presentation.conversationId, requestId: presentation.requestId, cancelled: true, answers: [] }
      : {
          conversationId: presentation.conversationId,
          requestId: presentation.requestId,
          cancelled: false,
          answers: buildAnswers(),
          globalNote: globalNote.trim() || undefined,
        };
    setSubmitting(true);
    setError('');
    setShowValidation(false);
    try {
      const result = await onSubmit(payload);
      // 并发先到者已结算：服务端返回 settled 时本地同步终态，不当作错误。
      if (result && typeof result === 'object' && (result as { status?: unknown }).status === 'settled') {
        setLocalStatus('settled');
      }
      setSubmitted(true);
    } catch (failure) {
      // 错误保留草稿，允许重试。
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const settledLocally = localStatus === 'settled' && presentation.status === 'pending';
  const displayStatus = interrupted ? 'cancelled' : presentation.status;
  const isPendingView = presentation.status === 'pending' && !interrupted && !settledLocally;
  const answeredCount = presentation.questions.filter((_q, idx) => isQuestionAnswered(idx)).length;
  const allAnswered = answeredCount === totalQuestions;
  const currentAnswered = isQuestionAnswered(clampedStep);
  const isLastStep = !useStepper || clampedStep === totalQuestions - 1;
  const nextUnansweredAfter = presentation.questions.findIndex((_q, idx) => idx > clampedStep && !isQuestionAnswered(idx));
  const firstUnansweredBefore = presentation.questions.findIndex((_q, idx) => idx < clampedStep && !isQuestionAnswered(idx));
  const nextUnanswered = nextUnansweredAfter >= 0 ? nextUnansweredAfter : firstUnansweredBefore;
  const inputDisabled = !editable || busy || settledLocally;

  const handleCardKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!docked || !editable || busy || isCollapsed) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    const target = event.target as HTMLElement | null;
    if (target) {
      const tag = target.tagName;
      if (tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
      if (tag === 'INPUT') {
        const inputType = (target as HTMLInputElement).type;
        if (inputType !== 'radio' && inputType !== 'checkbox') return;
      }
    }

    if (/^[1-9]$/.test(event.key)) {
      const optionIndex = Number(event.key) - 1;
      const currentQuestion = presentation.questions[clampedStep];
      if (currentQuestion && optionIndex < currentQuestion.options.length) {
        event.preventDefault();
        toggleOption(clampedStep, optionIndex, currentQuestion.multiSelect === true);
      }
      return;
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      if (target?.closest('button, a')) return;
      event.preventDefault();
      if (useStepper && !isLastStep) {
        goToStep(clampedStep + 1);
      } else if (useStepper && !currentAnswered && nextUnanswered >= 0) {
        goToStep(nextUnanswered);
      } else {
        void handleSubmit(false);
      }
    }
  };

  if (!isPendingView) {
    const cancelled = interrupted || presentation.result?.cancelled || presentation.status === 'cancelled';
    const receiptTitle = interrupted
      ? t('已中断', 'Interrupted')
      : settledLocally
        ? t('已结算', 'Settled')
        : cancelled
          ? t('已取消', 'Cancelled')
          : t('已确认', 'Confirmed');
    const answers = presentation.result?.answers ?? [];
    const hasExtras = Boolean(
      answers.some(a => Boolean(a.notes || a.preview)) ||
      presentation.result?.unanswered?.length ||
      presentation.result?.globalNote,
    );

    return (
      <div className="tp-questionnaire-wrap">
        <section
          role="group"
          aria-label={t('问卷结果', 'Questionnaire result')}
          className={`qa-receipt-bar is-${displayStatus}${embeddedBubble ? ' is-bubble' : ''}`}
        >
          <div className="qa-receipt-main">
            <span
              role="status"
              className={`qa-receipt-status${cancelled ? ' is-cancelled' : ''}`}
            >
              {cancelled ? (
                <X size={13} aria-hidden="true" />
              ) : (
                <Check size={13} strokeWidth={2.7} aria-hidden="true" />
              )}
              <span>{receiptTitle}</span>
            </span>

            {answers.length > 0 ? (
              <span className="qa-receipt-summary">
                {answers.map((answer: QuestionnaireAnswerPresentation, index) => {
                  const matchedHeader = presentation.questions[answer.questionIndex]?.header;
                  const label = matchedHeader || answer.question || `#${answer.questionIndex + 1}`;
                  const valueText =
                    answer.kind === 'multi' && answer.selected?.length
                      ? answer.answer
                        ? `${answer.selected.join(t('、', ', '))}${t('、', ', ')}${answer.answer}`
                        : answer.selected.join(t('、', ', '))
                      : answer.answer ?? t('（未回答）', '(unanswered)');
                  return (
                    <span key={index} className="qa-receipt-pair">
                      <span className="qa-receipt-sep" aria-hidden="true">·</span>
                      <span className="qa-receipt-q" title={answer.question}>{label}</span>
                      <span className="qa-receipt-colon" aria-hidden="true">{t('：', ': ')}</span>
                      <span className="qa-receipt-a">{valueText}</span>
                    </span>
                  );
                })}
              </span>
            ) : interrupted ? (
              <span className="qa-receipt-detail">
                <span className="qa-receipt-sep" aria-hidden="true">·</span>
                <span>{t('该问卷已中断，无法继续提交', 'This questionnaire was interrupted')}</span>
              </span>
            ) : settledLocally ? (
              <span className="qa-receipt-detail">
                <span className="qa-receipt-sep" aria-hidden="true">·</span>
                <span>{t('已由其他提交结算，以先到回答为准', 'Already settled; first answer won')}</span>
              </span>
            ) : cancelled ? (
              <span className="qa-receipt-detail">
                <span className="qa-receipt-sep" aria-hidden="true">·</span>
                <span>{t('用户已取消该问卷', 'Questionnaire cancelled')}</span>
              </span>
            ) : null}

            {embeddedBubble && onDismissBubble ? (
              <button
                type="button"
                className="qa-icon-btn qa-receipt-dismiss"
                title={t('收起气泡', 'Dismiss')}
                aria-label={t('收起气泡', 'Dismiss')}
                onClick={onDismissBubble}
              >
                <X size={13} aria-hidden="true" />
              </button>
            ) : null}
          </div>

          {hasExtras ? (
            <div className="qa-receipt-extras">
              {answers.map((answer, index) => (
                answer.notes || answer.preview ? (
                  <div key={index} className="qa-receipt-extra-item">
                    {answer.notes ? (
                      <div className="qa-receipt-subnote">{t('备注：', 'Notes: ')}{answer.notes}</div>
                    ) : null}
                    {answer.preview ? <OptionPreview preview={answer.preview} /> : null}
                  </div>
                ) : null
              ))}
              {presentation.result?.unanswered?.length ? (
                <div className="qa-receipt-subnote tabular-nums">
                  {presentation.result.unanswered.length}{t(' 题未回答', ' unanswered')}
                </div>
              ) : null}
              {presentation.result?.globalNote ? (
                <div className="qa-receipt-subnote">{t('补充：', 'Note: ')}{presentation.result.globalNote}</div>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>
    );
  }

  const currentQuestion = presentation.questions[clampedStep];
  if (!currentQuestion) return null;

  const selected = selectedFor(clampedStep);
  const groupName = `tp-q-${presentationKey}-${clampedStep}`;
  const multi = currentQuestion.multiSelect === true;
  const customText = customTextMap[clampedStep] ?? '';
  const customFilled = Boolean(customText.trim());
  const customFocused = customFocusIndex === clampedStep;
  const unanswered = !currentAnswered;
  const invalid = showValidation && unanswered;
  const questionScope = currentQuestion.header || currentQuestion.question || `#${clampedStep + 1}`;
  const isBubbleDismissible = embeddedBubble && Boolean(onDismissBubble);

  const headMainContent = (
    <>
      <span className="qa-head-question" id={questionTitleId}>
        {currentQuestion.question}
      </span>
      {multi ? <span className="qa-multi-pill">{t('可多选', 'Multi-select')}</span> : null}
      {!editable ? <span className="qa-readonly-tag">{t('只读', 'Read-only')}</span> : null}
    </>
  );

  // Dynamic single right-side CTA: quiet outline when unanswered, solid primary when answered.
  // Server requires all questions answered unless cancelled, so Skip advances to the next
  // (or earliest remaining) unanswered step rather than submitting an invalid partial payload.
  const showSkipAction = editable && useStepper && !currentAnswered && (!isLastStep || nextUnanswered >= 0);
  const showNextAction = editable && useStepper && !isLastStep && currentAnswered;
  const ctaIsPrimary = submitting || submitted || showNextAction || currentAnswered;

  const handlePrimaryCta = () => {
    if (showSkipAction) {
      goToStep(!isLastStep ? clampedStep + 1 : nextUnanswered);
      return;
    }
    if (showNextAction) {
      goToStep(clampedStep + 1);
      return;
    }
    void handleSubmit(false);
  };

  const ctaLabel = submitting
    ? t('提交中…', 'Submitting…')
    : submitted
      ? t('已提交', 'Submitted')
      : showSkipAction
        ? t('跳过', 'Skip')
        : showNextAction
          ? t('下一题', 'Next')
          : useStepper && !allAnswered
            ? `${t('提交', 'Submit')} (${answeredCount}/${totalQuestions})`
            : t('提交', 'Submit');

  const cardClasses = [
    'qa-card',
    `is-${displayStatus}`,
    embeddedBubble ? 'is-bubble' : '',
    docked ? 'is-docked' : '',
    isCollapsed ? 'is-collapsed' : '',
  ].filter(Boolean).join(' ');

  return (
    <div
      className={`tp-questionnaire-wrap${docked ? ' is-docked' : ''}`}
      data-active-questionnaire={editable && !busy && !settledLocally ? presentation.requestId : undefined}
    >
      <section
        role="group"
        aria-label={t('问卷', 'Questionnaire')}
        tabIndex={docked ? -1 : undefined}
        className={cardClasses}
        onKeyDown={handleCardKeyDown}
      >
        <header className="qa-head">
          {collapsible ? (
            <button
              type="button"
              className="qa-head-main qa-head-toggle"
              aria-expanded={!isCollapsed}
              aria-controls={bodyRegionId}
              onClick={() => setCollapsed(!isCollapsed)}
            >
              {headMainContent}
            </button>
          ) : (
            <div className="qa-head-main">
              {headMainContent}
            </div>
          )}

          <div className="qa-head-controls">
            {currentAnswered ? (
              <span
                className="qa-head-answered"
                title={t('已选择', 'Answered')}
                aria-label={t('已选择', 'Answered')}
              >
                <Check size={12} strokeWidth={2.8} aria-hidden="true" />
              </span>
            ) : null}

            {useStepper ? (
              <div className="qa-head-pager" aria-label={t('问题步骤', 'Question steps')}>
                <button
                  type="button"
                  className="qa-icon-btn"
                  disabled={clampedStep <= 0 || busy}
                  title={t('上一题', 'Previous question')}
                  aria-label={t('上一题', 'Previous question')}
                  onClick={() => goToStep(clampedStep - 1)}
                >
                  <ChevronLeft size={14} aria-hidden="true" />
                </button>
                <span
                  className="qa-step-counter tabular-nums"
                  title={t(`已答 ${answeredCount}/${totalQuestions}`, `${answeredCount}/${totalQuestions} answered`)}
                >
                  {clampedStep + 1} / {totalQuestions}
                </span>
                <button
                  type="button"
                  className="qa-icon-btn"
                  disabled={clampedStep >= totalQuestions - 1 || busy}
                  title={t('下一题', 'Next question')}
                  aria-label={t('下一题', 'Next question')}
                  onClick={() => goToStep(clampedStep + 1)}
                >
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              </div>
            ) : null}

            {collapsible ? (
              <button
                type="button"
                className="qa-icon-btn"
                aria-expanded={!isCollapsed}
                aria-controls={bodyRegionId}
                title={isCollapsed ? t('展开', 'Expand') : t('收起', 'Collapse')}
                aria-label={isCollapsed ? t('展开问题', 'Expand question') : t('收起问题', 'Collapse question')}
                onClick={() => setCollapsed(!isCollapsed)}
              >
                <ChevronDown
                  size={14}
                  aria-hidden="true"
                  className={`qa-collapse-chevron${isCollapsed ? ' is-collapsed' : ''}`}
                />
              </button>
            ) : null}

            {isBubbleDismissible ? (
              <button
                type="button"
                className="qa-icon-btn"
                title={t('收起气泡', 'Dismiss')}
                aria-label={t('收起气泡', 'Dismiss')}
                onClick={onDismissBubble}
              >
                <X size={13} aria-hidden="true" />
              </button>
            ) : editable ? (
              <button
                type="button"
                className="qa-icon-btn"
                disabled={busy}
                title={t('取消问卷', 'Cancel questionnaire')}
                aria-label={t('取消问卷', 'Cancel questionnaire')}
                onClick={() => void handleSubmit(true)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </header>

        {!isCollapsed ? (
          <div id={bodyRegionId} className="qa-panel">
            <div className="qa-body">
              <fieldset
                key={clampedStep}
                className={`qa-section${invalid ? ' is-unanswered' : ''}`}
                disabled={inputDisabled}
                data-unanswered={unanswered ? '' : undefined}
                aria-labelledby={questionTitleId}
                aria-invalid={invalid || undefined}
                aria-describedby={invalid && error ? errorId : undefined}
              >
                <legend className="sr-only">{currentQuestion.question}</legend>
                <div className="tp-options qa-options" role="group" aria-label={questionScope}>
                  {currentQuestion.options.map((option, optionIndex) => {
                    const checked = selected.includes(optionIndex);
                    const parsed = parseOptionLabel(option.label);
                    const hasDesc = Boolean(option.description && option.description.trim().length > 0);
                    return (
                      <label
                        key={optionIndex}
                        className={`qa-opt${checked ? ' is-selected' : ''}${hasDesc ? ' has-desc' : ''}${inputDisabled ? ' is-disabled' : ''}`}
                      >
                        <input
                          className="qa-sr-input"
                          type={multi ? 'checkbox' : 'radio'}
                          name={groupName}
                          checked={checked}
                          disabled={inputDisabled}
                          onChange={() => toggleOption(clampedStep, optionIndex, multi)}
                        />
                        <span className="qa-num-badge tabular-nums" aria-hidden="true">
                          {checked ? (
                            <Check size={13} strokeWidth={2.8} aria-hidden="true" />
                          ) : (
                            optionIndex + 1
                          )}
                        </span>
                        <span className="qa-opt-text">
                          <span className="qa-opt-label-row">
                            {parsed.recommended ? (
                              <>
                                <span className="sr-only">{option.label}</span>
                                <span className="qa-opt-label" aria-hidden="true">{parsed.text}</span>
                                <span className="qa-rec-pill" aria-hidden="true">{t('推荐', 'Recommended')}</span>
                              </>
                            ) : (
                              <span className="qa-opt-label">{parsed.text}</span>
                            )}
                          </span>
                          {hasDesc ? <span className="qa-opt-desc">{option.description}</span> : null}
                        </span>
                      </label>
                    );
                  })}

                  <div
                    className={`qa-custom-row${customFilled ? ' is-selected' : ''}${customFocused ? ' is-focused' : ''}${inputDisabled ? ' is-disabled' : ''}`}
                    onClick={() => {
                      if (!inputDisabled) customInputRefs.current[clampedStep]?.focus();
                    }}
                  >
                    <span className="qa-num-badge qa-custom-badge" aria-hidden="true">
                      {customFilled ? (
                        <Check size={13} strokeWidth={2.8} aria-hidden="true" />
                      ) : (
                        <Pencil size={12} strokeWidth={2} aria-hidden="true" />
                      )}
                    </span>
                    <input
                      ref={el => { customInputRefs.current[clampedStep] = el; }}
                      type="text"
                      className="qa-custom-inline-input"
                      aria-label={t(`${questionScope}：自定义回答（可选）`, `${questionScope}: Custom answer (optional)`)}
                      placeholder={t('其他，直接输入…', 'Other, type your own…')}
                      value={customText}
                      maxLength={CUSTOM_TEXT_LIMIT}
                      disabled={inputDisabled}
                      aria-invalid={invalid || undefined}
                      aria-describedby={invalid && error ? errorId : undefined}
                      onFocus={() => setCustomFocusIndex(clampedStep)}
                      onBlur={() => setCustomFocusIndex(prev => (prev === clampedStep ? null : prev))}
                      onChange={event => changeCustomText(clampedStep, multi, event.target.value)}
                    />
                  </div>
                </div>

                {/* preview 只限单选选项（上游契约）；multi 的 preview 字段不渲染。 */}
                {!multi && currentQuestion.options.map((option, optionIndex) =>
                  option.preview && selected.includes(optionIndex) ? (
                    <OptionPreview key={`preview-${optionIndex}`} preview={option.preview} />
                  ) : null,
                )}
              </fieldset>

              {noteOpen ? (
                <div className="qa-note-box">
                  <input
                    ref={noteInputRef}
                    type="text"
                    className="qa-note-input"
                    aria-label={t('整体备注（可选）', 'Overall note (optional)')}
                    placeholder={t('添加补充说明（可选）…', 'Add an overall note (optional)…')}
                    value={globalNote}
                    maxLength={GLOBAL_NOTE_LIMIT}
                    disabled={inputDisabled}
                    onChange={event => { setGlobalNote(event.target.value); clearError(); }}
                  />
                </div>
              ) : null}

              {error ? (
                <div id={errorId} className="tp-error-wrap">
                  <InlineBanner tone="danger" role="alert" compact title={error} />
                </div>
              ) : null}
            </div>

            {canInteract ? (
              <footer className="qa-footer">
                <div className="qa-foot-left">
                  {useStepper && clampedStep > 0 ? (
                    <button
                      type="button"
                      className="qa-btn-quiet"
                      disabled={busy}
                      onClick={() => goToStep(clampedStep - 1)}
                    >
                      <ArrowLeft size={13} aria-hidden="true" />
                      <span>{t('上一步', 'Back')}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={`qa-note-btn${globalNote.trim() ? ' is-has' : ''}`}
                    disabled={inputDisabled}
                    aria-expanded={noteOpen}
                    onClick={() => {
                      const next = !noteOpen;
                      setNoteOpen(next);
                      if (next) requestAnimationFrame(() => noteInputRef.current?.focus());
                    }}
                  >
                    <MessageSquarePlus size={13} aria-hidden="true" />
                    <span>{globalNote.trim() ? t('已添说明', 'Note added') : t('补充说明', 'Add note')}</span>
                  </button>
                  {isBubbleDismissible && editable ? (
                    <button
                      type="button"
                      className="qa-btn-quiet"
                      disabled={busy}
                      onClick={() => void handleSubmit(true)}
                    >
                      {t('取消', 'Cancel')}
                    </button>
                  ) : null}
                </div>

                <div className="qa-foot-right">
                  <button
                    type="button"
                    className={ctaIsPrimary ? 'qa-btn-primary tp-btn-primary' : 'qa-btn-outline'}
                    disabled={(!showSkipAction && !showNextAction && !editable) || busy}
                    aria-describedby={error ? errorId : undefined}
                    onClick={handlePrimaryCta}
                  >
                    <span>{ctaLabel}</span>
                    {showSkipAction || showNextAction ? <ArrowRight size={13} aria-hidden="true" /> : null}
                  </button>
                </div>
              </footer>
            ) : null}
          </div>
        ) : null}
      </section>
    </div>
  );
}
