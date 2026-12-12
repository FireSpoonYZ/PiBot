// 只管理单个投递队列的易失状态；协议、账本及 ACK 的匹配条件由调用方负责。
const PAGE_LIMIT = 200;
const MAX_IN_FLIGHT = 16;
const ACK_TIMEOUT_MS = 5000;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 30000;
const BACKOFF_ENTRIES_MAX = 256;
const SCAN_INTERVAL_MS = 1000;

export function createDeliveryPump({
  readPage, prepare, send, onChange, makeProblem, storageError, backoffOnSendFailure = false,
}) {
  let online = false;
  let closed = false;
  let draining = false;
  let scanTimer = null;
  let wakeTimer = null;
  let cursor = null;
  let lastProblem = null;
  const inFlight = [];
  const backoff = new Map();

  const getStatus = () => ({
    inFlight: inFlight.length,
    lastProblem: lastProblem ? { ...lastProblem } : null,
  });

  const notify = () => {
    try {
      onChange();
    } catch {
      // listener 异常不影响投递泵。
    }
  };

  const reportProblem = (code, target, id) => {
    lastProblem = makeProblem(code, target, id);
    notify();
  };

  const delayTarget = (target) => {
    const delay = backoff.get(target)?.nextDelay ?? BACKOFF_BASE_MS;
    backoff.set(target, {
      retryAt: Date.now() + delay,
      nextDelay: Math.min(delay * 2, BACKOFF_MAX_MS),
    });
    if (backoff.size > BACKOFF_ENTRIES_MAX) backoff.delete(backoff.keys().next().value);
  };

  const takeFlight = (target, ack) => {
    const index = inFlight.findIndex((flight) => flight.target === target && flight.matches(ack));
    if (index !== -1) return inFlight.splice(index, 1)[0];
  };

  const acknowledge = (target, ack) => {
    if (!takeFlight(target, ack)) return;
    backoff.delete(target);
    notify();
  };

  const reject = (target, ack, code, recordError) => {
    const flight = takeFlight(target, ack);
    if (!flight) return;
    delayTarget(target);
    recordError?.();
    reportProblem(code, target, flight.id);
  };

  const expireFlights = () => {
    const now = Date.now();
    let expired = false;
    for (let i = inFlight.length - 1; i >= 0; i -= 1) {
      const flight = inFlight[i];
      if (flight.deadline > now) continue;
      inFlight.splice(i, 1);
      delayTarget(flight.target);
      lastProblem = makeProblem('ACK_TIMEOUT', flight.target, flight.id);
      expired = true;
    }
    if (expired) notify();
  };

  const sendFrame = (frame) => {
    try {
      return send(frame);
    } catch {
      return false;
    }
  };

  const sendItem = (item) => {
    const target = item.targetDeviceId;
    if (inFlight.some((flight) => flight.target === target)) return;
    const retry = backoff.get(target);
    if (retry && retry.retryAt > Date.now()) return;

    const { frame, id, matches } = prepare(item);
    // 先登记再 send，适配器可能同步回 ACK。
    const flight = { target, id, matches, deadline: Date.now() + ACK_TIMEOUT_MS };
    inFlight.push(flight);
    notify();
    if (!online || sendFrame(frame)) return;

    const index = inFlight.indexOf(flight);
    if (index !== -1) {
      inFlight.splice(index, 1);
      notify();
    }
    if (online && backoffOnSendFailure) delayTarget(target);
  };

  const drain = () => {
    if (!online || draining) return;
    draining = true;
    try {
      expireFlights();
      let page;
      try {
        page = readPage({ limit: PAGE_LIMIT, cursor });
      } catch {
        reportProblem(storageError, null, null);
        return;
      }
      for (const item of page.items) {
        if (!online || inFlight.length >= MAX_IN_FLIGHT) break;
        sendItem(item);
      }
      // 即使整页都被阻塞也要推进，回绕后再访。
      if (online) cursor = page.nextCursor;
    } finally {
      draining = false;
    }
  };

  const reset = () => {
    online = false;
    if (scanTimer) clearInterval(scanTimer);
    if (wakeTimer) clearTimeout(wakeTimer);
    scanTimer = null;
    wakeTimer = null;
    inFlight.length = 0;
    cursor = null;
    backoff.clear();
    lastProblem = null;
  };

  const wake = () => {
    if (!online || wakeTimer) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      drain();
    }, 0);
  };

  const setOnline = (value) => {
    if (closed || !!value === online) return;
    if (value) {
      online = true;
      scanTimer = setInterval(drain, SCAN_INTERVAL_MS);
      notify();
      wake();
    } else {
      reset();
      notify();
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    reset();
  };

  return {
    get online() { return online; },
    setOnline, wake, getStatus, close, sendFrame, acknowledge, reject, reportProblem,
  };
}
