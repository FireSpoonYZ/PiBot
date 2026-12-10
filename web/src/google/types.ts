// Shared Google Workspace & Bot Browser UI contracts for PiBot chat cards and capability views.
// Aligned with center-server/google-workspace/* and the Host presentation protocol.
import type { DesktopIdentity, DesktopPanelApi } from '../../../desktop/web/src/types';
import type {
  GoogleService as GoogleServiceKey,
  GoogleServiceChoice,
  GoogleServiceReadinessState,
} from '../../../center-contract/google-workspace.js';

export type { GoogleServiceChoice, GoogleServiceKey, GoogleServiceReadinessState };
export type {
  GoogleAssistantBaseOptions,
  GoogleAssistantConfig,
  GoogleAssistantCreateBotInput,
  GoogleAssistantCreatedBot,
  GoogleAssistantEventItem,
  GoogleAssistantEventsResponse,
  GoogleAssistantLastDelivery,
  GoogleAssistantMode,
  GoogleAssistantRemoveResponse,
  GoogleAssistantResponse,
  GoogleAssistantRuntime,
  GoogleAssistantSaveRequest,
  GoogleAssistantSetupRequest,
  GoogleAssistantSetupResponse,
  GoogleRule as GoogleRuleDto,
  GoogleRuleSource,
} from '../center-admin/types';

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
