import type { RemoteControlOutcome } from './types.ts';

export class DesktopRemoteError extends Error {
  readonly code: string;
  readonly outcome: RemoteControlOutcome;
  constructor(shape: { code: string; message: string; outcome: RemoteControlOutcome }) {
    const rawMsg = shape.message.trim();
    const body = rawMsg.startsWith(`${shape.code}:`)
      ? rawMsg.slice(shape.code.length + 1).trim()
      : rawMsg;
    super(body ? `${shape.code}: ${body}` : shape.code);
    this.name = 'DesktopRemoteError';
    this.code = shape.code;
    this.outcome = shape.outcome;
  }
}

export function toError(e: unknown): DesktopRemoteError {
  if (e instanceof DesktopRemoteError) return e;
  if (typeof e === 'object' && e !== null) {
    const s = e as { code?: unknown; message?: unknown; outcome?: unknown };
    if (typeof s.code === 'string') {
      const outcome: RemoteControlOutcome =
        s.outcome === 'not-sent' || s.outcome === 'unconfirmed' || s.outcome === 'responded'
          ? s.outcome
          : 'unconfirmed';
      return new DesktopRemoteError({
        code: s.code,
        message: typeof s.message === 'string' ? s.message : '',
        outcome,
      });
    }
  }
  return new DesktopRemoteError({
    code: 'INTERNAL',
    message: e instanceof Error ? e.message : String(e),
    outcome: 'unconfirmed',
  });
}

/** relay 侧「目标 Host 不可达」错误族：peer 不在线或控制通道不可用，不代表客户端
 * transport/中心连接断开。此类错误只应出现在对应目标上下文，不得升级为全局离线横幅。 */
export function isTargetOfflineError(e: unknown): boolean {
  const code = e && typeof e === 'object' ? (e as { code?: unknown }).code : undefined;
  return code === 'OFFLINE' || code === 'CONTROL_UNAVAILABLE';
}
