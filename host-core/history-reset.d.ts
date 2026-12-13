import type { BotLastReply, ContextStatus } from './index.js';

export function botAfterClear<T extends { lastPreview?: string | null; lastReply?: BotLastReply }>(
  bot: T, cutoff: number, confirmed?: boolean,
): T;

export function contextStatusAfterClear(report: ContextStatus | null, cutoff: number): ContextStatus | null;
