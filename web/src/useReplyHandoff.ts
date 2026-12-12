import { useLayoutEffect, useReducer, useRef } from 'react';
import type { BotLiveState } from '../../host-core/index.js';
import type { ChatToolCallItem, ChatTurn } from './chatTurnModel.ts';
import { readHistoryEntryId } from './history.ts';

type ReplyLive = Pick<BotLiveState, 'busy' | 'lastEntryId' | 'activity' | 'durableWaits' | 'tools'>;
type ReplyHandoff = {
  scope: string;
  userId: string;
  requestId: string;
  userIndex: number;
  lastEntryId: number;
  busy: boolean;
  reply: ChatTurn;
};

// 只认没有交互、跨会话投递或子调用语义的普通工具；未知工具不猜。
const plainTools = new Set(['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls', 'tool_search']);

function plainTool(tool: ChatToolCallItem): boolean {
  return plainTools.has(tool.name) && (tool.status === 'running' || tool.status === 'done') &&
    (!tool.outcome || tool.outcome === 'ok') && !tool.error && !tool.presentation &&
    !tool.presentationLive && !tool.durableWait && !tool.sendTo && !tool.parentCallId &&
    !tool.children && !tool.nestedCallsTruncated;
}

function pendingReply(reply: ChatTurn): ChatTurn {
  // 结果未到时不报成功或结果缺失，也不继续显示「调用中」。
  const settled = new Map<ChatToolCallItem, ChatToolCallItem>();
  const settle = (tool: ChatToolCallItem): ChatToolCallItem => {
    if (tool.status !== 'running') return tool;
    if (!settled.has(tool)) settled.set(tool, { ...tool, status: 'settling' });
    return settled.get(tool)!;
  };
  return {
    ...reply,
    isStreaming: false,
    tools: reply.tools?.map(settle),
    blocks: reply.blocks?.map(block => block.kind === 'tools' ? { ...block, tools: block.tools.map(settle) } : block),
  };
}

export function nextReplyHandoff(
  previous: ReplyHandoff | null,
  turns: ChatTurn[],
  scope: string,
  live: ReplyLive | null | undefined,
  enabled: boolean,
): ReplyHandoff | null {
  if (!enabled || !live?.activity || live.activity.webhookStopPending || live.activity.error ||
      live.durableWaits?.length || live.tools?.some(tool => tool.presentation)) return null;
  const { busy, activity } = live;
  const lastEntryId = readHistoryEntryId(live.lastEntryId);
  const userIndex = turns.length - (busy ? 2 : 1);
  const user = turns[userIndex];
  if (lastEntryId === undefined || user?.role !== 'user' || user.entryId > lastEntryId ||
      user.dmChannel || user.collaborative || user.attribution?.kind !== 'user' ||
      user.attribution.channel !== 'primary' || !user.attribution.messageId) return null;

  if (busy) {
    const reply = turns.at(-1)!;
    const attr = reply.attribution;
    if (activity.phase !== 'running' || activity.source !== 'primary' ||
        activity.requestId !== user.attribution.messageId ||
        reply.role !== 'assistant' || reply.id !== 'live-assistant' || !reply.renderKey ||
        reply.dmChannel || reply.collaborative || reply.error || reply.attachments?.length ||
        reply.bodyParts?.length || reply.publishedFiles?.length ||
        (attr && (attr.kind !== 'bot' || attr.channel !== 'primary' ||
          (attr.replyTo && attr.replyTo !== activity.requestId))) ||
        reply.tools?.some(tool => !plainTool(tool)) ||
        reply.blocks?.some(block => block.kind === 'tools' && !block.tools.every(plainTool))) return null;
    return { scope, userIndex, userId: user.id, requestId: user.attribution.messageId, lastEntryId, busy, reply };
  }

  if (!previous || previous.scope !== scope || activity.phase !== 'idle' || activity.source !== null ||
      activity.requestId !== null || previous.userIndex !== userIndex ||
      previous.userId !== user.id || previous.requestId !== user.attribution.messageId) return null;
  if (!previous.busy) return lastEntryId === previous.lastEntryId ? previous : null;
  if (lastEntryId <= previous.lastEntryId) return null;
  return { ...previous, busy, lastEntryId, reply: pendingReply(previous.reply) };
}

/** 仅用于展示和阅读位置判断，不回写历史、已读或授权状态。 */
export function useReplyHandoff(
  turns: ChatTurn[],
  scope: string,
  live: ReplyLive | null | undefined,
  enabled: boolean,
): ChatTurn[] {
  const committed = useRef<ReplyHandoff | null>(null);
  const [, expire] = useReducer(n => n + 1, 0);
  const next = nextReplyHandoff(committed.current, turns, scope, live, enabled);
  useLayoutEffect(() => {
    committed.current = next;
    if (!next || next.busy) return;
    const timer = setTimeout(() => {
      committed.current = null;
      expire();
    }, 1000);
    return () => clearTimeout(timer);
  }, [next]);
  return next && !next.busy ? [...turns, next.reply] : turns;
}
