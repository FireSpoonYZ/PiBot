/**
 * Google Workspace Center Admin pure helpers.
 *
 * Service choice groups, Google API names, readiness state semantics, and
 * Workspace admin trust wording are adapted from Orca (MIT License):
 * Copyright (c) 2026 Lovecast Inc.
 *
 * Adapted for PiBot Center's shared Web OAuth application model (HTTPS callback,
 * shared center account pool, zero per-Bot OAuth switches).
 */
import {
  GOOGLE_CHOICE_SERVICES,
  GOOGLE_PRODUCT_INFO,
  GOOGLE_SERVICE_CHOICES,
  googleApiEnableUrl as googleProductApiEnableUrl,
} from '../../../center-contract/google-workspace.js';
import type {
  CenterBotRef,
  CenterDevice,
  GoogleAccountStatus,
  GoogleAssistantConfig,
  GoogleAssistantCreateBotInput,
  GoogleAssistantMode,
  GoogleAssistantRuntime,
  GoogleAssistantSetupRequest,
  GoogleRule,
  GoogleRulesListResponse,
  GoogleServiceChoice,
  GoogleServiceId,
  GoogleServiceReadiness,
  GoogleServiceState,
} from './types';

export type TranslateFn = (zh: string, en: string) => string;

export { GOOGLE_SERVICE_CHOICES };

export const GOOGLE_CONNECTIONS_URL = 'https://myaccount.google.com/connections';
export const GOOGLE_CLOUD_CREATE_PROJECT_URL = 'https://console.cloud.google.com/projectcreate';
export const GOOGLE_CLOUD_AUTH_OVERVIEW_URL = 'https://console.cloud.google.com/auth/overview';

export const MAX_CLIENT_JSON_BYTES = 64 * 1024;
const FILES_SERVICES: readonly GoogleServiceId[] = GOOGLE_CHOICE_SERVICES.files;

export function canonicalChoices(choices: Iterable<GoogleServiceChoice>): GoogleServiceChoice[] {
  const picked = new Set(choices);
  return GOOGLE_SERVICE_CHOICES.filter(choice => picked.has(choice));
}

export function mergeChoices(
  existing: readonly GoogleServiceChoice[],
  adding: readonly GoogleServiceChoice[],
): GoogleServiceChoice[] {
  return canonicalChoices([...existing, ...adding]);
}

export function choiceForService(service: GoogleServiceId): GoogleServiceChoice | null {
  const product = service === 'people' ? 'contacts' : service;
  return GOOGLE_SERVICE_CHOICES.find(choice =>
    (GOOGLE_CHOICE_SERVICES[choice] as readonly GoogleServiceId[]).includes(product),
  ) ?? null;
}

export function googleChoiceLabel(choice: GoogleServiceChoice, t: TranslateFn): string {
  switch (choice) {
    case 'gmail':
      return 'Gmail';
    case 'calendar':
      return t('日历（Calendar）', 'Calendar');
    case 'files':
      return t('云盘、文档与表格（Drive, Docs & Sheets）', 'Drive, Docs and Sheets');
    case 'contacts':
      return t('联系人（Contacts）', 'Contacts');
  }
}

export function googleChoiceShortLabel(choice: GoogleServiceChoice, t: TranslateFn): string {
  switch (choice) {
    case 'gmail':
      return 'Gmail';
    case 'calendar':
      return t('日历', 'Calendar');
    case 'files':
      return 'Drive / Docs / Sheets';
    case 'contacts':
      return t('联系人', 'Contacts');
  }
}

export function googleChoiceDescription(choice: GoogleServiceChoice, t: TranslateFn): string {
  switch (choice) {
    case 'gmail':
      return t('搜索、读取、草拟、发送与标记邮件', 'Search, read, draft, send, and label mail');
    case 'calendar':
      return t('读取日历列表、查忙闲、读写日程事件', 'View calendars, check availability, and manage events');
    case 'files':
      return t('读取与编辑云盘文件、文档与表格', 'Find, read, and edit Drive files, Docs, and Sheets');
    case 'contacts':
      return t('查找联系人和组织目录（只读）', 'Look up contacts and directory entries (read-only)');
  }
}

export function googleServiceLabel(service: string, t: TranslateFn): string {
  if (service === 'calendar') return t('日历（Calendar）', 'Calendar');
  if (service === 'contacts' || service === 'people') return t('联系人（People）', 'Contacts (People)');
  if (service === 'files') return googleChoiceLabel('files', t);
  return Object.hasOwn(GOOGLE_PRODUCT_INFO, service)
    ? GOOGLE_PRODUCT_INFO[service as keyof typeof GOOGLE_PRODUCT_INFO].label
    : service;
}

export function googleApiEnableUrl(service: GoogleServiceId, projectId?: string): string {
  return googleProductApiEnableUrl(service === 'people' ? 'contacts' : service, projectId);
}

export function maskClientId(clientId?: string | null): string {
  const raw = (clientId ?? '').trim();
  if (!raw) return '';
  if (raw.startsWith('...') || raw.startsWith('…')) return raw;
  const suffix = '.apps.googleusercontent.com';
  const core = raw.endsWith(suffix) ? raw.slice(0, -suffix.length) : raw;
  if (core.length <= 6) return `…${core}`;
  return `…${core.slice(-6)}`;
}

export interface WebClientJsonValidation {
  ok: boolean;
  error?: string;
  warning?: string;
  clientIdTail?: string;
  projectId?: string;
}

/**
 * Client-side pre-validation of uploaded Google OAuth Web Client JSON.
 * Center performs authoritative validation and encryption. Never returns client_secret.
 */
export function validateWebClientJson(
  rawText: string,
  expectedRedirectUri: string | undefined,
  t: TranslateFn,
): WebClientJsonValidation {
  const byteLength =
    typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(rawText).length : rawText.length;
  if (byteLength === 0) {
    return { ok: false, error: t('所选文件为空', 'The selected file is empty.') };
  }
  if (byteLength > MAX_CLIENT_JSON_BYTES) {
    return {
      ok: false,
      error: t(
        '文件超过 64 KB，请确认上传的是 Google Cloud 导出的 Web OAuth 客户端 JSON',
        'File exceeds 64 KB. Please upload the Web OAuth client JSON exported from Google Cloud.',
      ),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      error: t('文件不是有效的 JSON 格式', 'The file is not valid JSON.'),
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: t('JSON 结构无效，请上传 Google Cloud Web OAuth 客户端文件', 'Invalid JSON object.'),
    };
  }

  const obj = parsed as Record<string, unknown>;

  if (obj.type === 'service_account') {
    return {
      ok: false,
      error: t(
        '这是 Service Account 密钥，请改用 Google Cloud 中创建的 Web application OAuth 客户端 JSON',
        'This is a Service Account key. Please upload a Web application OAuth client JSON instead.',
      ),
    };
  }

  if (typeof obj.access_token === 'string' || typeof obj.refresh_token === 'string') {
    return {
      ok: false,
      error: t(
        '不支持导入已签发的令牌文件，请上传 Web OAuth 客户端配置 JSON',
        'Signed-in token files cannot be imported. Please upload the Web OAuth client JSON.',
      ),
    };
  }

  if (obj.installed && typeof obj.installed === 'object' && !obj.web) {
    return {
      ok: false,
      error: t(
        '这是桌面应用（Desktop app）凭据。PiBot 中心使用 HTTPS 回调，请在 Google Cloud 创建 Web application 类型客户端',
        'This is a Desktop app client. PiBot Center uses an HTTPS callback—create a Web application OAuth client in Google Cloud.',
      ),
    };
  }

  const web = obj.web;
  if (!web || typeof web !== 'object' || Array.isArray(web)) {
    return {
      ok: false,
      error: t(
        '缺少 web 字段，请确认在 Google Cloud 创建的是 Web application 类型 OAuth 客户端',
        'Missing "web" section. Make sure you created a Web application OAuth client in Google Cloud.',
      ),
    };
  }

  const webObj = web as Record<string, unknown>;
  const clientId = typeof webObj.client_id === 'string' ? webObj.client_id.trim() : '';
  const clientSecret = typeof webObj.client_secret === 'string' ? webObj.client_secret.trim() : '';
  if (!clientId || !clientSecret) {
    return {
      ok: false,
      error: t(
        'web 配置缺少 client_id 或 client_secret',
        'The "web" client JSON is missing client_id or client_secret.',
      ),
    };
  }

  const projectId =
    typeof webObj.project_id === 'string' && webObj.project_id.trim()
      ? webObj.project_id.trim()
      : undefined;

  let warning: string | undefined;
  const redirectUris = Array.isArray(webObj.redirect_uris)
    ? webObj.redirect_uris.filter((item): item is string => typeof item === 'string')
    : [];
  const normalizedExpected = expectedRedirectUri?.trim();
  if (
    normalizedExpected &&
    !normalizedExpected.includes('<') &&
    !redirectUris.includes(normalizedExpected)
  ) {
    warning = t(
      `此 JSON 的 redirect_uris 中未包含中心回调地址（${normalizedExpected}）。请先在 Google Cloud Console 补加该重定向 URI 再保存。`,
      `This JSON's redirect_uris does not include the Center callback URI (${normalizedExpected}). Add it in Google Cloud Console before saving.`,
    );
  }

  return {
    ok: true,
    warning,
    clientIdTail: maskClientId(clientId),
    projectId,
  };
}

export interface GoogleDisplayReadinessRow {
  key: string;
  label: string;
  service: GoogleServiceId;
  state: GoogleServiceState;
  detail?: string;
  enableUrl?: string;
  choice: GoogleServiceChoice | null;
}

export function googleInvalidClientGuidance(t: TranslateFn): string {
  return t(
    '客户端未启用 AI-powered agent（需新建 Web 客户端并勾选 "Use this client for an AI-powered agent" 后替换导入）',
    'Client is not enabled for an AI-powered agent. Create a new Web OAuth client with "Use this client for an AI-powered agent" checked and replace it in Center.',
  );
}

function resolveReadinessDetail(entry: GoogleServiceReadiness, t: TranslateFn): string | undefined {
  if (entry.state !== 'invalid-client') return entry.detail;
  const raw = entry.detail?.trim();
  if (!raw || /ai[- ]powered agent|is_agentic|rejected this oauth client/i.test(raw)) {
    return googleInvalidClientGuidance(t);
  }
  return raw;
}

/**
 * Group readiness rows for low cognitive load:
 * - When Drive, Docs and Sheets are all ready, collapse them into a single row.
 * - Whenever any of Drive, Docs or Sheets has an issue, show each individual row
 *   so its exact enableUrl or error detail is directly actionable.
 * - Contacts / People is always rendered as its own honest row.
 */
export function buildReadinessRows(
  services: readonly GoogleServiceReadiness[],
  t: TranslateFn,
): GoogleDisplayReadinessRow[] {
  const byService = new Map<GoogleServiceId, GoogleServiceReadiness>();
  for (const item of services) {
    const normalized: GoogleServiceId = item.service === 'people' ? 'contacts' : item.service;
    byService.set(normalized, { ...item, service: normalized });
  }

  const rows: GoogleDisplayReadinessRow[] = [];

  const gmail = byService.get('gmail');
  if (gmail) {
    rows.push({
      key: 'gmail',
      label: googleServiceLabel('gmail', t),
      service: 'gmail',
      state: gmail.state,
      detail: resolveReadinessDetail(gmail, t),
      enableUrl: gmail.enableUrl,
      choice: 'gmail',
    });
  }

  const calendar = byService.get('calendar');
  if (calendar) {
    rows.push({
      key: 'calendar',
      label: googleServiceLabel('calendar', t),
      service: 'calendar',
      state: calendar.state,
      detail: resolveReadinessDetail(calendar, t),
      enableUrl: calendar.enableUrl,
      choice: 'calendar',
    });
  }

  const fileEntries = FILES_SERVICES.map(id => byService.get(id)).filter(
    (entry): entry is GoogleServiceReadiness => entry !== undefined,
  );
  if (fileEntries.length > 0) {
    const allFilesReady = fileEntries.length === 3 && fileEntries.every(entry => entry.state === 'ready');
    const allFilesNeedsPerm =
      fileEntries.length === 3 && fileEntries.every(entry => entry.state === 'needs-permission');
    const allFilesInvalidClient =
      fileEntries.length === 3 && fileEntries.every(entry => entry.state === 'invalid-client');
    if (allFilesReady || allFilesNeedsPerm || allFilesInvalidClient) {
      rows.push({
        key: 'files',
        label: googleChoiceLabel('files', t),
        service: 'drive',
        state: allFilesReady ? 'ready' : allFilesInvalidClient ? 'invalid-client' : 'needs-permission',
        detail: resolveReadinessDetail(fileEntries[0], t),
        enableUrl: fileEntries[0].enableUrl,
        choice: 'files',
      });
    } else {
      for (const entry of fileEntries) {
        rows.push({
          key: entry.service,
          label: googleServiceLabel(entry.service, t),
          service: entry.service,
          state: entry.state,
          detail: resolveReadinessDetail(entry, t),
          enableUrl: entry.enableUrl,
          choice: 'files',
        });
      }
    }
  }

  const contacts = byService.get('contacts');
  if (contacts) {
    rows.push({
      key: 'contacts',
      label: googleServiceLabel('contacts', t),
      service: 'contacts',
      state: contacts.state,
      detail: resolveReadinessDetail(contacts, t),
      enableUrl: contacts.enableUrl,
      choice: 'contacts',
    });
  }

  return rows;
}

export function isAccountReconnectRequired(account: GoogleAccountStatus): boolean {
  return account.status === 'reconnect' || account.status === 'reconnect_required';
}

export function readinessBadgeMeta(
  state: GoogleServiceState,
  skipped: boolean,
  t: TranslateFn,
): { label: string; tone: 'ok' | 'warn' | 'danger' | 'muted' } {
  if (state === 'needs-permission' && skipped) {
    return { label: t('已跳过（未授权）', 'Skipped (not allowed)'), tone: 'muted' };
  }
  switch (state) {
    case 'ready':
      return { label: t('就绪', 'Ready'), tone: 'ok' };
    case 'needs-permission':
      return { label: t('未授权', 'Needs permission'), tone: 'warn' };
    case 'api-disabled':
      return { label: t('API 未启用', 'API disabled'), tone: 'warn' };
    case 'blocked-by-admin':
      return { label: t('组织已禁止', 'Blocked by admin'), tone: 'danger' };
    case 'invalid-client':
      return {
        label: t('客户端未启用 AI-powered agent', 'Client missing AI-powered agent'),
        tone: 'danger',
      };
    case 'error':
      return { label: t('探活出错', 'Check error'), tone: 'warn' };
  }
}

export function googleAdminTrustMessage(clientId: string | undefined, t: TranslateFn): string {
  const idPart = clientId?.trim() || '<Google Web Client ID>';
  return t(
    `请在 Google Workspace 管理控制台（安全性 › API 控制 › 管理第三方应用访问权限）将此应用标记为受信任：${idPart}`,
    `Please mark this Google app as Trusted in the Google Workspace Admin console (Security › API controls › Manage third-party app access): ${idPart}`,
  );
}

export function normalizeGoogleRulesResponse(raw: GoogleRulesListResponse | null | undefined): GoogleRule[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw.rules)) return raw.rules;
  if (Array.isArray(raw.items)) return raw.items;
  return [];
}

export function isLegacyFromPaused(rule: GoogleRule): boolean {
  return rule.legacyFromPaused === true || (rule.runtime?.status ?? rule.status) === 'paused_legacy_from';
}

export function formatLegacyFrom(rule: GoogleRule): string {
  const from = rule.legacyFrom ?? rule.from;
  return Array.isArray(from) ? from.join(', ') : from?.trim() ?? '';
}

export type EffectiveRuleStatus = {
  label: string;
  tone: 'ok' | 'warn' | 'danger' | 'muted';
};

export function ruleEffectiveStatus(
  rule: GoogleRule,
  accountsByKey: ReadonlyMap<string, GoogleAccountStatus>,
  t: TranslateFn,
): EffectiveRuleStatus {
  const account = accountsByKey.get(rule.account);
  const rawStatus = (rule.runtime?.status ?? rule.status ?? '').toLowerCase();
  if (isLegacyFromPaused(rule)) {
    return { label: t('已暂停（旧发件人条件不再支持）', 'Paused (legacy sender filter unsupported)'), tone: 'warn' };
  }
  const pauseReason = (rule.pausedReason ?? rule.pauseReason ?? '').toLowerCase();

  if (
    rawStatus.includes('reconnect') ||
    pauseReason.includes('reconnect') ||
    pauseReason.includes('invalid_grant') ||
    !account ||
    isAccountReconnectRequired(account)
  ) {
    return {
      label: t('已暂停（账号需重连）', 'Paused (account needs reconnect)'),
      tone: 'warn',
    };
  }
  if (!rule.enabled || rawStatus === 'paused' || rawStatus === 'disabled' || rawStatus === 'paused_disabled') {
    return {
      label: t('已暂停（规则已关闭）', 'Paused (disabled)'),
      tone: 'muted',
    };
  }
  const backoffUntil = rule.runtime?.backoffUntil ?? rule.backoffUntil;
  if (rule.runtime?.rateLimited || rawStatus === 'backoff' || (backoffUntil && new Date(backoffUntil).getTime() > Date.now())) {
    return {
      label: t('限流退避中', 'Rate-limited (backing off)'),
      tone: 'warn',
    };
  }
  if (rawStatus === 'error' || rule.lastError) {
    return {
      label: t('检查异常', 'Check error'),
      tone: 'danger',
    };
  }
  return {
    label: t('运行中', 'Running'),
    tone: 'ok',
  };
}

export const DEFAULT_CALENDAR_MINUTES_BEFORE = 15;
export const MAX_CALENDAR_MINUTES_BEFORE = 24 * 60;

/**
 * Parse and clamp a Calendar reminder lead-time input (`0..1440` minutes).
 * Preserves explicit `0` (at event start) instead of treating it as falsy.
 */
export function parseCalendarMinutesBefore(
  raw: string | number | null | undefined,
  fallback = DEFAULT_CALENDAR_MINUTES_BEFORE,
): number {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'string' && raw.trim() === '') return fallback;
  const parsed = typeof raw === 'number' ? raw : Number(raw.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.min(MAX_CALENDAR_MINUTES_BEFORE, Math.round(parsed)));
}

/**
 * Convert a rule's stored `minutesBefore` into the controlled value for a number input.
 */
export function calendarMinutesBeforeInputValue(
  minutesBefore: number | null | undefined,
  fallback = DEFAULT_CALENDAR_MINUTES_BEFORE,
): string {
  return String(parseCalendarMinutesBefore(minutesBefore, fallback));
}

/**
 * Format a Calendar rule's lead time for display while preserving explicit `0`.
 */
export function formatCalendarMinutesBefore(
  minutesBefore: number | null | undefined,
  t: TranslateFn,
  fallback = DEFAULT_CALENDAR_MINUTES_BEFORE,
): string {
  const minutes = parseCalendarMinutesBefore(minutesBefore, fallback);
  if (minutes === 0) {
    return t('开始时（0 分钟）', 'At start (0m)');
  }
  return t(`会前 ${minutes} 分钟`, `${minutes}m before event`);
}

export const DEFAULT_GOOGLE_ASSISTANT_BOT_NAME = '邮件与日程管家';
export const DEFAULT_ASSISTANT_CALENDAR_LEAD_MINUTES = 15;
const MAX_ASSISTANT_BOT_ROLE_LENGTH = 64;

function defaultHelperTranslate(zh: string, en: string): string {
  return typeof navigator !== 'undefined' && navigator.language.startsWith('en') ? en : zh;
}

export interface BuildGoogleAssistantSetupInput {
  mode: GoogleAssistantMode;
  deviceId: string;
  botId?: string;
  role?: string;
  description?: string;
  modelRef?: string;
  thinkingLevel?: string;
  cwd?: string;
  accounts: readonly string[];
  calendarEnabled: boolean;
  calendarLeadMinutes: string | number;
}

export type BuildGoogleAssistantSetupResult =
  | { ok: true; payload: GoogleAssistantSetupRequest }
  | { ok: false; error: string };

function parseStrictBoundedInt(
  raw: string | number,
  min: number,
  max: number,
): number | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return null;
    return parsed >= min && parsed <= max ? parsed : null;
  }
  if (!Number.isFinite(raw) || !Number.isInteger(raw)) return null;
  return raw >= min && raw <= max ? raw : null;
}

export function buildGoogleAssistantSetupPayload(
  input: BuildGoogleAssistantSetupInput,
  t: TranslateFn = defaultHelperTranslate,
): BuildGoogleAssistantSetupResult {
  const mode: GoogleAssistantMode = input.mode;
  if (mode !== 'dedicated' && mode !== 'existing') {
    return {
      ok: false,
      error: t('请选择有效的管家运行模式', 'Choose a valid assistant mode.'),
    };
  }

  const deviceId = (input.deviceId ?? '').trim();
  if (!deviceId) {
    return {
      ok: false,
      error: t('请选择托管主机设备', 'Select a host device.'),
    };
  }

  const seenAccounts = new Set<string>();
  const accounts: string[] = [];
  for (const rawAccount of input.accounts ?? []) {
    const email = typeof rawAccount === 'string' ? rawAccount.trim() : '';
    if (!email) continue;
    const key = email.toLowerCase();
    if (seenAccounts.has(key)) continue;
    seenAccounts.add(key);
    accounts.push(email);
  }
  if (accounts.length === 0) {
    return {
      ok: false,
      error: t('请至少选择一个要监听的 Google 账号', 'Select at least one Google account to monitor.'),
    };
  }

  const calendarEnabled = Boolean(input.calendarEnabled);
  let calendarLeadMinutes: number;
  if (!calendarEnabled && (input.calendarLeadMinutes === '' || input.calendarLeadMinutes === undefined || input.calendarLeadMinutes === null)) {
    calendarLeadMinutes = DEFAULT_ASSISTANT_CALENDAR_LEAD_MINUTES;
  } else {
    const parsedLead = parseStrictBoundedInt(input.calendarLeadMinutes, 0, MAX_CALENDAR_MINUTES_BEFORE);
    if (parsedLead === null) {
      return {
        ok: false,
        error: t(
          `会前提醒提前时间需为 0–${MAX_CALENDAR_MINUTES_BEFORE} 之间的整数分钟`,
          `Calendar lead time must be an integer between 0 and ${MAX_CALENDAR_MINUTES_BEFORE} minutes.`,
        ),
      };
    }
    calendarLeadMinutes = parsedLead;
  }

  const shared = {
    accounts,
    calendarEnabled,
    calendarLeadMinutes,
  };

  if (mode === 'existing') {
    const botId = (input.botId ?? '').trim();
    if (!botId) {
      return {
        ok: false,
        error: t('请选择一个已有 Bot', 'Select an existing Bot.'),
      };
    }
    return {
      ok: true,
      payload: {
        mode: 'existing',
        deviceId,
        botId,
        ...shared,
      },
    };
  }

  const botId = (input.botId ?? '').trim();
  const role = (input.role ?? '').trim();
  const description = (input.description ?? '').trim();
  const modelRef = (input.modelRef ?? '').trim();
  const thinkingLevel = (input.thinkingLevel ?? '').trim();
  const cwd = (input.cwd ?? '').trim();

  if (!botId && !role) {
    return {
      ok: false,
      error: t('请填写专职管家 Bot 名称', 'Enter a name for the dedicated assistant Bot.'),
    };
  }
  if (role.length > MAX_ASSISTANT_BOT_ROLE_LENGTH) {
    return {
      ok: false,
      error: t(
        `专职管家 Bot 名称不能超过 ${MAX_ASSISTANT_BOT_ROLE_LENGTH} 个字符`,
        `Dedicated assistant Bot name must be at most ${MAX_ASSISTANT_BOT_ROLE_LENGTH} characters.`,
      ),
    };
  }
  if (modelRef && /\s/.test(modelRef)) {
    return {
      ok: false,
      error: t('模型标识格式无效，不能包含空白字符', 'Invalid model reference; whitespace is not allowed.'),
    };
  }

  const createBot: GoogleAssistantCreateBotInput = {};
  if (role) createBot.role = role;
  if (description) createBot.description = description;
  if (modelRef) createBot.modelRef = modelRef;
  if (thinkingLevel) createBot.thinkingLevel = thinkingLevel;
  if (cwd) createBot.cwd = cwd;

  return {
    ok: true,
    payload: {
      mode: 'dedicated',
      deviceId,
      ...(botId ? { botId } : {}),
      ...(!botId || Object.keys(createBot).length > 0 ? { createBot } : {}),
      ...shared,
    },
  };
}

/**
 * Prompt the user with the 2-option Proactive Assistant choice right after OAuth
 * finishes only when no assistant is configured yet and at least one account is connected.
 */
export function shouldPromptGoogleAssistantSetup(
  assistant: GoogleAssistantConfig | null | undefined,
  connectedAccountsCount: number,
): boolean {
  return !assistant && connectedAccountsCount > 0;
}

export function assistantRuntimeBadgeMeta(
  assistant: Pick<GoogleAssistantConfig, 'enabled'>,
  runtime: GoogleAssistantRuntime | null | undefined,
  t: TranslateFn = defaultHelperTranslate,
): { label: string; tone: 'ok' | 'warn' | 'danger' | 'muted' } {
  const status = (runtime?.status ?? '').toLowerCase();
  if (!assistant.enabled || status === 'paused_disabled') {
    return { label: t('已暂停', 'Paused'), tone: 'muted' };
  }
  if (
    status === 'paused_account_reconnect' ||
    status.includes('reconnect') ||
    status.includes('invalid_grant')
  ) {
    return { label: t('账号需重连', 'Reconnect required'), tone: 'warn' };
  }
  if (status === 'paused_bot_unavailable') {
    return { label: t('目标 Bot 不可用', 'Target Bot unavailable'), tone: 'danger' };
  }
  if (status === 'paused_account_missing') {
    return { label: t('监听账号已移除', 'Account missing'), tone: 'danger' };
  }
  if (status === 'paused_service_unavailable') {
    return { label: t('服务未就绪', 'Service unavailable'), tone: 'warn' };
  }
  if (status === 'backing_off' || status === 'backoff' || status === 'rate_limited') {
    return { label: t('限流退避中', 'Rate-limited'), tone: 'warn' };
  }
  if (status.includes('offline') || runtime?.targetOnline === false) {
    return { label: t('目标主机离线', 'Host offline'), tone: 'warn' };
  }
  if (status === 'error' || status === 'failed') {
    return { label: t('检查异常', 'Check error'), tone: 'danger' };
  }
  if (status.startsWith('paused_')) {
    return { label: t('已暂停（需处理）', 'Paused (attention needed)'), tone: 'warn' };
  }
  if (status === 'paused' || status === 'disabled') {
    return { label: t('已暂停', 'Paused'), tone: 'muted' };
  }
  return { label: t('运行中', 'Running'), tone: 'ok' };
}

export function pickDefaultAssistantDeviceId(
  devices: readonly Pick<CenterDevice, 'deviceId' | 'online'>[],
  preferredDeviceId?: string,
): string {
  if (preferredDeviceId) {
    const preferredOnline = devices.find(d => d.deviceId === preferredDeviceId && d.online);
    if (preferredOnline) return preferredOnline.deviceId;
  }
  const firstOnline = devices.find(d => d.online);
  if (firstOnline) return firstOnline.deviceId;
  if (preferredDeviceId && devices.some(d => d.deviceId === preferredDeviceId)) {
    return preferredDeviceId;
  }
  return devices[0]?.deviceId ?? preferredDeviceId ?? '';
}

export function pickDefaultExistingAssistantBot<
  TBot extends Pick<CenterBotRef, 'deviceId' | 'botId' | 'isPrimary' | 'archivedAt' | 'online'>,
>(
  bots: readonly TBot[],
  devices: readonly Pick<CenterDevice, 'deviceId' | 'online'>[],
  preferredDeviceId?: string,
): TBot | null {
  const active = bots.filter(b => !b.archivedAt);
  if (active.length === 0) return null;
  const onlineDeviceIds = new Set(devices.filter(d => d.online).map(d => d.deviceId));
  const isOnline = (b: TBot) => Boolean(b.online || onlineDeviceIds.has(b.deviceId));

  if (preferredDeviceId) {
    const preferredPrimaryOnline = active.find(
      b => b.deviceId === preferredDeviceId && b.isPrimary && isOnline(b),
    );
    if (preferredPrimaryOnline) return preferredPrimaryOnline;
    const preferredPrimary = active.find(b => b.deviceId === preferredDeviceId && b.isPrimary);
    if (preferredPrimary) return preferredPrimary;
  }

  const onlinePrimary = active.find(b => b.isPrimary && isOnline(b));
  if (onlinePrimary) return onlinePrimary;

  if (preferredDeviceId) {
    const preferredAny = active.find(b => b.deviceId === preferredDeviceId);
    if (preferredAny) return preferredAny;
  }

  const anyPrimary = active.find(b => b.isPrimary);
  if (anyPrimary) return anyPrimary;

  const anyOnline = active.find(b => isOnline(b));
  return anyOnline ?? active[0];
}

interface GoogleRuleFormValues extends Pick<GoogleRule, 'deviceId' | 'botId' | 'account' | 'source' | 'enabled' | 'instruction'> {
  subjectContains: string;
  calendar: string;
  minutesBefore: string;
}

/** A form edit must leave filters it doesn't expose untouched, except for a paused sender migration. */
export function buildGoogleRuleFormSaveBody(editingRule: GoogleRule | null, form: GoogleRuleFormValues): GoogleRule {
  const clearLegacyFrom = editingRule && isLegacyFromPaused(editingRule);
  return buildGoogleRuleSaveBody({
    id: editingRule?.id,
    deviceId: form.deviceId,
    botId: form.botId,
    account: form.account,
    source: form.source,
    enabled: !clearLegacyFrom && form.enabled,
    from: clearLegacyFrom ? null : undefined,
    instruction: form.instruction.trim(),
    subjectContains: form.subjectContains,
    calendar: form.calendar,
    minutesBefore: parseCalendarMinutesBefore(form.minutesBefore),
  });
}

/** Build a strictly whitelisted payload matching center-server/google-workspace/rules.js SAVE_ALLOWED_FIELDS. */
export function buildGoogleRuleSaveBody(rule: GoogleRule): GoogleRule {
  const body: GoogleRule = {
    deviceId: rule.deviceId,
    botId: rule.botId,
    account: rule.account,
    source: rule.source,
    enabled: Boolean(rule.enabled),
    instruction: rule.instruction,
  };
  if (rule.id) body.id = rule.id;
  if (rule.name) body.name = rule.name;
  if (rule.from === null) body.from = null;
  if (rule.source === 'gmail') {
    if (rule.to !== undefined && (Array.isArray(rule.to) ? rule.to.length > 0 : rule.to.trim().length > 0)) {
      body.to = rule.to;
    }
    if (rule.subjectContains !== undefined) body.subjectContains = rule.subjectContains?.trim() || null;
    if (rule.label && rule.label.trim()) {
      body.label = rule.label.trim();
    }
  } else {
    body.calendar = rule.calendar && rule.calendar.trim() ? rule.calendar.trim() : 'primary';
    if (typeof rule.minutesBefore === 'number' && Number.isFinite(rule.minutesBefore)) {
      body.minutesBefore = Math.max(0, Math.min(1440, Math.round(rule.minutesBefore)));
    }
  }
  return body;
}
