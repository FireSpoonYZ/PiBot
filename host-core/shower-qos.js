import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let module;

// One RustDesk VideoQoS per encoder. All viewers of this display contribute
// delay and decoder feedback; each encoded frame counts only once.
export function createShowerQos(platform, now = () => performance.now()) {
  module ??= new WebAssembly.Module(readFileSync(join(import.meta.dirname, 'build', 'rustdesk-qos.wasm')));
  const { exports: qos } = new WebAssembly.Instance(module, { env: { monotonic_ms: now } });
  let nextId = 1;
  let targetBitrate = 0;
  let encoded = 0;
  return {
    get fps() { return qos.fps(); },
    bitrate(width, height) {
      targetBitrate = qos.bitrate(width, height, platform === 'android');
      return targetBitrate;
    },
    encoded() { encoded++; },
    open(fps) {
      const id = nextId++;
      qos.open(id, fps, platform === 'linux');
      let outstanding;
      let lastDelay = 0;
      return {
        tick() {
          const time = now();
          qos.tick(id, outstanding === undefined ? 0 : time - outstanding, encoded);
          encoded = 0;
          if (outstanding !== undefined) return;
          outstanding = time;
          return { lastDelay, targetBitrate };
        },
        reply() {
          if (outstanding === undefined) return;
          lastDelay = Math.round(now() - outstanding);
          outstanding = undefined;
          qos.reply(id, lastDelay);
        },
        decoderFps(fps) { qos.decoder_fps(id, fps); },
        close() { qos.disconnect(id); },
      };
    },
  };
}
