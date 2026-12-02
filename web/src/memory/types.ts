// Shared types and built-in package identifiers for PiBot 3-tier unified Memory Policy.
// Aligned 1:1 with center-contract/index.d.ts and Center /api/memory-policy* routes.
// Type-only imports only so Node 26 native type-stripping and bundler builds both work cleanly.
import type {
  BotMemoryOverrideMode,
  BotMemoryPolicyView,
  CredentialInfo,
  CredentialWrite,
  MemoryCredentialSlot,
  MemoryMode,
  MemoryPolicyBotSummary,
  MemoryPolicyView,
  PutBotMemoryPolicyRequest,
  PutMemoryPolicyRequest,
} from '../../../center-contract/index.js';

export type {
  BotMemoryOverrideMode,
  BotMemoryPolicyView,
  MemoryCredentialSlot,
  MemoryMode,
  MemoryPolicyBotSummary,
  MemoryPolicyView,
  PutBotMemoryPolicyRequest as PutBotMemoryPolicyInput,
  PutMemoryPolicyRequest as PutMemoryPolicyInput,
};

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

/**
 * Structural subset of CenterApi used by BotMemorySection (no circular import on transport.ts).
 * Satisfied directly by CenterApi and compatible with SchemaConfigForm's narrowed api prop.
 */
export interface BotMemoryApi {
  getMemoryPolicy: () => Promise<MemoryPolicyView>;
  getBotMemoryPolicy: (deviceId: string, botId: string) => Promise<BotMemoryPolicyView>;
  putBotMemoryPolicy: (
    deviceId: string,
    botId: string,
    input: PutBotMemoryPolicyRequest,
  ) => Promise<BotMemoryPolicyView>;
  probeBotInstallation: (
    deviceId: string,
    botId: string,
    installationId: string,
  ) => Promise<Record<string, unknown>>;
  getCredential: (credentialId: string) => Promise<CredentialInfo>;
  putCredential: (credentialId: string, body: CredentialWrite) => Promise<CredentialInfo>;
}
