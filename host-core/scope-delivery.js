// 模块 12：管理作用域元数据投递。仅由 acceptScopeOffer/acknowledgeScope/
// recordScopeError 授权写入账本。
import { createDeliveryPump } from './delivery-pump.js';
import { digest } from './message-protocol.js';
import { SCOPE_SYNC_ERROR_CODES } from './scope-wire.js';

const storageCode = (err) => SCOPE_SYNC_ERROR_CODES.has(err?.code) ? err.code : 'STORAGE_ERROR';

export function createScopeDelivery({ messageLog, send, onChange }) {
  const pump = createDeliveryPump({
    readPage: (options) => messageLog.scopeOffers(options),
    prepare({ targetDeviceId, record, digest: flightDigest }) {
      const { scopeId, revision } = record.scope;
      return {
        frame: { type: 'scope-offer', targetDeviceId, record },
        id: scopeId,
        matches: (ack) =>
          ack.scopeId === scopeId && ack.revision === revision && ack.digest === flightDigest,
      };
    },
    send,
    backoffOnSendFailure: true,
    onChange: () => onChange?.(getStatus()),
    storageError: 'STORAGE_ERROR',
    makeProblem: (code, targetDeviceId, scopeId) => ({ scopeId, targetDeviceId, code }),
  });
  const getStatus = () => ({ online: pump.online, ...pump.getStatus() });

  const handleScopeOffer = (frame) => {
    if (!pump.online) return;
    let derivedAck;
    try {
      const { scopeId, revision } = frame.record.scope;
      derivedAck = { scopeId, revision, digest: digest(frame.record) };
    } catch {
      // 无法构成合法 ack/reject，忽略（结构非法应由 readServerFrame 拦截）。
      return;
    }
    let ack;
    try {
      ack = messageLog.acceptScopeOffer({ deviceId: frame.fromDeviceId }, frame.record);
    } catch (err) {
      pump.sendFrame({
        type: 'scope-reject', targetDeviceId: frame.fromDeviceId, ack: derivedAck, code: storageCode(err),
      });
      return;
    }
    // 提交成功（含重复 offer）稳定回 ACK，发送失败由源端超时重发再生。
    pump.sendFrame({ type: 'scope-ack', targetDeviceId: frame.fromDeviceId, ack });
  };

  const handleScopeAck = (frame) => {
    const ack = frame.ack;
    if (!pump.online || !ack || typeof ack !== 'object') return;
    // 迟到合法 ACK 也要落账；存储失败仍保留 flight，只有成功才精确清除。
    try {
      messageLog.acknowledgeScope({ deviceId: frame.fromDeviceId }, ack);
    } catch (err) {
      pump.reportProblem(storageCode(err), frame.fromDeviceId, ack.scopeId);
      return;
    }
    pump.acknowledge(frame.fromDeviceId, ack);
  };

  const handleScopeFailure = (target, { ack, code }) => {
    if (!pump.online || !ack || typeof ack !== 'object') return;
    pump.reject(target, ack, code, () => {
      try {
        messageLog.recordScopeError({ deviceId: target }, ack, code);
      } catch {
        // 诊断写入失败不阻断传输退避。
      }
    });
  };

  const handle = (frame) => {
    if (!frame || typeof frame !== 'object') return false;
    switch (frame.type) {
      case 'scope-offer':
        handleScopeOffer(frame);
        break;
      case 'scope-ack':
        handleScopeAck(frame);
        break;
      case 'scope-reject':
        handleScopeFailure(frame.fromDeviceId, frame);
        break;
      case 'scope-unavailable':
        handleScopeFailure(frame.targetDeviceId, frame);
        break;
      default:
        return false;
    }
    return true;
  };

  const { setOnline, wake, close } = pump;
  return { setOnline, wake, handle, getStatus, close };
}
