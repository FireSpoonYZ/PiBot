import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopIdentity, DesktopViewApi } from '../connection/types';
import type { ShowerLiveFrame, ShowerLiveTarget, ShowerStreamEvent } from '../../../host-core/index';

type Packet = ShowerLiveFrame['frame'];
type Subscription = Omit<ShowerLiveTarget, 'kind' | 'botId'>;
type Send = (event: ShowerStreamEvent) => void;
export type SubscribeShower = (
  target: Subscription,
  receive: (packet: Packet) => void,
  fail: (code: string) => void,
  inputError: (code: string) => void,
) => { send: Send; close: () => void };

// Serialize only the local IPC writes. One batch can contain any number of
// down/up/key events; never wait for the other device to execute them.
export function showerWriter(write: (batch: ShowerStreamEvent[]) => Promise<void>, fail: (error: unknown) => void) {
  let writing = false;
  let queue: ShowerStreamEvent[] = [];
  async function flush() {
    writing = true;
    try {
      while (queue.length) {
        const batch = queue;
        queue = [];
        await write(batch);
      }
    } catch (error) {
      queue = [];
      fail(error);
    } finally {
      writing = false;
    }
  }
  return (event: ShowerStreamEvent) => {
    const tail = queue[queue.length - 1];
    if (event.type === 'pointer' && (event.phase === 'move' || event.phase === 'hover')
        && tail?.type === 'pointer' && tail.phase === event.phase && tail.gestureId === event.gestureId) queue.pop();
    queue.push(event);
    if (!writing) void flush();
  };
}

export function showerSubscriber(
  api: DesktopViewApi | undefined, identity: DesktopIdentity | null | undefined, botId: string | null,
): SubscribeShower | undefined {
  if (!api || !identity || !botId) return;
  return (target, receive, fail, inputError) => {
    let closed = false;
    const handle = api.observe(identity, { ...target, kind: 'shower', botId }, event => {
      if (closed) return;
      if ('error' in event) fail(event.error.code);
      else if (event.frame.type === 'shower-frame') receive(event.frame.frame);
      else if (event.frame.type === 'shower-input-error') inputError(event.frame.code);
      else if (event.frame.type === 'end') fail('DISCONNECTED');
    });
    function disconnected(err: unknown) {
      if (!closed) fail((err as { code?: string })?.code ?? 'DISCONNECTED');
    }
    void handle.ready.catch(disconnected);
    return {
      send: showerWriter(async batch => {
        if (!closed) await handle.sendShower!(batch);
      }, disconnected),
      close() { closed = true; void handle.close().catch(() => {}); },
    };
  };
}

function avcCodec(bytes: Uint8Array) {
  // SPS carries the actual profile, constraint flags and level of this encoder.
  for (let i = 3; i + 3 < bytes.length; i++) {
    if ((bytes[i] & 31) === 7 && bytes[i - 1] === 1 && !bytes[i - 2] && !bytes[i - 3]) {
      return 'avc1.' + Array.from(bytes.subarray(i + 1, i + 4), b => b.toString(16).padStart(2, '0')).join('');
    }
  }
  throw new Error('Missing AVC configuration');
}

// RustDesk 1.5.5 src/client.rs::fps_calculate and client/io_loop.rs::fps_control,
// adapted to one WebCodecs decoder. Measure decoding time, not time between frames.
function decoderStats(send: Send) {
  let count = -3;
  let duration = 0;
  let capacity = 0;
  let idle = 0;
  let lastFps: number | undefined;
  let changed = false;
  return {
    decoded(elapsed: number) {
      changed = true;
      if (++count <= 0) return;
      duration += elapsed;
      if (count % 10 === 0 && duration > 0) capacity = Math.floor(count * 1000 / duration);
      if (count === 30) { count = 0; duration = 0; }
    },
    tick(queued: number) {
      if (!capacity || (!changed && !queued)) return;
      changed = false;
      const limit = Math.min(30, Math.floor(capacity * 4 / 5));
      idle = queued > 1 ? 0 : idle + 1;
      const decrease = (queued > 1 && (lastFps ?? 30) > limit) || queued > Math.max(1, capacity / 2);
      if (!lastFps || decrease || (idle > 3 && lastFps + 3 <= limit)) {
        const fps = Math.max(1, decrease && limit < queued ? Math.floor(limit / 2) : limit);
        if (lastFps !== fps) send({ type: 'video', fps });
        lastFps = fps;
      }
    },
  };
}

interface State {
  sessionId: string;
  viewId?: string;
  width?: number;
  height?: number;
  mode: 'connecting' | 'h264' | 'jpeg' | 'legacy' | 'error';
  error?: string;
  send?: Send;
}

export function useShowerStream(
  subscribe: SubscribeShower | undefined, sessionId: string | null, inputError: (code: string) => void,
) {
  const [state, setState] = useState<State | null>(null);
  const [revision, retry] = useState(0);
  const current = state?.sessionId === sessionId ? state : null;
  const refresh = () => current?.send ? current.send({ type: 'video', refresh: true }) : retry(n => n + 1);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const previous = useRef<HTMLCanvasElement | null>(null);
  const attach = useCallback((element: HTMLCanvasElement | null) => {
    const old = previous.current;
    canvas.current = element;
    if (element && old && old !== element) {
      element.width = old.width;
      element.height = old.height;
      element.getContext('2d')?.drawImage(old, 0, 0);
    }
    if (element) previous.current = element;
  }, []);

  useEffect(() => {
    if (!sessionId || !subscribe) { setState(null); return; }
    const session = sessionId;
    const viewId = crypto.randomUUID();
    let codec: Subscription['codec'] = typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function'
      ? 'h264' : 'jpeg';
    let channel: ReturnType<SubscribeShower> | undefined;
    let closed = false;
    let rendered: Packet | undefined;
    let lastSeq = 0;
    let decoder: VideoDecoder | undefined;
    let requestedKey = false;
    let format: Packet | undefined;
    let decoding = false;
    let latest: Packet | undefined;
    const starts = new Map<number, number>();
    const send: Send = event => channel?.send(event);
    const stats = decoderStats(send);
    const timer = window.setInterval(() => {
      if (decoder) stats.tick(decoder.decodeQueueSize);
    }, 1000);
    // A static screen is not a disconnect. Only a decoder waiting for its
    // first picture needs a startup timeout; transport errors close the viewer.
    let startup = window.setTimeout(fallback, 5500);
    setState({ sessionId: session, mode: 'connecting' });

    function resetDecoder() {
      if (decoder && decoder.state !== 'closed') decoder.close();
      decoder = undefined;
      format = undefined;
      starts.clear();
    }

    function close() {
      if (closed) return;
      closed = true;
      window.clearTimeout(startup);
      window.clearInterval(timer);
      channel?.close();
      resetDecoder();
      latest = undefined;
      const el = canvas.current;
      el?.getContext('2d')?.clearRect(0, 0, el.width, el.height);
      previous.current = canvas.current;
    }

    function fail(error: string) {
      if (closed) return;
      close();
      const legacy = !rendered && (error === 'CONTROL_UNAVAILABLE' || error === 'INVALID_ARGUMENT');
      setState({ sessionId: session, mode: legacy ? 'legacy' : 'error', error });
    }

    function fallback() {
      if (closed) return;
      if (codec === 'jpeg') { fail('DECODE_FAILED'); return; }
      resetDecoder();
      codec = 'jpeg';
      send({ type: 'video', jpeg: true });
      window.clearTimeout(startup);
      startup = window.setTimeout(() => fail('SHOWER_CAPTURE_TIMEOUT'), 5500);
    }

    function draw(image: CanvasImageSource, frame: Packet) {
      const el = canvas.current;
      if (closed || !el) return;
      const ctx = el.getContext('2d');
      if (!ctx) { fail('DECODE_FAILED'); return; }
      const { imageWidth: w, imageHeight: h, width, height } = frame;
      if (el.width !== w || el.height !== h) { el.width = w; el.height = h; }
      ctx.drawImage(image, 0, 0, w, h);
      if (rendered?.codec !== frame.codec || rendered.width !== width || rendered.height !== height) {
        window.clearTimeout(startup);
        setState({ sessionId: session, mode: frame.codec, viewId, width, height, send });
      }
      rendered = frame;
    }

    function jpeg(frame: Packet) {
      if (decoding) { latest = frame; return; }
      decoding = true;
      const img = new Image();
      img.onload = () => {
        draw(img, frame);
        decoding = false;
        const queued = latest;
        latest = undefined;
        if (queued) jpeg(queued);
      };
      img.onerror = () => fail('DECODE_FAILED');
      img.src = 'data:image/jpeg;base64,' + frame.data;
    }

    function receive(frame: Packet) {
      if (closed || frame.sessionId !== session || frame.seq <= lastSeq) return;
      const gap = lastSeq && frame.seq !== lastSeq + 1;
      lastSeq = frame.seq;
      if (frame.codec === 'jpeg') {
        if (codec !== 'jpeg') { resetDecoder(); codec = 'jpeg'; }
        jpeg(frame);
        return;
      }
      if (codec !== 'h264') return;
      try {
        if (gap || starts.size >= 120 || (format && (format.width !== frame.width ||
            format.height !== frame.height || format.imageWidth !== frame.imageWidth ||
            format.imageHeight !== frame.imageHeight))) resetDecoder();
        if (!decoder && !frame.key) {
          if (!requestedKey) send({ type: 'video', refresh: true });
          requestedKey = true;
          return;
        }
        const raw = atob(frame.data);
        const data = new Uint8Array(raw.length);
        for (let i = 0; i < data.length; i++) data[i] = raw.charCodeAt(i);
        if (!decoder) {
          const next = new VideoDecoder({
            output(video) {
              try {
                if (decoder !== next) return;
                const start = starts.get(video.timestamp);
                if (start !== undefined) stats.decoded(performance.now() - start);
                starts.delete(video.timestamp);
                draw(video, frame);
              } finally { video.close(); }
            },
            error: () => { if (decoder === next) fallback(); },
          });
          requestedKey = false;
          decoder = next;
          format = frame;
          decoder.configure({ codec: avcCodec(data), optimizeForLatency: true });
        }
        const timestamp = frame.pts === undefined ? Math.round(frame.seq * 1_000_000 / 30) : frame.pts * 1000;
        starts.set(timestamp, performance.now());
        decoder.decode(new EncodedVideoChunk({ type: frame.key ? 'key' : 'delta', timestamp, data }));
      } catch { fallback(); }
    }

    try {
      channel = subscribe({ viewId, codec, sessionId: session, fps: 30 }, receive, fail, inputError);
      if (closed) channel.close();
    } catch (error) {
      fail((error as { code?: string })?.code ?? 'DISCONNECTED');
    }
    return close;
  }, [sessionId, subscribe, revision, inputError]);

  return {
    ...current, attach, refresh,
    ready: !!current?.viewId && !!subscribe,
    legacy: !subscribe || current?.mode === 'legacy',
  };
}
