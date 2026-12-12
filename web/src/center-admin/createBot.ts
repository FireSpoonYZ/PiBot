import { applyBotModelOverridePatch } from '../../../center-contract/model-selection.js';
import type { BotModelConfig, CenterBotRef, CenterCreateBotRequest, CenterDevice } from './types';

export function initialBotModelPatch(cfg: BotModelConfig, modelRef: string, t: (zh: string, en: string) => string) {
  if (cfg.overrides.modelRef === modelRef) return null;
  if (cfg.revision !== 0) throw new Error(t('模型配置已变更，未覆盖。', 'Model settings changed; they were not overwritten.'));
  return { expectedRevision: cfg.revision, value: applyBotModelOverridePatch(cfg.overrides, { modelRef }) };
}

interface BotCreateAttempt {
  device: Pick<CenterDevice, 'deviceId' | 'name'>;
  body: CenterCreateBotRequest & { requestId: string };
  modelRef: string;
}

export function botCreateAttempt({ deviceId, name }: CenterDevice, form: FormData, requestId: string): BotCreateAttempt {
  const description = String(form.get('description') ?? '').trim();
  const cwd = String(form.get('cwd') ?? '').trim();
  return {
    device: { deviceId, name },
    body: {
      requestId,
      role: String(form.get('role') ?? '').trim(),
      ...(description && { description }),
      ...(cwd && { cwd }),
      makePrimary: form.has('makePrimary'),
    },
    modelRef: String(form.get('modelRef') ?? ''),
  };
}

export type BotCreation =
  | { status: 'sending' | 'unconfirmed'; attempt: BotCreateAttempt }
  | { status: 'created' | 'setting-model' | 'model-unconfirmed'; bot: CenterBotRef; detail?: string };

export function pendingBotCreation(records: readonly BotCreation[], deviceId: string) {
  return records.some(record => 'attempt' in record && record.attempt.device.deviceId === deviceId);
}

export function botCreateReceipt(attempt: BotCreateAttempt, bot?: CenterBotRef, error?: unknown): BotCreation | null {
  if (bot && bot.deviceId === attempt.device.deviceId && typeof bot.botId === 'string' && bot.botId.trim()) {
    return { status: attempt.modelRef ? 'setting-model' : 'created', bot };
  }
  // Center also reports a lost fetch response as CENTER_OFFLINE, not evidence of rejection.
  const { code, outcome } = (error ?? {}) as { code?: string; outcome?: string };
  if (outcome === 'not-sent' || ((outcome === undefined || outcome === 'responded') &&
      (code === 'INVALID_ARGUMENT' || code === 'INVALID_CWD' || code === 'INVALID_INPUT'))) return null;
  return { status: 'unconfirmed', attempt };
}

// Offline recovery can remount Devices before the original POST settles. Keep pending results in the same Center cache, not persistent storage.
export function createBotRecords() {
  let records: BotCreation[] = [];
  const listeners = new Set<() => void>();
  return {
    read: () => records,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    replace(previous: BotCreation | null, next: BotCreation | null) {
      if (previous && !records.includes(previous)) return;
      records = records.filter(record => record !== previous);
      if (next) records.push(next);
      for (const listener of listeners) listener();
    },
  };
}
