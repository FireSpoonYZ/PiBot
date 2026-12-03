/*
 * Copyright (c) 2026 Lovecast Inc. (upstream Orca service/readiness/setup semantics, MIT)
 * Adapted for PiBot Center-shared Web OAuth Google Workspace & Bot Browser flow.
 */
import { GOOGLE_WORKSPACE_INSTALLATION_ID } from '../../../center-contract/google-workspace.js';
import { choiceForService, googleServiceLabel } from '../center-admin/googleHelpers.ts';
import type { GoogleAccountView, GoogleServiceChoice, GoogleServiceReadiness } from './types';
export {
  GOOGLE_SERVICE_CHOICES,
  googleChoiceLabel,
  googleChoiceDescription,
  googleInvalidClientGuidance,
  googleServiceLabel,
} from '../center-admin/googleHelpers.ts';

export type Translator = (zh: string, en: string) => string;

export type GoogleReadinessFix =
  | 'turn-on'
  | 'allow-again'
  | 'copy-for-admin'
  | 'replace-client'
  | 'check-again'
  | null;

export interface GoogleReadinessRow {
  key: string;
  label: string;
  choice?: GoogleServiceChoice;
  readiness: GoogleServiceReadiness;
}

const READINESS_SEVERITY: Record<GoogleServiceReadiness['state'], number> = {
  ready: 0,
  error: 1,
  'needs-permission': 2,
  'api-disabled': 3,
  'blocked-by-admin': 4,
  'invalid-client': 5,
};

/**
 * Group Drive/Docs/Sheets into one row showing worst readiness, while keeping
 * Contacts (People API) independent so Gmail readiness never masks People issues.
 */
export function googleReadinessRows(account: GoogleAccountView, t: Translator): GoogleReadinessRow[] {
  const rows = new Map<string, GoogleReadinessRow>();
  for (const readiness of account.services ?? []) {
    const choice = choiceForService(readiness.service) ?? undefined;
    const key = choice ?? readiness.service;
    const existing = rows.get(key);
    if (!existing || READINESS_SEVERITY[readiness.state] > READINESS_SEVERITY[existing.readiness.state]) {
      rows.set(key, {
        key,
        label: googleServiceLabel(key, t),
        choice,
        readiness,
      });
    }
  }
  return [...rows.values()];
}

export function googleReadinessFace(
  readiness: GoogleServiceReadiness,
  t: Translator,
): { label: string; tone: 'ok' | 'warn' | 'danger' | 'muted'; fix: GoogleReadinessFix } {
  switch (readiness.state) {
    case 'ready':
      return { label: t('就绪', 'Ready'), tone: 'ok', fix: null };
    case 'needs-permission':
      return { label: t('未授权', 'Needs permission'), tone: 'warn', fix: 'allow-again' };
    case 'api-disabled':
      return { label: t('API 未启用', 'API disabled'), tone: 'warn', fix: 'turn-on' };
    case 'blocked-by-admin':
      return { label: t('组织已禁止', 'Blocked by admin'), tone: 'danger', fix: 'copy-for-admin' };
    case 'invalid-client':
      return {
        label: t(
          '客户端未启用 AI-powered agent（需新建 Web 客户端并勾选 "Use this client for an AI-powered agent" 后替换导入）',
          'Client missing AI-powered agent (create a new Web client with "Use this client for an AI-powered agent" checked and replace it)',
        ),
        tone: 'danger',
        fix: 'replace-client',
      };
    case 'error':
      return {
        label: readiness.detail ? t(`探活出错：${readiness.detail}`, `Check error: ${readiness.detail}`) : t('探活出错', 'Check error'),
        tone: 'warn',
        fix: 'check-again',
      };
  }
}

export function googleFixLabel(fix: NonNullable<GoogleReadinessFix>, t: Translator): string {
  switch (fix) {
    case 'turn-on':
      return t('去控制台启用', 'Enable in Console');
    case 'allow-again':
      return t('补授权', 'Grant permission');
    case 'copy-for-admin':
      return t('复制管理员说明', 'Copy for admin');
    case 'replace-client':
      return t('替换 OAuth 客户端', 'Replace OAuth client');
    case 'check-again':
      return t('重新检查', 'Check again');
  }
}

export function googleAdminTrustRequestText(clientId: string | undefined, t: Translator): string {
  const idText = clientId?.trim() || t('（请查看 Center 管理员提供的 Web Client ID）', '(see Web Client ID from your Center admin)');
  return t(
    `请在 Google Workspace 管理控制台（安全性 › API 控制 › 管理第三方应用访问权限）将此自托管 PiBot 应用标记为受信任：${idText}`,
    `Please mark this self-hosted PiBot Google app as Trusted in Google Workspace Admin Console (Security › API controls › Manage third-party app access): ${idText}`,
  );
}

export function maskClientId(clientId: string | undefined): string {
  if (!clientId) return '';
  const trimmed = clientId.trim();
  if (trimmed.length <= 12) return trimmed;
  return `…${trimmed.slice(-10)}`;
}

/** Detect if a generic Center capability entry represents the shared Center Google Workspace MCP. */
export function isSharedGoogleCapabilityEntry(entry: {
  installation: { installationId?: string; packageId?: string; displayName?: string };
}): boolean {
  return entry.installation.installationId === GOOGLE_WORKSPACE_INSTALLATION_ID;
}
