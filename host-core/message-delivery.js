// 模块 8：Host 消息投递。仅由 messageLog.receive/acknowledge 授权写入账本。
import { createDeliveryPump } from './delivery-pump.js';
import { digest, normalizeEnvelope } from './message-protocol.js';
import { DELIVERY_REJECT_CODES } from './relay-protocol.js';

const storageCode = (err) => DELIVERY_REJECT_CODES.has(err?.code) ? err.code : 'STORE_FAILED';

export function createMessageDelivery({ messageLog, send, onChange }) {
  const pump = createDeliveryPump({
    readPage: (options) => messageLog.outbox(options),
    prepare({ targetDeviceId, message }) {
      const { messageId } = message;
      const flightDigest = digest(message);
      return {
        frame: { type: 'deliver', targetDeviceId, message },
        id: messageId,
        matches: (ack) => ack.messageId === messageId && ack.digest === flightDigest,
      };
    },
    send,
    onChange: () => onChange?.(pump.getStatus()),
    storageError: 'STORE_FAILED',
    makeProblem: (code, targetDeviceId, messageId) => ({
      code, targetDeviceId, messageId, at: new Date().toISOString(),
    }),
  });

  const handleDeliver = (frame) => {
    let envelope;
    try {
      envelope = normalizeEnvelope(frame.message);
    } catch {
      // 结构非法应已被 readServerFrame 拦截；无法构成合法 reject，直接忽略。
      return;
    }
    let received;
    try {
      received = messageLog.receive({ deviceId: frame.fromDeviceId }, envelope);
    } catch (err) {
      pump.sendFrame({
        type: 'reject', targetDeviceId: frame.fromDeviceId, messageId: envelope.messageId,
        digest: digest(envelope), code: storageCode(err),
      });
      return;
    }
    if (received?.ack) {
      // 重复投递也稳定回 ACK；发送失败只丢弃，下次源端重发再生。
      pump.sendFrame({ type: 'ack', targetDeviceId: frame.fromDeviceId, ack: received.ack });
    }
  };

  const handleAck = (frame) => {
    const ack = frame.ack;
    if (!ack || typeof ack !== 'object') return;
    // 迟到合法 ACK 也要落账；存储失败仍保留 flight，只有成功才精确清除。
    try {
      messageLog.acknowledge({ deviceId: frame.fromDeviceId }, ack);
    } catch (err) {
      pump.reportProblem(storageCode(err), ack.recipientDeviceId, ack.messageId);
      return;
    }
    pump.acknowledge(ack.recipientDeviceId, ack);
  };

  const handle = (frame) => {
    if (!frame || typeof frame !== 'object') return;
    switch (frame.type) {
      case 'deliver':
        handleDeliver(frame);
        break;
      case 'ack':
        handleAck(frame);
        break;
      case 'reject':
        pump.reject(frame.fromDeviceId, frame, frame.code);
        break;
      case 'unavailable':
        pump.reject(frame.targetDeviceId, frame, frame.code);
        break;
    }
  };

  const { setOnline, wake, getStatus, close } = pump;
  return { setOnline, handle, wake, getStatus, close };
}
