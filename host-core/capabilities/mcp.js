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

export function mcpToolName(installationId, botId, remoteName) {
  const hash = createHash('sha256').update(JSON.stringify([installationId, botId, remoteName])).digest('hex');
  return 'mcp_' + hash.slice(0, 32);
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
      const inputSchema = { type: 'object', properties: {}, additionalProperties: false };
      const bot = {
        durableContributions: contributions,
        requestContributions: {},
        discoveryFailed: false,
        actions: {
          listTools: { inputSchema, execute: listTools },
          validate: { inputSchema, async execute() { await listTools(); return { ok: true, message: 'Connection successful' }; } },
        },
        async prepare() {
          checkOpen();
          bot.discoveryFailed = false;
          let tools;
          try {
            if (target === 'center') {
              ({ tools } = await host.centerClient.listCapabilityTools(installationId, botId, listOptions()));
            } else {
              const transport = await transportFor(effectiveConfig, credentials, packageRoot);
              client = new McpClient({ name: 'e-launcher', version, requestTimeoutMs: effectiveConfig.timeoutMs });
              await client.connect(transport);
              tools = await client.listTools();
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
          contributions.tools = tools.map(tool => defineTool({
            name: mcpToolName(installationId, botId, tool.name),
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
