import { botDirectoryKey, createBotSyncState, toBotDirectoryEntry } from '../../host-core/bot-directory-sync.js';
import type { BotDirectoryEntry } from '../../host-core/index.js';
import type { BotSyncResponse } from '../../center-contract/index.js';
import { readPoint } from '../../web/src/gbot-ui/readingState.ts';

export function chatKey(bot: BotDirectoryEntry) {
  return botDirectoryKey(bot.deviceId, bot.botId);
}

export function createChatDirectory(
  getBotSync: (cursor?: { epoch?: string; sinceSeq?: number }) => Promise<BotSyncResponse>,
) {
  const state = createBotSyncState();
  let bots: BotDirectoryEntry[] = [];
  return async () => {
    const cursor = state.getCursor();
    let result = state.apply(await getBotSync(cursor));
    if (!result.ok && cursor.epoch) result = state.apply(await getBotSync());
    if (!result.ok) throw new Error('Invalid bot directory');
    // Keep references on empty polls. Device-only diffs still change availability.
    if (result.mode === 'snapshot' || result.changedDeviceIds.size) {
      bots = state.getBots().filter(bot => !bot.archivedAt).map(bot => toBotDirectoryEntry(bot));
    }
    return bots;
  };
}

export function selectChat(bots: BotDirectoryEntry[], current: string | null, compact: boolean) {
  if (current && bots.some(bot => chatKey(bot) === current)) return current;
  const first = !compact && (bots.find(bot => bot.online) ?? bots[0]);
  return first ? chatKey(first) : null;
}

// A changed preview can be the user's own message. Only a completed Host reply counts.
export function newReplies(previous: BotDirectoryEntry[], bots: BotDirectoryEntry[]) {
  const before = new Map(previous.map(bot => [chatKey(bot), bot]));
  return bots.filter(bot => {
    const key = chatKey(bot);
    const old = before.get(key);
    if (!old || !bot.lastReply || old.primaryConversationId !== bot.primaryConversationId) return false;
    const next = readPoint({ key, primaryConversationId: bot.primaryConversationId, lastReply: bot.lastReply });
    if (!next?.stream) return false;
    if (!old.lastReply) return true;
    const prior = readPoint({ key, primaryConversationId: old.primaryConversationId, lastReply: old.lastReply });
    return prior?.stream === next.stream && next.position > prior.position;
  });
}
