import type { BotRecord } from '../../../host-core/index.js';
import type { DesktopIdentity, DesktopPanelApi, DesktopUiIntent } from './types.ts';

// A Host can answer after committing (e.g. Bot SOUL initialization or encoding the result).
// Only these create admission/validation errors are evidence that this attempt was rejected.
const createRejections = new Set([
  'INVALID_INPUT', 'INVALID_ARGUMENT', 'INVALID_CWD', 'SCOPE_FORBIDDEN', 'REQUEST_CONFLICT',
  'CENTER_OFFLINE', 'RUNTIME_BUSY',
]);

type CreateFailure = 'not-sent' | 'rejected' | 'unconfirmed';

export function createFailureOutcome(error: unknown): CreateFailure {
  const { code, outcome } = (error ?? {}) as { code?: string; outcome?: string };
  if (outcome === 'not-sent') return 'not-sent';
  if (code && (outcome === 'responded' || outcome === undefined) && createRejections.has(code)) return 'rejected';
  if (outcome === 'responded' && (code === 'OFFLINE' || code === 'CONTROL_UNAVAILABLE')) return 'rejected';
  return 'unconfirmed';
}

export function describeCreateFailure(
  status: CreateFailure, detail: string, method: 'createBot' | 'createScope',
  t: (zh: string, en: string) => string, mayExist = status === 'unconfirmed',
): string {
  const reason = status === 'not-sent' ? t(`本次创建请求未发出：${detail}`, `This create request was not sent: ${detail}`)
    : status === 'rejected' ? t(`本次创建请求被拒绝：${detail}`, `This create request was rejected: ${detail}`) : detail;
  if (!mayExist) return reason;
  return method === 'createScope'
    ? t(`${reason}（原请求可能已建群，请按原请求重试）`, `${reason} (The group may exist. Retry the original request.)`)
    : t(`${reason}（Bot 可能已创建，请按原请求核对结果）`, `${reason} (The bot may exist. Check the original request.)`);
}

export async function dispatchCreate<T>(create: () => Promise<T>, previouslyUnconfirmed = false): Promise<
  { status: 'created'; value: T } | { status: CreateFailure; error: unknown; mayExist: boolean }
> {
  try {
    return { status: 'created', value: await create() };
  } catch (error) {
    // Not dispatching a retry says nothing about whether the original request committed.
    const status = createFailureOutcome(error);
    return { status, error, mayExist: previouslyUnconfirmed || status === 'unconfirmed' };
  }
}

export function isUnresolvedCreateBotIntent(intent: DesktopUiIntent): boolean {
  return intent.method === 'createBot' && (intent.outcome === 'unconfirmed' ||
    (intent.outcome === 'responded' && !intent.result && !!intent.error && createFailureOutcome(intent.error) === 'unconfirmed'));
}

export async function confirmFoundCreateBot(api: DesktopPanelApi, identity: DesktopIdentity, requestId: string, bot: BotRecord) {
  const intent = api.snapshot?.state.intents.find(it => it.profileId === identity.profileId && it.targetDeviceId === identity.targetDeviceId &&
    isUnresolvedCreateBotIntent(it) && 'requestId' in it.params && it.params.requestId === requestId);
  if (intent) await api.updateIntent(intent.id, { outcome: 'responded', result: bot, error: undefined });
}

export function sameCreateSession(owner: DesktopIdentity | null | undefined, current: DesktopIdentity | null | undefined): boolean {
  return owner?.profileId === current?.profileId && owner?.kind === current?.kind &&
    owner?.generation === current?.generation && owner?.targetDeviceId === current?.targetDeviceId;
}
