import type {
  BrokerOpParams,
  BrokerOpResult,
  DesktopDraftFileRef,
  DesktopImagePickSource,
  DesktopObservationEvent,
  DesktopPickedImage,
  LiveTarget,
  PublicBrokerOperation,
} from './types.ts';

/** 传输未自行确认的观察帧带 deliveryId，由客户端经 observe_ack 回执。 */
export type DesktopTransportEvent = DesktopObservationEvent & { deliveryId?: string };

export interface DesktopTransport {
  readonly changeFeedEventsAvailable?: boolean;
  request<K extends PublicBrokerOperation>(op: K, params: BrokerOpParams<K>): Promise<BrokerOpResult<K>>;
  pickFile(): Promise<DesktopDraftFileRef | null>;
  pickImages?(source: DesktopImagePickSource): Promise<DesktopPickedImage[]>;
  observe(
    observationId: string,
    targetDeviceId: string,
    target: LiveTarget | { kind: 'connection' },
    onEvent: (event: DesktopTransportEvent) => void,
  ): Promise<void>;
  unobserve(observationId: string): Promise<void>;
}
