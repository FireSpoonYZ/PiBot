import protobuf from 'protobufjs';
import { readFileSync } from 'node:fs';
import { messageError } from './message-protocol.js';
import { SHOWER_MAX_FRAME_BASE64_BYTES, SHOWER_ERROR_CODES } from './shower-protocol.js';

const schema = import.meta.rustdeskProto ?? readFileSync(new URL('./third-party/rustdesk/message.proto', import.meta.url), 'utf8');
const { root } = protobuf.parse(schema);
const Message = root.lookupType('hbb.Message');
// Keep the upstream Message and its oneof intact. Only PiBot endpoints use
// these additional fields for the virtual display and JPEG compatibility.
for (const [name, id, type] of [
  ['seq', 1001, 'uint32'], ['width', 1002, 'uint32'], ['height', 1003, 'uint32'],
  ['imageWidth', 1004, 'uint32'], ['imageHeight', 1005, 'uint32'], ['jpeg', 1006, 'bytes'],
  ['gestureId', 1007, 'string'], ['cancel', 1008, 'bool'], ['scrollX', 1009, 'uint32'],
  ['scrollY', 1010, 'uint32'], ['androidKey', 1011, 'string'], ['inputError', 1012, 'string'],
  ['useJpeg', 1013, 'bool'],
]) Message.add(new protobuf.Field(name, id, type));
const keys = root.lookupEnum('hbb.ControlKey').values;
const names = {
  CTRL: 'Control', ALT: 'Alt', SHIFT: 'Shift', META: 'Meta', ENTER: 'Return',
  TAB: 'Tab', ESCAPE: 'Escape', SPACE: 'Space', BACKSPACE: 'Backspace', DELETE: 'Delete',
  LEFT: 'LeftArrow', UP: 'UpArrow', RIGHT: 'RightArrow', DOWN: 'DownArrow',
  HOME: 'Home', END: 'End', PAGEUP: 'PageUp', PAGEDOWN: 'PageDown',
};
const keyIds = new Map(Object.entries(names).map(([name, value]) => [name, keys[value]]));
for (let i = 1; i <= 12; i++) keyIds.set('F' + i, keys['F' + i]);
const keyNames = new Map([...keyIds].map(([name, id]) => [id, name]));

// RustDesk src/common.rs::input and src/client.rs::send_mouse.
const buttons = { left: 1, right: 2, middle: 4, back: 8 };
const buttonNames = { 1: 'left', 2: 'right', 4: 'middle', 8: 'back' };
const DOWN = 1, UP = 2, WHEEL = 3, TYPE_MASK = 7;

export function encodeMessage(value) {
  return Message.encode(value).finish();
}

export function decodeMessage(bytes) {
  return Message.decode(bytes);
}

export function videoMessage(frame) {
  const { seq, width, height, imageWidth, imageHeight } = frame;
  const data = Buffer.from(frame.data, 'base64');
  const picture = { seq, width, height, imageWidth, imageHeight };
  if (frame.codec === 'jpeg') return encodeMessage({ ...picture, jpeg: data });
  const frames = [{ key: frame.key, pts: Math.round(performance.now()), data }];
  return encodeMessage({ ...picture, videoFrame: { h264s: { frames } } });
}

export function videoEvent(packet, sessionId) {
  if (packet.inputError) return { type: 'shower-input-error', code: packet.inputError };
  const { seq, width, height, imageWidth, imageHeight } = packet;
  const avc = packet.videoFrame?.h264s?.frames[0];
  const data = avc ? avc.data : packet.jpeg;
  if (!seq || !data.length || data.length > SHOWER_MAX_FRAME_BASE64_BYTES * 3 / 4 ||
      ![width, height, imageWidth, imageHeight].every(n => n > 0 && n <= 4096)) {
    throw messageError('BAD_FRAME', 'Invalid Shower picture');
  }
  return { type: 'shower-frame', frame: {
    sessionId, seq, key: avc ? avc.key : true, codec: avc ? 'h264' : 'jpeg',
    pts: avc ? Number(avc.pts) : undefined, width, height, imageWidth, imageHeight,
    data: data.toString('base64'),
  } };
}

// RustDesk's TestDelay is answered on the same connection, never by the Center.
export function receiveShowerMessage(bytes, target, write) {
  const packet = decodeMessage(bytes);
  if (packet.testDelay) {
    write(bytes);
    return;
  }
  return videoEvent(packet, target.sessionId);
}

export function inputMessage(input) {
  switch (input.type) {
    case 'pointer': {
      const { phase, x, y, width, height, gestureId } = input;
      const type = phase === 'down' ? DOWN : phase === 'up' || phase === 'cancel' ? UP : 0;
      const mask = phase === 'hover' ? 0 : (buttons[input.button] << 3) | type;
      return encodeMessage({ mouseEvent: { mask, x, y }, width, height, gestureId, cancel: phase === 'cancel' });
    }
    case 'scroll':
      return encodeMessage({ scrollX: input.x, scrollY: input.y,
        mouseEvent: { mask: WHEEL, x: -(input.deltaX ?? 0), y: -input.deltaY } });
    case 'text':
      return encodeMessage({ keyEvent: { seq: input.text } });
    case 'key': {
      const modifiers = input.modifiers?.map(name => keyIds.get(name));
      const controlKey = keyIds.get(input.key);
      const keyEvent = { press: true, modifiers };
      if (controlKey) keyEvent.controlKey = controlKey;
      else if (input.key.length === 1) keyEvent.chr = input.key.codePointAt(0);
      else return encodeMessage({ androidKey: input.key, keyEvent });
      return encodeMessage({ keyEvent });
    }
    case 'video': {
      const misc = input.fps ? { option: { customFps: input.fps } } : { refreshVideo: true };
      return encodeMessage({ useJpeg: input.jpeg, misc });
    }
    default:
      throw messageError('INVALID_ARGUMENT', 'Unknown Shower event');
  }
}

export function readInput(packet, viewId) {
  const { mouseEvent: mouse, keyEvent: key } = packet;
  if (mouse) {
    const { mask, x, y } = mouse;
    if (mask === WHEEL) return { type: 'scroll', x: packet.scrollX, y: packet.scrollY, deltaX: -x || 0, deltaY: -y || 0 };
    const type = mask & TYPE_MASK;
    const phase = packet.cancel ? 'cancel' : !mask ? 'hover' : type === DOWN ? 'down' : type === UP ? 'up' : 'move';
    return { type: 'pointer', x, y, phase, button: mask ? buttonNames[mask >> 3] : 'left',
      width: packet.width, height: packet.height, gestureId: packet.gestureId, viewId };
  }
  if (key?.seq) return { type: 'text', text: key.seq };
  if (key) return {
    type: 'key', key: packet.androidKey || keyNames.get(key.controlKey) || String.fromCodePoint(key.chr),
    modifiers: key.modifiers.map(id => keyNames.get(id)),
  };
  throw messageError('INVALID_ARGUMENT', 'Unknown Shower event');
}

export function inputErrorMessage(error) {
  return encodeMessage({ inputError: SHOWER_ERROR_CODES.includes(error?.code) ? error.code : 'SHOWER_INPUT_FAILED' });
}
