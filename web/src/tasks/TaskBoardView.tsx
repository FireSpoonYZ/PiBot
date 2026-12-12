import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Loader2, PanelLeft, Plus } from 'lucide-react';
import { Button, Chips, IconButton, InlineBanner } from '../components/ui';
import { GrokBotAvatar, type GrokAvatarPreset } from '../GrokBotAvatar';
import { useText } from '../ui';
import { TaskCreateView } from './TaskCreateView';
import { TaskDetailView } from './TaskDetailView';
import { formatTaskSummary, getTaskStatusInfo, isTaskWaitingForUser, type GlobalTask, type TaskBotOption, type TaskBotRef } from './types';
import type { GlobalTasksController } from './useGlobalTasks';
import './TaskBoard.css';

export interface TaskBoardViewProps {
  controller: GlobalTasksController;
  bots: TaskBotOption[];
  variant: 'desktop' | 'mobile';
  activeTaskId: string | null;
  creatingTask: boolean;
  initialEditMode?: boolean;
  onOpenCreate: () => void;
  onCloseCreate: () => void;
  onSelectTask: (taskId: string | null, openInEditMode?: boolean) => void;
  onJumpToChat: (target: { deviceId: string; botId: string; taskId: string; stepId?: string | null }) => void;
  onOpenMobileDrawer?: () => void;
}

type TaskFilter = 'active' | 'waiting' | 'done';

function asGrokAvatar(avatar: unknown): GrokAvatarPreset | undefined {
  if (avatar && typeof avatar === 'object' && 'shape' in avatar && 'color' in avatar) {
    return avatar as GrokAvatarPreset;
  }
  return undefined;
}

function resolveBot(bots: TaskBotOption[], ref: TaskBotRef): TaskBotOption | undefined {
  return (
    bots.find(b => b.deviceId === ref.deviceId && b.botId === ref.botId) ??
    bots.find(b => b.botId === ref.botId)
  );
}

function AvatarStack({
  botRefs,
  bots,
  t,
}: {
  botRefs: TaskBotRef[];
  bots: TaskBotOption[];
  t: (zh: string, en: string) => string;
}) {
  if (!botRefs.length) return null;
  const visible = botRefs.slice(0, 4);
  const allNames = botRefs.map(ref => {
    const bot = resolveBot(bots, ref);
    return bot?.name || ref.botName || t('未知 Bot', 'Unknown Bot');
  });
  return (
    <span className="avatar-stack">
      <span className="sr-only">{t(`参与 Bot：${allNames.join('、')}`, `Participating bots: ${allNames.join(', ')}`)}</span>
      {visible.map(ref => {
        const bot = resolveBot(bots, ref);
        const name = bot?.name || ref.botName || t('未知 Bot', 'Unknown Bot');
        return (
          <GrokBotAvatar
            key={`${ref.deviceId}:${ref.botId}`}
            preset={asGrokAvatar(bot?.avatar)}
            botKey={`${ref.deviceId}:${ref.botId}`}
            roleName={name}
            isPrimary={bot?.isPrimary}
            offline={bot ? bot.online === false : false}
            size={22}
          />
        );
      })}
    </span>
  );
}

export function TaskBoardView({
  controller,
  bots,
  variant,
  activeTaskId,
  creatingTask,
  initialEditMode,
  onOpenCreate,
  onCloseCreate,
  onSelectTask,
  onJumpToChat,
  onOpenMobileDrawer,
}: TaskBoardViewProps) {
  const t = useText();
  const [filter, setFilter] = useState<TaskFilter>('active');

  const scopeClass = `tb-scope tasks-root${variant === 'mobile' ? ' is-mobile' : ''}`;

  const activeList = useMemo(
    () => controller.tasks.filter(item => item.status !== 'done' && item.status !== 'cancelled'),
    [controller.tasks],
  );
  const waitingList = useMemo(
    () => controller.tasks.filter(isTaskWaitingForUser),
    [controller.tasks],
  );
  const doneList = useMemo(
    () => controller.tasks.filter(item => item.status === 'done' || item.status === 'cancelled'),
    [controller.tasks],
  );

  const visibleList = filter === 'active' ? activeList : filter === 'waiting' ? waitingList : doneList;
  const activeTask = activeTaskId ? controller.tasks.find(item => item.id === activeTaskId) ?? null : null;
  const hasActiveTask = Boolean(activeTask);
  const { getTask } = controller;

  const [detailFetch, setDetailFetch] = useState<{
    taskId: string;
    getTaskRef: GlobalTasksController['getTask'];
    status: 'loading' | 'not_found' | 'error';
    errorMessage: string | null;
  } | null>(null);
  const [detailRetryTick, setDetailRetryTick] = useState(0);

  useEffect(() => {
    if (creatingTask || !activeTaskId || hasActiveTask) return;
    let cancelled = false;
    setDetailFetch({
      taskId: activeTaskId,
      getTaskRef: getTask,
      status: 'loading',
      errorMessage: null,
    });
    void getTask(activeTaskId)
      .then(found => {
        if (cancelled) return;
        if (!found) {
          setDetailFetch({
            taskId: activeTaskId,
            getTaskRef: getTask,
            status: 'not_found',
            errorMessage: null,
          });
        }
      })
      .catch(err => {
        if (cancelled) return;
        setDetailFetch({
          taskId: activeTaskId,
          getTaskRef: getTask,
          status: 'error',
          errorMessage:
            err instanceof Error && err.message ? err.message : String(err || ''),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [creatingTask, activeTaskId, hasActiveTask, getTask, detailRetryTick]);

  if (creatingTask) {
    return (
      <div className={scopeClass}>
        <TaskCreateView controller={controller} onClose={onCloseCreate} />
      </div>
    );
  }

  if (activeTaskId) {
    if (activeTask) {
      return (
        <div className={scopeClass}>
          <TaskDetailView
            key={activeTask.id}
            task={activeTask}
            controller={controller}
            bots={bots}
            initialEditMode={initialEditMode}
            onBack={() => onSelectTask(null)}
            onJumpToChat={onJumpToChat}
          />
        </div>
      );
    }
    const matchedFetch =
      detailFetch && detailFetch.taskId === activeTaskId && detailFetch.getTaskRef === getTask
        ? detailFetch
        : null;
    return (
      <div className={scopeClass}>
        <div className="tasks-scroll">
          <div className="tasks-container">
            <header className="detail-topbar">
              <Button variant="ghost" className="back-btn" leadingIcon={<ArrowLeft />} onClick={() => onSelectTask(null)}>
                {t('任务', 'Tasks')}
              </Button>
            </header>
            {matchedFetch?.status === 'not_found' ? (
              <div className="tasks-empty" role="status">{t('该任务不存在或已删除。', 'This task does not exist or has been deleted.')}</div>
            ) : matchedFetch?.status === 'error' ? (
              <InlineBanner
                tone="danger"
                compact
                role="alert"
                className="tasks-error-banner"
                title={matchedFetch.errorMessage || t('加载任务详情失败', 'Failed to load task details')}
                actions={
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => setDetailRetryTick(n => n + 1)}
                  >
                    {t('重试', 'Retry')}
                  </Button>
                }
              />
            ) : (
              <div className="tasks-empty" role="status">{t('正在加载任务详情…', 'Loading task details…')}</div>
            )}
          </div>
        </div>
      </div>
    );
  }

  const hasDraft = controller.createDraft.trim().length > 0;

  const renderRow = (task: GlobalTask) => {
    const status = getTaskStatusInfo(task, t);
    const summary = formatTaskSummary(task, t).trim();
    const showSummary = summary && summary !== task.title.trim() && summary !== status.label;
    return (
      <li key={task.id}>
        <button type="button" className="task-row" onClick={() => onSelectTask(task.id)}>
          <span className="task-row-head">
            <span className="task-row-title">{task.title}</span>
            <span className={`task-status ${status.cls}`}>
              {status.spinning && <Loader2 size={16} className="spin" aria-hidden="true" />}
              {status.label}
            </span>
          </span>
          {(showSummary || task.botRefs.length > 0) && (
            <span className="task-row-foot">
              {showSummary && <span className="task-row-summary">{summary}</span>}
              <AvatarStack botRefs={task.botRefs} bots={bots} t={t} />
            </span>
          )}
        </button>
      </li>
    );
  };

  return (
    <div className={scopeClass}>
      <div className="tasks-scroll">
        <div className="tasks-container">
          <header className="view-topbar">
            {variant === 'mobile' && onOpenMobileDrawer ? (
              <IconButton onClick={onOpenMobileDrawer} label={t('打开侧边栏', 'Open sidebar')}>
                <PanelLeft aria-hidden="true" />
              </IconButton>
            ) : null}
            <h1>{t('任务', 'Tasks')}</h1>
            <Button onClick={onOpenCreate} leadingIcon={hasDraft ? undefined : <Plus />}>
              {hasDraft ? t('继续草稿', 'Resume draft') : t('新建任务', 'New task')}
            </Button>
          </header>

          <Chips<TaskFilter>
            className="task-filters"
            aria-label={t('筛选任务', 'Filter tasks')}
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'active', label: `${t('未完成', 'Active')} ${activeList.length}` },
              { value: 'waiting', label: `${t('待你回应', 'Needs you')} ${waitingList.length}` },
              { value: 'done', label: `${t('已完成', 'Done')} ${doneList.length}` },
            ]}
          />

          {controller.error ? (
            <InlineBanner
              tone="danger"
              compact
              role="alert"
              className="tasks-error-banner"
              title={controller.error}
              actions={
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void controller.refresh()}
                >
                  {t('重试', 'Retry')}
                </Button>
              }
            />
          ) : null}

          {!controller.loaded && controller.loading && controller.tasks.length === 0 ? (
            <p className="tasks-empty" role="status">{t('正在加载任务…', 'Loading tasks…')}</p>
          ) : visibleList.length > 0 ? (
            <>
              <ul className="task-list" role="list">{visibleList.map(renderRow)}</ul>
              {controller.activeTruncated && filter !== 'done' ? (
                <p className="tasks-limit-note">
                  {t('当前进行中任务数量已达分页上限，部分较早事项未全部显示。', 'Active task list reached the pagination limit; some older tasks are not shown.')}
                </p>
              ) : null}
              {controller.historyTruncated && filter === 'done' ? (
                <p className="tasks-limit-note">
                  {t('仅显示最近 200 条已完成记录，更早任务可通过历史对话中的任务卡片打开。', 'Showing the most recent 200 completed tasks. Older tasks can be opened from task cards in chat history.')}
                </p>
              ) : null}
            </>
          ) : controller.tasks.length === 0 ? (
            <p className="tasks-empty">
              {t('还没有任务。可在这里新建，或在对话中交给 Bot。', 'No tasks yet. Create one here or ask a Bot in chat.')}
            </p>
          ) : (
            <p className="tasks-empty">{t('当前筛选下没有事项。', 'No tasks match this filter.')}</p>
          )}
        </div>
      </div>
    </div>
  );
}
