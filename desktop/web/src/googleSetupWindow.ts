// Private Tauri window bridge for owner-driven Google Cloud OAuth setup.
// Enabled across Windows, macOS, and Linux desktop Tauri builds.
// Never exposes client secrets, OAuth codes, or arbitrary JS control to Bots.
import { invoke, isTauri } from '@tauri-apps/api/core';
import type { GoogleSetupDesktopBridge } from '../../../web/src/google/types';

export interface CreateGoogleSetupDesktopBridgeOptions {
  invokeCommand?: typeof invoke;
  enabled?: boolean;
}

interface RawGoogleSetupPollResult {
  open?: boolean;
  currentUrl?: string | null;
  signInRefused?: boolean;
  downloadedClientFile?: string | null;
}

const SETUP_HOLDER = 'google-setup';

export function createGoogleSetupDesktopBridge(
  options: CreateGoogleSetupDesktopBridgeOptions = {},
): GoogleSetupDesktopBridge | null {
  const enabled = options.enabled ?? isTauri();
  if (!enabled) return null;
  const invokeCmd = options.invokeCommand ?? invoke;

  return {
    async openWindow({ runId, url, redirectUri, projectId, account, hostId, botId }) {
      const setupRunId = runId.trim();
      const request: Record<string, unknown> = {
        operation: 'openGoogleSetupWindow',
        holder: SETUP_HOLDER,
        setupRunId,
        url,
        ...(redirectUri ? { redirectUri } : {}),
        ...(projectId ? { projectId } : {}),
        ...(account ? { account } : {}),
        ...(hostId ? { hostId } : {}),
        ...(botId ? { botId } : {}),
      };
      const result = await invokeCmd<{ ok?: boolean }>('desktop_browser_guest', { request });
      return { ok: result?.ok !== false };
    },

    async pollWindow({ runId, watchDownloads, projectId, redirectUri }) {
      const setupRunId = runId.trim();
      const trimmedRedirectUri = typeof redirectUri === 'string' ? redirectUri.trim() : '';
      const request: Record<string, unknown> = {
        operation: 'pollGoogleSetupWindow',
        holder: SETUP_HOLDER,
        setupRunId,
        ...(watchDownloads !== undefined ? { watchDownloads } : {}),
        ...(projectId ? { projectId } : {}),
        ...(trimmedRedirectUri ? { redirectUri: trimmedRedirectUri } : {}),
      };
      const result = await invokeCmd<RawGoogleSetupPollResult>('desktop_browser_guest', { request });
      return {
        open: Boolean(result?.open),
        ...(typeof result?.currentUrl === 'string' && result.currentUrl
          ? { currentUrl: result.currentUrl }
          : {}),
        signInRefused: Boolean(result?.signInRefused),
        ...(typeof result?.downloadedClientFile === 'string' && result.downloadedClientFile
          ? { downloadedClientFile: result.downloadedClientFile }
          : {}),
      };
    },

    async closeWindow({ runId }) {
      const setupRunId = runId.trim();
      if (!setupRunId) return;
      await invokeCmd('desktop_browser_guest', {
        request: {
          operation: 'closeGoogleSetupWindow',
          holder: SETUP_HOLDER,
          setupRunId,
        },
      });
    },
  };
}
