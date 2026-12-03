// Shared Google Workspace & Bot Browser UI contracts for PiBot chat cards and capability views.
// Aligned with center-server/google-workspace/* and the Host presentation protocol.
import type { DesktopIdentity, DesktopPanelApi } from '../../../desktop/web/src/types';
import type {
  GoogleRule as GoogleRuleDto,
  GoogleRuleSource,
  GoogleServiceChoice,
} from '../center-admin/types';
export type { GoogleRuleDto, GoogleRuleSource, GoogleServiceChoice };


export type GoogleServiceKey = 'gmail' | 'calendar' | 'drive' | 'docs' | 'sheets' | 'contacts';

export type GoogleServiceReadinessState =
  | 'ready'
  | 'needs-permission'
  | 'api-disabled'
  | 'blocked-by-admin'
  | 'invalid-client'
  | 'error';

export interface GoogleServiceReadiness {
  service: GoogleServiceKey;
  state: GoogleServiceReadinessState;
  detail?: string;
  enableUrl?: string;
}

export interface GoogleAccountView {
  id: string;
  email: string;
  status: 'connected' | 'reconnect';
  choices: GoogleServiceChoice[];
  services: GoogleServiceReadiness[];
}

export interface GoogleClientStatus {
  configured: boolean;
  clientId?: string;
  projectId?: string;
  redirectUri?: string;
  status?: 'unconfigured' | 'configured' | 'invalid';
  savedAt?: string | number;
  invalid?: boolean;
  error?: string;
}

export interface GoogleStatusSnapshot {
  client: GoogleClientStatus;
  accounts: GoogleAccountView[];
}

export interface GoogleAuthFlowStart {
  flowId: string;
  authorizationUrl: string;
  expiresAt: string | number;
}

export interface GoogleAuthFlowStatus {
  phase: 'pending' | 'connected' | 'failed' | 'cancelled';
  error?: string;
  account?: GoogleAccountView;
}

export type BotBrowserControlCall = (
  input: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export interface GoogleAccountSelectOption {
  id?: string;
  email: string;
  status?: 'connected' | 'reconnect';
}

export interface GoogleAccountSelectPresentation {
  kind: 'google-account-select';
  version: 1;
  installationId?: string;
  requestId?: string;
  conversationId?: number;
  botId?: string;
  actionLabel?: string;
  toolName?: string;
  service?: string;
  reason?: string;
  accounts?: GoogleAccountSelectOption[];
  status?: 'pending' | 'selected' | 'cancelled';
  selectedEmail?: string;
}

export interface GoogleBrowserTakeoverPresentation {
  kind: 'google-browser-takeover';
  version: 1;
  installationId?: string;
  botId?: string;
  pageId?: string;
  phase?: 'bot' | 'taking' | 'human' | 'held' | string;
  reason?: string;
  url?: string;
  step?: string;
  canStreamInteract?: boolean;
}

export interface GoogleReadinessPresentation {
  kind: 'google-readiness';
  version: 1;
  installationId?: string;
  account?: string;
  service?: GoogleServiceKey | GoogleServiceChoice | string;
  state?: GoogleServiceReadinessState | 'unconfigured' | 'disconnected' | 'reconnect' | 'ambiguous-account';
  detail?: string;
  enableUrl?: string;
  accounts?: string[];
}

export type GoogleSetupStep = 'project' | 'apis' | 'auth_platform' | 'client' | 'connect';

export type GoogleSetupStepStatus = 'pending' | 'current' | 'done' | 'skipped' | 'failed';

export interface GoogleSetupPresentation {
  kind: 'google-setup';
  version: 1;
  installationId?: string;
  botId?: string;
  runId?: string;
  state?: 'running' | 'done' | 'cancelled' | 'failed';
  step?: GoogleSetupStep;
  projectId?: string;
  services?: GoogleServiceChoice[];
  replaceClient?: boolean;
}

export interface GoogleSetupDesktopBridge {
  openWindow: (opts: {
    runId: string;
    url: string;
    redirectUri?: string;
    projectId?: string;
    account?: string;
    hostId: string;
    botId: string;
  }) => Promise<{ ok: boolean }>;
  pollWindow: (opts: {
    runId: string;
    watchDownloads?: boolean;
    projectId?: string;
    redirectUri?: string;
  }) => Promise<{
    open: boolean;
    currentUrl?: string;
    signInRefused?: boolean;
    downloadedClientFile?: string;
  }>;
  closeWindow: (opts: { runId: string }) => Promise<void>;
}

export interface GoogleSetupRunView {
  id: string;
  botId?: string;
  state: 'running' | 'done' | 'cancelled' | 'failed';
  step?: GoogleSetupStep | null;
  steps?: Partial<Record<GoogleSetupStep, GoogleSetupStepStatus | string>>;
  services?: GoogleServiceChoice[];
  projectId?: string | null;
  account?: string | null;
  replaceClient?: boolean;
  signInRefused?: boolean;
  keyMissed?: boolean | string | null;
  baselineClientSavedAt?: string | number | null;
  startedAt?: string | number;
  updatedAt?: string | number;
  revision?: number;
}

export interface GoogleSetupCenterStatus {
  reachable: boolean;
  client: GoogleClientStatus;
  accounts: GoogleAccountView[];
}

export interface GoogleSetupStepUrls {
  project?: string;
  apis?: string;
  auth_platform?: string;
  audience?: string;
  client?: string;
}

export interface GoogleSetupBrandingLinks {
  origin: string;
  isHttps: boolean;
  homePage: string;
  privacyPolicy: string;
  authorizedDomain: string;
  redirectUri: string;
}

export interface GoogleSetupControlStatus {
  run: GoogleSetupRunView | null;
  center: GoogleSetupCenterStatus;
  stepUrls: GoogleSetupStepUrls;
  brandingLinks: GoogleSetupBrandingLinks | null;
}

export type GoogleSetupControlInput =
  | { action: 'status' }
  | { action: 'start'; services?: GoogleServiceChoice[]; replaceClient?: boolean; account?: string }
  | { action: 'syncConsole'; runId: string; url: string }
  | {
      action: 'advance';
      runId: string;
      step: GoogleSetupStep;
      projectId?: string;
      services?: GoogleServiceChoice[];
      keyMissedReason?: string;
    }
  | { action: 'cancel'; runId?: string };

export type GoogleSetupControlCall = (
  input: GoogleSetupControlInput,
) => Promise<GoogleSetupControlStatus>;

export type GoogleToolPresentation =
  | GoogleSetupPresentation
  | GoogleAccountSelectPresentation
  | GoogleBrowserTakeoverPresentation
  | GoogleReadinessPresentation;

/** Shared host/center context injected into chat tool cards (desktop + mobile). */
export interface GoogleChatCardContext {
  api?: DesktopPanelApi | null;
  identity?: DesktopIdentity | null;
  botId?: string;
  isLocalAndroid?: boolean;
  setupBridge?: GoogleSetupDesktopBridge | null;
  onOpenBrowser?: () => void;
  onOpenCapabilities?: () => void;
  onOpenCenterAdmin?: () => void;
  onSelectGoogleAccount?: (selection: {
    email: string;
    requestId?: string;
    installationId?: string;
    conversationId?: number;
    cancelled?: boolean;
  }) => Promise<unknown>;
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

export interface GoogleBotSyncDevice {
  deviceId: string;
  name: string;
  online: boolean;
  platform?: string;
}

export interface GoogleBotSyncBot {
  deviceId: string;
  botId: string;
  name: string;
  isPrimary?: boolean;
  archivedAt?: string | null;
  online?: boolean;
}

export interface GoogleBotSyncSnapshot {
  devices: GoogleBotSyncDevice[];
  bots: GoogleBotSyncBot[];
}
