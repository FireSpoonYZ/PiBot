// Shared types and built-in package identifiers for PiBot 3-tier unified Memory Policy.
// Aligned 1:1 with center-contract/index.d.ts and Center /api/memory-policy* routes.
// Zero runtime value imports so Node 26 native type-stripping and bundler builds both work cleanly.
import type {
  ActivationStatus,
  ApiError,
  JsonObject,
  JsonSchema,
} from '../../../center-contract/index.js';

export type MemoryMode = 'off' | 'file' | 'hindsight';

export type BotMemoryOverrideMode = MemoryMode | null;

export type HindsightWriteMode = 'read-write' | 'read-only';

export type HindsightAgentUse = 'coding' | 'conversation';

export const MEMORY_PACKAGE_IDS = Object.freeze({
  file: 'e-launcher.file-memory',
  hindsight: 'e-launcher.hindsight',
} as const);

export function isMemoryPluginPackageId(packageId?: string | null): boolean {
  return (
    packageId === MEMORY_PACKAGE_IDS.file ||
    packageId === MEMORY_PACKAGE_IDS.hindsight
  );
}

export interface MemoryCredentialSlot {
  path: string;
  credentialRef?: string | null;
  refSet?: boolean;
  configured: boolean;
  revision: number | null;
}

export interface MemoryPolicyBotSummary {
  deviceId: string;
  deviceName: string;
  online: boolean;
  botId: string;
  botName: string;
  archivedAt: string | null;
  overrideMode: BotMemoryOverrideMode;
  effectiveMode: MemoryMode;
  hasCustomHindsightOverrides: boolean;
  deploymentStatus: string;
  runtimeApplied: boolean;
}

export interface MemoryPolicyHindsightView {
  installationId: string | null;
  available: boolean;
  activationStatus: ActivationStatus | null;
  globalConfig: Record<string, unknown>;
  configSchema: JsonSchema | null;
  uiSchema?: JsonObject | null;
  credentialSlots: MemoryCredentialSlot[];
}

export interface MemoryPolicyFileView {
  installationId: string | null;
  available: boolean;
  activationStatus: ActivationStatus | null;
}

export interface MemoryPolicyView {
  mode: MemoryMode;
  revision: number;
  hindsight: MemoryPolicyHindsightView;
  fileMemory: MemoryPolicyFileView;
  bots: MemoryPolicyBotSummary[];
}

export interface BotMemoryHindsightView {
  installationId: string | null;
  available: boolean;
  globalConfig: Record<string, unknown>;
  overrides: Record<string, unknown>;
  effectiveConfig: Record<string, unknown>;
  configSchema: JsonSchema | null;
  uiSchema?: JsonObject | null;
  deploymentStatus: string;
  runtimeApplied: boolean;
  error: ApiError['error'] | null;
}

export interface BotMemoryFileView {
  installationId: string | null;
  available: boolean;
  deploymentStatus: string;
  runtimeApplied: boolean;
  error: ApiError['error'] | null;
}

export interface BotMemoryPolicyView {
  deviceId: string;
  botId: string;
  globalMode: MemoryMode;
  overrideMode: BotMemoryOverrideMode;
  effectiveMode: MemoryMode;
  revision: number;
  hindsight: BotMemoryHindsightView;
  fileMemory: BotMemoryFileView;
}

export interface PutMemoryPolicyInput {
  expectedRevision: number;
  mode: MemoryMode;
  hindsightGlobalConfig?: Record<string, unknown>;
}

export interface PutBotMemoryPolicyInput {
  expectedRevision: number;
  overrideMode: BotMemoryOverrideMode;
  hindsightOverrides?: Record<string, unknown>;
}

export interface HindsightProbeInput {
  baseUrl?: string;
  apiKeyRef?: string | null;
  deviceId?: string;
  botId?: string;
}

export interface HindsightProbeResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
  code?: string;
}
