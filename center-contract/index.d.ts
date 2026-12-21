/** Shared wire data only: no Node, Android, React or server imports. */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export interface JsonObject { [key: string]: JsonValue }
export type JsonSchema = boolean | JsonObject;
export type CapabilityKind = 'plugin' | 'mcp' | 'skill';
export type DeploymentPhase = 'queued' | 'downloading' | 'preparing' | 'waiting-idle' | 'activating' | 'applied' | 'failed' | 'removed';
export type HealthState = 'ready' | 'disconnected' | 'needs-auth' | 'unsupported' | 'disabled';
/** Hosts report applying/waiting-idle/applied/failed; the center derives pending itself. */
export type RuntimeApplyStatus = 'pending' | 'applying' | 'waiting-idle' | 'applied' | 'failed';
/** 'enabling' means the center is still preparing or validating a global enable request. */
export type ActivationStatus = 'disabled' | 'enabling' | 'enabled' | 'failed';
export const CAPABILITY_PROTOCOL: 1;
export const CAPABILITY_KINDS: readonly CapabilityKind[];
export const DEPLOYMENT_PHASES: readonly DeploymentPhase[];
export const HEALTH_STATES: readonly HealthState[];
export const RUNTIME_APPLY_STATUSES: readonly RuntimeApplyStatus[];
export const ACTIVATION_STATUSES: readonly ActivationStatus[];

/** Error messages and details must never contain credentials. */
export interface ApiError { error: { code: string; message: string; details?: JsonValue } }
export interface Accepted { operationId: string }
export interface RevisionWrite<T> { expectedRevision: number; value: T }
export interface CredentialInfo { credentialId: string; configured: boolean; revision: number }

/** Center-level Vault backend; 'local' is the target Host's own encrypted vault.json. */
export type ExternalVaultSource = 'local' | 'vaultwarden';

export interface ExternalVaultStatus {
  source: ExternalVaultSource;
  revision: number;
  configured: boolean;
  authenticated: boolean;
  locked: boolean;
  expiresAt: string | null;
  serverUrl: string | null;
  email: string | null;
  accountId: string | null;
  lastSyncAt: string | null;
  epoch: string;
}

/** A Vaultwarden item grant: one Bot on one device. */
export interface ExternalVaultGrant {
  deviceId: string;
  botId: string;
}

export interface ExternalVaultItemMeta {
  secretRef: string;
  label: string;
  username: string;
  allowedBots: ExternalVaultGrant[];
}

export interface ExternalVaultListResult {
  revision: number;
  items: ExternalVaultItemMeta[];
}

export interface ExternalVaultCheckResult {
  reachable: boolean;
  status: ExternalVaultStatus;
}

export type ExternalVaultControlResult =
  | ExternalVaultStatus
  | ExternalVaultListResult
  | ExternalVaultCheckResult;

export interface Provider {
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  credentialRef: string | null;
  enabled: boolean;
  revision: number;
  /** Native Pi provider, keeping its protocol-specific implementation. */
  native?: boolean;
  /** Owner-added/configured marker so disabled providers stay visible in the list until deleted. */
  configured?: boolean;
  /** Pi models.json-compatible provider overrides; omitted fields inherit Pi defaults. */
  custom?: JsonObject;
}
/** Fields retain runtime-models names; model-specific optional values remain JSON. */
export interface Model {
  id: string;
  name: string;
  api?: string;
  baseUrl?: string;
  headers?: JsonObject;
  contextWindow: number;
  maxTokens: number;
  input: string[];
  reasoning: boolean;
  thinkingLevelMap?: JsonObject;
  cost?: JsonObject;
  compat?: JsonObject;
  inputLimits?: JsonObject;
  promptCache?: JsonObject;
  samplingParams?: JsonObject;
  samplingParamsByThinkingLevel?: JsonObject;
  source?: 'catalog' | 'manual';
  removed?: boolean;
  enabled: boolean;
  revision: number;
}
export interface ProviderAuthStatus {
  providerId: string;
  method: 'none' | 'api_key' | 'oauth';
  oauth: boolean;
  apiKey?: boolean;
  label: string;
  subscription: boolean;
}
export interface ProviderAuthFlow {
  status: 'pending' | 'complete' | 'failed' | 'cancelled';
  events: Array<{ type: string; url?: string; userCode?: string; verificationUri?: string; message?: string; instructions?: string; links?: Array<{url:string; label:string}> }>;
  prompt: null | { type: string; message: string; placeholder?: string; options?: Array<{id:string;label:string}> };
  error: string | null;
}
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'persistent';
export interface ModelSelection { modelRef?: string | null; thinkingLevel?: string | null; codemode?: boolean | null; codemodeOnly?: boolean | null }
export interface ModelConfig { global: ModelSelection; revision: number }
export interface BotModelConfig { global: ModelSelection; overrides: ModelSelection; effective: ModelSelection; revision: number }
export interface ActionDescriptor {
  id: string;
  title: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
}
export interface NativeManifest {
  manifestVersion: 1;
  id: string;
  version: string;
  kind: 'plugin';
  displayName: string;
  hostApi: string;
  durableApi: string;
  components: { host?: { entry: string }; center?: { entry: string } };
  platforms: ('windows' | 'linux' | 'android')[];
  configSchema: string;
  uiSchema?: string;
  stateVersion?: number;
  skills?: string[];
  actions?: ActionDescriptor[];
  contributions?: ('tools' | 'context' | 'background' | 'actions')[];
}
export interface PackageVersion {
  packageId: string;
  version: string;
  kind: CapabilityKind;
  digest: string;
  artifactRef: string | null;
  manifest: JsonObject;
  configSchema: JsonSchema;
  uiSchema?: JsonObject;
  resolved: string | null;
  integrity: string | null;
}
export type SkillVisibilityScope = 'private' | 'assigned' | 'global';
export interface InstallationOwnerBot {
  deviceId: string;
  botId: string;
  skillId: string;
  skillName: string;
}
export interface Installation {
  installationId: string;
  packageId: string;
  displayName: string;
  kind: CapabilityKind;
  source: InstallSource;
  target: 'center' | 'host';
  targetVersion: string;
  /** Global intent; effective authorization also needs `activation.status === 'enabled'`. */
  enabled: boolean;
  revision: number;
  activation: InstallationActivation;
  /** Present when this installation was published from a Bot's managed skill library. */
  ownerBot?: InstallationOwnerBot;
  /** Visibility scope for Bot-learned skills: private (owner Bot only), assigned, or global. */
  visibilityScope?: SkillVisibilityScope;
}
/** Center-owned global readiness of an installation: only 'enabled' authorizes Bots. */
export interface InstallationActivation {
  status: ActivationStatus;
  error: ApiError['error'] | null;
  updatedAt: string | null;
}
export interface InstallationConfig {
  globalConfig: JsonObject;
  configSchema: JsonSchema;
  uiSchema?: JsonObject;
  revision: number;
}
export interface PutInstallationConfig { expectedRevision: number; globalConfig: JsonObject }
export interface SkillPackageEntry {
  dir: string;
  name: string;
  description: string | null;
  files: string[];
}
export interface InstallationSkillFilesResponse {
  installationId: string;
  editable: boolean;
  files: Record<string, string>;
  skills: SkillPackageEntry[];
}
export interface PutInstallationSkillFilesRequest {
  files: Record<string, string | null>;
  requestId?: string;
}
export interface BotBinding {
  deviceId: string;
  botId: string;
  installationId: string;
  enabled: boolean;
  overrides: JsonObject;
  revision: number;
}
export interface BotCapabilityConfig extends BotBinding {
  globalConfig: JsonObject;
  effectiveConfig: JsonObject;
  configSchema: JsonSchema;
}
export interface PutBotCapability { expectedRevision: number; enabled: boolean; overrides: JsonObject }
export interface Device {
  deviceId: string;
  name: string;
  online: boolean;
  oauthAdminEnabled?: boolean;
  platform?: DevicePlatform;
}
export type DevicePlatform = 'windows' | 'linux' | 'macos' | 'android';
/** Owner-only `POST /api/devices` body; displayName is trimmed to 1..64 characters. */
export interface CreateDeviceRequest { displayName: string; platform: DevicePlatform }
/** `201` reply; deviceToken (32 random bytes, base64url) is returned only once. */
export interface CreateDeviceResponse { deviceId: string; deviceToken: string; displayName: string; platform: DevicePlatform }
/**
 * Pairing code: `"pibot1." + base64url(JSON { u, c, a? })`, where `u` is the center's HTTPS origin,
 * `c` the one-time secret and `a` an optional PEM bundle of the private CA. Owner-only
 * `POST /api/pairing-codes` (empty `{}` body) returns it once; only the secret's hash is stored.
 */
export interface CreatePairingCodeResponse { id: string; code: string; expiresAt: string; ttlSeconds: number; includesCa: boolean; target: { deviceId: string; name: string } | null }
/**
 * Body of `POST /api/pairing-codes`. Without `deviceId` the code can only register a brand-new device ID
 * (an existing one answers `DEVICE_ALREADY_REGISTERED`). With it, the owner issues the code to re-bind
 * that one active device: any other device answers `PAIRING_CODE_DEVICE_MISMATCH` without burning the code.
 */
export interface CreatePairingCodeRequest { deviceId?: string }
export type PairingCodeStatus = 'pending' | 'redeemed' | 'expired' | 'revoked';
/** `GET /api/pairing-codes/:id`; `device` is present once redeemed, `target` when the code was issued for one device. `DELETE` voids a pending code. */
export interface PairingCodeState { id: string; status: PairingCodeStatus; createdAt: string; expiresAt: string; device?: { deviceId: string; name: string }; target?: { deviceId: string; name: string } }
export interface ActivePairingCodeInfo {
  id: string;
  code?: string;
  status: PairingCodeStatus;
  createdAt: string;
  expiresAt: string;
  includesCa: boolean;
  target: { deviceId: string; name: string } | null;
}
export interface ResolvedModelSummary {
  effectiveModelRef: string | null;
  effectiveModelName: string | null;
  effectiveProviderName: string | null;
  source: 'bot' | 'center_default' | 'local_default' | 'unset';
  available: boolean;
}
/** `GET`/`PUT /api/pairing/ca` (`PUT` body `{ ca: string | null }`): the private CA embedded into new codes. */
export interface PairingCaState { ca: string | null; certificates: Array<{ subject: string; fingerprint256: string; validTo: string }> }
/**
 * Unauthenticated `POST /api/pairing/redeem`: the device brings its own identity and token
 * (generated before the call so a lost response can be retried with the same values).
 * A known `deviceId` is re-bound, keeping its Bots and sessions, only by a code issued for that device.
 * Errors: `PAIRING_CODE_INVALID` (401), `PAIRING_CODE_USED` (409), `PAIRING_CODE_EXPIRED` (410, also when the
 * target device was deleted or revoked), `PAIRING_CODE_REVOKED` (410, the owner closed the add-device window before the
 * code was used), `PAIRING_CODE_DEVICE_MISMATCH` (409), `DEVICE_ALREADY_REGISTERED` (409).
 */
export interface RedeemPairingCodeRequest { code: string; deviceId: string; deviceToken: string; displayName: string; platform: DevicePlatform }
export type RedeemPairingCodeResponse = CreateDeviceResponse;
export type BotAvatarEyeStyle =
  | 'auto'
  | 'happy'
  | 'sleepy'
  | 'squinted'
  | 'surprised'
  | 'inspecting'
  | 'calm'
  | 'confused'
  | 'sad'
  | 'wink'
  | 'lashes'
  | 'relieved'
  | 'half'
  | 'star'
  | 'cyclops'
  | 'cyclops_up';
export type BotAvatarMouthStyle =
  | 'none'
  | 'smile'
  | 'smirk'
  | 'oh'
  | 'grin'
  | 'flat'
  | 'unsure'
  | 'frown'
  | 'shock'
  | 'tiny';
export interface BotAvatar {
  id: string;
  shape: string;
  color: string;
  rotation: number;
  expressionIndex: number;
  labelZh: string;
  labelEn: string;
  eyeStyle?: BotAvatarEyeStyle;
  mouthStyle?: BotAvatarMouthStyle;
}
export interface BotAvatarConfig { value: BotAvatar | null; revision: number }
/**
 * Center-authoritative working directory for a Bot: GET/PUT
 * /api/devices/:deviceId/bots/:botId/cwd ({value,revision} / {expectedRevision,value}).
 * The value is a non-empty absolute path on the target Host; Host directory reports
 * never carry cwd — a missing value is initialized once through the CAS write with
 * expectedRevision:0, and an existing center value is never overwritten by reports.
 * Applies on the Host at the next idle boundary; running turns keep the pinned
 * directory and no files are moved.
 */
export interface BotCwdConfig { value: string | null; revision: number }
/** A completed primary answer. Compare entry IDs only within the same history lineage and reset boundary. */
export interface BotLastReply {
  entryId: number;
  lineage: string;
  clearedThroughEntryId: number;
}
export interface BotRef {
  avatar?: BotAvatar | null;
  avatarRevision?: number;
  cwdRevision?: number;
  deviceId: string;
  botId: string;
  name: string;
  description?: string;
  cwd?: string;
  modelRef?: string | null;
  resolvedModel?: ResolvedModelSummary;
  primaryConversationId?: string;
  createdAt?: string;
  isPrimary?: boolean;
  lastActivityAt?: string | null;
  lastPreview?: string | null;
  lastReply?: BotLastReply;
  archivedAt?: string | null;
  deviceName?: string;
  platform?: string;
  online?: boolean;
  seq?: number;
}
export interface BotSyncEvent {
  seq: number;
  deviceId: string;
  botId: string;
  op: 'upsert' | 'delete';
  bot: BotRef | null;
  updatedAt: string;
}
export interface BotSyncResponse {
  epoch: string;
  seq: number;
  mode: 'snapshot' | 'diff';
  devices: Device[];
  bots?: BotRef[];
  events?: BotSyncEvent[];
}
export interface CenterCreateBotRequest {
  requestId?: string;
  role: string;
  description?: string;
  cwd?: string;
  makePrimary?: boolean;
}
export interface CenterUpdateBotRequest {
  name?: string;
  description?: string;
}
export interface DeploymentReceipt {
  /** null denotes the center execution target; otherwise the assigned Host. */
  deviceId: string | null;
  installationId: string;
  operationId: string;
  planId: string;
  desiredRevision: number;
  appliedRevision: number | null;
  actualVersion: string | null;
  phase: DeploymentPhase;
  health: HealthState;
  error: ApiError['error'] | null;
}
export interface Operation {
  operationId: string;
  requestId: string;
  action: 'install' | 'update' | 'enable' | 'disable' | 'uninstall';
  installationId: string;
  /** Empty for center; Host-targeted operations may have multiple device receipts. */
  deviceIds: string[];
  target: 'center' | 'host';
  phase: DeploymentPhase;
  error: ApiError['error'] | null;
}
export type InstallSource =
  | { type: 'npm'; spec: string }
  | { type: 'artifact'; artifactRef: string }
  | { type: 'http'; url: string }
  | { type: 'inline'; files: Record<string, string> };
export interface InstallRequest {
  requestId: string;
  displayName: string;
  kind: CapabilityKind;
  source: InstallSource;
  target: 'center' | 'host';
  autoEnable?: boolean;
  ownerBot?: InstallationOwnerBot;
  visibilityScope?: SkillVisibilityScope;
}
export interface OperationRequest { requestId: string }
/** Global enable may name an existing Bot as the OAuth validation identity for center MCP. */
export interface EnableRequest extends OperationRequest {
  validationBot?: { deviceId: string; botId: string };
}
export interface UpdateRequest extends OperationRequest {
  targetVersion?: string;
  source?: { type: 'artifact'; artifactRef: string } | { type: 'npm'; spec: string };
  allowSourceSwitch?: boolean;
}
export interface DeploymentPlan {
  protocol: 1;
  target: 'center' | 'host';
  deviceId: string | null;
  operationId: string;
  planId: string;
  desiredRevision: number;
  installationId: string;
  packageId: string;
  manifest: JsonObject;
  kind: CapabilityKind;
  targetVersion: string;
  artifactRef: string | null;
  digest: string | null;
  resolved: string | null;
  integrity: string | null;
  /** npm lockfile contents when target-platform dependency installation is required. */
  lockfile: JsonObject | null;
  action: 'install' | 'update' | 'enable' | 'disable' | 'uninstall';
}
export interface EffectiveCapability {
  installationId: string;
  kind: CapabilityKind;
  target: 'center' | 'host';
  targetVersion: string;
  enabled: boolean;
  revision: number;
  effectiveConfig: JsonObject;
  /** Credential IDs referenced by this Bot's effective capability config. */
  credentialRefs: string[];
  /**
   * Effective execution authorization: global intent enabled AND Bot binding on AND
   * installation exists — derived independently of transient rollout readiness.
   * Required on new snapshots; legacy readers fall back to `enabled` when absent.
   */
  authorized?: boolean;
  /** Referenced credential IDs → revision for revocation comparison; values are never emitted. */
  credentialRevisions?: Record<string, number>;
}
export interface RuntimeBot {
  botId: string;
  /** Center-authoritative absolute working directory on this Host; absent on legacy centers. */
  cwd?: string;
  model: ModelSelection;
  capabilities: EffectiveCapability[];
}
/** Per-Bot effective automatic learning state pushed inside DeviceRuntimeSnapshot. */
export interface DeviceLearningBotPolicy {
  effectiveEnabled: boolean;
  enabledEpoch: number | null;
}
/** Center automatic learning policy pushed inside DeviceRuntimeSnapshot (independent of execution fingerprint). */
export interface DeviceLearningPolicySnapshot {
  enabled: boolean;
  enabledEpoch: number;
  bots: Record<string, DeviceLearningBotPolicy>;
}
/** Secrets are available only to the authenticated assigned device, in memory. */
export interface DeviceRuntimeSnapshot {
  protocol: 1;
  deviceId: string;
  revision: number;
  linkUrl: string;
  providers: Provider[];
  models: Record<string, Model[]>;
  bots: RuntimeBot[];
  connectorTools?: { amap: boolean; taxi: boolean; mijia: boolean };
  learningPolicy?: DeviceLearningPolicySnapshot;
  credentials: Record<string, string>;
}
/** Per-Bot outcome inside a runtime receipt. */
export interface RuntimeBotReceipt {
  botId: string;
  desiredRevision: number;
  appliedRevision: number | null;
  status: RuntimeApplyStatus;
  error: ApiError['error'] | null;
}
export interface RuntimeCapabilityError {
  botId: string;
  installationId: string;
  error: ApiError['error'];
}
/** `revision` is the desired snapshot revision the target is reporting on. */
export interface RuntimeReceipt {
  deviceId: string;
  revision: number;
  status: 'applying' | 'waiting-idle' | 'applied' | 'failed';
  error: ApiError['error'] | null;
  appliedRevision?: number | null;
  bots?: RuntimeBotReceipt[];
  capabilityErrors?: RuntimeCapabilityError[];
}
/** Center-side aggregate of desired configuration and the latest accepted receipt. */
export interface DeviceRuntimeStatus {
  deviceId: string;
  online: boolean;
  desiredRevision: number;
  appliedRevision: number | null;
  status: RuntimeApplyStatus;
  /** Server time when the current desired configuration took effect. */
  updatedAt: string | null;
  /** Server time when the target reported the current desired revision as applied. */
  appliedAt: string | null;
  error: ApiError['error'] | null;
  bots: RuntimeBotReceipt[];
  capabilityErrors: RuntimeCapabilityError[];
}
export interface BotCapabilityEntry {
  installation: Installation;
  config: BotCapabilityConfig;
  uiSchema?: JsonObject;
}

/**
 * Per-turn admission wire types: POST /api/host/turns/{prepare,confirm,restore}.
 * Center is authoritative for the complete per-Bot executable set; no model/tool
 * execution may start before confirm (or an atomic prepare grant) returns a grant.
 */
export interface TurnPrepareRequest {
  botId: string;
  /** Stable request identity; same ID with a different inputDigest is a conflict. */
  requestId: string;
  /** Stable trusted Host scope: 'primary' or an existing work binding/scope key. */
  scopeKey: string;
  inputDigest: string;
  /** Set only when the Host knows the complete set is already locally loaded/ready. */
  knownSetId?: string;
}

export interface TurnConfirmRequest {
  botId: string;
  requestId: string;
  scopeKey: string;
  inputDigest: string;
  setId: string;
}

export interface TurnRestoreRequest {
  botId: string;
  admissionId: string;
}

/** Idempotent admission record; its setId pins the code/config the turn may run. */
export interface TurnAdmissionGrant {
  admissionId: string;
  setId: string;
  admittedAt: string;
}

export interface TurnPreparation {
  protocol: 1;
  botId: string;
  /** Identity of the complete desired per-Bot executable set. */
  setId: string;
  /** Device snapshot with this Bot selected/configured for the set. */
  snapshot: DeviceRuntimeSnapshot;
  /** Exact installation plans this Bot still needs (existing plan shape). */
  plans: DeploymentPlan[];
  /** Present only when prepare could atomically grant because knownSetId was current. */
  admission?: TurnAdmissionGrant;
}
export interface PutInstallationDisplayName {
  expectedRevision: number;
  displayName?: string;
  visibilityScope?: SkillVisibilityScope;
}
/**
 * Host directory report entry: BotRef without the center-authoritative fields
 * (cwd/cwdRevision/avatar/avatarRevision). Bootstrap and bots-sync reports carry
 * directory/status fields only; the center keeps its own values and ignores any
 * such fields a legacy Host still sends.
 */
export type HostBotReport = Omit<BotRef, 'cwd' | 'cwdRevision' | 'avatar' | 'avatarRevision'>;
export interface BootstrapRequest { deviceId: string; capabilityProtocol: 1; bots: HostBotReport[] }
export interface BootstrapResponse { snapshot: DeviceRuntimeSnapshot }
export interface CapabilityToolsListRequest { botId: string }
export interface CapabilityTool { name: string; description?: string; inputSchema: JsonObject }
export interface CapabilityToolsListResponse {
  tools: CapabilityTool[];
  serverName?: string;
  displayName?: string;
  packageId?: string;
}
export interface CapabilityToolCallRequest { botId: string; name: string; args: JsonObject; callId: string }
export interface CapabilityToolCallResponse { content: JsonObject[]; isError?: boolean; structuredContent?: JsonObject }
export interface ArtifactUploadReceipt { artifactRef: string; digest: string; size: number }
export interface CenterConnectionStatus {
  state: 'disconnected' | 'connecting' | 'ready';
  centerUrl: string;
  appliedRevision: number | null;
  error: ApiError['error'] | null;
}
export interface SessionInfo { authenticated: boolean; csrfToken: string | null; sessionVersion?: string }
export interface OAuthTokenResponse { accessToken: string; tokenType: 'Bearer'; scopes: string[] }
export interface QrLoginChallengeResponse {
  challengeId: string;
  browserSecret: string;
  qrCode: string;
  expiresAt: string;
  ttlSeconds: number;
}
export interface QrLoginClaimResponse {
  status: 'pending' | 'approved' | 'expired';
  authenticated?: boolean;
  csrfToken?: string | null;
}
export interface LoginRequest { password: string }
export interface CredentialWrite { value: string; expectedRevision: number | null }
export interface ProviderCheckRequest {
  deviceId?: string;
  baseUrl?: string;
  api?: string;
  apiKey?: string;
  headers?: JsonObject;
}
export interface ModelCatalogItem {
  modelRef: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  supportedThinkingLevels?: ThinkingLevel[];
}
export interface ModelPickerResponse {
  defaultModel: string | null;
  models: ModelCatalogItem[];
  starredModels: string[];
  sync: { source: string; syncedAt: string | null; error: string | null };
}
export interface DeleteProviderResult {
  deleted: boolean;
  reset?: boolean;
  clearedGlobalModel: boolean;
  clearedBotModels: number;
}
export interface DeleteModelResult {
  deleted: boolean;
  hiddenFromCatalog?: boolean;
  clearedGlobalModel: boolean;
  clearedBotModels: number;
}
export interface BatchModelsRequest { models: Model[] }
/** Trusted owner-initiated Host probe; credential is transient and never persisted. */
export interface ProviderProbeRequest { provider: Provider; models: Model[]; credential?: string }
export interface InstallationCheckRequest { deviceId: string; botId: string }

/** Safe discovery projection: no package source, configuration values or other Bot bindings. */
export type BotInstallationMetadata = Pick<Installation,
  'installationId' | 'packageId' | 'displayName' | 'kind' | 'target' | 'targetVersion' | 'enabled'>;
export interface CapabilityCredentialStatus {
  path: string;
  credentialRef: string | null;
  configured: boolean;
  revision: number | null;
}
export interface BotInstallationCatalog { installations: BotInstallationMetadata[] }
export interface BotInstallationDescription {
  installation: BotInstallationMetadata;
  configSchema: JsonSchema;
  actions: ActionDescriptor[];
  /** null when the installation is neither bound to nor owned by the target Bot. */
  credentialRefs: CapabilityCredentialStatus[] | null;
  probeSupported: boolean;
  guidance: string;
}
export interface BotInstallationCheck {
  installation: BotInstallationMetadata;
  /** Schema + referenced credential presence only, not network verification. */
  configured: boolean;
  configuration: {
    schemaValid: boolean;
    globalRevision: number;
    bindingRevision: number;
    enabled: boolean;
    credentialRefs: CapabilityCredentialStatus[];
    desiredRevision: number;
    appliedRevision: number | null;
    receipt: { botId: string; desiredRevision: number; appliedRevision: number | null; status: string } | null;
  };
  deployment: {
    status: 'deployed' | 'not-deployed' | 'stale' | 'failed';
    desiredRevision: number | null;
    planId: string | null;
    receipt: DeploymentReceipt | null;
  };
  probe:
    | { status: 'not-run'; supported: boolean }
    | { status: 'blocked'; reason: string }
    | { status: 'failed' | 'stale'; message: string }
    | { status: 'verified'; version: string; operation: 'search' | 'contents' | 'listBanks'; checkedAt: string };
  guidance: string;
}
/** Hindsight action learningMemoryStatus({}); authorized policy, no network or writes. */
export interface LearningMemoryStatus {
  enabled: true; canRead: true; canWrite: boolean; mode: 'read-only' | 'read-write';
}
/** Webfox action readLearningSource; caller enforces its declared source allowlist. */
export interface LearningSourceInput { url: string }
export interface LearningSourceResult { url: string; content: string; truncated?: boolean }

export interface LearningPolicyView {
  enabled: boolean;
  revision: number;
  enabledEpoch: number;
  updatedAt: string | null;
}
export interface PutLearningPolicyRequest {
  expectedRevision: number;
  enabled: boolean;
}
export interface BotAutoLearningPolicy {
  globalEnabled: boolean;
  globalRevision: number;
  /** null = follow Center global policy; true = force on; false = force off. */
  overrideEnabled: boolean | null;
  /** Effective auto-learning state controlling automatic review/skill extraction and curator. */
  effectiveEnabled: boolean;
  /** Monotonic epoch bumped only when this Bot transitions false -> true; null when disabled. */
  enabledEpoch: number | null;
}

export interface BotLearningSettings {
  revision: number;
  /** Derived effective auto-learning boolean for backward compatibility (review + curate). */
  enabled?: boolean;
  reviewModelRef: string | null;
  curatorModelRef: string | null;
  review: {
    /** Derived effective auto-learning boolean so older Hosts/UIs stop when disabled. Older Centers may omit this field. */
    enabled?: boolean;
    memoryEvery: number;
    skillEvery: number;
  };
  curator: {
    intervalHours: number;
    minIdleHours: number;
    staleAfterDays: number;
    archiveAfterDays: number;
    consolidate: boolean;
    enabled?: boolean;
    paused?: boolean;
  };
  budget: {
    maxIterations: number;
    maxInputTokens: number | null;
    callTimeoutMs: number;
    jobTimeoutMs: number;
    pollTimeoutMs: number;
  };
}
/** CAS settings patch. Auxiliary refs use the target Host's existing provider grants. */
export interface BotLearningSettingsPatch {
  reviewModelRef?: string | null;
  curatorModelRef?: string | null;
  review?: {
    /** Per-Bot automatic learning override: true = force on, false = force off, null = follow Center global policy. */
    enabled?: boolean | null;
    memoryEvery?: number;
    skillEvery?: number;
  };
  curator?: Partial<Omit<BotLearningSettings['curator'], 'enabled' | 'paused'>>;
  budget?: Partial<BotLearningSettings['budget']>;
}
export interface BotLearningConfigureResult {
  settings: BotLearningSettings;
  policy?: BotAutoLearningPolicy;
}
export interface BotLearningCounters {
  turnsSinceMemoryReview: number;
  itersSinceSkillReview: number;
  lastAutomaticReviewAt: string | null;
  lastCuratorRunAt: string | null;
  jobsStarted: number;
  jobsCompleted: number;
  jobsFailed: number;
  jobsCancelled: number;
  jobsInterrupted: number;
  lastJobId: string | null;
  lastJobStatus: string | null;
  lastJobFinishedAt: string | null;
  lastJobSummary: string | null;
}
export interface BotLearningJobSummary {
  jobId: string;
  mode: 'review' | 'learn' | 'curate';
  automatic: boolean;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  summary?: string;
  updatedSkills?: string[];
  archivedSkills?: string[];
  memoryUpdated?: boolean;
  error?: { code: string; message: string };
}
export interface BotLearningStatus {
  deviceId: string;
  botId: string;
  policy?: BotAutoLearningPolicy;
  settings: BotLearningSettings;
  counters: BotLearningCounters;
  activeJob: BotLearningJobSummary | null;
  lastJob: BotLearningJobSummary | null;
  nextCuratorEligibleAt: string | null;
}
export interface OAuthStartRequest { deviceId: string; botId: string }
export interface OAuthStartResponse { flowId: string; authorizationUrl: string }
export interface OAuthFlowState { status: 'pending' | 'complete' | 'failed'; error?: string }
export interface ProviderCheckResult { ok: boolean; message: string }
export interface DiscoveryResult { models: Model[] }
export interface ActionRequest { requestId: string; deviceId: string; botId: string; input: JsonValue }
export interface ActionResult { result: JsonValue }

/**
 * Center-managed client release records (client-releases API, plan §7).
 *
 * POST /api/client-releases takes multipart FormData: field 'metadata' carries a
 * JSON-encoded ClientReleaseMetadata, field 'artifact' the installer file. The
 * server validates the artifact against the metadata, computes sha256, and
 * stores the record as unpublished (draft) until an owner publishes it.
 * GET /api/client-releases returns { releases: ClientReleaseRecord[] }.
 * POST /api/client-releases/:id/publish takes { published: boolean } and returns
 * the updated record. GET /api/client-releases/:id/download streams the
 * installer to authenticated owners via record.downloadUrl.
 */
export type ClientReleasePlatform = 'windows' | 'linux' | 'macos' | 'android';
export type ClientReleaseArch = 'x86_64' | 'aarch64';
/** `app` is the macOS updater bundle (`<Name>.app.tar.gz`), not the DMG. */
export type ClientReleaseFormat = 'nsis' | 'deb' | 'app' | 'apk';

/**
 * Metadata the CI build exports for import into the center admin UI. The
 * platform/arch/format combination is restricted: windows+x86_64+nsis,
 * linux+x86_64+deb, macos+aarch64+app, android+aarch64/x86_64+apk.
 */
export interface ClientReleaseMetadata {
  version: string;
  platform: ClientReleasePlatform;
  arch: ClientReleaseArch;
  format: ClientReleaseFormat;
  /** Installer size in bytes, as reported by CI; must match the uploaded artifact. */
  size: number;
  /** Lowercase hex SHA-256 of the installer. */
  sha256: string;
  /** Optional detached signature text (e.g. .sig contents) for desktop packages. */
  signature?: string;
  /** Optional release notes shown to administrators. */
  notes?: string;
  /** Source commit the build was produced from. */
  sourceCommit: string;
  /** Android-only monotonically increasing versionCode; required for apk. */
  versionCode?: number;
}

/** Stored release record: metadata plus server-assigned fields. */
export interface ClientReleaseRecord extends ClientReleaseMetadata {
  id: string;
  filename: string;
  published: boolean;
  publishedAt: string | null;
  /** Same-origin download path for the installer; owner session required. */
  downloadUrl: string;
}

export interface ClientReleaseListResponse { releases: ClientReleaseRecord[] }
export interface ClientReleasePublishRequest { published: boolean }

export type TaskStatus = 'triaging' | 'working' | 'waiting' | 'done' | 'cancelled';

export type TaskStepStatus =
  | 'unassigned'
  | 'todo'
  | 'working'
  | 'waiting'
  | 'blocked'
  | 'done'
  | 'cancelled';

export interface TaskOrigin {
  kind: 'ui' | 'chat' | 'voice';
  deviceId?: string | null;
  botId?: string | null;
  botName?: string | null;
  conversationId?: string | null;
  label: string;
}

export interface TaskBotRef {
  deviceId: string;
  botId: string;
  botName?: string;
}

export interface TaskPendingPrompt {
  kind: 'plan' | 'question';
  deviceId: string;
  botId: string;
  botName?: string;
  stepId?: string | null;
  text: string;
  options?: string[];
  createdAt: number;
}

export interface TaskAdoption {
  phase: 'recorded' | 'adjusting' | 'needs_scope' | 'adopted';
  shortReceipt: string;
  changeText: string;
  scopeDesc?: string;
  updatedAt: number;
}

export interface TaskStep {
  id: string;
  parentStepId: string | null;
  text: string;
  status: TaskStepStatus;
  deviceId: string | null;
  botId: string | null;
  botName?: string | null;
  dependsOnStepIds?: string[];
  preserved?: boolean;
  relationNote?: string;
  resultSummary?: string;
  previousResultSummary?: string;
  executionRevision?: number;
  claimedExecutionRevision?: number;
  updatedAt: number;
}

export interface TaskLogEntry {
  id: string;
  time: number;
  text: string;
  previousRequirement?: string;
  requirement?: string;
}

export interface GlobalTask {
  id: string;
  title: string;
  requirement: string;
  sourceText?: string;
  status: TaskStatus;
  summary: string;
  origin: TaskOrigin;
  coordinatorDeviceId: string | null;
  coordinatorBotId: string | null;
  botRefs: TaskBotRef[];
  pendingPrompt: TaskPendingPrompt | null;
  adoption: TaskAdoption | null;
  steps: TaskStep[];
  logs: TaskLogEntry[];
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface TaskDispatchItem {
  id: string;
  taskId: string;
  stepId: string | null;
  kind: 'triage' | 'execute' | 'confirm_plan' | 'answer_prompt' | 'adopt_change' | 'subtask' | 'subtask_completed';
  deviceId: string;
  botId: string;
  requestId: string;
  taskTitle: string;
  status: 'dispatching' | 'queued' | 'running';
  cancelRequested: boolean;
  executionRevision?: number;
  instruction: string;
  payload: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
  updatedAt: number;
}

export type {
  BotPresetCategory,
  BotPresetSkillDescriptor,
  BotPresetSkillRef,
  BotPresetDefinition,
  SoulSnippet,
  CenterBotPresetSkill,
  CenterBotPreset,
  CenterBotPresetsResponse,
} from './bot-presets.js';

export * from './files.js';

/**
 * Unified 3-tier Center Memory Policy ('off' | 'file' | 'hindsight') with per-Bot inherit/override.
 * Center compiles mutually exclusive Bot bindings for built-in file-memory and hindsight plugins.
 */
export type MemoryMode = 'off' | 'file' | 'hindsight';
export type BotMemoryOverrideMode = MemoryMode | null;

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

export interface MemoryPolicyView {
  mode: MemoryMode;
  revision: number;
  hindsight: {
    installationId: string | null;
    available: boolean;
    activationStatus: ActivationStatus | null;
    globalConfig: Record<string, unknown>;
    configSchema: JsonSchema | null;
    uiSchema?: JsonObject | null;
    credentialSlots: MemoryCredentialSlot[];
  };
  fileMemory: {
    installationId: string | null;
    available: boolean;
    activationStatus: ActivationStatus | null;
  };
  bots: MemoryPolicyBotSummary[];
}

export interface BotMemoryPolicyView {
  deviceId: string;
  botId: string;
  globalMode: MemoryMode;
  overrideMode: BotMemoryOverrideMode;
  effectiveMode: MemoryMode;
  revision: number;
  hindsight: {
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
  };
  fileMemory: {
    installationId: string | null;
    available: boolean;
    deploymentStatus: string;
    runtimeApplied: boolean;
    error: ApiError['error'] | null;
  };
}

export interface PutMemoryPolicyRequest {
  expectedRevision: number;
  mode: MemoryMode;
  hindsightGlobalConfig?: Record<string, unknown>;
}

export interface PutBotMemoryPolicyRequest {
  expectedRevision: number;
  overrideMode: BotMemoryOverrideMode;
  hindsightOverrides?: Record<string, unknown>;
}
