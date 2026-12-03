// Host owner control and per-Bot tools for the isolated Bot Browser.
import { join } from 'node:path';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { resolveBotIdentity } from './bot-identity.js';
import { messageError } from './message-protocol.js';
import { createBotBrowserService } from './bot-browser/service.js';
import { createDesktopBrowserProvider } from './bot-browser/desktop-provider.js';
import { createAndroidBrowserProvider } from './bot-browser/android-provider.js';
import { browserControlError, normalizeBrowserControl, safeBrowserControlError } from './browser-setup-protocol.js';

const MAX_AUTO_TOOL_TEXT_BYTES = 50 * 1024;
const VALID_CLIENT_ID_RE = /^[A-Za-z0-9:._-]{3,128}$/;

const FORBIDDEN_AGENT_TOOL_NAMES = new Set([
  'browserControl',
  'browser_control',
  'vaultControl',
  'vault_control',
]);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveTrustedCaller(callerContext) {
  const transport = callerContext?.transport === 'relay' ? 'relay' : 'local';
  const rawClientId =
    typeof callerContext?.clientId === 'string' && VALID_CLIENT_ID_RE.test(callerContext.clientId)
      ? callerContext.clientId
      : null;
  const clientId = rawClientId ?? 'local-control:anonymous';
  const rawLabel =
    typeof callerContext?.holderLabel === 'string' && callerContext.holderLabel.trim() !== ''
      ? callerContext.holderLabel.trim().slice(0, 80)
      : (transport === 'relay' ? 'Remote client' : 'Local client');
  return { transport, clientId, holderLabel: rawLabel };
}

function normalizeToolOutput(raw) {
  if (isPlainObject(raw) && Array.isArray(raw.output)) {
    return raw;
  }
  if (isPlainObject(raw) && Array.isArray(raw.content)) {
    const out = { output: raw.content };
    if (raw.isError === true) out.isError = true;
    if (raw.structuredOutput !== undefined) out.structuredOutput = raw.structuredOutput;
    return out;
  }
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? null);
  if (Buffer.byteLength(text, 'utf8') > MAX_AUTO_TOOL_TEXT_BYTES) {
    return {
      output: [{ type: 'text', text: JSON.stringify({ code: 'RESPONSE_TOO_LARGE', message: 'tool output exceeded size limit' }) }],
      isError: true,
    };
  }
  return { output: [{ type: 'text', text }] };
}

function extractToolSpec(rawSpec) {
  if (Array.isArray(rawSpec)) {
    return { tools: rawSpec, sections: [] };
  }
  if (isPlainObject(rawSpec)) {
    return {
      tools: Array.isArray(rawSpec.tools) ? rawSpec.tools : [],
      sections: Array.isArray(rawSpec.sections) ? rawSpec.sections : [],
    };
  }
  return { tools: [], sections: [] };
}

function maybeExtractBrowserTakeoverPresentation(botId, rawResult) {
  const output = isPlainObject(rawResult) && Array.isArray(rawResult.output) ? rawResult.output : null;
  const firstText = output?.find((block) => block?.type === 'text' && typeof block.text === 'string')?.text;
  if (!firstText) return null;
  let parsed;
  try {
    parsed = JSON.parse(firstText);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const needsTakeover =
    parsed.status === 'PAUSED_FOR_HUMAN' ||
    parsed.action === 'requestTakeover' ||
    (parsed.phase === 'human' && parsed.pausedForHuman === true && parsed.sharedInput !== true) ||
    parsed.phase === 'taking' ||
    parsed.phase === 'held';
  if (!needsTakeover) return null;
  const presentation = {
    kind: 'google-browser-takeover',
    version: 1,
    installationId: 'host.bot-browser',
    botId,
  };
  if (typeof parsed.pageId === 'string' && parsed.pageId) presentation.pageId = parsed.pageId;
  if (typeof parsed.phase === 'string' && parsed.phase) presentation.phase = parsed.phase;
  if (typeof parsed.reason === 'string' && parsed.reason) presentation.reason = parsed.reason.slice(0, 300);
  else if (typeof parsed.message === 'string' && parsed.message) presentation.reason = parsed.message.slice(0, 300);
  if (typeof parsed.canStreamInteract === 'boolean') presentation.canStreamInteract = parsed.canStreamInteract;
  return presentation;
}

export async function openRuntimeBrowserSetup({
  host,
  registry,
  getHarness,
  getWorkContexts,
  resolveConversationBot,
  nativeBridge,
  isMaintenance,
  abortBotTurn,
  onBrowserEvent,
  context,
  createBotBrowserService: injectedBrowserFactory,
  createBrowserProvider: injectedProviderFactory,
}) {
  if (injectedBrowserFactory !== undefined && typeof injectedBrowserFactory !== 'function') {
    throw messageError('INVALID_ARGUMENT', 'createBotBrowserService must be a function');
  }
  if (injectedProviderFactory !== undefined && typeof injectedProviderFactory !== 'function') {
    throw messageError('INVALID_ARGUMENT', 'createBrowserProvider must be a function');
  }

  let suspended = false;
  let closed = false;
  let closePromise = null;
  const botExtensions = new Map();
  const browserFactory = injectedBrowserFactory ?? createBotBrowserService;
  const providerFactory = injectedProviderFactory ?? (
    nativeBridge
      ? (opts) => createAndroidBrowserProvider(opts)
      : (opts) => createDesktopBrowserProvider(opts)
  );

  async function verifyAgentConversationIdentity(api, execContext) {
    const harness = typeof getHarness === 'function' ? getHarness() : null;
    if (!harness) {
      throw messageError('BOT_CONTEXT_REQUIRED', 'Host harness is unavailable.');
    }
    const nativeId = api?.conversationId;
    const identity = await resolveBotIdentity(host, harness, nativeId, execContext ?? context);
    if (typeof resolveConversationBot === 'function') {
      const verifiedBotId = await resolveConversationBot(nativeId, execContext ?? context);
      if (verifiedBotId !== identity.botId || identity.deviceId !== host.deviceId) {
        throw messageError('BOT_CONTEXT_REQUIRED', 'Conversation ownership mismatch.');
      }
    }
    return identity;
  }

  async function resolveWorkContextForControl(botId, scopeId) {
    const workContexts = typeof getWorkContexts === 'function' ? getWorkContexts() : null;
    if (!workContexts || typeof workContexts.resolveWorkContext !== 'function') {
      throw messageError('WORK_CONTEXT_NOT_FOUND', 'work context is unavailable');
    }
    const resolved = await workContexts.resolveWorkContext(botId, scopeId);
    if (!resolved?.binding || !resolved?.scope) {
      throw messageError('WORK_CONTEXT_NOT_FOUND', 'work context is not active for this bot');
    }
    return resolved;
  }

  const browserService = await browserFactory({
    host,
    profileRoot: join(host.dataRoot, 'bot-browser', 'profiles'),
    getHarness,
    resolveConversationBot,
    resolveIdentity: verifyAgentConversationIdentity,
    resolveWorkContext: resolveWorkContextForControl,
    createProvider: providerFactory,
    nativeBridge: nativeBridge ?? null,
    isMaintenance,
    onTakeover: async ({ botId }) => {
      if (typeof abortBotTurn === 'function') {
        await abortBotTurn(botId);
      }
    },
    onEvent: (event) => {
      if (typeof onBrowserEvent === 'function') {
        try {
          if (typeof event?.url === 'string') {
            const { url: _privateUrl, ...publicEvent } = event;
            onBrowserEvent(publicEvent);
          } else {
            onBrowserEvent(event);
          }
        } catch { /* observer error must not break state */ }
      }
    },
  });

  if (!browserService || typeof browserService.control !== 'function' || typeof browserService.close !== 'function') {
    if (browserService && typeof browserService.close === 'function') {
      try { await browserService.close(); } catch { /* ignore cleanup error */ }
    }
    throw messageError('INTERNAL', 'createBotBrowserService must return { control, toolsForBot, close }');
  }

  async function resolveOwnerAuthority(botId, scopeId, callerContext, { allowArchived = false } = {}) {
    const bot = host.getBot(botId);
    if (!bot || bot.deviceId !== host.deviceId) {
      throw messageError('BOT_NOT_FOUND', 'bot not found on this host');
    }
    if (bot.archivedAt !== null && bot.archivedAt !== undefined && !allowArchived) {
      throw messageError('BOT_ARCHIVED', 'bot is archived and read-only');
    }
    const caller = resolveTrustedCaller(callerContext);
    if (scopeId === undefined) {
      return Object.freeze({
        authenticated: true,
        role: 'owner',
        actor: 'owner',
        trustedOwner: true,
        trusted: true,
        kind: 'owner',
        transport: caller.transport,
        clientId: caller.clientId,
        holderLabel: caller.holderLabel,
        deviceId: host.deviceId,
        botId: bot.botId,
        conversationId: bot.primaryConversationId,
        scopeId: null,
        conversationKind: 'primary',
      });
    }
    const { scope, binding } = await resolveWorkContextForControl(botId, scopeId);
    return Object.freeze({
      authenticated: true,
      role: 'owner',
      actor: 'owner',
      trustedOwner: true,
      trusted: true,
      kind: 'owner',
      transport: caller.transport,
      clientId: caller.clientId,
      holderLabel: caller.holderLabel,
      deviceId: host.deviceId,
      botId: bot.botId,
      conversationId: binding.conversationId,
      scopeId,
      conversationKind: scope.kind,
    });
  }

  function wrapAgentTool(tool, boundBotId) {
    if (!isPlainObject(tool) || typeof tool.name !== 'string' || tool.name.trim() === '') {
      throw messageError('INTERNAL', 'service tool definition must have a non-empty name');
    }
    if (FORBIDDEN_AGENT_TOOL_NAMES.has(tool.name)) {
      throw messageError('FORBIDDEN', `owner control name cannot be registered as an agent tool: ${tool.name}`);
    }
    const handler = typeof tool.execute === 'function'
      ? 'execute'
      : typeof tool.run === 'function'
        ? 'run'
        : null;
    if (!handler) {
      throw messageError('INTERNAL', `service tool ${tool.name} must provide execute or run`);
    }
    const parameters = tool.parameters ?? tool.inputSchema ?? { type: 'object', properties: {} };
    return defineTool({
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      parameters,
      ...(tool.structuredOutputSchema !== undefined ? { structuredOutputSchema: tool.structuredOutputSchema } : {}),
      ...(tool.outputLimits !== undefined ? { outputLimits: tool.outputLimits } : {}),
      ...(tool.executionMode !== undefined ? { executionMode: tool.executionMode } : {}),
      replay: tool.replay ?? 'unsafe',
      async execute(args, api, invocation) {
        invocation?.abortSignal?.throwIfAborted();
        if (closed || suspended) {
          return {
            output: [{ type: 'text', text: JSON.stringify({ code: 'BROWSER_CLOSED', message: 'service is closed' }) }],
            isError: true,
          };
        }
        const identity = await verifyAgentConversationIdentity(api, invocation);
        if (identity.botId !== boundBotId) {
          throw messageError('BOT_CONTEXT_REQUIRED', 'conversation ownership mismatch');
        }

        const verifiedContext = Object.freeze({
          kind: 'bot',
          role: 'bot',
          actor: 'bot',
          trusted: false,
          trustedOwner: false,
          channel: 'agent',
          deviceId: identity.deviceId,
          botId: identity.botId,
          conversationId: identity.conversationId,
          scopeId: identity.scopeId,
          conversationKind: identity.kind,
          taskId: api?.taskId,
          callId: api?.callId,
          signal: invocation?.abortSignal,
          api,
          invocation,
        });

        const raw = handler === 'execute'
          ? await tool.execute(args, api, invocation, verifiedContext)
          : await tool.run(args, verifiedContext);
        invocation?.abortSignal?.throwIfAborted();
        const normalized = normalizeToolOutput(raw);

        if (typeof api?.details === 'function') {
          const takeoverPresentation = maybeExtractBrowserTakeoverPresentation(boundBotId, normalized);
          if (takeoverPresentation) {
            try {
              await api.details({ presentation: takeoverPresentation }, invocation);
            } catch {
              /* presentation publication is advisory and must not fail the tool result */
            }
          }
        }
        return normalized;
      },
    });
  }

  function buildBotExtension(bot) {
    if (typeof browserService.toolsForBot !== 'function') return null;
    const botContext = Object.freeze({
      host,
      deviceId: host.deviceId,
      botId: bot.botId,
      primaryConversationId: bot.primaryConversationId,
      getHarness,
      resolveConversationBot,
      resolveBotIdentity: verifyAgentConversationIdentity,
      resolveIdentity: verifyAgentConversationIdentity,
      surface: 'agent',
      authority: Object.freeze({
        kind: 'bot',
        role: 'bot',
        actor: 'bot',
        trusted: false,
        trustedOwner: false,
        channel: 'agent',
        deviceId: host.deviceId,
        botId: bot.botId,
      }),
    });
    const { tools, sections } = extractToolSpec(browserService.toolsForBot(botContext));
    if (tools.length === 0 && sections.length === 0) return null;
    const wrappedTools = tools.map((tool) => wrapAgentTool(tool, bot.botId));
    const extension = defineExtension({
      name: `host.bot-browser:${bot.botId}`,
      ...(wrappedTools.length > 0 ? { tools: wrappedTools } : {}),
      ...(sections.length > 0 ? { sections } : {}),
    });
    registry.install(extension);
    return extension;
  }

  function extensionsForBot(botId) {
    if (closed) return [];
    const cached = botExtensions.get(botId);
    if (cached) return cached;
    const bot = host.getBot(botId);
    if (!bot || bot.deviceId !== host.deviceId) return [];
    const extension = buildBotExtension(bot);
    const list = extension ? [extension] : [];
    botExtensions.set(botId, list);
    return list;
  }

  function prepareExistingBots() {
    for (const bot of host.listBots()) {
      if (bot.deviceId === host.deviceId) {
        extensionsForBot(bot.botId);
      }
    }
  }

  async function browserControl(rawInput, callerContext = undefined) {
    if (closed || suspended) {
      throw browserControlError('BROWSER_CLOSED');
    }
    const input = normalizeBrowserControl(rawInput);
    const allowArchived = input.action === 'status' || input.action === 'release';
    const authority = await resolveOwnerAuthority(input.botId, input.scopeId, callerContext, { allowArchived });
    try {
      const result = await browserService.control(input, authority);
      // Defense-in-depth: status queries MUST NEVER expose a lease token to any client.
      if (input.action === 'status' && isPlainObject(result) && Object.hasOwn(result, 'lease')) {
        const { lease: _omitted, ...safeResult } = result;
        return safeResult;
      }
      return result;
    } catch (err) {
      throw safeBrowserControlError(err);
    }
  }

  async function releaseBot(botId) {
    botExtensions.delete(botId);
    if (closed) return;
    try {
      if (typeof browserService.cleanupBot === 'function') {
        await browserService.cleanupBot(botId);
      }
    } catch {
      /* best-effort bot deletion cleanup */
    }
  }

  function suspend() {
    suspended = true;
  }

  function close() {
    suspended = true;
    closed = true;
    closePromise ??= (async () => {
      botExtensions.clear();
      await browserService.close();
    })();
    return closePromise;
  }

  return {
    browserControl,
    extensionsForBot,
    prepareExistingBots,
    releaseBot,
    suspend,
    close,
  };
}
