import { terminalPendingRejection } from '../../../host-core/pending-record-state.js';
import type { BotRecord } from '../../../host-core/index.js';
import { sameBrokerSession, sameBrokerTarget } from './identity.ts';
import { isUnresolvedCreateBotIntent } from './createOutcome.ts';
import type { DesktopIdentity, DesktopPanelApi, DesktopUiIntent, PendingCursor, PendingRecord, PendingState } from './types.ts';

export type PendingView = 'attention' | 'history';
export const pendingViewStates: Record<PendingView, readonly PendingState[]> = {
  attention: ['pending', 'sending', 'unconfirmed'],
  history: ['accepted', 'rejected'],
};

type TextFn = (zh: string, en: string) => string;
export type PendingRecordAction = 'pending_send' | 'pending_reconcile' | 'pending_cancel';

export function pendingRecordPolicy(record: PendingRecord) {
  const { state, lastError } = record;
  const terminal = terminalPendingRejection(record);
  const retryable = state === 'rejected' && !terminal &&
    (lastError?.outcome === 'not-sent' || lastError?.outcome === 'responded');
  return {
    status: terminal === 'cancelled' ? 'cancelled' : state,
    primary: state === 'pending' || retryable ? 'pending_send' :
      state === 'sending' || state === 'unconfirmed' || (state === 'rejected' && !terminal && lastError?.outcome === 'unconfirmed') ? 'pending_reconcile' : null,
    canCancel: state === 'pending',
  } as const;
}

export function pendingRecordLabel(item: PendingRecord, t: TextFn): string {
  switch (pendingRecordPolicy(item).status) {
    case 'pending': return item.lastError?.outcome === 'not-sent' ? t('还没发出', 'Not sent yet') : t('等待发送', 'Waiting to send');
    case 'sending': return t('正在发送…', 'Sending…');
    case 'unconfirmed': return t('可能已送达，待确认', 'Maybe delivered');
    case 'accepted': return t('已送达', 'Delivered');
    case 'cancelled': return t('已取消', 'Cancelled');
    case 'rejected': return t('发送失败', 'Send failed');
  }
}

export function pendingActionLabel(action: 'pending_send' | 'pending_reconcile', item: PendingRecord, t: TextFn): string {
  if (action === 'pending_reconcile') return t('核对结果', 'Check delivery');
  return item.lastError || item.state === 'rejected' ? t('重新发送', 'Resend') : t('发送', 'Send');
}

/** null means the record disappeared; undefined means the action was not applicable to this view. */
export async function runPendingRecordAction(
  api: Pick<DesktopPanelApi, 'pending' | 'identity' | 'transportConnected'>,
  target: DesktopIdentity, item: PendingRecord, action: PendingRecordAction, isCurrent: () => boolean,
): Promise<PendingRecord | null | undefined> {
  const ready = () => isCurrent() && sameBrokerSession(api.identity, target) && (action === 'pending_cancel' || api.transportConnected);
  const policy = pendingRecordPolicy(item);
  if (!ready() || target.targetDeviceId !== item.targetDeviceId ||
      !(action === 'pending_cancel' ? policy.canCancel : policy.primary === action)) return;
  const id = item.id;
  if (action === 'pending_send') {
    const latest = await api.pending(target, 'pending_get', { id });
    if (!ready()) return;
    if (!latest || latest.id !== id || latest.targetDeviceId !== target.targetDeviceId) return null;
    if (pendingRecordPolicy(latest).primary !== 'pending_send') return latest;
  }
  return api.pending(target, action, { id });
}

export function pendingIntentPolicy(intent: DesktopUiIntent) {
  const check = isUnresolvedCreateBotIntent(intent);
  const waiting = check || intent.outcome === 'unconfirmed';
  return {
    view: waiting ? 'attention' : 'history',
    action: check ? 'confirm' : intent.outcome === 'not-sent' || intent.outcome === 'responded' ? 'remove' : null,
    status: waiting ? 'unconfirmed' : intent.outcome === 'responded' && intent.error && !intent.result ? 'failed' : intent.outcome,
  } as const;
}

export function pendingIntentLabel(status: ReturnType<typeof pendingIntentPolicy>['status'], t: TextFn): string {
  switch (status) {
    case 'unconfirmed': return t('可能已完成，待确认', 'Maybe done');
    case 'not-sent': return t('没有发出', 'Not sent');
    case 'failed': return t('操作失败', 'Action failed');
    case 'responded': return t('已完成', 'Done');
  }
}

export function pendingIntentInProfile(intent: DesktopUiIntent, identity: DesktopIdentity): boolean {
  return intent.profileId === identity.profileId && (identity.kind === 'relay' || intent.targetDeviceId === identity.targetDeviceId);
}

export type PendingIntentAction = NonNullable<ReturnType<typeof pendingIntentPolicy>['action']>;

export function pendingIntentRequestId({ params }: DesktopUiIntent): string {
  return 'requestId' in params ? params.requestId : params.input.requestId;
}

export async function runPendingIntentAction(
  api: Pick<DesktopPanelApi, 'identity' | 'transportConnected' | 'snapshot' | 'call' | 'queueWrite'>,
  target: DesktopIdentity, intent: DesktopUiIntent, action: PendingIntentAction, isVisible: (row: DesktopUiIntent) => boolean, foundBot?: BotRecord,
): Promise<'confirmed' | 'not-found' | 'removed' | undefined> {
  const requestId = pendingIntentRequestId(intent);
  const current = (intents: DesktopUiIntent[] | undefined) => {
    if (!sameBrokerSession(api.identity, target) || intent.profileId !== target.profileId || intent.targetDeviceId !== target.targetDeviceId ||
        !isVisible(intent) || pendingIntentPolicy(intent).action !== action || (action === 'confirm' && !api.transportConnected)) return;
    return intents?.find(it => it.id === intent.id && it.profileId === intent.profileId && it.targetDeviceId === intent.targetDeviceId &&
      it.method === intent.method && pendingIntentRequestId(it) === requestId && pendingIntentPolicy(it).action === action && isVisible(it));
  };
  if (!current(api.snapshot?.state.intents)) return;
  const bot = action === 'confirm' ? foundBot ?? await api.call(target, 'findByRequest', { requestId }) : null;
  if (action === 'confirm') {
    if (!current(api.snapshot?.state.intents)) return;
    if (!bot || bot.deviceId !== target.targetDeviceId) return 'not-found';
  }
  // queueWrite always persists the returned state. Abort inside its serialized callback instead of writing a stale/no-op revision.
  const stale = Symbol('stale intent');
  try {
    await api.queueWrite(state => {
      const row = current(state.intents);
      if (!row) throw stale;
      if (action === 'remove') return { ...state, intents: state.intents.filter(it => it !== row) };
      const confirmed: DesktopUiIntent = { ...row, outcome: 'responded', result: bot! };
      delete confirmed.error;
      return { ...state, intents: state.intents.map(it => it === row ? confirmed : it) };
    });
  } catch (error) {
    if (error === stale) return;
    throw error;
  }
  return action === 'confirm' ? 'confirmed' : 'removed';
}

// Forms can recover a legacy request without an intent. If a row exists, use the same guarded write as the record panel.
export async function confirmFoundCreateBot(api: DesktopPanelApi, target: DesktopIdentity, requestId: string, bot: BotRecord, isCurrent: () => boolean) {
  if (!isCurrent() || !sameBrokerSession(api.identity, target) || bot.deviceId !== target.targetDeviceId) return false;
  const row = api.snapshot?.state.intents.find(it => it.profileId === target.profileId && it.targetDeviceId === target.targetDeviceId &&
    isUnresolvedCreateBotIntent(it) && pendingIntentRequestId(it) === requestId);
  return !row || await runPendingIntentAction(api, target, row, 'confirm', isCurrent, bot) === 'confirmed';
}

export interface PendingInboxPage {
  owner: DesktopIdentity;
  items: PendingRecord[];
  cursors: Map<string, PendingCursor>;
  failures: Map<string, unknown>;
}

/** Broker filters by target after ledger pagination, so even an empty target page can have a cursor. */
export async function readPendingInboxPage(
  api: Pick<DesktopPanelApi, 'identity' | 'identityForTarget' | 'pending'>,
  owner: DesktopIdentity, deviceIds: string[], previous?: PendingInboxPage,
): Promise<PendingInboxPage | undefined> {
  if (previous && !sameBrokerTarget(previous.owner, owner)) return;
  const targets = previous ? [...previous.cursors.keys()] : owner.kind === 'local' ? [owner.targetDeviceId] : deviceIds;
  const results = await Promise.allSettled(targets.map(async deviceId => {
    if (!sameBrokerTarget(api.identity, owner)) return;
    const target = api.identityForTarget(deviceId);
    return api.pending(target, 'pending_list', { options: { limit: 50, cursor: previous?.cursors.get(deviceId) ?? null } });
  }));
  if (!sameBrokerTarget(api.identity, owner)) return;
  const items = new Map(previous?.items.map(it => [it.id, it] as const));
  const cursors = new Map(previous?.cursors);
  const failures = new Map(previous?.failures);
  results.forEach((result, index) => {
    const deviceId = targets[index];
    if (result.status === 'rejected') failures.set(deviceId, result.reason);
    else if (result.value) {
      failures.delete(deviceId);
      const { items: incoming, nextCursor } = result.value;
      for (const item of incoming) items.set(item.id, item);
      if (nextCursor) cursors.set(deviceId, nextCursor);
      else cursors.delete(deviceId);
    }
  });
  return { owner, items: [...items.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), cursors, failures };
}
