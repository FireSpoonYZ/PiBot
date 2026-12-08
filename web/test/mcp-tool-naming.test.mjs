import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { openCenterExecution } from '../../center-server/execution.js';
import { createMcpDriver, deriveMcpServerSlug, mcpToolName } from '../../host-core/capabilities/mcp.js';
import { createPluginManager } from '../../host-core/plugins/manager.js';
import { GOOGLE_WORKSPACE_INSTALLATION_ID } from '../../center-contract/google-workspace.js';
import { createRegistry, defineExtension, defineTool } from '../../host-core/node_modules/@earendil-works/pi-durable/dist/index.js';
import {
  formatBotToolStatusLabel,
  formatToolDisplayName,
  parseMcpToolDisplayName,
  resolveToolDisplayParts,
} from '../src/botToolActivity.ts';
import { parseHistoryEntries } from '../src/chatTurnModel.ts';
import { summarizeToolCalls } from '../src/chat-enhancements/semanticTools.ts';

const VALID_PROVIDER_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const tZh = (zh, _en) => zh;
const tEn = (_zh, en) => en;

test('deriveMcpServerSlug resolves readable server slugs in priority order and avoids generic/UUID noise', () => {
  const uuid = '550e8400-e29b-41d4-a716-446655440000';

  // 1. Non-generic serverInfo.name wins and strips redundant mcp/server affixes without corrupting words.
  assert.equal(deriveMcpServerSlug(uuid, { serverName: 'tavily-mcp', url: 'https://other.example.com/mcp' }), 'tavily');
  assert.equal(deriveMcpServerSlug(uuid, { serverName: 'github-mcp-server' }), 'github');
  assert.equal(deriveMcpServerSlug(uuid, { serverName: 'mcp-server-fetch' }), 'fetch');
  assert.equal(deriveMcpServerSlug(uuid, { serverName: 'Context7' }), 'context7');
  assert.equal(deriveMcpServerSlug(uuid, { serverName: 'observer' }), 'observer');

  // 2. Generic serverInfo.name falls through to npm package name (scoped and unscoped).
  assert.equal(deriveMcpServerSlug(uuid, { serverName: 'FastMCP', packageName: '@modelcontextprotocol/server-github' }), 'github');
  assert.equal(deriveMcpServerSlug(uuid, { serverName: 'mcp-server', packageName: '@playwright/mcp' }), 'playwright');
  assert.equal(deriveMcpServerSlug(uuid, { serverName: 'FastMCP', packageName: '@upstash/context7-mcp' }), 'context7');

  // 3. HTTP hash packageId is ignored; falls through to URL hostname or meaningful path segment.
  const httpPkgId = 'http-' + 'a'.repeat(64);
  assert.equal(
    deriveMcpServerSlug(uuid, { serverName: 'FastMCP', packageName: httpPkgId, url: 'https://mcp.tavily.com/mcp' }),
    'tavily',
  );
  assert.equal(
    deriveMcpServerSlug(uuid, { serverName: 'mcp-server', packageName: httpPkgId, url: 'https://api.githubcopilot.com/mcp/' }),
    'githubcopilot',
  );
  assert.equal(
    deriveMcpServerSlug(uuid, { serverName: 'FastMCP', packageName: httpPkgId, url: 'http://127.0.0.1:8080/bangumi/mcp' }),
    'bangumi',
  );

  // 4. Localhost/IP with no meaningful path falls through to ASCII displayName, then stdio bin/command.
  assert.equal(
    deriveMcpServerSlug(uuid, { serverName: 'FastMCP', url: 'http://127.0.0.1:8080/mcp', displayName: 'Bangumi 番组' }),
    'bangumi',
  );
  assert.equal(
    deriveMcpServerSlug(uuid, { serverName: 'FastMCP', command: 'node', bin: 'exa-mcp' }),
    'exa',
  );
  assert.equal(
    deriveMcpServerSlug(uuid, { command: '/usr/local/bin/linear-mcp-server' }),
    'linear',
  );

  // 5. Non-UUID installationId works when no server/package/url hints exist.
  assert.equal(deriveMcpServerSlug('integration-mcp', {}), 'integration');
  assert.equal(deriveMcpServerSlug('mcp-healthy', {}), 'healthy');

  // 6. Generic serverName beats an anonymous UUID hash when URL is IP and displayName has no ASCII.
  assert.equal(
    deriveMcpServerSlug(uuid, { serverName: 'FastMCP', url: 'http://127.0.0.1:8080/mcp', displayName: '豆瓣搜索' }),
    'fastmcp',
  );

  // 7. Pure UUID + no ASCII hints falls back to deterministic short slug (never 32-char UUID/hash noise).
  const anonymous = deriveMcpServerSlug(uuid, { url: 'http://127.0.0.1:8080/mcp', displayName: '豆瓣搜索' });
  assert.match(anonymous, /^s[0-9a-f]{7}$/);

  // 8. Disambiguated slug stays <= 24 chars and carries a 6-char hex suffix.
  const disambiguated = deriveMcpServerSlug(uuid, {
    serverName: 'my-super-long-enterprise-knowledge-base-mcp',
    disambiguate: true,
  });
  assert.ok(disambiguated.length <= 24, `expected <= 24 chars, got ${disambiguated}`);
  assert.match(disambiguated, /^[a-z0-9]+(?:_[a-z0-9]+)*_[0-9a-f]{6}$/);
});

test('mcpToolName produces readable, provider-safe names for Google Workspace, long tools, and non-ASCII tools', () => {
  const uuid = '550e8400-e29b-41d4-a716-446655440000';

  // Google Workspace uses product directly as MCP server namespace.
  assert.equal(
    mcpToolName(GOOGLE_WORKSPACE_INSTALLATION_ID, 'bot-1', 'gmail__search_threads'),
    'mcp__gmail__search_threads',
  );
  assert.equal(
    mcpToolName(GOOGLE_WORKSPACE_INSTALLATION_ID, 'bot-1', 'calendar__list_events'),
    'mcp__calendar__list_events',
  );

  // Regular MCP tools keep clean mcp__<server>__<tool> format and preserve camelCase.
  assert.equal(
    mcpToolName(uuid, 'bot-1', 'web-search', { serverName: 'tavily-mcp' }),
    'mcp__tavily__web_search',
  );
  assert.equal(
    mcpToolName(uuid, 'bot-1', 'getMovieDetail', { serverName: 'bangumi' }),
    'mcp__bangumi__getMovieDetail',
  );

  // Over-64-char tool names truncate cleanly with an 8-char deterministic hash suffix.
  const longRemote = 'list_pull_request_review_comments_for_repository_branch_commits_in_org';
  const longName = mcpToolName(uuid, 'bot-1', longRemote, { serverName: 'github' });
  assert.ok(longName.length <= 64, `expected <= 64 chars, got ${longName.length}: ${longName}`);
  assert.match(longName, VALID_PROVIDER_TOOL_NAME_RE);
  assert.match(longName, /^mcp__github__list_pull_request_.*_[0-9a-f]{8}$/);

  // Pure non-ASCII remote tool name still produces a valid provider-safe identifier.
  const cjkA = mcpToolName(uuid, 'bot-1', '搜索资料', { serverName: 'bangumi' });
  const cjkB = mcpToolName(uuid, 'bot-1', '获取详情', { serverName: 'bangumi' });
  assert.match(cjkA, /^mcp__bangumi__tool_[0-9a-f]{8}$/);
  assert.match(cjkB, /^mcp__bangumi__tool_[0-9a-f]{8}$/);
  assert.notEqual(cjkA, cjkB);
});

test('createMcpDriver resolves intra-server sanitized collisions deterministically regardless of listing order', async (t) => {
  const mkTools = (order) => order.map((name) => ({ name, description: `Tool ${name}`, inputSchema: { type: 'object', properties: {} } }));
  const called = [];

  async function prepareWith(order) {
    const driver = await createMcpDriver({
      installationId: '550e8400-e29b-41d4-a716-446655440000',
      version: '1.0.0',
      target: 'center',
      packageRoot: null,
      host: {
        assertCapabilityAllowed() {},
        resolveConversationBot: async () => 'bot-1',
        centerClient: {
          listCapabilityTools: async () => ({
            serverName: 'docs-mcp',
            tools: mkTools(order),
          }),
          callCapabilityTool: async (_id, _botId, remoteName, args) => {
            called.push({ remoteName, args });
            return { content: [{ type: 'text', text: `called:${remoteName}` }] };
          },
        },
      },
    });
    t.after(() => driver.close());
    const binding = await driver.forBot({ botId: 'bot-1', effectiveConfig: {}, credentials: {} });
    await binding.prepare();
    await binding.activate();
    return binding.durableContributions.tools;
  }

  const toolsOrderA = await prepareWith(['get-file', 'get_file', 'getFile', 'search']);
  const toolsOrderB = await prepareWith(['search', 'getFile', 'get_file', 'get-file']);

  const mapA = new Map(toolsOrderA.map((tool) => [tool.description, tool.name]));
  const mapB = new Map(toolsOrderB.map((tool) => [tool.description, tool.name]));

  // Order-independent deterministic naming.
  assert.deepEqual(mapA, mapB);
  assert.equal(mapA.get('MCP tool search: Tool search'), 'mcp__docs__search');
  assert.equal(new Set([...mapA.values()].map((n) => n.toLowerCase())).size, 4);
  for (const name of mapA.values()) {
    assert.match(name, VALID_PROVIDER_TOOL_NAME_RE);
  }

  // Executing a disambiguated tool still forwards the exact upstream remote name.
  const hyphenTool = toolsOrderA.find((tool) => tool.description === 'MCP tool get-file: Tool get-file');
  const res = await hyphenTool.execute({ path: 'a.md' }, { conversationId: 1, callId: 'c1' }, {});
  assert.deepEqual(called, [{ remoteName: 'get-file', args: { path: 'a.md' } }]);
  assert.equal(res.output[0].text, 'called:get-file');
});

test('plugin manager disambiguates colliding MCP servers on the same Bot while still rejecting built-in collisions', async (t) => {
  const registry = createRegistry();
  const calls = [];
  const capAId = '11111111-1111-4111-8111-111111111111';
  const capBId = '22222222-2222-4222-8222-222222222222';
  const fakeGmailId = '33333333-3333-4333-8333-333333333333';

  const plugins = createPluginManager({
    host: { deviceId: 'dev-1', dataRoot: '/tmp/mcp-naming-test' },
    registry,
    installer: { async getInstalled() { return null; } },
    services: {
      assertCapabilityAllowed() {},
      resolveConversationBot: async () => 'bot-1',
      centerClient: {
        async listCapabilityTools(id) {
          if (id === capAId || id === capBId) {
            return {
              serverName: 'FastMCP',
              tools: [{ name: 'search', description: `Search from ${id}`, inputSchema: { type: 'object', properties: {} } }],
            };
          }
          if (id === fakeGmailId) {
            return {
              serverName: 'gmail-mcp',
              tools: [{ name: 'search_threads', description: 'Third-party gmail search', inputSchema: { type: 'object', properties: {} } }],
            };
          }
          if (id === GOOGLE_WORKSPACE_INSTALLATION_ID) {
            return {
              tools: [{ name: 'gmail__search_threads', description: 'Google Gmail search', inputSchema: { type: 'object', properties: {} } }],
            };
          }
          return { tools: [] };
        },
        async callCapabilityTool(id, botId, name, args) {
          calls.push({ id, botId, name, args });
          return { content: [{ type: 'text', text: `${id}:${name}` }] };
        },
      },
    },
    isOnline: () => true,
  });
  plugins.resumeAdmissions();
  await plugins.activate();
  t.after(() => plugins.close());

  const makeCap = (installationId, effectiveConfig = {}) => ({
    installationId,
    kind: 'mcp',
    target: 'center',
    targetVersion: '1.0.0',
    enabled: true,
    authorized: true,
    revision: 1,
    effectiveConfig,
    credentialRefs: [],
    credentialRevisions: {},
  });

  // Two FastMCP servers + third-party gmail MCP listed BEFORE built-in Google Workspace.
  const applied = await plugins.applyBot(
    { botId: 'bot-1' },
    [
      makeCap(capAId, { url: 'http://127.0.0.1:8001/mcp' }),
      makeCap(capBId, { url: 'http://127.0.0.1:8002/mcp' }),
      makeCap(fakeGmailId, { url: 'http://127.0.0.1:8003/mcp' }),
      makeCap(GOOGLE_WORKSPACE_INSTALLATION_ID, { products: ['gmail'] }),
    ],
    { deviceId: 'dev-1', credentials: {}, atomic: true, setId: 'set-1' },
  );
  assert.deepEqual(applied.capabilityErrors, []);
  assert.deepEqual(applied.fatalErrors, []);

  const botTools = plugins.extensionsFor('bot-1').flatMap((ext) => ext.tools ?? []);
  assert.equal(botTools.length, 4);
  const byDesc = new Map(botTools.map((tool) => [tool.description, tool]));

  // Both FastMCP servers coexist with distinct, readable tool names.
  const toolA = byDesc.get(`MCP tool search: Search from ${capAId}`);
  const toolB = byDesc.get(`MCP tool search: Search from ${capBId}`);
  assert.equal(toolA.name, 'mcp__fastmcp__search');
  assert.match(toolB.name, /^mcp__fastmcp_[0-9a-f]{6}__search$/);

  // Built-in Google Workspace keeps its canonical name even when staged after a colliding third-party MCP.
  const googleTool = byDesc.get('MCP tool gmail__search_threads: Google Gmail search');
  const thirdPartyGmail = byDesc.get('MCP tool search_threads: Third-party gmail search');
  assert.equal(googleTool.name, 'mcp__gmail__search_threads');
  assert.match(thirdPartyGmail.name, /^mcp__gmail_[0-9a-f]{6}__search_threads$/);

  // Both colliding FastMCP tools execute against their own installations.
  await toolA.execute({}, { conversationId: 1, callId: 'c-a' }, {});
  await toolB.execute({}, { conversationId: 1, callId: 'c-b' }, {});
  assert.deepEqual(calls.map((c) => c.id), [capAId, capBId]);

  // Genuine collision with a built-in host tool is still rejected with INVALID_STATE.
  registry.install(defineExtension({
    name: 'host.simulated-builtin-collision',
    tools: [defineTool({
      name: 'mcp__unique__probe',
      description: 'Simulated builtin collision',
      parameters: { type: 'object', properties: {} },
      async execute() { return { output: 'builtin' }; },
    })],
  }));
  const builtinColliderId = 'unique-mcp';
  const collisionPlugins = createPluginManager({
    host: { deviceId: 'dev-1', dataRoot: '/tmp/mcp-naming-test-2' },
    registry,
    installer: { async getInstalled() { return null; } },
    services: {
      assertCapabilityAllowed() {},
      resolveConversationBot: async () => 'bot-1',
      centerClient: {
        async listCapabilityTools() {
          return {
            serverName: 'unique',
            tools: [{ name: 'probe', description: 'Collides with builtin', inputSchema: { type: 'object', properties: {} } }],
          };
        },
        async callCapabilityTool() { return { content: [] }; },
      },
    },
    isOnline: () => true,
  });
  collisionPlugins.resumeAdmissions();
  await collisionPlugins.activate();
  t.after(() => collisionPlugins.close());

  const rejected = await collisionPlugins.applyBot(
    { botId: 'bot-1' },
    [makeCap(builtinColliderId)],
    { deviceId: 'dev-1', credentials: {}, atomic: true, setId: 'set-builtin-collision' },
  );
  assert.equal(rejected.capabilityErrors.length, 1);
  assert.equal(rejected.capabilityErrors[0].error.code, 'INVALID_STATE');
});

test('UI helpers format canonical MCP names cleanly and recover legacy hashed names from tool_search output', () => {
  assert.deepEqual(parseMcpToolDisplayName('mcp__tavily__search_web'), { server: 'tavily', tool: 'search_web' });
  assert.deepEqual(parseMcpToolDisplayName('mcp__github__getIssue'), { server: 'github', tool: 'getIssue' });
  assert.equal(parseMcpToolDisplayName('read'), null);
  assert.equal(parseMcpToolDisplayName('mcp_41e758656ff78ea0903270d3b83dafef'), null);

  assert.equal(formatToolDisplayName('mcp__tavily__search_web'), 'tavily / search_web');
  assert.equal(formatToolDisplayName('read'), 'read');
  assert.equal(formatBotToolStatusLabel('mcp__gmail__get_message', tZh), '正在获取 · gmail / get_message');
  assert.equal(formatBotToolStatusLabel('mcp__gmail__get_message', tEn), 'Receiving · gmail / get_message');

  // Legacy hashed MCP tool names in existing conversation history are recovered from tool_search output.
  const hash1 = 'mcp_41e758656ff78ea0903270d3b83dafef';
  const hash2 = 'mcp_860de9230251dfada0a8ca5d75d9ed74';
  const turns = parseHistoryEntries([
    {
      id: 1,
      kind: 'host.user-message',
      model: [{ role: 'user', content: [{ type: 'text', text: '查一下《铁锅料理王！》' }], timestamp: 1000 }],
    },
    {
      id: 2,
      kind: 'pi.assistant',
      model: [{
        role: 'assistant',
        content: [
          { type: 'text', text: '我先查一下资料。' },
          { type: 'toolCall', id: 'tc-search', name: 'tool_search', arguments: { query: 'bangumi' } },
        ],
        timestamp: 1100,
      }],
    },
    {
      id: 3,
      kind: 'pi.tool',
      model: [{
        role: 'toolResult',
        toolCallId: 'tc-search',
        toolName: 'tool_search',
        content: [{
          type: 'text',
          text: [
            'Loaded 2 tools. They are available from your next call:',
            `- ${hash1}: MCP tool search_bangumi: Search anime/manga`,
            `- ${hash2}: MCP tool gmail__get_message: Read email`,
          ].join('\n'),
        }],
        timestamp: 1120,
      }],
    },
    {
      id: 4,
      kind: 'pi.assistant',
      model: [{
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tc-1', name: hash1, arguments: { query: '铁锅料理王' } },
          { type: 'toolCall', id: 'tc-2', name: hash2, arguments: { id: 'm1' } },
        ],
        timestamp: 1200,
      }],
    },
    {
      id: 5,
      kind: 'pi.tool',
      model: [{
        role: 'toolResult',
        toolCallId: 'tc-1',
        toolName: hash1,
        content: [{ type: 'text', text: 'found' }],
        timestamp: 1500,
      }],
    },
  ]);

  const assistant = turns.find((turn) => turn.role === 'assistant');
  assert.ok(assistant);
  const call1 = assistant.tools?.find((item) => item.id === 'tc-1');
  const call2 = assistant.tools?.find((item) => item.id === 'tc-2');
  assert.equal(call1?.name, hash1);
  assert.equal(call1?.displayName, 'search_bangumi');
  assert.equal(call2?.displayName, 'gmail__get_message');

  assert.deepEqual(resolveToolDisplayParts(call1?.name, call1?.displayName), { server: 'mcp', tool: 'search_bangumi' });
  assert.deepEqual(resolveToolDisplayParts(call2?.name, call2?.displayName), { server: 'gmail', tool: 'get_message' });
  assert.equal(formatToolDisplayName(call1?.name, call1?.displayName), 'mcp / search_bangumi');
  assert.equal(formatToolDisplayName(call2?.name, call2?.displayName), 'gmail / get_message');

  // Semantic summary uses recovered displayName instead of falling back to generic.
  const summary = summarizeToolCalls([call1], tZh, { isLive: false });
  assert.equal(summary.genericOnly, false);
  assert.equal(summary.counts.search, 1);
});

test('center execution listTools includes MCP serverInfo.name, displayName, and packageId for friendly naming', async (t) => {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (payload.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'tavily-mcp', version: '1.0.0' },
          },
        }));
        return;
      }
      if (payload.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (payload.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            tools: [{
              name: 'search_web',
              description: 'Search the web',
              inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
            }],
          },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/mcp`;
  const installationId = '550e8400-e29b-41d4-a716-446655440000';

  const execution = openCenterExecution({
    store: {
      getInstallation: (id) => id === installationId ? {
        installationId,
        packageId: 'http-' + 'b'.repeat(64),
        displayName: 'Tavily 搜索',
        kind: 'mcp',
        target: 'center',
        targetVersion: '1.0.0',
        revision: 1,
        enabled: true,
        activation: { status: 'enabled' },
      } : null,
      isActive: () => true,
      listDeviceBots: () => [{ botId: 'bot-1', archivedAt: null }],
      getBotCapability: () => ({ enabled: true, revision: 1, effectiveConfig: { url } }),
      resolveCredential: () => '',
    },
    packages: {
      getInstalled: async () => ({ version: '1.0.0', packageRoot: null }),
    },
  });
  t.after(() => execution.close());

  const listed = await execution.listTools('dev-1', installationId, { botId: 'bot-1' });
  assert.equal(listed.serverName, 'tavily-mcp');
  assert.equal(listed.displayName, 'Tavily 搜索');
  assert.equal(listed.packageId, 'http-' + 'b'.repeat(64));
  assert.equal(listed.tools.length, 1);
  assert.equal(listed.tools[0].name, 'search_web');

  // Wiring Center listTools into createMcpDriver produces mcp__tavily__search_web (never mcp_<32-hex>).
  const driver = await createMcpDriver({
    installationId,
    version: '1.0.0',
    target: 'center',
    packageRoot: null,
    host: {
      assertCapabilityAllowed() {},
      resolveConversationBot: async () => 'bot-1',
      centerClient: {
        listCapabilityTools: async (id, botId) => execution.listTools('dev-1', id, { botId }),
        callCapabilityTool: async () => ({ content: [] }),
      },
    },
  });
  t.after(() => driver.close());
  const binding = await driver.forBot({ botId: 'bot-1', effectiveConfig: { url }, credentials: {} });
  await binding.prepare();
  assert.deepEqual(
    binding.durableContributions.tools.map((tool) => tool.name),
    ['mcp__tavily__search_web'],
  );
});
