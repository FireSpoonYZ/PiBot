import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { McpClient, StdioTransport, StreamableHttpTransport, toLlmContent } from '@earendil-works/pi-mcp';
import { defineTool } from '@earendil-works/pi-durable';
import { withoutAbortSignal } from '@earendil-works/chord/context';
import {
  GOOGLE_APPROVAL_PRESENTATION_KIND,
  GOOGLE_ASSISTANT_ALLOWED_TOOLS,
  GOOGLE_WORKSPACE_INSTALLATION_ID,
  parseGoogleToolName,
} from '../../center-contract/google-workspace.js';
import { guardGoogleWorkspaceMcpCall } from '../google-workspace-privacy.js';
import { projectToolPresentation } from '../tool-presentation.js';

const MAX_GOOGLE_RESULT_UNITS = 16000;
const THREAD_DRAFT_FIELDS = new Set(['account', 'replyToMessageId', 'body', 'htmlBody']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function scrubApprovalText(text) {
  return text
    .replace(/\bBearer\s+[\w.~+\/-]+=*/gi, 'Bearer [redacted]')
    .replace(/\b(?:access_token|refresh_token|id_token|client_secret|requestState)\s*[=:]\s*[^&\s,;]+/gi, '[redacted]');
}

function googleToolOutput(result) {
  let remaining = MAX_GOOGLE_RESULT_UNITS;
  const output = [];
  for (const block of Array.isArray(result?.content) ? result.content : []) {
    if (block?.type !== 'text' || typeof block.text !== 'string' || !block.text) continue;
    const text = block.text.toWellFormed();
    if (text.length > remaining) {
      output.push({ type: 'text', text: text.slice(0, remaining).toWellFormed() + '\n[truncated]' });
      break;
    }
    output.push({ type: 'text', text });
    remaining -= text.length;
    if (remaining <= 0) break;
  }
  if (!output.length) {
    const text = isPlainObject(result?.structuredContent)
      ? JSON.stringify(result.structuredContent).toWellFormed()
      : '[No text returned by Google.]';
    output.push({ type: 'text', text: text.length > remaining
      ? text.slice(0, remaining).toWellFormed() + '\n[truncated]' : text });
  }
  return output;
}

function googleErrorResult(code, message) {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code, message }) }] };
}

async function isForegroundUserTurn(host, api, context) {
  const run = await host.getRunContext?.(api, context);
  if (run) {
    const events = run.events ?? [];
    return events.length > 0 && (!run.submissionIds || events.length === run.submissionIds.length) &&
      events.every((event) => event.source === 'user' && event.sender?.kind === 'user' &&
        event.channel === 'primary' && event.scopeId == null && event.replyTarget?.kind === 'primary' &&
        !event.originRequestId && !event.dispatchContext);
  }
  const turn = await host.getTurn?.(api, context);
  return turn?.kind === 'primary' && turn.scopeId == null && turn.sender?.kind === 'user' &&
    !turn.sender.sourceType && turn.replyTarget?.kind === 'primary' && !turn.originRequestId && turn.workNativeId === undefined;
}

async function resolveGoogleApproval(result, { host, api, context, botId, toolName, signal, interactiveApproval, check }) {
  let details;
  while (result?.kind === 'input_required') {
    if (!interactiveApproval || !host.googleApproval.hasClient(botId)) {
      result = googleErrorResult('GOOGLE_APPROVAL_UNAVAILABLE', 'This operation requires a supported Google approval card in the current chat.');
      break;
    }
    const pending = projectToolPresentation({ presentation: {
      kind: GOOGLE_APPROVAL_PRESENTATION_KIND, version: 1, status: 'pending',
      challengeId: result.challengeId, account: result.account, product: result.product, toolName: result.toolName,
      title: typeof result.title === 'string' ? scrubApprovalText(result.title).toWellFormed() : undefined,
      message: typeof result.message === 'string' ? scrubApprovalText(result.message).toWellFormed() : undefined,
      choices: Array.isArray(result.choices) ? result.choices.map((choice) => ({
        value: choice?.value, label: choice?.label,
      })) : undefined,
      expiresAt: result.expiresAt,
    } });
    if (!pending || pending.toolName !== toolName) {
      result = googleErrorResult('GOOGLE_APPROVAL_INVALID', 'Google returned an invalid approval form.');
      break;
    }
    const { kind, version, challengeId, account, product, choices, expiresAt } = pending;
    const card = { kind, version, challengeId, account, product, toolName };
    let waiter;
    let selectedChoice;
    let status = 'error';
    try {
      waiter = host.googleApproval.createPending({ challengeId, botId, callId: api.callId, choices, expiresAt, signal });
      signal.throwIfAborted();
      await api.details({ presentation: pending }, context);
      const decision = await waiter.result;
      if (decision.status === 'expired') {
        status = 'expired';
        result = googleErrorResult('GOOGLE_APPROVAL_EXPIRED', 'The Google approval expired.');
      } else if (decision.status === 'cancelled') {
        status = 'cancelled';
        result = googleErrorResult('GOOGLE_APPROVAL_CANCELLED', 'The Google approval was cancelled.');
      } else {
        selectedChoice = decision.choice;
        await api.details({ presentation: { ...card, status: 'submitting' } }, context);
        signal.throwIfAborted();
        check();
        result = await host.centerClient.resumeCapabilityApproval(GOOGLE_WORKSPACE_INSTALLATION_ID, botId, {
          callId: api.callId, challengeId, ...decision,
        }, { signal });
        signal.throwIfAborted();
        check();
        if (decision.cancelled) {
          status = 'cancelled';
          result = googleErrorResult('GOOGLE_APPROVAL_CANCELLED', 'The Google approval was cancelled.');
        } else {
          status = /^(deny|denied|reject|decline)(?:[_-].*)?$/i.test(selectedChoice) ? 'denied'
            : result?.isError === true ? 'error' : 'approved';
        }
      }
    } catch (error) {
      status = signal.aborted ? 'cancelled' : error?.code === 'GOOGLE_APPROVAL_EXPIRED' ? 'expired' : 'error';
      result = googleErrorResult(error?.code === 'GOOGLE_APPROVAL_EXPIRED' ? error.code : 'GOOGLE_APPROVAL_FAILED',
        status === 'expired' ? 'The Google approval expired.' : 'The Google approval did not complete.');
    } finally {
      waiter?.cancel();
      details = { presentation: { ...card, status, ...(selectedChoice ? { selectedChoice } : {}) } };
      await api.details(details, withoutAbortSignal(context)).catch(() => {});
    }
  }
  return { result, details };
}

function credential(credentials, ref) {
  if (typeof credentials[ref] !== 'string') throw fail('MCP_CREDENTIAL_MISSING', 'MCP credential is unavailable.');
  return credentials[ref];
}

function applyRefs(values, refs, credentials) {
  const result = { ...values };
  for (const [name, ref] of Object.entries(refs ?? {})) result[name] = credential(credentials, ref);
  return result;
}

function packagePath(root, path) {
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (isAbsolute(path) || rel === '..' || rel.startsWith('..' + sep)) {
    throw fail('INVALID_ARGUMENT', 'MCP package entry must be within its package.');
  }
  return target;
}

async function transportFor(config, credentials, packageRoot) {
  const transport = config.transport ?? (config.url ? 'http' : 'stdio');
  if (transport === 'http') {
    if (config.oauth) throw fail('MCP_OAUTH_CENTER_REQUIRED', 'OAuth MCP must be hosted by the center.');
    const headers = { ...config.headers };
    for (const [name, ref] of Object.entries(config.headerRefs ?? {})) {
      for (const key of Object.keys(headers)) if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
      headers[name] = credential(credentials, ref);
    }
    if (config.apiKeyRef && !Object.keys(headers).some(key => key.toLowerCase() === 'authorization')) {
      headers.Authorization = 'Bearer ' + credential(credentials, config.apiKeyRef);
    }
    return new StreamableHttpTransport({ url: config.url, headers });
  }
  if (transport !== 'stdio') throw fail('INVALID_ARGUMENT', 'Unsupported MCP transport.');
  let command = config.command;
  let args = config.args ?? [];
  if (!command) {
    const pkg = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8'));
    const bins = typeof pkg.bin === 'string' ? { [pkg.name]: pkg.bin } : (pkg.bin ?? {});
    const keys = Object.keys(bins);
    const selected = config.bin ?? (keys.length === 1 ? keys[0] : undefined);
    if (!selected || typeof bins[selected] !== 'string') {
      throw fail('MCP_BIN_REQUIRED', 'Select a package bin or configure a command.');
    }
    const entry = packagePath(packageRoot, bins[selected]);
    const script = await readFile(entry, 'utf8');
    if (!/\.(?:cjs|mjs|js)$/i.test(entry) && !/^#![^\r\n]*\bnode(?:\s|$)/.test(script)) {
      throw fail('MCP_BIN_UNSUPPORTED', 'Automatic MCP package bin must be JavaScript.');
    }
    command = process.execPath;
    args = [entry, ...args];
  }
  return new StdioTransport({
    command, args, cwd: config.cwd ?? packageRoot,
    env: applyRefs(config.env, config.envRefs, credentials), inheritEnv: true,
  });
}

const MAX_TOOL_NAME_LENGTH = 64;
const MAX_SERVER_SLUG_LENGTH = 24;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HTTP_PACKAGE_ID_RE = /^http-[0-9a-f]{64}$/i;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const STRIP_AFFIX_TOKENS = new Set(['mcp', 'server', 'mcpserver']);
const GENERIC_SERVER_SLUGS = new Set([
  'mcp', 'server', 'mcp_server', 'server_mcp', 'fastmcp', 'default', 'stdio',
  'http', 'https', 'sse', 'streamable', 'streamable_http', 'local', 'remote',
  'unknown', 'service', 'client', 'app',
]);
const GENERIC_HOST_LABELS = new Set([
  'www', 'mcp', 'api', 'app', 'sse', 'rpc', 'gateway', 'server', 'proxy',
  'cloud', 'svc', 'service', 'staging', 'prod', 'dev', 'beta', 'v1', 'v2',
]);
const GENERIC_TLDS = new Set([
  'com', 'org', 'net', 'io', 'ai', 'dev', 'app', 'co', 'cn', 'jp', 'uk', 'de',
  'fr', 'me', 'sh', 'gg', 'xyz', 'cloud', 'tech', 'info', 'cc', 'tv', 'so',
  'to', 'is', 'run', 'tools', 'site', 'online', 'work', 'internal', 'local',
  'localhost', 'lan', 'home', 'arpa', 'edu', 'gov',
]);
const GENERIC_PATH_SEGMENTS = new Set([
  'mcp', 'sse', 'rpc', 'api', 'v1', 'v2', 'v3', 'stream', 'messages', 'message',
  'http', 'endpoint', 'server', 'default', 'connect',
]);
const GENERIC_RUNTIMES = new Set([
  'node', 'nodejs', 'npx', 'npm', 'pnpm', 'pnpx', 'yarn', 'bun', 'bunx', 'deno',
  'python', 'python3', 'py', 'uv', 'uvx', 'pip', 'pipx', 'sh', 'bash', 'zsh',
  'cmd', 'powershell', 'pwsh', 'env', 'tsx', 'ts_node',
]);

function shortHash(value, length = 8) {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

function truncateSlug(slug, maxLen) {
  if (slug.length <= maxLen) return slug;
  const cut = slug.slice(0, maxLen);
  if (slug[maxLen] === '_') return cut.replace(/_+$/, '');
  const lastSep = cut.lastIndexOf('_');
  const clean = lastSep >= Math.floor(maxLen / 2) ? cut.slice(0, lastSep) : cut;
  return clean.replace(/_+$/, '') || cut.replace(/_+$/, '');
}

function tokenizeLower(raw) {
  if (typeof raw !== 'string') return [];
  return raw.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function stripAffixTokens(tokens) {
  let start = 0;
  let end = tokens.length;
  while (start < end && STRIP_AFFIX_TOKENS.has(tokens[start])) start += 1;
  while (end > start && STRIP_AFFIX_TOKENS.has(tokens[end - 1])) end -= 1;
  return tokens.slice(start, end);
}

function cleanServerCandidate(raw, { allowGeneric = false } = {}) {
  const tokens = tokenizeLower(raw);
  if (!tokens.length) return '';
  const stripped = stripAffixTokens(tokens);
  const effective = stripped.length ? stripped : (allowGeneric ? tokens : []);
  if (!effective.length) return '';
  const joined = effective.join('_');
  if (!allowGeneric && GENERIC_SERVER_SLUGS.has(joined)) return '';
  return truncateSlug(joined, MAX_SERVER_SLUG_LENGTH);
}

function extractPackageServerSlug(packageName) {
  if (typeof packageName !== 'string') return '';
  const trimmed = packageName.trim();
  if (!trimmed || HTTP_PACKAGE_ID_RE.test(trimmed)) return '';
  if (trimmed.startsWith('@') && trimmed.includes('/')) {
    const slash = trimmed.indexOf('/');
    const scope = trimmed.slice(1, slash);
    const pkg = trimmed.slice(slash + 1);
    return cleanServerCandidate(pkg) || cleanServerCandidate(scope);
  }
  return cleanServerCandidate(trimmed);
}

function extractUrlServerSlug(urlValue) {
  if (typeof urlValue !== 'string' || !urlValue.trim()) return '';
  let parsed;
  try { parsed = new URL(urlValue.trim()); } catch { return ''; }
  const host = parsed.hostname.toLowerCase();
  const isIpOrLocal = !host || host === 'localhost' || host.endsWith('.localhost') ||
    host.includes(':') || IPV4_RE.test(host);
  if (!isIpOrLocal) {
    const labels = host.split('.').filter(Boolean);
    while (labels.length > 1 && GENERIC_TLDS.has(labels[labels.length - 1])) {
      labels.pop();
    }
    const meaningful = labels.filter((label) => !GENERIC_HOST_LABELS.has(label));
    if (meaningful.length) {
      const slug = cleanServerCandidate(meaningful[0]);
      if (slug) return slug;
    }
  }
  for (const segment of parsed.pathname.split('/').filter(Boolean)) {
    const tokens = tokenizeLower(segment);
    if (!tokens.length || tokens.every((token) => GENERIC_PATH_SEGMENTS.has(token))) continue;
    const slug = cleanServerCandidate(segment);
    if (slug) return slug;
  }
  return '';
}

function extractCommandServerSlug(bin, command) {
  if (typeof bin === 'string' && bin.trim()) {
    const slug = cleanServerCandidate(bin);
    if (slug && !GENERIC_RUNTIMES.has(slug)) return slug;
  }
  if (typeof command === 'string' && command.trim()) {
    const base = command.trim().split(/[\\/]/).pop() ?? '';
    const withoutExt = base.replace(/\.(?:exe|cmd|bat|sh|js|mjs|cjs|ts|py)$/i, '');
    const tokens = tokenizeLower(withoutExt);
    if (tokens.length && !GENERIC_RUNTIMES.has(tokens.join('_'))) {
      const slug = cleanServerCandidate(withoutExt);
      if (slug && !GENERIC_RUNTIMES.has(slug)) return slug;
    }
  }
  return '';
}

function disambiguateServerSlug(serverSlug, installationId) {
  const idSuffix = shortHash(String(installationId ?? ''), 6);
  const maxBase = MAX_SERVER_SLUG_LENGTH - idSuffix.length - 1;
  const base = truncateSlug(serverSlug, maxBase);
  return `${base}_${idSuffix}`;
}

export function deriveMcpServerSlug(installationId, options = {}) {
  const id = typeof installationId === 'string' ? installationId.trim() : String(installationId ?? '');
  const base =
    cleanServerCandidate(options.serverName) ||
    extractPackageServerSlug(options.packageName) ||
    extractUrlServerSlug(options.url) ||
    cleanServerCandidate(options.displayName) ||
    extractCommandServerSlug(options.bin, options.command) ||
    (!UUID_RE.test(id) && !HTTP_PACKAGE_ID_RE.test(id) ? cleanServerCandidate(id) : '') ||
    cleanServerCandidate(options.serverName, { allowGeneric: true }) ||
    ('s' + shortHash(id, 7));
  return options.disambiguate === true ? disambiguateServerSlug(base, id) : base;
}

function sanitizeRemoteToolSegment(remoteName) {
  if (typeof remoteName !== 'string') return '';
  return remoteName
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function mcpToolName(installationId, botId, remoteName, options = {}) {
  const id = typeof installationId === 'string' ? installationId : String(installationId ?? '');
  const rawRemote = typeof remoteName === 'string' ? remoteName : String(remoteName ?? '');
  const google = id === GOOGLE_WORKSPACE_INSTALLATION_ID ? parseGoogleToolName(rawRemote) : null;
  const serverSlug = google
    ? (options.disambiguate === true ? disambiguateServerSlug(google.product, id) : google.product)
    : deriveMcpServerSlug(id, options);
  const rawTool = google ? google.upstreamName : rawRemote;
  const toolSlug = sanitizeRemoteToolSegment(rawTool);
  const toolHash = shortHash(JSON.stringify([id, rawRemote]), 8);
  const prefix = `mcp__${serverSlug}__`;
  if (!toolSlug) {
    return `${prefix}tool_${toolHash}`;
  }
  const candidate = `${prefix}${toolSlug}`;
  if (candidate.length <= MAX_TOOL_NAME_LENGTH && options.forceToolHash !== true) {
    return candidate;
  }
  const maxToolLen = MAX_TOOL_NAME_LENGTH - prefix.length - 1 - toolHash.length;
  const trimmed = toolSlug.slice(0, Math.max(0, maxToolLen)).replace(/_+$/, '');
  return trimmed ? `${prefix}${trimmed}_${toolHash}` : `${prefix}tool_${toolHash}`;
}

function assignMcpToolNames(installationId, botId, tools, options = {}) {
  const baseNames = tools.map((tool) => mcpToolName(installationId, botId, tool.name, options));
  const counts = new Map();
  for (const name of baseNames) {
    const lower = name.toLowerCase();
    counts.set(lower, (counts.get(lower) ?? 0) + 1);
  }
  return tools.map((tool, index) => (
    (counts.get(baseNames[index].toLowerCase()) ?? 0) > 1
      ? mcpToolName(installationId, botId, tool.name, { ...options, forceToolHash: true })
      : baseNames[index]
  ));
}

export async function createMcpDriver({ installationId, version, target, packageRoot, host }) {
  const bots = new Set();
  const isGoogleWorkspace = target === 'center' && installationId === GOOGLE_WORKSPACE_INSTALLATION_ID;
  return {
    async forBot(context) {
      const { botId, effectiveConfig, credentials } = context;
      const assistant = effectiveConfig?.proactiveAssistant;
      const isDedicated = () => (assistant?.enabled !== false && (assistant?.mode ?? assistant?.role) === 'dedicated') ||
        host.getProactiveAssistantConfig?.(botId)?.role === 'dedicated';
      const contributions = { tools: [] };
      let client;
      let active = false;
      let closed = false;
      let preparedTools = [];
      let namingHints = {};
      const abort = new AbortController();
      const checkOpen = () => {
        if (closed) throw fail('MCP_CLOSED', 'MCP capability is closed.');
      };
      const check = () => {
        checkOpen();
        host.assertCapabilityAllowed(botId, installationId);
      };
      const listOptions = () => isGoogleWorkspace ? {
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(4000)]),
        interactiveApproval: !isDedicated(), backgroundProactive: isDedicated(),
      } : { signal: abort.signal };
      const listTools = async () => {
        check();
        if (!active) throw fail('MCP_CLOSED', 'MCP capability is not active.');
        let tools;
        try {
          tools = target === 'center'
            ? (await host.centerClient.listCapabilityTools(installationId, botId, listOptions())).tools
            : await client.listTools();
        } catch {
          check();
          throw fail('MCP_UNAVAILABLE', 'MCP connection or tool listing failed.');
        }
        check();
        if (!active) throw fail('MCP_CLOSED', 'MCP capability is not active.');
        return { tools: tools.map(({ name, description, inputSchema }) => ({ name, ...(description ? { description } : {}), inputSchema })) };
      };
      const buildContributions = (disambiguate = false) => {
        const options = disambiguate ? { ...namingHints, disambiguate: true } : namingHints;
        const resolvedNames = assignMcpToolNames(installationId, botId, preparedTools, options);
        contributions.tools = preparedTools.map((tool, index) => defineTool({
          name: resolvedNames[index],
          description: `MCP tool ${tool.name}: ${tool.description ?? ''}`,
          parameters: tool.inputSchema,
          deferred: true,
          replay: 'unsafe',
          async execute(args, api, invocation) {
            invocation.abortSignal?.throwIfAborted();
            check();
            const owner = await host.resolveConversationBot(api.conversationId);
            invocation.abortSignal?.throwIfAborted();
            check();
            if (owner !== botId) throw fail('MCP_FORBIDDEN', 'MCP tool is not available to this Bot.');
            if (!active) throw fail('MCP_CLOSED', 'MCP capability is not active.');
            const signal = invocation.abortSignal ? AbortSignal.any([invocation.abortSignal, abort.signal]) : abort.signal;
            let policy;
            if (isGoogleWorkspace) {
              // Missing or mixed provenance is never authority for interactive approval.
              const foreground = await isForegroundUserTurn(host, api, invocation).catch(() => false);
              const backgroundProactive = isDedicated() || !foreground;
              const interactiveApproval = !backgroundProactive && host.googleApproval?.hasClient(botId) === true;
              if (backgroundProactive && !GOOGLE_ASSISTANT_ALLOWED_TOOLS.includes(tool.name)) {
                throw fail('FORBIDDEN', `Tool ${tool.name} is not allowed in background Google Workspace runs.`);
              }
              // On an ordinary Bot, Center has no dedicated-assistant binding to enforce thread-only drafts.
              if (backgroundProactive && tool.name === 'gmail__create_draft' && (
                typeof args?.replyToMessageId !== 'string' || !args.replyToMessageId.trim() ||
                Object.keys(args).some((key) => !THREAD_DRAFT_FIELDS.has(key)))) {
                throw fail('FORBIDDEN', 'Background Google drafts must be replies in an existing thread.');
              }
              policy = { backgroundProactive, interactiveApproval };
            }
            signal.throwIfAborted();
            check();
            // No Google data is requested until its conversation boundary is durable.
            await guardGoogleWorkspaceMcpCall({
              installationId, target, conversationId: api.conversationId, host, callContext: invocation,
            });
            signal.throwIfAborted();
            check();
            let result;
            try {
              result = target === 'center'
                ? await host.centerClient.callCapabilityTool(installationId, botId, tool.name, args, api.callId, { signal, ...policy })
                : await client.callTool(tool.name, args, { signal });
            } catch (error) {
              if (!isGoogleWorkspace) throw error;
              signal.throwIfAborted();
              check();
              const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
                ? error.code : 'GOOGLE_UNAVAILABLE';
              result = googleErrorResult(code, 'Google Workspace could not complete this operation.');
            }
            signal.throwIfAborted();
            check();
            if (!isGoogleWorkspace) return { output: toLlmContent(result), isError: result.isError === true };
            const settled = await resolveGoogleApproval(result, {
              host, api, context: invocation, botId, toolName: tool.name, signal, ...policy, check,
            });
            const choices = settled.result?.isError === true && settled.result._meta?.['pibot/accountChoices'];
            let { details } = settled;
            if (!details && Array.isArray(choices)) {
              const presentation = projectToolPresentation({ presentation: {
                kind: 'google-account-select', version: 1, installationId, botId,
                status: 'pending', toolName: tool.name, accounts: choices,
              } });
              if (presentation) details = { presentation };
            }
            signal.throwIfAborted();
            check();
            return {
              output: googleToolOutput(settled.result), isError: settled.result?.isError === true,
              ...(details ? { details } : {}),
            };
          },
        }));
      };
      const inputSchema = { type: 'object', properties: {}, additionalProperties: false };
      const bot = {
        durableContributions: contributions,
        requestContributions: {},
        discoveryFailed: false,
        actions: {
          listTools: { inputSchema, execute: listTools },
          validate: { inputSchema, async execute() { await listTools(); return { ok: true, message: 'Connection successful' }; } },
        },
        disambiguateTools() {
          buildContributions(true);
        },
        async prepare() {
          checkOpen();
          bot.discoveryFailed = false;
          let tools;
          let serverName;
          let packageName;
          let displayName;
          try {
            if (target === 'center') {
              const listed = await host.centerClient.listCapabilityTools(installationId, botId, listOptions());
              tools = listed?.tools;
              serverName = listed?.serverName;
              packageName = listed?.packageId;
              displayName = listed?.displayName;
            } else {
              const transport = await transportFor(effectiveConfig, credentials, packageRoot);
              client = new McpClient({ name: 'e-launcher', version, requestTimeoutMs: effectiveConfig.timeoutMs });
              await client.connect(transport);
              tools = await client.listTools();
              serverName = client.serverInfo?.name;
              if (packageRoot) {
                try {
                  const pkg = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8'));
                  if (typeof pkg?.name === 'string') packageName = pkg.name;
                } catch { /* package.json is optional for non-npm host MCPs */ }
              }
            }
            checkOpen();
            if (isGoogleWorkspace) {
              const discovered = new Map();
              for (const tool of Array.isArray(tools) ? tools : []) {
                if (!parseGoogleToolName(tool?.name) || !isPlainObject(tool.inputSchema)) continue;
                discovered.set(tool.name, tool);
              }
              tools = [...discovered.values()];
              if (!tools.length) console.warn('Google Workspace has no available tools; continuing without them.');
            }
          } catch (error) {
            await client?.close();
            client = undefined;
            checkOpen();
            if (isGoogleWorkspace) {
              bot.discoveryFailed = true;
              console.warn('Google Workspace tool discovery failed; continuing without it.');
              return;
            }
            if (error?.code === 'MCP_OAUTH_CENTER_REQUIRED' || error?.code === 'MCP_CREDENTIAL_MISSING' ||
                error?.code === 'MCP_BIN_REQUIRED' || error?.code === 'MCP_BIN_UNSUPPORTED' ||
                error?.code === 'INVALID_ARGUMENT') throw error;
            throw fail('MCP_UNAVAILABLE', 'MCP connection or tool listing failed.');
          }
          preparedTools = Array.isArray(tools) ? tools : [];
          namingHints = {
            serverName,
            packageName,
            displayName,
            url: effectiveConfig?.url,
            bin: effectiveConfig?.bin,
            command: effectiveConfig?.command,
          };
          buildContributions(false);
        },
        async activate() { checkOpen(); active = true; },
        async quiesce() { active = false; closed = true; abort.abort(); await client?.close(); },
        async close() { await bot.quiesce(); bots.delete(bot); },
      };
      bots.add(bot);
      return bot;
    },
    async close() { await Promise.all([...bots].map(bot => bot.close())); },
  };
}
