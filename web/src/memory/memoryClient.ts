// Shared HTTP client factory for PiBot unified 3-tier Memory Policy endpoints.
// Works over both CenterAdmin fetch transport and Desktop/Mobile broker centerAdminRequest.
import type {
  BotMemoryPolicyView,
  HindsightProbeInput,
  HindsightProbeResult,
  MemoryPolicyView,
  PutBotMemoryPolicyInput,
  PutMemoryPolicyInput,
} from './types';

export type MemoryRequestMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type MemoryRequestJson = <T>(
  method: MemoryRequestMethod,
  path: string,
  body?: unknown,
) => Promise<T>;

export interface MemoryClient {
  getMemoryPolicy(): Promise<MemoryPolicyView>;
  putMemoryPolicy(input: PutMemoryPolicyInput): Promise<MemoryPolicyView>;
  getBotMemoryPolicy(deviceId: string, botId: string): Promise<BotMemoryPolicyView>;
  putBotMemoryPolicy(
    deviceId: string,
    botId: string,
    input: PutBotMemoryPolicyInput,
  ): Promise<BotMemoryPolicyView>;
  probeHindsight(input: HindsightProbeInput): Promise<HindsightProbeResult>;
}

export function createMemoryClient(requestJson: MemoryRequestJson): MemoryClient {
  return {
    getMemoryPolicy: () => requestJson<MemoryPolicyView>('GET', '/api/memory-policy'),
    putMemoryPolicy: (input: PutMemoryPolicyInput) =>
      requestJson<MemoryPolicyView>('PUT', '/api/memory-policy', input),
    getBotMemoryPolicy: (deviceId: string, botId: string) =>
      requestJson<BotMemoryPolicyView>(
        'GET',
        `/api/devices/${encodeURIComponent(deviceId)}/bots/${encodeURIComponent(botId)}/memory-policy`,
      ),
    putBotMemoryPolicy: (deviceId: string, botId: string, input: PutBotMemoryPolicyInput) =>
      requestJson<BotMemoryPolicyView>(
        'PUT',
        `/api/devices/${encodeURIComponent(deviceId)}/bots/${encodeURIComponent(botId)}/memory-policy`,
        input,
      ),
    probeHindsight: (input: HindsightProbeInput) =>
      requestJson<HindsightProbeResult>('POST', '/api/memory-policy/hindsight/probe', input),
  };
}
