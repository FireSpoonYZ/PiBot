// A live viewer belongs to one authenticated control peer and one concrete
// record. Video must not occupy the per-Bot action FIFO while waiting for frames.
import { randomUUID } from 'node:crypto';
import { createShowerQos } from './shower-qos.js';
import { messageError } from './message-protocol.js';
import { SHOWER_MAX_FRAME_BASE64_BYTES } from './shower-protocol.js';

function mismatch() {
  return messageError('SHOWER_SESSION_MISMATCH', '虚拟屏预览或接管已失效，请重新连接后接管');
}

export function createShowerViewers(enqueueCleanup) {
  const views = new Map();
  const controllers = new Map();
  const pending = new WeakMap();
  const sources = { h264: new WeakMap(), jpeg: new WeakMap() };

  // RustDesk video_service: one encoder per display, fan out to all waiting
  // connections. A slow writer rejoins at an IDR instead of buffering a second GOP.
  function readPicture(source, view) {
    const next = Promise.withResolvers();
    view.waiting = next;
    if (!source.reading) {
      source.reading = true;
      source.frames.next().then(result => {
        source.reading = false;
        if (!result.done) source.qos?.encoded();
        for (const viewer of source.viewers) {
          if (viewer.waiting) {
            viewer.waiting.resolve(result);
            viewer.waiting = null;
          } else {
            viewer.needKey = true;
          }
        }
      }, error => {
        source.error = error;
        for (const viewer of source.viewers) viewer.waiting?.reject(error);
      });
    }
    return next.promise;
  }

  async function* pictures(view, codec, fps, channel) {
    const { backend, record, signal } = view;
    const pool = sources[codec];
    let source = pool.get(record);
    if (!source) {
      const stop = new AbortController();
      const qos = codec === 'h264' ? createShowerQos(backend.platform) : undefined;
      source = { stop, qos, viewers: new Set() };
      source.frames = backend.video(record, { codec, fps, signal: stop.signal, qos, channel: source });
      pool.set(record, source);
    } else if (codec === 'h264') {
      // A static display might never send another delta to trigger recovery.
      source.refresh = true;
    }
    source.viewers.add(view);
    view.needKey = true;
    let closing;
    const leave = () => {
      if (!source.viewers.delete(view)) return;
      view.waiting?.resolve({ done: true });
      view.waiting = null;
      channel.stopVideo?.();
      if (!source.viewers.size) {
        pool.delete(record);
        source.stop.abort();
        closing = source.frames.return().catch(() => {});
      }
    };
    signal.addEventListener('abort', leave, { once: true });
    try {
      if (source.qos && channel.start) channel.start(source.qos.open(fps));
      channel.refresh = jpeg => {
        if (jpeg && codec === 'h264') {
          channel.jpeg = true;
          leave();
        } else source.refresh = true;
      };
      while (!signal.aborted && source.viewers.has(view)) {
        if (source.error) throw source.error;
        const { value, done } = await readPicture(source, view);
        if (done || !source.viewers.has(view)) return;
        if (view.needKey && !value.key) {
          if (!view.refreshPending) source.refresh = true;
          view.refreshPending = true;
          continue;
        }
        view.needKey = false;
        view.refreshPending = false;
        yield value;
      }
    } finally {
      signal.removeEventListener('abort', leave);
      channel.refresh = undefined;
      leave();
      await closing;
    }
  }

  function requireView(record, viewId, caller) {
    const view = views.get(viewId);
    if (!view || view.record !== record || view.signal.aborted ||
        view.caller.clientId !== caller?.clientId || view.caller.transport !== caller.transport) {
      throw mismatch();
    }
    return view;
  }

  // This is the only compensating event. Never replay a tap/down after a timeout.
  async function cancelPointer(view) {
    const pointer = view?.pointer;
    if (!pointer) return;
    view.pointer = null;
    await view.backend.input(view.record, { ...pointer, phase: 'cancel' }, {
      source: 'human', taskId: 'human:' + randomUUID(),
    });
  }

  function detach(view) {
    if (views.get(view.id) !== view) return;
    views.delete(view.id);
    if (controllers.get(view.record) === view) controllers.delete(view.record);
    if (view.pointer) enqueueCleanup(view.record, () => cancelPointer(view));
  }

  async function* video(backend, record, { viewId, codec, fps }, { caller, signal, channel = {} }) {
    if (!caller?.clientId) throw mismatch();
    if (!backend.video) throw messageError('SHOWER_UNSUPPORTED', '当前环境不提供视频串流');
    if (views.has(viewId)) {
      throw messageError('SHOWER_BUSY', '虚拟屏预览已存在');
    }
    const stop = new AbortController();
    const combined = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    combined.throwIfAborted();
    const view = { id: viewId, record, backend, caller, signal: combined, stop };
    views.set(viewId, view);
    const onAbort = () => detach(view);
    combined.addEventListener('abort', onAbort, { once: true });
    try {
      let seq = 0;
      // Changing codecs replaces only the encoder, not the viewer or its control grant.
      while (!combined.aborted) {
        try {
          for await (const packet of pictures(view, codec, fps, channel)) {
            if (combined.aborted) return;
            const { key, width, height, imageWidth, imageHeight, data } = packet;
            if (packet.codec !== codec || typeof key !== 'boolean' || (codec === 'jpeg' && !key) ||
                ![width, height, imageWidth, imageHeight].every(n => Number.isInteger(n) && n > 0 && n <= 4096) ||
                typeof data !== 'string' || !data.length || data.length > SHOWER_MAX_FRAME_BASE64_BYTES) {
              throw messageError('SHOWER_BACKEND_FAILED', '虚拟屏编码数据无效');
            }
            if (view.pointer && (width !== view.width || height !== view.height)) {
              enqueueCleanup(record, () => cancelPointer(view));
            }
            view.width = width;
            view.height = height;
            yield { type: 'shower-frame', frame: {
              sessionId: record.sessionId, seq: ++seq, codec, key, width, height, imageWidth, imageHeight, data,
            } };
          }
          if (codec === 'jpeg' || !channel.jpeg) return;
        } catch (error) {
          if (combined.aborted) return;
          if (codec !== 'h264' || !['SHOWER_UNSUPPORTED', 'SHOWER_BACKEND_FAILED',
            'SHOWER_FRAME_TOO_LARGE', 'SHOWER_CAPTURE_TIMEOUT'].includes(error?.code)) throw error;
        }
        codec = 'jpeg';
      }
    } finally {
      combined.removeEventListener('abort', onAbort);
      detach(view);
    }
  }

  // Validate synchronously before interrupting work. Only grant input once the
  // abort has succeeded; a disconnected or superseded view cannot regain it.
  function takeover(record, { viewId, caller } = {}) {
    const next = viewId === undefined ? null : requireView(record, viewId, caller);
    const previous = controllers.get(record);
    controllers.delete(record);
    const attempt = {};
    pending.set(record, attempt);
    if (previous?.pointer) enqueueCleanup(record, () => cancelPointer(previous));
    return () => {
      if (!next) return;
      if (pending.get(record) !== attempt || next !== requireView(record, viewId, caller)) throw mismatch();
      pending.delete(record);
      controllers.set(record, next);
    };
  }

  function checkControl(record, viewId, caller) {
    const controller = controllers.get(record);
    // A legacy client can still take over explicitly. It cannot inherit another
    // viewer's current grant, nor use a closed stream for text or keys.
    if (viewId === undefined && !controller) return;
    if (controller !== requireView(record, viewId, caller)) throw mismatch();
  }

  async function pointer(record, input, caller, options) {
    const view = requireView(record, input.viewId, caller);
    if (controllers.get(record) !== view || options.source !== 'human') throw mismatch();
    const current = view.pointer;
    if (input.phase === 'cancel' && !current) return { type: 'pointer', sessionId: record.sessionId };
    if (input.phase === 'hover') {
      if (view.backend.platform === 'android') throw messageError('SHOWER_UNSUPPORTED', 'Touch display has no mouse hover');
      if (current || input.width !== view.width || input.height !== view.height) throw mismatch();
      return view.backend.input(record, input, options);
    }
    if (input.phase === 'down' ? current :
        (!current || current.gestureId !== input.gestureId || current.button !== input.button)) {
      throw mismatch();
    }
    if (input.phase !== 'cancel' && (input.width !== view.width || input.height !== view.height ||
        (current && (input.width !== current.width || input.height !== current.height)))) {
      await cancelPointer(view);
      throw mismatch();
    }
    view.pointer = input;
    try {
      const result = await view.backend.input(record, input, options);
      if (input.phase === 'up' || input.phase === 'cancel') view.pointer = null;
      return result;
    } catch (error) {
      await cancelPointer(view).catch(() => {});
      throw error;
    }
  }

  async function stop(record) {
    for (const view of Array.from(views.values())) {
      if (record && view.record !== record) continue;
      const cancel = cancelPointer(view);
      view.stop.abort();
      await cancel.catch(() => {});
    }
  }

  return { video, takeover, pointer, checkControl, stop, holding: record => !!controllers.get(record)?.pointer };
}
