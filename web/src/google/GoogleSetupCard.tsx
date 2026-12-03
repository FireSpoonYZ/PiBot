// Cross-platform AI-guided Google Workspace setup card rendered inside ToolPresentationCard.
// Reused by both Desktop (with optional private Tauri setup window bridge) and Android/Mobile/Web.
// Security invariants:
// - Client secrets and downloaded client JSON files are NEVER stored in React state, logs, or chat.
// - Completion of client import and OAuth sign-in is verified authoritatively via Host/Center control.
// - When setupBridge is absent (Android WebView / mobile / remote web) or Google refuses embedded
//   sign-in, the user can complete every step via external browser links + Copy Redirect URI +
//   GoogleClientConfigForm + GoogleSignInFlow.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Globe,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import {
  googleEnableApisUrl,
  googleOAuthClientsUrl,
} from '../../../center-contract/google-workspace.js';
import {
  canonicalChoices,
  GOOGLE_CLOUD_AUTH_OVERVIEW_URL,
  GOOGLE_CLOUD_CREATE_PROJECT_URL,
  GOOGLE_SERVICE_CHOICES,
  googleChoiceShortLabel,
  googleInvalidClientGuidance,
} from '../center-admin/googleHelpers';
import { openExternalUrl } from '../center-admin/openExternalUrl';
import { copyToClipboard } from '../center-admin/primitives';
import type { GoogleConfigureRequest, GoogleStatusResponse } from '../center-admin/types';
import { ActionSlip, InlineBanner, type ActionSlipTone } from '../components/ui';
import { useText } from '../ui';
import {
  classifyGoogleError,
  configureGoogleClient,
  createGoogleSetupControlRequest,
} from './googleClient';
import { googleReadinessFace, googleReadinessRows } from './googleCopy';
import { GoogleClientConfigForm } from './GoogleClientConfigForm';
import { GoogleSignInFlow } from './GoogleSignInFlow';
import type {
  GoogleAccountView,
  GoogleChatCardContext,
  GoogleServiceChoice,
  GoogleSetupControlStatus,
  GoogleSetupPresentation,
  GoogleSetupStep,
  GoogleSetupStepUrls,
} from './types';
import './google-ui.css';

const POLL_INTERVAL_MS = 1200;
const GOOGLE_PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,61}[a-z0-9]$/;
const DOC_POS_FOLLOWING = typeof Node !== 'undefined' ? Node.DOCUMENT_POSITION_FOLLOWING : 4;

interface MountedSetupCardEntry {
  instanceId: number;
  getNode: () => HTMLElement | null;
  notify: () => void;
}

let nextSetupCardInstanceId = 1;
const mountedRunningSetupCards = new Map<string, Set<MountedSetupCardEntry>>();

function resolveNewestSetupCardId(key: string): number | null {
  const entries = mountedRunningSetupCards.get(key);
  if (!entries || entries.size === 0) return null;
  let winner: MountedSetupCardEntry | null = null;
  let winnerNode: HTMLElement | null = null;
  for (const entry of entries) {
    const node = entry.getNode();
    if (!winner) {
      winner = entry;
      winnerNode = node;
      continue;
    }
    if (winnerNode && node && winnerNode !== node) {
      if ((winnerNode.compareDocumentPosition(node) & DOC_POS_FOLLOWING) !== 0) {
        winner = entry;
        winnerNode = node;
      }
    } else if (!winnerNode && node) {
      winner = entry;
      winnerNode = node;
    } else if (!winnerNode && !node && entry.instanceId > winner.instanceId) {
      winner = entry;
    }
  }
  return winner?.instanceId ?? null;
}

function notifySetupCardGroup(key: string): void {
  const entries = mountedRunningSetupCards.get(key);
  if (!entries) return;
  for (const entry of entries) {
    entry.notify();
  }
}

function validProjectId(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return GOOGLE_PROJECT_ID_RE.test(trimmed) ? trimmed : undefined;
}

export interface GoogleSetupCardProps {
  presentation: GoogleSetupPresentation;
  active: boolean;
  disabled?: boolean;
  googleContext?: GoogleChatCardContext;
}

function withProjectParam(rawUrl: string, projectId: string | undefined): string {
  if (!projectId) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.searchParams.get('project')) {
      parsed.searchParams.set('project', projectId);
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function resolveStepUrl(
  step: GoogleSetupStep,
  stepUrls: GoogleSetupStepUrls | undefined,
  projectId?: string,
): string {
  switch (step) {
    case 'project':
      return stepUrls?.project || GOOGLE_CLOUD_CREATE_PROJECT_URL;
    case 'apis':
      return withProjectParam(
        stepUrls?.apis || googleEnableApisUrl(GOOGLE_SERVICE_CHOICES, projectId),
        projectId,
      );
    case 'auth_platform':
      return withProjectParam(
        stepUrls?.auth_platform || GOOGLE_CLOUD_AUTH_OVERVIEW_URL,
        projectId,
      );
    case 'client':
    case 'connect':
      return withProjectParam(
        stepUrls?.client || googleOAuthClientsUrl(projectId),
        projectId,
      );
  }
}

function urlPathname(rawUrl: string | undefined): string {
  if (!rawUrl) return '';
  try {
    return new URL(rawUrl).pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function initialChoicesOf(services?: GoogleServiceChoice[]): GoogleServiceChoice[] {
  const normalized = canonicalChoices(services ?? []);
  return normalized.length > 0 ? normalized : ['gmail', 'calendar'];
}

export function GoogleSetupCard({
  presentation,
  active,
  disabled = false,
  googleContext,
}: GoogleSetupCardProps) {
  const t = useText();
  const idPrefix = useId();
  const cardRef = useRef<HTMLElement | null>(null);
  const [instanceId] = useState<number>(() => nextSetupCardInstanceId++);
  const mountedRef = useRef(true);
  const pollInFlightRef = useRef(false);
  const importingRef = useRef(false);
  const lastSyncedUrlRef = useRef('');
  const refusedSwitchedRef = useRef(false);
  const userEditedServicesRef = useRef(false);
  const copiedTimerRef = useRef<number | null>(null);

  const [isNewestRunningCardForBot, setIsNewestRunningCardForBot] = useState(false);
  const [liveStatus, setLiveStatus] = useState<GoogleSetupControlStatus | null>(null);
  const [activeRunIdOverride, setActiveRunIdOverride] = useState<string | null>(null);
  const [selectedServices, setSelectedServices] = useState<GoogleServiceChoice[]>(() =>
    initialChoicesOf(presentation.services),
  );
  const [manualProjectId, setManualProjectId] = useState<string>(() => presentation.projectId ?? '');
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [windowOpen, setWindowOpen] = useState(false);
  const [watchDownloads, setWatchDownloads] = useState(false);
  const [localSignInRefused, setLocalSignInRefused] = useState(false);
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const api = googleContext?.api ?? null;
  const identity = googleContext?.identity ?? null;
  const botId = presentation.botId || googleContext?.botId || '';
  const setupBridge = googleContext?.setupBridge ?? null;
  const hasDesktopBridge = Boolean(setupBridge);
  const hostId = identity?.targetDeviceId ?? '';

  const controlCall = useMemo(
    () => (api && identity && botId ? createGoogleSetupControlRequest(api, identity, botId) : null),
    [api, identity, botId],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const targetRunId = activeRunIdOverride || presentation.runId || '';
  const liveRunMatches = Boolean(
    liveStatus?.run && (!targetRunId || liveStatus.run.id === targetRunId),
  );
  const activeRun = liveRunMatches ? liveStatus!.run : null;
  const runId = activeRun?.id || targetRunId;
  const superseded = Boolean(
    targetRunId && liveStatus?.run && liveStatus.run.id !== targetRunId,
  );

  const resolvedState: 'running' | 'done' | 'cancelled' | 'failed' = superseded
    ? 'cancelled'
    : (activeRun?.state ?? presentation.state ?? 'running');
  const resolvedStep: GoogleSetupStep =
    activeRun?.step ?? presentation.step ?? 'project';
  const trimmedManualProjectId = manualProjectId.trim();
  const manualProjectIdInvalid =
    trimmedManualProjectId.length > 0 && !GOOGLE_PROJECT_ID_RE.test(trimmedManualProjectId);
  const resolvedProjectId =
    validProjectId(activeRun?.projectId) ||
    validProjectId(liveStatus?.center?.client?.projectId) ||
    validProjectId(presentation.projectId) ||
    validProjectId(trimmedManualProjectId);
  const resolvedAccount = activeRun?.account || undefined;

  const centerClient = liveStatus?.center?.client;
  const centerAccounts = liveStatus?.center?.accounts ?? [];
  const redirectUri =
    centerClient?.redirectUri?.startsWith('https://')
      ? centerClient.redirectUri
      : liveStatus?.brandingLinks?.redirectUri?.startsWith('https://')
        ? liveStatus.brandingLinks.redirectUri
        : '';

  const hasInvalidClientService = centerAccounts.some(acc =>
    (acc.services ?? []).some(service => service.state === 'invalid-client'),
  );
  const clientInvalid = Boolean(
    centerClient?.invalid ||
      centerClient?.status === 'invalid' ||
      activeRun?.replaceClient ||
      presentation.replaceClient ||
      hasInvalidClientService,
  );
  const signInRefused = Boolean(localSignInRefused || activeRun?.signInRefused);

  const registryKey = botId ? `${hostId}::${botId}` : '';
  const isCandidateRunningCard = Boolean(registryKey && presentation.state === 'running');

  useEffect(() => {
    if (!isCandidateRunningCard || !registryKey) {
      setIsNewestRunningCardForBot(false);
      return;
    }
    const sync = () => {
      if (!mountedRef.current) return;
      setIsNewestRunningCardForBot(resolveNewestSetupCardId(registryKey) === instanceId);
    };
    const entry: MountedSetupCardEntry = {
      instanceId,
      getNode: () => cardRef.current,
      notify: sync,
    };
    let group = mountedRunningSetupCards.get(registryKey);
    if (!group) {
      group = new Set();
      mountedRunningSetupCards.set(registryKey, group);
    }
    group.add(entry);
    notifySetupCardGroup(registryKey);
    return () => {
      const currentGroup = mountedRunningSetupCards.get(registryKey);
      if (currentGroup) {
        currentGroup.delete(entry);
        if (currentGroup.size === 0) {
          mountedRunningSetupCards.delete(registryKey);
        } else {
          notifySetupCardGroup(registryKey);
        }
      }
    };
  }, [isCandidateRunningCard, registryKey, instanceId]);

  const canInteract = Boolean(
    !disabled &&
      !superseded &&
      resolvedState === 'running' &&
      (active || (isNewestRunningCardForBot && liveRunMatches)),
  );
  const isStep1 =
    resolvedStep === 'project' || resolvedStep === 'apis' || resolvedStep === 'auth_platform';
  const isStep2 = resolvedStep === 'client';
  const isStep3 = resolvedStep === 'connect';

  const stepUrls = liveStatus?.stepUrls;
  const brandingLinks = liveStatus?.brandingLinks ?? null;

  // Keep refs fresh for polling callbacks without restarting intervals needlessly.
  const latestRef = useRef({
    resolvedStep,
    resolvedProjectId,
    resolvedAccount,
    redirectUri,
    selectedServices,
    stepUrls,
    signInRefused,
    windowOpen,
    watchDownloads,
  });
  latestRef.current = {
    resolvedStep,
    resolvedProjectId,
    resolvedAccount,
    redirectUri,
    selectedServices,
    stepUrls,
    signInRefused,
    windowOpen,
    watchDownloads,
  };

  // Sync service chips from live Host run unless the owner has already customized them locally.
  useEffect(() => {
    const serverServices = activeRun?.services;
    if (!userEditedServicesRef.current && serverServices && serverServices.length > 0) {
      setSelectedServices(initialChoicesOf(serverServices));
    }
  }, [activeRun?.services]);

  // Close desktop setup window automatically once run reaches connect or terminal state.
  useEffect(() => {
    if (!setupBridge || !runId) return;
    if (resolvedState !== 'running' || isStep3) {
      if (windowOpen) {
        setWindowOpen(false);
        void setupBridge.closeWindow({ runId }).catch(() => {});
      }
      if (watchDownloads) setWatchDownloads(false);
    }
  }, [setupBridge, runId, resolvedState, isStep3, windowOpen, watchDownloads]);

  const refreshStatus = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!controlCall) return null;
      if (!opts?.silent) setLoadingStatus(true);
      try {
        const next = await controlCall({ action: 'status' });
        if (!mountedRef.current) return null;
        setLiveStatus(next);
        if (next.run?.signInRefused) setLocalSignInRefused(true);
        return next;
      } catch (cause) {
        if (!mountedRef.current) return null;
        if (!opts?.silent) {
          const info = classifyGoogleError(cause);
          if (!info.offline && !info.unavailable) {
            setError(info.message);
          }
        }
        return null;
      } finally {
        if (mountedRef.current && !opts?.silent) setLoadingStatus(false);
      }
    },
    [controlCall],
  );

  // Fetch authoritative Host/Center state on mount and window return while active or newest running card.
  const shouldFetchStatus = Boolean(
    !disabled && controlCall && resolvedState === 'running' && (active || isNewestRunningCardForBot),
  );
  useEffect(() => {
    if (!shouldFetchStatus) return;
    void refreshStatus();
    const onReturn = () => {
      if (document.visibilityState === 'visible') {
        void refreshStatus({ silent: true });
      }
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [shouldFetchStatus, refreshStatus]);

  const handleCopy = useCallback(async (key: string, value: string) => {
    if (!value) return;
    const ok = await copyToClipboard(value);
    if (!mountedRef.current) return;
    if (ok) {
      setCopiedKey(key);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        if (mountedRef.current) setCopiedKey(prev => (prev === key ? null : prev));
      }, 1800);
    } else {
      setError(t('无法复制到剪贴板，请手动选中复制。', 'Could not copy to clipboard. Please copy manually.'));
    }
  }, [t]);

  const handleAutoImportClient = useCallback(
    async (downloadedClientFile: string) => {
      if (importingRef.current || !api || !identity) return;
      importingRef.current = true;
      setBusyAction('import');
      setError('');
      setNotice(t('已检测到下载的客户端 JSON，正在加密导入 Center…', 'Detected downloaded client JSON. Importing encrypted credentials into Center…'));
      try {
        await configureGoogleClient(api, identity, {
          clientFile: downloadedClientFile,
          ...(latestRef.current.resolvedProjectId
            ? { projectId: latestRef.current.resolvedProjectId }
            : {}),
        });
        if (!mountedRef.current) return;
        if (setupBridge && runId) {
          await setupBridge.closeWindow({ runId }).catch(() => {});
        }
        if (!mountedRef.current) return;
        setWindowOpen(false);
        setWatchDownloads(false);
        if (controlCall && runId) {
          const next = await controlCall({
            action: 'advance',
            runId,
            step: 'client',
            ...(latestRef.current.resolvedProjectId
              ? { projectId: latestRef.current.resolvedProjectId }
              : {}),
            services: latestRef.current.selectedServices,
          });
          if (mountedRef.current) setLiveStatus(next);
        }
        if (mountedRef.current) {
          setNotice(t('已自动导入 Web OAuth 客户端凭据，现在请在系统浏览器完成 Google 账号授权。', 'Web OAuth client credentials imported automatically. Complete Google sign-in in your system browser next.'));
        }
      } catch {
        // Never echo raw JSON or server payloads containing credential hints.
        if (mountedRef.current) {
          setNotice('');
          setFallbackOpen(true);
          setError(t('自动导入客户端凭据失败。请核对创建的是 Web application 客户端且已加入中心回调地址，或在下方手动上传 JSON。', 'Automatic credential import failed. Verify the client is a Web application with the Center redirect URI, or upload the JSON manually below.'));
        }
      } finally {
        importingRef.current = false;
        if (mountedRef.current) setBusyAction(null);
      }
    },
    [api, identity, setupBridge, runId, controlCall, t],
  );

  // Desktop setup window & Downloads polling loop (every 1.2s while open or watching downloads).
  const shouldPollDesktop = Boolean(
    canInteract &&
      setupBridge &&
      runId &&
      !isStep3 &&
      (windowOpen || watchDownloads || (isStep2 && signInRefused)),
  );

  useEffect(() => {
    if (!shouldPollDesktop || !setupBridge || !runId) return;
    let stopped = false;
    let timer: number | null = null;

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const schedule = () => {
      if (stopped || !mountedRef.current) return;
      clearTimer();
      timer = window.setTimeout(() => void tick(), POLL_INTERVAL_MS);
    };

    const tick = async () => {
      if (stopped || !mountedRef.current || pollInFlightRef.current || importingRef.current) return;
      clearTimer();
      pollInFlightRef.current = true;
      try {
        const snap = latestRef.current;
        const shouldWatch = Boolean(
          snap.watchDownloads || snap.resolvedStep === 'client' || snap.signInRefused,
        );
        const polled = await setupBridge.pollWindow({
          runId,
          watchDownloads: shouldWatch,
          ...(snap.resolvedProjectId ? { projectId: snap.resolvedProjectId } : {}),
          ...(snap.redirectUri ? { redirectUri: snap.redirectUri } : {}),
        });
        if (stopped || !mountedRef.current) return;

        setWindowOpen(Boolean(polled.open));

        if (polled.downloadedClientFile) {
          await handleAutoImportClient(polled.downloadedClientFile);
          return;
        }

        if (polled.signInRefused) {
          setLocalSignInRefused(true);
          setWatchDownloads(true);
          if (!refusedSwitchedRef.current) {
            refusedSwitchedRef.current = true;
            void setupBridge.closeWindow({ runId }).catch(() => {});
            setWindowOpen(false);
            const fallbackUrl = resolveStepUrl(
              snap.resolvedStep,
              snap.stepUrls,
              snap.resolvedProjectId,
            );
            setNotice(t('Google 拒绝在内置窗口中登录，已切换至系统浏览器继续；下载 client_secret JSON 后仍会自动导入 Center。', 'Google blocked embedded sign-in. Switched to your system browser — downloading client_secret JSON will still auto-import into Center.'));
            void openExternalUrl(fallbackUrl);
          }
        }

        if (polled.currentUrl && polled.currentUrl !== lastSyncedUrlRef.current && controlCall) {
          lastSyncedUrlRef.current = polled.currentUrl;
          const prevStep = snap.resolvedStep;
          const next = await controlCall({
            action: 'syncConsole',
            runId,
            url: polled.currentUrl,
          });
          if (stopped || !mountedRef.current) return;
          setLiveStatus(next);

          const nextStep = next.run?.step ?? prevStep;
          const nextRefused = Boolean(polled.signInRefused || next.run?.signInRefused);
          if (nextRefused) {
            setLocalSignInRefused(true);
            setWatchDownloads(true);
          }
          if (nextStep === 'client') {
            setWatchDownloads(true);
          }
          if (next.run?.state !== 'running' || nextStep === 'connect') {
            void setupBridge.closeWindow({ runId }).catch(() => {});
            setWindowOpen(false);
            setWatchDownloads(false);
            return;
          }
          if (
            polled.open &&
            !nextRefused &&
            nextStep !== prevStep &&
            (nextStep === 'apis' || nextStep === 'auth_platform' || nextStep === 'client')
          ) {
            const nextProjectId = next.run?.projectId || snap.resolvedProjectId;
            const nextRedirectUri =
              next.center?.client?.redirectUri ||
              next.brandingLinks?.redirectUri ||
              snap.redirectUri;
            const nextUrl = resolveStepUrl(nextStep, next.stepUrls, nextProjectId);
            if (urlPathname(nextUrl) !== urlPathname(polled.currentUrl)) {
              await setupBridge
                .openWindow({
                  runId,
                  url: nextUrl,
                  ...(nextRedirectUri ? { redirectUri: nextRedirectUri } : {}),
                  ...(nextProjectId ? { projectId: nextProjectId } : {}),
                  ...(next.run?.account || snap.resolvedAccount
                    ? { account: next.run?.account || snap.resolvedAccount }
                    : {}),
                  hostId,
                  botId,
                })
                .catch(() => {});
            }
          }
        }

        if (polled.open || shouldWatch) {
          schedule();
        }
      } catch {
        if (!stopped && mountedRef.current) {
          schedule();
        }
      } finally {
        pollInFlightRef.current = false;
      }
    };

    const onReturn = () => {
      if (document.visibilityState === 'visible') void tick();
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);

    schedule();
    return () => {
      stopped = true;
      clearTimer();
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [shouldPollDesktop, setupBridge, runId, controlCall, hostId, botId, handleAutoImportClient, t]);

  const handleToggleService = (choice: GoogleServiceChoice) => {
    if (!canInteract || busyAction !== null) return;
    userEditedServicesRef.current = true;
    setSelectedServices(prev => {
      if (prev.includes(choice)) {
        if (prev.length <= 1) return prev;
        return prev.filter(item => item !== choice);
      }
      return canonicalChoices([...prev, choice]);
    });
  };

  const handleOpenStepPage = async (
    targetStep: GoogleSetupStep = resolvedStep,
    forceExternal = false,
  ) => {
    if (!canInteract) return;
    const url = resolveStepUrl(targetStep, stepUrls, resolvedProjectId);
    setError('');
    if (forceExternal || !setupBridge || signInRefused || !runId) {
      if (setupBridge && runId && (targetStep === 'client' || signInRefused || forceExternal)) {
        setWatchDownloads(true);
      }
      await openExternalUrl(url);
      return;
    }
    setBusyAction('open');
    try {
      await setupBridge.openWindow({
        runId,
        url,
        ...(redirectUri ? { redirectUri } : {}),
        ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
        ...(resolvedAccount ? { account: resolvedAccount } : {}),
        hostId,
        botId,
      });
      if (!mountedRef.current) return;
      setWindowOpen(true);
      if (targetStep === 'client') {
        setWatchDownloads(true);
      }
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(classifyGoogleError(cause).message);
      setFallbackOpen(true);
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleAdvanceStep = async (
    stepToAdvance: GoogleSetupStep,
    opts?: { openNextPage?: boolean },
  ) => {
    if (!canInteract || !controlCall || !runId || busyAction !== null) return;
    setBusyAction('advance');
    setError('');
    setNotice('');
    try {
      const next = await controlCall({
        action: 'advance',
        runId,
        step: stepToAdvance,
        ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
        services: selectedServices,
      });
      if (!mountedRef.current) return;
      setLiveStatus(next);
      const nextStep = next.run?.step;
      if (nextStep === 'client' && setupBridge) {
        setWatchDownloads(true);
      }
      if (
        opts?.openNextPage &&
        next.run?.state === 'running' &&
        nextStep &&
        nextStep !== 'connect'
      ) {
        const nextProject = next.run.projectId || resolvedProjectId;
        const nextRedirect =
          next.center?.client?.redirectUri || next.brandingLinks?.redirectUri || redirectUri;
        const nextUrl = resolveStepUrl(nextStep, next.stepUrls, nextProject);
        if (setupBridge && !signInRefused && !next.run.signInRefused) {
          await setupBridge
            .openWindow({
              runId,
              url: nextUrl,
              ...(nextRedirect ? { redirectUri: nextRedirect } : {}),
              ...(nextProject ? { projectId: nextProject } : {}),
              ...(next.run.account ? { account: next.run.account } : {}),
              hostId,
              botId,
            })
            .then(() => {
              if (mountedRef.current) setWindowOpen(true);
            })
            .catch(() => {});
        } else {
          if (setupBridge && nextStep === 'client') setWatchDownloads(true);
          void openExternalUrl(nextUrl);
        }
      }
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(classifyGoogleError(cause).message);
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleManualClientSaved = async (_status: GoogleStatusResponse) => {
    if (!mountedRef.current) return;
    if (setupBridge && runId) {
      await setupBridge.closeWindow({ runId }).catch(() => {});
    }
    if (!mountedRef.current) return;
    setWindowOpen(false);
    setWatchDownloads(false);
    setError('');
    if (controlCall && runId) {
      setBusyAction('advance');
      try {
        const next = await controlCall({
          action: 'advance',
          runId,
          step: 'client',
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          services: selectedServices,
        });
        if (mountedRef.current) {
          setLiveStatus(next);
          setNotice(t('客户端凭据已加密保存到 Center，下一步在系统浏览器完成 Google 账号授权。', 'Client credentials saved to Center. Complete Google account sign-in in your system browser next.'));
        }
      } catch (cause) {
        if (mountedRef.current) setError(classifyGoogleError(cause).message);
      } finally {
        if (mountedRef.current) setBusyAction(null);
      }
    } else {
      setNotice(t('客户端凭据已保存。', 'Client credentials saved.'));
    }
  };

  const handleSignInCompleted = async (account?: GoogleAccountView) => {
    if (!mountedRef.current) return;
    setError('');
    const authorizedChoices = account?.choices?.length ? canonicalChoices(account.choices) : [];
    const servicesToAdvance = authorizedChoices.length > 0 ? authorizedChoices : selectedServices;
    if (authorizedChoices.length > 0) {
      setSelectedServices(authorizedChoices);
    }
    if (!controlCall || !runId) {
      setNotice(t('Google 账号授权已完成。', 'Google account authorization completed.'));
      return;
    }
    setBusyAction('advance');
    try {
      const next = await controlCall({
        action: 'advance',
        runId,
        step: 'connect',
        services: servicesToAdvance,
      });
      if (!mountedRef.current) return;
      setLiveStatus(next);
      if (next.run?.state === 'done') {
        setNotice(t('Google Workspace 配置完成，已通知 Bot 核验服务就绪状态。', 'Google Workspace setup is complete. Notified the Bot to verify readiness.'));
      }
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(classifyGoogleError(cause).message);
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleCancel = async () => {
    if (!canInteract || !controlCall || busyAction !== null) return;
    setBusyAction('cancel');
    setError('');
    try {
      if (setupBridge && runId) {
        await setupBridge.closeWindow({ runId }).catch(() => {});
      }
      const next = await controlCall({
        action: 'cancel',
        ...(runId ? { runId } : {}),
      });
      if (!mountedRef.current) return;
      setWindowOpen(false);
      setWatchDownloads(false);
      setLiveStatus(next);
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(classifyGoogleError(cause).message);
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleReplaceInvalidClient = async () => {
    if (!controlCall || !canInteract || busyAction !== null) return;
    setBusyAction('start');
    setError('');
    setNotice('');
    try {
      const next = await controlCall({
        action: 'start',
        replaceClient: true,
        services: selectedServices,
        ...(resolvedAccount ? { account: resolvedAccount } : {}),
      });
      if (!mountedRef.current) return;
      if (next.run?.id) setActiveRunIdOverride(next.run.id);
      setLiveStatus(next);
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(classifyGoogleError(cause).message);
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const configureAdapter = useMemo(() => {
    if (!api || !identity) return null;
    return async (input: GoogleConfigureRequest): Promise<GoogleStatusResponse> => {
      const snap = await configureGoogleClient(api, identity, {
        ...input,
        ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      });
      return snap as unknown as GoogleStatusResponse;
    };
  }, [api, identity, resolvedProjectId]);

  // 3-confirmation milestone states
  const milestone1State: 'done' | 'current' | 'pending' =
    resolvedState === 'done' || isStep2 || isStep3
      ? 'done'
      : isStep1 && resolvedState === 'running'
        ? 'current'
        : 'pending';
  const milestone2State: 'done' | 'current' | 'pending' =
    resolvedState === 'done' || isStep3
      ? 'done'
      : isStep2 && resolvedState === 'running'
        ? 'current'
        : 'pending';
  const milestone3State: 'done' | 'current' | 'pending' =
    resolvedState === 'done'
      ? 'done'
      : isStep3 && resolvedState === 'running'
        ? 'current'
        : 'pending';

  const statusText = superseded
    ? t('已由新向导替代', 'Superseded')
    : resolvedState === 'done'
      ? t('配置完成', 'Completed')
      : resolvedState === 'cancelled'
        ? t('已取消', 'Cancelled')
        : resolvedState === 'failed'
          ? t('配置未完成', 'Failed')
          : !canInteract
            ? t('历史记录（只读）', 'Read-only')
            : isStep1
              ? t('第 1/3 步 · 准备项目与 API', 'Step 1/3 · Project & APIs')
              : isStep2
                ? t('第 2/3 步 · 创建并导入客户端', 'Step 2/3 · OAuth Client')
                : t('第 3/3 步 · 系统浏览器授权', 'Step 3/3 · Sign-In');

  const slipTone: ActionSlipTone =
    resolvedState === 'done'
      ? 'live'
      : resolvedState === 'failed' || (canInteract && clientInvalid)
        ? 'attention'
        : canInteract
          ? 'info'
          : 'neutral';

  const step1SubLabel =
    resolvedStep === 'project'
      ? t('1.1 登录并创建/选择 Google Cloud 项目', '1.1 Sign in and create or select a Google Cloud project')
      : resolvedStep === 'apis'
        ? t('1.2 启用全部 Workspace MCP API 与 People API', '1.2 Enable Workspace MCP APIs and People API')
        : t('1.3 完成 Google Auth Platform 应用信息与受众设置', '1.3 Complete Google Auth Platform branding and audience');

  const step1PrimaryCta =
    resolvedStep === 'project'
      ? hasDesktopBridge && !signInRefused
        ? t('打开 Google Cloud（登录/选项目）', 'Open Google Cloud (Sign in / Project)')
        : t('在系统浏览器创建/选择项目', 'Open Project setup in browser')
      : resolvedStep === 'apis'
        ? hasDesktopBridge && !signInRefused
          ? t('打开 MCP API 批量启用页', 'Open MCP API batch enable page')
          : t('在系统浏览器启用 MCP API', 'Enable MCP APIs in browser')
        : hasDesktopBridge && !signInRefused
          ? t('打开 Google Auth Platform', 'Open Google Auth Platform')
          : t('在系统浏览器配置 Auth Platform', 'Open Auth Platform in browser');

  const renderRedirectUriRow = () =>
    redirectUri ? (
      <div className="gws-uri-row">
        <div className="gws-uri-text">
          <span className="gws-label-xs">{t('Authorized redirect URI（中心回调地址）', 'Authorized redirect URI (Center callback)')}</span>
          <code className="gws-code">{redirectUri}</code>
        </div>
        <button
          type="button"
          className="gws-btn is-sm"
          onClick={() => void handleCopy('redirectUri', redirectUri)}
        >
          {copiedKey === 'redirectUri' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          <span>{copiedKey === 'redirectUri' ? t('已复制', 'Copied') : t('复制回调地址', 'Copy redirect URI')}</span>
        </button>
      </div>
    ) : (
      <InlineBanner
        tone="attention"
        compact
        title={t('尚未读取到 Center 的 HTTPS 回调地址', 'Center HTTPS redirect URI is unavailable')}
        detail={t('请先在 Center 配置公开 HTTPS 地址，然后点击刷新状态。', 'Configure Center’s public HTTPS URL first, then refresh status.')}
        actions={
          googleContext?.onOpenCenterAdmin ? (
            <button type="button" className="gws-link-btn" onClick={googleContext.onOpenCenterAdmin}>
              {t('打开中心管理', 'Open Center Admin')}
            </button>
          ) : undefined
        }
      />
    );

  const renderBrandingCopyRows = () =>
    brandingLinks ? (
      <div className="gws-setup-branding">
        <span className="gws-label-xs">{t('Auth Platform 常用信息（一键复制）', 'Auth Platform quick-copy details')}</span>
        <div className="gws-setup-branding-row">
          <span className="gws-muted">{t('应用主页 / 域名', 'App home / Domain')}:</span>
          <code className="gws-code">{brandingLinks.authorizedDomain}</code>
          <button
            type="button"
            className="gws-btn is-ghost is-xs"
            onClick={() => void handleCopy('domain', brandingLinks.authorizedDomain)}
          >
            {copiedKey === 'domain' ? t('已复制', 'Copied') : t('复制域名', 'Copy domain')}
          </button>
          <button
            type="button"
            className="gws-btn is-ghost is-xs"
            onClick={() => void handleCopy('home', brandingLinks.homePage)}
          >
            {copiedKey === 'home' ? t('已复制', 'Copied') : t('复制主页', 'Copy URL')}
          </button>
        </div>
      </div>
    ) : null;

  const renderManualClientSection = () => (
    <div className="gws-section-block">
      {renderRedirectUriRow()}
      <p className="gws-setup-alert-note">
        <KeyRound size={14} aria-hidden="true" />
        <span>
          {t('创建类型选 Web application，务必勾选 "Use this client for an AI-powered agent"（创建后不可补勾）。', 'Select Web application and check "Use this client for an AI-powered agent" (cannot be changed after creation).')}
        </span>
      </p>
      <div className="gws-actions">
        <button
          type="button"
          className="gws-btn is-ghost is-xs"
          onClick={() => void handleOpenStepPage('project', true)}
        >
          <ExternalLink size={12} aria-hidden="true" />
          <span>{t('新建项目', 'Create project')}</span>
        </button>
        <button
          type="button"
          className="gws-btn is-ghost is-xs"
          onClick={() => void handleOpenStepPage('apis', true)}
        >
          <ExternalLink size={12} aria-hidden="true" />
          <span>{t('启用 MCP API', 'Enable MCP APIs')}</span>
        </button>
        <button
          type="button"
          className="gws-btn is-ghost is-xs"
          onClick={() => void handleOpenStepPage('auth_platform', true)}
        >
          <ExternalLink size={12} aria-hidden="true" />
          <span>{t('Auth Platform', 'Auth Platform')}</span>
        </button>
        <button
          type="button"
          className="gws-btn is-ghost is-xs"
          onClick={() => void handleOpenStepPage('client', true)}
        >
          <ExternalLink size={12} aria-hidden="true" />
          <span>{t('创建 Web 客户端', 'Create Web client')}</span>
        </button>
      </div>
      {configureAdapter && redirectUri ? (
        <div className="gws-setup-client-form">
          <GoogleClientConfigForm
            configure={configureAdapter}
            redirectUri={redirectUri}
            onSaved={status => void handleManualClientSaved(status)}
          />
        </div>
      ) : (
        <p className="gws-muted">
          {t('当前会话无法直传凭据，请前往中心管理 → Google 导入 Web OAuth JSON。', 'This session cannot upload credentials directly. Import the Web OAuth JSON in Center Management → Google.')}
        </p>
      )}
    </div>
  );

  const connectedReadyAccount = centerAccounts.find(acc => acc.status === 'connected');

  return (
    <ActionSlip
      ref={cardRef}
      className="gws-slip gws-setup-slip"
      tone={slipTone}
      ariaLabel={t('Google Workspace 配置向导', 'Google Workspace setup guide')}
      icon={
        resolvedState === 'done' ? (
          <ShieldCheck size={16} aria-hidden="true" />
        ) : clientInvalid ? (
          <AlertTriangle size={16} aria-hidden="true" />
        ) : (
          <Sparkles size={16} aria-hidden="true" />
        )
      }
      title={t('Google Workspace 连接向导', 'Google Workspace Setup')}
      meta={resolvedProjectId ? `${t('项目', 'Project')}: ${resolvedProjectId}` : undefined}
      status={<span role="status">{statusText}</span>}
      footer={
        canInteract ? (
          <div className="gws-actions">
            {controlCall ? (
              <button
                type="button"
                className="gws-btn is-ghost is-xs"
                disabled={loadingStatus || busyAction !== null}
                onClick={() => void refreshStatus()}
              >
                <RefreshCw size={12} className={loadingStatus ? 'gws-spin' : undefined} aria-hidden="true" />
                <span>{loadingStatus ? t('同步中…', 'Syncing…') : t('刷新状态', 'Refresh')}</span>
              </button>
            ) : null}
            {googleContext?.onOpenCenterAdmin ? (
              <button
                type="button"
                className="gws-btn is-ghost is-xs"
                onClick={googleContext.onOpenCenterAdmin}
              >
                <Globe size={12} aria-hidden="true" />
                <span>{t('中心管理页', 'Center Admin')}</span>
              </button>
            ) : null}
            {controlCall ? (
              <button
                type="button"
                className="gws-btn is-ghost is-xs"
                disabled={busyAction !== null}
                onClick={() => void handleCancel()}
              >
                {busyAction === 'cancel' ? t('取消中…', 'Cancelling…') : t('取消向导', 'Cancel')}
              </button>
            ) : null}
          </div>
        ) : undefined
      }
    >
      <div className="gws-slip-body">
        {/* 3-confirmation milestone overview */}
        <ol className="gws-steps gws-setup-milestones" aria-label={t('三步确认进度', '3-step confirmation progress')}>
          <li className={`gws-step-item is-${milestone1State}`}>
            <span className="gws-step-dot" aria-hidden="true">
              {milestone1State === 'done' ? <Check size={11} /> : '1'}
            </span>
            <div className="gws-step-content">
              <span className="gws-step-title">
                {t('登录 Google 并准备 Cloud 项目与 MCP API', 'Sign in & prepare Cloud project and MCP APIs')}
              </span>
              {milestone1State === 'current' ? (
                <span className="gws-card-sub">{step1SubLabel}</span>
              ) : null}
            </div>
          </li>

          <li className={`gws-step-item is-${milestone2State}`}>
            <span className="gws-step-dot" aria-hidden="true">
              {milestone2State === 'done' ? <Check size={11} /> : '2'}
            </span>
            <div className="gws-step-content">
              <span className="gws-step-title">
                {t('确认创建 Web OAuth 客户端（勾选 AI-powered agent）', 'Create Web OAuth client (AI-powered agent checked)')}
              </span>
              {milestone2State === 'current' ? (
                <span className="gws-card-sub">
                  {hasDesktopBridge && !signInRefused
                    ? t('自动预填表单并勾选 AI-powered agent，手动点「创建」后自动下载导入', 'Form is prefilled with AI-powered agent checked; click Create to auto-download & import')
                    : t('复制回调地址、在控制台创建客户端并导入凭据', 'Copy redirect URI, create the client in Console, and import credentials')}
                </span>
              ) : null}
            </div>
          </li>

          <li className={`gws-step-item is-${milestone3State}`}>
            <span className="gws-step-dot" aria-hidden="true">
              {milestone3State === 'done' ? <Check size={11} /> : '3'}
            </span>
            <div className="gws-step-content">
              <span className="gws-step-title">
                {t('系统浏览器点击授权', 'Authorize in system browser')}
              </span>
              {milestone3State === 'current' ? (
                <span className="gws-card-sub">
                  {t('在系统浏览器完成 Google 登录与权限确认，所有 Bot 自动共享', 'Finish sign-in and consent in your system browser; shared across all Bots')}
                </span>
              ) : null}
            </div>
          </li>
        </ol>

        {/* Invalid-client / replaceClient guidance */}
        {clientInvalid ? (
          <InlineBanner
            tone="danger"
            role="alert"
            compact
            title={t('现有 OAuth 客户端未启用 AI-powered agent', 'Existing OAuth client is missing AI-powered agent')}
            detail={googleInvalidClientGuidance(t)}
            actions={
              canInteract && isStep3 && controlCall ? (
                <button
                  type="button"
                  className="gws-btn is-warn is-xs"
                  disabled={busyAction !== null}
                  onClick={() => void handleReplaceInvalidClient()}
                >
                  {t('重新创建并替换客户端', 'Create & replace client')}
                </button>
              ) : undefined
            }
          />
        ) : null}

        {signInRefused && canInteract && !isStep3 ? (
          <InlineBanner
            tone="attention"
            role="status"
            compact
            title={t('Google 限制了内置窗口登录，已改用系统浏览器', 'Google blocked embedded sign-in — using system browser')}
            detail={
              hasDesktopBridge
                ? t('请在系统浏览器继续操作；完成后点击「下载 JSON」，客户端文件会自动从下载目录导入 Center。', 'Continue in your system browser. When you click Download JSON, it will still be picked up automatically from Downloads and imported into Center.')
                : t('请在系统浏览器完成 Google Cloud 配置，并在下方导入客户端凭据。', 'Complete Google Cloud setup in your system browser and import the client credentials below.')
            }
          />
        ) : null}

        {notice ? (
          <InlineBanner tone="live" role="status" compact title={notice} onDismiss={() => setNotice('')} />
        ) : null}
        {error ? (
          <InlineBanner tone="danger" role="alert" compact title={error} onDismiss={() => setError('')} />
        ) : null}

        {/* Terminal summary views */}
        {resolvedState === 'done' ? (
          <div className="gws-private-box is-success" role="status">
            <div className="gws-private-head">
              <Check size={15} aria-hidden="true" />
              <span>
                {connectedReadyAccount
                  ? t(`已连接 ${connectedReadyAccount.email} · Google Workspace 就绪`, `Connected ${connectedReadyAccount.email} · Google Workspace ready`)
                  : t('Google Workspace 已配置完成', 'Google Workspace setup completed')}
              </span>
            </div>
            {connectedReadyAccount && connectedReadyAccount.services?.length > 0 ? (
              <div className="gws-readiness-list">
                {googleReadinessRows(connectedReadyAccount, t).map(row => {
                  const face = googleReadinessFace(row.readiness, t);
                  return (
                    <div key={row.key} className="gws-readiness-row">
                      <span className="gws-readiness-name">{row.label}</span>
                      <span className={`gws-pill is-${face.tone}`}>{face.label}</span>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : resolvedState === 'cancelled' || resolvedState === 'failed' ? (
          <p className="gws-muted">
            {superseded
              ? t('已有更新的 Google 配置向导正在进行，此卡片已转为只读。', 'A newer Google setup run has replaced this one. This card is read-only.')
              : resolvedState === 'cancelled'
                ? t('此次 Google 配置向导已取消。随时可以让 Bot 重新发起配置。', 'This Google setup run was cancelled. Ask the Bot to start setup again anytime.')
                : t('此次 Google 配置向导未完成。可让 Bot 重新发起，或前往中心管理 → Google 手动完成。', 'This setup run did not finish. Ask the Bot to restart, or finish manually in Center Management → Google.')}
          </p>
        ) : !canInteract ? (
          <p className="gws-muted">
            {loadingStatus && isNewestRunningCardForBot
              ? t('正在同步配置进度…', 'Syncing setup status…')
              : t('此配置卡片位于历史轮次或当前离线（只读）。', 'This setup card is from an earlier turn or currently offline (read-only).')}
          </p>
        ) : (
          <>
            {/* Service chips adjustable before client/connect */}
            {isStep1 ? (
              <div className="gws-section-block">
                <span className="gws-label-xs">{t('选择要使用的 Google 服务', 'Choose Google services to enable')}</span>
                <div className="gws-setup-service-chips" role="group" aria-label={t('Google 服务选择', 'Google service selection')}>
                  {GOOGLE_SERVICE_CHOICES.map(choice => {
                    const checked = selectedServices.includes(choice);
                    return (
                      <button
                        key={choice}
                        type="button"
                        aria-pressed={checked}
                        disabled={busyAction !== null}
                        className={`gws-setup-chip${checked ? ' is-selected' : ''}`}
                        onClick={() => handleToggleService(choice)}
                      >
                        {checked ? <Check size={12} aria-hidden="true" /> : null}
                        <span>{googleChoiceShortLabel(choice, t)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {/* Active step body */}
            {isStep1 ? (
              <div className="gws-setup-panel">
                <div className="gws-setup-substeps" aria-label={t('当前子步骤', 'Current sub-step')}>
                  <span className={`gws-pill${resolvedStep === 'project' ? ' is-accent' : ' is-ok'}`}>
                    {t('1. 项目', '1. Project')}
                  </span>
                  <span className={`gws-pill${resolvedStep === 'apis' ? ' is-accent' : resolvedStep === 'auth_platform' ? ' is-ok' : ''}`}>
                    {t('2. MCP API', '2. MCP APIs')}
                  </span>
                  <span className={`gws-pill${resolvedStep === 'auth_platform' ? ' is-accent' : ''}`}>
                    {t('3. Auth Platform', '3. Auth Platform')}
                  </span>
                </div>

                <p className="gws-muted">
                  {resolvedStep === 'project'
                    ? t('先登录 Google 账号并创建或选中一个 Google Cloud 项目。选中项目后会自动推进到批量启用 MCP API。', 'Sign in to Google and create or select a Google Cloud project. Once selected, setup advances to enabling MCP APIs.')
                    : resolvedStep === 'apis'
                      ? t('点击下方按钮一键打开 5 项 Workspace MCP API、基础 API 及 People API 的启用页，在页面点确认启用即可。', 'Open the batch enable page for the 5 Workspace MCP APIs, base APIs, and People API, then confirm in Console.')
                      : t('若该项目首次配置 OAuth，请先在 Google Auth Platform 填好应用名称和受众（外部选 External 并把自己的邮箱加入 Test users）。', 'If this is a new project, configure app name and audience in Google Auth Platform (for personal Gmail choose External and add your email to Test users).')}
                </p>

                {resolvedStep === 'auth_platform' ? renderBrandingCopyRows() : null}

                {!hasDesktopBridge || signInRefused ? (
                  <label className="gws-field" htmlFor={`${idPrefix}-project-id`}>
                    <span className="gws-label-xs">{t('Google Cloud 项目 ID（可选，用于直达后续链接）', 'Google Cloud Project ID (optional, pre-fills Console links)')}</span>
                    <input
                      id={`${idPrefix}-project-id`}
                      type="text"
                      className="gws-input"
                      aria-invalid={manualProjectIdInvalid || undefined}
                      placeholder="my-pibot-project"
                      value={manualProjectId}
                      onChange={e => setManualProjectId(e.target.value)}
                    />
                    {manualProjectIdInvalid ? (
                      <span className="gws-hint-line">
                        {t('项目 ID 应为 6–63 位小写字母、数字和连字符（如 my-pibot-project）。', 'Project IDs are 6–63 lowercase letters, digits, and hyphens (e.g. my-pibot-project).')}
                      </span>
                    ) : null}
                  </label>
                ) : null}

                <div className="gws-actions">
                  <button
                    type="button"
                    className="gws-btn is-primary is-sm"
                    disabled={busyAction !== null}
                    onClick={() => void handleOpenStepPage(resolvedStep)}
                  >
                    <ExternalLink size={14} aria-hidden="true" />
                    <span>{busyAction === 'open' ? t('正在打开…', 'Opening…') : step1PrimaryCta}</span>
                  </button>

                  {controlCall && runId ? (
                    <button
                      type="button"
                      className="gws-btn is-sm"
                      disabled={busyAction !== null}
                      onClick={() => void handleAdvanceStep(resolvedStep, { openNextPage: true })}
                    >
                      <span>
                        {busyAction === 'advance'
                          ? t('推进中…', 'Continuing…')
                          : resolvedStep === 'project'
                            ? t('已有项目 · 下一步启用 API', 'Have a project · Enable APIs')
                            : resolvedStep === 'apis'
                              ? t('已启用 API · 下一步', 'APIs enabled · Next')
                              : t('已完成 · 下一步创建客户端', 'Done · Create OAuth client')}
                      </span>
                    </button>
                  ) : null}
                </div>

                {hasDesktopBridge && windowOpen ? (
                  <p className="gws-hint-line" role="status">
                    {t('已打开专用 Google Cloud 配置窗口，正在跟随页面进度…', 'Private Google Cloud setup window is open — tracking step progress…')}
                  </p>
                ) : null}
              </div>
            ) : null}

            {isStep2 ? (
              <div className="gws-setup-panel">
                {hasDesktopBridge && !signInRefused ? (
                  <>
                    <p className="gws-muted">
                      {t('打开客户端创建页后，桌面端会自动选择 Web application、勾选 "Use this client for an AI-powered agent" 并填入 PiBot Center 与回调地址。你只需核对后手动点击「创建」，弹窗出现后会自动下载 JSON 并加密导入 Center。', 'When the client page opens, PiBot prefills Web application, checks "Use this client for an AI-powered agent", and enters PiBot Center plus the redirect URI. Review and click Create manually — the JSON downloads and imports automatically.')}
                    </p>
                    <div className="gws-actions">
                      <button
                        type="button"
                        className="gws-btn is-primary is-sm"
                        disabled={busyAction !== null}
                        onClick={() => void handleOpenStepPage('client')}
                      >
                        <ExternalLink size={14} aria-hidden="true" />
                        <span>
                          {busyAction === 'import'
                            ? t('正在自动导入凭据…', 'Importing credentials…')
                            : windowOpen
                              ? t('切回客户端创建窗口', 'Focus OAuth client window')
                              : t('打开客户端创建页（自动预填）', 'Open OAuth client page (auto-prefill)')}
                        </span>
                      </button>
                      {controlCall && runId ? (
                        <button
                          type="button"
                          className="gws-btn is-sm"
                          disabled={busyAction !== null}
                          onClick={() => void handleAdvanceStep('client')}
                        >
                          <RefreshCw size={13} className={busyAction === 'advance' ? 'gws-spin' : undefined} aria-hidden="true" />
                          <span>{t('我已在 Center 导入，检查并继续', 'Already imported — verify & continue')}</span>
                        </button>
                      ) : null}
                    </div>
                    {windowOpen || watchDownloads ? (
                      <p className="gws-hint-line" role="status">
                        {t('正在等待你在窗口中点击「创建」并自动接收 client_secret JSON…', 'Waiting for you to click Create and receive client_secret JSON automatically…')}
                      </p>
                    ) : null}
                  </>
                ) : (
                  <>
                    <p className="gws-muted">
                      {t('在系统浏览器创建 Web application OAuth 客户端（务必勾选 "Use this client for an AI-powered agent" 并添加下方回调地址），然后下载并上传客户端 JSON。', 'Create a Web application OAuth client in your system browser (check "Use this client for an AI-powered agent" and add the redirect URI below), then upload the downloaded JSON.')}
                    </p>
                    <div className="gws-actions">
                      <button
                        type="button"
                        className="gws-btn is-primary is-sm"
                        onClick={() => void handleOpenStepPage('client', true)}
                      >
                        <ExternalLink size={14} aria-hidden="true" />
                        <span>{t('在系统浏览器创建 OAuth 客户端', 'Create OAuth client in browser')}</span>
                      </button>
                    </div>
                    {renderManualClientSection()}
                  </>
                )}
              </div>
            ) : null}

            {/* Collapsible manual fallback on Desktop for Steps 1 & 2 */}
            {hasDesktopBridge && !isStep3 && !(isStep2 && signInRefused) ? (
              <div className="gws-setup-fallback">
                <button
                  type="button"
                  className="gws-collapse-trigger"
                  aria-expanded={fallbackOpen}
                  onClick={() => setFallbackOpen(open => !open)}
                >
                  <span className="gws-collapse-title">
                    {t('手动导入凭据 / 改用系统浏览器', 'Manual import / Use system browser')}
                  </span>
                  <ChevronDown
                    size={14}
                    aria-hidden="true"
                    className={`gws-chevron${fallbackOpen ? ' is-open' : ''}`}
                  />
                </button>
                {fallbackOpen ? (
                  <div className="gws-setup-fallback-body">{renderManualClientSection()}</div>
                ) : null}
              </div>
            ) : null}

            {/* Step 3: System-browser OAuth consent directly embedded */}
            {isStep3 ? (
              api && identity ? (
                <GoogleSignInFlow
                  api={api}
                  identity={identity}
                  mode="connect"
                  initialChoices={selectedServices}
                  targetAccount={resolvedAccount}
                  onCompleted={account => void handleSignInCompleted(account)}
                />
              ) : (
                <InlineBanner
                  tone="attention"
                  compact
                  title={t('当前无法连接 Center 发起 Google 登录', 'Cannot reach Center to start Google sign-in')}
                  detail={t('请恢复与 Center 的连接后刷新，或前往中心管理 → Google 完成账号登录。', 'Reconnect to Center and refresh, or sign in via Center Management → Google.')}
                  actions={
                    googleContext?.onOpenCenterAdmin ? (
                      <button type="button" className="gws-btn is-primary is-xs" onClick={googleContext.onOpenCenterAdmin}>
                        {t('打开中心管理', 'Open Center Admin')}
                      </button>
                    ) : undefined
                  }
                />
              )
            ) : null}
          </>
        )}
      </div>
    </ActionSlip>
  );
}
