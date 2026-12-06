import type {
  BodyPart,
  CenterFilePublishedPresentation,
  CenterFileRecord,
} from '../../../../center-contract/index.js';
import { GOOGLE_APPROVAL_PRESENTATION_KIND } from '../../../../center-contract/google-workspace.js';
import type {
  BotDirectoryEntry,
  BotLearningLiveState,
  BotLiveState,
  LiveHistoryItem,
  LiveTool,
  QuestionnairePresentation,
} from '../../../../host-core/index.js';
import {
  canStopBotActivity,
  isBotActivityBusy,
  resolveBotActivity,
  type BotActivity,
} from '../../../../web/src/botActivity.ts';
import type { GrokMascotState } from '../../../../web/src/grokMascotEngine.ts';
import { resolveBotToolMascotState } from '../../../../web/src/mascotStateMachine.ts';
import { toError } from '../api.ts';
import { hostStatus, type HostStatus } from '../hostService.ts';
import type { DesktopIdentity, DesktopPanelApi, ObservationHandle } from '../types';
import {
  INITIAL_PET_SNAPSHOT,
  type DesktopPetAction,
  type DesktopPetDropAction,
  type DesktopPetResult,
  type DesktopPetSnapshot,
  type PetActiveQuestionnaire,
  type PetFileDropEvent,
  type PetFileDropFeedback,
  type PetHandoffCard,
  type PetMessage,
  type PetProactiveAlert,
} from './protocol.ts';

export interface DesktopPetControllerDependencies {
  hostStatus?: () => Promise<Pick<HostStatus, 'configured' | 'deviceId'>>;
  onOpenBot?: (deviceId: string, botId: string) => void;
  onOpenFiles?: (fileId?: string) => void;
  proactivePollIntervalMs?: number;
}

const PROACTIVE_POLL_INTERVAL_MS = 15_000;
const PROACTIVE_BOARD_RESULT_KIND = 'proactive-google';
const PROACTIVE_FALLBACK_SUMMARY = '有新的邮件或日程待查看';
const PROACTIVE_FALLBACK_BOT_NAME = '邮件与日程管家';

export interface PetProjectedCards {
  questionnaire: PetActiveQuestionnaire | null;
  settledQuestionnaire: QuestionnairePresentation | null;
  handoff: PetHandoffCard | null;
}

export interface PetProjectedTranscript {
  messages: PetMessage[];
  hasPendingUserTurn: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isNonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;
const isSafeInt = (value: unknown): value is number => Number.isSafeInteger(value);

function readQuestionnaire(value: unknown): QuestionnairePresentation | null {
  if (!isRecord(value) || value.version !== 1 || value.kind !== 'questionnaire') return null;
  if (!isNonEmpty(value.installationId) || !isNonEmpty(value.requestId)) return null;
  if (!isSafeInt(value.conversationId) || value.conversationId < 0) return null;
  if (value.status !== 'pending' && value.status !== 'answered' && value.status !== 'cancelled') return null;
  if (!Array.isArray(value.questions) || value.questions.length < 1) return null;
  const validQuestions = value.questions.every((q) =>
    isRecord(q) &&
    isNonEmpty(q.question) &&
    isNonEmpty(q.header) &&
    Array.isArray(q.options) &&
    q.options.length >= 1 &&
    q.options.every((opt) => isRecord(opt) && isNonEmpty(opt.label) && (opt.description === undefined || typeof opt.description === 'string')),
  );
  return validQuestions ? (value as unknown as QuestionnairePresentation) : null;
}

function readHandoff(value: unknown, fallbackId: string): PetHandoffCard | null {
  if (!isRecord(value) || value.version !== 1) return null;
  if (value.kind === 'vault-unlock') {
    if (value.status !== 'pending' || !isNonEmpty(value.requestId)) return null;
    const initializing = value.mode === 'initialize';
    return {
      id: `vault:${value.requestId}`,
      kind: 'vault-unlock',
      title: initializing ? '需要创建并解锁密码库' : '需要解锁本机密码库',
      detail: '主助手请求读取已授权凭据。为保障安全，主密码仅在主窗口专用通道输入。',
      tone: 'attention',
      actionLabel: initializing ? '在主窗口创建' : '在主窗口解锁',
    };
  }
  if (value.kind === 'google-browser-takeover') {
    const phase = typeof value.phase === 'string' ? value.phase : '';
    if (phase === 'done' || phase === 'completed' || phase === 'closed' || phase === 'cancelled') return null;
    return {
      id: `gbt:${typeof value.pageId === 'string' && value.pageId ? value.pageId : fallbackId}`,
      kind: 'google-browser-takeover',
      title: '需要接管浏览器操作',
      detail:
        (typeof value.reason === 'string' && value.reason) ||
        (typeof value.step === 'string' && value.step) ||
        '请在主窗口中完成登录或页面操作。',
      tone: 'attention',
      actionLabel: '在主窗口接管',
    };
  }
  if (value.kind === 'google-account-select') {
    if (value.status !== 'pending') return null;
    return {
      id: `gas:${typeof value.requestId === 'string' && value.requestId ? value.requestId : fallbackId}`,
      kind: 'google-account-select',
      title: '需要选择 Google 账号',
      detail:
        (typeof value.reason === 'string' && value.reason) ||
        (typeof value.actionLabel === 'string' && value.actionLabel) ||
        '请在主窗口中选择本次操作使用的账号。',
      tone: 'info',
      actionLabel: '在主窗口选择',
    };
  }
  if (value.kind === GOOGLE_APPROVAL_PRESENTATION_KIND) {
    if ((value.status !== 'pending' && value.status !== 'submitting') || !isNonEmpty(value.challengeId)) return null;
    return {
      id: `google-approval:${value.challengeId}`,
      kind: 'google-approval',
      title: 'Google 操作审批',
      detail: value.status === 'pending' ? '请在主窗口查看并确认本次操作。' : '正在向 Google 提交审批结果。',
      tone: 'attention',
      actionLabel: '在主窗口查看',
    };
  }
  if (value.kind === 'google-readiness') {
    const state = typeof value.state === 'string' ? value.state : '';
    if (!state || state === 'ready') return null;
    return {
      id: `gr:${fallbackId}`,
      kind: 'google-readiness',
      title: 'Google 服务需要处理',
      detail: (typeof value.detail === 'string' && value.detail) || '请打开主窗口查看授权或连接状态。',
      tone: 'attention',
      actionLabel: '在主窗口查看',
    };
  }
  return null;
}

function questionnaireIdentityKey(q: Pick<QuestionnairePresentation, 'installationId' | 'conversationId' | 'requestId'>): string {
  return `${q.installationId}:${q.conversationId}:${q.requestId}`;
}

function normalizePetBodyParts(raw: unknown): BodyPart[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: BodyPart[] = [];
  for (const part of raw) {
    if (!isRecord(part)) continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      if (!part.text) continue;
      const prev = out[out.length - 1];
      if (prev && prev.type === 'text') {
        prev.text += part.text;
      } else {
        out.push({ type: 'text', text: part.text });
      }
    } else if (
      part.type === 'centerFile' &&
      isNonEmpty(part.libraryId) &&
      isNonEmpty(part.fileId) &&
      isNonEmpty(part.nameAtInsert)
    ) {
      out.push({
        type: 'centerFile',
        libraryId: part.libraryId,
        fileId: part.fileId,
        nameAtInsert: part.nameAtInsert,
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

function hasPetCenterFileRefs(parts: readonly BodyPart[] | undefined): boolean {
  return Boolean(parts && parts.some((p) => p.type === 'centerFile'));
}

function flattenPetBodyParts(parts: readonly BodyPart[]): string {
  let text = '';
  for (const part of parts) {
    if (part.type === 'text') text += part.text;
    else text += `@${part.nameAtInsert}`;
  }
  return text;
}

function buildFileDropBodyParts(files: readonly CenterFileRecord[]): BodyPart[] {
  const parts: BodyPart[] = [];
  files.forEach((file, idx) => {
    if (idx > 0) parts.push({ type: 'text', text: ' ' });
    parts.push({
      type: 'centerFile',
      libraryId: file.libraryId,
      fileId: file.fileId,
      nameAtInsert: file.name,
    });
  });
  return parts;
}

const VALID_PUBLISHED_KINDS = new Set(['image', 'text', 'pdf', 'media', 'archive', 'other']);
const VALID_PUBLISHED_PREVIEW_KINDS = new Set(['text', 'image', 'none']);
const PUBLISHED_SHA256_RE = /^[0-9a-f]{64}$/i;

function readPublishedFilePresentation(value: unknown): CenterFilePublishedPresentation | null {
  if (!isRecord(value) || value.version !== 1 || value.kind !== 'center-file-published') return null;
  if (!isNonEmpty(value.libraryId) || !isNonEmpty(value.fileId) || !isNonEmpty(value.name)) return null;
  if (typeof value.kindCategory !== 'string' || !VALID_PUBLISHED_KINDS.has(value.kindCategory)) return null;
  if (!isNonEmpty(value.mime)) return null;
  if (typeof value.sizeBytes !== 'number' || !Number.isSafeInteger(value.sizeBytes) || value.sizeBytes < 0) return null;
  if (typeof value.sha256 !== 'string' || !PUBLISHED_SHA256_RE.test(value.sha256)) return null;
  if (typeof value.previewKind !== 'string' || !VALID_PUBLISHED_PREVIEW_KINDS.has(value.previewKind)) return null;
  return {
    kind: 'center-file-published',
    version: 1,
    libraryId: value.libraryId,
    fileId: value.fileId,
    name: value.name,
    kindCategory: value.kindCategory as CenterFilePublishedPresentation['kindCategory'],
    mime: value.mime,
    sizeBytes: value.sizeBytes,
    sha256: value.sha256,
    previewKind: value.previewKind as CenterFilePublishedPresentation['previewKind'],
  };
}

const TRUSTED_CENTER_FILE_UPLOAD_TOOL = 'center_file_upload_workspace';

/** The pet shows a small recent primary transcript; full history stays in the main chat. */
export function projectPetTranscript(history: readonly LiveHistoryItem[]): PetProjectedTranscript {
  const items: readonly LiveHistoryItem[] = Array.isArray(history) ? history : [];
  const cutoff = items.reduce((last, item) => item.kind === 'pi.reset' ? Math.max(last, item.id) : last, 0);
  const messages: PetMessage[] = [];
  let lastRole: 'user' | 'assistant' | null = null;
  let pendingPublished: CenterFilePublishedPresentation[] = [];
  let pendingPublishedIds = new Set<string>();
  let pendingPublishedFallbackId = '';

  const addPendingPublished = (
    published: CenterFilePublishedPresentation | null,
    fallbackId: string,
  ) => {
    if (!published || pendingPublishedIds.has(published.fileId)) return;
    pendingPublishedIds.add(published.fileId);
    pendingPublished.push(published);
    pendingPublishedFallbackId = fallbackId;
  };

  const flushPendingPublished = () => {
    if (pendingPublished.length === 0) return;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === 'assistant') {
      const existing = prev.publishedFiles ?? [];
      const seen = new Set(existing.map((f) => f.fileId));
      const added = pendingPublished.filter((f) => !seen.has(f.fileId));
      if (added.length > 0) {
        prev.publishedFiles = [...existing, ...added];
      }
    } else {
      lastRole = 'assistant';
      messages.push({
        id: pendingPublishedFallbackId,
        role: 'assistant',
        text: '',
        publishedFiles: pendingPublished,
      });
    }
    pendingPublished = [];
    pendingPublishedIds = new Set<string>();
    pendingPublishedFallbackId = '';
  };

  for (const item of items) {
    if (item.id <= cutoff) continue;
    if (item.kind === 'host.scope-message') continue;
    const channel = item.attribution?.channel;
    if (channel === 'room' || channel === 'dm') continue;
    const itemMessages = Array.isArray(item.messages) ? item.messages : [];
    itemMessages.forEach((message, index) => {
      const msgId = item.id + ':' + index;
      const trimmed = typeof message.text === 'string' ? message.text.trim() : '';
      if (message.role === 'user') {
        flushPendingPublished();
        lastRole = 'user';
        const rawParts = normalizePetBodyParts((message as { bodyParts?: unknown }).bodyParts);
        const bodyParts = hasPetCenterFileRefs(rawParts) ? rawParts : undefined;
        const text = typeof message.text === 'string' && message.text.length > 0
          ? message.text
          : bodyParts
            ? flattenPetBodyParts(bodyParts)
            : '';
        if (trimmed || bodyParts) {
          messages.push({
            id: msgId,
            role: 'user',
            text,
            ...(bodyParts ? { bodyParts } : {}),
          });
        }
      } else if (message.role === 'toolResult') {
        const rawMsg = message as {
          toolName?: unknown;
          isError?: unknown;
          presentation?: unknown;
          nestedCalls?: unknown;
        };
        if (rawMsg.toolName === TRUSTED_CENTER_FILE_UPLOAD_TOOL && rawMsg.isError !== true) {
          addPendingPublished(readPublishedFilePresentation(rawMsg.presentation), msgId);
        }
        if (Array.isArray(rawMsg.nestedCalls)) {
          for (const call of rawMsg.nestedCalls) {
            if (!isRecord(call)) continue;
            if (call.name !== TRUSTED_CENTER_FILE_UPLOAD_TOOL || call.status !== 'ok') continue;
            addPendingPublished(readPublishedFilePresentation(call.presentation), msgId);
          }
        }
      } else if (message.role === 'assistant' && trimmed) {
        lastRole = 'assistant';
        const attached = pendingPublished.length > 0 ? pendingPublished : undefined;
        pendingPublished = [];
        pendingPublishedIds = new Set<string>();
        pendingPublishedFallbackId = '';
        messages.push({
          id: msgId,
          role: 'assistant',
          text: message.text,
          ...(attached ? { publishedFiles: attached } : {}),
        });
      }
    });
  }
  flushPendingPublished();
  return {
    messages: messages.slice(-12),
    hasPendingUserTurn: lastRole === 'user',
  };
}

/** The pet shows a small recent transcript; full history stays in the main chat. */
export function projectPetMessages(history: readonly LiveHistoryItem[]): PetMessage[] {
  return projectPetTranscript(history).messages;
}

function extractActiveToolName(tools: readonly LiveTool[] | undefined): string | null {
  if (!Array.isArray(tools)) return null;
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const tool = tools[i];
    if (!tool || tool.status !== 'running') continue;
    const name = typeof tool.name === 'string' ? tool.name.trim() : '';
    if (name) return name;
  }
  return null;
}

function hasThinkingPayload(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (!Array.isArray(value)) return false;
  for (const part of value) {
    if (!isRecord(part) || part.type !== 'thinking') continue;
    if (typeof part.thinking === 'string' && part.thinking.trim().length > 0) return true;
    if (typeof part.text === 'string' && part.text.trim().length > 0) return true;
  }
  return false;
}

function detectLiveThinking(live: BotLiveState, hasStreamingText: boolean): boolean {
  if (hasStreamingText) return false;
  const rawGen: unknown = live.generation;
  if (isRecord(rawGen)) {
    if (hasThinkingPayload(rawGen.thinking) || hasThinkingPayload(rawGen.blocks)) {
      return true;
    }
  }
  const history = Array.isArray(live.history) ? live.history : [];
  const cutoff = history.reduce((last, item) => (item?.kind === 'pi.reset' ? Math.max(last, item.id) : last), 0);
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const item = history[i];
    if (!item || item.id <= cutoff) continue;
    if (item.kind === 'host.scope-message') continue;
    const channel = item.attribution?.channel;
    if (channel === 'room' || channel === 'dm') continue;
    const rawModel: unknown = (item as LiveHistoryItem & { model?: unknown }).model;
    const blocks: readonly unknown[] = Array.isArray(rawModel) && rawModel.length > 0
      ? rawModel
      : Array.isArray(item.messages)
        ? item.messages
        : [];
    for (let j = blocks.length - 1; j >= 0; j -= 1) {
      const msg = blocks[j];
      if (!isRecord(msg)) continue;
      if (msg.role === 'user') return false;
      if (msg.role === 'assistant') {
        if (
          hasThinkingPayload(msg.thinking) ||
          hasThinkingPayload(msg.content) ||
          hasThinkingPayload(msg.blocks)
        ) {
          return true;
        }
        if (typeof msg.text === 'string' && msg.text.trim().length > 0) {
          return false;
        }
      }
    }
  }
  return false;
}

export function resolvePetMascotState(params: {
  connection: DesktopPetSnapshot['connection'];
  activity: BotActivity;
  isStreaming: boolean;
  awaitingUser: boolean;
  activeToolName?: string | null;
  awaitingSecurityApproval?: boolean;
  learning?: BotLearningLiveState | null;
}): GrokMascotState {
  if (params.connection !== 'ready') return 'idle';
  if (params.activity.phase === 'stopping') return 'powering-down';
  if (params.awaitingSecurityApproval) return 'alerting';
  if (params.awaitingUser) return 'blocked';
  if (isBotActivityBusy(params.activity)) {
    if (params.isStreaming) return 'streaming';
    if (params.activity.phase === 'compacting') return 'spawning';
    if (
      params.activity.phase === 'queued' ||
      params.activity.phase === 'preparing' ||
      params.activity.phase === 'interrupting'
    ) {
      return 'waiting';
    }
    if (typeof params.activeToolName === 'string' && params.activeToolName.trim()) {
      return resolveBotToolMascotState(params.activeToolName);
    }
    return 'working';
  }
  if (params.activity.phase === 'failed') return 'failed';
  if (params.learning?.active) {
    return params.learning.phase === 'writing' ? 'writing' : 'curious';
  }
  return 'idle';
}

/** Project active interactive cards (questionnaire, security handoff) for pet bubbles. */
export function projectPetCards(
  live: BotLiveState,
  activity: BotActivity,
  connectionReady: boolean,
): PetProjectedCards {
  const history = Array.isArray(live.history) ? live.history : [];
  const tools = Array.isArray(live.tools) ? live.tools : [];
  const cutoff = history.reduce((last, item) => item.kind === 'pi.reset' ? Math.max(last, item.id) : last, 0);
  const canSubmitQuestionnaire =
    connectionReady &&
    activity.phase !== 'stopping' &&
    activity.phase !== 'interrupting' &&
    activity.source !== 'room' &&
    activity.source !== 'dm';

  const durableSet = Array.isArray(live.durableWaits)
    ? new Set(live.durableWaits.map((w) => `${w.installationId}:${w.conversationId}:${w.requestId}`))
    : null;

  let questionnaire: PetActiveQuestionnaire | null = null;
  let settledQuestionnaire: QuestionnairePresentation | null = null;
  let handoff: PetHandoffCard | null = null;

  // 1) Scan live tool slots (newest first) for active interactive presentations.
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const tool = tools[i];
    if (!tool) continue;
    const pres = tool.presentation;
    if (!pres) continue;

    if (!questionnaire) {
      const q = readQuestionnaire(pres);
      if (q && q.status === 'pending') {
        const key = questionnaireIdentityKey(q);
        const isDurable = durableSet !== null ? durableSet.has(key) : tool.durableWait === true;
        const interrupted =
          tool.outcome === 'error' || tool.outcome === 'cancelled' || tool.outcome === 'interrupted';
        if (tool.status === 'running' || isDurable) {
          questionnaire = {
            toolCallId: tool.callId,
            presentation: q,
            interactive: canSubmitQuestionnaire && !interrupted,
            interrupted,
          };
        }
      }
    }
    if (!handoff && tool.status === 'running') {
      handoff = readHandoff(pres, tool.callId);
    }
  }

  // 2) Scan post-reset history for durable pending and recently settled questionnaires.
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const item = history[i];
    if (!item || item.id <= cutoff) continue;
    const msgs = Array.isArray(item.messages) ? item.messages : [];
    for (let j = msgs.length - 1; j >= 0; j -= 1) {
      const msg = msgs[j];
      if (!msg || msg.role !== 'toolResult' || !msg.presentation) continue;
      const rawPres: unknown = msg.presentation;

      const q = readQuestionnaire(rawPres);
      if (q) {
        if (q.status === 'pending' && !questionnaire) {
          const key = questionnaireIdentityKey(q);
          const isDurable = durableSet !== null ? durableSet.has(key) : msg.durableWait === true;
          if (isDurable) {
            questionnaire = {
              toolCallId: msg.toolCallId ?? `history:${item.id}:${j}`,
              presentation: q,
              interactive: canSubmitQuestionnaire,
              interrupted: false,
            };
          }
        } else if ((q.status === 'answered' || q.status === 'cancelled') && !settledQuestionnaire) {
          settledQuestionnaire = q;
        }
      }

    }
  }

  return {
    questionnaire,
    settledQuestionnaire,
    handoff,
  };
}

/** Relay target selection belongs to the main UI, not the pet's local Bot binding. */
function connectionKey(api: DesktopPanelApi): string {
  const id = api.identity;
  return id
    ? JSON.stringify([id.profileId, id.kind, id.generation, id.kind === 'local' ? id.targetDeviceId : '', api.transportConnected])
    : '';
}

function unwrapCenterAdminData(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  if ('ok' in raw && raw.ok === false) return null;
  if ('data' in raw && isRecord(raw.data)) return raw.data;
  return raw;
}

function readProactiveLastResult(
  value: unknown,
): { id: string; summary: string; completedAt: string | null } | null {
  if (!isRecord(value) || !isNonEmpty(value.id)) return null;
  if (value.kind !== PROACTIVE_BOARD_RESULT_KIND) return null;
  const summary =
    typeof value.summary === 'string' && value.summary.trim()
      ? value.summary.trim()
      : PROACTIVE_FALLBACK_SUMMARY;
  const completedAt =
    typeof value.completedAt === 'string' && value.completedAt.trim()
      ? value.completedAt.trim()
      : null;
  return { id: value.id, summary, completedAt };
}

function sameProactiveAlert(a: PetProactiveAlert | null, b: PetProactiveAlert | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.deviceId === b.deviceId &&
    a.botId === b.botId &&
    a.botName === b.botName &&
    a.resultId === b.resultId &&
    a.summary === b.summary &&
    a.completedAt === b.completedAt
  );
}

function proactiveBindingKey(deviceId: string, botId: string): string {
  return `${deviceId}\0${botId}`;
}

export function createDesktopPetController(
  api: DesktopPanelApi,
  onSnapshot: (snapshot: DesktopPetSnapshot) => void,
  dependencies: DesktopPetControllerDependencies = {},
) {
  const readHost = dependencies.hostStatus ?? hostStatus;
  const proactiveIntervalMs = dependencies.proactivePollIntervalMs ?? PROACTIVE_POLL_INTERVAL_MS;
  let value: DesktopPetSnapshot = { ...INITIAL_PET_SNAPSHOT, hostSessionId: crypto.randomUUID() };
  let active = false;
  let unsubscribe: (() => void) | null = null;
  let observedConnection = '';
  let refreshEpoch = 0;
  let observationEpoch = 0;
  let observation: ObservationHandle | null = null;
  let identity: DesktopIdentity | null = null;
  let bot: BotDirectoryEntry | null = null;
  let live: BotLiveState | null = null;
  let generationSerial = 0;
  let sending = false;
  let proactiveTimer: ReturnType<typeof setInterval> | null = null;
  let proactiveEpoch = 0;
  let proactiveRequestId = 0;
  let proactiveInFlight = false;
  let proactiveProfileKey = '';
  const botNameByKey = new Map<string, string>();
  const proactiveBaselineIds = new Map<string, string | null>();
  const dismissedProactiveResultIds = new Set<string>();
  const frozenDropBatches = new Map<
    string,
    {
      deviceId: string | null;
      botId: string | null;
      botName: string;
      connection: DesktopPetSnapshot['connection'];
      dropAction: DesktopPetDropAction;
    }
  >();

  function publish(patch: Partial<DesktopPetSnapshot> = {}): void {
    value = { ...value, ...patch, sending, revision: value.revision + 1 };
    if (active) onSnapshot(value);
  }

  function closeObservation(): void {
    observationEpoch += 1;
    const previous = observation;
    observation = null;
    live = null;
    if (previous) void previous.close();
  }

  function clearTarget(): void {
    closeObservation();
    identity = null;
    bot = null;
    publish({
      connection: 'connecting',
      botId: null, botName: 'PiBot', avatar: null, avatarReady: false, avatarRevision: undefined, messages: [],
      hasPendingUserTurn: false,
      activity: resolveBotActivity(null), mascotState: 'idle',
      activeToolName: null, hasThinking: false, toolCount: 0, learning: null, awaitingSecurityApproval: false,
      streamingText: '', generationId: null, canStop: false,
      questionnaire: null, settledQuestionnaire: null, handoff: null,
    });
  }

  function markOffline(message: string): void {
    closeObservation();
    publish({
      connection: 'offline', error: message, canStop: false,
      activity: resolveBotActivity(null), mascotState: 'idle',
      activeToolName: null, hasThinking: false, toolCount: 0, learning: null, awaitingSecurityApproval: false,
      hasPendingUserTurn: false, streamingText: '', generationId: null,
      handoff: null,
      questionnaire: value.questionnaire
        ? { ...value.questionnaire, interactive: false }
        : null,
    });
  }

  function applyLive(next: BotLiveState): void {
    live = next;
    const activity = resolveBotActivity(next);
    const genChannel = next.generation?.attribution?.channel;
    const suppressStreaming =
      genChannel === 'room' ||
      genChannel === 'dm' ||
      activity.source === 'room' ||
      activity.source === 'dm';
    const text = suppressStreaming ? '' : (next.generation?.text ?? '');
    let generationId: string | null = null;
    if (text) {
      if (!value.streamingText || !text.startsWith(value.streamingText) || !value.generationId) {
        generationSerial += 1;
        generationId = `${value.deviceId}:${value.botId}:${generationSerial}`;
      } else {
        generationId = value.generationId;
      }
    }
    const transcript = projectPetTranscript(next.history);
    const cards = projectPetCards(next, activity, true);
    const tools = Array.isArray(next.tools) ? next.tools : [];
    const activeToolName = suppressStreaming ? null : extractActiveToolName(tools);
    const toolCount = suppressStreaming ? 0 : tools.length;
    const hasThinking = suppressStreaming ? false : detectLiveThinking(next, Boolean(text));
    const learning = next.learning ?? null;
    const awaitingSecurityApproval = Boolean(cards.handoff);
    const awaitingUser = Boolean(cards.questionnaire?.interactive || awaitingSecurityApproval);
    publish({
      connection: 'ready',
      activity,
      canStop: canStopBotActivity(activity),
      mascotState: resolvePetMascotState({
        connection: 'ready',
        activity,
        isStreaming: Boolean(text),
        awaitingUser,
        activeToolName,
        awaitingSecurityApproval,
        learning,
      }),
      activeToolName,
      hasThinking,
      toolCount,
      learning,
      awaitingSecurityApproval,
      messages: transcript.messages,
      hasPendingUserTurn: transcript.hasPendingUserTurn,
      streamingText: text,
      generationId,
      questionnaire: cards.questionnaire,
      settledQuestionnaire: cards.settledQuestionnaire,
      handoff: cards.handoff,
      error: activity.error?.message ?? null,
    });
  }

  function watch(target: DesktopIdentity, primary: BotDirectoryEntry): void {
    closeObservation();
    const epoch = observationEpoch;
    const key = observedConnection;
    const current = () => active && epoch === observationEpoch && key === connectionKey(api);
    const liveTarget = { kind: 'primary', botId: primary.botId, googleApproval: true } as const;
    try {
      const handle = api.observe(target, liveTarget, (event) => {
        if (!current()) return;
        if ('error' in event) {
          markOffline(toError(event.error).message);
          return;
        }
        const frame = event.frame;
        if (frame.type === 'end') {
          markOffline('实时连接已结束，点击刷新重新连接。');
          return;
        }
        if (!('botId' in frame) || 'scopeId' in frame || frame.botId !== primary.botId) return;
        if (frame.type === 'snapshot') {
          applyLive(frame.state);
        } else if (live) {
          applyLive({ ...live, ...frame.changes });
        }
      });
      observation = handle;
      void handle.ready.catch((error) => {
        if (current()) markOffline(toError(error).message);
      });
    } catch (error) {
      if (current()) markOffline(toError(error).message);
    }
  }

  function resolveProactiveTargetIdentity(targetDeviceId: string): DesktopIdentity | null {
    const currentId = api.identity;
    if (!currentId || !api.transportConnected) return null;
    if (currentId.kind === 'local') {
      return currentId.targetDeviceId === targetDeviceId ? currentId : null;
    }
    if (typeof api.identityForTarget === 'function') {
      return api.identityForTarget(targetDeviceId);
    }
    return currentId.targetDeviceId === targetDeviceId ? currentId : null;
  }

  function setProactiveAlert(next: PetProactiveAlert | null): void {
    if (sameProactiveAlert(value.proactiveAlert, next)) return;
    publish({ proactiveAlert: next });
  }

  function stopProactivePolling(): void {
    proactiveEpoch += 1;
    proactiveInFlight = false;
    if (proactiveTimer !== null) {
      clearInterval(proactiveTimer);
      proactiveTimer = null;
    }
  }

  function startProactivePolling(): void {
    if (proactiveTimer !== null) return;
    const intervalMs = Math.max(50, proactiveIntervalMs);
    const timer = setInterval(() => {
      if (active && api.identity && api.transportConnected) {
        void checkProactiveAlert(true);
      }
    }, intervalMs);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref();
    }
    proactiveTimer = timer;
  }

  /**
   * Poll bound proactive Google assistant Board metadata (never raw conversation history).
   * Fail-soft on 404/offline/errors so older Centers or transient outages never disrupt the pet.
   */
  async function checkProactiveAlert(fromTimer = false): Promise<void> {
    if (!active || !api.identity || !api.transportConnected) return;
    if (fromTimer && proactiveInFlight) return;
    const epoch = proactiveEpoch;
    const reqId = ++proactiveRequestId;
    const connKey = connectionKey(api);
    const currentId = api.identity;
    const stillCurrent = () =>
      active &&
      epoch === proactiveEpoch &&
      reqId === proactiveRequestId &&
      connKey === connectionKey(api);

    proactiveInFlight = true;
    try {
      let raw: unknown;
      try {
        raw = await api.broker(currentId, 'center_admin_request', {
          method: 'GET',
          path: '/api/google/assistant',
        });
      } catch {
        return;
      }
      if (!stillCurrent()) return;

      const payload = unwrapCenterAdminData(raw);
      const assistant = payload && isRecord(payload.assistant) ? payload.assistant : null;
      if (
        !assistant ||
        assistant.enabled !== true ||
        !isNonEmpty(assistant.deviceId) ||
        !isNonEmpty(assistant.botId)
      ) {
        if (value.proactiveAlert !== null) {
          setProactiveAlert(null);
        }
        return;
      }

      const targetDeviceId = assistant.deviceId;
      const targetBotId = assistant.botId;
      const targetIdentity = resolveProactiveTargetIdentity(targetDeviceId);
      if (!targetIdentity) return;

      let board: unknown;
      try {
        board = await api.call(targetIdentity, 'getBotBoard', { botIds: [targetBotId] });
      } catch {
        return;
      }
      if (!stillCurrent()) return;

      const items = isRecord(board) && Array.isArray(board.items) ? board.items : [];
      const item = items.find((entry) => isRecord(entry) && entry.botId === targetBotId);
      if (!isRecord(item)) return;

      const bindingKey = proactiveBindingKey(targetDeviceId, targetBotId);
      const proactiveResult = readProactiveLastResult(item.lastResult);

      // Cold-start baseline: record existing result on first successful poll for this binding
      // so launching the desktop app never re-pops stale alerts.
      if (!proactiveBaselineIds.has(bindingKey)) {
        proactiveBaselineIds.set(bindingKey, proactiveResult ? proactiveResult.id : null);
        if (
          value.proactiveAlert &&
          (value.proactiveAlert.deviceId !== targetDeviceId || value.proactiveAlert.botId !== targetBotId)
        ) {
          setProactiveAlert(null);
        }
        return;
      }

      if (!proactiveResult) {
        if (
          value.proactiveAlert &&
          value.proactiveAlert.deviceId === targetDeviceId &&
          value.proactiveAlert.botId === targetBotId
        ) {
          const itemActivity = isRecord(item.activity) ? item.activity : null;
          if (!itemActivity || itemActivity.phase === 'idle') {
            setProactiveAlert(null);
          }
        }
        return;
      }

      const baselineId = proactiveBaselineIds.get(bindingKey);
      if (proactiveResult.id === baselineId || dismissedProactiveResultIds.has(proactiveResult.id)) {
        if (
          value.proactiveAlert &&
          value.proactiveAlert.deviceId === targetDeviceId &&
          value.proactiveAlert.botId === targetBotId &&
          value.proactiveAlert.resultId === proactiveResult.id
        ) {
          setProactiveAlert(null);
        }
        return;
      }

      const assistantBotName =
        (isNonEmpty(assistant.botName) && assistant.botName.trim()) ||
        (isNonEmpty(assistant.role) && assistant.role.trim()) ||
        '';
      const resolvedBotName =
        botNameByKey.get(bindingKey) ||
        assistantBotName ||
        (value.deviceId === targetDeviceId && value.botId === targetBotId && value.botName
          ? value.botName
          : '') ||
        PROACTIVE_FALLBACK_BOT_NAME;

      setProactiveAlert({
        deviceId: targetDeviceId,
        botId: targetBotId,
        botName: resolvedBotName,
        resultId: proactiveResult.id,
        summary: proactiveResult.summary,
        completedAt: proactiveResult.completedAt,
      });
    } finally {
      if (reqId === proactiveRequestId) {
        proactiveInFlight = false;
      }
    }
  }

  async function refresh(): Promise<void> {
    if (!active) return;
    const epoch = ++refreshEpoch;
    const key = connectionKey(api);
    const current = () => active && epoch === refreshEpoch && key === connectionKey(api);
    if (!observation) publish({ connection: 'connecting', error: null });
    try {
      const host = await readHost();
      if (!current()) return;
      if (!host.configured || !host.deviceId) {
        clearTarget();
        publish({
          connection: 'unconfigured',
          deviceId: null,
          avatarReady: true,
          error: '请先在主界面配置本机 Host。',
        });
        if (api.identity && api.transportConnected) {
          await checkProactiveAlert();
        }
        return;
      }
      if (value.deviceId && value.deviceId !== host.deviceId) clearTarget();
      if (value.deviceId !== host.deviceId) publish({ deviceId: host.deviceId });
      if (!api.identity || !api.transportConnected) {
        markOffline('客户端尚未连接，请在主界面连接本机 Host。');
        return;
      }
      const target = api.identityForTarget(host.deviceId);
      const directory = await api.broker(target, 'bot_directory', {});
      if (!current()) return;
      for (const entry of directory.bots) {
        if (entry && isNonEmpty(entry.deviceId) && isNonEmpty(entry.botId) && isNonEmpty(entry.role)) {
          botNameByKey.set(proactiveBindingKey(entry.deviceId, entry.botId), entry.role);
        }
      }
      const primary = directory.bots.find((item) =>
        item.deviceId === host.deviceId && item.isPrimary && !item.archivedAt);
      if (!primary) {
        clearTarget();
        const failure = directory.errors.find((item) => item.deviceId === host.deviceId);
        const offline = directory.devices.find((item) => item.deviceId === host.deviceId)?.online === false;
        const unconfigured = !(failure || offline);
        publish({
          connection: unconfigured ? 'unconfigured' : 'offline',
          avatarReady: unconfigured,
          error: failure?.message ?? (failure || offline ? '本机 Host 暂不可用。' : '本机还没有 main bot，请在主界面创建或指定。'),
        });
        await checkProactiveAlert();
        return;
      }
      const changed = !bot || bot.botId !== primary.botId || bot.deviceId !== primary.deviceId;
      if (changed) clearTarget();
      bot = primary;
      identity = target;
      publish({
        deviceId: primary.deviceId,
        botId: primary.botId,
        botName: primary.role,
        avatar: primary.avatar ? { ...primary.avatar } : null,
        avatarReady: true,
        avatarRevision: primary.avatarRevision,
        error: null,
      });
      if (!primary.online) {
        markOffline('本机 Host 离线，连接恢复后可继续对话。');
      } else if (!observation) {
        watch(target, primary);
      }
      await checkProactiveAlert();
    } catch (error) {
      if (current()) markOffline(toError(error).message);
    }
  }

  function onConnectionChange(): void {
    const key = connectionKey(api);
    if (key === observedConnection) return;
    observedConnection = key;
    refreshEpoch += 1;
    proactiveEpoch += 1;
    proactiveInFlight = false;
    const nextProfileKey = api.identity ? `${api.identity.profileId}:${api.identity.kind}` : '';
    if (nextProfileKey !== proactiveProfileKey) {
      proactiveProfileKey = nextProfileKey;
      proactiveBaselineIds.clear();
      dismissedProactiveResultIds.clear();
      botNameByKey.clear();
      if (value.proactiveAlert !== null) {
        value = { ...value, proactiveAlert: null };
      }
    } else if (!api.identity || !api.transportConnected) {
      if (value.proactiveAlert !== null) {
        value = { ...value, proactiveAlert: null };
      }
    }
    clearTarget();
    void refresh();
  }

  function start(): void {
    if (active) {
      publish();
      return;
    }
    active = true;
    observedConnection = connectionKey(api);
    proactiveProfileKey = api.identity ? `${api.identity.profileId}:${api.identity.kind}` : '';
    unsubscribe = api.subscribe(onConnectionChange);
    startProactivePolling();
    void refresh();
  }

  function stop(): void {
    active = false;
    refreshEpoch += 1;
    frozenDropBatches.clear();
    stopProactivePolling();
    unsubscribe?.();
    unsubscribe = null;
    closeObservation();
    value = {
      ...value,
      connection: 'connecting',
      avatarReady: false,
      messages: [],
      hasPendingUserTurn: false,
      activity: resolveBotActivity(null),
      mascotState: 'idle',
      activeToolName: null,
      hasThinking: false,
      toolCount: 0,
      learning: null,
      awaitingSecurityApproval: false,
      streamingText: '',
      generationId: null,
      canStop: false,
      questionnaire: null,
      settledQuestionnaire: null,
      handoff: null,
      error: null,
    };
  }

  async function send(action: Extract<DesktopPetAction, { kind: 'send' }>): Promise<DesktopPetResult> {
    const normalizedParts = normalizePetBodyParts(action.bodyParts);
    const hasRefs = hasPetCenterFileRefs(normalizedParts);
    const text = hasRefs && normalizedParts
      ? (action.text.trim() || flattenPetBodyParts(normalizedParts).trim())
      : action.text.trim();
    if (!text && !hasRefs) return { id: action.id, ok: false, message: '请输入消息。' };
    if (sending) return { id: action.id, ok: false, message: '消息正在发送。' };
    if (!active || value.connection !== 'ready' || !identity || !bot) {
      return { id: action.id, ok: false, message: '本机 main bot 尚未连接，消息未发送。' };
    }
    const target = { ...identity };
    const botId = bot.botId;
    const requestId = action.id;
    let pendingId: string | undefined;
    sending = true;
    publish();
    try {
      const record = await api.pending(target, 'pending_enqueue', {
        input: {
          kind: 'primary',
          targetDeviceId: target.targetDeviceId,
          botId,
          requestId,
          text,
          ...(hasRefs && normalizedParts ? { bodyParts: normalizedParts } : {}),
        },
      });
      pendingId = record.id;
      const result = await api.pending(target, 'pending_send', { id: record.id });
      if (result.state === 'accepted') return { id: action.id, ok: true, pendingId };
      return {
        id: action.id, ok: false, pendingId,
        message: result.state === 'rejected'
          ? '消息未被接受，已保留在主界面的发送记录中。'
          : '发送结果尚未确认，请在主界面的发送记录中查看，勿重复发送。',
      };
    } catch (error) {
      const failure = toError(error);
      return {
        id: action.id, ok: false, ...(pendingId ? { pendingId } : {}),
        message: pendingId
          ? '消息已加入发送记录，请在主界面查看处理状态。'
          : failure.outcome === 'not-sent'
            ? failure.message
            : '入队结果尚未确认，请先检查主界面的发送记录，勿重复发送。',
      };
    } finally {
      sending = false;
      publish();
    }
  }

  async function answerQuestionnaire(
    action: Extract<DesktopPetAction, { kind: 'answer-questionnaire' }>,
  ): Promise<DesktopPetResult> {
    if (!active || value.connection !== 'ready' || !identity || !bot) {
      return { id: action.id, ok: false, message: '本机 main bot 尚未连接，无法提交问卷。' };
    }
    const target = { ...identity };
    const botId = bot.botId;
    try {
      const reply = await api.call(target, 'callCapabilityAction', {
        installationId: action.installationId,
        action: 'answerQuestionnaire',
        request: {
          requestId: action.id,
          deviceId: target.targetDeviceId,
          botId,
          input: action.input,
        },
      });
      return { id: action.id, ok: true, data: reply?.result };
    } catch (error) {
      return { id: action.id, ok: false, message: toError(error).message };
    }
  }

  async function handleAction(action: DesktopPetAction): Promise<DesktopPetResult> {
    if (action.kind === 'ready') {
      if (!active) start();
      else publish();
      return { id: action.id, ok: true };
    }
    if (action.kind === 'refresh') {
      await refresh();
      return { id: action.id, ok: true };
    }
    if (action.kind === 'open-bot') {
      if (
        value.proactiveAlert &&
        value.proactiveAlert.deviceId === action.deviceId &&
        value.proactiveAlert.botId === action.botId
      ) {
        dismissedProactiveResultIds.add(value.proactiveAlert.resultId);
        publish({ proactiveAlert: null });
      }
      dependencies.onOpenBot?.(action.deviceId, action.botId);
      return { id: action.id, ok: true };
    }
    if (action.kind === 'open-files') {
      dependencies.onOpenFiles?.(action.fileId);
      return { id: action.id, ok: true };
    }
    if (action.kind === 'download-file') {
      return { id: action.id, ok: false, message: '下载操作需由主窗口执行。' };
    }
    if (action.kind === 'dismiss-proactive-alert') {
      if (isNonEmpty(action.resultId)) {
        dismissedProactiveResultIds.add(action.resultId);
      }
      if (value.proactiveAlert && value.proactiveAlert.resultId === action.resultId) {
        publish({ proactiveAlert: null });
      }
      return { id: action.id, ok: true };
    }
    if (action.deviceId !== value.deviceId || action.botId !== value.botId) {
      return { id: action.id, ok: false, message: '本机 main bot 已变化，请确认后重新操作。' };
    }
    if (action.kind === 'send') return send(action);
    if (action.kind === 'answer-questionnaire') return answerQuestionnaire(action);
    if (!active || value.connection !== 'ready' || !identity || !bot) {
      return { id: action.id, ok: false, message: '本机 main bot 尚未连接。' };
    }
    const target = { ...identity };
    const botId = bot.botId;
    try {
      await api.call(target, 'abort', { botId });
      return { id: action.id, ok: true };
    } catch (error) {
      return { id: action.id, ok: false, message: toError(error).message };
    }
  }

  async function handlePetFileDrop(event: PetFileDropEvent): Promise<PetFileDropFeedback | null> {
    const batchId = typeof event.batchId === 'string' ? event.batchId : '';
    if (event.phase === 'uploading') {
      if (batchId) {
        frozenDropBatches.set(batchId, {
          deviceId: value.deviceId,
          botId: value.botId,
          botName: value.botName,
          connection: value.connection,
          dropAction: event.dropAction ?? 'libraryOnly',
        });
      }
      return null;
    }

    const frozen = batchId ? frozenDropBatches.get(batchId) : undefined;
    if (batchId) frozenDropBatches.delete(batchId);
    const effectiveDropAction: DesktopPetDropAction =
      frozen?.dropAction ?? event.dropAction ?? 'libraryOnly';

    if (event.phase === 'error') {
      const succeeded = Array.isArray(event.files) ? event.files : [];
      if (effectiveDropAction === 'sendToPetBot' && succeeded.length > 0) {
        return {
          batchId,
          status: 'saved-not-sent',
          message: '部分文件已入库，未发送（其余上传失败或被跳过）。',
        };
      }
      return null;
    }

    if (event.phase !== 'done') return null;
    if (effectiveDropAction !== 'sendToPetBot') return null;

    const files = Array.isArray(event.files) ? event.files : [];
    const skipped = Array.isArray(event.skipped) ? event.skipped : [];
    if (files.length === 0) return null;

    if (skipped.length > 0 || event.error) {
      return {
        batchId,
        status: 'saved-not-sent',
        message: '部分文件已入库，未发送（存在被跳过或失败的项目）。',
      };
    }

    const targetDeviceId = frozen ? frozen.deviceId : value.deviceId;
    const targetBotId = frozen ? frozen.botId : value.botId;
    const targetBotName = frozen ? frozen.botName : value.botName;
    const frozenReady = frozen ? frozen.connection === 'ready' : value.connection === 'ready';

    if (!active || !frozenReady || !targetDeviceId || !targetBotId) {
      return {
        batchId,
        status: 'saved-not-sent',
        message: '已入库，未发送（本机主助手未就绪或未连接）。',
      };
    }

    if (
      value.connection !== 'ready' ||
      value.deviceId !== targetDeviceId ||
      value.botId !== targetBotId
    ) {
      return {
        batchId,
        status: 'saved-not-sent',
        message: '已入库，未发送（本机主助手状态已变化）。',
      };
    }

    if (sending) {
      return {
        batchId,
        status: 'saved-not-sent',
        message: '已入库，未发送（主助手正在发送上一条消息）。',
      };
    }

    const bodyParts = buildFileDropBodyParts(files);
    const text = flattenPetBodyParts(bodyParts);
    const result = await send({
      id: crypto.randomUUID(),
      kind: 'send',
      text,
      bodyParts,
      source: 'file-drop',
      deviceId: targetDeviceId,
      botId: targetBotId,
    });
    if (result.ok) {
      return {
        batchId,
        status: 'sent',
        message: `已上传并发送给 ${targetBotName}`,
        botName: targetBotName,
      };
    }
    return {
      batchId,
      status: 'saved-not-sent',
      message: result.message ? `已入库，未发送：${result.message}` : '已入库，未发送。',
      botName: targetBotName,
    };
  }

  return { start, stop, refresh, handleAction, handlePetFileDrop, snapshot: () => value };
}
