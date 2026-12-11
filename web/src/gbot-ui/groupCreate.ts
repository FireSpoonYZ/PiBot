import type { MessageMember, ScopeCreateInput } from '../../../host-core/index.js';

const MAX_GROUP_MEMBERS = 64;

interface GroupCreateDraft {
  members: readonly MessageMember[];
  title: string;
}

export interface FrozenGroupCreateAttempt extends Omit<ScopeCreateInput, 'kind'> {
  targetDeviceId: string;
}

export function toggleGroupMember(members: MessageMember[], { deviceId, botId }: MessageMember): MessageMember[] {
  if (members.some(m => m.botId === botId)) return members.filter(m => m.botId !== botId);
  if (members.length >= MAX_GROUP_MEMBERS) return members;
  return [...members, { deviceId, botId }];
}

export function prepareGroupCreateDraft(
  members: readonly MessageMember[],
  rawTitle: string,
): GroupCreateDraft | { error: { zh: string; en: string } } {
  if (members.length < 2) {
    return { error: { zh: '群聊至少需要选择 2 个 Bot。', en: 'Select at least 2 bots for a group chat.' } };
  }
  if (members.length > MAX_GROUP_MEMBERS) {
    return { error: { zh: '群聊最多支持 64 个成员。', en: 'A group chat supports up to 64 bots.' } };
  }
  const title = rawTitle.trim();
  if ([...title].length > 120) {
    return { error: { zh: '群名称最多 120 个字符。', en: 'Group name must be 120 characters or fewer.' } };
  }
  return { members, title };
}

export function pickGroupAuthorityDeviceId(
  members: readonly MessageMember[],
  currentDeviceId: string | null | undefined,
  canWrite: (deviceId: string) => boolean,
): string {
  if (currentDeviceId && members.some(m => m.deviceId === currentDeviceId) && canWrite(currentDeviceId)) {
    return currentDeviceId;
  }
  return members.find(m => canWrite(m.deviceId))?.deviceId ?? '';
}

export function freezeGroupCreateAttempt(
  { title, members }: GroupCreateDraft,
  targetDeviceId: string,
  requestId: string,
): FrozenGroupCreateAttempt {
  return {
    requestId,
    targetDeviceId,
    ...(title ? { title } : {}),
    members: members.map(({ deviceId, botId }) => ({ deviceId, botId })),
  };
}

export function groupCreateInput({ requestId, members, title }: FrozenGroupCreateAttempt): ScopeCreateInput {
  return { requestId, kind: 'room', members, ...(title ? { title } : {}) };
}
