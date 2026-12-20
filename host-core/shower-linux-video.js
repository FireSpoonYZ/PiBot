import { messageError } from './message-protocol.js';
import { SHOWER_MAX_FRAME_BASE64_BYTES } from './shower-protocol.js';

// x264 inserts one access unit delimiter before every picture. Limit the
// accumulator even if an encoder stops producing valid frame boundaries.
const AUD = Buffer.from([0, 0, 0, 1, 9]);
const JPEG_END = Buffer.from([0xff, 0xd9]);
const LIMIT = SHOWER_MAX_FRAME_BASE64_BYTES * 3 / 4;

export function videoSize({ width, height }, codec) {
  const scale = Math.min(1, (codec === 'h264' ? 1920 : 1280) / Math.max(width, height));
  const imageWidth = Math.floor(width * scale / 2) * 2;
  const imageHeight = Math.floor(height * scale / 2) * 2;
  return { imageWidth, imageHeight };
}

export function videoArgs({ display, width, height }, codec, fps, bitrateKbps) {
  const { imageWidth, imageHeight } = videoSize({ width, height }, codec);
  const args = [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'x11grab',
    '-draw_mouse', '1', '-framerate', String(fps), '-video_size', `${width}x${height}`,
    '-i', `:${display}.0`, '-an', '-vf', `scale=${imageWidth}:${imageHeight}`,
    '-threads', '3', '-flush_packets', '1',
  ];
  if (codec === 'h264') {
    args.push('-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
      '-profile:v', 'baseline', '-bf', '0', '-g', String(fps), '-crf', '25',
      '-maxrate', bitrateKbps + 'k', '-bufsize', bitrateKbps + 'k',
      '-x264-params', 'aud=1:repeat-headers=1:annexb=1', '-f', 'h264');
  } else {
    args.push('-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '8');
  }
  return { args: [...args, 'pipe:1'], imageWidth, imageHeight };
}

function hasIdr(bytes) {
  for (let i = 3; i < bytes.length; i++) {
    if ((bytes[i] & 31) === 5 && bytes[i - 1] === 1 && !bytes[i - 2] && !bytes[i - 3]) return true;
  }
  return false;
}

export async function* splitVideo(stream, codec) {
  let pending = Buffer.alloc(0);
  const avc = codec === 'h264';
  for await (const chunk of stream) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    for (;;) {
      const index = avc ? pending.indexOf(AUD, AUD.length) : pending.indexOf(JPEG_END);
      if (index < 0) break;
      const end = avc ? index : index + JPEG_END.length;
      const bytes = pending.subarray(0, end);
      pending = pending.subarray(end);
      if (end > LIMIT || (avc ? !bytes.subarray(0, AUD.length).equals(AUD) : bytes.readUInt16BE() !== 0xffd8)) {
        throw messageError('SHOWER_BACKEND_FAILED', 'Invalid video access unit');
      }
      yield { data: bytes.toString('base64'), key: !avc || hasIdr(bytes) };
    }
    if (pending.length > LIMIT + AUD.length) throw messageError('SHOWER_FRAME_TOO_LARGE', 'Video packet too large');
  }
}
