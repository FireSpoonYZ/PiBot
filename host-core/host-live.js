// host-core/host-live.js
//
// Module 14 Host 侧实时观察接收器：把中继转发的 live-request/live-cancel（服务端
// 形状，已由 relay-protocol/remote-live-protocol 校验）映射到本机控制服务 live 流，
// 并把规范化快照编码为 host live-frame/live-end 帧。与 createHostControlReceiver
// 完全分离；观察取消只中止本机 HTTP SSE 读取，绝不动 Runtime。每代只服务一个
// 连接，reset 后旧代回调不会发到新连接。
import {
  LIVE_MAX_HOST_SUBSCRIPTIONS,
  LIVE_MAX_HOST_SCOPE_SUBSCRIPTIONS,
  NO_LIVE_EXTENSIONS,
  normalizeLiveExtensions,
  normalizeLiveSnapshot,
  normalizeLiveUpdate,
  normalizeScopeSnapshot,
  normalizeScopeUpdate,
  projectLiveSnapshotForPeer,
  projectLiveUpdateForPeer,
} from './remote-live-protocol.js';
import { CONTROL_ERROR_CODES } from './remote-control-protocol.js';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { relayControlCaller } from './host-control.js';
import { isShowerFeedback, routeShowerPacket } from './shower-stream-packet.js';
import { encodeBrowserStreamPacket } from './bot-browser/stream-packet.js';
import { createBrowserScreencastFrameCredit } from './bot-browser/vendor/orca/browser-screencast-frame-credit.js';

const BROWSER_FRAME_INTERVAL_MS = 100;
const BROWSER_FRAME_REFRESH_MS = 2000;

const STATE_KEYS = [
  'history',
  'historyTruncated',
  'lastEntryId',
  'generation',
  'tools',
  'toolsTruncated',
  'busy',
  'queuedCount',
  'queuedItems',
  'turnAdmission',
  'activity',
  'learning',
  'durableWaits',
];

const END_REASONS = new Set([
  'stopped',
  'cancelled',
  'session_closed',
  'retired',
  'listener_error',
  'session_failed',
]);

function fixedCode(err) {
  return err && typeof err.code === 'string' && CONTROL_ERROR_CODES.has(err.code)
    ? err.code
    : 'INTERNAL';
}

/**
 * 创建 Host 侧 live 接收器。observe 为 (target,{signal}) => AsyncIterable（本机
 * SSE 帧），可为 null（未配置控制时）；send 接收已通过编码/尺寸校验的帧，返回
 * 是否被接受。返回对象仅暴露 handle/reset/close。
 *
 * 槽位语义：active 记录在 teardown 完全结束前一直占用容量（含取消/反压/错误中
 * 的订阅与跨 reset 代次的未收尾记录）；inflight 跨代次跟踪所有观察 promise，保证
 * reset/close 不会遗忘。
 */
export function createHostLiveReceiver({
  deviceId, observe, openShower, prepareBrowserFrames, sendBrowserFrame: sendVideoPacket, send, liveExtensions = NO_LIVE_EXTENSIONS,
}) {
  let generation = 0;
  let closed = false;
  let negotiatedExtensions = normalizeLiveExtensions(liveExtensions);
  const active = new Map(); // routeId -> rec（slot 持有至 teardown 完成）
  const inflight = new Set(); // 跨代次全部观察 promise（settle 后移除）

  function setExtensions(next) {
    negotiatedExtensions = normalizeLiveExtensions(next);
  }

  const canSend = (rec) =>
    !closed && !rec.done && !rec.cancelled && rec.gen === generation && active.get(rec.routeId) === rec;

  // 先缓存发送资格再 seal：seal 后 canSend 恒 false，不能随后再查。
  function finish(rec, end) {
    if (rec.done) return;
    const shouldSend = canSend(rec);
    rec.done = true;
    // 取消/旧代/closed 仍禁止发送；只在缓存通过时发唯一 end。
    if (shouldSend && end) send({ type: 'live-end', routeId: rec.routeId, ...end });
  }

  function releaseSlot(rec) {
    if (active.get(rec.routeId) === rec) active.delete(rec.routeId);
    if (rec.promise) inflight.delete(rec.promise);
  }

  function countActiveByScope(isScope) {
    let count = 0;
    for (const rec of active.values()) {
      if (!rec.isShower && rec.isScope === isScope) count += 1;
    }
    return count;
  }

  // 校验 snapshot/update 帧：botId/scopeId 对齐、序号严格递增、conversationId 稳定
  // （work 允许 null->id 一次，而后恒定）。
  function validateFrame(rec, frame, target) {
    if (frame.botId !== target.botId) return 'BAD_FRAME';
    if (!Number.isSafeInteger(frame.sequence) || frame.sequence < 0) return 'BAD_FRAME';
    if (rec.prevSequence !== null && frame.sequence <= rec.prevSequence) return 'BAD_FRAME';
    if (target.kind === 'primary') {
      if (frame.scopeId !== undefined || typeof frame.conversationId !== 'string' || frame.conversationId.length === 0) {
        return 'BAD_FRAME';
      }
    } else {
      if (frame.scopeId !== target.scopeId) return 'BAD_FRAME';
      if (
        frame.conversationId !== null &&
        (typeof frame.conversationId !== 'string' || frame.conversationId.length === 0)
      ) {
        return 'BAD_FRAME';
      }
    }
    if (rec.conversationId !== null) {
      if (frame.conversationId !== rec.conversationId) return 'BAD_FRAME';
    } else if (frame.conversationId !== null) {
      rec.conversationId = frame.conversationId;
    }
    rec.prevSequence = frame.sequence;
    return null;
  }

  // 校验 end 帧：理由白名单、身份/序号一致；identity 使用本帧字段而非先前值。
  function validateEnd(rec, frame, target) {
    if (!END_REASONS.has(frame.reason)) return false;
    if (frame.botId !== target.botId) return false;
    if (!Number.isSafeInteger(frame.sequence) || frame.sequence < 0) return false;
    if (rec.prevSequence !== null && frame.sequence < rec.prevSequence) return false;
    if (target.kind === 'primary') {
      if (frame.scopeId !== undefined || typeof frame.conversationId !== 'string' || frame.conversationId.length === 0) {
        return false;
      }
      if (rec.conversationId !== null && frame.conversationId !== rec.conversationId) return false;
    } else {
      if (frame.scopeId !== target.scopeId) return false;
      if (frame.conversationId !== null && (typeof frame.conversationId !== 'string' || frame.conversationId.length === 0)) {
        return false;
      }
      if (rec.conversationId !== null) {
        if (frame.conversationId !== rec.conversationId) return false;
      } else if (frame.conversationId !== null) {
        rec.conversationId = frame.conversationId;
      }
    }
    return true;
  }

  function runSubscription(rec, target) {
    let controller;
    try {
      controller = new AbortController();
    } catch (err) {
      finish(rec, { reason: 'error', code: fixedCode(err) });
      releaseSlot(rec);
      return;
    }
    rec.controller = controller;
    let iter;
    try {
      iter = observe(target, { signal: controller.signal });
    } catch (err) {
      finish(rec, { reason: 'error', code: fixedCode(err) });
      releaseSlot(rec);
      return;
    }

    const promise = (async () => {
      try {
        for await (const frame of iter) {
          if (rec.done) return;
          if (frame.type === 'end') {
            // 无快照的 normal end 不得虚构成功。
            if (!rec.gotSnapshot || !validateEnd(rec, frame, target)) {
              finish(rec, { reason: 'error', code: 'BAD_RESPONSE' });
              return;
            }
            finish(rec, { reason: frame.reason });
            return;
          }
          if (frame.type !== 'snapshot' && frame.type !== 'update') {
            finish(rec, { reason: 'error', code: 'BAD_FRAME' });
            return;
          }
          if (validateFrame(rec, frame, target) !== null) {
            finish(rec, { reason: 'error', code: 'BAD_FRAME' });
            return;
          }
          let state;
          let changes = null;
          if (frame.type === 'update') {
            // update 仅 primary：先校验本帧 identity（已在上方完成），只合并允许键。
            if (target.kind !== 'primary' || rec.state === null) {
              finish(rec, { reason: 'error', code: 'BAD_FRAME' });
              return;
            }
            if (!frame.changes || typeof frame.changes !== 'object' || Array.isArray(frame.changes)) {
              finish(rec, { reason: 'error', code: 'BAD_FRAME' });
              return;
            }
            for (const key of Object.keys(frame.changes)) {
              if (!STATE_KEYS.includes(key)) {
                finish(rec, { reason: 'error', code: 'BAD_FRAME' });
                return;
              }
            }
            changes = frame.changes;
            state = { ...rec.state, ...frame.changes };
            rec.state = state;
          } else {
            state = frame.state;
            rec.state = state;
          }
          // delta 路由：首帧/本机快照（含反压复位快照）照发完整快照；其后的字段更新只发
          // 变化字段，并以上一次实际发出的 sequence 作 baseSequence 串联，供中继/客户端核对。
          if (rec.delta && changes !== null && rec.sentSequence !== null) {
            const wireUpdate = projectLiveUpdateForPeer({
              type: 'update',
              botId: frame.botId,
              conversationId: frame.conversationId,
              sequence: frame.sequence,
              baseSequence: rec.sentSequence,
              changes,
            }, rec.liveExtensions);
            // 对端不可见的字段（如未协商 durableWaits）投影后为空：不发帧，基线不变。
            if (Object.keys(wireUpdate.changes).length === 0) continue;
            let normalizedUpdate;
            try {
              normalizedUpdate = normalizeLiveUpdate(wireUpdate, target, { liveExtensions: rec.liveExtensions });
            } catch {
              finish(rec, { reason: 'error', code: 'BAD_FRAME' });
              return;
            }
            if (!canSend(rec)) return;
            if (!send({ type: 'live-frame', routeId: rec.routeId, frame: normalizedUpdate })) {
              // 反压：增量不可丢，结束观察（客户端重开即得新快照），不无界积压。
              finish(rec, { reason: 'error', code: 'BACKPRESSURE' });
              return;
            }
            rec.sentSequence = frame.sequence;
            continue;
          }
          const out = {
            type: 'snapshot',
            botId: frame.botId,
            conversationId: frame.conversationId ?? null,
            sequence: frame.sequence,
            state,
          };
          if (frame.scopeId !== undefined) out.scopeId = frame.scopeId;
          const wireOut = projectLiveSnapshotForPeer(out, rec.liveExtensions);
          let normalized;
          try {
            normalized = normalizeLiveSnapshot(wireOut, target, { liveExtensions: rec.liveExtensions });
          } catch {
            finish(rec, { reason: 'error', code: 'BAD_FRAME' });
            return;
          }
          if (!canSend(rec)) return;
          if (!send({ type: 'live-frame', routeId: rec.routeId, frame: normalized })) {
            // 反压：结束观察并 best-effort end，不无界积压。
            finish(rec, { reason: 'error', code: 'BACKPRESSURE' });
            return;
          }
          rec.gotSnapshot = true;
          rec.sentSequence = frame.sequence;
        }
        // 循环结束且未发送 end：正常 EOF 无 end 帧视为协议失败。
        if (!rec.done) finish(rec, { reason: 'error', code: 'BAD_RESPONSE' });
      } catch (err) {
        if (!rec.done) finish(rec, { reason: 'error', code: fixedCode(err) });
      } finally {
        // 每种退出路径（异常/反压/取消/EOF/正常 end）都最终清理 reader。
        try { rec.controller?.abort(); } catch { /* abort 已触发 */ }
        try { await iter.return?.(); } catch { /* teardown 错误不致命 */ }
      }
    })();
    // 先入 inflight/绑定 rec.promise，再挂 settlement handler 释放 slot，避免
    // 同步失败先 releaseSlot 再 add 已结束 promise 的竞态。
    track(rec, promise);
  }

  function track(rec, promise) {
    rec.promise = promise;
    inflight.add(promise);
    promise.finally(() => releaseSlot(rec)).catch(() => {});
  }

  function validateScopeEnd(rec, frame, target) {
    if (!END_REASONS.has(frame.reason)) return false;
    if (frame.deviceId !== deviceId) return false;
    if (!Number.isSafeInteger(frame.sequence) || frame.sequence < 0) return false;
    if (rec.prevSequence !== null && frame.sequence < rec.prevSequence) return false;
    if (frame.scopeKind !== target.scopeKind || frame.scopeId !== target.scopeId) return false;
    return true;
  }

  function runScopeSubscription(rec, target) {
    let controller;
    try {
      controller = new AbortController();
    } catch (err) {
      finish(rec, { reason: 'error', code: fixedCode(err) });
      releaseSlot(rec);
      return;
    }
    rec.controller = controller;
    let iter;
    try {
      iter = observe(target, { signal: controller.signal });
    } catch (err) {
      finish(rec, { reason: 'error', code: fixedCode(err) });
      releaseSlot(rec);
      return;
    }

    const promise = (async () => {
      try {
        for await (const frame of iter) {
          if (rec.done) return;
          if (frame.type === 'end') {
            if (!rec.gotSnapshot || !validateScopeEnd(rec, frame, target)) {
              finish(rec, { reason: 'error', code: 'BAD_RESPONSE' });
              return;
            }
            finish(rec, { reason: frame.reason });
            return;
          }
          if (frame.type === 'scope-snapshot') {
            if (frame.deviceId !== deviceId) {
              finish(rec, { reason: 'error', code: 'BAD_FRAME' });
              return;
            }
            if (rec.prevSequence !== null && frame.sequence === rec.prevSequence) {
              continue;
            }
            if (rec.prevSequence !== null && frame.sequence < rec.prevSequence) {
              finish(rec, { reason: 'error', code: 'BAD_FRAME' });
              return;
            }
            let normalized;
            try {
              normalized = normalizeScopeSnapshot(frame, target, { liveExtensions: rec.liveExtensions });
            } catch {
              finish(rec, { reason: 'error', code: 'BAD_FRAME' });
              return;
            }
            if (!canSend(rec)) return;
            if (!send({ type: 'live-frame', routeId: rec.routeId, frame: normalized })) {
              finish(rec, { reason: 'error', code: 'BACKPRESSURE' });
              return;
            }
            rec.gotSnapshot = true;
            rec.prevSequence = normalized.sequence;
            rec.sentSequence = normalized.sequence;
            continue;
          }
          if (frame.type === 'scope-update') {
            if (
              !rec.gotSnapshot ||
              frame.deviceId !== deviceId ||
              rec.sentSequence === null ||
              frame.baseSequence !== rec.sentSequence ||
              frame.sequence <= rec.sentSequence
            ) {
              finish(rec, { reason: 'error', code: 'BAD_FRAME' });
              return;
            }
            let normalized;
            try {
              normalized = normalizeScopeUpdate(frame, target, { liveExtensions: rec.liveExtensions });
            } catch {
              finish(rec, { reason: 'error', code: 'BAD_FRAME' });
              return;
            }
            if (!canSend(rec)) return;
            if (!send({ type: 'live-frame', routeId: rec.routeId, frame: normalized })) {
              finish(rec, { reason: 'error', code: 'BACKPRESSURE' });
              return;
            }
            rec.prevSequence = normalized.sequence;
            rec.sentSequence = normalized.sequence;
            continue;
          }
          finish(rec, { reason: 'error', code: 'BAD_FRAME' });
          return;
        }
        if (!rec.done) finish(rec, { reason: 'error', code: 'BAD_RESPONSE' });
      } catch (err) {
        if (!rec.done) finish(rec, { reason: 'error', code: fixedCode(err) });
      } finally {
        try { rec.controller?.abort(); } catch { /* abort 已触发 */ }
        try { await iter.return?.(); } catch { /* teardown 错误不致命 */ }
      }
    })();
    track(rec, promise);
  }

  function runShowerSubscription(rec, { target, fromDeviceId }) {
    rec.controller = new AbortController();
    const { signal } = rec.controller;
    track(rec, (async () => {
      try {
        const channel = openShower(deviceId, target, {
          signal, caller: relayControlCaller(fromDeviceId),
          onSend: write => { rec.write = write; },
        });
        for await (const payload of channel) {
          if (!canSend(rec)) return;
          const feedback = isShowerFeedback(payload);
          if (!sendVideoPacket(routeShowerPacket(rec.routeId, payload), feedback) && feedback) {
            finish(rec, { reason: 'error', code: 'BACKPRESSURE' });
            return;
          }
        }
        finish(rec, { reason: 'session_closed' });
      } catch (error) {
        if (!signal.aborted) finish(rec, { reason: 'error', code: fixedCode(error) });
      } finally {
        rec.controller.abort();
      }
    })());
  }

  function runBrowserSubscription(rec, frame) {
    const controller = new AbortController();
    rec.controller = controller;
    const { signal } = controller;
    let resume;
    const wake = () => {
      const resolve = resume;
      resume = null;
      resolve?.();
    };
    signal.addEventListener('abort', wake, { once: true });
    const credit = createBrowserScreencastFrameCredit({ onCreditAvailable: wake });
    rec.credit = credit;
    track(rec, (async () => {
      try {
        const capture = await prepareBrowserFrames(deviceId, frame.target, {
          signal, caller: relayControlCaller(frame.fromDeviceId),
        });
        let lastDigest;
        let lastRevision;
        let lastSentAt = 0;
        let nextCaptureAt = 0;
        let retryLatest = false;
        while (canSend(rec)) {
          if (!credit.canSend()) {
            await new Promise((resolve) => { resume = resolve; });
            continue;
          }
          const remaining = nextCaptureAt - Date.now();
          if (remaining > 0) await delay(remaining, undefined, { signal });
          if (!canSend(rec)) return;
          const captured = await capture({ wait: !retryLatest });
          if (!canSend(rec)) return;
          if (captured?.pageId !== frame.target.pageId) {
            finish(rec, { reason: 'error', code: 'BROWSER_STALE_PAGE' });
            return;
          }
          if (captured.frameUnchanged === true) {
            nextCaptureAt = Date.now() + BROWSER_FRAME_INTERVAL_MS;
            continue;
          }
          if (typeof captured.data !== 'string') {
            finish(rec, { reason: 'error', code: 'BAD_FRAME' });
            return;
          }

          // Prefer the producer's repaint wakeup. Older hosts and Android retain bounded polling.
          nextCaptureAt = captured.captureSeq === undefined ? Date.now() + BROWSER_FRAME_INTERVAL_MS : 0;
          retryLatest = false;
          const digest = createHash('sha256').update(captured.data).digest('base64');
          if (captured.revision !== lastRevision || digest !== lastDigest ||
              Date.now() - lastSentAt >= BROWSER_FRAME_REFRESH_MS) {
            const bytes = encodeBrowserStreamPacket(rec.routeId, captured);
            if (!bytes) {
              finish(rec, { reason: 'error', code: 'BAD_FRAME' });
              return;
            }
            if (sendVideoPacket(bytes)) {
              credit.recordSent(captured.seq);
              rec.prevSequence = captured.seq;
              lastDigest = digest;
              lastRevision = captured.revision;
              lastSentAt = Date.now();
              nextCaptureAt = lastSentAt + BROWSER_FRAME_INTERVAL_MS;
            } else {
              nextCaptureAt = Date.now() + 500;
              retryLatest = true;
            }
          }
        }
      } catch (err) {
        if (!signal.aborted) finish(rec, { reason: 'error', code: fixedCode(err) });
      } finally {
        signal.removeEventListener('abort', wake);
        credit.dispose();
      }
    })());
  }

  function handleRequest(frame) {
    if (closed) return;
    const isShower = frame.target.kind === 'shower';
    const isBrowser = frame.target.kind === 'browser';
    const isScope = frame.target.kind === 'scopes';
    if (
      isShower ? (!negotiatedExtensions.showerVideo || !openShower || !sendVideoPacket) :
      isBrowser
        ? (!negotiatedExtensions.browserScreencast || !prepareBrowserFrames || !sendVideoPacket)
        : isScope
          ? (!negotiatedExtensions.scopeDirectory || !observe)
          : !observe
    ) {
      send({ type: 'live-end', routeId: frame.routeId, reason: 'error', code: 'CONTROL_UNAVAILABLE' });
      return;
    }
    // 活动期重复 routeId 绝不双启动；scope 目录与 primary/work/browser 独立配额。
    if (active.has(frame.routeId)) return;
    const limit = isScope ? LIVE_MAX_HOST_SCOPE_SUBSCRIPTIONS : LIVE_MAX_HOST_SUBSCRIPTIONS;
    if (!isShower && countActiveByScope(isScope) >= limit) {
      send({ type: 'live-end', routeId: frame.routeId, reason: 'error', code: 'RPC_BUSY' });
      return;
    }
    const rec = {
      routeId: frame.routeId,
      gen: generation,
      isScope, isShower,
      liveExtensions: negotiatedExtensions,
      // 中继声明双端均协商 primary-delta-v1 才发字段增量；否则保持完整快照。
      delta: frame.delta === true && frame.target.kind === 'primary' && negotiatedExtensions.primaryDelta === true,
      sentSequence: null,
      done: false,
      cancelled: false,
      controller: null,
      promise: null,
      gotSnapshot: false,
      prevSequence: null,
      conversationId: null,
      state: null,
    };
    active.set(rec.routeId, rec);
    if (isShower) runShowerSubscription(rec, frame);
    else if (isBrowser) runBrowserSubscription(rec, frame);
    else if (isScope) runScopeSubscription(rec, frame.target);
    else runSubscription(rec, frame.target);
  }

  function handleCancel(frame) {
    const rec = active.get(frame.routeId);
    if (!rec) return;
    // 只中止本机观察；槽位待观察退出后释放，避免无限 teardown。
    rec.cancelled = true;
    rec.controller?.abort();
  }

  function handle(frame) {
    if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') return;
    if (frame.type === 'live-request') handleRequest(frame);
    else if (frame.type === 'live-cancel') handleCancel(frame);
    else if (frame.type === 'shower-input') {
      const rec = active.get(frame.streamId);
      if (rec?.write && canSend(rec)) rec.write(frame.payload);
    } else if (frame.type === 'live-ack') {
      const rec = active.get(frame.routeId);
      if (rec?.credit && canSend(rec) && rec.prevSequence !== null && frame.seq <= rec.prevSequence) {
        rec.credit.acknowledge(frame.seq);
      }
    }
  }

  // 提升代次并 abort 全部；不 clear active，未收尾旧代记录继续计容量，
  // 待各自 finally 释放。
  function reset() {
    generation += 1;
    negotiatedExtensions = NO_LIVE_EXTENSIONS;
    for (const rec of active.values()) {
      rec.controller?.abort();
      if (!rec.done) finish(rec, null);
    }
  }

  let closePromise = null;
  function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closed = true;
      generation += 1;
      negotiatedExtensions = NO_LIVE_EXTENSIONS;
      for (const rec of active.values()) {
        rec.controller?.abort();
        if (!rec.done) finish(rec, null);
      }
      // join 全部旧/当前 teardown（inflight 跨 reset 代次保留）。
      await Promise.allSettled([...inflight]);
      active.clear();
    })();
    return closePromise;
  }

  return { handle, setExtensions, reset, close };
}
