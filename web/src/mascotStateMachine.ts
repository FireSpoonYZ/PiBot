import { classifyBotTool } from './botToolActivity.ts';
import type { GrokMascotState } from './grokMascotEngine.ts';
import type { ActiveLiveTool } from './liveToolActivity.ts';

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

export function canonicalMascotState(state: GrokMascotState): GrokMascotState {
  if (state === 'orbit') return 'waiting';
  if (state === 'radar') return 'searching';
  return state;
}

/**
 * Maps an active Bot / MCP tool name to its authoritative Grok mascot state.
 */
export function resolveBotToolMascotState(toolName?: string | null): GrokMascotState {
  return classifyBotTool(toolName).state;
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

export type MascotRung =
  | 'stopping'
  | 'security'
  | 'danger'
  | 'upload'
  | 'voice'
  | 'interaction'
  | 'questionnaire'
  | 'streaming'
  | 'busy-phase'
  | 'busy-tool'
  | 'busy-codemode'
  | 'busy-spawning'
  | 'busy-thinking'
  | 'busy-idle'
  | 'history'
  | 'transient'
  | 'settlement'
  | 'learning'
  | 'learning-saved'
  | 'ambient'
  | 'idle';

export interface MascotDecision {
  readonly state: GrokMascotState;
  readonly rung: MascotRung;
  readonly tool: ActiveLiveTool | null;
  readonly toolKey: string | null;
}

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

  // 5.5. Physical desktop-pet interaction override (dragging / scared)
  interactionOverride?: 'dragging' | 'scared' | null;

  // 6. Awaiting user response (pending questionnaire — preempts streaming/busy while ask_user_question is active)
  awaitingResponse?: boolean;

  // 7. Streaming assistant text
  isStreaming?: boolean;

  // 8. Busy execution
  isBusy?: boolean;
  isPreLlmWaiting?: boolean;
  activeTool?: ActiveLiveTool | null;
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

function decision(state: GrokMascotState, rung: MascotRung): MascotDecision {
  return { state, rung, tool: null, toolKey: null };
}

function resolveInputTool(input: UnifiedMascotInput): ActiveLiveTool | null {
  if (input.activeTool && typeof input.activeTool.name === 'string') {
    const trimmed = input.activeTool.name.trim();
    if (trimmed) {
      return trimmed === input.activeTool.name
        ? input.activeTool
        : { ...input.activeTool, name: trimmed };
    }
  }
  if (typeof input.activeToolName === 'string') {
    const trimmed = input.activeToolName.trim();
    if (trimmed) {
      const isCodemode = trimmed.toLowerCase() === 'codemode';
      return {
        name: trimmed,
        callId: null,
        parentCallId: null,
        parentName: null,
        source: isCodemode ? 'codemode' : 'top',
      };
    }
  }
  return null;
}

/**
 * Pure priority arbitrator mapping live chat / voice / tool / learning / ambient
 * signals to a deterministic `MascotDecision` (state + priority rung + active tool).
 */
export function resolveUnifiedMascotDecision(input: UnifiedMascotInput): MascotDecision {
  // 1. Stopping
  if (input.isStopping || input.activityPhase === 'stopping') {
    return decision('powering-down', 'stopping');
  }

  // 2. Security approval
  if (input.awaitingSecurityApproval) {
    return decision(input.alertPulseActive ? 'alerting' : 'suspicious', 'security');
  }

  // 3. Danger alert burst
  if (input.dangerAlertActive) {
    return decision('alerting', 'danger');
  }

  // 4. File upload
  if (input.isUploading) {
    return decision('uploading', 'upload');
  }

  // 5. Voice active
  if (input.isTranscribing) {
    return decision('thinking', 'voice');
  }
  if (input.isVoiceListening) {
    const level =
      typeof input.voiceLevel === 'number' && Number.isFinite(input.voiceLevel)
        ? input.voiceLevel
        : 0;
    return decision(level > 0.12 ? 'dictating' : 'listening', 'voice');
  }
  if (input.isSpeakingTts) {
    return decision(input.hasCustomMouth ? 'streaming' : 'dictating', 'voice');
  }

  // 5.5. Desktop pet physical interaction override
  if (input.interactionOverride === 'dragging' || input.interactionOverride === 'scared') {
    return decision(input.interactionOverride, 'interaction');
  }

  // 6. Pending questionnaire (must preempt streaming/busy since ask_user_question runs while turn is busy)
  if (input.awaitingResponse) {
    return decision('blocked', 'questionnaire');
  }

  // 7. Streaming text
  if (input.isStreaming) {
    return decision('streaming', 'streaming');
  }

  // 8. Busy execution
  const isBusy = input.isBusy ?? isBusyActivityPhase(input.activityPhase);
  if (isBusy) {
    if (input.activityPhase === 'compacting') {
      return decision('spawning', 'busy-phase');
    }
    if (
      input.isPreLlmWaiting ||
      input.activityPhase === 'queued' ||
      input.activityPhase === 'preparing' ||
      input.activityPhase === 'interrupting'
    ) {
      return decision('waiting', 'busy-phase');
    }
    const tool = resolveInputTool(input);
    if (tool) {
      const state = resolveBotToolMascotState(tool.name);
      const isPureCodemode =
        tool.source === 'codemode' ||
        (!tool.parentCallId && tool.name.toLowerCase() === 'codemode');
      const rung: MascotRung = isPureCodemode ? 'busy-codemode' : 'busy-tool';
      const toolKey = tool.callId ?? `${state}:${tool.name}`;
      return { state, rung, tool, toolKey };
    }
    if (input.isSpawning) {
      return decision('spawning', 'busy-spawning');
    }
    if (input.pulseThinkingMorph) {
      return decision('thinking', 'busy-thinking');
    }
    return decision('working', 'busy-idle');
  }

  // 9. History loading / recovery
  if (input.isLoadingHistory || input.isRecovering) {
    return decision('loading', 'history');
  }

  // 10. One-shot transient event
  if (input.transientEvent && input.transientEvent !== 'none') {
    return decision(input.transientEvent, 'transient');
  }

  // 11. Settlement outcome
  if (input.settlementOutcome === 'failed' || input.settlementOutcome === 'error') {
    return decision('failed', 'settlement');
  }
  if (input.settlementOutcome === 'stopped') {
    return decision('idle', 'settlement');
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
    return decision(elapsedSeconds >= 20 || toolCount >= 3 ? 'excited' : 'finished', 'settlement');
  }

  // 12. Silent self-learning active
  if (input.learningActive) {
    if (input.learningPhase === 'writing') {
      return decision('writing', 'learning');
    }
    if (input.learningMode === 'curate') {
      return decision(input.reflectionReadingPhase ? 'curious' : 'reading', 'learning');
    }
    return decision(input.reflectionReadingPhase ? 'reading' : 'curious', 'learning');
  }

  // 13. Self-learning saved outcome
  if (input.learningSavedOutcome) {
    return decision(input.learningSavedNewSkill ? 'celebrate' : 'proud', 'learning-saved');
  }

  // 14. Desktop pet ambient lifecycle override
  if (input.ambientState) {
    return decision(input.ambientState, 'ambient');
  }

  // 15. Default calm idle
  return decision('idle', 'idle');
}

export function resolveUnifiedMascotState(input: UnifiedMascotInput): GrokMascotState {
  return resolveUnifiedMascotDecision(input).state;
}

export type MascotShowcaseGroup = 'showcase' | 'emotion' | 'action' | 'symbol';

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
  { id: 'action', labelZh: '干活', labelEn: 'At work' }, // i18n-ok
  { id: 'symbol', labelZh: '符号', labelEn: 'Symbols' }, // i18n-ok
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
  { id: 'bouncing', group: 'emotion', labelZh: '弹球', labelEn: 'Bouncing' }, // i18n-ok
  { id: 'drowsy', group: 'emotion', labelZh: '犯困', labelEn: 'Drowsy' }, // i18n-ok
  { id: 'sleeping', group: 'emotion', labelZh: '睡觉', labelEn: 'Sleeping' }, // i18n-ok
  { id: 'waking', group: 'emotion', labelZh: '惊醒', labelEn: 'Waking' }, // i18n-ok
  { id: 'confused', group: 'emotion', labelZh: '困惑', labelEn: 'Confused' }, // i18n-ok
  { id: 'angry', group: 'emotion', labelZh: '生气', labelEn: 'Angry' }, // i18n-ok
  { id: 'suspicious', group: 'emotion', labelZh: '警惕', labelEn: 'Suspicious' }, // i18n-ok
  { id: 'scared', group: 'emotion', labelZh: '吓一跳', labelEn: 'Scared' }, // i18n-ok
  { id: 'failed', group: 'emotion', labelZh: '失落', labelEn: 'Downcast' }, // i18n-ok

  // Face-visible work action states (custom eyes & mouth remain visible)
  { id: 'reading', group: 'action', labelZh: '阅读', labelEn: 'Reading' }, // i18n-ok
  { id: 'coding', group: 'action', labelZh: '写代码', labelEn: 'Coding' }, // i18n-ok
  { id: 'running', group: 'action', labelZh: '执行', labelEn: 'Running' }, // i18n-ok
  { id: 'computing', group: 'action', labelZh: '运算', labelEn: 'Computing' }, // i18n-ok
  { id: 'controlling', group: 'action', labelZh: '操控', labelEn: 'Controlling' }, // i18n-ok
  { id: 'working', group: 'action', labelZh: '忙碌', labelEn: 'Working' }, // i18n-ok
  { id: 'streaming', group: 'action', labelZh: '回复', labelEn: 'Replying', demoTalking: true }, // i18n-ok

  // Geometric symbol morph states
  { id: 'thinking', group: 'symbol', labelZh: '思考', labelEn: 'Thinking' }, // i18n-ok
  { id: 'searching', group: 'symbol', labelZh: '搜索', labelEn: 'Searching' }, // i18n-ok
  { id: 'writing', group: 'symbol', labelZh: '书写', labelEn: 'Writing' }, // i18n-ok
  { id: 'uploading', group: 'symbol', labelZh: '上传', labelEn: 'Uploading' }, // i18n-ok
  { id: 'receiving', group: 'symbol', labelZh: '接收', labelEn: 'Receiving' }, // i18n-ok
  { id: 'sending', group: 'symbol', labelZh: '发送', labelEn: 'Sending' }, // i18n-ok
  { id: 'spawning', group: 'symbol', labelZh: '汇聚', labelEn: 'Gathering' }, // i18n-ok
  { id: 'waiting', group: 'symbol', labelZh: '等待', labelEn: 'Waiting' }, // i18n-ok
  { id: 'loading', group: 'symbol', labelZh: '加载', labelEn: 'Loading' }, // i18n-ok
  { id: 'dictating', group: 'symbol', labelZh: '声波', labelEn: 'Voice Wave' }, // i18n-ok
  { id: 'alerting', group: 'symbol', labelZh: '告警', labelEn: 'Alerting' }, // i18n-ok
  { id: 'powering-down', group: 'symbol', labelZh: '待机', labelEn: 'Standby' }, // i18n-ok
];
