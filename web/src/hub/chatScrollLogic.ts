import type { ChatTurn } from '../chatTurnModel';
import type { ChatScrollAnchor } from '../screens/types';

export interface ChatScrollMetrics {
  targetKey: string;
  turnsCount: number;
  latestTurnId: string;
  latestTurnLen: number;
  latestTurnTools: number;
  generatingLen: number;
  liveToolName: string;
  failureNotice: string;
}

export function chatScrollMetrics(
  targetKey: string,
  turns: readonly ChatTurn[],
  generatingLen: number,
  liveToolName: string | null,
  slotFailure?: { detail?: string },
): ChatScrollMetrics {
  const tail = turns.at(-1);
  return {
    targetKey,
    turnsCount: turns.length,
    latestTurnId: tail?.renderKey ?? tail?.id ?? '',
    latestTurnLen: tail?.text.length ?? 0,
    latestTurnTools: tail?.tools?.length ?? 0,
    generatingLen,
    liveToolName: liveToolName ?? '',
    failureNotice: tail?.error || (slotFailure ? slotFailure.detail || 'failed' : ''),
  };
}

interface ChatAutoScrollInput {
  prev: ChatScrollMetrics | null;
  current: ChatScrollMetrics;
  savedAnchor: ChatScrollAnchor | undefined;
  pendingRestore: { targetKey: string; anchor: ChatScrollAnchor } | null;
  stickToBottom: boolean;
  searchOpen: boolean;
}

type ChatAutoScrollAction =
  | { type: 'restore-anchor'; anchor: ChatScrollAnchor }
  | { type: 'force-bottom' | 'reset-empty' | 'show-jump-pill' | 'noop' };

function hasChatAnyContent(metrics: ChatScrollMetrics): boolean {
  return (
    metrics.turnsCount > 0 ||
    metrics.generatingLen > 0 ||
    Boolean(metrics.liveToolName) ||
    Boolean(metrics.failureNotice)
  );
}

export function hasIncomingChatContent(
  prev: ChatScrollMetrics,
  current: ChatScrollMetrics,
): boolean {
  // Removing the tail can expose an older, longer turn with a different key.
  if (current.turnsCount < prev.turnsCount) return false;
  return (
    current.turnsCount > prev.turnsCount ||
    (Boolean(current.latestTurnId) && current.latestTurnId !== prev.latestTurnId) ||
    current.latestTurnLen > prev.latestTurnLen ||
    current.latestTurnTools > prev.latestTurnTools ||
    current.generatingLen > prev.generatingLen ||
    (Boolean(current.liveToolName) && current.liveToolName !== prev.liveToolName) ||
    (Boolean(current.failureNotice) && current.failureNotice !== prev.failureNotice)
  );
}

// Resize-driven sticking belongs to useStickToBottom.
export function decideChatAutoScroll(input: ChatAutoScrollInput): ChatAutoScrollAction {
  const { prev, current, savedAnchor, pendingRestore } = input;
  if (!prev || prev.targetKey !== current.targetKey) {
    return savedAnchor ? { type: 'restore-anchor', anchor: savedAnchor } : { type: 'force-bottom' };
  }
  if (pendingRestore?.targetKey === current.targetKey) {
    return { type: 'restore-anchor', anchor: pendingRestore.anchor };
  }
  if (!hasChatAnyContent(current)) return { type: 'reset-empty' };
  if (!input.stickToBottom && !input.searchOpen && hasIncomingChatContent(prev, current)) {
    return { type: 'show-jump-pill' };
  }
  return { type: 'noop' };
}
