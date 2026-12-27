import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { splitVideo, videoArgs } from '../../host-core/shower-linux-video.js';
import { createShowerQos } from '../../host-core/shower-qos.js';
import { sourcePoint } from '../src/screen/showerPointer.ts';
import { showerWriter } from '../src/screen/showerStream.ts';

test('FFmpeg stays on the private X display and emits bounded, independently recoverable access units', async () => {
  const { args, imageWidth, imageHeight } = videoArgs({ display: 102, width: 1365, height: 768 }, 'h264', 15, 1800);
  assert.equal(args[args.indexOf('-i') + 1], ':102.0');
  assert.equal(args.includes('-frames:v'), false);
  assert.equal(imageWidth % 2, 0);
  assert.equal(imageHeight % 2, 0);
  const aud = [0, 0, 0, 1, 9, 0xf0];
  const idr = Buffer.from([...aud, 0, 0, 1, 7, 42, 0, 0, 1, 8, 34, 0, 0, 1, 0x65, 123]);
  const delta = Buffer.from([...aud, 0, 0, 1, 0x41, 98]);
  const bytes = Buffer.concat([idr, delta, idr]);
  const parts = Array.from(bytes, byte => Buffer.from([byte]));
  const frames = await Array.fromAsync(splitVideo(parts, 'h264'));
  assert.deepEqual(frames, [{ key: true, data: idr.toString('base64') }, { key: false, data: delta.toString('base64') }]);
  const jpeg = Buffer.from([255, 216, 1, 255, 217]);
  const stream = [jpeg.subarray(0, 4), Buffer.concat([jpeg.subarray(4), jpeg])];
  assert.equal((await Array.fromAsync(splitVideo(stream, 'jpeg'))).length, 2);
  await assert.rejects(splitVideo([Buffer.alloc(600000)], 'h264').next(), { code: 'SHOWER_FRAME_TOO_LARGE' });
});

test('RustDesk WASM shares one encoder, slows on a stalled probe and recovers on fresh replies', () => {
  let time = 0;
  const encoder = createShowerQos('android', () => time);
  const a = encoder.open(30);
  function reply() {
    for (let n = 0; n < 30; n++) encoder.encoded();
    assert.ok(a.tick());
    time += 15;
    a.reply();
    time += 1000;
  }
  assert.equal(encoder.fps, 15);
  assert.equal(encoder.bitrate(800, 600), 1675);
  reply();
  reply();
  assert.equal(encoder.fps, 30);
  const b = encoder.open(7);
  assert.equal(encoder.fps, 7);
  b.close();
  assert.equal(encoder.fps, 30);
  reply();
  reply();
  assert.ok(a.tick());
  for (const fps of [30, 15, 7, 5]) {
    time += 1001;
    assert.equal(a.tick(), undefined);
    assert.equal(encoder.fps, fps);
  }
  assert.ok(encoder.bitrate(800, 600) < 1675);
  a.reply();
  reply();
  reply();
  assert.equal(encoder.fps, 30);
  a.decoderFps(11);
  reply();
  assert.equal(encoder.fps, 11);
  a.close();
});

test('preview letterboxing and a slow control channel preserve bound gesture order', async () => {
  const canvas = {
    width: 320, height: 240,
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 400, height: 400 }),
  };
  assert.equal(sourcePoint(canvas, 100, 25, 800, 600), null);
  assert.deepEqual(sourcePoint(canvas, 210, 210, 800, 600), { x: 400, y: 300 });
  assert.deepEqual(sourcePoint(canvas, 500, 500, 800, 600, true), { x: 799, y: 599 });
  const calls = [];
  const first = Promise.withResolvers();
  const send = showerWriter(async batch => {
    calls.push(batch.map(e => [e.phase, e.x]));
    if (calls.length === 1) await first.promise;
  }, assert.fail);
  const point = (phase, x) => send({ type: 'pointer', phase, x });
  point('down', 1);
  for (let x = 2; x <= 30; x++) point('move', x);
  point('up', 31);
  for (let i = 0; i < 10; i++) { point('down', i); point('up', i); }
  point('down', 5);
  point('cancel', 5);
  assert.deepEqual(calls, [[['down', 1]]]);
  first.resolve();
  await setImmediate();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], [['move', 30], ['up', 31],
    ...Array.from({ length: 10 }, (_, i) => [['down', i], ['up', i]]).flat(),
    ['down', 5], ['cancel', 5]]);
});
