import type { PendingBusinessKey } from '../../../host-core/index.js';
import type { DesktopIdentity } from './types.ts';

/** A relay routes each call to its frozen target; a local connection has only one target. */
export function sameBrokerSession(a: DesktopIdentity | null | undefined, b: DesktopIdentity | null | undefined): boolean {
  return !!a && !!b && a.profileId === b.profileId && a.kind === b.kind && a.generation === b.generation &&
    (a.kind === 'relay' || a.targetDeviceId === b.targetDeviceId);
}

export function sameBrokerTarget(a: DesktopIdentity | null | undefined, b: DesktopIdentity | null | undefined): boolean {
  return sameBrokerSession(a, b) && a?.targetDeviceId === b?.targetDeviceId;
}

export function sameBusinessKey(record: PendingBusinessKey, input: PendingBusinessKey): boolean {
  return record.targetDeviceId === input.targetDeviceId && (input.kind === 'primary'
    ? record.kind === 'primary' && record.botId === input.botId && record.requestId === input.requestId
    : record.kind === 'room' && record.scopeId === input.scopeId && record.messageId === input.messageId);
}
