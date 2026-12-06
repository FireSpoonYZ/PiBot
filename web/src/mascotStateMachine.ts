import type { GrokMascotState } from './grokMascotEngine.ts';

/**
 * Strong semantic states whose own eye expression carries critical state meaning
 * (sleep/drowsy/waking, failure/blocked/sad, alert/security/anger/fear/confusion).
 * When `allowSemanticEyeOverride` is enabled on live animated mascots, a user's
 * custom `eyeStyle` temporarily yields during these states and morphs back once
 * the mascot returns to neutral/happy/working states.
 */
export const STRONG_SEMANTIC_EYE_STATES: ReadonlySet<GrokMascotState> = new Set<GrokMascotState>([
  'sleeping',
  'drowsy',
  'waking',
  'failed',
  'blocked',
  'angry',
  'alerting',
  'scared',
  'suspicious',
  'confused',
  'sad',
  'bored',
  'notifying',
]);

export function isStrongSemanticEyeState(state: GrokMascotState): boolean {
  return STRONG_SEMANTIC_EYE_STATES.has(state);
}

const TOOL_UPLOADING_RE = /upload|center_file_upload|attach/;
const TOOL_SEARCHING_RE = /search|grep|glob|find|web_search|query|recall|lookup/;
const TOOL_WRITING_RE = /write|(?:^|[^a-z])edit|(?:^|[^a-z])patch|create|save|update|append|format/;
const TOOL_SENDING_RE = /send|message|notify|post|reply|mail_send|dispatch/;
const TOOL_RECEIVING_RE =
  /receive|fetch|download|pull|sync|get_mail|list_mail|calendar_list|gmail_get|gmail_list|read_mail|inbox/;
const TOOL_SPAWNING_RE = /subagent|spawn|delegate|invoke_subagent|swarm|compact/;
const TOOL_PROGRESS_RE =
  /bash|exec|shell|cmd|(?:^|[^a-z])run(?:$|[^a-z]|ning|ner|s)|terminal|script|build|install|test|compile/;
const TOOL_WAITING_RE = /wait|sleep|poll|watch/;
const TOOL_READING_RE = /read|view|(?:^|[^a-z])(?:cat|ls)(?:$|[^a-z])|browse|open|inspect/;

function normalizeToolToken(toolName?: string | null): string {
  if (typeof toolName !== 'string') return '';
  return toolName
    .trim()
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

/**
 * Maps an active Bot / MCP tool name to the most expressive Grok mascot state
 * (covering dock, radar, pencil, send, receive, gather, progress, orbit, reading, working).
 */
export function resolveBotToolMascotState(toolName?: string | null): GrokMascotState {
  const tool = normalizeToolToken(toolName);
  if (!tool) return 'working';
  if (TOOL_UPLOADING_RE.test(tool)) return 'uploading';
  if (TOOL_SEARCHING_RE.test(tool)) return 'searching';
  if (TOOL_WRITING_RE.test(tool)) return 'writing';
  if (TOOL_SENDING_RE.test(tool)) return 'sending';
  if (TOOL_RECEIVING_RE.test(tool)) return 'receiving';
  if (TOOL_SPAWNING_RE.test(tool)) return 'spawning';
  if (TOOL_PROGRESS_RE.test(tool)) return 'progress';
  if (TOOL_WAITING_RE.test(tool)) return 'waiting';
  if (TOOL_READING_RE.test(tool)) return 'reading';
  return 'working';
}

export type MascotTransientEvent =
  | 'none'
  | 'approving'
  | 'confused'
  | 'celebrate'
  | 'excited'
  | 'finished'
  | 'failed'
  | 'notifying'
  | 'alerting'
  | 'logo'
  | 'angry'
  | 'shy'
  | 'scared'
  | 'playful'
  | 'happy'
  | 'laughing'
  | 'waking';

export type MascotAmbientState =
  | 'idle'
  | 'waking'
  | 'sleeping'
  | 'drowsy'
  | 'playful'
  | 'bouncing'
  | 'humming'
  | 'bored'
  | 'curious'
  | 'dragging'
  | 'scared'
  | 'angry'
  | 'shy'
  | 'happy'
  | 'laughing'
  | 'logo'
  | 'celebrate'
  | 'excited'
  | 'finished'
  | 'approving'
  | 'notifying'
  | 'alerting'
  | 'proud';

export type MascotActivityPhase =
  | 'idle'
  | 'queued'
  | 'preparing'
  | 'running'
  | 'compacting'
  | 'interrupting'
  | 'stopping'
  | 'stopped'
  | 'failed';

export type MascotSettlementOutcome = 'success' | 'failed' | 'error' | 'stopped' | null;

export interface UnifiedMascotInput {
  // 1. Stopping / powering down
  isStopping?: boolean;
  activityPhase?: MascotActivityPhase | null;

  // 2. Security approval (vault unlock, Google approval, browser takeover)
  awaitingSecurityApproval?: boolean;
  alertPulseActive?: boolean;

  // 3. Danger alert burst (admission / connection danger alert)
  dangerAlertActive?: boolean;

  // 4. File upload in flight
  isUploading?: boolean;

  // 5. Voice interaction
  isTranscribing?: boolean;
  isVoiceListening?: boolean;
  voiceLevel?: number;
  isSpeakingTts?: boolean;
  hasCustomMouth?: boolean;

  // 6. Awaiting user response (pending questionnaire — preempts streaming/busy while ask_user_question is active)
  awaitingResponse?: boolean;

  // 7. Streaming assistant text
  isStreaming?: boolean;

  // 8. Busy execution
  isBusy?: boolean;
  isPreLlmWaiting?: boolean;
  activeToolName?: string | null;
  isSpawning?: boolean;
  pulseThinkingMorph?: boolean;

  // 9. History loading / connection recovery
  isLoadingHistory?: boolean;
  isRecovering?: boolean;

  // 10. One-shot transient event
  transientEvent?: MascotTransientEvent | null;

  // 11. Turn settlement outcome
  settlementOutcome?: MascotSettlementOutcome;
  elapsedSeconds?: number;
  toolCount?: number;

  // 12. Silent self-learning reflection
  learningActive?: boolean;
  learningPhase?: string | null;
  learningMode?: string | null;
  reflectionReadingPhase?: boolean;

  // 13. Self-learning saved outcome
  learningSavedOutcome?: boolean;
  learningSavedNewSkill?: boolean;

  // 14. Desktop pet ambient lifecycle override
  ambientState?: MascotAmbientState | null;
}

function isBusyActivityPhase(phase?: MascotActivityPhase | null): boolean {
  return (
    phase === 'queued' ||
    phase === 'preparing' ||
    phase === 'running' ||
    phase === 'compacting' ||
    phase === 'interrupting'
  );
}

/**
 * Pure priority arbitrator mapping live chat / voice / tool / learning / ambient
 * signals to a single deterministic `GrokMascotState`.
 */
export function resolveUnifiedMascotState(input: UnifiedMascotInput): GrokMascotState {
  // 1. Stopping
  if (input.isStopping || input.activityPhase === 'stopping') {
    return 'powering-down';
  }

  // 2. Security approval
  if (input.awaitingSecurityApproval) {
    return input.alertPulseActive ? 'alerting' : 'suspicious';
  }

  // 3. Danger alert burst
  if (input.dangerAlertActive) {
    return 'alerting';
  }

  // 4. File upload
  if (input.isUploading) {
    return 'uploading';
  }

  // 5. Voice active
  if (input.isTranscribing) {
    return 'thinking';
  }
  if (input.isVoiceListening) {
    const level =
      typeof input.voiceLevel === 'number' && Number.isFinite(input.voiceLevel)
        ? input.voiceLevel
        : 0;
    return level > 0.12 ? 'dictating' : 'listening';
  }
  if (input.isSpeakingTts) {
    return input.hasCustomMouth ? 'streaming' : 'dictating';
  }

  // 6. Pending questionnaire (must preempt streaming/busy since ask_user_question runs while turn is busy)
  if (input.awaitingResponse) {
    return 'blocked';
  }

  // 7. Streaming text
  if (input.isStreaming) {
    return 'streaming';
  }

  // 8. Busy execution
  const isBusy = input.isBusy ?? isBusyActivityPhase(input.activityPhase);
  if (isBusy) {
    if (input.activityPhase === 'compacting') {
      return 'spawning';
    }
    if (
      input.isPreLlmWaiting ||
      input.activityPhase === 'queued' ||
      input.activityPhase === 'preparing' ||
      input.activityPhase === 'interrupting'
    ) {
      return 'waiting';
    }
    if (typeof input.activeToolName === 'string' && input.activeToolName.trim()) {
      return resolveBotToolMascotState(input.activeToolName);
    }
    if (input.isSpawning) {
      return 'spawning';
    }
    if (input.pulseThinkingMorph) {
      return 'thinking';
    }
    return 'working';
  }

  // 9. History loading / recovery
  if (input.isLoadingHistory || input.isRecovering) {
    return 'loading';
  }

  // 10. One-shot transient event
  if (input.transientEvent && input.transientEvent !== 'none') {
    return input.transientEvent;
  }

  // 11. Settlement outcome
  if (input.settlementOutcome === 'failed' || input.settlementOutcome === 'error') {
    return 'failed';
  }
  if (input.settlementOutcome === 'stopped') {
    return 'idle';
  }
  if (input.settlementOutcome === 'success') {
    const elapsedSeconds =
      typeof input.elapsedSeconds === 'number' && Number.isFinite(input.elapsedSeconds)
        ? input.elapsedSeconds
        : 0;
    const toolCount =
      typeof input.toolCount === 'number' && Number.isFinite(input.toolCount)
        ? input.toolCount
        : 0;
    return elapsedSeconds >= 20 || toolCount >= 3 ? 'excited' : 'finished';
  }

  // 12. Silent self-learning active
  if (input.learningActive) {
    if (input.learningPhase === 'writing') {
      return 'writing';
    }
    if (input.learningMode === 'curate') {
      return input.reflectionReadingPhase ? 'curious' : 'reading';
    }
    return input.reflectionReadingPhase ? 'reading' : 'curious';
  }

  // 13. Self-learning saved outcome
  if (input.learningSavedOutcome) {
    return input.learningSavedNewSkill ? 'celebrate' : 'proud';
  }

  // 14. Desktop pet ambient lifecycle override
  if (input.ambientState) {
    return input.ambientState;
  }

  // 15. Default calm idle
  return 'idle';
}

export type MascotShowcaseGroup = 'showcase' | 'emotion' | 'work';

export interface MascotShowcaseItem {
  readonly id: GrokMascotState;
  readonly group: MascotShowcaseGroup;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly demoTalking?: boolean;
}

export const MASCOT_SHOWCASE_GROUPS: ReadonlyArray<{
  readonly id: MascotShowcaseGroup;
  readonly labelZh: string;
  readonly labelEn: string;
}> = [
  { id: 'showcase', labelZh: '展示', labelEn: 'Showcase' }, // i18n-ok
  { id: 'emotion', labelZh: '情绪', labelEn: 'Emotions' }, // i18n-ok
  { id: 'work', labelZh: '状态与技能', labelEn: 'Actions' }, // i18n-ok
];

export const MASCOT_SHOWCASE_CATALOG: ReadonlyArray<MascotShowcaseItem> = [
  // Showcase clips (Marketing_A~D, Rotation_B, Logo_A~B)
  { id: 'showcase', group: 'showcase', labelZh: '表演轮播', labelEn: 'Showcase' }, // i18n-ok
  { id: 'turntable', group: 'showcase', labelZh: '全景转盘', labelEn: 'Turntable' }, // i18n-ok
  { id: 'logo', group: 'showcase', labelZh: '登场亮相', labelEn: 'Entrance' }, // i18n-ok

  // Emotions & expressive clips
  { id: 'celebrate', group: 'emotion', labelZh: '庆祝', labelEn: 'Celebrate' }, // i18n-ok
  { id: 'playful', group: 'emotion', labelZh: '俏皮', labelEn: 'Playful' }, // i18n-ok
  { id: 'excited', group: 'emotion', labelZh: '兴奋', labelEn: 'Excited' }, // i18n-ok
  { id: 'approving', group: 'emotion', labelZh: '赞同', labelEn: 'Approving' }, // i18n-ok
  { id: 'happy', group: 'emotion', labelZh: '开心', labelEn: 'Happy' }, // i18n-ok
  { id: 'laughing', group: 'emotion', labelZh: '大笑', labelEn: 'Laughing', demoTalking: true }, // i18n-ok
  { id: 'shy', group: 'emotion', labelZh: '害羞', labelEn: 'Shy' }, // i18n-ok
  { id: 'drowsy', group: 'emotion', labelZh: '犯困', labelEn: 'Drowsy' }, // i18n-ok
  { id: 'sleeping', group: 'emotion', labelZh: '睡觉', labelEn: 'Sleeping' }, // i18n-ok
  { id: 'waking', group: 'emotion', labelZh: '惊醒', labelEn: 'Waking' }, // i18n-ok
  { id: 'confused', group: 'emotion', labelZh: '困惑', labelEn: 'Confused' }, // i18n-ok
  { id: 'angry', group: 'emotion', labelZh: '生气', labelEn: 'Angry' }, // i18n-ok
  { id: 'suspicious', group: 'emotion', labelZh: '警惕', labelEn: 'Suspicious' }, // i18n-ok
  { id: 'scared', group: 'emotion', labelZh: '吓一跳', labelEn: 'Scared' }, // i18n-ok
  { id: 'failed', group: 'emotion', labelZh: '失落', labelEn: 'Downcast' }, // i18n-ok

  // Work & skill states (all 13 procedural morphs)
  { id: 'thinking', group: 'work', labelZh: '思考', labelEn: 'Thinking' }, // i18n-ok
  { id: 'searching', group: 'work', labelZh: '搜索', labelEn: 'Searching' }, // i18n-ok
  { id: 'writing', group: 'work', labelZh: '书写', labelEn: 'Writing' }, // i18n-ok
  { id: 'uploading', group: 'work', labelZh: '上传', labelEn: 'Uploading' }, // i18n-ok
  { id: 'receiving', group: 'work', labelZh: '接收', labelEn: 'Receiving' }, // i18n-ok
  { id: 'sending', group: 'work', labelZh: '发送', labelEn: 'Sending' }, // i18n-ok
  { id: 'spawning', group: 'work', labelZh: '汇聚', labelEn: 'Gathering' }, // i18n-ok
  { id: 'progress', group: 'work', labelZh: '进度', labelEn: 'Progress' }, // i18n-ok
  { id: 'waiting', group: 'work', labelZh: '等待', labelEn: 'Waiting' }, // i18n-ok
  { id: 'dictating', group: 'work', labelZh: '声波', labelEn: 'Voice Wave' }, // i18n-ok
  { id: 'bouncing', group: 'work', labelZh: '弹球', labelEn: 'Bouncing' }, // i18n-ok
  { id: 'alerting', group: 'work', labelZh: '告警', labelEn: 'Alerting' }, // i18n-ok
  { id: 'powering-down', group: 'work', labelZh: '待机', labelEn: 'Standby' }, // i18n-ok
];
