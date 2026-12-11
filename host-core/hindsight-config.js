// Legacy Host settings use a narrower schema than the independently distributed plugin.
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_REFLECT_TIMEOUT_MS = 120_000;
// Upper bound the control transports align their Hindsight deadlines with.
const HINDSIGHT_MAX_TIMEOUT_MS = 120_000;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_SAFE_TOKEN_RE = /^[\x21-\x7E]+$/;

class HindsightClientError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'HindsightClientError';
    this.code = code;
  }
}

function clientError(code, message) {
  return new HindsightClientError(code, message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeBaseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw clientError('INVALID_ARGUMENT', 'hindsight baseUrl is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw clientError('INVALID_ARGUMENT', 'hindsight baseUrl must use http or https');
  }
  if (url.username || url.password) {
    throw clientError('INVALID_ARGUMENT', 'hindsight baseUrl must not contain credentials');
  }
  if (url.search || url.hash) {
    throw clientError('INVALID_ARGUMENT', 'hindsight baseUrl must not contain query or fragment');
  }
  if (url.protocol === 'http:') {
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
      throw clientError('INVALID_ARGUMENT', 'hindsight http baseUrl must target loopback');
    }
  }
  return url.href.replace(/\/+$/, '');
}

function normalizeTimeout(value, name) {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > HINDSIGHT_MAX_TIMEOUT_MS
  ) {
    throw clientError(
      'INVALID_ARGUMENT',
      `${name} must be a positive safe integer <= ${HINDSIGHT_MAX_TIMEOUT_MS}`,
    );
  }
  return value;
}

/**
 * 纯 Hindsight 配置校验：不读环境变量/文件/网络。
 * undefined -> undefined；拒 null/非 plain/未知 key；baseUrl 沿用原规则；
 * apiKeyEnv 只校验名称，sharedMemory 默认 false。
 * 超时只在显式提供时进入归一化结果，避免把默认值写进既有 seed/CAS 形状。
 */
export function normalizeHindsightConfig(value) {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw clientError('INVALID_ARGUMENT', 'hindsight options must be a plain object');
  }
  const allowed = new Set([
    'baseUrl',
    'apiKeyEnv',
    'sharedMemory',
    'timeoutMs',
    'reflectTimeoutMs',
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw clientError('INVALID_ARGUMENT', `unknown hindsight option key: ${key}`);
    }
  }
  if (typeof value.baseUrl !== 'string' || value.baseUrl.length === 0) {
    throw clientError('INVALID_ARGUMENT', 'hindsight baseUrl is required');
  }
  const baseUrl = normalizeBaseUrl(value.baseUrl);
  let apiKeyEnv;
  if (value.apiKeyEnv !== undefined) {
    if (typeof value.apiKeyEnv !== 'string' || !ENV_NAME_RE.test(value.apiKeyEnv)) {
      throw clientError('INVALID_ARGUMENT', 'hindsight apiKeyEnv must be a standard environment variable name');
    }
    apiKeyEnv = value.apiKeyEnv;
  }
  let sharedMemory = false;
  if (value.sharedMemory !== undefined) {
    if (typeof value.sharedMemory !== 'boolean') {
      throw clientError('INVALID_ARGUMENT', 'hindsight sharedMemory must be a boolean');
    }
    sharedMemory = value.sharedMemory;
  }
  const normalized = { baseUrl, sharedMemory };
  if (apiKeyEnv !== undefined) normalized.apiKeyEnv = apiKeyEnv;
  if (value.timeoutMs !== undefined) {
    normalized.timeoutMs = normalizeTimeout(value.timeoutMs, 'timeoutMs');
  }
  if (value.reflectTimeoutMs !== undefined) {
    normalized.reflectTimeoutMs = normalizeTimeout(value.reflectTimeoutMs, 'reflectTimeoutMs');
  }
  return normalized;
}

/**
 * Parse Host-provided hindsight options into a normalized config.
 * Returns null when undefined; rejects null/non-plain/unknown keys.
 * 复用 normalizeHindsightConfig 纯校验后，再在此解析环境变量：
 * 显式 apiKeyEnv 必须是标准环境名且解析为 nonempty header-safe ASCII token；
 * 省略 apiKeyEnv 是受支持的无鉴权本地服务场景。超时在此填默认值。
 */
export function parseHindsightOptions(value) {
  if (value === undefined) return null;
  const normalized = normalizeHindsightConfig(value);
  let apiKey;
  if (normalized.apiKeyEnv !== undefined) {
    const resolved = process.env[normalized.apiKeyEnv];
    if (resolved === undefined || resolved.length === 0 || !HEADER_SAFE_TOKEN_RE.test(resolved)) {
      throw clientError(
        'INVALID_ARGUMENT',
        `hindsight apiKeyEnv ${normalized.apiKeyEnv} must resolve to a nonempty header-safe ASCII token`,
      );
    }
    apiKey = resolved;
  }
  return {
    baseUrl: normalized.baseUrl,
    apiKey,
    sharedMemory: normalized.sharedMemory,
    timeoutMs: normalized.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    reflectTimeoutMs: normalized.reflectTimeoutMs ?? DEFAULT_REFLECT_TIMEOUT_MS,
  };
}
