// host-core/remote-live-client.js
//
// 远程控制连接的实时订阅辅助：管理 live 订阅生命周期、帧语义校验、每订阅
// 最新单个完整快照缓存与拉式迭代器。不创建模型会话；取消只发送 live-cancel，
// 绝不向 Host 透传自由错误字符串。
import { randomUUID } from 'node:crypto';
import { routeShowerPacket } from './shower-stream-packet.js';
import { inputMessage, receiveShowerMessage } from './shower-rustdesk.js';
import { assertId } from './message-protocol.js';
import {
  LIVE_MAX_CLIENT_SUBSCRIPTIONS,
  LIVE_MAX_CLIENT_SCOPE_SUBSCRIPTIONS,
  LIVE_OPEN_TIMEOUT_MS,
  normalizeLiveExtensions,
  normalizeLiveTarget,
  normalizeLiveFrame,
} from './remote-live-protocol.js';
import { MAX_SCOPE_DIRECTORY_DELETED } from './scope-protocol.js';

function isAbortSignal(signal) {
  return (
    signal &&
    typeof signal.aborted === 'boolean' &&
    typeof signal.addEventListener === 'function' &&
    typeof signal.removeEventListener === 'function'
  );
}

/**
 * 把实时订阅管理挂到 openRemoteControl 返回的 client 上。hooks 由
 * remote-control-client.js 注入：error(code,outcome) 构造 RemoteControlError，
 * send(frame) 发送已序列化帧，violate() 触发连接级协议违规终结。
 * 返回 { live, handleFrame, terminateAll }。
 */
export function installRemoteLive(client, hooks) {
  const { error: makeError, send: sendFrame, violate: protocolViolation } = hooks;

  const subscriptions = new Map(); // watchId -> sub（仅 active/opening 流）

  // 释放连接侧资源（timer/listener/订阅槽位），保留迭代器自有的缓冲供消费。
  function releaseConnection(sub) {
    if (sub.openTimer) {
      clearTimeout(sub.openTimer);
      sub.openTimer = null;
    }
    if (sub.onAbort) {
      sub.signal.removeEventListener('abort', sub.onAbort);
      sub.onAbort = null;
    }
    subscriptions.delete(sub.watchId);
  }

  function clearBuffers(sub) {
    sub.pendingSnapshot = null;
    sub.pictures?.splice(0);
    sub.endPayload = null;
    sub.baseState = null;
  }

  function rejectWaiting(sub, err) {
    if (sub.waitingReject) {
      const reject = sub.waitingReject;
      sub.waitingReject = null;
      sub.waitingResolve = null;
      reject(err);
    }
  }

  // 终态终结：设置 terminalError、清理全部资源与缓冲，可选发送 live-cancel，
  // 并拒绝正在等待 next 的消费者（绝不挂到下个远端快照）。
  function terminateSub(sub, err, sendCancel) {
    if (sub.finished) return;
    sub.finished = true;
    sub.terminalError = err;
    clearBuffers(sub);
    releaseConnection(sub);
    if (sendCancel) sendFrame({ type: 'live-cancel', watchId: sub.watchId });
    rejectWaiting(sub, err);
  }

  function consumeNext(sub) {
    if (sub.terminalError) return Promise.reject(sub.terminalError);
    if (sub.finished) return Promise.resolve({ done: true });
    if (sub.yieldedMediaSeq !== null) {
      if (sub.state !== 'ended') {
        sendFrame({ type: 'live-ack', watchId: sub.watchId, seq: sub.yieldedMediaSeq });
      }
      sub.yieldedMediaSeq = null;
    }
    if (sub.pictures?.length) return Promise.resolve({ value: sub.pictures.shift(), done: false });
    if (sub.pendingSnapshot !== null) {
      const snapshot = sub.pendingSnapshot;
      sub.pendingSnapshot = null;
      if (snapshot.type === 'browser-frame') sub.yieldedMediaSeq = snapshot.frame.seq;
      return Promise.resolve({ value: snapshot, done: false });
    }
    if (sub.endPayload !== null) {
      const end = sub.endPayload;
      sub.endPayload = null;
      sub.finished = true;
      return Promise.resolve({ value: end, done: false });
    }
    if (sub.state === 'ended') {
      return Promise.resolve({ done: true });
    }
    if (sub.waitingResolve !== null) {
      return Promise.reject(makeError('INVALID_ARGUMENT', 'not-sent'));
    }
    return new Promise((resolve, reject) => {
      sub.waitingResolve = resolve;
      sub.waitingReject = reject;
    });
  }

  function consumeReturn(sub) {
    if (sub.terminalError || sub.finished) {
      return Promise.resolve({ done: true });
    }
    if (sub.state === 'ended') {
      // 已结束：清缓冲并置 finished，之后 next 只回 done，不再吐旧帧。
      clearBuffers(sub);
      sub.finished = true;
      return Promise.resolve({ done: true });
    }
    terminateSub(sub, makeError('CANCELLED', 'unconfirmed'), true);
    return Promise.resolve({ done: true });
  }

  function onLiveFrame(frame) {
    const sub = subscriptions.get(frame.watchId);
    if (!sub || sub.terminalError || sub.state === 'ended' || sub.state === 'finished') return;
    if (frame.targetDeviceId !== sub.targetDeviceId) {
      protocolViolation();
      return;
    }
    let snapshot;
    try {
      snapshot = normalizeLiveFrame(frame.frame, sub.target, {
        liveExtensions: normalizeLiveExtensions(client.liveExtensions),
      });
    } catch {
      protocolViolation();
      return;
    }
    if (sub.lastSeq !== null && snapshot.sequence <= sub.lastSeq) {
      protocolViolation();
      return;
    }
    if (sub.target.kind === 'scopes') {
      if (snapshot.deviceId !== sub.targetDeviceId) {
        protocolViolation();
        return;
      }
      if (snapshot.type === 'scope-update') {
        if (!sub.receivedSnapshot || sub.lastSeq === null || snapshot.baseSequence !== sub.lastSeq) {
          protocolViolation();
          return;
        }
        sub.lastSeq = snapshot.sequence;
        publishScopeUpdate(sub, snapshot);
        return;
      }
      if (snapshot.type !== 'scope-snapshot') {
        protocolViolation();
        return;
      }
      sub.lastSeq = snapshot.sequence;
      publish(sub, snapshot);
      return;
    }
    if (snapshot.type === 'update') {
      // 字段增量必须接在本订阅上一帧之后：缺基线/跳帧/换会话均为协议违规，绝不猜测修补。
      if (sub.baseState === null || snapshot.baseSequence !== sub.lastSeq || snapshot.conversationId !== sub.convId) {
        protocolViolation();
        return;
      }
      sub.lastSeq = snapshot.sequence;
      sub.baseState = { ...sub.baseState, ...snapshot.changes };
      if (Object.keys(snapshot.changes).length === 0) return;
      if (sub.deltas) {
        publishUpdate(sub, {
          type: 'update',
          botId: snapshot.botId,
          conversationId: snapshot.conversationId,
          sequence: snapshot.sequence,
          changes: snapshot.changes,
        });
      } else {
        // 未选用增量的消费者保持旧契约：按最新基线展开为完整快照。
        publish(sub, {
          type: 'snapshot',
          botId: snapshot.botId,
          conversationId: snapshot.conversationId,
          sequence: snapshot.sequence,
          state: sub.baseState,
        });
      }
      return;
    }
    if (sub.convId !== null) {
      if (snapshot.conversationId !== sub.convId) {
        protocolViolation();
        return;
      }
    } else if (snapshot.conversationId !== null) {
      sub.convId = snapshot.conversationId;
    }
    sub.lastSeq = snapshot.sequence;
    if (sub.target.kind === 'primary') sub.baseState = snapshot.state;
    publish(sub, snapshot);
  }

  // 增量消费者的慢速合并：只保留一个待交付帧。待交付为快照则并为最新完整快照，
  // 为更新则按字段整体替换合并 changes（结合律成立），绝不丢弃已累积的增量。
  function publishUpdate(sub, update) {
    const pending = sub.pendingSnapshot;
    if (sub.waitingResolve !== null || pending === null) {
      publish(sub, update);
      return;
    }
    if (pending.type === 'update') {
      publish(sub, { ...update, changes: { ...pending.changes, ...update.changes } });
    } else {
      publish(sub, {
        type: 'snapshot',
        botId: update.botId,
        conversationId: update.conversationId,
        sequence: update.sequence,
        state: sub.baseState,
      });
    }
  }

  // scope 目录流的慢速消费者合并：最多保留一个待交付帧，同时完整保留所有
  // upsert / removedScopeIds / deletedScopeIds，不丢失删除墓碑或消息水位前进。
  function publishScopeUpdate(sub, update) {
    const pending = sub.pendingSnapshot;
    if (sub.waitingResolve !== null || pending === null) {
      publish(sub, update);
      return;
    }
    const compareId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    if (pending.type === 'scope-snapshot') {
      const itemsMap = new Map();
      for (const item of pending.items) itemsMap.set(item.scope.scopeId, item);
      for (const sid of update.removedScopeIds) itemsMap.delete(sid);
      for (const sid of update.deletedScopeIds) itemsMap.delete(sid);
      for (const item of update.upsert) itemsMap.set(item.scope.scopeId, item);
      const deletedSet = new Set(pending.deletedScopeIds);
      for (const item of update.upsert) deletedSet.delete(item.scope.scopeId);
      for (const sid of update.deletedScopeIds) deletedSet.add(sid);
      const items = [...itemsMap.values()].sort((a, b) => compareId(a.scope.scopeId, b.scope.scopeId));
      const deletedScopeIds = [...deletedSet].sort(compareId).slice(0, MAX_SCOPE_DIRECTORY_DELETED);
      publish(sub, {
        ...pending,
        sequence: update.sequence,
        items,
        deletedScopeIds,
        truncated: update.truncated !== undefined ? update.truncated : pending.truncated,
      });
      return;
    }
    if (pending.type === 'scope-update') {
      const upsertMap = new Map();
      for (const item of pending.upsert) upsertMap.set(item.scope.scopeId, item);
      const removedSet = new Set(pending.removedScopeIds);
      const deletedSet = new Set(pending.deletedScopeIds);
      for (const sid of update.removedScopeIds) {
        upsertMap.delete(sid);
        if (!deletedSet.has(sid)) removedSet.add(sid);
      }
      for (const sid of update.deletedScopeIds) {
        upsertMap.delete(sid);
        removedSet.delete(sid);
        deletedSet.add(sid);
      }
      for (const item of update.upsert) {
        const sid = item.scope.scopeId;
        removedSet.delete(sid);
        deletedSet.delete(sid);
        upsertMap.set(sid, item);
      }
      const nextTruncated = update.truncated !== undefined ? update.truncated : pending.truncated;
      const merged = {
        ...pending,
        sequence: update.sequence,
        upsert: [...upsertMap.values()].sort((a, b) => compareId(a.scope.scopeId, b.scope.scopeId)),
        removedScopeIds: [...removedSet].sort(compareId),
        deletedScopeIds: [...deletedSet].sort(compareId).slice(0, MAX_SCOPE_DIRECTORY_DELETED),
      };
      if (nextTruncated !== undefined) merged.truncated = nextTruncated;
      publish(sub, merged);
      return;
    }
    publish(sub, update);
  }

  function writeShower(sub, bytes) {
    if (sub.finished || subscriptions.get(sub.watchId) !== sub) throw makeError('DISCONNECTED', 'not-sent');
    const sent = sendFrame(routeShowerPacket(sub.watchId, bytes, true));
    if (!sent.ok) {
      const error = makeError(sent.code, 'not-sent');
      terminateSub(sub, error, true);
      throw error;
    }
  }

  function onShowerFrame(packet) {
    const sub = subscriptions.get(packet.streamId);
    if (!sub) return;
    if (sub.target.kind !== 'shower') return protocolViolation();
    try {
      const event = receiveShowerMessage(packet.payload, sub.target, bytes => writeShower(sub, bytes));
      if (!event) return;
      if (event.type === 'shower-frame') {
        if (event.frame.seq <= sub.lastSeq) return protocolViolation();
        sub.lastSeq = event.frame.seq;
      }
      publish(sub, event);
    } catch (error) {
      if (!sub.finished) terminateSub(sub, makeError('BAD_FRAME', 'unconfirmed'), true);
    }
  }

  function onBrowserFrame(packet) {
    const sub = subscriptions.get(packet.streamId);
    if (!sub) return;
    if (sub.target.kind !== 'browser' || (sub.lastSeq !== null && packet.seq <= sub.lastSeq)) {
      protocolViolation();
      return;
    }
    sub.lastSeq = packet.seq;
    publish(sub, {
      type: 'browser-frame',
      frame: {
        seq: packet.seq,
        revision: packet.revision,
        pageId: sub.target.pageId,
        width: packet.width,
        height: packet.height,
        mimeType: packet.mimeType,
        data: packet.image.toString('base64'),
      },
    });
  }

  function publish(sub, snapshot) {
    if (sub.openTimer) {
      clearTimeout(sub.openTimer);
      sub.openTimer = null;
    }
    sub.receivedSnapshot = true;
    if (sub.waitingResolve !== null) {
      // 交付给 waiter 时必须清空 pending，单快照只能交付一次。
      sub.pendingSnapshot = null;
      const resolve = sub.waitingResolve;
      sub.waitingResolve = null;
      sub.waitingReject = null;
      if (snapshot.type === 'browser-frame') sub.yieldedMediaSeq = snapshot.frame.seq;
      resolve({ value: snapshot, done: false });
    } else if (sub.pictures) {
      // RustDesk client/io_loop.rs: inter frames depend on the preceding GOP.
      // An IDR replaces queued pictures; input errors are not video snapshots.
      if (snapshot.type === 'shower-frame' && (snapshot.frame.key || sub.pictures.length >= 120)) {
        sub.pictures = sub.pictures.filter(event => event.type !== 'shower-frame');
        if (!snapshot.frame.key) {
          writeShower(sub, inputMessage({ type: 'video', refresh: true }));
          return;
        }
      }
      sub.pictures.push(snapshot);
    } else {
      // 慢消费者合并：只保留最新一个完整快照。
      sub.pendingSnapshot = snapshot;
    }
  }

  function onLiveEnd(frame) {
    const sub = subscriptions.get(frame.watchId);
    if (!sub || sub.terminalError || sub.state === 'ended' || sub.state === 'finished') return;
    // active watch 必须精确匹配目标设备；error end 同样先核对身份。
    if (frame.targetDeviceId !== sub.targetDeviceId) {
      protocolViolation();
      return;
    }
    if (frame.reason === 'error') {
      terminateSub(sub, makeError(frame.code, 'unconfirmed'), false);
      return;
    }
    if (sub.target.kind === 'browser') sub.pendingSnapshot = null;
    if (sub.pictures) sub.pictures.length = 0;
    if (!sub.receivedSnapshot) {
      terminateSub(sub, makeError('BAD_RESPONSE', 'unconfirmed'), false);
      return;
    }
    sub.state = 'ended';
    sub.endPayload = { type: 'end', reason: frame.reason };
    // 正常 end 一到即释放连接槽位/timer/listener，不依赖消费者再次 next。
    releaseConnection(sub);
    if (sub.waitingResolve !== null) {
      if (sub.pendingSnapshot !== null) {
        const snapshot = sub.pendingSnapshot;
        sub.pendingSnapshot = null;
        const resolve = sub.waitingResolve;
        sub.waitingResolve = null;
        sub.waitingReject = null;
        resolve({ value: snapshot, done: false });
      } else {
        const end = sub.endPayload;
        sub.endPayload = null;
        sub.finished = true;
        const resolve = sub.waitingResolve;
        sub.waitingResolve = null;
        sub.waitingReject = null;
        resolve({ value: end, done: false });
      }
    }
  }

  function live(targetDeviceId, target, options) {
    if (client.closed || client.violated) throw makeError('NOT_CONNECTED', 'not-sent');
    let liveSignal;
    let deltas = false;
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object' || Array.isArray(options)) {
        throw makeError('INVALID_ARGUMENT', 'not-sent');
      }
      liveSignal = options.signal;
      if (liveSignal !== undefined && !isAbortSignal(liveSignal)) {
        throw makeError('INVALID_ARGUMENT', 'not-sent');
      }
      if (options.deltas !== undefined && typeof options.deltas !== 'boolean') {
        throw makeError('INVALID_ARGUMENT', 'not-sent');
      }
      deltas = options.deltas === true;
    }
    if (liveSignal && liveSignal.aborted) {
      throw makeError('CANCELLED', 'not-sent');
    }
    try {
      assertId(targetDeviceId, 'targetDeviceId');
    } catch {
      throw makeError('INVALID_ARGUMENT', 'not-sent');
    }
    let norm;
    try {
      norm = normalizeLiveTarget(target);
    } catch {
      throw makeError('INVALID_ARGUMENT', 'not-sent');
    }
    if ((norm.kind === 'browser' && !client.liveExtensions?.browserScreencast) ||
        (norm.kind === 'shower' && !client.liveExtensions?.showerVideo)) {
      throw makeError('CONTROL_UNAVAILABLE', 'not-sent');
    }
    if (norm.kind === 'scopes' && !client.liveExtensions?.scopeDirectory) {
      throw makeError('CONTROL_UNAVAILABLE', 'not-sent');
    }
    const outboundTarget = norm.googleApproval && !client.liveExtensions?.googleApproval
      ? (({ googleApproval: _, ...rest }) => rest)(norm)
      : norm;
    const isScope = norm.kind === 'scopes';
    let activeSameBucket = 0;
    for (const existing of subscriptions.values()) {
      if (existing.target.kind !== 'shower' && (existing.target.kind === 'scopes') === isScope) activeSameBucket += 1;
    }
    const maxSubs = isScope ? LIVE_MAX_CLIENT_SCOPE_SUBSCRIPTIONS : LIVE_MAX_CLIENT_SUBSCRIPTIONS;
    if (norm.kind !== 'shower' && activeSameBucket >= maxSubs) {
      throw makeError('RPC_BUSY', 'not-sent');
    }

    const watchId = randomUUID();
    const sub = {
      watchId,
      targetDeviceId,
      target: outboundTarget,
      state: 'opening',
      finished: false,
      terminalError: null,
      pendingSnapshot: null,
      pictures: norm.kind === 'shower' ? [] : undefined,
      endPayload: null,
      receivedSnapshot: false,
      lastSeq: null,
      // 主私聊最新完整状态基线（仅用于接续字段增量；每订阅一份，受订阅上限约束）。
      baseState: null,
      // 消费者选用：交付 update 帧；否则展开为完整快照（旧契约）。
      deltas: deltas && norm.kind === 'primary',
      yieldedMediaSeq: null,
      convId: null,
      openTimer: null,
      signal: liveSignal,
      onAbort: null,
      waitingResolve: null,
      waitingReject: null,
    };
    if (liveSignal) {
      sub.onAbort = () => terminateSub(sub, makeError('CANCELLED', 'unconfirmed'), true);
      liveSignal.addEventListener('abort', sub.onAbort, { once: true });
    }
    const sent = sendFrame({ type: 'live-open', watchId, targetDeviceId, target: outboundTarget });
    if (!sent.ok) {
      terminateSub(sub, makeError(sent.code, 'not-sent'), false);
      throw makeError(sent.code, 'not-sent');
    }
    subscriptions.set(watchId, sub);
    sub.openTimer = setTimeout(() => {
      if (sub.openTimer) terminateSub(sub, makeError('TIMEOUT', 'unconfirmed'), true);
    }, LIVE_OPEN_TIMEOUT_MS);

    const iterator = {
      next: () => consumeNext(sub),
      return: () => consumeReturn(sub),
      [Symbol.asyncIterator]: () => iterator,
    };
    if (norm.kind === 'shower') {
      iterator.send = event => writeShower(sub, inputMessage(event));
    }
    return iterator;
  }

  return {
    live,
    handleFrame(frame) {
      if (frame.type === 'live-frame') onLiveFrame(frame);
      else if (frame.type === 'live-end') onLiveEnd(frame);
      else if (frame.type === 'browser-frame') onBrowserFrame(frame);
      else if (frame.type === 'shower-frame') onShowerFrame(frame);
    },
    terminateAll(err) {
      for (const sub of [...subscriptions.values()]) {
        terminateSub(sub, err, false);
      }
      subscriptions.clear();
    },
  };
}
