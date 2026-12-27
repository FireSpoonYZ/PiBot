import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { BotLearningSettingsPatch, BotLearningStatus } from '../../../center-contract/index.js';
import type { CenterApi } from '../center-admin/transport';
import { useNotice } from '../notice';
import { record, useText } from '../ui';
import {
  editLearningDraft, learningPatch, learningValues, rebaseAfterToggle,
  type LearningDraft, type LearningValues,
} from './learningDraft';
import { isLearningRevisionConflictError, resolveBotAutoLearning } from './learningPolicyHelpers';

interface Options {
  api: Pick<CenterApi, 'getBotLearningStatus' | 'configureBotLearning' | 'triggerBotLearning' | 'cancelBotLearning'>;
  deviceId: string;
  botId: string;
  active: boolean;
  onSettled?: () => void;
}

interface State {
  status: BotLearningStatus | null;
  draft: LearningDraft | null;
  busy: 'save' | 'toggle' | 'job' | null;
  error: string;
  readError: string;
}

const empty: State = { status: null, draft: null, busy: null, error: '', readError: '' };
const running = (status?: string) => status === 'queued' || status === 'running';

function failureText(failure: unknown, t: ReturnType<typeof useText>): string {
  const { code, status, message } = record(failure);
  if (isLearningRevisionConflictError(failure)) {
    return t('学习设置已在别处更新，已刷新最新状态，请核对后重试。', 'Learning settings changed elsewhere. Latest status reloaded—review and retry.');
  }
  if (status === 404 || code === 'NOT_FOUND') {
    return t('当前中心未提供此 Bot 的学习设置。', 'Learning settings are unavailable for this Bot.');
  }
  if (code === 'OAUTH_ACCESS_REVOKED' || code === 'OAUTH_REQUIRED') {
    return t('中心授权已失效，请在设置中重新扫码绑定中心。', 'Center authorization expired. Re-bind via QR code in Settings.');
  }
  if (status === 401 || code === 'CONTROL_UNAUTHORIZED' || code === 'UNAUTHORIZED') {
    return t('请重新登录中心后重试。', 'Sign in to the center again and retry.');
  }
  if (status === 403 || code === 'FORBIDDEN') {
    return t('当前没有修改此学习设置的权限。', 'You do not have permission to change this learning setting.');
  }
  if (code === 'NOT_CONNECTED' || code === 'CENTER_OFFLINE') {
    return t('未连接中心，请连接后重试。', 'Not connected to the center. Reconnect and retry.');
  }
  return message || (typeof failure === 'string' && failure) || t('学习策略操作失败，请重试。', 'Learning policy request failed. Please retry.');
}

export function useLearningPolicy({ api, deviceId, botId, active, onSettled }: Options) {
  const t = useText();
  const { notify } = useNotice();
  const latest = useRef({ api, onSettled, t, notify });
  useLayoutEffect(() => { latest.current = { api, onSettled, t, notify }; });

  // Reopening the same IDs after closing must not revive their previous requests or draft.
  const target = useMemo(() => ({
    deviceId, botId, live: false, active: false, state: empty,
    reading: null as symbol | null, refreshPending: false,
  }), [deviceId, botId]);
  const [view, setView] = useState({ target, state: empty });
  const { status, draft, busy, error, readError } = view.target === target ? view.state : empty;
  const update = useCallback((patch: Partial<State>) => {
    if (!target.live) return;
    // The synchronous snapshot also locks out a second event before React renders busy.
    target.state = { ...target.state, ...patch };
    setView({ target, state: target.state });
  }, [target]);

  const read = useCallback(async (reason: 'refresh' | 'poll' | 'resume' | 'write' | 'job') => {
    if (!target.active || target.reading) return;
    if (target.state.busy && reason !== 'write' && reason !== 'job') {
      if (reason === 'resume') target.refreshPending = true;
      return;
    }
    const token = target.reading = Symbol();
    try {
      const next = await latest.current.api.getBotLearningStatus(target.deviceId, target.botId);
      if (target.reading !== token) return;
      if (next.deviceId !== target.deviceId || next.botId !== target.botId) {
        throw new Error(latest.current.t('学习状态与当前 Bot 不符，请刷新。', 'Learning status belongs to a different Bot. Reload to retry.'));
      }
      const previous = target.state.status;
      if (next.settings.revision < (previous?.settings.revision ?? -1)) return;
      if (
        next.settings.revision === previous?.settings.revision &&
        next.policy &&
        previous?.policy &&
        next.policy.globalRevision < previous.policy.globalRevision
      ) {
        return;
      }
      update({ status: next, readError: '', ...(reason === 'refresh' && { error: '' }) });
      const watched = previous?.activeJob;
      const stopped = watched && running(watched.status) && watched.jobId !== next.activeJob?.jobId;
      if (stopped || (reason === 'job' && !running(next.activeJob?.status))) latest.current.onSettled?.();
    } catch (failure) {
      if (target.reading === token) update({ readError: failureText(failure, latest.current.t) });
    } finally {
      if (target.reading === token) target.reading = null;
    }
  }, [target, update]);

  useLayoutEffect(() => {
    target.live = true;
    target.active = active && !!target.deviceId && !!target.botId;
    return () => { target.live = false; target.active = false; target.reading = null; };
  }, [target, active]);
  useEffect(() => {
    if (!target.active) return;
    const resume = () => { if (typeof document === 'undefined' || !document.hidden) void read('resume'); };
    resume();
    if (typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', resume);
    return () => document.removeEventListener('visibilitychange', resume);
  }, [target, active, read]);
  const polling = active && running(status?.activeJob?.status);
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) void read('poll');
    }, 2500);
    return () => clearInterval(timer);
  }, [polling, read]);

  async function write(kind: NonNullable<State['busy']>, action: () => Promise<string>) {
    if (!target.active || target.state.busy || !target.state.status) return;
    target.reading = null;
    update({ busy: kind, error: '' });
    try {
      const title = await action();
      if (!target.live) return;
      latest.current.notify({ id: 'bot-learning-status', tone: 'success', title });
      if (kind === 'job') target.refreshPending = true;
    } catch (failure) {
      if (!target.live) return;
      update({ error: failureText(failure, latest.current.t) });
      if (isLearningRevisionConflictError(failure)) target.refreshPending = true;
    } finally {
      if (target.live && target.refreshPending) {
        target.refreshPending = false;
        await read(kind === 'job' ? 'job' : 'write');
      }
      update({ busy: null });
    }
  }

  const resolved = useMemo(() => resolveBotAutoLearning(status), [status]);
  const conflict = !!draft && draft.base.revision !== status?.settings.revision;
  const patch = draft && learningPatch(draft);
  const canSave = !!patch && !conflict && !busy;

  async function configure(
    kind: 'save' | 'toggle',
    config: BotLearningSettingsPatch,
    title: string | ((nextStatus: BotLearningStatus) => string),
  ) {
    const current = target.state.status;
    if (!current || conflict || target.state.draft !== draft || current.settings.revision !== status?.settings.revision) return;
    const expected = draft?.base.revision ?? current.settings.revision;
    await write(kind, async () => {
      const { settings, policy: nextPolicy } = await latest.current.api.configureBotLearning(deviceId, botId, expected, config);
      if (settings.revision !== expected + 1) throw new Error(t('收到旧版学习策略，请刷新。', 'Outdated learning policy. Please refresh.'));
      const wasEffective = resolveBotAutoLearning(current)?.effectiveEnabled ?? false;
      const nextStatus: BotLearningStatus = {
        ...current,
        settings,
        ...(nextPolicy ? { policy: nextPolicy } : {}),
      };
      const isNowEffective = resolveBotAutoLearning(nextStatus)?.effectiveEnabled ?? false;
      update({ status: nextStatus, draft: kind === 'save' ? null : rebaseAfterToggle(draft, expected, settings) });
      if (wasEffective && !isNowEffective && running(current.activeJob?.status) && current.activeJob?.automatic) {
        target.refreshPending = true;
      }
      return typeof title === 'function' ? title(nextStatus) : title;
    });
  }

  function change(values: Partial<LearningValues>) {
    const current = target.state;
    if (!target.active || current.busy || !current.status) return;
    const base = current.draft?.base ?? current.status.settings;
    const next = editLearningDraft(base, current.draft, values);
    // Even reverting to the old baseline must not silently adopt a conflicting revision.
    update({ draft: !next && base.revision !== current.status.settings.revision ? { base, values: learningValues(base) } : next });
  }

  function discard() {
    if (target.active && !target.state.busy) update({ draft: null, error: '' });
  }

  async function save() {
    if (canSave && patch) await configure('save', patch, t('学习策略已保存', 'Learning policy saved'));
  }

  async function setAutoLearning(override: boolean | null) {
    const current = target.state.status;
    const currentResolved = resolveBotAutoLearning(current);
    if (!current || !currentResolved) return;
    if (override === null && !currentResolved.supported) return;
    if (currentResolved.overrideEnabled === override) return;
    await configure('toggle', { review: { enabled: override } }, nextStatus => {
      const nextResolved = resolveBotAutoLearning(nextStatus);
      if (override === null) {
        return nextResolved?.effectiveEnabled
          ? t('已恢复跟随全局（当前开启）', 'Following global default (currently on)')
          : t('已恢复跟随全局（当前关闭）', 'Following global default (currently off)');
      }
      return override
        ? t('已为本 Bot 开启自动学习', 'Automatic learning enabled for this Bot')
        : t('已为本 Bot 关闭自动学习', 'Automatic learning disabled for this Bot');
    });
  }

  async function trigger(mode: 'review' | 'curate') {
    if (running(target.state.status?.activeJob?.status)) return;
    await write('job', async () => {
      const result = await latest.current.api.triggerBotLearning(deviceId, botId, mode);
      if (result.status === 'skipped' || result.status === 'deferred') {
        throw new Error(
          mode === 'curate'
            ? t('本次无需整理，请稍后重试。', 'Nothing to curate right now. Try again later.')
            : t('本次没有可复盘的内容，请稍后重试。', 'Nothing to review this time. Try again later.'),
        );
      }
      if (['failed', 'cancelled', 'interrupted'].includes(result.status)) {
        target.refreshPending = true;
        throw new Error(result.reason || result.summary || t('学习任务未完成', 'Learning task did not complete'));
      }
      return result.reason || (mode === 'review'
        ? t('已提交复盘任务', 'Review task submitted') : t('已提交整理任务', 'Curate task submitted'));
    });
  }

  async function cancel() {
    const job = target.state.status?.activeJob;
    if (!job || !running(job.status)) return;
    await write('job', async () => {
      await latest.current.api.cancelBotLearning(deviceId, botId, job.jobId);
      return t('已请求取消学习任务', 'Cancellation requested for learning job');
    });
  }

  const refresh = useCallback(() => read('refresh'), [read]);
  return {
    status, resolved, values: draft?.values ?? (status && learningValues(status.settings)), dirty: !!draft,
    conflict, canSave, busy, error: error || readError, refresh, change, discard, save, setAutoLearning, trigger, cancel,
  };
}

export type LearningPolicy = ReturnType<typeof useLearningPolicy>;
