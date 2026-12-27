// 使用 Host 的调度规则与时区预览执行时间。保存仍走 scheduleTask 的 CAS 协议。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CalendarClock, ChevronLeft, ChevronRight, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { ConfirmDialog, IconButton, InlineBanner, Switch } from '../../../web/src/components/ui';
import { sameBrokerTarget } from '../../../web/src/connection/identity.ts';
import {
  SCHEDULE_REPEAT_PRESETS as REPEAT_PRESETS,
  applyRepeatPresetToDraft,
  buildScheduleSaveAction,
  createDefaultScheduleDraft,
  formatScheduleListSummary,
  formatScheduleRunTime,
  loadScheduleEditDetail,
  parseScheduleTaskDetail,
  repeatPresetValue,
  scheduleOnceRefresh,
  scheduleValidationMessage,
  taskScheduleTimes,
  type ScheduleDraftValidationIssue,
} from '../../../web/src/scheduleEditing.ts';
import {
  ScheduleExecutionOptions,
  ScheduleRuleFields,
  focusScheduleValidationField,
  useSchedulePreviewNow,
} from '../../../web/src/ScheduleEditorSections.tsx';
import { useText } from '../../../web/src/ui';
import { toError } from './api';
import type { DesktopIdentity, DesktopPanelApi } from './types';
import type { BotScheduleDraft, BotScheduleTask } from '../../../web/src/hub/shared';
import './BotSchedules.css';

type ScheduleTaskItem = Omit<BotScheduleTask, 'nextRunAt'> & { nextRunAt?: number };

export function BotSchedules({
  api,
  identity,
  botId,
  hostPlatform,
}: {
  api: DesktopPanelApi;
  identity: DesktopIdentity;
  botId: string;
  hostPlatform?: string;
}) {
  const t = useText();
  const online = api.transportConnected;
  const [tasks, setTasks] = useState<ScheduleTaskItem[]>([]);
  const [timeZone, setTimeZone] = useState<string>('');
  const [hostClock, setHostClock] = useState<{ now: number; sampledAt: number } | null>(null);
  const [exactAlarmGranted, setExactAlarmGranted] = useState<boolean | null>(null);
  const [schedulingError, setSchedulingError] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<'new' | 'edit' | null>(null);
  const [editBaseline, setEditBaseline] = useState<BotScheduleDraft | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ScheduleTaskItem | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const editorTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreEditorFocus = useRef(false);
  const [validationIssue, setValidationIssue] = useState<ScheduleDraftValidationIssue | null>(null);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [titleTouched, setTitleTouched] = useState(false);
  const [promptTouched, setPromptTouched] = useState(false);
  /** 自定义星期选择展开态：repeat=weekly 且非周一~五/周末预设时为 true。 */
  const [customWeekdays, setCustomWeekdays] = useState(false);
  const [draft, setDraft] = useState<BotScheduleDraft>(() => createDefaultScheduleDraft({ androidDefaults: false }));

  // BotSettingsSession is already keyed by profile, transport, target device and bot.
  const currentIdentity = useRef(identity);
  currentIdentity.current = identity;
  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const editSessionRef = useRef(0);
  const opSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isCurrentTarget = useCallback(
    () => mountedRef.current && sameBrokerTarget(currentIdentity.current, identity) && sameBrokerTarget(api.identity, identity),
    [api, identity],
  );

  useEffect(() => {
    opSeqRef.current += 1;
    setBusy(false);
  }, [identity.generation]);

  const loadSchedules = useCallback(async () => {
    if (!online) return;
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const res = (await api.call(identity, 'scheduleTask', {
        botId,
        input: { action: 'list', limit: 50 },
      })) as Record<string, unknown>;
      if (!isCurrentTarget() || seq !== seqRef.current) return;
      const list = Array.isArray(res.tasks) ? (res.tasks as ScheduleTaskItem[]) : [];
      setTasks(list);
      setTimeZone(typeof res.timeZone === 'string' ? res.timeZone : '');
      setHostClock(
        typeof res.now === 'number' && Number.isFinite(res.now) && res.now > 0
          ? { now: res.now, sampledAt: Date.now() }
          : null,
      );
      setExactAlarmGranted(typeof res.exactAlarmGranted === 'boolean' ? res.exactAlarmGranted : null);
      setSchedulingError(typeof res.schedulingError === 'string' ? res.schedulingError : '');
      setError(null);
    } catch (e) {
      if (!isCurrentTarget() || seq !== seqRef.current) return;
      setError(t(`读取定时任务失败：${toError(e).message}`, `Failed to load schedules: ${toError(e).message}`));
    } finally {
      if (mountedRef.current && seq === seqRef.current) setLoading(false);
    }
  }, [api, identity, botId, online, isCurrentTarget, t]);

  useEffect(() => {
    void loadSchedules();
  }, [loadSchedules]);

  useEffect(() => {
    if (!online || !hostClock || editing) return;
    return scheduleOnceRefresh(tasks, hostClock, loadSchedules);
  }, [online, hostClock, editing, tasks, loadSchedules]);

  // 桌面 Host 也返回 exactAlarmGranted=true，但只有 Android 通过 AlarmManager 调度。
  const showReminders = hostPlatform === 'android';

  const repeatValue = repeatPresetValue(draft, customWeekdays);

  function handleRepeatChange(val: string) {
    setValidationIssue(null);
    const applied = applyRepeatPresetToDraft(draft, val);
    setCustomWeekdays(applied.customWeekdays);
    setDraft(applied.draft);
  }

  useLayoutEffect(() => {
    if (editing || !restoreEditorFocus.current) return;
    restoreEditorFocus.current = false;
    editorTriggerRef.current?.focus();
  }, [editing]);

  function resetFormValidation() {
    setValidationIssue(null);
    setSubmitAttempted(false);
    setTitleTouched(false);
    setPromptTouched(false);
  }

  function closeEditor() {
    restoreEditorFocus.current = true;
    resetFormValidation();
    editSessionRef.current += 1;
    setEditing(null);
    setEditBaseline(null);
  }

  function openCreate() {
    editSessionRef.current += 1;
    resetFormValidation();
    setDraft(createDefaultScheduleDraft({ androidDefaults: showReminders }));
    setEditBaseline(null);
    setCustomWeekdays(false);
    setEditing('new');
    setError(null);
    setNotice(null);
  }

  const loadTaskPreview = useCallback(
    async (task: ScheduleTaskItem): Promise<void> => {
      if (typeof task.prompt === 'string' || !online) return;

      const res = await api.call(identity, 'scheduleTask', {
        botId,
        input: { action: 'get', id: task.id },
      });
      if (!isCurrentTarget()) return;
      const detailed = parseScheduleTaskDetail(res, task.id);
      if (!detailed) return;
      setTasks((prev) =>
        prev.map((item) =>
          item.id === detailed.id && item.revision === detailed.revision
            ? { ...item, prompt: detailed.prompt }
            : item,
        ),
      );
    },
    [api, identity, botId, online, isCurrentTarget],
  );

  async function openEdit(task: ScheduleTaskItem) {
    if (!online || busy) return;

    const session = ++editSessionRef.current;
    const opSeq = ++opSeqRef.current;
    const isCurrentEdit = () => isCurrentTarget() && session === editSessionRef.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await loadScheduleEditDetail(
        task.id,
        () =>
          api.call(identity, 'scheduleTask', {
            botId,
            input: { action: 'get', id: task.id },
          }),
        isCurrentEdit,
      );
      if (result.status === 'stale') return;
      if (result.status === 'invalid') {
        setError(t('无法读取定时任务详情', 'Failed to load schedule details'));
        return;
      }
      resetFormValidation();
      setDraft(result.edit.draft);
      setEditBaseline(result.edit.baseline);
      setCustomWeekdays(result.edit.customWeekdays);
      setEditing('edit');
      setError(null);
      setNotice(null);
    } catch (e) {
      if (isCurrentEdit()) {
        setError(t(`读取定时任务详情失败：${toError(e).message}`, `Failed to load schedule details: ${toError(e).message}`));
      }
    } finally {
      if (mountedRef.current && opSeq === opSeqRef.current) setBusy(false);
    }
  }

  async function toggleEnabled(task: ScheduleTaskItem) {
    if (!online || busy) return;

    const opSeq = ++opSeqRef.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.call(identity, 'scheduleTask', {
        botId,
        input: {
          action: 'setEnabled',
          id: task.id,
          revision: task.revision,
          enabled: task.enabled === false,
        },
      });
      if (!isCurrentTarget()) return;
      await loadSchedules();
    } catch (e) {
      if (isCurrentTarget()) {
        setError(t(`切换任务状态失败：${toError(e).message}`, `Failed to toggle schedule: ${toError(e).message}`));
      }
    } finally {
      if (mountedRef.current && opSeq === opSeqRef.current) setBusy(false);
    }
  }

  async function deleteTask(task: ScheduleTaskItem) {
    if (!online || busy) return;

    const opSeq = ++opSeqRef.current;
    setBusy(true);
    setError(null);
    setDeleteError(null);
    setNotice(null);
    try {
      await api.call(identity, 'scheduleTask', {
        botId,
        input: {
          action: 'delete',
          id: task.id,
          revision: task.revision,
        },
      });
      if (!isCurrentTarget()) return;
      editSessionRef.current += 1;
      setDeleteTarget(null);
      setDeleteError(null);
      setEditing(null);
      setEditBaseline(null);
      setNotice(t(`已删除定时任务「${task.title}」。`, `Deleted schedule "${task.title}".`));
      await loadSchedules();
    } catch (e) {
      if (isCurrentTarget()) {
        const msg = t(`删除定时任务失败：${toError(e).message}`, `Failed to delete schedule: ${toError(e).message}`);
        setDeleteError(msg);
        setError(msg);
      }
    } finally {
      if (mountedRef.current && opSeq === opSeqRef.current) setBusy(false);
    }
  }

  const targetNow = useSchedulePreviewNow(Boolean(editing && online), hostClock);

  async function saveDraft() {
    if (!online || busy || !editing) return;
    setSubmitAttempted(true);
    const previewClock = targetNow !== null && timeZone ? { now: targetNow, timeZone } : undefined;
    const built = buildScheduleSaveAction(
      editing,
      draft,
      editing === 'edit' ? editBaseline : null,
      previewClock,
    );
    if (!built.ok) {
      setValidationIssue(built.issue);
      focusScheduleValidationField(editorRef.current, built.issue, draft);
      return;
    }
    setValidationIssue(null);
    if (built.input === null) {
      closeEditor();
      setError(null);
      setNotice(null);
      return;
    }

    const payload = built.input;
    const title = draft.title.trim();

    const capturedSession = editSessionRef.current;
    const opSeq = ++opSeqRef.current;

    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.call(identity, 'scheduleTask', {
        botId,
        input: payload,
      });
      if (!isCurrentTarget()) return;
      if (capturedSession === editSessionRef.current) {
        editSessionRef.current += 1;
        resetFormValidation();
        setEditing(null);
        setEditBaseline(null);
      }
      setNotice(
        payload.action === 'update'
          ? t(`已更新定时任务「${title}」。`, `Updated schedule "${title}".`)
          : t(`已创建定时任务「${title}」。`, `Created schedule "${title}".`),
      );
      await loadSchedules();
    } catch (e) {
      if (isCurrentTarget()) {
        setError(t(`保存定时任务失败：${toError(e).message}`, `Failed to save schedule: ${toError(e).message}`));
      }
    } finally {
      if (mountedRef.current && opSeq === opSeqRef.current) setBusy(false);
    }
  }

  const showPromptError = (promptTouched || submitAttempted) && !draft.prompt.trim();
  const showTitleError = (titleTouched || submitAttempted) && !draft.title.trim();

  return (
    <div className="bot-schedules-panel">
      {/* Top bar: timezone caption + refresh / create actions */}
      <div className="bot-sched-topbar">
        {timeZone ? (
          <span className="bot-sched-count">
            <CalendarClock size={18} aria-hidden="true" />
            <span>{timeZone}</span>
          </span>
        ) : null}
        <div className="bot-sched-topbar-actions">
          <IconButton
            label={loading ? t('刷新中…', 'Refreshing…') : t('刷新定时任务', 'Refresh schedules')}
            onClick={() => void loadSchedules()}
            disabled={!online || loading || busy}
            loading={loading}
          >
            <RefreshCw aria-hidden="true" />
          </IconButton>
          {!editing ? (
            <button
              type="button"
              ref={draft.id ? undefined : editorTriggerRef}
              className="ui-btn is-sm is-primary"
              onClick={openCreate}
              disabled={!online || busy}
            >
              <Plus size={14} aria-hidden="true" />
              {t('新建定时任务', 'New schedule')}
            </button>
          ) : (
            <button type="button" className="ui-btn is-sm is-ghost" onClick={closeEditor} disabled={busy}>
              <ChevronLeft size={14} aria-hidden="true" />
              {t('返回列表', 'Back')}
            </button>
          )}
        </div>
      </div>

      {error ? (
        <InlineBanner
          tone="danger"
          role="alert"
          compact
          title={error}
          onDismiss={() => setError(null)}
        />
      ) : null}
      {schedulingError ? (
        <InlineBanner
          tone="attention"
          role="alert"
          compact
          title={t(`调度提示：${schedulingError}`, `Schedule notice: ${schedulingError}`)}
        />
      ) : null}
      {notice ? (
        <InlineBanner
          tone="live"
          role="status"
          compact
          title={notice}
          onDismiss={() => setNotice(null)}
        />
      ) : null}

      {editing ? (
        /* ————— Create / Edit form (flat hairline sections) ————— */
        <div className="bot-sched-form" ref={editorRef}>
          <h5 className="bot-sched-form-title">
            {editing === 'edit' ? t('编辑定时任务', 'Edit schedule') : t('新建定时任务', 'New schedule')}
          </h5>
          {validationIssue === 'missing_edit_baseline' ? (
            <InlineBanner tone="danger" role="alert" compact title={scheduleValidationMessage(validationIssue, t)} />
          ) : null}

          <div className="bot-sched-section">
            <div className="bot-sched-group">
              <div className="bot-sched-textarea-wrap">
                <label className="bot-sched-field-label" htmlFor="bot-sched-prompt">{t('执行内容', 'Instructions')}</label>
                <textarea
                  id="bot-sched-prompt"
                  data-sched-field="prompt"
                  autoFocus
                  rows={4}
                  value={draft.prompt}
                  disabled={busy}
                  aria-required="true"
                  aria-invalid={showPromptError || undefined}
                  aria-describedby={showPromptError ? 'bot-sched-prompt-err' : undefined}
                  placeholder={t('例如，汇总今天的日程与待办事项。', 'e.g., Summarize today’s calendar and open to-dos.')}
                  onBlur={() => setPromptTouched(true)}
                  onChange={(e) => {
                    setValidationIssue(null);
                    setDraft((prev) => ({ ...prev, prompt: e.target.value }));
                  }}
                />
                {showPromptError ? (
                  <p id="bot-sched-prompt-err" className="sched-error" role="alert">
                    {t('请填写执行内容', 'Please enter instructions')}
                  </p>
                ) : null}
              </div>
              <div className="bot-sched-field-group">
                <div className="bot-sched-row">
                  <label className="bot-sched-row-label" htmlFor="bot-sched-title">{t('任务名称', 'Task name')}</label>
                  <input
                    id="bot-sched-title"
                    data-sched-field="title"
                    type="text"
                    maxLength={80}
                    className="bot-sched-text-input"
                    value={draft.title}
                    disabled={busy}
                    aria-required="true"
                    aria-invalid={showTitleError || undefined}
                    aria-describedby={showTitleError ? 'bot-sched-title-err' : undefined}
                    placeholder={t('例如：每日早报汇总 / 定时代码巡检', 'e.g., Morning briefing / Scheduled audit')}
                    onBlur={() => setTitleTouched(true)}
                    onChange={(e) => {
                      setValidationIssue(null);
                      setDraft((prev) => ({ ...prev, title: e.target.value }));
                    }}
                  />
                </div>
                {showTitleError ? (
                  <p id="bot-sched-title-err" className="sched-error" role="alert">
                    {t('请填写任务名称', 'Please enter a task name')}
                  </p>
                ) : null}
              </div>
            </div>
          </div>

          <div className="bot-sched-section">
            <ScheduleRuleFields
              key={`${editing}:${draft.id ?? 'new'}:${editBaseline?.revision ?? 0}`}
              variant="desktop"
              mode={editing}
              draft={draft}
              baseline={editing === 'edit' ? editBaseline : null}
              customWeekdays={customWeekdays}
              disabled={busy}
              timeZone={timeZone}
              targetNow={targetNow}
              submitAttempted={submitAttempted}
              validationIssue={validationIssue}
              onChangeDraft={setDraft}
              onClearValidation={() => setValidationIssue(null)}
              repeatControl={
                <div className="bot-sched-row">
                  <label className="bot-sched-row-label" htmlFor="bot-sched-repeat">{t('重复周期', 'Repeat')}</label>
                  <select
                    id="bot-sched-repeat"
                    className="bot-sched-select"
                    aria-label={t('重复周期', 'Repeat')}
                    value={repeatValue}
                    disabled={busy}
                    onChange={(e) => handleRepeatChange(e.target.value)}
                  >
                    {REPEAT_PRESETS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {t(option.zh, option.en)}
                      </option>
                    ))}
                  </select>
                </div>
              }
            />
          </div>

          <div className="bot-sched-section">
            <ScheduleExecutionOptions
              variant="desktop"
              draft={draft}
              disabled={busy}
              showAndroidAlarm={showReminders}
              exactAlarmGranted={exactAlarmGranted}
              onChangeDraft={setDraft}
              onClearValidation={() => setValidationIssue(null)}
            />
          </div>

          <div className="bot-sched-form-actions">
            <button type="button" className="ui-btn is-primary" onClick={() => void saveDraft()} disabled={busy || !online}>
              {busy ? t('保存中…', 'Saving…') : t('保存定时任务', 'Save schedule')}
            </button>
            <button
              type="button"
              className="ui-btn is-ghost"
              data-sched-field="cancel"
              onClick={closeEditor}
              disabled={busy}
            >
              {t('取消', 'Cancel')}
            </button>
          </div>
        </div>
      ) : tasks.length === 0 ? (
        <div className="bot-sched-empty">
          <CalendarClock size={24} aria-hidden="true" />
          <span>
            {loading
              ? t('正在读取定时任务…', 'Loading schedules…')
              : t('暂无定时任务。也可以在对话里让 Bot 创建。', 'No schedules yet. You can also ask the Bot to create one in chat.')}
          </span>
        </div>
      ) : (
        /* ————— Flat hairline task list ————— */
        <div className="bot-sched-list">
          {tasks.map((task) => {
            const isEnabled = task.enabled !== false;
            const nextRun = formatScheduleRunTime(task.nextRunAt, timeZone, Boolean(task.date), t);
            const title = task.title || t('未命名定时任务', 'Untitled schedule');
            const summary = formatScheduleListSummary(task, t);
            const allTimes = taskScheduleTimes(task);
            const latestStatus = task.latestRun?.status;
            const runNotice =
              latestStatus === 'unconfirmed'
                ? t('上次结果待确认', 'Last run unconfirmed')
                : latestStatus === 'unanswered'
                  ? t('上次未完成', 'Last run incomplete')
                  : latestStatus === 'not_sent' || latestStatus === 'skipped_offline' || latestStatus === 'skipped_capacity'
                    ? t('上次未执行', 'Last run skipped')
                    : '';
            return (
              <section key={task.id} className={`bot-sched-card${isEnabled ? '' : ' paused'}`}>
                <div className="bot-sched-card-top">
                  <button
                    type="button"
                    className="bot-sched-card-body"
                    ref={draft.id === task.id ? editorTriggerRef : undefined}
                    disabled={!online || busy}
                    onClick={() => void openEdit(task)}
                  >
                    <strong className="bot-sched-title">{title}</strong>
                    <span className="bot-sched-next">
                      {isEnabled ? (
                        <>
                          {t('下次执行 · ', 'Next run · ')}
                          {nextRun || t('等待设备安排', 'Pending device schedule')}
                        </>
                      ) : (
                        t('已暂停', 'Paused')
                      )}
                    </span>
                    {runNotice ? <span className="bot-sched-warning">{runNotice}</span> : null}
                  </button>
                  <Switch
                    checked={isEnabled}
                    aria-label={isEnabled ? t(`暂停任务「${title}」`, `Pause schedule “${title}”`) : t(`启用任务「${title}」`, `Enable schedule “${title}”`)}
                    disabled={!online || busy}
                    onCheckedChange={() => void toggleEnabled(task)}
                  />
                </div>
                <details
                  className="bot-sched-disclosure"
                  onToggle={(event) => {
                    if (event.currentTarget.open && typeof task.prompt !== 'string' && online) {
                      void loadTaskPreview(task).catch(() => {});
                    }
                  }}
                >
                  <summary>
                    <ChevronRight size={13} className="bot-sched-disclosure-chevron" aria-hidden="true" />
                    <span className="tabular-nums">{summary}</span>
                  </summary>
                  <div className="bot-sched-detail">
                    {allTimes.length > 3 ? (
                      <p className="bot-sched-meta">
                        {t('全部时刻 · ', 'All times · ')}{allTimes.join(t('、', ', '))}
                      </p>
                    ) : null}
                    {task.prompt ? <p className="bot-sched-prompt">{task.prompt}</p> : null}
                    {task.latestRun ? (
                      <p className="bot-sched-meta">
                        {t('最近运行状态 · ', 'Latest run · ')}{task.latestRun.status}
                      </p>
                    ) : null}
                    <button
                      type="button"
                      className="ui-btn is-sm is-ghost bot-sched-danger-btn"
                      disabled={!online || busy}
                      onClick={(event) => {
                        deleteTriggerRef.current = event.currentTarget;
                        setDeleteError(null);
                        setDeleteTarget(task);
                      }}
                    >
                      <Trash2 size={13} aria-hidden="true" /> {t('删除任务', 'Delete schedule')}
                    </button>
                  </div>
                </details>
              </section>
            );
          })}
        </div>
      )}
      <ConfirmDialog
        open={deleteTarget !== null}
        title={t('删除定时任务', 'Delete schedule')}
        description={
          deleteTarget
            ? t(
                `确定要删除定时任务「${deleteTarget.title || '未命名定时任务'}」吗？删除后将不再按计划触发，此操作不可撤销。`,
                `Delete schedule "${deleteTarget.title || 'Untitled schedule'}"? It will no longer run and this action cannot be undone.`,
              )
            : ''
        }
        danger
        busy={busy}
        disabled={!online}
        error={deleteError}
        cancelLabel={t('取消', 'Cancel')}
        confirmLabel={busy ? t('删除中…', 'Deleting…') : t('删除任务', 'Delete schedule')}
        onCancel={() => {
          if (!busy) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
        onConfirm={() => {
          if (!deleteTarget || !online || busy) return;
          void deleteTask(deleteTarget);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (deleteTriggerRef.current?.isConnected) {
            deleteTriggerRef.current.focus();
          }
          deleteTriggerRef.current = null;
        }}
      />
    </div>
  );
}
