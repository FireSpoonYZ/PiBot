import { sameBrokerSession, sameBrokerTarget } from '../../../web/src/connection/identity.ts';
// 发送记录从当前档案的本机账本读取。发送、核对与取消仍绑定原记录和设备。
import { Component, createRef, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, ChevronUp, Inbox } from 'lucide-react';
import type { PendingCursor, PendingListPage, PendingRecord, PendingState } from '../../../host-core/index.js';
import type { DesktopUiIntent } from '../../../host-core/desktop-client.js';
import { Button, InlineBanner, Segmented } from '../../../web/src/components/ui';
import { CollapsibleUserBubble } from '../../../web/src/chat-enhancements/CollapsibleUserBubble';
import {
  pendingActionLabel, pendingIntentInProfile, pendingIntentLabel, pendingIntentPolicy, pendingIntentRequestId, pendingRecordLabel,
  pendingRecordPolicy, pendingViewStates, runPendingIntentAction, runPendingRecordAction,
  type PendingIntentAction, type PendingRecordAction, type PendingView,
} from '../../../web/src/connection/pendingRecords.ts';
import { useText } from '../../../web/src/ui';
import type { SendRecordsTarget } from './BotChats';
import type { DesktopIdentity, DesktopPanelApi } from './types';
import { toError } from './api';
import './PendingPanel.css';

type Cursors = Partial<Record<PendingState, PendingCursor | null>>;
type TextFn = (zh: string, en: string) => string;

export interface PendingPanelProps {
  api: DesktopPanelApi;
  identity: DesktopIdentity | null;
  transportConnected: boolean;
  target?: SendRecordsTarget;
  onClearTarget(): void;
  conversationName?: (target: SendRecordsTarget) => string | undefined;
  onOpenConversation?: (target: SendRecordsTarget) => void;
}

interface InnerProps extends PendingPanelProps {
  t: TextFn;
}

interface State {
  view: PendingView;
  items: PendingRecord[];
  cursors: Cursors;
  focused: PendingRecord | null | undefined;
  intents: DesktopUiIntent[];
  error: string | null;
  notice: string | null;
  loading: boolean;
  busyId: string | null;
  receiptsOpen: boolean;
}

function intentLabel(method: DesktopUiIntent['method'], t: TextFn): string {
  switch (method) {
    case 'createBot': return t('创建 Bot', 'Create bot');
    case 'createScope': return t('创建群聊', 'Create group');
    case 'updateScope': return t('更新群聊', 'Update group');
    case 'deleteScope': return t('解散群聊', 'Dissolve group');
  }
}

function recordTarget(item: PendingRecord): SendRecordsTarget {
  return item.kind === 'primary'
    ? { deviceId: item.targetDeviceId, recordId: item.id, botId: item.botId }
    : { deviceId: item.targetDeviceId, recordId: item.id, scopeId: item.scopeId };
}

function TechDetails({ rows, raw, t }: { rows: string[]; raw?: unknown; t: TextFn }) {
  if (rows.length === 0 && raw == null) return null;
  return (
    <details className="pending-tech">
      <summary>
        <ChevronRight size={13} className="pending-tech-chevron" aria-hidden="true" />
        <span>{t('技术详情', 'Technical details')}</span>
      </summary>
      <div className="pending-tech-body">
        {rows.map((row, index) => (
          <span key={`${index}:${row}`} className="pending-mono">
            {row}
          </span>
        ))}
        {raw != null && (
          <div className="pending-raw-block">
            <span className="pending-raw-label">{t('原始回执', 'Raw receipt')}</span>
            <pre className="pending-raw-content">{JSON.stringify(raw, null, 2)}</pre>
          </div>
        )}
      </div>
    </details>
  );
}

function RecordRow({
  title,
  status,
  statusClass,
  statusRole,
  createdAt,
  preview,
  action,
  extraActions,
  details,
  raw,
  t,
}: {
  title: string;
  status: string;
  statusClass: string;
  statusRole: 'alert' | 'status';
  createdAt?: string;
  preview?: string;
  action?: ReactNode;
  extraActions?: ReactNode;
  details: string[];
  raw?: unknown;
  t: TextFn;
}) {
  const created = createdAt ? new Date(createdAt) : null;
  const hasActions = Boolean(action || extraActions);
  return (
    <article className="pending-record" aria-label={title}>
      <div className="pending-record-head">
        <strong className="pending-record-title">{title}</strong>
        {created && !Number.isNaN(created.getTime()) && (
          <time className="pending-record-time tabular-nums" dateTime={createdAt}>
            {created.toLocaleString()}
          </time>
        )}
      </div>
      {preview && (
        <CollapsibleUserBubble text={preview} maxLines={4} maxChars={240} collapsedMaxHeight={96}>
          <p className="pending-text">{preview}</p>
        </CollapsibleUserBubble>
      )}
      <div className="pending-record-foot">
        <span className={'pending-record-status ' + statusClass} role={statusRole}>
          {status}
        </span>
        {hasActions && (
          <div className="pending-record-actions">
            {extraActions}
            {action}
          </div>
        )}
      </div>
      <TechDetails rows={details} raw={raw} t={t} />
    </article>
  );
}

class PendingPanelInner extends Component<InnerProps, State> {
  state: State = {
    view: 'attention',
    items: [],
    cursors: {},
    focused: undefined,
    intents: [],
    error: null,
    notice: null,
    loading: true,
    busyId: null,
    receiptsOpen: false,
  };

  private unsub?: () => void;
  private unsubPending?: () => void;
  private mounted = false;
  private inFlight = false;
  private identityEpoch = 0;
  private loadEpoch = 0;
  private focusEpoch = 0;
  private loadedPages = 1;
  private bodyRef = createRef<HTMLDivElement>();

  private isCurrent(api: DesktopPanelApi, identity: DesktopIdentity, epoch: number): boolean {
    return this.mounted && this.props.api === api && this.identityEpoch === epoch && sameBrokerTarget(this.props.identity, identity) &&
      sameBrokerSession(api.identity, identity);
  }

  componentDidMount(): void {
    this.mounted = true;
    const readIntents = () => {
      if (this.mounted) this.setState({ intents: this.props.api.snapshot?.state.intents ?? [] });
    };
    this.unsub = this.props.api.subscribe(readIntents);
    this.unsubPending = this.props.api.subscribePending(() => {
      if (!this.mounted || this.inFlight) return;
      void this.load(false, this.loadedPages);
      void this.loadFocused();
    });
    readIntents();
    void this.load();
    void this.loadFocused();
  }

  componentWillUnmount(): void {
    this.mounted = false;
    this.unsub?.();
    this.unsubPending?.();
  }

  componentDidUpdate(prev: InnerProps): void {
    const a = prev.identity;
    const b = this.props.identity;
    const sameDevice = a?.profileId === b?.profileId && a?.kind === b?.kind && a?.targetDeviceId === b?.targetDeviceId;
    if (!sameDevice || prev.target !== this.props.target) {
      this.identityEpoch += 1;
      this.loadedPages = 1;
      this.setState(
        { view: 'attention', items: [], cursors: {}, focused: undefined, error: null, notice: null, receiptsOpen: false },
        () => {
          void this.load();
          void this.loadFocused();
        },
      );
    } else if (a?.generation !== b?.generation || (!prev.transportConnected && this.props.transportConnected)) {
      // 同一账本换代时保留已加载页和视口，旧代回执仍作废。
      if (a?.generation !== b?.generation) {
        this.identityEpoch += 1;
        this.setState({ notice: null, error: null });
      }
      void this.load(false, this.loadedPages);
      void this.loadFocused();
    }
  }

  private async load(more = false, pages = 1): Promise<void> {
    const { identity, api } = this.props;
    if (!identity) return;
    const epoch = this.identityEpoch;
    const loadEpoch = ++this.loadEpoch;
    const { view, cursors } = this.state;
    const current = () => this.isCurrent(api, identity, epoch) && loadEpoch === this.loadEpoch && this.state.view === view;
    this.setState({ loading: true, error: null });
    try {
      const batches = await Promise.all(pendingViewStates[view].map(async (state) => {
        const items: PendingRecord[] = [];
        let cursor = more ? cursors[state] ?? null : null;
        for (let i = 0; i < pages; i += 1) {
          if (more && !cursor) break;
          const page: PendingListPage = await api.pending(identity, 'pending_list', { options: { state, limit: 50, cursor } });
          if (!current()) return null;
          items.push(...page.items);
          cursor = page.nextCursor;
          if (!cursor) break;
        }
        return { state, items, cursor };
      }));
      if (!current()) return;
      const nextCursors: Cursors = {};
      const incoming: PendingRecord[] = [];
      for (const batch of batches) {
        if (!batch) continue;
        nextCursors[batch.state] = batch.cursor;
        incoming.push(...batch.items);
      }
      this.loadedPages = more ? this.loadedPages + 1 : pages;
      this.setState((state) => {
        const merged = new Map((more ? state.items : []).map((item) => [item.id, item]));
        for (const item of incoming) merged.set(item.id, item);
        return {
          items: Array.from(merged.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
          cursors: nextCursors,
        };
      });
    } catch (error) {
      if (current()) this.setState({ error: toError(error).message });
    } finally {
      if (current()) this.setState({ loading: false });
    }
  }

  private async loadFocused(): Promise<void> {
    const { api, identity, target } = this.props;
    if (!identity || !target?.recordId) return;
    if (target.deviceId !== identity.targetDeviceId) {
      this.setState({ focused: null });
      return;
    }
    const epoch = this.identityEpoch;
    const read = ++this.focusEpoch;
    const current = () => this.isCurrent(api, identity, epoch) && read === this.focusEpoch && this.props.target === target;
    try {
      const item = await api.pending(identity, 'pending_get', { id: target.recordId });
      if (current()) this.setState({ focused: item && this.matchesConversation(item) ? item : null });
    } catch (error) {
      if (current()) this.setState({ focused: null, error: toError(error).message });
    }
  }

  private matchesConversation(item: PendingRecord): boolean {
    const target = this.props.target;
    if (item.targetDeviceId !== this.props.identity?.targetDeviceId || (target && target.deviceId !== item.targetDeviceId)) return false;
    if (target?.botId) return item.kind === 'primary' && item.botId === target.botId;
    if (target?.scopeId) return item.kind === 'room' && item.scopeId === target.scopeId;
    return true;
  }

  private applyRecord(item: PendingRecord): void {
    if (this.props.target?.recordId === item.id) this.focusEpoch += 1;
    this.setState((state) => ({
      items: state.items.map((old) => old.id === item.id ? item : old),
      focused: this.props.target?.recordId === item.id ? item : state.focused,
      notice: pendingRecordLabel(item, this.props.t),
    }));
  }

  private async run(identity: DesktopIdentity, item: PendingRecord, op: PendingRecordAction): Promise<void> {
    const { api, t } = this.props;
    const epoch = this.identityEpoch;
    const current = () => this.isCurrent(api, identity, epoch);
    const ready = () => current() && (op === 'pending_cancel' || this.props.transportConnected);
    if (this.inFlight || !ready()) return;
    this.inFlight = true;
    let refresh = true;
    this.setState({ busyId: item.id, error: null, notice: null });
    try {
      const updated = await runPendingRecordAction(api, identity, item, op, ready);
      if (!current()) return;
      if (updated) this.applyRecord(updated);
      else if (updated === null) {
        this.setState({ notice: t('该记录已不可用。', 'This record is no longer available.') });
        if (this.props.target?.recordId === item.id) {
          this.focusEpoch += 1;
          this.setState({ focused: null });
        }
      }
    } catch (error) {
      if (current()) {
        refresh = false;
        this.setState({ error: toError(error).message });
      }
    } finally {
      this.inFlight = false;
      if (this.mounted) this.setState({ busyId: null });
      if (current() && refresh) void this.load(false, this.loadedPages);
    }
  }

  private matchesIntent(intent: DesktopUiIntent, identity: DesktopIdentity): boolean {
    const { target } = this.props;
    return pendingIntentInProfile(intent, identity) && intent.targetDeviceId === identity.targetDeviceId &&
      pendingIntentPolicy(intent, this.state.intents).view === this.state.view && (!target || target.deviceId === intent.targetDeviceId) &&
      !target?.botId && (!target?.scopeId || ('scopeId' in intent.params && intent.params.scopeId === target.scopeId));
  }

  private async runIntent(identity: DesktopIdentity, intent: DesktopUiIntent, action: PendingIntentAction): Promise<void> {
    const { api, t } = this.props;
    const epoch = this.identityEpoch;
    const current = () => this.isCurrent(api, identity, epoch);
    const visible = (row: DesktopUiIntent) => current() && this.matchesIntent(row, identity) &&
      (this.state.view !== 'history' || this.state.receiptsOpen) && (action !== 'confirm' || this.props.transportConnected);
    if (this.inFlight || !visible(intent)) return;
    this.inFlight = true;
    this.setState({ busyId: intent.id, error: null, notice: null });
    try {
      const result = await runPendingIntentAction(api, identity, intent, action, visible);
      if (current() && (result === 'confirmed' || result === 'not-found')) {
        this.setState({ notice: result === 'confirmed'
          ? t('已找到创建结果。', 'Creation result confirmed.')
          : t('暂时无法确认创建结果。', 'Could not confirm creation result yet.') });
      }
    } catch (error) {
      if (current()) this.setState({ error: toError(error).message });
    } finally {
      this.inFlight = false;
      if (this.mounted) this.setState({ busyId: null });
    }
  }

  private renderItem(item: PendingRecord, identity: DesktopIdentity): ReactNode {
    const { conversationName, onOpenConversation, transportConnected, t } = this.props;
    const target = recordTarget(item);
    const name = conversationName?.(target);
    const busy = this.state.busyId !== null;
    const { status, primary, canCancel } = pendingRecordPolicy(item);
    const canOpen = Boolean(name && onOpenConversation);
    const action = primary ? (
      <button
        type="button"
        className="primary-button pending-primary-action"
        onClick={() => void this.run(identity, item, primary)}
        disabled={busy || !transportConnected}
      >
        {pendingActionLabel(primary, item, t)}
      </button>
    ) : undefined;
    const attachmentCount = item.kind === 'primary' ? (item.attachments?.length ?? 0) : 0;
    return (
      <RecordRow
        key={'message:' + item.id}
        title={name ?? (item.kind === 'primary' ? t('Bot 对话', 'Bot chat') : t('群聊', 'Group chat'))}
        status={pendingRecordLabel(item, t)}
        statusClass={'pending-state-' + status}
        statusRole={status === 'rejected' ? 'alert' : 'status'}
        createdAt={item.createdAt}
        preview={
          item.text ||
          (attachmentCount > 0
            ? t(`${attachmentCount} 张图片`, attachmentCount === 1 ? '1 image' : `${attachmentCount} images`)
            : undefined)
        }
        action={action}
        extraActions={(canCancel || canOpen) ? (
          <>
            {canCancel && (
              <button
                type="button"
                className="secondary-button pending-secondary-action"
                onClick={() => void this.run(identity, item, 'pending_cancel')}
                disabled={busy}
              >
                {t('取消发送', 'Cancel send')}
              </button>
            )}
            {canOpen && (
              <button
                type="button"
                className="quiet-button pending-secondary-action"
                onClick={() => onOpenConversation?.(target)}
              >
                {t('打开对话', 'Open chat')}
              </button>
            )}
          </>
        ) : undefined}
        details={[
          t('目标设备 ', 'Target device ') + item.targetDeviceId,
          item.kind === 'primary' ? 'Bot ' + item.botId : t('群聊 ', 'Group ') + item.scopeId,
          item.kind === 'primary' ? 'requestId ' + item.requestId : 'messageId ' + item.messageId,
          ...(item.lastError ? [item.lastError.code + ' · ' + item.lastError.outcome] : []),
        ]}
        raw={item.receipt}
        t={t}
      />
    );
  }

  private renderIntent(intent: DesktopUiIntent, identity: DesktopIdentity): ReactNode {
    const { conversationName, onOpenConversation, transportConnected, t } = this.props;
    const params = intent.params as { role?: string; scopeId?: string };
    const target = params.scopeId ? { deviceId: intent.targetDeviceId, scopeId: params.scopeId } : undefined;
    const name = target && conversationName?.(target);
    const { status, action } = pendingIntentPolicy(intent, this.state.intents);
    const canOpen = Boolean(target && name && onOpenConversation);
    const subject = params.role || name;
    return (
      <RecordRow
        key={'intent:' + intent.id}
        title={intentLabel(intent.method, t) + (subject ? ' · ' + subject : '')}
        status={pendingIntentLabel(status, t)}
        statusClass={status === 'failed' ? 'pending-state-rejected' : 'pending-outcome-' + status}
        statusRole={status === 'failed' || status === 'not-sent' ? 'alert' : 'status'}
        action={(action === 'confirm' || action === 'confirm-group') && (
          <button
            type="button"
            className="primary-button pending-primary-action"
            onClick={() => void this.runIntent(identity, intent, action)}
            disabled={!!this.state.busyId || (action === 'confirm' && !transportConnected)}
          >
            {action === 'confirm-group' ? t('用建群回执确认', 'Confirm from group receipt') : t('检查是否完成', 'Check if done')}
          </button>
        )}
        extraActions={(canOpen || action === 'remove') ? (
          <>
            {target && canOpen && (
              <button
                type="button"
                className="quiet-button pending-secondary-action"
                onClick={() => onOpenConversation?.(target)}
              >
                {t('打开群聊', 'Open group')}
              </button>
            )}
            {action === 'remove' && (
              <button
                type="button"
                className="secondary-button pending-secondary-action"
                onClick={() => void this.runIntent(identity, intent, 'remove')}
                disabled={!!this.state.busyId}
              >
                {t('删除记录', 'Remove record')}
              </button>
            )}
          </>
        ) : undefined}
        details={[
          t('目标设备 ', 'Target device ') + intent.targetDeviceId,
          'requestId ' + pendingIntentRequestId(intent),
          ...(intent.error ? [intent.error.code + ' · ' + intent.error.outcome] : []),
        ]}
        raw={intent.result}
        t={t}
      />
    );
  }

  private switchView(view: PendingView): void {
    if (view === this.state.view) return;
    this.loadedPages = 1;
    if (this.bodyRef.current) this.bodyRef.current.scrollTop = 0;
    this.setState(
      { view, items: [], cursors: {}, error: null, notice: null, loading: true, receiptsOpen: false },
      () => void this.load(),
    );
  }

  render(): ReactNode {
    const { identity, transportConnected, target, conversationName, onClearTarget, t } = this.props;
    const { view, loading, error, notice, focused, cursors, receiptsOpen } = this.state;
    if (!identity || !sameBrokerSession(this.props.api.identity, identity)) {
      return (
        <div className="pending-empty-state">
          <Inbox size={26} aria-hidden="true" />
          <p>{t('连接设备后查看发送记录。', 'Connect to a device to view send records.')}</p>
        </div>
      );
    }
    const items = this.state.items.filter((item) =>
      item.id !== focused?.id && pendingViewStates[view].includes(item.state) && this.matchesConversation(item),
    );
    const intents = this.state.intents.filter(intent => this.matchesIntent(intent, identity));
    const hasMore = Object.values(cursors).some(Boolean);
    const showingHistory = view === 'history';
    const noRecords = !items.length && !intents.length && !target?.recordId;
    return (
      <div className="pending-panel">
        <header className="pending-panel-head">
          <div className="pending-panel-heading">
            <div className="pending-panel-title-group">
              <h3>{t('发送记录', 'Send records')}</h3>
              {target && (
                <div className="pending-context">
                  <span className="pending-context-name">
                    {conversationName?.(target) ?? (target.scopeId ? t('当前群聊', 'Current group') : t('当前会话', 'Current chat'))}
                  </span>
                  <button type="button" className="pending-context-link" onClick={onClearTarget}>
                    {t('查看设备全部记录', 'Show all on device')}
                  </button>
                </div>
              )}
            </div>
            <Segmented<PendingView>
              aria-label={t('发送记录筛选', 'Filter send records')}
              value={view}
              onChange={(next) => this.switchView(next)}
              options={[
                { value: 'attention', label: t('待处理', 'Pending') },
                { value: 'history', label: t('历史记录', 'History') },
              ]}
            />
          </div>
        </header>
        <div className="chat-pane pending-panel-body" ref={this.bodyRef}>
          {!transportConnected && (
            <InlineBanner
              tone="attention"
              role="status"
              compact
              title={t('设备未连接', 'Device disconnected')}
              detail={t('可查看或取消待发消息。重新连接后可发送和核对。', 'You can view or cancel queued messages. Reconnect to send or verify them.')}
            />
          )}
          {notice && (
            <InlineBanner
              tone="info"
              role="status"
              compact
              title={notice}
              onDismiss={() => this.setState({ notice: null })}
            />
          )}
          {error && (
            <InlineBanner
              tone="danger"
              role="alert"
              title={t('操作暂未完成', 'Action could not be completed')}
              detail={error}
              actions={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    void this.load(false, this.loadedPages);
                    void this.loadFocused();
                  }}
                >
                  {t('重新加载记录', 'Reload records')}
                </Button>
              }
            />
          )}
          {target?.recordId && (
            <section className="pending-focused" aria-label={t('指定记录', 'Focused record')}>
              <h4>{t('指定记录', 'Focused record')}</h4>
              {focused && focused.id === target.recordId && this.matchesConversation(focused) ? (
                this.renderItem(focused, identity)
              ) : (
                <p className="pending-focused-empty">
                  {focused === null ? t('找不到这条记录。', 'This record could not be found.') : t('正在读取记录…', 'Loading record…')}
                </p>
              )}
            </section>
          )}
          <section
            className="pending-records"
            aria-label={showingHistory ? t('历史记录', 'History') : t('待处理记录', 'Pending records')}
            aria-busy={loading}
          >
            {items.map((item) => this.renderItem(item, identity))}
            {!showingHistory && intents.map((intent) => this.renderIntent(intent, identity))}
          </section>
          {noRecords && !error && (
            <div className="pending-empty-state" role="status">
              <Inbox size={26} aria-hidden="true" />
              <h4>
                {loading
                  ? t('正在读取记录…', 'Loading records…')
                  : hasMore
                    ? t('本页没有匹配的记录，可继续加载。', 'No matches on this page. Load more to keep looking.')
                    : showingHistory
                      ? t('暂无历史记录', 'No history yet')
                      : t('没有待处理的记录', 'No pending records')}
              </h4>
              {!loading && !hasMore && !showingHistory && transportConnected && (
                <p>{t('未发送或待确认的消息会显示在这里。', 'Unsent and unconfirmed messages appear here.')}</p>
              )}
            </div>
          )}
          {hasMore && (
            <button
              type="button"
              className="secondary-button pending-load-more"
              onClick={() => void this.load(true)}
              disabled={loading || !!this.state.busyId}
            >
              {t('加载更多', 'Load more')}
            </button>
          )}
          {showingHistory && intents.length > 0 && (
            <section className="pending-receipts">
              <button
                type="button"
                className="pending-receipts-toggle tabular-nums"
                aria-expanded={receiptsOpen}
                onClick={() => this.setState((state) => ({ receiptsOpen: !state.receiptsOpen }))}
              >
                {receiptsOpen ? <ChevronUp size={15} aria-hidden="true" /> : <ChevronDown size={15} aria-hidden="true" />}
                <span>{t(`操作回执（${intents.length}）`, `Operation receipts (${intents.length})`)}</span>
              </button>
              {receiptsOpen && (
                <div className="pending-records">
                  {intents.map((intent) => this.renderIntent(intent, identity))}
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    );
  }
}

export function PendingPanel(props: PendingPanelProps): ReactNode {
  const t = useText();
  return <PendingPanelInner {...props} t={t} />;
}
