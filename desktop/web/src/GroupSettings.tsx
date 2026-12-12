import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import type { DesktopIdentity, DesktopViewApi } from './types';
import type { ScopeReadApi } from './scope-api';
import type {
  MessageMember,
  MessageScope,
  ScopeInfo,
} from '../../../host-core/index.js';
import { ActionBar, ConfirmDialog, registerOverlayBackHandler, useDirtyForm } from '../../../web/src/components/ui';
import { useText } from '../../../web/src/ui';
import { GrokBotAvatar, resolveBotAvatarPreset } from '../../../web/src/GrokBotAvatar';
import {
  ConversationGroupAvatar,
  conversationMemberName,
  conversationTitle,
} from '../../../web/src/gbot-ui';
import type { ConversationBot } from '../../../web/src/gbot-ui';

/** 扩展可选自然展示字段：兼容基础 ConversationBot，同时支持目录已有自然设备名/平台/描述。 */
export type ScopeBotInfo = ConversationBot & {
  deviceName?: string;
  hostLabel?: string;
  platform?: string;
  description?: string;
};

export function sessionKey(id: DesktopIdentity | null): string {
  return id ? `${id.profileId}|${id.kind}|${id.generation}|${id.targetDeviceId}` : '';
}

/** 只有 error.outcome 明确 not-sent（未派发）才可判定未入队；其余一律视为结果未知。 */
export function isNotSent(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as { outcome?: unknown }).outcome === 'not-sent';
}

/** 明确终态失败（未发出或远端已明确拒绝）：此时不冻结原 requestId；其余视为回执未确认。 */
function isDefinitiveFailure(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const outcome = (e as { outcome?: unknown }).outcome;
  return outcome === 'not-sent' || outcome === 'responded';
}

function errorCodeOf(e: unknown): string {
  if (!e || typeof e !== 'object') return '';
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' ? code : '';
}

/** 读取 room 自定义标题（trim 后非空才有效）。 */
export function readScopeTitle(scope: MessageScope): string {
  return typeof scope.title === 'string' ? scope.title.trim() : '';
}

/** 检测 scope 是否已带删除墓碑 deletedAt。 */
export function isScopeDeleted(scope: ScopeInfo | null | undefined): boolean {
  if (!scope) return false;
  return typeof scope.scope.deletedAt === 'string' && scope.scope.deletedAt.trim().length > 0;
}

/** 忽略自定义 title，始终计算成员拼接的默认群聊名。 */
export function roomAutoTitle(scope: MessageScope, bots: readonly ConversationBot[], t?: ReturnType<typeof useText>): string {
  return conversationTitle({ ...scope, title: undefined }, bots, t);
}

/** 成员/消息作者与已知 Bot 匹配时复用其定制头像；否则按 deviceId:botId 种子给出稳定预设。 */
export function memberAvatar(
  member: { deviceId: string; botId: string },
  bots: readonly ConversationBot[],
  size: number,
): ReactNode {
  const known = bots.find((b) => b.deviceId === member.deviceId && b.botId === member.botId);
  if (known) {
    return (
      <GrokBotAvatar
        preset={resolveBotAvatarPreset(`${known.deviceId}:${known.botId}`, known.role, known.isPrimary)}
        size={size}
      />
    );
  }
  return (
    <GrokBotAvatar
      preset={resolveBotAvatarPreset(`${member.deviceId}:${member.botId}`, member.botId, false)}
      size={size}
    />
  );
}

/** 过滤疑似技术 ID（UUID、长 hex、deviceId/botId 截断前缀），绝不向界面暴露技术 ID。 */
function isTechnicalIdLike(text: string, member: { deviceId: string; botId: string }): boolean {
  const v = text.trim();
  if (!v) return true;
  const lower = v.toLowerCase();
  const devLower = member.deviceId.toLowerCase();
  const botLower = member.botId.toLowerCase();
  if (lower === devLower || lower === botLower) return true;
  if (devLower && lower.length >= 6 && devLower.startsWith(lower)) return true;
  if (botLower && lower.length >= 6 && botLower.startsWith(lower)) return true;
  if (/^[0-9a-f]{8,}$/i.test(v)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(v)) return true;
  if (/^(dev|bot|host|scope|node)[-_][0-9a-z]{6,}$/i.test(v)) return true;
  return false;
}

function naturalPlatformName(platform: string | undefined): string {
  if (!platform) return '';
  const p = platform.trim().toLowerCase();
  if (p === 'android') return 'Android';
  if (p === 'ios') return 'iOS';
  if (p === 'windows' || p === 'win32') return 'Windows';
  if (p === 'macos' || p === 'darwin') return 'Mac';
  if (p === 'linux') return 'Linux';
  return '';
}

export function scopeDeviceName(
  deviceId: string,
  bots: readonly ScopeBotInfo[],
  api?: ScopeReadApi,
  t: ReturnType<typeof useText> = zh => zh,
): string {
  const deviceBots = bots.filter((bot) => bot.deviceId === deviceId);
  const isNatural = (text: string) => !isTechnicalIdLike(text, { deviceId, botId: '' }) &&
    !deviceBots.some((bot) => isTechnicalIdLike(text, bot));
  for (const bot of deviceBots) {
    for (const label of [bot.deviceName, bot.hostLabel]) {
      if (label && isNatural(label)) return label.trim();
    }
  }
  const profile = api?.snapshot?.state?.profiles.find((p) =>
    (p.kind === 'relay' ? p.deviceId : p.expectedDeviceId) === deviceId,
  );
  if (profile?.title && isNatural(profile.title)) return profile.title.trim();
  if (api?.identity?.targetDeviceId === deviceId && api.identity.kind === 'local') return t('本机', 'This device');
  return naturalPlatformName(deviceBots[0]?.platform);
}

/**
 * 成员自然副标题（设备自然名 + 角色状态）：
 * 只使用目录与档案中已有的自然名称字段，绝不回退或拼接 deviceId/botId/scopeId。
 */
export function memberMetaText(
  member: { deviceId: string; botId: string },
  bots: readonly ScopeBotInfo[],
  api?: ScopeReadApi,
  t: ReturnType<typeof useText> = zh => zh,
): string {
  const known = bots.find((b) => b.deviceId === member.deviceId && b.botId === member.botId);
  if (!known) return t('已不在当前目录', 'No longer in the directory');

  let deviceLabel = '';
  const candidateDevice = (known.deviceName ?? known.hostLabel ?? '').trim();
  if (candidateDevice && !isTechnicalIdLike(candidateDevice, member)) {
    deviceLabel = candidateDevice;
  }
  if (!deviceLabel && api?.snapshot?.state?.profiles) {
    const profile = api.snapshot.state.profiles.find((p) => {
      const targetId = p.kind === 'relay' ? p.deviceId : p.expectedDeviceId;
      return targetId === member.deviceId;
    });
    if (profile?.title && !isTechnicalIdLike(profile.title, member)) {
      deviceLabel = profile.title.trim();
    }
  }
  if (!deviceLabel) {
    deviceLabel = naturalPlatformName(known.platform);
  }
  if (!deviceLabel && api?.identity?.targetDeviceId === member.deviceId && api.identity.kind === 'local') {
    deviceLabel = t('本机', 'This device');
  }

  const roleLabel = known.isPrimary ? t('主 Bot', 'Primary bot') : '';
  const desc = known.description?.trim() ?? '';
  const parts = [deviceLabel, roleLabel, desc].filter(Boolean);
  return parts.join(' · ');
}

function areMembersEqual(a: readonly MessageMember[], b: readonly MessageMember[]): boolean {
  if (a.length !== b.length) return false;
  const keys = new Set(a.map((m) => `${m.deviceId}\0${m.botId}`));
  if (keys.size !== b.length) return false;
  return b.every((m) => keys.has(`${m.deviceId}\0${m.botId}`));
}

export interface GroupSettingsProps {
  api: ScopeReadApi;
  variant?: 'desktop' | 'mobile';
  /** 当前设置面板是否可见/打开（挂载保活且隐藏时为 false，避免截获返回或保留旧编辑态）。 */
  open?: boolean;
  /** 所在宿主页面是否处于活跃态。 */
  active?: boolean;
  /** 指向权威节点的写通道（非权威或未就绪时为 null）。 */
  membersApi: DesktopViewApi | null;
  scope: ScopeInfo;
  bots: readonly ScopeBotInfo[];
  memberCandidates: readonly ScopeBotInfo[];
  canWrite: boolean;
  onChanged: (s: ScopeInfo) => void;
  onClose: () => void;
  onDeleted?: () => void;
}

export function GroupSettings({
  api,
  variant = 'mobile',
  open = true,
  active = true,
  membersApi,
  scope,
  bots,
  memberCandidates,
  canWrite,
  onChanged,
  onClose,
  onDeleted,
}: GroupSettingsProps) {
  const t = useText();
  const desktop = variant === 'desktop';
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const wIdentity = membersApi?.identity ?? null;
  const wOnline = Boolean(membersApi && wIdentity && membersApi.transportConnected);
  const hasAuthorityNode = Boolean(scope.authorityDeviceId);
  const canManage = canWrite && hasAuthorityNode && Boolean(membersApi);
  const authorityName = (desktop && scope.authorityDeviceId && scopeDeviceName(scope.authorityDeviceId, bots, api, t)) || t('群聊管理设备', 'Group management device');
  const unavailableDevice = t(`${authorityName}暂时不可用`, `${authorityName} is unavailable`);

  const savedTitle = readScopeTitle(scope.scope);
  const autoTitle = roomAutoTitle(scope.scope, bots, t);
  const displayTitle = conversationTitle(scope.scope, bots, t);
  const memberCount = scope.scope.members.length;
  const memberDevices = desktop ? [...new Set(scope.scope.members.map((m) => m.deviceId))] : [];
  const namedDevices = memberDevices.map((id) => scopeDeviceName(id, bots, api, t) || t('未命名设备', 'Unnamed device'));
  const deviceSummary = t(`${memberDevices.length} 台参与设备`, `${memberDevices.length} ${memberDevices.length === 1 ? 'device' : 'devices'}`)
    + (namedDevices.length ? t(`（${namedDevices.join('、')}）`, ` (${namedDevices.join(', ')})`) : '');

  /** 最近一次从权威节点确认的 revision 基线。 */
  const authorityBaselineRef = useRef<{ revision: number } | null>(null);
  const [syncingState, setSyncingState] = useState(false);
  const [syncStateError, setSyncStateError] = useState<string | null>(null);

  // ————— 群名称编辑状态（明确按钮保存，绝不 blur+click 重复提交） —————
  const [titleEditing, setTitleEditing] = useState(false);
  const [titleInput, setTitleInput] = useState<string>(() => savedTitle);
  const titleEditButtonRef = useRef<HTMLButtonElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const titleWasEditingRef = useRef(false);
  const titleDirtyRef = useRef(false);
  const titleBaselineRef = useRef<{ revision: number; baseTitle: string } | null>(null);
  const [titleSaving, setTitleSaving] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [titleNotice, setTitleNotice] = useState<string | null>(null);
  const [titleFrozenAttempt, setTitleFrozenAttempt] = useState<{
    requestId: string;
    expectedRevision: number;
    title: string;
  } | null>(null);

  // ————— 群成员 CAS 编辑状态 —————
  const [editMode, setEditMode] = useState(false);
  const [memberQuery, setMemberQuery] = useState('');
  const [editMembers, setEditMembers] = useState<MessageMember[]>(() =>
    scope.scope.members.map((m) => ({ ...m })),
  );
  const editBaselineRef = useRef<{ revision: number } | null>(null);
  const [enteringEdit, setEnteringEdit] = useState(false);
  const [enterEditError, setEnterEditError] = useState<string | null>(null);
  const [savingMembers, setSavingMembers] = useState(false);
  const [saveMembersError, setSaveMembersError] = useState<string | null>(null);
  const [membersFrozenAttempt, setMembersFrozenAttempt] = useState<{
    requestId: string;
    expectedRevision: number;
    members: MessageMember[];
  } | null>(null);

  // ————— 解散并删除群聊状态（React 内联二次确认，不用 window.confirm/prompt） —————
  const [managementOpen, setManagementOpen] = useState(false);
  const [preparingDelete, setPreparingDelete] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteBaselineRef = useRef<{ revision: number } | null>(null);
  const [deleteFrozenAttempt, setDeleteFrozenAttempt] = useState<{
    requestId: string;
    expectedRevision: number;
  } | null>(null);
  const dissolveHeadingId = useId();
  const dissolveToggleButtonRef = useRef<HTMLButtonElement>(null);
  const dissolveTriggerButtonRef = useRef<HTMLButtonElement>(null);
  const dissolveCancelButtonRef = useRef<HTMLButtonElement>(null);
  const dissolveConfirmHeadingRef = useRef<HTMLElement>(null);
  const dissolveConfirmWasOpenRef = useRef(false);

  const isVisible = open && active;
  const [discardConfirm, setDiscardConfirm] = useState<'members' | 'title' | null>(null);

  useLayoutEffect(() => {
    if (isVisible && titleEditing) titleInputRef.current?.focus();
    else if (isVisible && titleWasEditingRef.current) titleEditButtonRef.current?.focus();
    titleWasEditingRef.current = isVisible && titleEditing;
  }, [isVisible, titleEditing]);

  useLayoutEffect(() => {
    const isConfirmVisible = isVisible && managementOpen && confirmDeleteOpen;
    if (isConfirmVisible) {
      (dissolveCancelButtonRef.current ?? dissolveConfirmHeadingRef.current)?.focus();
    } else if (isVisible && dissolveConfirmWasOpenRef.current && managementOpen) {
      const trigger = dissolveTriggerButtonRef.current;
      if (trigger && !trigger.disabled) trigger.focus();
      else dissolveToggleButtonRef.current?.focus();
    }
    dissolveConfirmWasOpenRef.current = isConfirmVisible;
  }, [isVisible, managementOpen, confirmDeleteOpen]);

  // 被动 prop 刷新：未改名时同步名称显示；未处于成员编辑时同步成员列表。
  useEffect(() => {
    if (!titleDirtyRef.current && !titleFrozenAttempt) {
      setTitleInput(savedTitle);
    }
  }, [savedTitle, scope.scope.revision, titleFrozenAttempt]);

  useEffect(() => {
    if (!editMode && !membersFrozenAttempt) {
      setEditMembers(scope.scope.members.map((m) => ({ ...m })));
    }
  }, [scope.scope.scopeId, scope.scope.revision, scope.scope.members, editMode, membersFrozenAttempt]);

  /** 从权威节点读取最新 ScopeInfo 并捕获 CAS 基线；检测到已删除立即触发退出。 */
  async function fetchLatestFromAuthority(): Promise<ScopeInfo | null> {
    if (!membersApi || !membersApi.identity || !membersApi.transportConnected) return null;
    const id = membersApi.identity;
    const localSess = sessionKey(id);
    const localScope = scope.scope.scopeId;
    setSyncingState(true);
    setSyncStateError(null);
    try {
      const latest = await membersApi.call(id, 'getScopeState', { scopeId: localScope });
      if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return null;
      if (latest.scope.scopeId !== localScope) return null;
      if (isScopeDeleted(latest)) {
        onDeleted?.();
        return null;
      }
      authorityBaselineRef.current = { revision: latest.scope.revision };
      onChanged(latest);
      if (!titleDirtyRef.current && !titleFrozenAttempt) {
        setTitleInput(readScopeTitle(latest.scope));
      }
      if (!editMode && !membersFrozenAttempt) {
        setEditMembers(latest.scope.members.map((m) => ({ ...m })));
      }
      return latest;
    } catch (e) {
      if (mountedRef.current && sessionKey(membersApi.identity) === localSess) {
        setSyncStateError(t(`无法从「${authorityName}」同步群聊，请重试。`, `Could not sync the group from ${authorityName}. Try again.`));
        membersApi.reportError(e);
      }
      return null;
    } finally {
      if (mountedRef.current) setSyncingState(false);
    }
  }

  // 打开群设置或权威写通道恢复在线时，自动读取一次最新权威状态捕获基线。
  useEffect(() => {
    if (!wOnline) return;
    void fetchLatestFromAuthority();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope.scope.scopeId, wOnline]);

  // ————— 群名称保存逻辑 —————
  function handleTitleInputChange(next: string) {
    if (!titleDirtyRef.current) {
      titleBaselineRef.current = {
        revision: authorityBaselineRef.current?.revision ?? scope.scope.revision,
        baseTitle: savedTitle,
      };
    }
    titleDirtyRef.current = true;
    setTitleInput(next);
    if (titleError && !titleFrozenAttempt) setTitleError(null);
    if (titleNotice) setTitleNotice(null);
  }

  function handleClearTitleInput() {
    if (!titleDirtyRef.current) {
      titleBaselineRef.current = {
        revision: authorityBaselineRef.current?.revision ?? scope.scope.revision,
        baseTitle: savedTitle,
      };
    }
    titleDirtyRef.current = true;
    setTitleInput('');
    if (titleError && !titleFrozenAttempt) setTitleError(null);
    if (titleNotice) setTitleNotice(null);
  }

  function handleResetTitleInput() {
    titleDirtyRef.current = false;
    titleBaselineRef.current = null;
    setTitleInput(savedTitle);
    setTitleError(null);
    setTitleNotice(null);
  }

  async function saveTitle() {
    if (titleSaving || titleFrozenAttempt) return;
    if (!membersApi || !membersApi.identity || !membersApi.transportConnected) {
      setTitleError(t(`${unavailableDevice}，暂时无法保存群名。已保留输入。`, `${unavailableDevice}. Your edits are kept. Reconnect to save the group name.`));
      return;
    }
    const trimmed = titleInput.trim();
    if (trimmed.length > 120) {
      setTitleError(t('群名不能超过 120 个字符，请缩短后再保存。', 'Shorten the group name to 120 characters or fewer before saving.'));
      return;
    }
    const id = membersApi.identity;
    const localSess = sessionKey(id);
    const localScope = scope.scope.scopeId;
    setTitleSaving(true);
    setTitleError(null);
    setTitleNotice(null);
    try {
      // 先向权威节点读取最新状态捕获 expectedRevision，避免覆盖其他成员变更或陈旧 revision。
      let latest: ScopeInfo;
      try {
        latest = await membersApi.call(id, 'getScopeState', { scopeId: localScope });
      } catch (e) {
        if (mountedRef.current && sessionKey(membersApi.identity) === localSess) {
          setTitleError(t('无法读取最新群聊信息。已保留输入，请重试。', 'Could not load the latest group details. Your edits are kept. Try again.'));
          membersApi.reportError(e);
        }
        return;
      }
      if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
      if (isScopeDeleted(latest)) {
        onDeleted?.();
        return;
      }
      authorityBaselineRef.current = { revision: latest.scope.revision };
      onChanged(latest);

      const latestTitle = readScopeTitle(latest.scope);
      const baseTitle = titleBaselineRef.current?.baseTitle ?? savedTitle;
      if (latestTitle !== baseTitle && latestTitle !== trimmed) {
        titleBaselineRef.current = { revision: latest.scope.revision, baseTitle: latestTitle };
        setTitleError(
          t(
            `其他设备已将群名改为${latestTitle ? `「${latestTitle}」` : '按成员自动命名'}。已保留输入，请核对后再保存。`,
            `Another device changed the group name to ${latestTitle ? `“${latestTitle}”` : 'use member names'}. Your edits are still here. Review them before saving again.`,
          ),
        );
        return;
      }

      const requestId = crypto.randomUUID();
      const expectedRevision = latest.scope.revision;
      try {
        // 仅提交 title 字段，不传 members，绝不覆盖其他成员变更。
        const updated = await membersApi.mutateIntent(id, 'updateScope', {
          scopeId: localScope,
          input: {
            requestId,
            expectedRevision,
            title: trimmed,
          },
        });
        if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
        if (isScopeDeleted(updated)) {
          onDeleted?.();
          return;
        }
        authorityBaselineRef.current = { revision: updated.scope.revision };
        const updatedTitle = readScopeTitle(updated.scope);
        titleBaselineRef.current = { revision: updated.scope.revision, baseTitle: updatedTitle };
        titleDirtyRef.current = false;
        setTitleFrozenAttempt(null);
        setTitleInput(updatedTitle);
        setTitleError(null);
        setTitleNotice(updatedTitle ? t('群名已保存。', 'Group name saved.') : t('已恢复按成员自动命名。', 'The group name now uses member names again.'));
        setTitleEditing(false);
        onChanged(updated);
      } catch (e) {
        if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
        membersApi.reportError(e);
        if (isDefinitiveFailure(e)) {
          setTitleFrozenAttempt(null);
          const code = errorCodeOf(e);
          setTitleError(
            code === 'REQUEST_CONFLICT'
              ? t('群聊信息已变更。已保留输入，请重新保存。', 'Group details changed. Your edits are kept. Save again.')
              : t('群名保存失败。已保留输入，请重试。', 'Could not save the group name. Your edits are kept. Try again.'),
          );
        } else {
          // 回执未知：冻结原 requestId 与 expectedRevision，不盲目用新 ID 重发。
          setTitleFrozenAttempt({ requestId, expectedRevision, title: trimmed });
          setTitleError(t(
            '尚未确认群名是否已保存。已保留输入，不会另发新请求。请查询状态或用原请求重试。',
            'Could not confirm the name change. Your edits are kept. No new request will be sent. Check the status or retry the original request.',
          ));
        }
      }
    } finally {
      if (mountedRef.current) setTitleSaving(false);
    }
  }

  async function reconcileTitleAttempt() {
    if (!titleFrozenAttempt || titleSaving) return;
    const latest = await fetchLatestFromAuthority();
    if (!latest || !mountedRef.current) return;
    const latestTitle = readScopeTitle(latest.scope);
    if (latest.scope.revision > titleFrozenAttempt.expectedRevision && latestTitle === titleFrozenAttempt.title) {
      titleBaselineRef.current = { revision: latest.scope.revision, baseTitle: latestTitle };
      titleDirtyRef.current = false;
      setTitleFrozenAttempt(null);
      setTitleInput(latestTitle);
      setTitleError(null);
      setTitleNotice(t('已确认群名保存成功。', 'Confirmed that the group name was saved.'));
      setTitleEditing(false);
    } else if (latest.scope.revision === titleFrozenAttempt.expectedRevision) {
      setTitleError(t('管理设备尚未更新群名，可安全地用原请求重试。', 'The managing device has not updated the name yet. You can safely retry the original request.'));
    } else {
      titleBaselineRef.current = { revision: latest.scope.revision, baseTitle: latestTitle };
      setTitleFrozenAttempt(null);
      setTitleError(t('群聊信息已更新，原请求未生效。已保留输入，可重新保存。', 'Group details changed. The original request did not take effect. Your edits are kept. You can save again.'));
    }
  }

  async function retryFrozenTitleAttempt() {
    if (!titleFrozenAttempt || titleSaving) return;
    if (!membersApi || !membersApi.identity || !membersApi.transportConnected) {
      setTitleError(t(`${unavailableDevice}，请连接后用原请求重试。`, `${unavailableDevice}. Reconnect to retry the original request.`));
      return;
    }
    const id = membersApi.identity;
    const localSess = sessionKey(id);
    const frozen = titleFrozenAttempt;
    setTitleSaving(true);
    setTitleError(null);
    try {
      const updated = await membersApi.mutateIntent(id, 'updateScope', {
        scopeId: scope.scope.scopeId,
        input: {
          requestId: frozen.requestId,
          expectedRevision: frozen.expectedRevision,
          title: frozen.title,
        },
      });
      if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
      if (isScopeDeleted(updated)) {
        onDeleted?.();
        return;
      }
      authorityBaselineRef.current = { revision: updated.scope.revision };
      const updatedTitle = readScopeTitle(updated.scope);
      titleBaselineRef.current = { revision: updated.scope.revision, baseTitle: updatedTitle };
      titleDirtyRef.current = false;
      setTitleFrozenAttempt(null);
      setTitleInput(updatedTitle);
      setTitleError(null);
      setTitleNotice(updatedTitle ? t('群名已保存。', 'Group name saved.') : t('已恢复按成员自动命名。', 'The group name now uses member names again.'));
      setTitleEditing(false);
      onChanged(updated);
    } catch (e) {
      if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
      membersApi.reportError(e);
      if (isDefinitiveFailure(e)) {
        setTitleFrozenAttempt(null);
        setTitleError(t('原请求失败。已保留输入，可重新保存。', 'The original request failed. Your edits are kept. You can save again.'));
      } else {
        setTitleError(t('重试结果仍未确认，原请求仍锁定。请稍后查询状态或用原请求重试。', 'The retry is still unconfirmed. The original request remains locked. Check the status later or retry the same request.'));
      }
    } finally {
      if (mountedRef.current) setTitleSaving(false);
    }
  }

  // ————— 群成员 CAS 编辑逻辑 —————
  function startMemberEdit(latest: ScopeInfo) {
    editBaselineRef.current = { revision: latest.scope.revision };
    authorityBaselineRef.current = { revision: latest.scope.revision };
    setEditMembers(latest.scope.members.map((m) => ({ ...m })));
    setSaveMembersError(null);
    setEnterEditError(null);
    setMemberQuery('');
    setMembersFrozenAttempt(null);
    setEditMode(true);
  }

  async function enterEdit() {
    if (enteringEdit) return;
    if (!membersApi || !membersApi.identity || !membersApi.transportConnected) {
      startMemberEdit(scope);
      return;
    }
    const id = membersApi.identity;
    const localSess = sessionKey(id);
    const localScope = scope.scope.scopeId;
    setEnteringEdit(true);
    setEnterEditError(null);
    try {
      const latest = await membersApi.call(id, 'getScopeState', { scopeId: localScope });
      if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
      if (latest.scope.scopeId !== localScope) return;
      if (isScopeDeleted(latest)) {
        onDeleted?.();
        return;
      }
      onChanged(latest);
      startMemberEdit(latest);
    } catch (e) {
      if (mountedRef.current && sessionKey(membersApi.identity) === localSess) {
        setEnterEditError(t('无法读取最新成员列表，暂时无法编辑。请重试。', 'Could not load the latest member list. Try again to start editing.'));
        membersApi.reportError(e);
      }
    } finally {
      if (mountedRef.current) setEnteringEdit(false);
    }
  }

  function cancelEdit() {
    editBaselineRef.current = null;
    setMembersFrozenAttempt(null);
    setEditMembers(scope.scope.members.map((m) => ({ ...m })));
    setSaveMembersError(null);
    setMemberQuery('');
    setEditMode(false);
  }

  async function syncBaselineKeepMemberSelection() {
    if (enteringEdit || savingMembers) return;
    const latest = await fetchLatestFromAuthority();
    if (!latest || !mountedRef.current) return;
    editBaselineRef.current = { revision: latest.scope.revision };
    setMembersFrozenAttempt(null);
    setSaveMembersError(t('已同步最新群聊信息并保留选择。请再次保存成员。', 'The group is up to date. Your selection is kept. Save members again.'));
  }

  async function saveMembers() {
    if (savingMembers || membersFrozenAttempt) return;
    if (!membersApi || !membersApi.identity) {
      setSaveMembersError(t(
        `${desktop ? unavailableDevice : '未连接到群聊管理设备'}，暂时无法保存成员。已保留选择。`,
        `${desktop ? unavailableDevice : 'Not connected to the managing device'}. Your selection is kept. Reconnect to save members.`,
      ));
      return;
    }
    if (!membersApi.transportConnected) {
      setSaveMembersError(t(`${unavailableDevice}，暂时无法保存成员。已保留选择。`, `${unavailableDevice}. Your selection is kept. Reconnect to save members.`));
      return;
    }
    if (editMembers.length < 2) {
      setSaveMembersError(t('群聊至少要保留 2 个 Bot。', 'Keep at least two bots in the group.'));
      return;
    }
    const baseline = editBaselineRef.current;
    if (!baseline) {
      setSaveMembersError(t('请重新打开“管理成员”后再保存。', 'Reopen “Edit members” before saving.'));
      return;
    }
    const id = membersApi.identity;
    const localSess = sessionKey(id);
    const requestId = crypto.randomUUID();
    const frozenMembers = editMembers.map((m) => ({ ...m }));
    setSavingMembers(true);
    setSaveMembersError(null);
    try {
      const updated = await membersApi.mutateIntent(id, 'updateScope', {
        scopeId: scope.scope.scopeId,
        input: {
          requestId,
          expectedRevision: baseline.revision,
          members: frozenMembers,
        },
      });
      if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
      if (isScopeDeleted(updated)) {
        onDeleted?.();
        return;
      }
      authorityBaselineRef.current = { revision: updated.scope.revision };
      editBaselineRef.current = null;
      setMembersFrozenAttempt(null);
      setEditMode(false);
      onChanged(updated);
    } catch (e) {
      if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
      membersApi.reportError(e);
      if (isDefinitiveFailure(e)) {
        setMembersFrozenAttempt(null);
        const code = errorCodeOf(e);
        setSaveMembersError(
          code === 'REQUEST_CONFLICT'
            ? t('群聊信息已在别处更新。已保留选择，请同步最新状态后再保存。', 'Group details changed elsewhere. Your selection is kept. Sync the latest changes before saving.')
            : t('成员保存失败。已保留选择，请重试。', 'Could not save members. Your selection is kept. Try again.'),
        );
      } else {
        setMembersFrozenAttempt({
          requestId,
          expectedRevision: baseline.revision,
          members: frozenMembers,
        });
        setSaveMembersError(t(
          '尚未确认成员变更是否已保存。已保留选择，不会另发新请求。请查询状态或用原请求重试。',
          'Could not confirm the member changes. Your selection is kept. No new request will be sent. Check the status or retry the original request.',
        ));
      }
    } finally {
      if (mountedRef.current) setSavingMembers(false);
    }
  }

  async function reconcileMembersAttempt() {
    if (!membersFrozenAttempt || savingMembers) return;
    const latest = await fetchLatestFromAuthority();
    if (!latest || !mountedRef.current) return;
    const sameMembers =
      latest.scope.members.length === membersFrozenAttempt.members.length &&
      latest.scope.members.every((m, idx) => {
        const target = membersFrozenAttempt.members[idx];
        return target && m.deviceId === target.deviceId && m.botId === target.botId;
      });
    if (latest.scope.revision > membersFrozenAttempt.expectedRevision && sameMembers) {
      editBaselineRef.current = null;
      setMembersFrozenAttempt(null);
      setSaveMembersError(null);
      setEditMode(false);
    } else if (latest.scope.revision === membersFrozenAttempt.expectedRevision) {
      setSaveMembersError(t('管理设备尚未更新成员，可安全地用原请求重试。', 'The managing device has not updated the members yet. You can safely retry the original request.'));
    } else {
      editBaselineRef.current = { revision: latest.scope.revision };
      setMembersFrozenAttempt(null);
      setSaveMembersError(t('群聊信息已更新，原请求未生效。已保留选择，请核对后再保存。', 'Group details changed. The original request did not take effect. Review your retained selection before saving again.'));
    }
  }

  async function retryFrozenMembersAttempt() {
    if (!membersFrozenAttempt || savingMembers) return;
    if (!membersApi || !membersApi.identity || !membersApi.transportConnected) {
      setSaveMembersError(t(`${unavailableDevice}，请连接后用原请求重试。`, `${unavailableDevice}. Reconnect to retry the original request.`));
      return;
    }
    const id = membersApi.identity;
    const localSess = sessionKey(id);
    const frozen = membersFrozenAttempt;
    setSavingMembers(true);
    setSaveMembersError(null);
    try {
      const updated = await membersApi.mutateIntent(id, 'updateScope', {
        scopeId: scope.scope.scopeId,
        input: {
          requestId: frozen.requestId,
          expectedRevision: frozen.expectedRevision,
          members: frozen.members,
        },
      });
      if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
      if (isScopeDeleted(updated)) {
        onDeleted?.();
        return;
      }
      authorityBaselineRef.current = { revision: updated.scope.revision };
      editBaselineRef.current = null;
      setMembersFrozenAttempt(null);
      setEditMode(false);
      onChanged(updated);
    } catch (e) {
      if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
      membersApi.reportError(e);
      if (isDefinitiveFailure(e)) {
        setMembersFrozenAttempt(null);
        setSaveMembersError(t('原请求失败。已保留选择，请同步最新状态后重试。', 'The original request failed. Your selection is kept. Sync the latest changes and try again.'));
      } else {
        setSaveMembersError(t('重试结果仍未确认，原请求仍锁定。请稍后查询状态或用原请求重试。', 'The retry is still unconfirmed. The original request remains locked. Check the status later or retry the same request.'));
      }
    } finally {
      if (mountedRef.current) setSavingMembers(false);
    }
  }

  // ————— 解散并删除群聊逻辑 —————
  async function requestDeleteRoom() {
    if (preparingDelete || deleting) return;
    if (!membersApi || !membersApi.identity || !membersApi.transportConnected) {
      setDeleteError(t(`${unavailableDevice}，暂时无法解散群聊。`, `${unavailableDevice}. Reconnect to dissolve the group.`));
      return;
    }
    const id = membersApi.identity;
    const localSess = sessionKey(id);
    const localScope = scope.scope.scopeId;
    setPreparingDelete(true);
    setDeleteError(null);
    try {
      const latest = await membersApi.call(id, 'getScopeState', { scopeId: localScope });
      if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
      if (latest.scope.scopeId !== localScope) return;
      if (isScopeDeleted(latest)) {
        onDeleted?.();
        return;
      }
      authorityBaselineRef.current = { revision: latest.scope.revision };
      deleteBaselineRef.current = { revision: latest.scope.revision };
      onChanged(latest);
      setDeleteFrozenAttempt(null);
      setConfirmDeleteOpen(true);
    } catch (e) {
      if (mountedRef.current && sessionKey(membersApi.identity) === localSess) {
        setDeleteError(t('无法读取最新群聊信息。请重新读取后再确认解散。', 'Could not load the latest group details. Reload them before confirming deletion.'));
        membersApi.reportError(e);
      }
    } finally {
      if (mountedRef.current) setPreparingDelete(false);
    }
  }

  function cancelDeleteRoom() {
    if (deleting) return;
    setConfirmDeleteOpen(false);
    setDeleteFrozenAttempt(null);
    setDeleteError(null);
  }

  async function confirmDeleteRoom() {
    if (deleting) return;
    if (!membersApi || !membersApi.identity || !membersApi.transportConnected) {
      setDeleteError(t(`${unavailableDevice}，暂时无法解散群聊。`, `${unavailableDevice}. Reconnect to dissolve the group.`));
      return;
    }
    const id = membersApi.identity;
    const localSess = sessionKey(id);
    const expectedRevision =
      deleteFrozenAttempt?.expectedRevision ??
      deleteBaselineRef.current?.revision ??
      authorityBaselineRef.current?.revision ??
      scope.scope.revision;
    const attempt = deleteFrozenAttempt ?? {
      requestId: crypto.randomUUID(),
      expectedRevision,
    };
    setDeleting(true);
    setDeleteError(null);
    try {
      await membersApi.mutateIntent(id, 'deleteScope', {
        scopeId: scope.scope.scopeId,
        input: {
          requestId: attempt.requestId,
          expectedRevision: attempt.expectedRevision,
        },
      });
      if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
      dissolveConfirmWasOpenRef.current = false;
      setDeleteFrozenAttempt(null);
      setConfirmDeleteOpen(false);
      onDeleted?.();
    } catch (e) {
      if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
      membersApi.reportError(e);
      if (isDefinitiveFailure(e)) {
        setDeleteFrozenAttempt(null);
        const code = errorCodeOf(e);
        setDeleteError(
          code === 'REQUEST_CONFLICT'
            ? t('其他设备已更新群聊信息。请重新同步后再确认解散。', 'Another device updated the group. Sync again before confirming deletion.')
            : t('解散并删除群聊失败，请重试。', 'Could not dissolve and delete the group. Try again.'),
        );
      } else {
        setDeleteFrozenAttempt(attempt);
        setDeleteError(t(
          '尚未确认群聊是否已解散，不会另发新请求。请查询群状态或用原请求重试。',
          'Could not confirm whether the group was dissolved. No new request will be sent. Check group status or retry the original request.',
        ));
      }
    } finally {
      if (mountedRef.current) setDeleting(false);
    }
  }

  async function reconcileDeleteAttempt() {
    if (!deleteFrozenAttempt || deleting) return;
    if (!membersApi || !membersApi.identity || !membersApi.transportConnected) {
      setDeleteError(t(`${unavailableDevice}，请连接后查询群状态。`, `${unavailableDevice}. Reconnect to check group status.`));
      return;
    }
    const id = membersApi.identity;
    const localSess = sessionKey(id);
    setDeleting(true);
    try {
      const latest = await membersApi.call(id, 'getScopeState', { scopeId: scope.scope.scopeId });
      if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
      if (isScopeDeleted(latest)) {
        dissolveConfirmWasOpenRef.current = false;
        setDeleteFrozenAttempt(null);
        setConfirmDeleteOpen(false);
        onDeleted?.();
        return;
      }
      authorityBaselineRef.current = { revision: latest.scope.revision };
      deleteBaselineRef.current = { revision: latest.scope.revision };
      onChanged(latest);
      if (latest.scope.revision === deleteFrozenAttempt.expectedRevision) {
        setDeleteError(t('管理设备尚未解散群聊，可安全地用原请求重试。', 'The managing device has not dissolved the group yet. You can safely retry the original request.'));
      } else {
        setDeleteFrozenAttempt(null);
        setDeleteError(t('群聊信息已更新，原解散请求未生效。如仍要解散，请重新确认解散并删除。', 'Group details changed. The original request did not take effect. To dissolve and delete the group, confirm again.'));
      }
    } catch (e) {
      if (!mountedRef.current || sessionKey(membersApi.identity) !== localSess) return;
      if (errorCodeOf(e) === 'SCOPE_NOT_FOUND') {
        dissolveConfirmWasOpenRef.current = false;
        setDeleteFrozenAttempt(null);
        setConfirmDeleteOpen(false);
        onDeleted?.();
        return;
      }
      setDeleteError(t('无法查询群状态，请稍后重试。', 'Could not check group status. Try again later.'));
      membersApi.reportError(e);
    } finally {
      if (mountedRef.current) setDeleting(false);
    }
  }

  const isBusy = deleting || preparingDelete || savingMembers || enteringEdit || titleSaving;
  const trimmedTitleInput = titleInput.trim();
  const isTitleChanged = trimmedTitleInput !== savedTitle;
  const isTitleDirty = titleEditing && (isTitleChanged || Boolean(titleFrozenAttempt));
  const isMembersDirty = editMode && (!areMembersEqual(editMembers, scope.scope.members) || Boolean(membersFrozenAttempt));
  useDirtyForm(isVisible && (isTitleDirty || editMode));

  function handleStepBack(): boolean {
    if (isBusy) return true;
    if (confirmDeleteOpen) {
      cancelDeleteRoom();
      return true;
    }
    if (editMode) {
      if (isMembersDirty) {
        setDiscardConfirm('members');
      } else {
        cancelEdit();
      }
      return true;
    }
    if (titleEditing) {
      if (isTitleDirty) {
        setDiscardConfirm('title');
      } else {
        handleResetTitleInput();
        setTitleEditing(false);
      }
      return true;
    }
    return false;
  }

  const handleStepBackRef = useRef(handleStepBack);
  handleStepBackRef.current = handleStepBack;

  const hasBackSubState = confirmDeleteOpen || editMode || titleEditing || isBusy;
  const shouldInterceptBack = isVisible && hasBackSubState;
  useEffect(() => {
    if (!shouldInterceptBack) return;
    return registerOverlayBackHandler(() => {
      handleStepBackRef.current();
    });
  }, [shouldInterceptBack]);

  useEffect(() => {
    if (!isVisible) setDiscardConfirm(null);
  }, [isVisible]);

  const prevOpenRef = useRef(open);
  const pendingCloseResetRef = useRef<{ delete: boolean; members: boolean; title: boolean }>({
    delete: false,
    members: false,
    title: false,
  });
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open) {
      pendingCloseResetRef.current = { delete: false, members: false, title: false };
      return;
    }
    if (wasOpen) {
      setDiscardConfirm(null);
      setManagementOpen(false);
      pendingCloseResetRef.current = { delete: true, members: true, title: true };
    }
    const pending = pendingCloseResetRef.current;
    if (pending.delete && !deleting && !preparingDelete) {
      pending.delete = false;
      setConfirmDeleteOpen(false);
      setDeleteFrozenAttempt(null);
      setDeleteError(null);
    }
    if (pending.members && !savingMembers && !enteringEdit) {
      pending.members = false;
      editBaselineRef.current = null;
      setMembersFrozenAttempt(null);
      setEditMembers(scope.scope.members.map((m) => ({ ...m })));
      setSaveMembersError(null);
      setEnterEditError(null);
      setMemberQuery('');
      setEditMode(false);
    }
    if (pending.title && !titleSaving) {
      pending.title = false;
      titleDirtyRef.current = false;
      titleBaselineRef.current = null;
      setTitleFrozenAttempt(null);
      setTitleInput(savedTitle);
      setTitleError(null);
      setTitleNotice(null);
      setTitleEditing(false);
    }
  }, [open, deleting, preparingDelete, savingMembers, enteringEdit, titleSaving, scope.scope.members, savedTitle]);

  const candidateChoices = memberCandidates.filter(
    (b) => !editMembers.some((m) => m.deviceId === b.deviceId && m.botId === b.botId),
  );
  const query = memberQuery.trim().toLocaleLowerCase();
  const matchingCandidates = query
    ? candidateChoices.filter((bot) => `${bot.role} ${memberMetaText(bot, bots, api, t)}`.toLocaleLowerCase().includes(query))
    : candidateChoices;

  return (
    <div className="scope-settings-view" aria-label={t('群聊详情', 'Group details')}>
      <header className="scope-settings-topbar">
        <button
          type="button"
          className="conversation-chat-header__circle"
          disabled={isBusy}
          onClick={() => {
            if (handleStepBack()) return;
            onClose();
          }}
          aria-label={t('返回聊天', 'Back to chat')}
          title={t('返回聊天', 'Back to chat')}
        >
          <ArrowLeft size={20} aria-hidden="true" />
        </button>
        <h2 className="scope-settings-topbar-title">{t('群聊设置', 'Group settings')}</h2>
      </header>

      <div className="scope-settings-scroll">
        <div className="scope-settings-container">
          {/* ————— 1. 头部概览 ————— */}
          <section className="scope-settings-hero">
            <div className="scope-settings-hero-avatar">
              <ConversationGroupAvatar members={scope.scope.members} bots={bots} size={48} />
            </div>
            <div className="scope-settings-hero-text">
              <h1 className="scope-settings-hero-title">{displayTitle}</h1>
              <p className="metadata">
                {t(`${memberCount} 位成员`, `${memberCount} members`)}
                {desktop && memberDevices.length > 0 ? t(` · ${memberDevices.length} 台设备`, ` · ${memberDevices.length} ${memberDevices.length === 1 ? 'device' : 'devices'}`) : ''}
                {!savedTitle && t(' · 自动命名', ' · Auto-named')}
              </p>
            </div>
          </section>

          {!canManage ? (
            <div className="status scope-settings-status-bar" role="status">
              {!canWrite
                ? t('群聊信息只读。', 'Group details are read-only.')
                : desktop
                  ? hasAuthorityNode
                    ? t(`无法连接管理此群聊的设备：${authorityName}。`, `Cannot reach the device managing this group: ${authorityName}.`)
                    : t('无法确定群聊的管理设备。', 'The device managing this group is unknown.')
                  : t('仅群聊管理设备可修改群名、管理成员或解散群聊。', 'Only the managing device can rename, edit members or dissolve this group.')}
            </div>
          ) : !wOnline ? (
            <div className="status scope-settings-status-bar" role="status">
              {t(`${unavailableDevice}。当前输入会保留，连接后可保存。`, `${unavailableDevice}. Your edits are kept. Reconnect to save.`)}
            </div>
          ) : null}

          {syncStateError ? (
            <div className="error-banner" role="alert">
              <span>{syncStateError}</span>
              <button
                type="button"
                style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                onClick={() => void fetchLatestFromAuthority()}
                disabled={syncingState || !wOnline}
              >
                {syncingState ? t('同步中…', 'Syncing…') : t('重试同步', 'Retry sync')}
              </button>
            </div>
          ) : null}

          {/* ————— 2. 群聊名称区块 ————— */}
          <section className="scope-settings-section" aria-label={t('群聊名称', 'Group name')} hidden={!canManage && !titleEditing && !titleNotice && !titleError}>
            <div className="scope-settings-section-head">
              {isTitleChanged && <span className="scope-unsaved" role="status">{t('群名尚未保存', 'Unsaved name')}</span>}
              {canManage || titleEditing ? (
                <button
                  type="button"
                  className="secondary-button scope-title-edit-btn"
                  ref={titleEditButtonRef}
                  aria-expanded={titleEditing}
                  disabled={titleSaving || Boolean(titleFrozenAttempt)}
                  onClick={() => setTitleEditing(open => !open)}
                >
                  <Pencil size={18} aria-hidden="true" />
                  {titleEditing ? t('收起编辑', 'Hide editor') : t('修改群名', 'Rename group')}
                </button>
              ) : null}
            </div>

            {titleEditing && (
                <div className="scope-title-editor">
                  <div className="scope-title-input-row">
                    <input
                      type="text"
                      className="scope-title-input"
                      ref={titleInputRef}
                      value={titleInput}
                      maxLength={120}
                      placeholder={autoTitle || t('留空按成员自动命名', 'Leave blank to use member names')}
                      aria-label={t('群聊名称', 'Group name')}
                      disabled={!canManage || titleSaving || Boolean(titleFrozenAttempt)}
                      onChange={(e) => handleTitleInputChange(e.target.value)}
                    />
                    {canManage && titleInput.length > 0 && !titleSaving && !titleFrozenAttempt ? (
                      <button
                        type="button"
                        className="icon-button scope-title-clear-btn"
                        onClick={handleClearTitleInput}
                        title={t('清空输入，保存后恢复自动群名', 'Clear the field. Save to restore the default name.')}
                        aria-label={t('清空群名输入框', 'Clear group name field')}
                      >
                        <X size={15} />
                      </button>
                    ) : null}
                  </div>

                  {canManage ? (
                    <div className="scope-title-actions-row">
                      <span className="scope-title-hint">
                        {trimmedTitleInput.length === 0
                          ? t(`留空保存将使用：${autoTitle}`, `Save blank to use: ${autoTitle}`)
                          : `${trimmedTitleInput.length} / 120`}
                      </span>
                      <ActionBar align="end" className="scope-title-buttons">
                        {titleDirtyRef.current && isTitleChanged && !titleFrozenAttempt ? (
                          <button
                            type="button"
                            className="secondary-button scope-compact-btn"
                            disabled={titleSaving}
                            onClick={handleResetTitleInput}
                          >
                            {t('放弃修改', 'Discard changes')}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="primary-button scope-compact-btn"
                          disabled={!wOnline || titleSaving || !isTitleChanged || Boolean(titleFrozenAttempt)}
                          onClick={() => void saveTitle()}
                        >
                          <Check size={14} aria-hidden="true" />
                          {titleSaving
                            ? t('保存中…', 'Saving…')
                            : trimmedTitleInput === '' && savedTitle !== ''
                              ? t('恢复默认群名', 'Restore default name')
                              : t('保存群名', 'Save name')}
                        </button>
                      </ActionBar>
                    </div>
                  ) : null}
                </div>
            )}

            {titleNotice ? (
              <div className="status scope-settings-notice" role="status">
                {titleNotice}
              </div>
            ) : null}

            {titleError ? (
              <div className="error-banner" role="alert">
                <span>{titleError}</span>
                {titleFrozenAttempt ? (
                  <span className="scope-inline-banner-actions">
                    <button
                      type="button"
                      style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                      onClick={() => void reconcileTitleAttempt()}
                      disabled={titleSaving || syncingState || !wOnline}
                    >
                      {t('查询最新状态', 'Check status')}
                    </button>
                    <button
                      type="button"
                      style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                      onClick={() => void retryFrozenTitleAttempt()}
                      disabled={titleSaving || !wOnline}
                    >
                      {t('用原请求重试', 'Retry original request')}
                    </button>
                  </span>
                ) : null}
              </div>
            ) : null}
          </section>

          {/* ————— 3. 群成员区块：自然名称与设备信息，CAS 添加/移除（最少 2 位） ————— */}
          <section className="scope-settings-section" aria-label={t('群成员', 'Members')}>
            <div className="scope-settings-section-head">
              <span className="scope-settings-section-label">
                {editMode ? t(`已选 ${editMembers.length} 位成员`, `${editMembers.length} selected`) : t('群成员', 'Members')}
              </span>
              {canManage && !editMode ? (
                <button
                  type="button"
                  className="secondary-button scope-compact-btn scope-member-edit-btn"
                  onClick={() => void enterEdit()}
                  disabled={enteringEdit}
                >
                  {enteringEdit ? <RefreshCw size={18} aria-hidden="true" className="scope-spin" /> : <Pencil size={18} aria-hidden="true" />}
                  {enteringEdit ? t('读取最新成员…', 'Loading members…') : t('管理成员', 'Edit members')}
                </button>
              ) : null}
            </div>

            {enterEditError ? (
              <div className="error-banner" role="alert">
                <span>{enterEditError}</span>
                <button
                  type="button"
                  style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                  onClick={() => void enterEdit()}
                  disabled={enteringEdit}
                >
                  {t('重试读取成员', 'Reload members')}
                </button>
              </div>
            ) : null}

            <div className="scope-settings-card">
              <ul className="member-list scope-settings-member-list">
                {(editMode ? editMembers : scope.scope.members).map((m) => {
                  const name = conversationMemberName(m, bots, t);
                  const meta = memberMetaText(m, bots, api, t);
                  return (
                    <li key={`${m.deviceId}:${m.botId}`} className="member-row scope-settings-member-row">
                      <span className="member-row-avatar">{memberAvatar(m, bots, 36)}</span>
                      <span className="member-row-text scope-settings-member-info">
                        <span className="entity-title scope-settings-member-name">{name}</span>
                        {meta ? <span className="scope-settings-member-meta">{meta}</span> : null}
                      </span>
                      {editMode ? (
                        <button
                          type="button"
                          className="icon-button"
                          disabled={savingMembers || Boolean(membersFrozenAttempt)}
                          title={t(`移除成员 ${name}`, `Remove ${name}`)}
                          aria-label={t(`移除成员 ${name}`, `Remove ${name}`)}
                          onClick={() => {
                            setEditMembers(
                              editMembers.filter((x) => !(x.deviceId === m.deviceId && x.botId === m.botId)),
                            );
                            if (saveMembersError && !membersFrozenAttempt) setSaveMembersError(null);
                          }}
                        >
                          <X size={15} />
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>

              {editMode ? (
                <>
                  {editMembers.length < 2 ? (
                    <div className="scope-settings-min-warning" role="status">
                      {t('群聊至少要保留 2 个 Bot。', 'Keep at least two bots in the group.')}
                    </div>
                  ) : null}

                  <div className="scope-settings-candidates-block">
                    <span className="scope-settings-candidates-title">{t('添加成员', 'Add members')}</span>
                    {desktop && candidateChoices.length > 0 ? (
                      <input
                        className="scope-member-search"
                        type="search"
                        placeholder={t('搜索 Bot 或设备', 'Search bots or devices')}
                        aria-label={t('搜索可添加的成员', 'Find members to add')}
                        value={memberQuery}
                        onChange={(e) => setMemberQuery(e.target.value)}
                      />
                    ) : null}
                    {matchingCandidates.length > 0 ? (
                      <div className="member-quick-row scope-settings-candidates-grid">
                        {matchingCandidates.map((b) => {
                          const meta = memberMetaText(b, bots, api, t);
                          const displayRole = b.role.trim() || t('未命名 Bot', 'Unnamed bot');
                          return (
                            <button
                              key={`${b.deviceId}:${b.botId}`}
                              type="button"
                              className="member-chip scope-candidate-chip"
                              disabled={savingMembers || Boolean(membersFrozenAttempt)}
                              title={t(`添加成员 ${displayRole}`, `Add ${displayRole}`)}
                              onClick={() => {
                                setEditMembers([...editMembers, { deviceId: b.deviceId, botId: b.botId }]);
                                if (saveMembersError && !membersFrozenAttempt) setSaveMembersError(null);
                              }}
                            >
                              {memberAvatar(b, bots, 26)}
                              <span className="scope-candidate-chip-text">
                                <span className="member-chip-name">{displayRole}</span>
                                {meta ? <span className="scope-candidate-chip-meta">{meta}</span> : null}
                              </span>
                              <Plus size={14} aria-hidden="true" className="scope-candidate-chip-plus" />
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <span className="hint">{candidateChoices.length ? t('没有匹配的 Bot', 'No matching bots') : t('所有可用 Bot 均已入群', 'All available bots are in this group')}</span>
                    )}
                  </div>

                  {!wOnline && !desktop ? (
                    <div className="status scope-settings-inner-status">
                      {t('连接后可保存成员变更，当前选择已保留。', 'Your selection is kept. Reconnect to save member changes.')}
                    </div>
                  ) : null}

                  {saveMembersError ? (
                    <div className="error-banner scope-settings-inner-banner" role="alert">
                      <span>{saveMembersError}</span>
                      {membersFrozenAttempt ? (
                        <span className="scope-inline-banner-actions">
                          <button
                            type="button"
                            style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                            onClick={() => void reconcileMembersAttempt()}
                            disabled={savingMembers || syncingState || !wOnline}
                          >
                            {t('查询最新状态', 'Check status')}
                          </button>
                          <button
                            type="button"
                            style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                            onClick={() => void retryFrozenMembersAttempt()}
                            disabled={savingMembers || !wOnline}
                          >
                            {t('用原请求重试', 'Retry original request')}
                          </button>
                        </span>
                      ) : (
                        <span className="scope-inline-banner-actions">
                          <button
                            type="button"
                            style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                            onClick={() => void syncBaselineKeepMemberSelection()}
                            disabled={savingMembers || enteringEdit || syncingState || !wOnline}
                          >
                            {t('同步最新状态', 'Sync latest changes')}
                          </button>
                        </span>
                      )}
                    </div>
                  ) : null}

                  <ActionBar align="end" className="scope-settings-edit-actions">
                    <button
                      type="button"
                      className="secondary-button scope-compact-btn"
                      disabled={savingMembers}
                      onClick={cancelEdit}
                    >
                      {t('取消编辑', 'Cancel')}
                    </button>
                    <button
                      type="button"
                      className="primary-button scope-compact-btn"
                      disabled={savingMembers || Boolean(membersFrozenAttempt) || !wOnline || (desktop && editMembers.length < 2)}
                      onClick={() => void saveMembers()}
                    >
                      {savingMembers ? t('保存中…', 'Saving…') : t('保存成员', 'Save members')}
                    </button>
                  </ActionBar>
                </>
              ) : null}
            </div>
          </section>

          {/* ————— 4. 可折叠危险操作区：解散并删除群聊 ————— */}
          {canManage ? (
            <section className="scope-settings-section" aria-label={t('解散并删除群聊', 'Dissolve and delete group')}>
              <div className="scope-settings-card">
                <button
                  ref={dissolveToggleButtonRef}
                  type="button"
                  className="scope-settings-management-row"
                  aria-expanded={managementOpen}
                  disabled={preparingDelete || deleting || confirmDeleteOpen}
                  onClick={() => setManagementOpen(open => !open)}
                >
                  <Trash2 size={18} aria-hidden="true" />
                  <span>{t('解散并删除群聊', 'Dissolve and delete group')}</span>
                  <ChevronRight className="scope-settings-management-chevron" size={16} aria-hidden="true" />
                </button>

                {managementOpen && !confirmDeleteOpen ? (
                  <div className="scope-delete-confirm-card">
                    <p className="scope-delete-confirm-desc">
                      {t('所有参与设备上的群聊与全部历史记录将永久删除，无法恢复。', 'This permanently deletes the group and its entire history on all participating devices. This cannot be undone.')}
                    </p>
                    {deleteError ? (
                      <div className="error-banner" role="alert">
                        <span>{deleteError}</span>
                        <button
                          type="button"
                          style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                          onClick={() => void requestDeleteRoom()}
                          disabled={preparingDelete || !wOnline}
                        >
                          {t('重试读取群状态', 'Reload group status')}
                        </button>
                      </div>
                    ) : null}
                    <ActionBar align="end">
                      <button
                        ref={dissolveTriggerButtonRef}
                        type="button"
                        className="secondary-button danger-outline scope-compact-btn"
                        disabled={preparingDelete || deleting || !wOnline}
                        onClick={() => void requestDeleteRoom()}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                        {preparingDelete ? t('正在读取群状态…', 'Loading group…') : t('解散并删除群聊', 'Dissolve and delete group')}
                      </button>
                    </ActionBar>
                  </div>
                ) : null}

                {managementOpen && confirmDeleteOpen ? (
                  <div
                    role="region"
                    aria-labelledby={dissolveHeadingId}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && !deleting) {
                        e.preventDefault();
                        e.stopPropagation();
                        cancelDeleteRoom();
                      }
                    }}
                    className="scope-delete-confirm-card"
                  >
                    <div className="scope-delete-confirm-head">
                      <Trash2 size={16} aria-hidden="true" />
                      <strong id={dissolveHeadingId} ref={dissolveConfirmHeadingRef} tabIndex={-1}>
                        {t(`确认解散并删除群聊「${displayTitle}」？`, `Dissolve and delete “${displayTitle}”?`)}
                      </strong>
                    </div>
                    <p className="scope-delete-confirm-desc">
                      {desktop
                        ? t(`解散涉及 ${deviceSummary}。群聊历史和成员关系会被永久删除，且不可恢复。`, `This permanently deletes chat history and membership on ${deviceSummary}. This cannot be undone.`)
                        : t('所有设备上的群聊历史消息与成员关系都会永久删除，且不可恢复。', 'This permanently deletes group history and membership on all devices. This cannot be undone.')}
                    </p>
                    {deleteError ? (
                      <div className="error-banner" role="alert">
                        <span>{deleteError}</span>
                        {deleteFrozenAttempt ? (
                          <span className="scope-inline-banner-actions">
                            <button
                              type="button"
                              style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                              onClick={() => void reconcileDeleteAttempt()}
                              disabled={deleting || !wOnline}
                            >
                              {t('查询群状态', 'Check group status')}
                            </button>
                            <button
                              type="button"
                              style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                              onClick={() => void confirmDeleteRoom()}
                              disabled={deleting || !wOnline}
                            >
                              {t('用原请求重试', 'Retry original request')}
                            </button>
                          </span>
                        ) : (
                          <span className="scope-inline-banner-actions">
                            <button
                              type="button"
                              style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                              onClick={() => void requestDeleteRoom()}
                              disabled={preparingDelete || deleting || !wOnline}
                            >
                              {t('重新同步状态', 'Sync again')}
                            </button>
                          </span>
                        )}
                      </div>
                    ) : null}
                    <ActionBar
                      align="end"
                      className="confirm-delete-actions scope-delete-confirm-actions"
                    >
                      <button
                        ref={dissolveCancelButtonRef}
                        type="button"
                        className="secondary-button scope-compact-btn"
                        disabled={deleting}
                        onClick={cancelDeleteRoom}
                      >
                        {t('取消解散', 'Cancel')}
                      </button>
                      <button
                        type="button"
                        className="primary-button danger-button scope-compact-btn"
                        disabled={deleting || !wOnline}
                        onClick={() => void confirmDeleteRoom()}
                      >
                        {deleting ? t('正在解散并删除…', 'Deleting…') : t('确认解散并删除', 'Dissolve and delete')}
                      </button>
                    </ActionBar>
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}
        </div>
      </div>

      <ConfirmDialog
        open={isVisible && discardConfirm !== null}
        title={t('放弃未保存的修改？', 'Discard unsaved changes?')}
        description={
          discardConfirm === 'members'
            ? t('返回将放弃未保存的成员变更。', 'Going back discards unsaved changes to group members.')
            : t('返回将放弃未保存的群名修改。', 'Going back discards unsaved changes to the group name.')
        }
        danger
        busy={isBusy}
        confirmLabel={t('放弃修改', 'Discard changes')}
        cancelLabel={t('继续编辑', 'Keep editing')}
        onCancel={() => {
          if (!isBusy) setDiscardConfirm(null);
        }}
        onConfirm={() => {
          if (isBusy) return;
          const target = discardConfirm;
          setDiscardConfirm(null);
          if (target === 'members') {
            cancelEdit();
          } else if (target === 'title') {
            setTitleFrozenAttempt(null);
            handleResetTitleInput();
            setTitleEditing(false);
          }
        }}
      />
    </div>
  );
}
