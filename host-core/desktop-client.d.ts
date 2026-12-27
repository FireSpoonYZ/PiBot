import type {
  BotLiveFrame,
  WorkLiveFrame,
  ScopeDirectorySnapshotFrame,
  ScopeDirectoryUpdateFrame,
  ScopeDirectoryEndFrame,
  RemoteLiveSnapshot,
  RemoteLiveEnd,
  RemoteControlMethodMap,
  RemoteControlOutcome,
  DevicesDirectoryPage,
  DevicesDirectoryItem,
  BotDirectorySnapshot,
  LocalSettingsSnapshot,
  SettingsUpdate,
  HostServiceStatus,
  PendingBusinessKey,
  PendingEnqueueInput,
  PendingRecord,
  ImageAttachment,
  PendingListOptions,
  PendingListPage,
  LiveTarget,
  BrowserLiveFrame,
  ShowerLiveFrame,
  ShowerStreamEvent,
  TaskActionInput,
} from './index.js';
import type {
  BodyPart,
  BotAvatar,
  BotAvatarConfig,
  BotCapabilityConfig,
  BotCapabilityEntry,
  BotCwdConfig,
  BotModelConfig as CenterBotModelConfig,
  CenterBotPresetsResponse,
  DeviceRuntimeStatus,
  Installation,
  InstallationActivation,
  JsonObject,
  ModelPickerResponse as CenterModelPicker,
  ModelSelection as CenterModelSelection,
  RuntimeBotReceipt,
  RuntimeCapabilityError,
} from '../center-contract/index.js';
import type { SyncedBotGroups } from '../center-contract/reading-sync.js';

/** Re-exported contract shapes so UI files only need this module. */
export type { SyncedBotGroup, SyncedBotGroups } from '../center-contract/reading-sync.js';
export type {
  ActivationStatus as CenterCapabilityActivationStatus,
  BodyPart,
  BotCapabilityConfig,
  BotModelConfig as CenterBotModelConfig,
  CenterBotPreset,
  CenterBotPresetSkill,
  CenterBotPresetsResponse,
  CenterFilePublishedPresentation,
  Installation,
  JsonObject,
  JsonSchema,
  JsonValue,
  ModelPickerResponse as CenterModelPicker,
  ModelSelection as CenterModelSelection,
  RuntimeApplyStatus as CenterRuntimeApplyStatus,
} from '../center-contract/index.js';

export const DESKTOP_MAX_OBSERVATIONS: 8;
export const DESKTOP_MAX_SCOPE_OBSERVATIONS: 32;
export const DESKTOP_CALL_TIMEOUT_MS: 25000;
export const INTENT_METHODS: ReadonlySet<DesktopIntentMethod>;

export type DesktopConnectionInput =
  | {
      kind: 'local';
      url: string;
      token: string;
      expectedDeviceId?: string;
    }
  | {
      kind: 'relay';
      url: string;
      deviceId: string;
      token: string;
      /** PEM certificate string <= 64 KiB, session only. */
      ca?: string;
    };

export type DesktopRedactedConnection =
  | {
      kind: 'local';
      url: string;
      expectedDeviceId?: string;
      deviceId?: string;
    }
  | {
      kind: 'relay';
      url: string;
      deviceId: string;
    };

export type DesktopClientPhase = 'disconnected' | 'connecting' | 'connected' | 'failed';

export interface DesktopClientStatus {
  clientId: string;
  phase: DesktopClientPhase;
  connection: DesktopRedactedConnection | null;
  generation: number;
  lastObservedAt: string | null;
  errorCode: string | null;
}

export interface DesktopErrorShape {
  code: string;
  message: string;
  outcome: RemoteControlOutcome;
}

export function normalizeDesktopError(err: unknown, fallbackOutcome?: RemoteControlOutcome): DesktopErrorShape;
export function derivePendingProfileKey(connection: DesktopConnectionInput): string;

export type DesktopUiProfile =
  | {
      id: string;
      title: string;
      kind: 'local';
      url: string;
      expectedDeviceId?: string;
    }
  | {
      id: string;
      title: string;
      kind: 'relay';
      url: string;
      deviceId: string;
    };

export interface DesktopDraftFileRef {
  name: string;
  path: string;
  size: number;
}

export interface DesktopDraftEntry {
  text: string;
  files: DesktopDraftFileRef[];
  /** Previously-uploaded image attachment metadata; sending uses the `id` list only. */
  attachments?: ImageAttachment[];
  /** Structured body parts carrying inline Center file references; omitted on plain-text sends. */
  bodyParts?: BodyPart[];
}

export type DesktopIntentMethod =
  | 'createBot'
  | 'createScope'
  | 'updateScope'
  | 'deleteScope';

export interface DesktopUiIntent<M extends DesktopIntentMethod = DesktopIntentMethod> {
  id: string;
  profileId: string;
  targetDeviceId: string;
  method: M;
  params: RemoteControlMethodMap[M]['params'];
  outcome: RemoteControlOutcome;
  result?: RemoteControlMethodMap[M]['result'];
  error?: {
    code: string;
    message?: string;
    outcome: RemoteControlOutcome;
  };
}

export interface DesktopUiState {
  version: 1;
  profiles: DesktopUiProfile[];
  intents: DesktopUiIntent[];
}

export interface DesktopUiSnapshot {
  clientId: string;
  revision: number;
  state: DesktopUiState;
}

export interface DesktopUiUpdateInput {
  expectedRevision: number;
  state: DesktopUiState;
}

export interface DesktopUiStore {
  readonly clientId: string;
  get(): DesktopUiSnapshot;
  replace(input: DesktopUiUpdateInput): DesktopUiSnapshot;
  close(): void;
}

export type DesktopLiveFrame =
  | BotLiveFrame
  | WorkLiveFrame
  | RemoteLiveSnapshot
  | RemoteLiveEnd
  | BrowserLiveFrame
  | ShowerLiveFrame
  | { type: 'shower-input-error'; code: string }
  | ScopeDirectorySnapshotFrame
  | ScopeDirectoryUpdateFrame
  | ScopeDirectoryEndFrame;

export type DesktopObservationEvent =
  | {
      type: 'event';
      observationId: string;
      frame: DesktopLiveFrame;
    }
  | {
      type: 'event';
      observationId: string;
      error: DesktopErrorShape;
    };

export type DesktopCenterEvent = {
  type: 'center_event';
  /** `tasks-changed` / `bot-directory-changed` / `capabilities` carry no payload. */
  event: 'client-release-published' | 'files-changed' | 'tasks-changed' | 'bot-directory-changed' | 'capabilities';
};

/** `global_task_changes` result; `supported: false` keeps the caller on its legacy poll. */
export type DesktopTaskChangesResult =
  | { supported: false }
  | {
      supported: true;
      epoch: string;
      seq: number;
      reset: boolean;
      tasks: Array<Record<string, unknown> & { id: string }>;
      removedIds: string[];
    };

export interface DesktopCenterStatus {
  state: 'disconnected' | 'connecting' | 'ready';
  centerUrl: string;
  appliedRevision: null;
  error: { code: string; message: string } | null;
  clientId: string;
  savedConnection?: { url: string; deviceId: string; ca: string };
}

/** Unlike the Center API error, the desktop runtime view does not expose details. */
export interface CenterRuntimeError { code: string; message: string }
export interface CenterRuntimeBotReceipt extends RuntimeBotReceipt {
  error: CenterRuntimeError | null;
}
export interface CenterRuntimeCapabilityError extends RuntimeCapabilityError {
  error: CenterRuntimeError;
}
/** GET /api/devices/:deviceId/runtime-status: center-time fields, offline expressed by `online` alone. */
export interface CenterDeviceRuntimeStatus extends Omit<DeviceRuntimeStatus, 'desiredRevision'> {
  desiredRevision: number | null;
  error: CenterRuntimeError | null;
  bots: CenterRuntimeBotReceipt[];
  capabilityErrors: CenterRuntimeCapabilityError[];
}
/** Global activation of an installation; a Bot may only be switched on when this is `enabled`. */
export interface CenterCapabilityActivation extends InstallationActivation {
  error: CenterRuntimeError | null;
}
/** One installed capability with this Bot's binding and effective config. */
export interface CenterBotCapabilityEntry extends BotCapabilityEntry {
  installation: Installation & { activation: CenterCapabilityActivation };
}

export interface ReadingPins { revision: number; keys: string[] }
export interface ReadingSyncRequest {
  groupId?: string;
  keys: string[];
  updates?: { key: string; position: number }[];
  pins?: ReadingPins;
  botGroups?: SyncedBotGroups & { revision: number };
}
export type ReadingSyncResponse = { enabled: false } | {
  enabled: true;
  groupId: string;
  positions: Record<string, number>;
  pins: ReadingPins;
  botGroups?: SyncedBotGroups & { revision: number };
};

export interface DesktopOperationMap {
  center_reading_sync: { params: ReadingSyncRequest; result: ReadingSyncResponse };
  center_connect: {
    params: { url: string; deviceId: string; deviceToken: string; ca?: string };
    result: DesktopCenterStatus;
  };
  center_status: {
    /** Probe both links when ready, or request an immediate retry while connecting. */
    params: { probe?: boolean };
    result: DesktopCenterStatus;
  };
  center_disconnect: {
    params: Record<string, never>;
    result: DesktopCenterStatus;
  };
  center_owner_session: { params: Record<string, never>; result: { authenticated: boolean } };
  center_owner_login: { params: { password: string }; result: { authenticated: boolean } };
  center_admin_request: {
    params: { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; body?: unknown };
    result: unknown;
  };
  center_qr_login_approve: {
    params: { challengeId: string; qrNonce: string };
    result: { approved: boolean };
  };
  center_model_picker_get: { params: Record<string, never>; result: CenterModelPicker };
  center_model_star_set: { params: { modelRef: string; starred: boolean }; result: { starredModels: string[] } };
  center_bot_model_get: { params: { deviceId: string; botId: string }; result: CenterBotModelConfig };
  center_bot_model_set: { params: { deviceId: string; botId: string; expectedRevision: number; value: CenterModelSelection }; result: CenterBotModelConfig };
  center_bot_avatar_get: { params: { deviceId: string; botId: string }; result: BotAvatarConfig };
  center_bot_avatar_set: { params: { deviceId: string; botId: string; expectedRevision: number; value: BotAvatar | null }; result: BotAvatarConfig };
  /** Center-authoritative Bot working directory; applies on the target Host at its next idle boundary. */
  center_bot_cwd_get: { params: { deviceId: string; botId: string }; result: BotCwdConfig };
  center_bot_cwd_set: { params: { deviceId: string; botId: string; expectedRevision: number; value: string }; result: BotCwdConfig };
  center_bot_presets_get: { params: Record<string, never>; result: CenterBotPresetsResponse };
  center_bot_capabilities_get: { params: { deviceId: string; botId: string }; result: CenterBotCapabilityEntry[] };
  center_bot_capability_set: {
    params: {
      deviceId: string;
      botId: string;
      installationId: string;
      expectedRevision: number;
      enabled: boolean;
      overrides: JsonObject;
    };
    result: BotCapabilityConfig;
  };
  center_runtime_status: { params: { deviceId: string }; result: CenterDeviceRuntimeStatus };
  connect: {
    params: { connection: DesktopConnectionInput };
    result: DesktopClientStatus;
  };
  disconnect: {
    params: Record<string, never>;
    result: DesktopClientStatus;
  };
  status: {
    params: Record<string, never>;
    result: DesktopClientStatus;
  };
  devices: {
    params: { limit?: number; cursor?: { afterDeviceId: string } | null };
    result: DevicesDirectoryPage;
  };
  bot_directory: { params: Record<string, never>; result: BotDirectorySnapshot };
  global_tasks: { params: TaskActionInput; result: Record<string, unknown> };
  global_task_changes: { params: { epoch?: string | null; seq?: number | null }; result: DesktopTaskChangesResult };
  rename_device: { params: { deviceId: string; displayName: string }; result: DevicesDirectoryItem };
  call: {
    params: {
      [K in keyof RemoteControlMethodMap]: {
        targetDeviceId: string;
        method: K;
        params: RemoteControlMethodMap[K]['params'];
      };
    }[keyof RemoteControlMethodMap];
    result: RemoteControlMethodMap[keyof RemoteControlMethodMap]['result'];
  };
  shower_send: {
    params: { observationId: string; events: ShowerStreamEvent[] };
    result: Record<string, never>;
  };
  settings_get: {
    params: { targetDeviceId: string };
    result: LocalSettingsSnapshot;
  };
  settings_set: {
    params: { targetDeviceId: string; input: SettingsUpdate };
    result: LocalSettingsSnapshot;
  };
  service_status: {
    params: { targetDeviceId: string };
    result: HostServiceStatus;
  };
  pending_enqueue: {
    params: { input: PendingEnqueueInput };
    result: PendingRecord;
  };
  pending_get: {
    params: { id: string; key?: never } | { id?: never; key: PendingBusinessKey };
    result: PendingRecord | null;
  };
  pending_list: {
    params: { options?: PendingListOptions };
    result: PendingListPage;
  };
  pending_send: {
    params: { id: string };
    result: PendingRecord;
  };
  pending_reconcile: {
    params: { id: string };
    result: PendingRecord;
  };
  pending_cancel: {
    params: { id: string };
    result: PendingRecord;
  };
  ui_get: {
    params: Record<string, never>;
    result: DesktopUiSnapshot;
  };
  ui_set: {
    params: DesktopUiUpdateInput;
    result: DesktopUiSnapshot;
  };
  observe: {
    params: { observationId: string; targetDeviceId: string; target: LiveTarget };
    result: { observationId: string };
  };
  unobserve: {
    params: { observationId: string };
    result: { observationId: string };
  };
}

export interface OpenDesktopClientOptions {
  dataRoot: string;
  onEvent?: (event: DesktopObservationEvent) => void | Promise<void>;
  persistCenterCredentials?: boolean;
}

export interface DesktopClient {
  request<K extends keyof DesktopOperationMap>(
    op: K,
    params: DesktopOperationMap[K]['params'],
  ): Promise<DesktopOperationMap[K]['result']>;
  close(): Promise<void>;
}

export function openDesktopClient(options: OpenDesktopClientOptions): DesktopClient;

export type DesktopWireRequest = {
  type: 'request';
  id: string;
  op: string;
  params: Record<string, unknown>;
};

export type DesktopWireResponse =
  | {
      type: 'response';
      id: string;
      ok: true;
      result: unknown;
    }
  | {
      type: 'response';
      id: string;
      ok: false;
      error: DesktopErrorShape;
    };

export interface DesktopClientCliOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  diagnostics?: NodeJS.WritableStream;
  exitOnClose?: boolean;
  onExit?: (code: number) => void;
}

export interface DesktopClientCli {
  run(): Promise<void>;
}
