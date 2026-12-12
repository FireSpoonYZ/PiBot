import { useEffect, useId, useState } from 'react';
import { ArrowLeft, Check, ChevronDown, Search, X } from 'lucide-react';
import type { CenterModelPicker } from '../../../host-core/desktop-client.js';
import type { DevicesDirectoryItem, MessageMember } from '../../../host-core/index.js';
import type { BotPresetCategory, BotPresetItem } from '../botPresets';
import { GrokBotAvatar, resolveBotAvatarPreset, type GrokAvatarPreset } from '../GrokBotAvatar';
import { botAvatarKey } from '../botAvatarSync';
import { ErrorNotice, useText } from '../ui';
import { useNotice } from '../notice';
import { LabelStack } from '../layout';
import { PlatformLogoIcon, type GroupCreateAttempt, type UnifiedBotItem } from '../hub/shared';
import { BotIdentityFields, PresetCategorySelect } from './HubParts';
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
            active={action.busy ? t('创建中…', 'Creating…') : t('创建', 'Create')}
            labels={[t('创建中…', 'Creating…'), t('创建', 'Create')]}
          />
        </button>
      </header>

      <ErrorNotice error={action.error} stale={action.errorStale} onDismiss={() => action.setError('')} />
      <div className="grok-subpage-scroll">
        {mustCreatePrimaryBot && (
          <InlineBanner tone="info" compact title={t('先为本机创建主 Bot，才能开始对话。', 'Create a primary Bot for this device to start chatting.')} />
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
        <BotIdentityFields
          avatar={<GrokBotAvatar preset={editAvatarPreset} size={68} />}
          onChooseAvatar={() => onOpenAvatarPicker(editAvatarPreset)}
          name={editName}
          onChangeName={onChangeName}
          purpose={editSubtitle}
          onChangePurpose={onChangeSubtitle}
        />

        {botPresets.length > 0 && onSelectPreset && (
          <div className="grok-field-section">
            <details className="grok-advanced-details">
              <summary>
                <span>{t('模板', 'Template')}</span>
                <span className="grok-row-value">{selectedPreset?.role || t('空白', 'Blank')}</span>
                <ChevronDown size={18} aria-hidden="true" />
              </summary>
              <PresetCategorySelect value={presetCategory} onChange={setPresetCategory} />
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
            </details>
            {selectedPreset && (
              <p className="grok-card-footnote">
                {selectedPreset.skills.length > 0
                  ? t('创建时将应用模板人设，并开启模板中已启用的技能。', 'Creation applies the persona and enables the template’s active skills.')
                  : t('创建时将应用模板人设。', 'Creation applies the template’s persona.')}
              </p>
            )}
          </div>
        )}

        {!mustCreatePrimaryBot && (
          <section className="grok-field-section">
            {hasRemoteConfigured && (
              <>
                <label className="grok-section-label" htmlFor={createHostId}>{t('运行设备', 'Device')}</label>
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
              </>
            )}
            <div className="grok-card-row no-active">
              <span className="grok-row-label">{t('设为该设备的主 Bot', 'Set as primary Bot on this device')}</span>
              <Switch
                checked={editMakePrimary}
                onCheckedChange={onChangeMakePrimary}
                aria-label={t('设为该设备的主 Bot', 'Set as primary Bot on this device')}
              />
            </div>
          </section>
        )}

        <div className="grok-field-section">
          {remoteConnected && createModelPicker ? (
            <label className="grok-section-label" htmlFor={createModelId}>{t('模型', 'Model')}</label>
          ) : (
            <h3 className="grok-section-label">{t('模型', 'Model')}</h3>
          )}
          <div className="grok-card-group">
            {remoteConnected && createModelPicker ? (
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
            ) : createModelLoading ? (
              <p className="grok-card-footnote" role="status">{t('正在加载模型…', 'Loading models…')}</p>
            ) : (
              <p className="grok-card-footnote">
                {t('连接中心后，可在 Bot 资料中选择模型。', 'Connect to Center to choose a model in the Bot profile.')}
              </p>
            )}
          </div>
        </div>

        <details className="grok-advanced-details">
          <summary>
            <span>{t('工作目录', 'Working directory')}</span>
            <span className="grok-row-value">{editCwd.trim() || t('默认', 'Default')}</span>
            <ChevronDown size={18} aria-hidden="true" />
          </summary>
          <label className="grok-card-footnote" htmlFor={createCwdId}>
            {t('填写目标设备上的绝对路径，留空使用默认工作区。', 'Use an absolute path on the device, or leave blank for the default workspace.')}
          </label>
          <input id={createCwdId} className="grok-card-input" value={editCwd} onChange={e => onChangeCwd(e.target.value)} />
        </details>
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

  const createGroupIdleLabel = groupCreateAttempt ? t('重试', 'Retry') : t('创建', 'Create');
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
            labels={[createGroupBusyLabel, createGroupIdleLabel]}
          />
        </button>
      </header>

      <ErrorNotice error={groupCreateError} stale={groupCreating} onDismiss={onDismissGroupCreateError} />
      <div className="grok-subpage-scroll">
        {groupCreateAttempt && !groupCreating && (
          <div className="grok-field-section">
            <InlineBanner
              tone="attention"
              title={t('上次创建请求待确认', 'Previous create request unconfirmed')}
              detail={t('重试会沿用原请求 ID 和成员列表，不会重复建群。', 'Retry uses the original request ID and members without creating a duplicate group.')}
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
          <h3 className="grok-section-label" aria-live="polite">
            {t(`成员 · 已选 ${activeMembers.length} 位`, `Members · ${activeMembers.length} selected`)}
          </h3>
          <p className="grok-card-footnote">
            {t('选择 2–64 个 Bot，至少一个所在设备在线。', 'Choose 2–64 Bots, at least one on an online device.')}
          </p>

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
              <div className="group-create-search" role="search">
                <Search size={18} aria-hidden="true" />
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
              </div>
            )}

            {unarchivedCandidates.length < 2 ? (
              <div className="grok-card-row no-active group-create-empty-row">
                <span className="group-create-empty-text">
                  {t('可选的 Bot 不足 2 个。', 'Fewer than two active Bots are available.')}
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
                      size={44}
                      platformBadge={<PlatformLogoIcon platform={bot.platform} size={11} />}
                    />
                    <span className="group-create-bot-info">
                      <span className="group-create-bot-name">{bot.role}</span>
                      <span className="group-create-bot-sub">
                        {[offline && t('离线', 'Offline'), bot.hostLabel, bot.description].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                    <span className={`group-create-check${selected ? ' is-selected' : ''}`} aria-hidden="true">
                      {selected ? <Check size={14} strokeWidth={3} /> : null}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>

      </div>
    </main>
  );
}
