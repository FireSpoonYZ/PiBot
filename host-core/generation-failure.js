import { defineDoc, defineDocFamily, SessionFailed } from '@earendil-works/pi-durable';
import { mergeTurnNotices } from './turn-notices.js';

// 一次生成任务的安全失败诊断（Host 准备错误或已识别的上游错误），供 work 对账与 LIVE 投影消费。
// 会话作用域 + 家族键 String(generationTaskId)：不用任务作用域，任务终态回收后
// 诊断仍可读；generation 重启换 taskId 时保留旧诊断键，互不覆盖。
export const GenerationFailureState = defineDocFamily({
  kind: 'host.generation-failure',
  version: 1,
  scope: 'conversation',
  family: true,
  history: 'latest',
  fork: 'initial',
  initial: () => ({ failure: null }),
  checkpointWhen: () => false,
});

// 会话级 rewindable 非阻断轮次告警（按 taskId 分桶）；edit 分叉自动 asOf 裁剪，健康轮零写入。
export const TurnNoticeState = defineDoc({
  kind: 'host.turn-notices',
  version: 1,
  scope: 'conversation',
  history: 'rewindable',
  fork: 'asOf',
  initial: () => ({ byTaskId: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 63,
});

const MAX_TURN_NOTICE_TASKS = 256;

export function readTaskTurnNotices(doc, taskId) {
  const byTaskId = doc?.byTaskId;
  if (taskId == null || !byTaskId || typeof byTaskId !== 'object' || Array.isArray(byTaskId)) return [];
  const key = String(taskId);
  return Object.hasOwn(byTaskId, key) ? mergeTurnNotices(byTaskId[key]) : [];
}

/** 持久化当前生成任务的非阻断安全告警；SessionFailed 原样上抛，其他异常不阻断普通聊天。 */
export async function recordTurnNotices(harness, api, notices, context) {
  const incoming = mergeTurnNotices(notices);
  if (incoming.length === 0 || typeof harness?.commit !== 'function' || api?.conversationId == null || api?.taskId == null) {
    return false;
  }
  const taskKey = String(api.taskId);
  try {
    return await harness.commit(async (tx) => {
      const doc = await tx.doc(TurnNoticeState, api.conversationId);
      if (!doc.byTaskId || typeof doc.byTaskId !== 'object' || Array.isArray(doc.byTaskId)) {
        doc.byTaskId = {};
      }
      const existing = Object.hasOwn(doc.byTaskId, taskKey) ? mergeTurnNotices(doc.byTaskId[taskKey]) : [];
      const merged = mergeTurnNotices(existing, incoming);
      if (merged.length === existing.length && merged.every((n, i) => n.code === existing[i].code && n.impact === existing[i].impact)) {
        return false;
      }
      doc.byTaskId[taskKey] = merged;
      const keys = Object.keys(doc.byTaskId);
      for (let i = 0; i < keys.length - MAX_TURN_NOTICE_TASKS; i += 1) {
        if (keys[i] !== taskKey) delete doc.byTaskId[keys[i]];
      }
      return true;
    }, context);
  } catch (err) {
    if (err instanceof SessionFailed) throw err;
    return false;
  }
}
