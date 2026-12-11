import { useEffect, useId, useState } from 'react';
import { ArrowLeft, Check, ChevronDown, ChevronRight, Pencil, Search, X } from 'lucide-react';
import type { CenterModelPicker } from '../../../host-core/desktop-client.js';
import type { DevicesDirectoryItem, MessageMember } from '../../../host-core/index.js';
import type { BotPresetCategory, BotPresetItem } from '../botPresets';
import { GrokBotAvatar, resolveBotAvatarPreset, type GrokAvatarPreset } from '../GrokBotAvatar';
import { botAvatarKey } from '../botAvatarSync';
import { ErrorNotice, useText } from '../ui';
import { useNotice } from '../notice';
import { LabelStack, ReservedSlot } from '../layout';
import {
  BOT_PRESET_CATEGORIES,
  PlatformLogoIcon,
  botPresetCategoryLabel,
  type GroupCreateAttempt,
  type UnifiedBotItem,
} from '../hub/shared';
import { Button, InlineBanner, Switch } from '../components/ui';
import type { ActionController, CreateBotAttempt } from './types';

const CREATE_PRIMARY_BACK_NOTICE_ID = 'create-primary-back-notice';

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
  otherCreateProfile: boolean;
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
  onSelectPreset?(preset: BotPresetItem | null): void;
  action: ActionController;
  primaryBackNotice: { text: string; seq: number } | null;
  onDismissPrimaryBackNotice(): void;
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
  otherCreateProfile,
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
  primaryBackNotice,
  onDismissPrimaryBackNotice,
  onBack,
  onSave,
  onOpenAvatarPicker,
}: CreateBotScreenProps) {
  const t = useText();
  const { notify, dismiss } = useNotice();
  const createNameId = useId();
  const createSubtitleId = useId();
  const createCwdId = useId();
  const createHostId = useId();
  const createModelId = useId();
  const [presetCategory, setPresetCategory] = useState<BotPresetCategory | 'all'>('all');
  const [previewPresetId, setPreviewPresetId] = useState<string | null>(null);

  void onDismissPrimaryBackNotice;

  useEffect(() => {
    if (botPresets.length === 0) {
      setPresetCategory('all');
      setPreviewPresetId(null);
    }
  }, [botPresets.length]);

  const selectedPreset = selectedPresetId
    ? botPresets.find(item => item.id === selectedPresetId) ?? null
    : null;
  const filteredPresets =
    presetCategory === 'all'
      ? botPresets
      : botPresets.filter(item => item.category === presetCategory);

  useEffect(() => {
    if (!primaryBackNotice?.text) return;
    notify({
      id: CREATE_PRIMARY_BACK_NOTICE_ID,
      tone: 'warning',
      title: primaryBackNotice.text,
      durationMs: 3000,
    });
  }, [primaryBackNotice, notify]);

  useEffect(() => () => {
    dismiss(CREATE_PRIMARY_BACK_NOTICE_ID);
  }, [dismiss]);

  return (
    <main className="grok-subpage grok-page-enter">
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
            ? t('创建主 Bot', 'Create Primary Bot')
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
            active={action.busy ? t('保存中…', 'Saving…') : t('完成', 'Done')}
            labels={[t('保存中…', 'Saving…'), t('完成', 'Done')]}
          />
        </button>
      </header>

      <div className="grok-subpage-scroll">
        {mustCreatePrimaryBot && (
          <div className="grok-field-section">
            <InlineBanner
              tone="info"
              title={t('当前设备尚未创建主 Bot', 'Primary Bot Required')}
              detail={t('每台设备至少需要一个主 Bot。请先创建本机主 Bot 后再进入主页。', 'Every device requires at least one primary bot. Create one to enter the hub.')}
            />
          </div>
        )}
        {createAttempt && !action.busy && (
          <div className="grok-field-section">
            <section className="grok-card-group grok-pending-freeze-card">
              <div className="grok-pending-freeze-head">
                <span className="grok-pending-freeze-badge">{createAttempt.createdBotId ? t('Bot 已创建', 'Bot created') : t('创建回执未确认', 'Creation Unconfirmed')}</span>
                {!otherCreateProfile && <code className="grok-pending-freeze-id">{createAttempt.requestId.slice(0, 12)}</code>}
              </div>
              <p className="grok-pending-freeze-desc">
                {createAttempt.createdBotId ? t('部分配置尚未确认，请到 Bot 设置中核对。不会重复创建。', 'Some settings are unconfirmed. Check Bot settings; the bot will not be created again.') : otherCreateProfile ? t('请切回原账户核对创建结果。', 'Switch to the original account to check the result.')
                  : t('上次创建请求的回执尚未确认，请先按原请求 ID 对账，避免重复创建。',
                  'Previous creation receipt is unconfirmed. Reconcile the original request ID first.')}
              </p>
              <div className="grok-pending-freeze-actions">
                {!createAttempt.createdBotId && <button
                  type="button"
                  className="grok-done-pill-btn"
                  disabled={otherCreateProfile || (createAttempt.target !== 'local' && (!remoteConnected || !remoteDevices.some(d => d.deviceId === createAttempt.target && d.online)))}
                  onClick={onReconcileCreateAttempt}
                >
                  {t('按原 ID 对账', 'Reconcile Original ID')}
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
        {/* Hero Avatar with Pencil Badge (15847.jpg) */}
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

        {botPresets.length > 0 && onSelectPreset && (
          <div className="grok-field-section">
            <div className="bot-preset-section-head">
              <h3 className="grok-section-label">{t('模板（可选）', 'Template (optional)')}</h3>
              {selectedPreset && (
                <button
                  type="button"
                  className="bot-preset-clear-btn"
                  disabled={action.busy}
                  onClick={() => onSelectPreset(null)}
                >
                  {t('恢复空白', 'Reset to blank')}
                </button>
              )}
            </div>
            <div className="grok-card-group bot-preset-card">
              <div
                className="bot-preset-cat-bar"
                role="group"
                aria-label={t('模板分类', 'Template categories')}
              >
                {(['all', ...BOT_PRESET_CATEGORIES] as const).map(cat => {
                  const active = presetCategory === cat;
                  return (
                    <button
                      key={cat}
                      type="button"
                      className={`bot-preset-cat-chip${active ? ' is-active' : ''}`}
                      aria-pressed={active}
                      onClick={() => setPresetCategory(cat)}
                    >
                      {botPresetCategoryLabel(cat, t)}
                    </button>
                  );
                })}
              </div>
              <div className={`bot-preset-item bot-preset-blank-item${!selectedPreset ? ' is-selected' : ''}`}>
                <button
                  type="button"
                  className="bot-preset-select-btn"
                  aria-pressed={!selectedPreset}
                  disabled={action.busy}
                  onClick={() => onSelectPreset(null)}
                >
                  <div className="bot-preset-title-line">
                    <span className="bot-preset-role">{t('空白自定义', 'Blank (custom)')}</span>
                    {!selectedPreset && (
                      <span className="bot-preset-check" aria-hidden="true">
                        <Check size={14} strokeWidth={2.6} />
                      </span>
                    )}
                  </div>
                  <p className="bot-preset-desc">
                    {t('不使用内置模板，自由配置名称、人设与技能', 'Start from scratch without a built-in template')}
                  </p>
                </button>
              </div>
              <div className="bot-preset-list">
                {filteredPresets.length === 0 ? (
                  <div className="grok-card-row no-active">
                    <span className="bot-preset-desc">{t('该分类下暂无模板', 'No templates in this category')}</span>
                  </div>
                ) : filteredPresets.map(preset => {
                  const selected = selectedPresetId === preset.id;
                  const previewOpen = previewPresetId === preset.id;
                  return (
                    <div
                      key={preset.id}
                      className={`bot-preset-item${selected ? ' is-selected' : ''}`}
                    >
                      <div className="bot-preset-item-row">
                        <button
                          type="button"
                          className="bot-preset-select-btn"
                          aria-pressed={selected}
                          disabled={action.busy}
                          onClick={() => onSelectPreset(preset)}
                        >
                          <div className="bot-preset-title-line">
                            <span className="bot-preset-role">{preset.role}</span>
                            {selected && (
                              <span className="bot-preset-check" aria-hidden="true">
                                <Check size={14} strokeWidth={2.6} />
                              </span>
                            )}
                          </div>
                          <p className="bot-preset-desc">{preset.description}</p>
                          {preset.skills.length > 0 && (
                            <div className="bot-preset-skills">
                              {preset.skills.map(skill => {
                                const ready = Boolean(skill.enabled && skill.installationId);
                                return (
                                  <span
                                    key={skill.packageId}
                                    className={`bot-preset-skill-tag${ready ? '' : ' is-disabled'}`}
                                  >
                                    {skill.displayName || skill.skillName}
                                    {!ready ? ` · ${t('未启用', 'Off')}` : ''}
                                  </span>
                                );
                              })}
                            </div>
                          )}
                        </button>
                        <button
                          type="button"
                          className="bot-preset-preview-btn"
                          aria-expanded={previewOpen}
                          aria-label={
                            previewOpen
                              ? t(`收起 ${preset.role} 人设预览`, `Hide ${preset.role} persona preview`)
                              : t(`预览 ${preset.role} 人设`, `Preview ${preset.role} persona`)
                          }
                          onClick={() => setPreviewPresetId(prev => (prev === preset.id ? null : preset.id))}
                        >
                          <span>{previewOpen ? t('收起', 'Hide') : t('人设', 'Persona')}</span>
                          <ChevronDown
                            size={14}
                            className={`bot-preset-chevron${previewOpen ? ' is-open' : ''}`}
                            aria-hidden="true"
                          />
                        </button>
                      </div>
                      {previewOpen && (
                        <pre className="bot-preset-soul-preview">{preset.soul.trim()}</pre>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
            {selectedPreset && (
              <p className="grok-card-footnote">
                {selectedPreset.skills.length > 0
                  ? t(`已选「${selectedPreset.role}」：创建后会自动写入模板人设并开启已启用的对应技能，下方名称与标题仍可修改。`, `Selected "${selectedPreset.role}": creation applies its persona and enables active preset skills. You can still edit the name and subtitle below.`)
                  : t(`已选「${selectedPreset.role}」：创建后会自动写入模板人设，下方名称与标题仍可修改。`, `Selected "${selectedPreset.role}": creation applies its persona. You can still edit the name and subtitle below.`)}
              </p>
            )}
          </div>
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

        <div className="grok-field-section">
          <label className="grok-section-label" htmlFor={createSubtitleId}>{t('标题', 'Subtitle')}</label>
          <div className="grok-card-group">
            <input
              id={createSubtitleId}
              className="grok-card-input"
              value={editSubtitle}
              onChange={e => onChangeSubtitle(e.target.value)}
              placeholder={t('描述 Bot 的用途（可选）', 'Describe what this Bot does (optional)')}
            />
          </div>
        </div>

        <div className="grok-field-section">
          <label className="grok-section-label" htmlFor={createCwdId}>{t('工作目录', 'Working directory')}</label>
          <div className="grok-card-group">
            <input
              id={createCwdId}
              className="grok-card-input"
              value={editCwd}
              onChange={e => onChangeCwd(e.target.value)}
              placeholder={t('目标主机上的绝对路径（留空用默认工作区）', 'Absolute path on the target host (blank uses default workspace)')}
            />
          </div>
        </div>

        <div className="grok-field-section">
          <h3 className="grok-section-label">{t('外观', 'Appearance')}</h3>
          <div className="grok-card-group">
            <button
              type="button"
              className="grok-card-row"
              onClick={() => onOpenAvatarPicker(editAvatarPreset)}
            >
              <span className="grok-row-label">{t('头像', 'Avatar')}</span>
              <span className="grok-row-value" />
              <ChevronRight size={18} className="grok-row-chevron" />
            </button>
          </div>
        </div>

        {hasRemoteConfigured && !mustCreatePrimaryBot && (
          <div className="grok-field-section">
            <label className="grok-section-label" htmlFor={createHostId}>{t('运行节点', 'Host')}</label>
            <div className="grok-card-group">
              <div className="grok-card-row no-active">
                <span className="grok-row-label">{t('所属节点', 'Node')}</span>
                <select
                  id={createHostId}
                  className="grok-inline-select"
                  value={editTargetHost}
                  onChange={e => onChangeTargetHost(e.target.value)}
                >
                  <option value="local">{t('本机', 'Local')}</option>
                  {remoteDevices.filter(device => device.deviceId !== localDeviceId).map(device => (
                    <option key={device.deviceId} value={device.deviceId} disabled={!device.online && !offlineCreateTargets.includes(device.deviceId)}>
                      {device.displayName || device.deviceId}{device.platform ? ` · ${device.platform}` : ''}{device.online ? '' : t(' · 离线', ' · Offline')}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>
        )}

        {!mustCreatePrimaryBot && (
          <div className="grok-field-section">
            <h3 className="grok-section-label">{t('主 Bot 设置', 'Primary Role')}</h3>
            <div className="grok-card-group">
              <div className="grok-card-row no-active">
                <span className="grok-row-label">{t('创建后设为该节点的主 Bot', 'Set as Primary Bot on this host')}</span>
                <Switch
                  checked={editMakePrimary}
                  onCheckedChange={onChangeMakePrimary}
                  aria-label={t('创建后设为该节点的主 Bot', 'Set as Primary Bot on this host')}
                />
              </div>
            </div>
          </div>
        )}

        <div className="grok-field-section">
          {remoteConnected && createModelPicker ? (
            <label className="grok-section-label" htmlFor={createModelId}>{t('模型', 'Model')}</label>
          ) : (
            <h3 className="grok-section-label">{t('模型', 'Model')}</h3>
          )}
          <div className="grok-card-group">
            {remoteConnected && createModelPicker ? (
              <div className="grok-card-row no-active">
                <span className="grok-row-label">{t('使用模型', 'Model')}</span>
                <select
                  id={createModelId}
                  className="grok-inline-select"
                  value={editModelRef}
                  onChange={e => onChangeModelRef(e.target.value)}
                >
                  <option value="">
                    {(() => {
                      const defaultRef = createModelPicker.defaultModel;
                      const matched = defaultRef
                        ? createModelPicker.models.find(m => m.modelRef === defaultRef)
                        : undefined;
                      const defaultLabel = matched?.name || defaultRef;
                      return defaultLabel
                        ? t(`跟随默认（${defaultLabel}）`, `Follow default (${defaultLabel})`)
                        : t('跟随默认', 'Follow default');
                    })()}
                  </option>
                  {createModelPicker.models.map(m => (
                    <option key={m.modelRef} value={m.modelRef}>
                      {m.name || m.modelRef}
                    </option>
                  ))}
                </select>
              </div>
            ) : createModelLoading ? (
              <div className="grok-card-row no-active">
                {t('正在加载中心模型列表…', 'Loading center models…')}
              </div>
            ) : (
              <div className="grok-card-row no-active">
                {t('未连接中心，创建后可在资料页绑定中心并选择模型', 'Not connected to center; bind to center in Bot profile to select a model')}
              </div>
            )}
          </div>
        </div>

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
