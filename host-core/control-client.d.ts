import type {
  ControlClientCommonMethods,
  HistoryOptions,
  HistoryPage,
  WorkHistoryCursor,
  WorkHistoryPage,
  BotLiveFrame,
  ScopeListOptions,
  ScopeListPage,
  ReplicaListOptions,
  ReplicaListPage,
  ScopeHistoryOptions,
  MessageHistoryPage,
  CenterProviderProbe,
  CenterActionCall,
  WorkLiveFrame,
  ScopeDirectoryLiveFrame,
  ScopeKind,
} from './index.js';

export class ControlApiError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  constructor(message: string, options?: { status?: number; code?: string });
}

export interface ControlClientOptions {
  /** http(s) control server base URL; must not contain userinfo, a fragment, or a token query parameter. */
  url: string;
  /** Opaque URL-safe bearer token. */
  token: string;
  /** Injectable native fetch; defaults to globalThis.fetch. */
  fetch?: typeof globalThis.fetch;
}

export interface ControlClientCallOptions {
  /** Cancels only HTTP; does not abort inference or roll back accepted imports/stop/resume operations. */
  signal?: AbortSignal;
}

export interface HistoryClientOptions extends HistoryOptions {
  signal?: AbortSignal;
}

export interface WorkHistoryClientOptions extends ControlClientCallOptions {
  limit?: number;
  cursor?: WorkHistoryCursor | null;
}

export interface LiveClientOptions {
  signal?: AbortSignal;
}

export interface ScopesLiveClientOptions extends LiveClientOptions {
  scopeKind?: ScopeKind;
  scopeId?: string;
}

export interface ScopeListClientOptions extends ScopeListOptions {
  signal?: AbortSignal;
}

export interface ReplicaListClientOptions extends ReplicaListOptions {
  signal?: AbortSignal;
}

export interface ScopeHistoryClientOptions extends ControlClientCallOptions, ScopeHistoryOptions {}

/**
 * Subpath `@e-launcher/host-core/control-client` ControlClient view (71 methods).
 * Inherits the 60 identically-typed shared methods from `ControlClientCommonMethods`
 * while preserving subpath-only methods, named option interfaces, and exact
 * `live`/`workLive`/`workHistory` option fields.
 */
export interface ControlClient extends ControlClientCommonMethods<ControlClientCallOptions> {
  validateCenterProvider(input: CenterProviderProbe, options?: ControlClientCallOptions): Promise<import('../center-contract/index.js').ProviderCheckResult>;
  discoverCenterProviderModels(input: CenterProviderProbe, options?: ControlClientCallOptions): Promise<import('../center-contract/index.js').DiscoveryResult>;
  callCapabilityAction(input: CenterActionCall, options?: ControlClientCallOptions): Promise<import('../center-contract/index.js').ActionResult>;
  history(botId: string, options?: HistoryClientOptions): Promise<HistoryPage>;
  workHistory(botId: string, scopeId: string, options?: WorkHistoryClientOptions): Promise<WorkHistoryPage>;
  /* Module 12: managed-scope list methods using subpath named options. */
  listScopeStates(options?: ScopeListClientOptions): Promise<ScopeListPage>;
  listScopeReplicas(scopeId: string, options?: ReplicaListClientOptions): Promise<ReplicaListPage>;
  /** Consume the authenticated live SSE stream for a bot; ends on an end frame, break/return, or signal abort. */
  live(botId: string, options?: LiveClientOptions): AsyncIterable<BotLiveFrame>;
  scopeHistory(scopeId: string, options?: ScopeHistoryClientOptions): Promise<MessageHistoryPage>;
  /** Work-context live SSE; full snapshots plus the transport end frame. */
  workLive(botId: string, scopeId: string, options?: LiveClientOptions): AsyncIterable<WorkLiveFrame>;
  /** Scope directory live SSE; bounded scope-snapshot/scope-update frames plus end. */
  scopesLive(options?: ScopesLiveClientOptions): AsyncIterable<ScopeDirectoryLiveFrame>;
}

export function createControlClient(options: ControlClientOptions): ControlClient;
