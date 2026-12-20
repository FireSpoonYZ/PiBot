// Bidirectional channel on the existing authenticated loopback listener.
// A single opening message binds the device, Bot, virtual screen and viewer.
import { WebSocketServer } from 'ws';
import { promisify } from 'node:util';
import { SHOWER_ERROR_CODES } from './shower-protocol.js';
import { decodeMessage, encodeMessage, inputErrorMessage, readInput, videoMessage } from './shower-rustdesk.js';

export function attachShowerChannel(server, runtime, authorize, track) {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/v1/shower/live') return socket.destroy();
    let caller;
    try {
      caller = authorize(req);
    } catch (error) {
      socket.end(`HTTP/1.1 ${error.status} Rejected\r\nConnection: close\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => ws.terminate());
      ws.once('message', data => track(serve(ws, data, runtime, caller)));
    });
  });
  return () => {
    wss.close();
    for (const ws of wss.clients) ws.terminate();
  };
}

async function serve(ws, data, runtime, caller) {
  const controller = new AbortController();
  const { signal } = controller;
  ws.once('close', () => controller.abort());
  const send = payload => {
    if (ws.readyState === ws.OPEN) ws.send(payload);
  };
  let timer;
  let qos;
  function stopVideo() {
    clearInterval(timer);
    qos?.close();
    qos = undefined;
  }
  try {
    const target = JSON.parse(data.toString());
    const { botId, sessionId, viewId } = target;
    const channel = {
      stopVideo,
      start(viewer) {
        qos = viewer;
        const probe = () => {
          const testDelay = qos.tick();
          if (testDelay) send(encodeMessage({ testDelay }));
        };
        timer = setInterval(probe, 1000);
        probe();
      },
    };
    const stream = await runtime.watchShower(target, { caller, signal, channel });
    const inputs = [];
    let draining = false;
    async function drain() {
      draining = true;
      while (!signal.aborted && inputs.length) {
        try {
          await runtime.sendShowerInput({ botId }, sessionId, inputs.shift(), { viewId, caller });
        } catch (error) {
          send(inputErrorMessage(error));
        }
      }
      draining = false;
    }
    ws.on('message', bytes => {
      try {
        const packet = decodeMessage(bytes);
        if (packet.testDelay) return qos?.reply();
        if (packet.misc) {
          const { option, refreshVideo } = packet.misc;
          if (option?.customFps) qos?.decoderFps(option.customFps);
          if (refreshVideo || packet.useJpeg) channel.refresh?.(packet.useJpeg);
          return;
        }
        const event = readInput(packet, viewId);
        const last = inputs.at(-1);
        // Keep all transitions, replace only an unsent motion of the same gesture.
        if (last && (event.phase === 'move' || event.phase === 'hover') &&
            last.phase === event.phase && last.gestureId === event.gestureId) inputs.pop();
        inputs.push(event);
        if (!draining) void drain();
      } catch (error) {
        send(inputErrorMessage(error));
      }
    });
    // RustDesk native path: pace on the transport write, not a network round trip.
    const write = promisify(ws.send.bind(ws));
    for await (const { frame } of stream) {
      if (signal.aborted) break;
      await write(videoMessage(frame));
    }
    ws.close(1000);
  } catch (error) {
    const code = error?.code;
    ws.close(4000, SHOWER_ERROR_CODES.includes(code) ? code : 'SHOWER_BACKEND_FAILED');
  } finally {
    controller.abort();
  }
}
