import { randomUUID } from 'node:crypto';
import { createParser } from 'eventsource-parser';
import { GOOGLE_MCP_PROTOCOL_VERSION, GOOGLE_PRODUCT_INFO } from '../../center-contract/google-workspace.js';

const GOOGLE_MCP_ORIGINS = new Set(Object.values(GOOGLE_PRODUCT_INFO).map(({ origin }) => origin));

export function scrubGoogleSecrets(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/(\b(?:client_?secret|refresh_?token|access_?token|id_?token|requestState)\b["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"'&,}]+)/gi,
      (match, key) => {
        const quote = match[key.length];
        return quote === '"' || quote === "'" ? `${key}${quote}[redacted]${quote}` : `${key}[redacted]`;
      })
    .replace(/\b(?:ya29\.|1\/\/)[A-Za-z0-9._~+/=-]+/g, '[redacted-token]')
    .replace(/\bGOCSPX-[A-Za-z0-9._~+/=-]+/g, '[redacted-secret]');
}

export class GoogleMcpError extends Error {
  constructor(code, message, { status, rpcCode, retryAfterMs, product } = {}) {
    super(scrubGoogleSecrets(message).slice(0, 600) || code);
    this.name = 'GoogleMcpError';
    this.code = code;
    this.status = status;
    this.rpcCode = rpcCode;
    this.retryAfterMs = retryAfterMs;
    this.product = product;
  }
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function isRpcResponse(message) {
  const id = message?.id;
  if (message?.jsonrpc !== '2.0' || (id !== null && typeof id !== 'string' && !Number.isFinite(id))) return false;
  return Object.hasOwn(message, 'result')
    ? !Object.hasOwn(message, 'error')
    : Number.isInteger(message.error?.code) && typeof message.error.message === 'string';
}

async function readReply(response, id, maxBytes, context) {
  let bytes = 0;
  let json = '';
  let matched;
  let endsWithCr = false;
  const isSse = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream');
  const parser = isSse ? createParser({
    onEvent({ data }) {
      const frame = parseJson(data);
      if (!isRpcResponse(frame)) return;
      if (frame.id === id) matched ??= frame;
    },
  }) : null;
  const decoder = new TextDecoder();
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new GoogleMcpError('GOOGLE_UPSTREAM_ERROR', 'Google MCP response exceeds the size limit.', context);
    const text = decoder.decode(chunk, { stream: true });
    if (!parser) json += text;
    else if (text) {
      parser.feed(text);
      if (matched) return matched;
      endsWithCr = text.endsWith('\r');
    }
  }
  const tail = decoder.decode();
  if (!parser) return parseJson(json + tail);
  // The SSE parser holds a final CR until it can distinguish CR from CRLF.
  if (tail || endsWithCr) parser.feed(tail || '\n');
  return matched;
}

function parseRetryAfter(value) {
  if (!value) return undefined;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000
    : /^[a-z]/i.test(value) ? Date.parse(value) - Date.now() : NaN;
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

function httpErrorCode(response, error) {
  const { status } = response;
  const reasons = [error?.status, error?.reason, error?.message, response.headers.get('www-authenticate'),
    ...[error?.details, error?.errors].flatMap(entries =>
      Array.isArray(entries) ? entries.map(entry => entry?.reason) : []),
    typeof error?.data === 'string' ? error.data : error?.data?.reason,
    error?.data?.message,
  ].filter(value => typeof value === 'string').join(' ');
  if (status === 401 || /\b(?:UNAUTHENTICATED|authError|invalid_token)\b/i.test(reasons)) return 'GOOGLE_AUTH_FAILED';
  if (status === 429 || /\b(?:RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED|userRateLimitExceeded|rateLimitExceeded|quotaExceeded|dailyLimitExceeded)\b/i.test(reasons)) {
    return 'GOOGLE_RATE_LIMITED';
  }
  if (/\b(?:SERVICE_DISABLED|API_DISABLED|accessNotConfigured|has not been used in project|API is disabled)\b/i.test(reasons)) return 'GOOGLE_API_DISABLED';
  if (/\b(?:AdminPolicyBlock|admin_policy_enforced|domainPolicy|domain policy|administrator has blocked|blocked by (?:an |your )?administrator)\b/i.test(reasons)) {
    return 'GOOGLE_ADMIN_BLOCKED';
  }
  if (/\b(?:ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficientPermissions|insufficient_scope|insufficient authentication scopes?)\b/i.test(reasons)) return 'GOOGLE_SCOPE_DENIED';
  if (/\b(?:is_agentic|non[_-]?agentic|agentic[_-]?client|AI-powered agent|not configured for (?:an )?AI(?:-powered)? agent)\b/i.test(reasons)) {
    return 'GOOGLE_INVALID_CLIENT';
  }
  if (status === 403) return 'GOOGLE_FORBIDDEN';
  if (status === 503 || status === 504 || /\b(?:UNAVAILABLE|DEADLINE_EXCEEDED)\b/i.test(reasons)) return 'GOOGLE_UNAVAILABLE';
  if (status === 400 || /\bINVALID_ARGUMENT\b/i.test(reasons)) return 'GOOGLE_INVALID_ARGUMENT';
  return 'GOOGLE_UPSTREAM_ERROR';
}

export async function callGoogleMcp({
  url, product, accessToken, getAccessToken, method, params, clientInfo, elicitationForm = false,
  acceptLanguage, signal, fetchImpl = fetch, timeoutMs = 30_000, maxBytes = 2 * 1024 * 1024,
  retryOn401 = true, allowWriteRetry = false,
}) {
  const rawUrl = url instanceof URL ? url.href : url;
  const endpoint = typeof rawUrl === 'string' && URL.parse(rawUrl);
  // Check the raw authority too: URL parsing normalizes away an explicit :443.
  if (!endpoint || !/^https:\/\/[a-z0-9.-]+\//i.test(rawUrl) || !GOOGLE_MCP_ORIGINS.has(endpoint.origin)
    || !['/mcp/v1', '/mcp/v1self'].includes(endpoint.pathname)) {
    throw new GoogleMcpError('GOOGLE_INVALID_ARGUMENT', 'Invalid Google MCP endpoint.', { product });
  }
  const id = randomUUID();
  const body = JSON.stringify({
    jsonrpc: '2.0', id, method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': GOOGLE_MCP_PROTOCOL_VERSION,
        'io.modelcontextprotocol/clientInfo': clientInfo ?? { name: 'pibot-center', version: '1.0.0' },
        'io.modelcontextprotocol/clientCapabilities': elicitationForm ? { elicitation: { form: {} } } : {},
        ...params?._meta,
      },
    },
  });
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  function send(token) {
    requestSignal.throwIfAborted();
    if (typeof token !== 'string' || !token) throw new GoogleMcpError('GOOGLE_AUTH_FAILED', 'Missing Google access token.', { product });
    return fetchImpl(endpoint.href, {
      method: 'POST', redirect: 'manual', signal: requestSignal, body,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': GOOGLE_MCP_PROTOCOL_VERSION,
        'Mcp-Method': method,
        ...(method === 'tools/call' && typeof params?.name === 'string' ? { 'Mcp-Name': params.name } : {}),
        ...(acceptLanguage ? { 'Accept-Language': acceptLanguage } : {}),
      },
    });
  }
  try {
    requestSignal.throwIfAborted();
    let response = await send(accessToken ?? await getAccessToken?.(false));
    // tools/call may mutate data, so replay it only when the caller explicitly opts in.
    if (response.status === 401 && retryOn401 === true && typeof getAccessToken === 'function'
      && (method !== 'tools/call' || allowWriteRetry === true)) {
      void response.body?.cancel().catch(() => {});
      requestSignal.throwIfAborted();
      response = await send(await getAccessToken(true));
    }
    const { status } = response;
    const context = { status, product, retryAfterMs: parseRetryAfter(response.headers.get('retry-after')) };
    if (response.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
      void response.body?.cancel().catch(() => {});
      throw new GoogleMcpError('GOOGLE_UPSTREAM_ERROR', 'Google MCP returned an unexpected redirect.', context);
    }
    const reply = await readReply(response, id, maxBytes, context);
    const validRpc = isRpcResponse(reply);
    const error = reply?.error;
    const rpcCode = validRpc ? error?.code : undefined;
    const details = { ...context, rpcCode };
    if (rpcCode === -32021) {
      throw new GoogleMcpError('GOOGLE_MISSING_CLIENT_CAPABILITY', 'This Google action requires a client that supports form elicitation.', details);
    }
    if (!response.ok) {
      const code = httpErrorCode(response, error);
      throw new GoogleMcpError(code, error?.message || `Google MCP returned HTTP ${status}.`, details);
    }
    if (!validRpc || reply.id !== id) throw new GoogleMcpError('GOOGLE_UPSTREAM_ERROR', 'Google MCP returned an invalid JSON-RPC response.', context);
    if (error) {
      const code = rpcCode === -32602 || rpcCode === -32600 ? 'GOOGLE_INVALID_ARGUMENT'
        : method === 'tools/call' ? 'GOOGLE_TOOL_ERROR' : 'GOOGLE_UPSTREAM_ERROR';
      throw new GoogleMcpError(code, error.message, details);
    }
    return reply.result;
  } catch (error) {
    if (error instanceof GoogleMcpError) throw error;
    if (typeof error?.code === 'string' && error.code.startsWith('GOOGLE_')) {
      throw new GoogleMcpError(error.code, error.message, { product, status: error.status });
    }
    const message = signal?.aborted ? 'Google MCP request was cancelled.'
      : timeout.aborted ? 'Google MCP request timed out.' : 'Could not reach Google MCP.';
    throw new GoogleMcpError('GOOGLE_UNAVAILABLE', message, { product });
  }
}

export async function listGoogleMcpTools(options) {
  const tools = [];
  let cursor = options.params?.cursor;
  for (let page = 0; page < 10; page += 1) {
    const result = await callGoogleMcp({
      ...options, method: 'tools/list', acceptLanguage: undefined,
      params: cursor === undefined ? options.params : { ...options.params, cursor },
    });
    if (!Array.isArray(result?.tools) || (result.nextCursor != null && typeof result.nextCursor !== 'string')) {
      throw new GoogleMcpError('GOOGLE_UPSTREAM_ERROR', 'Google MCP returned an invalid tool list.', { product: options.product });
    }
    for (const tool of result.tools) tools.push(tool);
    cursor = result.nextCursor;
    if (!cursor) return { tools };
  }
  throw new GoogleMcpError('GOOGLE_UPSTREAM_ERROR', 'Google MCP tool listing exceeded 10 pages.', { product: options.product });
}

export function parseGoogleInputRequired(result) {
  if (result?.resultType !== 'input_required') return null;
  const { requestState } = result;
  const request = result.inputRequests?.approval_choice;
  const { mode, message, requestedSchema } = request?.params ?? {};
  const { title, enum: values, enumNames } = requestedSchema?.properties?.approval_choice ?? {};
  if (request?.method !== 'elicitation/create' || mode !== 'form' || typeof requestState !== 'string' || !requestState.trim()
    || typeof message !== 'string' || !Array.isArray(values) || !values.length
    || values.some(value => typeof value !== 'string' || !value.trim())) {
    throw new GoogleMcpError('GOOGLE_UNSUPPORTED_ELICITATION', 'Google returned an unsupported approval form.');
  }
  const labels = Array.isArray(enumNames) ? enumNames : [];
  const choices = values.map((value, index) => ({ value, label: typeof labels[index] === 'string' ? labels[index] : value }));
  return { requestState, message, title: typeof title === 'string' && title ? title : 'Google approval required', choices };
}

export function buildGoogleApprovalResumeParams({ toolName, args, requestState, choice, cancelled = false }) {
  return {
    name: toolName, arguments: args ?? {}, requestState,
    inputResponses: { approval_choice: cancelled ? { action: 'cancel' } : { action: 'accept', content: { approval_choice: choice } } },
  };
}
