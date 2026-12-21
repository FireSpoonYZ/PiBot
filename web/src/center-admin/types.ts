import type {
  BotCapabilityConfig,
  BotInstallationCheck,
  Device,
  ExternalVaultGrant,
  ExternalVaultSource as VaultSource,
} from '../../../center-contract/index.js';
import type {
  GoogleService,
  GoogleServiceChoice,
  GoogleServiceReadinessState,
} from '../../../center-contract/google-workspace.js';
import type * as React from 'react';
import type { CenterFileRecord, CenterFilesTransport } from '../center-files/types';

export type {
  BotMemoryOverrideMode,
  BotMemoryPolicyView,
  MemoryMode,
  MemoryPolicyView,
  PutBotMemoryPolicyInput,
  PutMemoryPolicyInput,
} from '../memory/types';
export type {
  Accepted,
  ActionDescriptor,
  ActionRequest,
  ActionResult,
  ActivationStatus,
  ActivePairingCodeInfo,
  ApiError,
  ArtifactUploadReceipt,
  BatchModelsRequest,
  BotAutoLearningPolicy,
  BotAvatar,
  BotCapabilityConfig,
  BotCapabilityEntry,
  BotCwdConfig,
  BotInstallationCheck,
  BotLearningConfigureResult,
  BotLearningCounters,
  BotLearningJobSummary,
  BotLearningSettings,
  BotLearningSettingsPatch as BotLearningPatchConfig,
  BotLearningStatus,
  BotModelConfig,
  BotRef,
  BotRef as CenterBotRef,
  BotSyncResponse,
  BotSyncResponse as CenterBotSyncResponse,
  CapabilityKind,
  CapabilityTool,
  CapabilityToolsListResponse,
  CenterCreateBotRequest,
  CenterUpdateBotRequest,
  ClientReleaseArch,
  ClientReleaseFormat,
  ClientReleaseListResponse,
  ClientReleaseMetadata,
  ClientReleasePlatform,
  ClientReleasePublishRequest,
  ClientReleaseRecord,
  CreatePairingCodeResponse,
  CredentialInfo,
  CredentialWrite,
  DeleteModelResult,
  DeleteProviderResult,
  DeploymentPhase,
  DeploymentReceipt,
  Device,
  DevicePlatform,
  DeviceRuntimeStatus,
  DiscoveryResult,
  EnableRequest,
  ExternalVaultCheckResult,
  ExternalVaultControlResult,
  ExternalVaultGrant,
  ExternalVaultItemMeta,
  ExternalVaultListResult,
  ExternalVaultSource as VaultSource,
  ExternalVaultStatus,
  HealthState,
  InstallRequest,
  InstallSource,
  Installation,
  InstallationConfig,
  InstallationOwnerBot,
  InstallationSkillFilesResponse,
  JsonObject,
  JsonSchema,
  JsonValue,
  LearningPolicyView,
  LoginRequest,
  Model,
  ModelCatalogItem,
  ModelConfig,
  ModelPickerResponse,
  ModelSelection,
  OAuthFlowState as McpOAuthStatus,
  OAuthStartResponse as McpOAuthStart,
  Operation,
  OperationRequest,
  PackageVersion,
  PairingCaState,
  PairingCodeState,
  PairingCodeStatus,
  Provider,
  ProviderAuthFlow,
  ProviderAuthStatus,
  ProviderCheckRequest,
  ProviderCheckResult,
  PutBotCapability,
  PutInstallationConfig,
  PutInstallationDisplayName,
  PutInstallationSkillFilesRequest,
  PutLearningPolicyRequest,
  QrLoginChallengeResponse,
  QrLoginClaimResponse,
  ResolvedModelSummary,
  RevisionWrite,
  RuntimeApplyStatus,
  SessionInfo,
  SkillPackageEntry,
  SkillVisibilityScope,
  UpdateRequest,
} from '../../../center-contract/index.js';

export type CenterDevice = Device & {
  readingSyncEnabled?: boolean;
  readingSyncCredentialVersion?: string;
};

export type BotInstallationProbeResult = BotInstallationCheck & Record<string, unknown>;

export interface CenterTransport {
  request<T = unknown>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T>;
}

export type CenterAdminTab = 'providers' | 'devices' | 'capabilities' | 'connectors' | 'google' | 'vault' | 'webhooks' | 'files' | 'releases';

export interface AmapStatus {
  revision: number | null;
  configured: boolean;
  mapEnabled: boolean;
  taxiEnabled: boolean;
}

export type TaxiPendingQuery =
  | { deviceId: string; botId: string; conversationId: string }
  | { proposalId: string };

export type TaxiPendingSource =
  | { kind: 'bot'; deviceId: string; botId: string; conversationId: string }
  | { kind: 'oauth'; clientId: string };

export interface TaxiPending {
  id: string;
  proposalId: string;
  action: 'create' | 'cancel' | 'confirmCancel';
  createdAt?: number;
  expiresAt: number;
  source: TaxiPendingSource;
  summary: string;
  request?: Record<string, unknown>;
  details: Record<string, unknown>;
  order?: Record<string, unknown>;
}

export interface TaxiDecision {
  pending: TaxiPending | null;
  status?: 'submitted' | 'rejected' | 'confirmCancel' | 'unknown' | 'failed';
}

export interface MijiaSelection {
  homeId: string;
  deviceIds: string[];
}

export type MijiaUnavailableReason =
  | 'installing'
  | 'not_installed'
  | 'start_failed'
  | 'service_unavailable';

export interface MijiaHome {
  id: string;
  name: string;
  shared?: boolean;
  selectable?: boolean;
}

export type MijiaDeviceTopology = 'standalone' | 'channel' | 'parent';

export type MijiaDeviceReason =
  | 'multi_channel_parent'
  | 'unmapped_channel'
  | 'unsupported_virtual'
  | 'duplicate_device_id';

export interface MijiaDevice {
  id: string;
  homeId: string;
  name: string;
  room: string;
  model: string;
  online: boolean | null;
  shared?: boolean;
  topology?: MijiaDeviceTopology;
  parentId?: string;
  channelSiid?: number;
  selectable?: boolean;
  readOnly?: boolean;
  reason?: MijiaDeviceReason;
}

export interface MijiaStatus {
  revision: number | null;
  state: 'unavailable' | 'disconnected' | 'pending' | 'connected' | 'expired';
  linked?: boolean;
  installed?: boolean;
  reason?: MijiaUnavailableReason;
  qr?: string;
  qrExpiresAt?: number;
  selections?: MijiaSelection[];
  homeId: string;
  deviceIds: string[];
  homes: MijiaHome[];
  devices: MijiaDevice[];
}

export interface CenterAdminPanelProps {
  transport: CenterTransport;
  filesTransport?: CenterFilesTransport | null;
  canEditFilePolicy?: boolean;
  onQuoteFileInChat?: (file: CenterFileRecord) => void;
  embedded?: boolean;
  initialTab?: CenterAdminTab;
  activeTab?: CenterAdminTab;
  onTabChange?: (tab: CenterAdminTab) => void;
  centerUrl?: string;
  onOpenExternal?: () => void;
  onOpenExternalUrl?: (url: string) => void | Promise<unknown>;
  hideTopbarExternal?: boolean;
  onConfigureBot?: (deviceId: string, botId: string) => void;
  onStartGoogleSetupWizard?: (deviceId: string, botId: string) => void;
  renderQr?: (value: string, label: string) => React.ReactNode;
  backHandlerRef?: React.MutableRefObject<(() => boolean) | null>;
}

export interface SetupStatus {
  required: boolean;
  publicUrl?: string;
  linkUrl?: string;
  tlsMode?: 'direct' | 'proxy';
}

export interface SetupRequest {
  setupToken: string;
  ownerPassword: string;
  publicUrl: string;
}

export interface BotLearningTriggerResult {
  jobId?: string | null;
  status: string;
  reason?: string;
  mode?: string;
  summary?: string;
}

export interface WebhookRoute {
  id: string;
  name: string;
  deviceId: string;
  botId: string;
  instruction: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  url: string;
}

export interface WebhookEvent {
  id: string;
  routeId: string;
  routeName: string;
  deviceId: string;
  botId: string;
  requestId: string;
  idempotencyKey: string;
  status: 'pending' | 'dispatching' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired';
  receivedAt: string;
  expiresAt: string;
  updatedAt: string;
  cancelRequested: boolean;
  admission?: {
    phase: 'queued' | 'checking' | 'synchronizing' | 'failed';
    error?: { code: string; message: string };
  } | null;
  error?: { code: string; message: string } | null;
}

export interface CreateWebhookRequest {
  name: string;
  deviceId: string;
  botId: string;
  instruction: string;
  enabled?: boolean;
}

export interface UpdateWebhookRequest {
  name: string;
  instruction: string;
  enabled: boolean;
  deviceId?: string;
  botId?: string;
}

export interface WebhookTokenReceipt {
  route: WebhookRoute;
  token: string;
}

export type ExternalVaultControlInput =
  | { action: 'status' }
  | { action: 'configure'; expectedRevision: number; source: VaultSource; serverUrl?: string; email?: string }
  | { action: 'check' }
  | { action: 'logout' }
  | { action: 'unlock'; masterPassword: string; expectedEpoch: string }
  | { action: 'lock' }
  | { action: 'sync' }
  | { action: 'list' }
  | { action: 'setGrants'; expectedRevision: number; secretRef: string; allowedBots: ExternalVaultGrant[] };

export interface InstallationBotBindingsResponse {
  bindings: Record<string, BotCapabilityConfig>;
}

// Google Workspace Center Control API (/api/google/*)
export type { GoogleServiceChoice, GoogleServiceReadinessState };
export type GoogleServiceId = GoogleService | 'people';
export type GoogleServiceState = GoogleServiceReadinessState;

export interface GoogleServiceReadiness {
  service: GoogleServiceId;
  state: GoogleServiceState;
  detail?: string;
  enableUrl?: string;
}

export interface GoogleClientStatus {
  configured: boolean;
  clientId?: string;
  projectId?: string;
  redirectUri?: string;
  status?: 'unconfigured' | 'configured' | 'invalid';
  clientKey?: 'works' | 'gone' | 'unknown';
  invalid?: boolean;
  error?: string;
  savedAt?: string | number;
  updatedAt?: string;
}

export type GoogleAccountConnectionState =
  | 'connected'
  | 'reconnect'
  | 'reconnect_required'
  | 'temp_error';

export interface GoogleAccountStatus {
  id: string;
  email: string;
  status: GoogleAccountConnectionState;
  choices: GoogleServiceChoice[];
  services: GoogleServiceReadiness[];
  reason?: string;
  error?: string;
  connectedAt?: string | number;
  checkedAt?: string | number;
}

export interface GoogleStatusResponse {
  client: GoogleClientStatus;
  accounts: GoogleAccountStatus[];
  clientKey?: 'works' | 'gone' | 'unknown';
  available?: boolean;
  reason?: string;
}

export interface GoogleConfigureRequest {
  clientFile?: string;
  clientId?: string;
  clientSecret?: string;
  projectId?: string;
  ifUnconfigured?: boolean;
}

export interface GoogleAuthorizeRequest {
  choices: GoogleServiceChoice[];
  account?: string;
}

export interface GoogleAuthorizeResponse {
  flowId: string;
  authorizationUrl: string;
  expiresAt: string | number;
}

export interface GoogleFlowRequest {
  flowId: string;
}

export type GoogleFlowPhase = 'pending' | 'connected' | 'failed' | 'cancelled';

export interface GoogleFlowResponse {
  phase: GoogleFlowPhase;
  error?: string;
  account?: GoogleAccountStatus;
}

export interface GoogleCancelRequest {
  flowId: string;
}

export interface GoogleCheckRequest {
  account: string;
}

export interface GoogleCheckResponse {
  account?: GoogleAccountStatus;
  status?: GoogleStatusResponse;
  client?: GoogleClientStatus;
  accounts?: GoogleAccountStatus[];
  reachable?: boolean;
  error?: string;
}

export interface GoogleRemoveRequest {
  account: string;
  revoke?: true;
}

export interface GoogleRemoveResponse {
  removed?: boolean;
  revoked?: boolean | null;
  revokeStatus?: 'revoked' | 'failed' | 'no-token';
  revokeError?: string | null;
  revokeWarning?: string | null;
  error?: string;
}

export type GoogleRuleSource = 'gmail' | 'calendar';

export interface GoogleRuleRuntimeView {
  status: string;
  reason?: string | null;
  detail?: string | null;
  lastCheckedAt?: string | null;
  lastEventAt?: string | null;
  backoffUntil?: string | null;
  rateLimited?: boolean;
  targetOnline?: boolean | null;
  pendingCount?: number;
  missedCount?: number;
}

export interface GoogleRule {
  id?: string;
  name?: string;
  deviceId: string;
  botId: string;
  account: string;
  source: GoogleRuleSource;
  enabled: boolean;
  from?: string | string[] | null;
  legacyFrom?: string | string[];
  legacyFromPaused?: boolean;
  to?: string | string[];
  subjectContains?: string | null;
  label?: string;
  calendar?: string;
  minutesBefore?: number;
  instruction: string;
  runtime?: GoogleRuleRuntimeView;
  status?: string;
  pausedReason?: string | null;
  pauseReason?: string | null;
  lastCheckedAt?: string | number | null;
  lastError?: string | null;
  backoffUntil?: string | number | null;
  createdAt?: string;
  updatedAt?: string;
}

export type GoogleRulesListResponse =
  | GoogleRule[]
  | { items?: GoogleRule[]; rules?: GoogleRule[] };

export interface GoogleRuleRemoveRequest {
  id: string;
  deviceId?: string;
  botId?: string;
}

export type GoogleAssistantMode = 'dedicated' | 'existing';

export interface GoogleAssistantConfig {
  enabled: boolean;
  deviceId: string;
  botId: string;
  mode: GoogleAssistantMode;
  accounts: string[];
  calendarEnabled: boolean;
  calendarLeadMinutes: number;
  revision: number;
  listeningSince: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GoogleAssistantLastDelivery {
  eventId?: string;
  eventKey?: string;
  kind?: string;
  status?: string;
  deliveredAt?: string | null;
  updatedAt?: string | null;
  error?: { code?: string; message?: string } | null;
}

export interface GoogleAssistantRuntime {
  status: string;
  reason?: string | null;
  detail?: string | null;
  lastCheckedAt?: string | null;
  lastEventAt?: string | null;
  pendingDeliveryCount: number;
  missedCount: number;
  targetOnline?: boolean | null;
  lastDelivery?: GoogleAssistantLastDelivery | null;
}

export interface GoogleAssistantResponse {
  assistant: GoogleAssistantConfig | null;
  runtime: GoogleAssistantRuntime | null;
}

export interface GoogleAssistantCreateBotInput {
  role?: string;
  description?: string;
  modelRef?: string;
  thinkingLevel?: string;
  cwd?: string;
}

export interface GoogleAssistantBaseOptions {
  accounts?: string[];
  calendarEnabled?: boolean;
  calendarLeadMinutes?: number;
}

export type GoogleAssistantSetupRequest =
  | (GoogleAssistantBaseOptions & {
      mode: 'dedicated';
      deviceId: string;
      botId?: string;
      createBot?: GoogleAssistantCreateBotInput;
    })
  | (GoogleAssistantBaseOptions & {
      mode: 'existing';
      deviceId: string;
      botId: string;
    });

export interface GoogleAssistantCreatedBot {
  deviceId: string;
  botId: string;
  role: string;
  soulApplied?: boolean;
  modelApplied?: boolean;
}

export interface GoogleAssistantSetupResponse extends GoogleAssistantResponse {
  createdBot?: GoogleAssistantCreatedBot | null;
}

export interface GoogleAssistantSaveRequest extends GoogleAssistantBaseOptions {
  enabled: boolean;
  deviceId: string;
  botId: string;
  mode: GoogleAssistantMode;
  expectedRevision?: number;
}

export interface GoogleAssistantRemoveResponse {
  removed: boolean;
}

export interface GoogleAssistantEventItem {
  id: string;
  eventKey?: string;
  deviceId?: string;
  botId?: string;
  account?: string | null;
  kind?: string;
  status: string;
  requestId?: string;
  createdAt?: string;
  updatedAt?: string;
  expiresAt?: string | null;
  error?: { code?: string; message?: string } | null;
}

export interface GoogleAssistantEventsResponse {
  items: GoogleAssistantEventItem[];
}
