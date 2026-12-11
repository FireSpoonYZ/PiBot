// Shared pure helpers for the unified Bot work-state contract.
// live.activity is authoritative once present (wire boundary validates it);
// busy/queuedCount/turnAdmission are the legacy fallback for older Hosts.
// No bridge, storage, or React dependencies here.

export type BotActivityPhase =
  | 'idle'
  | 'queued'
  | 'preparing'
  | 'running'
  | 'compacting'
  | 'interrupting'
  | 'stopping'
  | 'stopped'
  | 'failed';

export type BotActivitySource = 'primary' | 'room' | 'dm' | 'background' | null;

export type BotActivity = {
  phase: BotActivityPhase;
  source: BotActivitySource;
  scopeId: string | null;
  requestId: string | null;
  /** ISO timestamp; null when unknown. */
  startedAt: string | null;
  /** 仅 phase 'failed' 时 Host 附带的有界失败诊断；旧 Host 及其他相缺省。 */
  error?: { code: string; message: string };
  /** Pending Center acknowledgement of a Webhook stop, independent of the local phase. */
  webhookStopPending?: boolean;
};

const IDLE_ACTIVITY: BotActivity = {
  phase: 'idle',
  source: null,
  scopeId: null,
  requestId: null,
  startedAt: null,
};

function fallbackActivity(phase: BotActivityPhase, source: BotActivitySource = null): BotActivity {
  return { ...IDLE_ACTIVITY, phase, source };
}

export function resolveBotActivity(
  live?: {
    busy?: boolean;
    queuedCount?: number;
    activity?: BotActivity;
    turnAdmission?: { phase: string; requestId?: string; source?: 'primary' | 'background' } | null;
  } | null,
): BotActivity {
  if (live?.activity) return live.activity;
  if (!live) return IDLE_ACTIVITY;
  if (live.busy) return fallbackActivity('running');
  const admissionPhase = live.turnAdmission?.phase;
  const admissionSource = live.turnAdmission?.source ?? null;
  if (admissionPhase === 'failed') {
    const requestId =
      typeof live.turnAdmission?.requestId === 'string' && live.turnAdmission.requestId
        ? live.turnAdmission.requestId
        : null;
    return { ...fallbackActivity('failed', admissionSource), requestId };
  }
  if (admissionPhase === 'queued' || admissionPhase === 'checking' || admissionPhase === 'synchronizing') {
    return { ...fallbackActivity('preparing', admissionSource), requestId: live.turnAdmission?.requestId ?? null };
  }
  if ((live.queuedCount ?? 0) > 0) return fallbackActivity('queued', admissionSource);
  return IDLE_ACTIVITY;
}

export function isBotActivityBusy(activity: BotActivity): boolean {
  return (
    activity.phase === 'queued' ||
    activity.phase === 'preparing' ||
    activity.phase === 'running' ||
    activity.phase === 'compacting' ||
    activity.phase === 'interrupting' ||
    activity.phase === 'stopping'
  );
}

/** Only read-only/lost history invalidates an edit. Waiting gates submit, never the draft or Stop. */
export function historyEditAvailability({ writableHistory, waiting, activity, live, admission }: {
  writableHistory: boolean;
  waiting: boolean;
  activity: BotActivity;
  live?: { busy?: boolean; queuedCount?: number } | null;
  admission: { phase: string } | null;
}): 'unavailable' | 'waiting' | 'ready' {
  if (!writableHistory) return 'unavailable';
  if (waiting || isBotActivityBusy(activity) || live?.busy || (live?.queuedCount ?? 0) > 0 ||
    (admission !== null && admission.phase !== 'failed')) return 'waiting';
  return 'ready';
}

export function canStopBotActivity(activity: BotActivity): boolean {
  return (
    activity.phase === 'queued' ||
    activity.phase === 'preparing' ||
    activity.phase === 'running' ||
    activity.phase === 'compacting' ||
    activity.phase === 'interrupting' ||
    (activity.phase === 'failed' && activity.requestId !== null)
  );
}

export type BotStopTarget = { key: string; requiresConfirmation: boolean };

/** Retain identity across progress frames of one task, never across A → B → A. */
export function nextBotStopTarget(previous: BotStopTarget | null, owner: string | null, activity: BotActivity): BotStopTarget | null {
  if (owner === null || !canStopBotActivity(activity)) return null;
  const { source, scopeId, requestId, startedAt } = activity;
  const key = JSON.stringify([owner, source, scopeId, requestId, startedAt]);
  return previous?.key === key ? previous : {
    key,
    requiresConfirmation: source === 'room' || source === 'dm' || source === 'background',
  };
}

export function botActivityText(
  activity: BotActivity,
  t: (zh: string, en: string) => string,
): string {
  if (activity.phase === 'stopped' && activity.webhookStopPending) {
    return t('本地已停止，中心待同步', 'Stopped locally, awaiting Center sync');
  }
  const phaseText = (() => {
    switch (activity.phase) {
      case 'queued':
        return t('排队中', 'Queued');
      case 'preparing':
        return t('正在准备', 'Preparing');
      case 'running':
        return t('工作中', 'Working');
      case 'compacting':
        return t('整理上下文中', 'Compacting');
      case 'interrupting':
        return t('正在让位', 'Yielding');
      case 'stopping':
        return t('正在停止', 'Stopping');
      case 'stopped':
        return t('已停止', 'Stopped');
      case 'failed':
        return t('执行失败', 'Failed');
      default:
        return t('空闲', 'Idle');
    }
  })();
  const sourceText = activity.phase === 'idle' || !activity.source
    ? ''
    : activity.source === 'room'
      ? t('群聊', 'room')
      : activity.source === 'dm'
        ? t('私信', 'DM')
        : activity.source === 'background'
          ? t('后台', 'background')
          : t('主聊天', 'main chat');
  return [phaseText, sourceText, activity.webhookStopPending
    ? t('Webhook停止待同步', 'Webhook stop awaiting sync') : ''].filter(Boolean).join(' · ');
}

export function parseBotActivityStartedAt(
  activity: Pick<BotActivity, 'startedAt'> | null | undefined,
): number | null {
  const raw = activity?.startedAt;
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

// 当前轮计时的唯一权威入口：Host activity.startedAt（冻结执行轮起点，自动压缩不断线）优先；
// 旧 Host 缺该字段时返回 null，由显示组件在首次观测到忙碌时落锚并在终态清除，禁止回退历史用户轮。
export function resolveActiveActivityStartedAt(
  activity: BotActivity | null | undefined,
): number | null {
  if (!activity || !isBotActivityBusy(activity)) return null;
  return parseBotActivityStartedAt(activity);
}

export type ComposerActionKind = 'stopping' | 'loading' | 'queue' | 'send' | 'stop' | 'idle';

export function isBotPreLlmPhase(phase: BotActivityPhase | null | undefined): boolean {
  return phase === 'queued' || phase === 'preparing' || phase === 'interrupting';
}

export function isBotLlmRunningPhase(phase: BotActivityPhase | null | undefined): boolean {
  return phase === 'running' || phase === 'compacting';
}

export function resolveComposerActionKind({
  phase,
  online = true,
  archived = false,
  isSending = false,
  isStopping = false,
  pendingAdmissionWaiting = false,
  hasDraft = false,
  canStop = false,
}: {
  phase: BotActivityPhase | null | undefined;
  online?: boolean;
  archived?: boolean;
  isSending?: boolean;
  isStopping?: boolean;
  pendingAdmissionWaiting?: boolean;
  hasDraft?: boolean;
  canStop?: boolean;
}): ComposerActionKind {
  if (archived) return 'idle';
  if (isStopping || (online && phase === 'stopping')) return 'stopping';
  if (isSending) return 'loading';
  if (online && isBotLlmRunningPhase(phase)) {
    if (hasDraft) return 'queue';
    return canStop ? 'stop' : 'idle';
  }
  if (online && (isBotPreLlmPhase(phase) || pendingAdmissionWaiting)) {
    return 'loading';
  }
  return hasDraft ? 'send' : 'idle';
}

export function shouldShowComposerStop({
  phase,
  online = true,
  archived = false,
  isStopping = false,
  canStop = false,
}: {
  phase: BotActivityPhase | null | undefined;
  online?: boolean;
  archived?: boolean;
  isStopping?: boolean;
  canStop?: boolean;
}): boolean {
  if (!online || archived || isStopping || phase === 'stopping') return false;
  return canStop && (isBotPreLlmPhase(phase) || isBotLlmRunningPhase(phase));
}

export function canSteerBotActivity({
  activity,
  online = true,
  archived = false,
  isStopping = false,
}: {
  activity: Pick<BotActivity, 'phase' | 'source'> | null | undefined;
  online?: boolean;
  archived?: boolean;
  isStopping?: boolean;
}): boolean {
  if (!online || archived || isStopping || !activity) return false;
  return activity.phase === 'running' && activity.source === 'primary';
}
