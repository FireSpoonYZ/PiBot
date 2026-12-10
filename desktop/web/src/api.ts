import { Channel, invoke } from '@tauri-apps/api/core';
import { BrokerClient } from '../../../web/src/connection/brokerClient.ts';
import { toError } from '../../../web/src/connection/remoteError.ts';
import type { DesktopTransport, DesktopTransportEvent } from '../../../web/src/connection/transport.ts';
import type {
  BrokerOpParams,
  BrokerOpResult,
  DesktopDraftFileRef,
  DesktopImagePickSource,
  DesktopPickedImage,
  LiveTarget,
  PublicBrokerOperation,
} from '../../../web/src/connection/types.ts';

export { DesktopRemoteError, isTargetOfflineError, toError } from '../../../web/src/connection/remoteError.ts';
export type { DesktopTransport } from '../../../web/src/connection/transport.ts';

interface ObserveInvokeArgs {
  observationId: string;
  targetDeviceId: string;
  target: LiveTarget | { kind: 'connection' };
  onEvent: Channel<DesktopTransportEvent>;
}

/** 默认桌面传输：Tauri 命令 → M17 broker sidecar；失败只规范化，不重试、不重放。 */
const tauriTransport: DesktopTransport = {
  changeFeedEventsAvailable: true,
  async request<K extends PublicBrokerOperation>(
    op: K,
    params: BrokerOpParams<K>,
  ): Promise<BrokerOpResult<K>> {
    try {
      return (await invoke('desktop_request', { request: { op, params } })) as BrokerOpResult<K>;
    } catch (e) {
      throw toError(e);
    }
  },
  async pickFile(): Promise<DesktopDraftFileRef | null> {
    try {
      return (await invoke('desktop_pick_file')) as DesktopDraftFileRef | null;
    } catch (e) {
      throw toError(e);
    }
  },
  async pickImages(source: DesktopImagePickSource): Promise<DesktopPickedImage[]> {
    try {
      return (await invoke('desktop_pick_images', { source })) as DesktopPickedImage[];
    } catch (e) {
      throw toError(e);
    }
  },
  async observe(observationId, targetDeviceId, target, onEvent): Promise<void> {
    const channel = new Channel<DesktopTransportEvent>();
    channel.onmessage = onEvent;
    try {
      // 直接用字面量：interface 无 index signature，先赋给变量再传 invoke 会 TS2345。
      await invoke(
        'desktop_observe',
        { observationId, targetDeviceId, target, onEvent: channel } satisfies ObserveInvokeArgs,
      );
    } catch (e) {
      throw toError(e);
    }
  },
  async unobserve(observationId): Promise<void> {
    try {
      await invoke('desktop_unobserve', { observationId });
    } catch (e) {
      throw toError(e);
    }
  },
};

/** 公共 broker 请求（observe/unobserve 除外；observe_ack 留在原生本地）。 */
export function request<K extends PublicBrokerOperation>(
  op: K,
  params: BrokerOpParams<K>,
): Promise<BrokerOpResult<K>> {
  return tauriTransport.request(op, params);
}

export function pickFile(): Promise<DesktopDraftFileRef | null> {
  return tauriTransport.pickFile();
}

export function pickImages(source: DesktopImagePickSource): Promise<DesktopPickedImage[]> {
  return tauriTransport.pickImages ? tauriTransport.pickImages(source) : Promise.resolve([]);
}

export class DesktopViewApiImpl extends BrokerClient {
  constructor(transport: DesktopTransport = tauriTransport) {
    super(transport);
  }
}

export function createDesktopClient(transport?: DesktopTransport): DesktopViewApiImpl {
  return new DesktopViewApiImpl(transport);
}
