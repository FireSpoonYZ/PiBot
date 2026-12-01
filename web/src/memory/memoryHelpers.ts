// Pure UI helper functions for PiBot 3-tier unified Memory Policy.
// Type-only imports ensure compatibility with both Node 26 native TS stripping and Vite/tsc bundlers.
import type { BotMemoryOverrideMode, MemoryMode } from './types';

export type MemoryTranslateFn = (zh: string, en: string) => string;

export type HindsightBaseUrlErrorCode = 'EMPTY' | 'INVALID_URL' | 'HTTPS_REQUIRED';

export type HindsightBaseUrlValidationResult =
  | { ok: true; normalized: string }
  | { ok: false; code: HindsightBaseUrlErrorCode };

export interface MemoryDraftSnapshot {
  mode: MemoryMode | BotMemoryOverrideMode;
  hindsightConfig?: Record<string, unknown> | null;
}

const FILE_MEMORY_PACKAGE_ID = 'e-launcher.file-memory';
const HINDSIGHT_PACKAGE_ID = 'e-launcher.hindsight';

export function isMemoryPluginPackageId(packageId?: string | null): boolean {
  return packageId === FILE_MEMORY_PACKAGE_ID || packageId === HINDSIGHT_PACKAGE_ID;
}

/**
 * Validate a Hindsight service base URL matching plugins/hindsight/hindsight-client.js:79-102:
 * - Allows https:// or loopback http:// (localhost, 127.0.0.1, [::1])
 * - Forbids embedded credentials (username/password), query string, and hash fragment
 * - Trims trailing slashes
 */
export function validateHindsightBaseUrl(raw: string): HindsightBaseUrlValidationResult {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) {
    return { ok: false, code: 'EMPTY' };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, code: 'INVALID_URL' };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, code: 'INVALID_URL' };
  }
  if (url.username || url.password) {
    return { ok: false, code: 'INVALID_URL' };
  }
  if (url.search || url.hash || trimmed.includes('?') || trimmed.includes('#')) {
    return { ok: false, code: 'INVALID_URL' };
  }

  if (url.protocol === 'http:') {
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
      return { ok: false, code: 'HTTPS_REQUIRED' };
    }
  }

  return {
    ok: true,
    normalized: url.href.replace(/\/+$/, ''),
  };
}

export function formatHindsightBaseUrlError(
  code: HindsightBaseUrlErrorCode,
  t: MemoryTranslateFn,
): string {
  switch (code) {
    case 'EMPTY':
      return t('请填写有效的 Hindsight 服务地址（如 http://localhost:8888 或 https://...）后方可生效。', 'Enter a valid Hindsight service URL (e.g. http://localhost:8888 or https://...) before enabling.');
    case 'HTTPS_REQUIRED':
      return t('远端 Hindsight 服务必须使用 https://；仅本机回环地址（localhost / 127.0.0.1 / [::1]）允许使用 http://。', 'Remote Hindsight endpoints must use https://; http:// is only allowed for loopback addresses (localhost / 127.0.0.1 / [::1]).');
    case 'INVALID_URL':
      return t('Hindsight 服务地址格式无效，且不能包含用户名、密码、查询参数或锚点。', 'Invalid Hindsight URL. Credentials, query parameters, and fragments are not allowed.');
  }
}

export function resolveEffectiveMemoryMode(
  globalMode: MemoryMode,
  overrideMode: BotMemoryOverrideMode,
): MemoryMode {
  return overrideMode ?? globalMode;
}

export function getCrossBackendSwitchNotice(
  prevMode: MemoryMode,
  nextMode: MemoryMode,
): boolean {
  return (
    (prevMode === 'file' && nextMode === 'hindsight') ||
    (prevMode === 'hindsight' && nextMode === 'file')
  );
}

export function formatCrossBackendSwitchMessage(
  prevMode: MemoryMode,
  nextMode: MemoryMode,
  t: MemoryTranslateFn,
): string {
  if (prevMode === 'file' && nextMode === 'hindsight') {
    return t('已切换至 Hindsight Base：原本地文件记忆（notes.json）仍会保留在设备中，两种后端数据相互独立，切换不会自动迁移或删除。', 'Switched to Hindsight Base: existing local file notes (notes.json) remain untouched on the device. Both backends stay independent without automatic migration or deletion.');
  }
  if (prevMode === 'hindsight' && nextMode === 'file') {
    return t('已切换至文件 Base：原 Hindsight 远端记忆库保持不变，两种后端数据相互独立，切换不会自动迁移或删除。', 'Switched to File Base: existing remote Hindsight memory remains untouched. Both backends stay independent without automatic migration or deletion.');
  }
  return '';
}

/**
 * Strip empty/whitespace strings, undefined, null, and non-finite numbers cleanly
 * while keeping valid strings (trimmed), booleans (including false), and finite numbers.
 */
export function normalizeHindsightDraft(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return out;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) continue;
      out[key] = trimmed;
      continue;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) continue;
      out[key] = value;
      continue;
    }
    if (typeof value === 'boolean') {
      out[key] = value;
      continue;
    }
    out[key] = value;
  }
  return out;
}

export function formatMemoryModeLabel(
  mode: MemoryMode,
  t: MemoryTranslateFn,
): string {
  switch (mode) {
    case 'off':
      return t('关闭', 'Off');
    case 'file':
      return t('文件 Base', 'File Base');
    case 'hindsight':
      return t('Hindsight Base', 'Hindsight Base');
  }
}

function stableDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => stableDeepEqual(item, b[idx]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA);
    const keysB = Object.keys(recB);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      key => Object.prototype.hasOwnProperty.call(recB, key) && stableDeepEqual(recA[key], recB[key]),
    );
  }
  return false;
}

export function isMemoryDraftDirty(
  saved: MemoryDraftSnapshot,
  draft: MemoryDraftSnapshot,
): boolean {
  if (saved.mode !== draft.mode) return true;
  const normSaved = normalizeHindsightDraft(saved.hindsightConfig ?? {});
  const normDraft = normalizeHindsightDraft(draft.hindsightConfig ?? {});
  return !stableDeepEqual(normSaved, normDraft);
}

export function readHindsightProjectId(config: Record<string, unknown> | null | undefined): string {
  if (!config || typeof config !== 'object') return '';
  if (typeof config.projectId === 'string' && config.projectId.trim()) {
    return config.projectId.trim();
  }
  if (typeof config.topic === 'string' && config.topic.trim()) {
    return config.topic.trim();
  }
  return '';
}
