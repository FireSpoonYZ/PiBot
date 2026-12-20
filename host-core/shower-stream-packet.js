import { isBrowserStreamId } from './bot-browser/stream-packet.js';

// The Center rewrites only the route UUID, just like PBS1. The endpoints
// exchange the same protobuf on loopback and across an authenticated device link.
const HEADER = 40;

export function routeShowerPacket(streamId, payload, input = false) {
  const bytes = Buffer.allocUnsafe(HEADER + payload.length);
  bytes.write((input ? 'PSI2' : 'PSV2') + streamId, 0, HEADER, 'ascii');
  bytes.set(payload, HEADER);
  return bytes;
}

// TestDelay and input errors each travel as a standalone Message. Never
// discard the one outstanding probe: without its reply QoS cannot recover.
// Only the two protobuf tags are needed here, not the video contents.
export function isShowerFeedback(payload) {
  return payload[0] === 0x2a || (payload[0] === 0xa2 && payload[1] === 0x3f);
}

export function readShowerPacket(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length <= HEADER) return null;
  const magic = bytes.toString('latin1', 0, 4);
  if (magic !== 'PSV2' && magic !== 'PSI2') return null;
  const streamId = bytes.toString('latin1', 4, HEADER);
  if (!isBrowserStreamId(streamId)) return null;
  return { type: magic === 'PSI2' ? 'shower-input' : 'shower-frame', streamId, payload: bytes.subarray(HEADER), bytes };
}
