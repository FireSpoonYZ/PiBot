import type {
  CenterActionCall,
  CenterProviderProbe,
  ControlClient as RootControlClient,
  ControlClientCallOptions as RootControlClientCallOptions,
  ControlClientCommonMethods,
  GoogleSetupControlInput,
  GoogleSetupControlPayload,
  GoogleSetupControlResult,
  HistoryOptions,
  ReplicaListOptions,
  ScopeHistoryOptions,
  ScopeListOptions,
} from '../../host-core/index.js';
import type {
  ControlApiError,
  ControlClient as SubpathControlClient,
  ControlClientCallOptions as SubpathControlClientCallOptions,
  ControlClientOptions,
  HistoryClientOptions,
  LiveClientOptions,
  ReplicaListClientOptions,
  ScopeHistoryClientOptions,
  ScopeListClientOptions,
  ScopesLiveClientOptions,
  WorkHistoryClientOptions,
  createControlClient,
} from '../../host-core/control-client.js';

type IsExact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
    ? true
    : false;

type AssertTrue<T extends true> = T;

type RootOnlyMethodNames =
  | 'setPrimaryBot'
  | 'archiveBot'
  | 'unarchiveBot'
  | 'deleteBot'
  | 'scheduleTask';

type SubpathOnlyMethodNames =
  | 'validateCenterProvider'
  | 'discoverCenterProviderModels'
  | 'callCapabilityAction';

type EntrypointOptionMethodNames =
  | 'history'
  | 'workHistory'
  | 'listScopeStates'
  | 'listScopeReplicas'
  | 'live'
  | 'workLive'
  | 'scopesLive'
  | 'scopeHistory';

export type ControlClientSurfaceAssertions = [
  // Exact asymmetric method boundaries: 73 root vs 71 subpath, 60 in shared base, neither has discoverProviderModels.
  AssertTrue<IsExact<Exclude<keyof RootControlClient, keyof SubpathControlClient>, RootOnlyMethodNames>>,
  AssertTrue<IsExact<Exclude<keyof SubpathControlClient, keyof RootControlClient>, SubpathOnlyMethodNames>>,
  AssertTrue<IsExact<Exclude<keyof RootControlClient, keyof ControlClientCommonMethods>, RootOnlyMethodNames | EntrypointOptionMethodNames>>,
  AssertTrue<IsExact<Exclude<keyof SubpathControlClient, keyof ControlClientCommonMethods>, SubpathOnlyMethodNames | EntrypointOptionMethodNames>>,
  AssertTrue<'discoverProviderModels' extends keyof RootControlClient ? false : true>,
  AssertTrue<'discoverProviderModels' extends keyof SubpathControlClient ? false : true>,
  AssertTrue<RootControlClient extends SubpathControlClient ? false : true>,
  AssertTrue<SubpathControlClient extends RootControlClient ? false : true>,

  // Named options, extensions, error class, and factory signature preserved on ./control-client.
  AssertTrue<IsExact<typeof createControlClient, (options: ControlClientOptions) => SubpathControlClient>>,
  AssertTrue<ControlApiError extends Error ? true : false>,
  AssertTrue<IsExact<ControlApiError['status'], number | undefined>>,
  AssertTrue<IsExact<ControlApiError['code'], string | undefined>>,
  AssertTrue<HistoryClientOptions extends HistoryOptions ? true : false>,
  AssertTrue<WorkHistoryClientOptions extends SubpathControlClientCallOptions ? true : false>,
  AssertTrue<ScopesLiveClientOptions extends LiveClientOptions ? true : false>,
  AssertTrue<ScopeListClientOptions extends ScopeListOptions ? true : false>,
  AssertTrue<ReplicaListClientOptions extends ReplicaListOptions ? true : false>,
  AssertTrue<ScopeHistoryClientOptions extends SubpathControlClientCallOptions ? true : false>,
  AssertTrue<ScopeHistoryClientOptions extends ScopeHistoryOptions ? true : false>,

  // Subpath methods keep their named option types; both entrypoints bind their own ControlClientCallOptions.
  AssertTrue<IsExact<NonNullable<Parameters<SubpathControlClient['history']>[1]>, HistoryClientOptions>>,
  AssertTrue<IsExact<NonNullable<Parameters<SubpathControlClient['workHistory']>[2]>, WorkHistoryClientOptions>>,
  AssertTrue<IsExact<NonNullable<Parameters<SubpathControlClient['live']>[1]>, LiveClientOptions>>,
  AssertTrue<IsExact<NonNullable<Parameters<SubpathControlClient['workLive']>[2]>, LiveClientOptions>>,
  AssertTrue<IsExact<NonNullable<Parameters<SubpathControlClient['scopesLive']>[0]>, ScopesLiveClientOptions>>,
  AssertTrue<IsExact<NonNullable<Parameters<SubpathControlClient['listScopeStates']>[0]>, ScopeListClientOptions>>,
  AssertTrue<IsExact<NonNullable<Parameters<SubpathControlClient['listScopeReplicas']>[1]>, ReplicaListClientOptions>>,
  AssertTrue<IsExact<NonNullable<Parameters<SubpathControlClient['scopeHistory']>[1]>, ScopeHistoryClientOptions>>,
  AssertTrue<IsExact<NonNullable<Parameters<RootControlClient['getHostInfo']>[0]>, RootControlClientCallOptions>>,
  AssertTrue<IsExact<NonNullable<Parameters<SubpathControlClient['getHostInfo']>[0]>, SubpathControlClientCallOptions>>,

  // Shared overloads remain identical across root and subpath views.
  AssertTrue<IsExact<RootControlClient['googleSetupControl'], SubpathControlClient['googleSetupControl']>>,
];

export function verifyControlClientSignatures(
  root: RootControlClient,
  subpath: SubpathControlClient,
  signal: AbortSignal,
  probe: CenterProviderProbe,
  actionCall: CenterActionCall,
  payload: GoogleSetupControlPayload,
  input: GoogleSetupControlInput,
): void {
  // Root-only methods accepted on root, rejected on subpath.
  void root.setPrimaryBot('bot-1', { signal });
  void root.archiveBot('bot-1', { signal });
  void root.unarchiveBot('bot-1', { signal });
  void root.deleteBot('bot-1', { signal });
  void root.scheduleTask('bot-1', { action: 'list' }, { signal });
  // @ts-expect-error setPrimaryBot is root-only
  void subpath.setPrimaryBot('bot-1');
  // @ts-expect-error archiveBot is root-only
  void subpath.archiveBot('bot-1');
  // @ts-expect-error unarchiveBot is root-only
  void subpath.unarchiveBot('bot-1');
  // @ts-expect-error deleteBot is root-only
  void subpath.deleteBot('bot-1');
  // @ts-expect-error scheduleTask is root-only
  void subpath.scheduleTask('bot-1', {});

  // Subpath-only methods accepted on subpath, rejected on root.
  void subpath.validateCenterProvider(probe, { signal });
  void subpath.discoverCenterProviderModels(probe, { signal });
  void subpath.callCapabilityAction(actionCall, { signal });
  // @ts-expect-error validateCenterProvider is subpath-only
  void root.validateCenterProvider(probe);
  // @ts-expect-error discoverCenterProviderModels is subpath-only
  void root.discoverCenterProviderModels(probe);
  // @ts-expect-error callCapabilityAction is subpath-only
  void root.callCapabilityAction(actionCall);

  // live / workLive / workHistory accept googleApproval on root, reject it on subpath.
  void root.live('bot-1', { signal, googleApproval: true });
  void root.workLive('bot-1', 'scope-1', { signal, googleApproval: true });
  void root.workHistory('bot-1', 'scope-1', { limit: 10, cursor: null, signal, googleApproval: true });
  void subpath.live('bot-1', { signal });
  void subpath.workLive('bot-1', 'scope-1', { signal });
  void subpath.workHistory('bot-1', 'scope-1', { limit: 10, cursor: null, signal });
  void subpath.history('bot-1', { limit: 10, cursor: null, chunked: true, googleApproval: true, signal });
  // @ts-expect-error subpath live rejects googleApproval
  void subpath.live('bot-1', { signal, googleApproval: true });
  // @ts-expect-error subpath workLive rejects googleApproval
  void subpath.workLive('bot-1', 'scope-1', { signal, googleApproval: true });
  // @ts-expect-error subpath workHistory rejects googleApproval
  void subpath.workHistory('bot-1', 'scope-1', { signal, googleApproval: true });

  // Both googleSetupControl overloads work on both views; mismatched argument shapes fail.
  const r1: Promise<GoogleSetupControlResult> = root.googleSetupControl('bot-1', payload);
  const r2: Promise<GoogleSetupControlResult> = root.googleSetupControl('bot-1', payload, { signal });
  const r3: Promise<GoogleSetupControlResult> = root.googleSetupControl(input);
  const r4: Promise<GoogleSetupControlResult> = root.googleSetupControl(input, { signal });
  const s1: Promise<GoogleSetupControlResult> = subpath.googleSetupControl('bot-1', payload);
  const s2: Promise<GoogleSetupControlResult> = subpath.googleSetupControl('bot-1', payload, { signal });
  const s3: Promise<GoogleSetupControlResult> = subpath.googleSetupControl(input);
  const s4: Promise<GoogleSetupControlResult> = subpath.googleSetupControl(input, { signal });
  void [r1, r2, r3, r4, s1, s2, s3, s4];
  // @ts-expect-error missing payload for (botId, input) overload
  void root.googleSetupControl('bot-1');
  // @ts-expect-error missing payload for (botId, input) overload
  void subpath.googleSetupControl('bot-1');
  // @ts-expect-error call options cannot satisfy payload parameter
  void root.googleSetupControl('bot-1', { signal });
  // @ts-expect-error call options cannot satisfy payload parameter
  void subpath.googleSetupControl('bot-1', { signal });
  // @ts-expect-error single-arg overload requires botId
  void root.googleSetupControl(payload);
  // @ts-expect-error single-arg overload requires botId
  void subpath.googleSetupControl(payload);
  // @ts-expect-error single-arg overload rejects payload in options position
  void root.googleSetupControl(input, payload);
  // @ts-expect-error single-arg overload rejects payload in options position
  void subpath.googleSetupControl(input, payload);
}
