import type {
  Accepted,
  ActionDescriptor,
  ActionRequest,
  ActionResult,
  ActivePairingCodeInfo,
  AmapStatus,
  ApiError,
  ArtifactUploadReceipt,
  BatchModelsRequest,
  BotCapabilityConfig,
  BotCapabilityEntry,
  BotCwdConfig,
  BotInstallationProbeResult,
  BotLearningConfigureResult,
  BotLearningPatchConfig,
  BotLearningStatus,
  BotLearningTriggerResult,
  BotMemoryPolicyView,
  BotModelConfig,
  CapabilityToolsListResponse,
  CenterBotRef,
  CenterBotSyncResponse,
  CenterCreateBotRequest,
  CenterDevice,
  CenterTransport,
  CenterUpdateBotRequest,
  ClientReleaseListResponse,
  ClientReleaseMetadata,
  ClientReleasePublishRequest,
  ClientReleaseRecord,
  CreatePairingCodeResponse,
  CreateWebhookRequest,
  CredentialInfo,
  CredentialWrite,
  DeleteModelResult,
  DeleteProviderResult,
  DeploymentReceipt,
  DeviceRuntimeStatus,
  DiscoveryResult,
  EnableRequest,
  ExternalVaultControlInput,
  ExternalVaultControlResult,
  GoogleAssistantEventsResponse,
  GoogleAssistantRemoveResponse,
  GoogleAssistantResponse,
  GoogleAssistantSaveRequest,
  GoogleAssistantSetupRequest,
  GoogleAssistantSetupResponse,
  GoogleAuthorizeRequest,
  GoogleAuthorizeResponse,
  GoogleCancelRequest,
  GoogleCheckRequest,
  GoogleCheckResponse,
  GoogleConfigureRequest,
  GoogleFlowRequest,
  GoogleFlowResponse,
  GoogleRemoveRequest,
  GoogleRemoveResponse,
  GoogleRule,
  GoogleRuleRemoveRequest,
  GoogleRulesListResponse,
  GoogleStatusResponse,
  InstallRequest,
  Installation,
  InstallationBotBindingsResponse,
  InstallationConfig,
  InstallationSkillFilesResponse,
  JsonValue,
  LearningPolicyView,
  LoginRequest,
  McpOAuthStart,
  McpOAuthStatus,
  MemoryPolicyView,
  MijiaSelection,
  MijiaStatus,
  Model,
  ModelConfig,
  ModelPickerResponse,
  ModelSelection,
  Operation,
  OperationRequest,
  PackageVersion,
  PairingCaState,
  PairingCodeState,
  Provider,
  ProviderAuthFlow,
  ProviderAuthStatus,
  ProviderCheckRequest,
  ProviderCheckResult,
  PutBotCapability,
  PutBotMemoryPolicyInput,
  PutInstallationConfig,
  PutInstallationDisplayName,
  PutInstallationSkillFilesRequest,
  PutLearningPolicyRequest,
  PutMemoryPolicyInput,
  QrLoginChallengeResponse,
  QrLoginClaimResponse,
  RevisionWrite,
  SessionInfo,
  SetupRequest,
  SetupStatus,
  TaxiDecision,
  TaxiPendingQuery,
  UpdateRequest,
  UpdateWebhookRequest,
  WebhookEvent,
  WebhookRoute,
  WebhookTokenReceipt,
} from './types';

export class CenterApiError extends Error {
  code: string;
  status: number;
  details?: JsonValue;

  constructor(code: string, message: string, status: number, details?: JsonValue) {
    super(message);
    this.name = 'CenterApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function t(zh: string, en: string): string {
  return typeof navigator !== 'undefined' && navigator.language.startsWith('en') ? en : zh;
}

export function errorMessage(err: unknown, fallback = t('操作失败', 'Operation failed')): string {
  if (err instanceof CenterApiError) return err.message || fallback;
  if (err instanceof Error) return err.message || fallback;
  if (typeof err === 'string' && err) return err;
  return fallback;
}

export const AMAP_SETTINGS_TIMEOUT_MS = 15_000;
export const TAXI_PENDING_TIMEOUT_MS = 15_000;
export const TAXI_DECISION_TIMEOUT_MS = 30_000;

interface ConnectorTimeoutConfig {
  timeoutMs: number;
  isDecision: boolean;
}

function connectorTimeoutConfig(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
): ConnectorTimeoutConfig | null {
  if (path === '/api/connectors/amap') {
    return { timeoutMs: AMAP_SETTINGS_TIMEOUT_MS, isDecision: false };
  }
  if (method === 'GET' && (path === '/api/connectors/amap/pending' || path.startsWith('/api/connectors/amap/pending?'))) {
    return { timeoutMs: TAXI_PENDING_TIMEOUT_MS, isDecision: false };
  }
  if (method === 'POST' && path === '/api/connectors/amap/decision') {
    return { timeoutMs: TAXI_DECISION_TIMEOUT_MS, isDecision: true };
  }
  return null;
}

function createTimeoutError(isDecision: boolean): CenterApiError {
  return new CenterApiError(
    'TIMEOUT',
    isDecision
      ? t('提交超时，结果不确定。请在高德 App 核实，勿重复提交。', 'Submission timed out with an unknown outcome. Check Amap and do not resubmit.')
      : t('请求超时，请检查网络连接后刷新核对状态', 'Request timed out. Check your network and refresh to verify status.'),
    504,
  );
}

const MAX_BROKER_ADMIN_CONCURRENCY = 5;
let activeBrokerAdminCalls = 0;
const brokerAdminWaiters: Array<() => void> = [];

async function withBrokerAdminSlot<T>(
  fn: () => Promise<T>,
  queueTimeout?: ConnectorTimeoutConfig | null,
): Promise<T> {
  if (activeBrokerAdminCalls >= MAX_BROKER_ADMIN_CONCURRENCY) {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const waiter = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        resolve();
      };
      brokerAdminWaiters.push(waiter);
      if (queueTimeout) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const index = brokerAdminWaiters.indexOf(waiter);
          if (index >= 0) brokerAdminWaiters.splice(index, 1);
          reject(createTimeoutError(queueTimeout.isDecision));
        }, queueTimeout.timeoutMs);
      }
    });
  }
  activeBrokerAdminCalls += 1;
  try {
    return await fn();
  } finally {
    activeBrokerAdminCalls -= 1;
    const next = brokerAdminWaiters.shift();
    if (next) next();
  }
}

function inferBrokerErrorStatus(
  code: string,
  message: string,
  rec: Record<string, unknown> | null,
  fallbackStatus: number,
): number {
  if (typeof rec?.status === 'number' && Number.isFinite(rec.status)) return rec.status;
  if (typeof rec?.statusCode === 'number' && Number.isFinite(rec.statusCode)) return rec.statusCode;

  const upperCode = code.toUpperCase();
  const lowerMsg = message.toLowerCase();

  if (upperCode === 'NOT_FOUND') return 404;
  if (
    upperCode === 'NOT_IMPLEMENTED' ||
    upperCode === 'METHOD_NOT_FOUND' ||
    /(?:^|\D)\(501\)/.test(message) ||
    lowerMsg.includes('not implemented')
  ) {
    return 501;
  }
  if (upperCode === 'REVISION_CONFLICT' || upperCode === 'REQUEST_CONFLICT') return 409;
  if (upperCode === 'UNAUTHORIZED' || upperCode === 'CONTROL_UNAUTHORIZED' || upperCode === 'UNAUTHENTICATED') {
    return 401;
  }
  if (upperCode === 'FORBIDDEN') return 403;
  if (upperCode === 'CENTER_OFFLINE') return 503;
  if (upperCode === 'TIMEOUT') return 504;

  return fallbackStatus;
}

export function createBrokerCenterTransport(
  brokerCall: (op: string, params: Record<string, unknown>) => Promise<unknown>,
): CenterTransport {
  return {
    async request<T = unknown>(
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      path: string,
      body?: unknown,
    ): Promise<T> {
      if (typeof FormData !== 'undefined' && body instanceof FormData) {
        throw new CenterApiError(
          'UNSUPPORTED_FORM_DATA',
          t('当前应用内通道不支持文件直传，请在浏览器中打开中心管理完成上传', 'In-app channel does not support direct file uploads. Open Center Admin in your browser to upload.'),
          400,
        );
      }
      const params: Record<string, unknown> = { method, path };
      if (body !== undefined) params.body = body;
      const timeoutConfig = connectorTimeoutConfig(method, path);
      try {
        // Bound slot-queue wait only; once dispatched, hold the slot until the host call settles so writes never overlap.
        const result = await withBrokerAdminSlot(() => brokerCall('center_admin_request', params), timeoutConfig);
        if (result && typeof result === 'object' && 'error' in result) {
          const maybeErr = (result as ApiError).error;
          if (maybeErr && typeof maybeErr === 'object' && typeof maybeErr.message === 'string') {
            const errCode = maybeErr.code || 'BROKER_ERROR';
            const errRec = maybeErr as unknown as Record<string, unknown>;
            throw new CenterApiError(
              errCode,
              maybeErr.message,
              inferBrokerErrorStatus(errCode, maybeErr.message, errRec, 400),
              maybeErr.details,
            );
          }
        }
        return result as T;
      } catch (err) {
        if (err instanceof CenterApiError) throw err;
        const rec = err && typeof err === 'object' ? (err as Record<string, unknown>) : null;
        const code = typeof rec?.code === 'string' ? rec.code : 'BROKER_ERROR';
        const message = err instanceof Error ? err.message : typeof rec?.message === 'string' ? rec.message : String(err);
        const status = inferBrokerErrorStatus(code, message, rec, 500);
        const details = rec && 'details' in rec ? (rec.details as JsonValue) : undefined;
        throw new CenterApiError(code, message || t('中心请求失败', 'Center request failed'), status, details);
      }
    },
  };
}

export interface FetchCenterTransportOptions {
  baseUrl?: string;
  onUnauthorized?: () => void;
  onOffline?: () => void;
}

export interface FetchCenterTransport extends CenterTransport {
  getCsrfToken(): string | null;
  setCsrfToken(token: string | null): void;
}

export function createFetchCenterTransport(options: FetchCenterTransportOptions = {}): FetchCenterTransport {
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  let csrfToken: string | null = null;

  return {
    getCsrfToken() {
      return csrfToken;
    },
    setCsrfToken(token: string | null) {
      csrfToken = token;
    },
    async request<T = unknown>(
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      path: string,
      body?: unknown,
    ): Promise<T> {
      const headers = new Headers();
      const isPublicQrAuth =
        path === '/api/session/qr' ||
        (path.startsWith('/api/session/qr/') && path.endsWith('/claim'));
      if (method !== 'GET' && !isPublicQrAuth) {
        if (!csrfToken) {
          throw new CenterApiError('CSRF_INVALID', t('会话令牌不可用，请重新连接中心', 'Session token unavailable. Please reconnect to the center.'), 403);
        }
        headers.set('x-csrf-token', csrfToken);
      }
      const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
      if (body !== undefined && !isFormData) {
        headers.set('content-type', 'application/json');
      }

      const timeoutConfig = connectorTimeoutConfig(method, path);
      // Use standard AbortController + setTimeout for macOS 13.5 WKWebView / Android 13 WebView / WebKitGTK 2.40 compatibility.
      const controller = timeoutConfig && typeof AbortController !== 'undefined' ? new AbortController() : null;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      if (controller && timeoutConfig) {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutConfig.timeoutMs);
      }

      try {
        let response: Response;
        try {
          response = await fetch(`${baseUrl}${path}`, {
            method,
            credentials: 'same-origin',
            cache: 'no-store',
            headers,
            body: body === undefined ? undefined : isFormData ? (body as FormData) : JSON.stringify(body),
            ...(controller ? { signal: controller.signal } : {}),
          });
        } catch {
          if (timedOut && timeoutConfig) {
            throw createTimeoutError(timeoutConfig.isDecision);
          }
          if (options.onOffline) options.onOffline();
          else if (typeof window !== 'undefined') window.dispatchEvent(new Event('center-offline'));
          throw new CenterApiError('CENTER_OFFLINE', t('无法连接中心', 'Unable to connect to center'), 503);
        }

        if (!response.ok) {
          if (response.status === 401 && path !== '/api/session' && !path.startsWith('/api/session/qr')) {
            if (options.onUnauthorized) options.onUnauthorized();
            else if (typeof window !== 'undefined') window.dispatchEvent(new Event('center-unauthenticated'));
          }
          const payload = (await response.json().catch(() => null)) as ApiError | null;
          if (payload?.error?.code === 'CENTER_OFFLINE') {
            if (options.onOffline) options.onOffline();
            else if (typeof window !== 'undefined') window.dispatchEvent(new Event('center-offline'));
          }
          throw new CenterApiError(
            payload?.error?.code || 'HTTP_ERROR',
            payload?.error?.message || t(`请求失败 (${response.status})`, `Request failed (${response.status})`),
            response.status,
            payload?.error?.details,
          );
        }

        if (response.status === 204) return undefined as T;
        try {
          return (await response.json()) as T;
        } catch (err) {
          if (timedOut && timeoutConfig) {
            throw createTimeoutError(timeoutConfig.isDecision);
          }
          throw err;
        }
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    },
  };
}

const enc = encodeURIComponent;
const botPath = (deviceId: string, botId: string) => `/api/devices/${enc(deviceId)}/bots/${enc(botId)}`;
const instPath = (installationId: string) => `/api/installations/${enc(installationId)}`;

function buildTaxiPendingPath(query: TaxiPendingQuery): string {
  if (!query || typeof query !== 'object') {
    throw new CenterApiError('INVALID_ARGUMENT', t('缺少打车确认查询条件', 'Missing ride confirmation query'), 400);
  }
  const record = query as unknown as Record<string, unknown>;
  const hasProposalId = Object.prototype.hasOwnProperty.call(record, 'proposalId') && record.proposalId !== undefined;
  const hasScope = ['deviceId', 'botId', 'conversationId'].some(
    key => Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined,
  );
  if (hasProposalId && hasScope) {
    throw new CenterApiError('INVALID_ARGUMENT', t('不能同时指定确认单号和会话标识', 'Cannot combine proposalId with conversation scope'), 400);
  }
  const params = new URLSearchParams();
  if (hasProposalId) {
    const proposalId = typeof record.proposalId === 'string' ? record.proposalId.trim() : '';
    if (!proposalId) {
      throw new CenterApiError('INVALID_ARGUMENT', t('缺少有效的打车确认单号', 'Missing valid ride proposal ID'), 400);
    }
    params.set('proposalId', proposalId);
  } else {
    const deviceId = typeof record.deviceId === 'string' ? record.deviceId.trim() : '';
    const botId = typeof record.botId === 'string' ? record.botId.trim() : '';
    const conversationId = typeof record.conversationId === 'string' ? record.conversationId.trim() : '';
    if (!deviceId || !botId || !conversationId) {
      throw new CenterApiError('INVALID_ARGUMENT', t('缺少完整的会话标识', 'Missing complete conversation scope'), 400);
    }
    params.set('deviceId', deviceId);
    params.set('botId', botId);
    params.set('conversationId', conversationId);
  }
  return `/api/connectors/amap/pending?${params.toString()}`;
}

export function createCenterApi(transport: CenterTransport) {
  const req = <T,>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) =>
    transport.request<T>(method, path, body);

  function selectMijia(revision: number | null, selections: MijiaSelection[]): Promise<MijiaStatus>;
  function selectMijia(revision: number | null, homeId: string, deviceIds: string[]): Promise<MijiaStatus>;
  function selectMijia(
    revision: number | null,
    selectionsOrHomeId: MijiaSelection[] | string,
    deviceIds?: string[],
  ): Promise<MijiaStatus> {
    if (Array.isArray(selectionsOrHomeId)) {
      return req<MijiaStatus>('PUT', '/api/connectors/mijia', {
        revision,
        selections: selectionsOrHomeId.map(({ homeId, deviceIds: ids }) => ({ homeId, deviceIds: [...ids] })),
      });
    }
    return req<MijiaStatus>('PUT', '/api/connectors/mijia', {
      revision,
      homeId: selectionsOrHomeId,
      deviceIds: [...(deviceIds ?? [])],
    });
  }

  return {
    // Session & QR Login
    getSession: () => req<SessionInfo>('GET', '/api/session'),
    login: (body: LoginRequest) => req<SessionInfo>('POST', '/api/session', body),
    logout: () => req<void>('DELETE', '/api/session'),
    createQrLogin: () => req<QrLoginChallengeResponse>('POST', '/api/session/qr', {}),
    claimQrLogin: (challengeId: string, browserSecret: string) =>
      req<QrLoginClaimResponse>('POST', `/api/session/qr/${enc(challengeId)}/claim`, { browserSecret }),

    // Models & Providers
    syncModelCatalog: () => req<{ modelsAdded?: number; error: string | null }>('POST', '/api/model-catalog/sync'),
    getModelPicker: () => req<ModelPickerResponse>('GET', '/api/model-picker'),
    setModelStar: (modelRef: string, starred: boolean) =>
      req<{ starredModels: string[] }>('PUT', '/api/model-stars', { modelRef, starred }),
    getModelConfig: () => req<ModelConfig>('GET', '/api/model-config'),
    putModelConfig: (body: RevisionWrite<ModelSelection>) => req<ModelConfig>('PUT', '/api/model-config', body),

    listProviders: () => req<Provider[]>('GET', '/api/providers'),
    createProvider: (body: Provider) => req<Provider>('POST', '/api/providers', body),
    getProvider: (providerId: string) => req<Provider>('GET', `/api/providers/${enc(providerId)}`),
    putProvider: (providerId: string, body: RevisionWrite<Provider>) =>
      req<Provider>('PUT', `/api/providers/${enc(providerId)}`, body),
    deleteProvider: (providerId: string) => req<DeleteProviderResult>('DELETE', `/api/providers/${enc(providerId)}`),
    validateProvider: (providerId: string, body: ProviderCheckRequest = {}) =>
      req<ProviderCheckResult>('POST', `/api/providers/${enc(providerId)}/validate`, body),
    discoverModels: (providerId: string, body: ProviderCheckRequest = {}) =>
      req<DiscoveryResult>('POST', `/api/providers/${enc(providerId)}/discover`, body),
    discoverDraftModels: (body: ProviderCheckRequest) =>
      req<DiscoveryResult>('POST', '/api/providers/discover', body),

    providerAuthStatuses: async (fallbackProviderIds: string[] = []): Promise<Record<string, ProviderAuthStatus>> => {
      try {
        return await req<Record<string, ProviderAuthStatus>>('GET', '/api/provider-auth-status');
      } catch (err) {
        if (!(err instanceof CenterApiError) || err.status !== 404) throw err;
        if (fallbackProviderIds.length === 0) return {};
        const entries = await Promise.all(
          fallbackProviderIds.map(id =>
            req<ProviderAuthStatus>('GET', `/api/providers/${enc(id)}/auth-status`)
              .then(st => [id, st] as const)
              .catch(() => null),
          ),
        );
        const out: Record<string, ProviderAuthStatus> = {};
        for (const entry of entries) {
          if (entry) out[entry[0]] = entry[1];
        }
        return out;
      }
    },
    providerAuthStatus: (providerId: string) =>
      req<ProviderAuthStatus>('GET', `/api/providers/${enc(providerId)}/auth-status`),
    providerLogin: (providerId: string) =>
      req<{ flowId: string }>('POST', `/api/providers/${enc(providerId)}/login`),
    providerLoginStatus: (providerId: string, flowId: string) =>
      req<ProviderAuthFlow>('GET', `/api/providers/${enc(providerId)}/login/${enc(flowId)}`),
    providerLoginAnswer: (providerId: string, flowId: string, answer: string) =>
      req<{ accepted: boolean }>('POST', `/api/providers/${enc(providerId)}/login/${enc(flowId)}/answer`, { answer }),
    providerLoginCancel: (providerId: string, flowId: string) =>
      req<{ status: string }>('POST', `/api/providers/${enc(providerId)}/login/${enc(flowId)}/cancel`),
    providerLogout: (providerId: string) =>
      req<ProviderAuthStatus>('POST', `/api/providers/${enc(providerId)}/logout`),

    listModels: (providerId: string, includeRemoved = false) =>
      req<Model[]>('GET', `/api/providers/${enc(providerId)}/models${includeRemoved ? '?includeRemoved=1' : ''}`),
    createModel: (providerId: string, body: Model) =>
      req<Model>('POST', `/api/providers/${enc(providerId)}/models`, body),
    createModelsBatch: (providerId: string, body: BatchModelsRequest) =>
      req<{ models: Model[] }>('POST', `/api/providers/${enc(providerId)}/models/batch`, body),
    putModel: (providerId: string, modelId: string, body: RevisionWrite<Model>) =>
      req<Model>('PUT', `/api/providers/${enc(providerId)}/models/${enc(modelId)}`, body),
    deleteModel: (providerId: string, modelId: string) =>
      req<DeleteModelResult>('DELETE', `/api/providers/${enc(providerId)}/models/${enc(modelId)}`),

    // Credentials
    getCredential: (credentialId: string) => req<CredentialInfo>('GET', `/api/credentials/${enc(credentialId)}`),
    putCredential: (credentialId: string, body: CredentialWrite) =>
      req<CredentialInfo>('PUT', `/api/credentials/${enc(credentialId)}`, body),
    deleteCredential: (credentialId: string, body: RevisionWrite<null>) =>
      req<void>('DELETE', `/api/credentials/${enc(credentialId)}`, body),

    // Capabilities & Installations
    uploadArtifact: (file: File) => {
      const body = new FormData();
      body.append('file', file);
      return req<ArtifactUploadReceipt>('POST', '/api/artifacts', body);
    },
    listCapabilities: () => req<Installation[]>('GET', '/api/capabilities'),
    install: (body: InstallRequest) => req<Accepted>('POST', '/api/installations', body),
    getInstallation: (installationId: string) => req<Installation>('GET', instPath(installationId)),
    patchInstallation: (installationId: string, body: PutInstallationDisplayName) =>
      req<Installation>('PATCH', instPath(installationId), body),
    getInstallationConfig: (installationId: string) =>
      req<InstallationConfig>('GET', `${instPath(installationId)}/config`),
    putInstallationConfig: (installationId: string, body: PutInstallationConfig) =>
      req<InstallationConfig>('PUT', `${instPath(installationId)}/config`, body),
    getInstallationSkillFiles: (installationId: string) =>
      req<InstallationSkillFilesResponse>('GET', `${instPath(installationId)}/skill-files`),
    putInstallationSkillFiles: (installationId: string, body: PutInstallationSkillFilesRequest) =>
      req<InstallationSkillFilesResponse>('PUT', `${instPath(installationId)}/skill-files`, body),
    validateInstallation: (installationId: string, body: { deviceId: string; botId: string }) =>
      req<ProviderCheckResult>('POST', `${instPath(installationId)}/validate`, body),
    listActions: (installationId: string) => req<ActionDescriptor[]>('GET', `${instPath(installationId)}/actions`),
    runAction: (installationId: string, action: string, body: ActionRequest) =>
      req<ActionResult>('POST', `${instPath(installationId)}/actions/${enc(action)}`, body),
    startMcpOAuth: (installationId: string, body: { deviceId: string; botId: string }) =>
      req<McpOAuthStart>('POST', `${instPath(installationId)}/oauth/start`, body),
    getMcpOAuthFlow: (flowId: string) => req<McpOAuthStatus>('GET', `/api/oauth/mcp/flows/${enc(flowId)}`),
    logoutMcpOAuth: (installationId: string, body: { deviceId: string; botId: string }) =>
      req<void>('POST', `${instPath(installationId)}/oauth/logout`, body),
    listInstallationTools: (installationId: string, body: { deviceId: string; botId: string }) =>
      req<CapabilityToolsListResponse>('POST', `${instPath(installationId)}/tools/list`, body),
    checkUpdates: (installationId: string) => req<PackageVersion[]>('POST', `${instPath(installationId)}/updates/check`),
    updateInstallation: (installationId: string, body: UpdateRequest) =>
      req<Accepted>('POST', `${instPath(installationId)}/update`, body),
    enableInstallation: (installationId: string, body: EnableRequest) =>
      req<Accepted>('POST', `${instPath(installationId)}/enable`, body),
    disableInstallation: (installationId: string, body: OperationRequest) =>
      req<Accepted>('POST', `${instPath(installationId)}/disable`, body),
    uninstallInstallation: (installationId: string, body: OperationRequest) =>
      req<Accepted>('DELETE', instPath(installationId), body),
    listDeployments: (installationId: string) =>
      req<DeploymentReceipt[]>('GET', `${instPath(installationId)}/deployments`),
    getOperation: (operationId: string) => req<Operation>('GET', `/api/operations/${enc(operationId)}`),

    // Global Auto-Learning Policy
    getLearningPolicy: () => req<LearningPolicyView>('GET', '/api/learning-policy'),
    putLearningPolicy: (input: PutLearningPolicyRequest) =>
      req<LearningPolicyView>('PUT', '/api/learning-policy', input),

    // Unified 3-Tier Memory Policy
    getMemoryPolicy: () => req<MemoryPolicyView>('GET', '/api/memory-policy'),
    putMemoryPolicy: (input: PutMemoryPolicyInput) => req<MemoryPolicyView>('PUT', '/api/memory-policy', input),
    getBotMemoryPolicy: (deviceId: string, botId: string) =>
      req<BotMemoryPolicyView>('GET', `${botPath(deviceId, botId)}/memory-policy`),
    putBotMemoryPolicy: (deviceId: string, botId: string, input: PutBotMemoryPolicyInput) =>
      req<BotMemoryPolicyView>('PUT', `${botPath(deviceId, botId)}/memory-policy`, input),
    probeBotInstallation: (deviceId: string, botId: string, installationId: string) =>
      req<BotInstallationProbeResult>('POST', `${botPath(deviceId, botId)}/installations`, {
        action: 'probe',
        installationId,
      }),

    // Devices, Pairing, OAuth Grants & Bots
    listDevices: ({ readingSync = false } = {}) =>
      req<CenterDevice[]>('GET', readingSync ? '/api/devices?readingSync=1' : '/api/devices'),
    setDeviceReadingSync: (deviceId: string, enabled: boolean, credentialVersion: string) =>
      req<{ enabled: boolean }>('PUT', `/api/devices/${enc(deviceId)}/reading-sync`, { enabled, credentialVersion }),
    getDeviceRuntimeStatus: (deviceId: string) =>
      req<DeviceRuntimeStatus>('GET', `/api/devices/${enc(deviceId)}/runtime-status`),
    renameDevice: (deviceId: string, name: string) =>
      req<CenterDevice>('PATCH', `/api/devices/${enc(deviceId)}`, { name }),
    deleteDevice: (deviceId: string) => req<void>('DELETE', `/api/devices/${enc(deviceId)}`),
    setDeviceOAuthGrant: (deviceId: string, enabled: boolean) =>
      req<CenterDevice>('PUT', `/api/devices/${enc(deviceId)}/oauth-grant`, { enabled }),

    listActivePairingCodes: async (): Promise<ActivePairingCodeInfo[]> => {
      try {
        const res = await req<{ items?: ActivePairingCodeInfo[]; codes?: ActivePairingCodeInfo[] } | ActivePairingCodeInfo[]>(
          'GET',
          '/api/pairing-codes/active',
        );
        if (Array.isArray(res)) return res;
        return res.items ?? res.codes ?? [];
      } catch (err) {
        if (err instanceof CenterApiError && err.status === 404) return [];
        throw err;
      }
    },
    createPairingCode: (deviceId?: string) =>
      req<CreatePairingCodeResponse>('POST', '/api/pairing-codes', deviceId === undefined ? {} : { deviceId }),
    getPairingCode: (codeId: string) => req<PairingCodeState>('GET', `/api/pairing-codes/${enc(codeId)}`),
    revokePairingCode: (codeId: string) => req<void>('DELETE', `/api/pairing-codes/${enc(codeId)}`),
    getPairingCa: () => req<PairingCaState>('GET', '/api/pairing/ca'),
    putPairingCa: (ca: string | null) => req<PairingCaState>('PUT', '/api/pairing/ca', { ca }),

    getBotSync: (params?: { epoch?: string; sinceSeq?: number }) => {
      const query = new URLSearchParams();
      if (params?.epoch) query.set('epoch', params.epoch);
      if (params?.sinceSeq !== undefined) query.set('sinceSeq', String(params.sinceSeq));
      const qs = query.toString();
      return req<CenterBotSyncResponse>('GET', `/api/bot-sync${qs ? `?${qs}` : ''}`);
    },
    listBots: (deviceId: string) => req<CenterBotRef[]>('GET', `/api/devices/${enc(deviceId)}/bots`),
    createBot: (deviceId: string, body: CenterCreateBotRequest) =>
      req<CenterBotRef>('POST', `/api/devices/${enc(deviceId)}/bots`, body),
    updateBot: (deviceId: string, botId: string, body: CenterUpdateBotRequest) =>
      req<CenterBotRef>('PATCH', botPath(deviceId, botId), body),
    setPrimaryBot: (deviceId: string, botId: string) => req<CenterBotRef>('POST', `${botPath(deviceId, botId)}/primary`),
    archiveBot: (deviceId: string, botId: string) => req<CenterBotRef>('POST', `${botPath(deviceId, botId)}/archive`),
    unarchiveBot: (deviceId: string, botId: string) => req<CenterBotRef>('POST', `${botPath(deviceId, botId)}/unarchive`),
    deleteBot: (deviceId: string, botId: string) => req<void>('DELETE', botPath(deviceId, botId)),

    getBotCwd: (deviceId: string, botId: string) => req<BotCwdConfig>('GET', `${botPath(deviceId, botId)}/cwd`),
    putBotCwd: (deviceId: string, botId: string, body: RevisionWrite<string>) =>
      req<BotCwdConfig>('PUT', `${botPath(deviceId, botId)}/cwd`, body),
    getBotModelConfig: (deviceId: string, botId: string) =>
      req<BotModelConfig>('GET', `${botPath(deviceId, botId)}/model-config`),
    putBotModelConfig: (deviceId: string, botId: string, body: RevisionWrite<ModelSelection>) =>
      req<BotModelConfig>('PUT', `${botPath(deviceId, botId)}/model-config`, body),

    listBotCapabilities: (deviceId: string, botId: string) =>
      req<BotCapabilityEntry[]>('GET', `${botPath(deviceId, botId)}/capabilities`),
    getInstallationBotBindings: async (
      installationId: string,
      fallbackBots: Array<{ deviceId: string; botId: string }> = [],
    ): Promise<Record<string, BotCapabilityConfig>> => {
      try {
        const res = await req<InstallationBotBindingsResponse>('GET', `${instPath(installationId)}/bot-bindings`);
        return res.bindings ?? {};
      } catch (err) {
        if (!(err instanceof CenterApiError) || err.status !== 404) throw err;
        if (fallbackBots.length === 0) return {};
        const entries = await Promise.all(
          fallbackBots.map(b =>
            req<BotCapabilityConfig>('GET', `${botPath(b.deviceId, b.botId)}/capabilities/${enc(installationId)}`)
              .then(cfg => [`${b.deviceId}:${b.botId}`, cfg] as const)
              .catch(() => null),
          ),
        );
        const out: Record<string, BotCapabilityConfig> = {};
        for (const entry of entries) {
          if (entry) out[entry[0]] = entry[1];
        }
        return out;
      }
    },
    getBotCapability: (deviceId: string, botId: string, installationId: string) =>
      req<BotCapabilityConfig>('GET', `${botPath(deviceId, botId)}/capabilities/${enc(installationId)}`),
    putBotCapability: (deviceId: string, botId: string, installationId: string, body: PutBotCapability) =>
      req<BotCapabilityConfig>('PUT', `${botPath(deviceId, botId)}/capabilities/${enc(installationId)}`, body),

    getBotLearningStatus: (deviceId: string, botId: string) =>
      req<BotLearningStatus>('POST', `${botPath(deviceId, botId)}/learning`, { action: 'status' }),
    configureBotLearning: (deviceId: string, botId: string, expectedRevision: number, config: BotLearningPatchConfig) =>
      req<BotLearningConfigureResult>('POST', `${botPath(deviceId, botId)}/learning`, {
        action: 'configure',
        expectedRevision,
        config,
      }),
    triggerBotLearning: (deviceId: string, botId: string, action: 'curate' | 'review', focus?: string) =>
      req<BotLearningTriggerResult>('POST', `${botPath(deviceId, botId)}/learning`, {
        action,
        ...(focus ? { focus } : {}),
      }),
    cancelBotLearning: (deviceId: string, botId: string, jobId: string) =>
      req<{ jobId: string; status: string }>('POST', `${botPath(deviceId, botId)}/learning`, {
        action: 'cancel',
        jobId,
      }),

    // Vault
    vaultControl: <T = ExternalVaultControlResult>(
      body: ExternalVaultControlInput,
    ) => req<T>('POST', '/api/vault/control', body),

    // Connectors
    getAmap: () => req<AmapStatus>('GET', '/api/connectors/amap'),
    saveAmap: ({ revision, mapEnabled, taxiEnabled }: AmapStatus, key?: string) =>
      req<AmapStatus>('PUT', '/api/connectors/amap', { revision, mapEnabled, taxiEnabled, ...(key ? { key } : {}) }),
    removeAmap: (revision: number | null) => req<AmapStatus>('DELETE', '/api/connectors/amap', { revision }),
    getPendingTaxi: async (query: TaxiPendingQuery) =>
      req<TaxiDecision>('GET', buildTaxiPendingPath(query)),
    decideTaxi: (id: string, approve: boolean) =>
      req<TaxiDecision>('POST', '/api/connectors/amap/decision', { id, approve }),
    getMijia: () => req<MijiaStatus>('GET', '/api/connectors/mijia'),
    loginMijia: (revision: number | null) => req<MijiaStatus>('POST', '/api/connectors/mijia/login', { revision }),
    selectMijia,
    disconnectMijia: (revision: number | null) => req<MijiaStatus>('DELETE', '/api/connectors/mijia', { revision }),

    // Google Workspace
    getGoogleStatus: () => req<GoogleStatusResponse>('GET', '/api/google/status'),
    configureGoogle: (body: GoogleConfigureRequest) =>
      req<GoogleStatusResponse>('POST', '/api/google/configure', body),
    authorizeGoogle: (body: GoogleAuthorizeRequest) =>
      req<GoogleAuthorizeResponse>('POST', '/api/google/authorize', body),
    getGoogleFlow: (body: GoogleFlowRequest) =>
      req<GoogleFlowResponse>('POST', '/api/google/flow', body),
    cancelGoogleFlow: (body: GoogleCancelRequest) =>
      req<{ ok?: boolean; phase?: string }>('POST', '/api/google/cancel', body),
    checkGoogleAccount: (body: GoogleCheckRequest) =>
      req<GoogleCheckResponse>('POST', '/api/google/check', body),
    removeGoogleAccount: (body: GoogleRemoveRequest) =>
      req<GoogleRemoveResponse>('POST', '/api/google/remove', body),
    listGoogleRules: (params?: { deviceId?: string; botId?: string }) => {
      const query = new URLSearchParams();
      if (params?.deviceId) query.set('deviceId', params.deviceId);
      if (params?.botId) query.set('botId', params.botId);
      const qs = query.toString();
      return req<GoogleRulesListResponse>('GET', `/api/google/rules${qs ? `?${qs}` : ''}`);
    },
    saveGoogleRule: (body: GoogleRule) =>
      req<{ rule?: GoogleRule; rules?: GoogleRule[] } | GoogleRule>('POST', '/api/google/rules/save', body),
    removeGoogleRule: (body: GoogleRuleRemoveRequest) =>
      req<{ removed?: boolean; ok?: boolean } | void>('POST', '/api/google/rules/remove', body),
    getGoogleAssistant: () => req<GoogleAssistantResponse>('GET', '/api/google/assistant'),
    saveGoogleAssistant: (body: GoogleAssistantSaveRequest) =>
      req<GoogleAssistantResponse>('POST', '/api/google/assistant/save', body),
    setupGoogleAssistant: (body: GoogleAssistantSetupRequest) =>
      req<GoogleAssistantSetupResponse>('POST', '/api/google/assistant/setup', body),
    removeGoogleAssistant: () =>
      req<GoogleAssistantRemoveResponse>('POST', '/api/google/assistant/remove', {}),
    listGoogleAssistantEvents: (limit?: number) => {
      const qs =
        typeof limit === 'number' && Number.isFinite(limit) && limit > 0
          ? `?limit=${Math.round(limit)}`
          : '';
      return req<GoogleAssistantEventsResponse>('GET', `/api/google/assistant/events${qs}`);
    },

    // Webhooks
    listWebhooks: () => req<{ items: WebhookRoute[] }>('GET', '/api/webhooks'),
    createWebhook: (body: CreateWebhookRequest) => req<WebhookTokenReceipt>('POST', '/api/webhooks', body),
    updateWebhook: (routeId: string, body: UpdateWebhookRequest) =>
      req<WebhookRoute>('PUT', `/api/webhooks/${enc(routeId)}`, body),
    rotateWebhookToken: (routeId: string) =>
      req<WebhookTokenReceipt>('POST', `/api/webhooks/${enc(routeId)}/rotate-token`, {}),
    deleteWebhook: (routeId: string) => req<void>('DELETE', `/api/webhooks/${enc(routeId)}`),
    listWebhookEvents: (routeId: string) => req<{ items: WebhookEvent[] }>('GET', `/api/webhooks/${enc(routeId)}/events`),

    // Client Releases
    listClientReleases: () => req<ClientReleaseListResponse>('GET', '/api/client-releases'),
    createClientRelease: (metadata: ClientReleaseMetadata, artifact: File) => {
      const body = new FormData();
      body.append('metadata', JSON.stringify(metadata));
      body.append('artifact', artifact);
      return req<ClientReleaseRecord>('POST', '/api/client-releases', body);
    },
    publishClientRelease: (releaseId: string, body: ClientReleasePublishRequest) =>
      req<ClientReleaseRecord>('POST', `/api/client-releases/${enc(releaseId)}/publish`, body),
  };
}

export type CenterApi = ReturnType<typeof createCenterApi>;

export { t as centerText };
export type { SetupStatus, SetupRequest };
