import { useId } from 'react';
import { ArrowLeft, Check, ChevronDown, Pencil, Search, X } from 'lucide-react';
import type { CenterModelPicker } from '../../../host-core/desktop-client.js';
import type { DevicesDirectoryItem, MessageMember } from '../../../host-core/index.js';
import type { BotPresetItem } from '../botPresets';
import { GrokBotAvatar, resolveBotAvatarPreset, type GrokAvatarPreset } from '../GrokBotAvatar';
import { botAvatarKey } from '../botAvatarSync';
import { ErrorNotice, useText } from '../ui';
import { BotPresetPicker } from '../bot-settings/BotPresetPicker';
import { LabelStack, ReservedSlot } from '../layout';
import {
  PlatformLogoIcon,
  type GroupCreateAttempt,
  type UnifiedBotItem,
} from '../hub/shared';
import { Button, InlineBanner, Switch } from '../components/ui';
import type { ActionController, CreateBotAttempt } from './types';

export interface CreateBotScreenProps {
  mustCreatePrimaryBot: boolean;
  editMakePrimary: boolean;
  onChangeMakePrimary(checked: boolean): void;
  editName: string;
  onChangeName(next: string): void;
  editSubtitle: string;
  onChangeSubtitle(next: string): void;
  editCwd: string;
  onChangeCwd(next: string): void;
  editTargetHost: string;
  onChangeTargetHost(next: string): void;
  editAvatarPreset: GrokAvatarPreset;
  editModelRef: string;
  onChangeModelRef(next: string): void;
  createAttempt: CreateBotAttempt | null;
  offlineCreateTargets?: readonly string[];
  onReconcileCreateAttempt(): void;
  onClearCreateAttempt(): void;
  hasRemoteConfigured: boolean;
  localDeviceId?: string | null;
  remoteDevices: DevicesDirectoryItem[];
  remoteConnected: boolean;
  createModelPicker: CenterModelPicker | null;
  createModelLoading: boolean;
  botPresets?: BotPresetItem[];
  selectedPresetId?: string | null;
  onSelectPreset(preset: BotPresetItem | null): void;
  action: ActionController;
  onBack(): void;
  onSave(): void;
  onOpenAvatarPicker(preset: GrokAvatarPreset): void;
}

export function CreateBotScreen({
  mustCreatePrimaryBot,
  editMakePrimary,
  onChangeMakePrimary,
  editName,
  onChangeName,
  editSubtitle,
  onChangeSubtitle,
  editCwd,
  onChangeCwd,
  editTargetHost,
  onChangeTargetHost,
  editAvatarPreset,
  editModelRef,
  onChangeModelRef,
  createAttempt,
  offlineCreateTargets = [],
  onReconcileCreateAttempt,
  onClearCreateAttempt,
  hasRemoteConfigured,
  localDeviceId,
  remoteDevices,
  remoteConnected,
  createModelPicker,
  createModelLoading,
  botPresets = [],
  selectedPresetId = null,
  onSelectPreset,
  action,
  onBack,
  onSave,
  onOpenAvatarPicker,
}: CreateBotScreenProps) {
  const t = useText();
  const createNameId = useId();
  const createHostId = useId();
  const primaryLabel = t('设为这台设备的主 Bot', 'Make primary on this device');
  const selectedPreset = botPresets.find(item => item.id === selectedPresetId) ?? null;
  function modelSummary(selectedRef = '') {
    const modelRef = selectedRef || createModelPicker?.defaultModel;
    const model = createModelPicker?.models.find(item => item.modelRef === modelRef);
    if (!remoteConnected) return t('未连接中心，创建后可在资料页选模型', 'Connect in the bot profile to choose a model');
    if (createModelLoading) return t('模型加载中…', 'Loading models…');
    if (!createModelPicker) return t('模型列表暂不可用', 'Model list unavailable');
    if (!model) return modelRef
      ? t(`模型不可用：${modelRef}`, `Model unavailable: ${modelRef}`)
      : t('未设默认模型，请在中心「模型」页配置', 'Set a default under Center → Models');
    const name = model.name || model.modelRef;
    return selectedRef ? name : t(`跟随默认：${name}`, `Default: ${name}`);
  }

  return (
    <main className="grok-subpage grok-page-enter bot-create-screen">
      <header className="grok-subpage-topbar">
        {mustCreatePrimaryBot ? (
          <span className="bot-profile-topbar-spacer" />
        ) : (
          <button
            type="button"
            className="grok-floating-circle-btn"
            aria-label={t('返回', 'Back')}
            onClick={onBack}
          >
            <ArrowLeft size={20} />
          </button>
        )}
        <h2 className="grok-subpage-header-title">
          {mustCreatePrimaryBot || editMakePrimary
            ? t('创建主 Bot', 'Primary bot')
            : t('新建 Bot', 'New Bot')}
        </h2>
        <button
          type="button"
          className="grok-done-pill-btn"
          disabled={action.busy || Boolean(createAttempt) || !editName.trim() ||
            (editTargetHost !== 'local' && !mustCreatePrimaryBot && (!remoteConnected || !remoteDevices.some(d => d.deviceId === editTargetHost && d.online)))}
          onClick={onSave}
        >
          <LabelStack
            active={action.busy ? t('创建中…', 'Creating…') : t('创建', 'Create')}
            labels={[t('创建中…', 'Creating…'), t('创建', 'Create')]}
          />
        </button>
      </header>

      <div className="grok-subpage-scroll">
        {createAttempt && !action.busy && (
          <div className="grok-field-section">
            <section className="grok-card-group grok-pending-freeze-card">
              <div className="grok-pending-freeze-head">
                <span className="grok-pending-freeze-badge">{createAttempt.createdBotId ? t('Bot 已创建', 'Bot created') : t('创建回执未确认', 'Creation Unconfirmed')}</span>
                <code className="grok-pending-freeze-id">{createAttempt.requestId.slice(0, 12)}</code>
              </div>
              <p className="grok-pending-freeze-desc">
                {createAttempt.createdBotId ? t('部分配置尚未确认，请到 Bot 设置中核对。不会重复创建。', 'Some settings are unconfirmed. Check Bot settings; the bot will not be created again.')
                  : t('上次可能已经创建成功，请先核对。', 'This bot may already exist. Check before creating again.')}
              </p>
              <div className="grok-pending-freeze-actions">
                {!createAttempt.createdBotId && <button
                  type="button"
                  className="grok-done-pill-btn"
                  disabled={createAttempt.target !== 'local' && (!remoteConnected || !remoteDevices.some(d => d.deviceId === createAttempt.target && d.online))}
                  onClick={onReconcileCreateAttempt}
                >
                  {t('核对结果', 'Check result')}
                </button>}
                <button
                  type="button"
                  className="hub-outline-btn"
                  onClick={onClearCreateAttempt}
                >
                  {createAttempt.createdBotId ? t('知道了', 'Acknowledge') : t('放弃本次（不撤销创建）', 'Discard (does not cancel creation)')}
                </button>
              </div>
            </section>
          </div>
        )}
        <section className="grok-profile-hero compact">
          <button
            type="button"
            className="grok-edit-avatar-wrap"
            onClick={() => onOpenAvatarPicker(editAvatarPreset)}
            aria-label={t('选择头像', 'Choose avatar')}
          >
            <GrokBotAvatar preset={editAvatarPreset} size={104} />
            <span className="grok-avatar-pencil-badge">
              <Pencil size={16} />
            </span>
          </button>
        </section>

        {mustCreatePrimaryBot && !createAttempt && (
          <p className="grok-card-footnote create-primary-note">
            {t('本机需要一个主 Bot，名称以后可以改。', 'This device needs a primary bot. You can rename it later.')}
          </p>
        )}
        <div className="grok-field-section">
          <label className="grok-section-label" htmlFor={createNameId}>{t('名称', 'Name')}</label>
          <div className="grok-card-group">
            <input
              id={createNameId}
              className="grok-card-input"
              value={editName}
              onChange={e => onChangeName(e.target.value)}
              placeholder={t('输入 Bot 名称', 'Enter Bot name')}
            />
          </div>
        </div>

        {!mustCreatePrimaryBot && (
          <div className="grok-card-group">
            {hasRemoteConfigured && (
              <div className="grok-card-row no-active">
                <label className="grok-row-label" htmlFor={createHostId}>{t('运行设备', 'Device')}</label>
                <select
                  id={createHostId}
                  className="grok-inline-select"
                  value={editTargetHost}
                  onChange={e => onChangeTargetHost(e.target.value)}
                  disabled={action.busy}
                >
                  <option value="local">{t('本机', 'Local')}</option>
                  {remoteDevices.filter(device => device.deviceId !== localDeviceId).map(device => (
                    <option key={device.deviceId} value={device.deviceId} disabled={!device.online && !offlineCreateTargets.includes(device.deviceId)}>
                      {device.displayName || device.deviceId}{device.platform ? ` · ${device.platform}` : ''}{device.online ? '' : t(' · 离线', ' · Offline')}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="grok-card-row no-active">
              <span className="grok-row-label">{primaryLabel}</span>
              <Switch
                checked={editMakePrimary}
                onCheckedChange={onChangeMakePrimary}
                aria-label={primaryLabel}
              />
            </div>
          </div>
        )}

        {botPresets.length > 0 && (
          <BotPresetPicker
            presets={botPresets}
            selected={selectedPreset}
            disabled={action.busy || Boolean(createAttempt)}
            onSelect={onSelectPreset}
          />
        )}

        <details className="bot-create-options">
          <summary>
            {t('标题、工作目录与模型', 'Subtitle, workspace & model')}
            <ChevronDown size={16} aria-hidden="true" />
          </summary>
          <div className="grok-card-group">
            <label className="grok-card-row no-active">
              <span className="grok-row-label">{t('标题', 'Subtitle')}</span>
              <input
                className="grok-card-input"
                value={editSubtitle}
                onChange={e => onChangeSubtitle(e.target.value)}
                placeholder={t('描述 Bot 的用途', 'Describe this bot')}
              />
            </label>
            <label className="grok-card-row no-active">
              <span className="grok-row-label">{t('工作目录', 'Workspace')}</span>
              <input
                className="grok-card-input"
                value={editCwd}
                onChange={e => onChangeCwd(e.target.value)}
                placeholder={t('目标设备上的绝对路径', 'Absolute path on device')}
              />
            </label>
            {remoteConnected && createModelPicker ? (
              <label className="grok-card-row no-active">
                <span className="grok-row-label">{t('模型', 'Model')}</span>
                <select className="grok-inline-select" value={editModelRef} onChange={e => onChangeModelRef(e.target.value)}>
                  <option value="">{modelSummary()}</option>
                  {editModelRef && !createModelPicker.models.some(model => model.modelRef === editModelRef) && (
                    <option disabled value={editModelRef}>{modelSummary(editModelRef)}</option>
                  )}
                  {createModelPicker.models.map(model => (
                    <option key={model.modelRef} value={model.modelRef}>{model.name || model.modelRef}</option>
                  ))}
                </select>
              </label>
            ) : <p className="grok-card-row no-active">{modelSummary()}</p>}
          </div>
        </details>
        <p className="grok-card-footnote create-settings-summary">
          {[modelSummary(editModelRef), editCwd.trim() || t('默认工作区', 'Default workspace'), editSubtitle.trim()].filter(Boolean).join(' · ')}
        </p>

        <ReservedSlot minHeight={52} align="start">
          <ErrorNotice error={action.error} stale={action.errorStale} onDismiss={() => action.setError('')} />
        </ReservedSlot>
      </div>
    </main>
  );
}

export interface CreateGroupScreenProps {
  allBotItems: UnifiedBotItem[];
  groupTitle: string;
  onChangeGroupTitle(next: string): void;
  groupMembers: MessageMember[];
  groupSearchQuery: string;
  onChangeGroupSearchQuery(next: string): void;
  groupCreating: boolean;
  groupCreateError: string;
  onDismissGroupCreateError(): void;
  groupCreateAttempt: GroupCreateAttempt | null;
  onDiscardGroupCreateAttempt(): void;
  onToggleGroupMember(bot: { deviceId: string; botId: string }): void;
  botIsOffline(bot: UnifiedBotItem): boolean;
  onBack(): void;
  onCreateGroup(): void;
  onOpenCreateBot(): void;
}

export function CreateGroupScreen({
  allBotItems,
  groupTitle,
  onChangeGroupTitle,
  groupMembers,
  groupSearchQuery,
  onChangeGroupSearchQuery,
  groupCreating,
  groupCreateError,
  onDismissGroupCreateError,
  groupCreateAttempt,
  onDiscardGroupCreateAttempt,
  onToggleGroupMember,
  botIsOffline,
  onBack,
  onCreateGroup,
  onOpenCreateBot,
}: CreateGroupScreenProps) {
  const t = useText();
  const groupTitleId = useId();
  const unarchivedCandidates = allBotItems.filter(item => !item.archivedAt);
  const q = groupSearchQuery.trim().toLowerCase();
  const filteredCandidates = q
    ? unarchivedCandidates.filter(
        item =>
          item.role.toLowerCase().includes(q) ||
          item.hostLabel.toLowerCase().includes(q) ||
          (item.description ?? '').toLowerCase().includes(q),
      )
    : unarchivedCandidates;
  const activeMembers = groupCreateAttempt ? groupCreateAttempt.members : groupMembers;
  const canSubmit = groupCreateAttempt
    ? !groupCreating
    : !groupCreating && activeMembers.length >= 2 && activeMembers.length <= 64 && [...groupTitle.trim()].length <= 120;

  const createGroupIdleLabel = groupCreateAttempt
    ? t('按原请求重试', 'Retry')
    : activeMembers.length >= 2
      ? t(`创建 (${activeMembers.length})`, `Create (${activeMembers.length})`)
      : t('创建', 'Create');
  const createGroupBusyLabel = t('创建中…', 'Creating…');
  const createGroupActiveLabel = groupCreating ? createGroupBusyLabel : createGroupIdleLabel;

  return (
    <main className="grok-subpage grok-page-enter" aria-label={t('创建群聊', 'Create Group Chat')}>
      <header className="grok-subpage-topbar">
        <button
          type="button"
          className="grok-floating-circle-btn"
          aria-label={t('返回', 'Back')}
          disabled={groupCreating}
          onClick={onBack}
        >
          <ArrowLeft size={20} />
        </button>
        <h2 className="grok-subpage-header-title">{t('创建群聊', 'Create Group Chat')}</h2>
        <button
          type="button"
          className="grok-done-pill-btn"
          disabled={!canSubmit}
          onClick={onCreateGroup}
        >
          <LabelStack
            active={createGroupActiveLabel}
            labels={[createGroupBusyLabel, createGroupIdleLabel, t('创建', 'Create'), t('按原请求重试', 'Retry')]}
          />
        </button>
      </header>

      <div className="grok-subpage-scroll">
        {groupCreateAttempt && !groupCreating && (
          <div className="grok-field-section">
            <InlineBanner
              tone="attention"
              title={t('上次创建请求待确认', 'Previous create request unconfirmed')}
              detail={t('已冻结原请求 ID 与成员列表，点击右上角「按原请求重试」不会重复建群。', 'Original request ID and members are frozen so retrying will not duplicate the group.')}
              actions={
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={groupCreating}
                  onClick={onDiscardGroupCreateAttempt}
                >
                  {t('放弃冻结并重新编辑', 'Discard & edit again')}
                </Button>
              }
            />
          </div>
        )}

        <div className="grok-field-section">
          <label className="grok-section-label" htmlFor={groupTitleId}>{t('群名称（选填）', 'Group Name (Optional)')}</label>
          <div className="grok-card-group">
            <input
              id={groupTitleId}
              className="grok-card-input"
              value={groupCreateAttempt ? groupCreateAttempt.title ?? '' : groupTitle}
              onChange={e => onChangeGroupTitle(e.target.value)}
              maxLength={120}
              disabled={groupCreating || Boolean(groupCreateAttempt)}
              placeholder={t('留空则按成员名称自动生成', 'Leave blank to use member names')}
            />
          </div>
        </div>

        <div className="grok-field-section">
          <h3 className="grok-section-label">
            {t(`选择成员（已选 ${activeMembers.length} 位，至少 2 位）`,
              `Select Members (${activeMembers.length} selected, min 2)`)}
          </h3>

          {activeMembers.length > 0 && (
            <div className="group-create-chips">
              {activeMembers.map(member => {
                const matched = allBotItems.find(
                  item => item.deviceId === member.deviceId && item.botId === member.botId,
                );
                const label = matched?.role || member.botId;
                return (
                  <button
                    key={`${member.deviceId}:${member.botId}`}
                    type="button"
                    className="group-create-chip"
                    disabled={groupCreating || Boolean(groupCreateAttempt)}
                    onClick={() => onToggleGroupMember(member)}
                    aria-label={t(`移除 ${label}`, `Remove ${label}`)}
                  >
                    {matched ? (
                      <GrokBotAvatar
                        preset={resolveBotAvatarPreset(botAvatarKey(matched), matched.role, Boolean(matched.isPrimary))}
                        size={22}
                      />
                    ) : null}
                    <span className="group-create-chip-name">{label}</span>
                    {!groupCreateAttempt && (
                      <span className="group-create-chip-remove" aria-hidden="true">
                        <X size={14} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          <div className="grok-card-group">
            {unarchivedCandidates.length > 4 && (
              <label className="group-create-search">
                <Search size={16} aria-hidden="true" />
                <input
                  type="search"
                  value={groupSearchQuery}
                  onChange={e => onChangeGroupSearchQuery(e.target.value)}
                  placeholder={t('搜索 Bot 或设备…', 'Search bots or hosts…')}
                  aria-label={t('搜索 Bot 或设备', 'Search bots or hosts')}
                  disabled={groupCreating}
                />
                {groupSearchQuery && (
                  <button
                    type="button"
                    className="group-create-search-clear"
                    onClick={() => onChangeGroupSearchQuery('')}
                    aria-label={t('清除搜索', 'Clear search')}
                  >
                    <X size={15} aria-hidden="true" />
                  </button>
                )}
              </label>
            )}

            {unarchivedCandidates.length < 2 ? (
              <div className="grok-card-row no-active group-create-empty-row">
                <span className="group-create-empty-text">
                  {t('群聊至少需要 2 个未归档 Bot，当前数量不足，请先新建 Bot。', 'At least 2 active bots are required for a group chat. Create another bot first.')}
                </span>
                <button
                  type="button"
                  className="grok-done-pill-btn"
                  disabled={groupCreating}
                  onClick={onOpenCreateBot}
                >
                  {t('去新建 Bot', 'Create Bot')}
                </button>
              </div>
            ) : filteredCandidates.length === 0 ? (
              <div className="grok-card-row no-active group-create-empty-text">
                {t('没有匹配的 Bot', 'No matching bots')}
              </div>
            ) : (
              filteredCandidates.map(bot => {
                const selected = activeMembers.some(m => m.botId === bot.botId);
                const offline = botIsOffline(bot);
                return (
                  <button
                    key={bot.key}
                    type="button"
                    role="checkbox"
                    aria-checked={selected}
                    disabled={groupCreating || Boolean(groupCreateAttempt)}
                    className={`grok-card-row group-create-bot-row${selected ? ' is-selected' : ''}`}
                    onClick={() => onToggleGroupMember(bot)}
                  >
                    <GrokBotAvatar
                      preset={resolveBotAvatarPreset(botAvatarKey(bot), bot.role, Boolean(bot.isPrimary))}
                      isPrimary={Boolean(bot.isPrimary)}
                      starBadge={Boolean(bot.isPrimary)}
                      offline={offline}
                      size={40}
                    />
                    <div className="group-create-bot-info">
                      <div className="group-create-bot-title">
                        <span className="group-create-bot-name">{bot.role}</span>
                        <span className={`hub-bot-host-badge ${bot.hostKind}${offline ? ' is-offline' : ''}`}>
                          <PlatformLogoIcon platform={bot.platform} size={11} />
                          <span className="hub-bot-host-text">
                            {bot.hostLabel}
                            {offline ? t(' · 离线', ' · Offline') : ''}
                          </span>
                        </span>
                      </div>
                      {bot.description ? (
                        <span className="group-create-bot-sub">{bot.description}</span>
                      ) : null}
                    </div>
                    <span className={`group-create-check${selected ? ' is-selected' : ''}`} aria-hidden="true">
                      {selected ? <Check size={14} strokeWidth={3} /> : null}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>

        <p className="grok-card-footnote">
          {t('可选择本机与其他在线设备上的 Bot 共同加入群聊；至少包含一位在线设备上的 Bot 即可创建。',
            'Combine local and remote bots in one group chat; include at least one bot on an online host.')}
        </p>

        <ReservedSlot minHeight={52} align="start">
          <ErrorNotice error={groupCreateError} stale={groupCreating} onDismiss={onDismissGroupCreateError} />
        </ReservedSlot>
      </div>
    </main>
  );
}
