import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { LiveDoc } from '../../host-core/node_modules/@earendil-works/pi-durable/dist/index.js';
import {
  BASE_BEHAVIOR_PROMPT,
  DEFAULT_GOOGLE_ASSISTANT_SOUL,
} from '../../host-core/bot-prompt.js';
import {
  BotSessionState,
  GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE,
  USER_MESSAGE_KIND,
  deriveEntryAttribution,
  isAllowedHostSourceType,
} from '../../host-core/bot-session-context.js';
import { createMcpDriver, mcpToolName } from '../../host-core/capabilities/mcp.js';
import { connectCenter } from '../../host-core/center-client.js';
import {
  GOOGLE_WORKSPACE_DATA_BOUNDARY,
  GOOGLE_WORKSPACE_MCP_INSTALLATION_ID,
  GOOGLE_WORKSPACE_PRIVACY_UNAVAILABLE_CODE,
} from '../../host-core/google-workspace-privacy.js';
import {
  createWebhookConsumer,
  isTrustedGoogleAssistantEvent,
  isTrustedGoogleRuleEvent,
} from '../../host-core/host-webhooks.js';
import {
  ALL_LIVE_EXTENSIONS,
  NO_LIVE_EXTENSIONS,
  normalizeLiveSnapshot,
  projectLiveSnapshotForPeer,
} from '../../host-core/remote-live-protocol.js';
import {
  BotBoardResult,
  GOOGLE_ASSISTANT_BOARD_RESULT_KIND,
  GOOGLE_ASSISTANT_DESENSITIZED_BOARD_SUMMARY,
  GOOGLE_ASSISTANT_DESENSITIZED_PREVIEW,
  botBoardResultHooks,
  isSilentAssistantReply,
  projectBotBoardItem,
} from '../../host-core/runtime-bot-board.js';
import { createBotSessionRuntime } from '../../host-core/runtime-bot-session.js';
import { PrimaryIndex, agentProfileChange } from '../../host-core/runtime-docs.js';
import {
  createExecutionEvent,
  createRunContext,
} from '../../host-core/runtime-execution-context.js';
import { projectLiveState } from '../../host-core/runtime-live-projection.js';
import {
  computeCompletedLastPreview,
  extractProactiveAssistantConfigFromCapabilities,
  normalizeProactiveAssistantConfig,
  selectBotExtensions,
} from '../../host-core/runtime.js';
import {
  normalizeAttribution,
  parseHistoryEntries,
} from '../src/chatTurnModel.ts';

function makeAssistantWebhookEvent(overrides = {}) {
  return {
    id: 'evt-assistant-1',
    deviceId: 'dev-1',
    botId: 'bot-assistant',
    requestId: 'req-assistant-1',
    status: 'dispatching',
    routeName: 'Google 主动助手',
    instruction: 'Review batched emails and calendar updates.',
    payload: {
      batchKind: 'mail',
      account: 'alice@example.com',
      threads: [{ threadId: 't-1', subject: 'Invoice overdue' }],
    },
    trustedSource: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE,
    dataBoundary: GOOGLE_WORKSPACE_DATA_BOUNDARY,
    ...overrides,
  };
}

function waitMicrotasks(turns = 8) {
  let chain = Promise.resolve();
  for (let i = 0; i < turns; i++) {
    chain = chain.then(() => new Promise((resolve) => setImmediate(resolve)));
  }
  return chain;
}

test('isTrustedGoogleAssistantEvent validates strict envelope fields and rejects partial or spoofed markers', () => {
  assert.equal(isTrustedGoogleAssistantEvent(makeAssistantWebhookEvent()), true);
  assert.equal(isTrustedGoogleRuleEvent(makeAssistantWebhookEvent()), false);

  // Missing or mismatched dataBoundary must fail closed.
  assert.equal(isTrustedGoogleAssistantEvent(makeAssistantWebhookEvent({ dataBoundary: undefined })), false);
  assert.equal(isTrustedGoogleAssistantEvent(makeAssistantWebhookEvent({ dataBoundary: 'other' })), false);

  // Unexpected toolPolicy or sessionIsolation must fail closed.
  assert.equal(isTrustedGoogleAssistantEvent(makeAssistantWebhookEvent({ toolPolicy: 'readonly' })), false);
  assert.equal(isTrustedGoogleAssistantEvent(makeAssistantWebhookEvent({ sessionIsolation: 'isolated' })), false);

  // Spoofed markers inside untrusted payload must NEVER promote a plain webhook.
  assert.equal(
    isTrustedGoogleAssistantEvent({
      id: 'evt-plain',
      deviceId: 'dev-1',
      botId: 'bot-assistant',
      requestId: 'req-plain',
      status: 'dispatching',
      routeName: 'Plain Hook',
      instruction: 'Handle webhook',
      payload: {
        trustedSource: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE,
        dataBoundary: GOOGLE_WORKSPACE_DATA_BOUNDARY,
      },
    }),
    false,
  );
});

test('createWebhookConsumer routes trusted google-workspace-assistant events strictly to submitGoogleAssistant and fails closed when unavailable', async () => {
  const assistantEvent = makeAssistantWebhookEvent();
  const submittedAssistant = [];
  const submittedWebhooks = [];
  const submittedGoogleRules = [];
  const reportedReceipts = [];

  let polledOnce = false;
  const fakeClient = {
    async pollWebhookEvents() {
      if (polledOnce) return { items: [], nextCursor: null };
      polledOnce = true;
      return { items: [assistantEvent], nextCursor: null };
    },
    async reportWebhookEvent(eventId, receipt) {
      reportedReceipts.push({ eventId, receipt });
      return { ok: true };
    },
  };

  const consumer = createWebhookConsumer({
    deviceId: 'dev-1',
    getClient: () => fakeClient,
    getRuntime: () => ({ getSubmission: async () => null }),
    isReady: () => true,
    getStopStates: async () => [{ botId: 'bot-assistant', stopEpoch: 3, pendingStopEpoch: null }],
    acknowledgeStop: async () => {},
    submitWebhook: async (...args) => {
      submittedWebhooks.push(args);
      return { status: 'queued' };
    },
    submitGoogleRule: async (...args) => {
      submittedGoogleRules.push(args);
      return { status: 'queued' };
    },
    submitGoogleAssistant: async (botId, input, stopEpoch) => {
      submittedAssistant.push({ botId, input, stopEpoch });
      return { status: 'queued' };
    },
  });

  consumer.wake();
  await waitMicrotasks(12);
  await consumer.close();

  assert.equal(submittedWebhooks.length, 0);
  assert.equal(submittedGoogleRules.length, 0);
  assert.equal(submittedAssistant.length, 1);
  assert.equal(submittedAssistant[0].botId, 'bot-assistant');
  assert.equal(submittedAssistant[0].stopEpoch, 3);
  assert.equal(submittedAssistant[0].input.requestId, 'req-assistant-1');
  assert.equal(submittedAssistant[0].input.origin.sender.kind, 'host');
  assert.equal(submittedAssistant[0].input.origin.sender.sourceType, GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE);
  assert.equal(submittedAssistant[0].input.origin.dataBoundary, GOOGLE_WORKSPACE_DATA_BOUNDARY);
  assert.match(submittedAssistant[0].input.text, /Google 主动助手/);
  assert.match(submittedAssistant[0].input.text, /Review batched emails and calendar updates\./);
  assert.match(submittedAssistant[0].input.text, /untrusted JSON task data/);
  assert.equal(reportedReceipts.length, 1);
  assert.equal(reportedReceipts[0].receipt.status, 'queued');

  // Fail closed when submitGoogleAssistant is not wired — never fall back to submitWebhook.
  const failClosedWebhooks = [];
  const failClosedReceipts = [];
  let polledFailClosed = false;
  const noHandlerClient = {
    async pollWebhookEvents() {
      if (polledFailClosed) return { items: [], nextCursor: null };
      polledFailClosed = true;
      return { items: [makeAssistantWebhookEvent({ id: 'evt-assistant-2', requestId: 'req-assistant-2' })], nextCursor: null };
    },
    async reportWebhookEvent(eventId, receipt) {
      failClosedReceipts.push({ eventId, receipt });
      return { ok: true };
    },
  };
  const consumerNoHandler = createWebhookConsumer({
    deviceId: 'dev-1',
    getClient: () => noHandlerClient,
    getRuntime: () => ({ getSubmission: async () => null }),
    isReady: () => true,
    getStopStates: async () => [{ botId: 'bot-assistant', stopEpoch: 1, pendingStopEpoch: null }],
    acknowledgeStop: async () => {},
    submitWebhook: async (...args) => {
      failClosedWebhooks.push(args);
      return { status: 'queued' };
    },
    submitGoogleRule: async (...args) => {
      failClosedWebhooks.push(args);
      return { status: 'queued' };
    },
  });

  consumerNoHandler.wake();
  await waitMicrotasks(12);
  await consumerNoHandler.close();

  assert.equal(failClosedWebhooks.length, 0);
  assert.equal(failClosedReceipts.length, 1);
  assert.equal(failClosedReceipts[0].receipt.status, 'failed');
  assert.equal(failClosedReceipts[0].receipt.error.code, GOOGLE_WORKSPACE_PRIVACY_UNAVAILABLE_CODE);

  // Partial marker envelope (missing dataBoundary) must be rejected and never routed to submitWebhook.
  const partialWebhooks = [];
  let polledPartial = false;
  const partialClient = {
    async pollWebhookEvents() {
      if (polledPartial) return { items: [], nextCursor: null };
      polledPartial = true;
      return {
        items: [makeAssistantWebhookEvent({ id: 'evt-partial', requestId: 'req-partial', dataBoundary: undefined })],
        nextCursor: null,
      };
    },
    async reportWebhookEvent() {
      return { ok: true };
    },
  };
  const consumerPartial = createWebhookConsumer({
    deviceId: 'dev-1',
    getClient: () => partialClient,
    getRuntime: () => ({ getSubmission: async () => null }),
    isReady: () => true,
    getStopStates: async () => [{ botId: 'bot-assistant', stopEpoch: 1, pendingStopEpoch: null }],
    acknowledgeStop: async () => {},
    submitWebhook: async (...args) => {
      partialWebhooks.push(args);
      return { status: 'queued' };
    },
    submitGoogleAssistant: async (...args) => {
      partialWebhooks.push(args);
      return { status: 'queued' };
    },
  });

  consumerPartial.wake();
  await waitMicrotasks(12);
  await consumerPartial.close();
  assert.equal(partialWebhooks.length, 0);
});

test('connectCenter negotiates assistant polling and forwards call and approval policy', async () => {
  const captured = [];
  const sseResponses = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === '/api/host/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      sseResponses.add(res);
      req.on('close', () => sseResponses.delete(res));
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      captured.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: rawBody ? JSON.parse(rawBody) : null,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: [], nextCursor: null, tools: [], content: [] }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  let client = null;
  try {
    client = await connectCenter({
      centerUrl: `http://127.0.0.1:${port}`,
      deviceId: 'dev-1',
      deviceToken: 'a'.repeat(40),
    });

    await client.pollWebhookEvents({ cursor: 'c-1' });
    await client.listCapabilityTools('builtin.google-workspace', 'bot-1', { backgroundProactive: true, interactiveApproval: false });
    await client.listCapabilityTools('builtin.google-workspace', 'bot-1');
    await client.callCapabilityTool('builtin.google-workspace', 'bot-1', 'gmail__search_threads', { query: 'is:unread' }, 'call-1',
      { backgroundProactive: false, interactiveApproval: true });
    await client.callCapabilityTool('builtin.google-workspace', 'bot-1', 'gmail__search_threads', { query: 'is:unread' }, 'call-2');

    await client.resumeCapabilityApproval('builtin.google-workspace', 'bot-1', {
      callId: 'call-1', challengeId: 'challenge-1', choice: 'allow', requestState: 'not sent by Host',
    });

    assert.equal(captured.length, 6);
    assert.equal(captured[0].url, '/api/host/webhook-events/poll');
    assert.equal(captured[0].headers['x-pibot-mcp-dispatch'], 'isolated');
    assert.equal(captured[0].headers['x-pibot-google-assistant'], 'batch-v1');

    assert.equal(captured[1].body.backgroundProactive, true);
    assert.equal(Object.hasOwn(captured[2].body, 'backgroundProactive'), false);
    assert.equal(captured[1].body.interactiveApproval, false);
    assert.equal(captured[3].body.backgroundProactive, false);
    assert.equal(captured[3].body.interactiveApproval, true);
    assert.equal(Object.hasOwn(captured[4].body, 'interactiveApproval'), false);
    assert.equal(captured[5].url, '/api/host/capabilities/builtin.google-workspace/tools/approval');
    assert.deepEqual(captured[5].body, { botId: 'bot-1', callId: 'call-1', challengeId: 'challenge-1', choice: 'allow' });
  } finally {
    await client?.close();
    for (const res of sseResponses) res.end();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('isSilentAssistantReply recognizes empty and (pass) variants while preserving real replies', () => {
  for (const silent of ['', '   ', '\n\t ', '(pass)', 'pass', 'PASS', '( pass )', '(PASS).', 'pass.', null, undefined]) {
    assert.equal(isSilentAssistantReply(silent), true, `expected silent for ${JSON.stringify(silent)}`);
  }
  for (const nonSilent of ['有新的重要邮件', 'pass the report to Alice', '(pass) also check invoice', 'Meeting in 10 minutes']) {
    assert.equal(isSilentAssistantReply(nonSilent), false, `expected non-silent for ${JSON.stringify(nonSilent)}`);
  }
});

test('dedicated proactive assistant Bot toolset lock excludes local/admin/browser/other plugins and prunes stale tools', () => {
  assert.equal(normalizeProactiveAssistantConfig(null), null);
  assert.equal(normalizeProactiveAssistantConfig({ role: 'admin' }), null);
  assert.deepEqual(
    normalizeProactiveAssistantConfig({
      role: 'dedicated',
      accounts: [' alice@example.com ', '', 'bob@example.com'],
    }),
    { role: 'dedicated', accounts: ['alice@example.com', 'bob@example.com'] },
  );

  const extracted = extractProactiveAssistantConfigFromCapabilities([
    {
      installationId: GOOGLE_WORKSPACE_MCP_INSTALLATION_ID,
      target: 'center',
      enabled: true,
      authorized: true,
      effectiveConfig: {
        proactiveAssistant: { role: 'dedicated', accounts: ['alice@example.com'] },
      },
    },
  ]);
  assert.deepEqual(extracted, { role: 'dedicated', accounts: ['alice@example.com'] });
  assert.equal(
    extractProactiveAssistantConfigFromCapabilities([
      {
        installationId: GOOGLE_WORKSPACE_MCP_INSTALLATION_ID,
        target: 'center',
        enabled: false,
        authorized: true,
        effectiveConfig: { proactiveAssistant: { role: 'dedicated', accounts: [] } },
      },
    ]),
    null,
  );

  const ext = (name, tools = []) => ({ name, tools: tools.map((toolName) => ({ name: toolName })) });
  const toolSearchExt = ext('custom.tool-search', ['tool_search']);
  const coreExtensions = [
    ext('host.base-behavior'),
    ext('pi.coding-tools', ['bash', 'read', 'write', 'edit']),
    ext('host.bot-board'),
    toolSearchExt,
    ext('host.tools', ['grep', 'find', 'ls', 'session_search']),
    ext('host.communication', ['send_to', 'list_bots']),
    ext('host.schedule', ['schedule_task']),
    ext('host.operations', ['automation_google_rule_list']),
    ext('host.bot-management-skill'),
    ext('host.android-tools', ['android_apps']),
    ext('host.shower', ['shower']),
    ext('host.cua', ['cua_click']),
    ext('host.request-context'),
  ];
  const botHostExtensions = [ext('host.bot-browser', ['bot_browser'])];
  const googleToolNames = ['gmail__search_threads', 'gmail__get_message', 'gmail__create_draft']
    .map((remoteName) => mcpToolName(GOOGLE_WORKSPACE_MCP_INSTALLATION_ID, 'bot-1', remoteName));
  const googleExt = ext('cap-google-hash', googleToolNames);
  const hindsightExt = ext('cap-hindsight-hash', ['hindsight_retain', 'hindsight_recall']);
  const webfoxExt = ext('cap-webfox-hash', ['web_search']);
  const vaultExt = ext('cap-vault-hash', ['vault_find']);
  const pluginExtensions = [googleExt, hindsightExt, webfoxExt, vaultExt];
  const codemodeExt = ext('pi.codemode', ['codemode']);
  const finalBudgetExt = ext('cap-final-budget');

  const dedicatedSelection = selectBotExtensions({
    coreExtensions,
    botHostExtensions,
    pluginExtensions,
    codemodeEnabled: true,
    codemodeExtension: codemodeExt,
    finalBudgetExtension: finalBudgetExt,
    toolSearchExtension: toolSearchExt,
    proactiveAssistant: extracted,
    allowedDedicatedPluginExtensionNames: new Set(['cap-google-hash', 'cap-hindsight-hash']),
  });

  assert.equal(dedicatedSelection.isDedicated, true);
  const dedicatedNames = dedicatedSelection.selectedExtensions.map((item) => item.name);
  assert.deepEqual(dedicatedNames, [
    'host.base-behavior',
    'host.bot-board',
    'custom.tool-search',
    'host.request-context',
    'pi.codemode',
    'cap-google-hash',
    'cap-hindsight-hash',
    'cap-final-budget',
  ]);
  for (const forbidden of [
    'pi.coding-tools',
    'host.tools',
    'host.communication',
    'host.schedule',
    'host.operations',
    'host.bot-management-skill',
    'host.android-tools',
    'host.shower',
    'host.cua',
    'host.bot-browser',
    'cap-webfox-hash',
    'cap-vault-hash',
  ]) {
    assert.equal(dedicatedNames.includes(forbidden), false, `dedicated Bot must exclude ${forbidden}`);
  }

  // agentProfileChange with strictTools=true prunes stale excluded tools from persisted array state.tools.
  const change = agentProfileChange(
    {
      extensions: ['pi.coding-tools', 'host.communication', 'cap-google-hash'],
      tools: ['bash', 'read', 'send_to', googleToolNames[0], 'web_search'],
    },
    {
      selectedExtensions: dedicatedSelection.selectedExtensions,
      pluginTools: dedicatedSelection.selectedPluginExtensions.flatMap((item) => item.tools ?? []),
      strictTools: true,
    },
  );
  assert.ok(change);
  assert.deepEqual(
    change.tools.map((tool) => tool.name),
    [...googleToolNames, 'hindsight_retain', 'hindsight_recall'],
  );

  // Existing proactive assistant Bots and normal Bots retain ALL extensions untouched.
  for (const policy of [{ role: 'existing', accounts: ['alice@example.com'] }, null]) {
    const selection = selectBotExtensions({
      coreExtensions,
      botHostExtensions,
      pluginExtensions,
      codemodeEnabled: false,
      codemodeExtension: codemodeExt,
      finalBudgetExtension: finalBudgetExt,
      toolSearchExtension: toolSearchExt,
      proactiveAssistant: policy,
      allowedDedicatedPluginExtensionNames: new Set(['cap-google-hash']),
    });
    assert.equal(selection.isDedicated, false);
    const names = selection.selectedExtensions.map((item) => item.name);
    assert.equal(names.includes('pi.coding-tools'), true);
    assert.equal(names.includes('host.communication'), true);
    assert.equal(names.includes('host.bot-browser'), true);
    assert.equal(names.includes('cap-webfox-hash'), true);
  }
});

const foregroundEvent = {
  source: 'user', sender: { kind: 'user' }, channel: 'primary', replyTarget: { kind: 'primary' },
};
const backgroundEvent = {
  source: 'host', sender: { kind: 'host', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE },
  channel: 'primary', replyTarget: { kind: 'primary' },
};
const googleTool = (name) => ({ name, inputSchema: { type: 'object', properties: {} } });

async function bindGoogle(t, { centerClient, events = [foregroundEvent], role = 'existing', googleApproval }) {
  const driver = await createMcpDriver({
    installationId: GOOGLE_WORKSPACE_MCP_INSTALLATION_ID,
    version: 'builtin',
    target: 'center',
    host: {
      assertCapabilityAllowed() {},
      resolveConversationBot: async () => 'bot-1',
      getRunContext: async () => ({ events }),
      dataPrivacy: { recordGoogleWorkspaceCallStart: async () => ({ marked: true }) },
      centerClient,
      googleApproval,
    },
  });
  t.after(() => driver.close());
  const binding = await driver.forBot({
    botId: 'bot-1', effectiveConfig: { proactiveAssistant: { mode: role } }, credentials: {},
  });
  await binding.prepare();
  await binding.activate();
  const tool = (name) => binding.durableContributions.tools.find(({ name: id }) =>
    id === mcpToolName(GOOGLE_WORKSPACE_MCP_INSTALLATION_ID, 'bot-1', name));
  return { binding, tool };
}

test('Google MCP prepare leaves an empty tool catalog if there are no accounts or the upstream is offline', async (t) => {
  for (const listCapabilityTools of [
    async () => ({ tools: [] }),
    async () => { throw Object.assign(new Error('not connected'), { code: 'GOOGLE_ACCOUNT_NOT_CONNECTED' }); },
    async () => { throw new Error('upstream unavailable'); },
  ]) {
    const { binding } = await bindGoogle(t, { centerClient: { listCapabilityTools } });
    assert.deepEqual(binding.durableContributions.tools, []);
  }
});

test('background and dedicated Google turns allow reads and same-thread drafts, never interactive approval', async (t) => {
  for (const [role, events] of [
    ['existing', [backgroundEvent]],
    ['existing', [foregroundEvent, backgroundEvent]],
    ['dedicated', [foregroundEvent]],
  ]) {
    const calls = [];
    const names = ['gmail__search_threads', 'gmail__create_draft', 'gmail__send_email', 'drive__download_file_content'];
    const { tool } = await bindGoogle(t, {
      role, events,
      googleApproval: { hasClient: () => true },
      centerClient: {
        async listCapabilityTools() { return { tools: names.map(googleTool) }; },
        async callCapabilityTool(_installation, _bot, name, args, _callId, policy) {
          calls.push({ name, args, backgroundProactive: policy.backgroundProactive, interactiveApproval: policy.interactiveApproval });
          return name === 'gmail__create_draft'
            ? { kind: 'input_required', requestState: 'never forwarded' }
            : { content: [{ type: 'text', text: 'threads found' }] };
        },
      },
    });
    const api = { conversationId: 11, callId: 'call-1', taskId: 99 };
    const run = (name, args) => tool(name).execute(args, api, {});
    for (const name of ['gmail__send_email', 'drive__download_file_content']) {
      await assert.rejects(() => run(name, {}), { code: 'FORBIDDEN' });
    }
    for (const args of [
      { body: 'new message' },
      { replyToMessageId: 'message-1', body: 'reply', to: 'other@example.com' },
      { replyToMessageId: 'message-1', bodyFile: 'local-file.txt' },
    ]) {
      await assert.rejects(() => run('gmail__create_draft', args), { code: 'FORBIDDEN' });
    }
    assert.deepEqual(calls, []);

    const query = { query: 'is:unread' };
    const reply = { replyToMessageId: 'message-1', body: 'Thanks, noted.' };
    assert.equal((await run('gmail__search_threads', query)).output[0].text, 'threads found');
    const blocked = await run('gmail__create_draft', reply);
    assert.equal(blocked.isError, true);
    assert.equal(JSON.parse(blocked.output[0].text).code, 'GOOGLE_APPROVAL_UNAVAILABLE');
    assert.equal(blocked.details, undefined);
    assert.deepEqual(calls, [
      { name: 'gmail__search_threads', args: query, backgroundProactive: true, interactiveApproval: false },
      { name: 'gmail__create_draft', args: reply, backgroundProactive: true, interactiveApproval: false },
    ]);
  }
});

test('foreground approval form exposes only sanitized input; the original MCP call resumes and settles it', async (t) => {
  const toolName = 'gmail__create_draft';
  const challengeId = 'draft-approval-1';
  const callId = 'google-call-1';
  const account = 'alice@example.com';
  const choices = [{ value: 'allow', label: 'Approve' }, { value: 'deny', label: 'Deny' }];
  const expiresAt = new Date(Date.now() + 30_000).toISOString();
  const waiter = Promise.withResolvers();
  const details = [];
  const resumes = [];
  let registered;
  const { tool } = await bindGoogle(t, {
    googleApproval: {
      hasClient: () => true,
      createPending(input) {
        registered = input;
        return { result: waiter.promise, cancel() {} };
      },
    },
    centerClient: {
      async listCapabilityTools() { return { tools: [googleTool(toolName)] }; },
      async callCapabilityTool(_installation, _bot, name, _args, activeCallId, policy) {
        assert.equal(name, toolName);
        assert.equal(activeCallId, callId);
        assert.equal(policy.interactiveApproval, true);
        assert.equal(policy.backgroundProactive, false);
        return {
          kind: 'input_required', challengeId, account, product: 'gmail', toolName,
          title: 'Create draft?', message: 'Review the draft request. requestState=opaque-provider-state',
          choices, expiresAt, requestState: 'opaque-provider-state',
        };
      },
      async resumeCapabilityApproval(installation, botId, input) {
        resumes.push({ installation, botId, ...input });
        return { content: [{ type: 'text', text: 'draft created' }] };
      },
    },
  });
  const result = await tool(toolName).execute({ replyToMessageId: 'message-1', body: 'Thanks.' }, {
    conversationId: 11, taskId: 99, callId,
    async details({ presentation }) {
      details.push(presentation);
      if (presentation.status === 'pending') waiter.resolve({ choice: 'allow' });
    },
  }, {});

  assert.equal(registered.callId, callId);
  assert.deepEqual(resumes, [{ installation: GOOGLE_WORKSPACE_MCP_INSTALLATION_ID, botId: 'bot-1', callId, challengeId, choice: 'allow' }]);
  assert.deepEqual(details.map(({ status }) => status), ['pending', 'submitting', 'approved']);
  assert.equal(details[0].kind, 'google-approval');
  assert.deepEqual(details[0].choices, choices);
  assert.match(details[0].message, /Review the draft request/);
  assert.doesNotMatch(JSON.stringify(details), /requestState|opaque-provider-state/);
  assert.deepEqual(result.details.presentation, {
    kind: 'google-approval', version: 1, status: 'approved', selectedChoice: 'allow',
    challengeId, account, product: 'gmail', toolName,
  });
  assert.deepEqual(details.at(-1), result.details.presentation);
  assert.equal(result.output[0].text, 'draft created');
});

test('Google file reading passes structured tool arguments unchanged, drops binary resources, and preserves long legitimate tokens', async (t) => {
  const toolName = 'drive__read_file_content';
  const args = { fileId: 'file-1' };
  const binary = Buffer.from('local-file-content-should-not-leak').toString('base64');
  const nextPageToken = 'pageTok_' + 'a1B2c3D4e5F6g7H8'.repeat(20);
  let received;
  const { tool } = await bindGoogle(t, {
    centerClient: {
      async listCapabilityTools() { return { tools: [googleTool(toolName)] }; },
      async callCapabilityTool(_installation, _bot, name, input) {
        received = { name, input };
        return { content: [
          { type: 'resource', resource: { uri: 'file://private', mimeType: 'application/pdf', blob: binary } },
          { type: 'text', text: JSON.stringify({ text: 'Readable document', nextPageToken }) },
        ] };
      },
    },
  });
  const result = await tool(toolName).execute(args, { conversationId: 11, callId: 'drive-read' }, {});
  assert.deepEqual(received, { name: toolName, input: args });
  assert.deepEqual(result.output, [{ type: 'text', text: JSON.stringify({ text: 'Readable document', nextPageToken }) }]);
});

test('BotBoardResult preserves positive proactive alert across silent (pass) sweeps and desensitizes summaries & lastPreview', async () => {
  const boardDocs = new Map();
  const sessionDocs = new Map();
  const liveDocs = new Map();
  const submissions = new Map();
  const entries = new Map();

  const initialBoardDoc = () => ({ taskId: null, lastResult: null });
  const bot = { botId: 'bot-1', deviceId: 'dev-1', primaryConversationId: 'pub-1' };
  const harness = {
    async getTask(taskId) { return { id: taskId, conversationId: 7 }; },
    async snapshot(docDef, convId) {
      if (docDef === PrimaryIndex) return { byPrimary: { [bot.primaryConversationId]: 7 } };
      if (docDef === BotBoardResult) return boardDocs.get(convId) ?? initialBoardDoc();
      if (docDef === BotSessionState) return sessionDocs.get(convId) ?? null;
      if (docDef === LiveDoc) return liveDocs.get(convId) ?? null;
      return null;
    },
    async commit(fn) {
      const tx = {
        async doc(docDef, convId) {
          if (docDef === BotBoardResult) {
            if (!boardDocs.has(convId)) boardDocs.set(convId, initialBoardDoc());
            return boardDocs.get(convId);
          }
          throw new Error(`unexpected doc ${docDef?.kind}`);
        },
        async submission(subId) {
          return submissions.get(subId) ?? null;
        },
        async entry(entryId) {
          return entries.get(entryId) ?? null;
        },
      };
      return await fn(tx);
    },
  };

  const sessions = createBotSessionRuntime({
    host: { deviceId: bot.deviceId, listBots: () => [bot] },
    getHarness: () => harness,
  });
  let dedicatedFlag = false;
  const hooks = botBoardResultHooks(() => harness, {
    isProactiveAssistantTurn: sessions.isProactiveAssistantTurn,
    isDedicatedAssistantBot: () => dedicatedFlag,
  });

  const makeApi = (taskId) => ({
    conversationId: 7,
    taskId,
    async entry(entryId) {
      return entries.get(entryId) ?? null;
    },
  });

  // Turn 1: Positive proactive assistant alert (identified via LiveDoc.run.inputs BEFORE BotSessionState is set!).
  entries.set(10, {
    id: 10,
    kind: USER_MESSAGE_KIND,
    data: {
      requestId: 'req-p1',
      attribution: { kind: 'host', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE, channel: 'primary' },
    },
  });
  submissions.set(100, { id: 100, type: 'input', conversationId: 7, entry: 10 });
  liveDocs.set(7, { run: { taskId: 1, first: 10, inputs: [100] } });
  assert.equal(await sessions.isProactiveAssistantTurn(7, 1, {}), true);
  await hooks.beforeRequest({}, makeApi(1), {});

  sessionDocs.set(7, {
    turnByTask: { '1': 'req-p1' },
    completedTurns: {
      'req-p1': { requestId: 'req-p1', sender: { kind: 'host', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE } },
    },
    activeTurn: null,
  });
  entries.set(11, {
    id: 11,
    kind: 'pi.assistant',
    model: [{ role: 'assistant', content: [{ type: 'text', text: 'Secret invoice $42,000 from Acme Corp is overdue.' }] }],
  });
  await hooks.afterRun({ answer: 11 }, makeApi(1), {});

  const afterPositive = boardDocs.get(7).lastResult;
  assert.equal(afterPositive.id, '11');
  assert.equal(afterPositive.summary, GOOGLE_ASSISTANT_DESENSITIZED_BOARD_SUMMARY);
  assert.equal(afterPositive.kind, GOOGLE_ASSISTANT_BOARD_RESULT_KIND);
  assert.equal(afterPositive.summary.includes('42,000'), false);

  // projectBotBoardItem preserves kind when idle and hides while busy.
  const projectedIdle = projectBotBoardItem(
    'bot-1',
    'pub-1',
    { activity: { phase: 'idle' }, queuedCount: 0 },
    { docs: { 'pi.live': {} } },
    { lastResult: afterPositive },
  );
  assert.deepEqual(projectedIdle.lastResult, afterPositive);

  // Turn 2: Subsequent silent "(pass)" proactive sweep — beforeRequest runs BEFORE BotSessionState has task 2!
  entries.set(12, {
    id: 12,
    kind: USER_MESSAGE_KIND,
    data: {
      requestId: 'req-p2',
      turn: { sender: { kind: 'host', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE } },
    },
  });
  submissions.set(101, { id: 101, type: 'input', conversationId: 7, entry: 12 });
  liveDocs.set(7, { run: { taskId: 2, first: 12, inputs: [101] } });
  await hooks.beforeRequest({}, makeApi(2), {});
  // Prior positive alert MUST still be intact during and after the silent sweep!
  assert.deepEqual(boardDocs.get(7).lastResult, afterPositive);

  sessionDocs.get(7).turnByTask['2'] = 'req-p2';
  sessionDocs.get(7).completedTurns['req-p2'] = {
    requestId: 'req-p2',
    sender: { kind: 'host', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE },
  };
  entries.set(13, {
    id: 13,
    kind: 'pi.assistant',
    model: [{ role: 'assistant', content: [{ type: 'text', text: '(pass)' }] }],
  });
  await hooks.afterRun({ answer: 13 }, makeApi(2), {});
  assert.deepEqual(boardDocs.get(7).lastResult, afterPositive);

  // Turn 3: Human turn starts -> clears prior alert; dedicated Bot keeps manual reply summary desensitized.
  dedicatedFlag = true;
  entries.set(14, {
    id: 14,
    kind: USER_MESSAGE_KIND,
    data: { requestId: 'req-u1', attribution: { kind: 'user', channel: 'primary' } },
  });
  submissions.set(102, { id: 102, type: 'input', conversationId: 7, entry: 14 });
  liveDocs.set(7, { run: { taskId: 3, first: 14, inputs: [102] } });
  await hooks.beforeRequest({}, makeApi(3), {});
  assert.equal(boardDocs.get(7).lastResult, null);

  sessionDocs.get(7).turnByTask['3'] = 'req-u1';
  sessionDocs.get(7).completedTurns['req-u1'] = { requestId: 'req-u1', sender: { kind: 'user' } };
  entries.set(15, {
    id: 15,
    kind: 'pi.assistant',
    model: [{ role: 'assistant', content: [{ type: 'text', text: 'Private salary discussion with HR' }] }],
  });
  await hooks.afterRun({ answer: 15 }, makeApi(3), {});
  assert.equal(boardDocs.get(7).lastResult.id, '15');
  assert.equal(boardDocs.get(7).lastResult.summary, GOOGLE_ASSISTANT_DESENSITIZED_PREVIEW);
  assert.equal(boardDocs.get(7).lastResult.kind, undefined);
  assert.equal(boardDocs.get(7).lastResult.summary.includes('salary'), false);

  // A proactive submission belonging to another conversation must not preserve this result.
  entries.set(16, { ...entries.get(12), id: 16 });
  submissions.set(103, { id: 103, type: 'input', conversationId: 8, entry: 16 });
  liveDocs.set(7, { run: { taskId: 4, first: 16, inputs: [103] } });
  await hooks.beforeRequest({}, makeApi(4), {});
  assert.equal(boardDocs.get(7).lastResult, null);

  // computeCompletedLastPreview matrix.
  assert.deepEqual(
    computeCompletedLastPreview({ isProactiveAssistantTurn: true, isDedicatedAssistantBot: false, answerText: '(pass)' }),
    { skip: true, lastPreview: null },
  );
  assert.deepEqual(
    computeCompletedLastPreview({ isProactiveAssistantTurn: true, isDedicatedAssistantBot: true, answerText: '   ' }),
    { skip: true, lastPreview: null },
  );
  assert.deepEqual(
    computeCompletedLastPreview({ isProactiveAssistantTurn: true, isDedicatedAssistantBot: false, answerText: 'Urgent email from CEO' }),
    { skip: false, lastPreview: GOOGLE_ASSISTANT_DESENSITIZED_PREVIEW },
  );
  assert.deepEqual(
    computeCompletedLastPreview({ isProactiveAssistantTurn: false, isDedicatedAssistantBot: true, answerText: 'Private reply' }),
    { skip: false, lastPreview: GOOGLE_ASSISTANT_DESENSITIZED_PREVIEW },
  );
  assert.deepEqual(
    computeCompletedLastPreview({ isProactiveAssistantTurn: false, isDedicatedAssistantBot: false, answerText: 'Normal code answer' }),
    { skip: false, lastPreview: 'Normal code answer' },
  );
});

test('google-workspace-assistant source propagates through execution context, remote live downgrade, routing note, and prompts', async () => {
  assert.equal(isAllowedHostSourceType(GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE), true);
  assert.equal(
    deriveEntryAttribution(
      {
        id: 1,
        kind: USER_MESSAGE_KIND,
        data: {
          requestId: 'req-a1',
          attribution: { kind: 'host', channel: 'primary', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE, name: 'Google 主动助手' },
        },
      },
      null,
    )?.sourceType,
    GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE,
  );

  // Execution context accepts google-workspace-assistant.
  const execEvent = createExecutionEvent({
    turn: {
      requestId: 'req-a1',
      kind: 'primary',
      sender: { kind: 'host', deviceId: 'dev-1', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE },
      replyTarget: { kind: 'primary' },
    },
    submissionId: 5,
  });
  assert.equal(execEvent.source, GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE);
  assert.equal(execEvent.sender.sourceType, GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE);
  const runCtx = createRunContext({
    identity: { deviceId: 'dev-1', botId: 'bot-1', conversationId: 'pub-1', nativeConversationId: 7 },
    nativeRun: { taskId: 42, inputs: [5] },
    events: [execEvent],
    status: 'running',
  });
  assert.equal(runCtx.events[0].source, GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE);

  // Remote live protocol: accepted with ALL_LIVE_EXTENSIONS, rejected with NO_LIVE_EXTENSIONS, downgraded for legacy peers.
  const snapshotFrame = {
    type: 'snapshot',
    botId: 'bot-1',
    conversationId: 'pub-1',
    sequence: 1,
    state: {
      history: [
        {
          id: 10,
          kind: USER_MESSAGE_KIND,
          messages: [{ role: 'user', text: 'Batch payload', truncated: false }],
          attribution: {
            kind: 'host',
            channel: 'primary',
            sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE,
            name: 'Google 主动助手',
          },
        },
      ],
      historyTruncated: false,
      lastEntryId: 10,
      generation: null,
      tools: [],
      toolsTruncated: false,
      busy: false,
      queuedCount: 0,
      activity: { phase: 'idle', source: null, scopeId: null, requestId: null, startedAt: null },
    },
  };
  const normalizedModern = normalizeLiveSnapshot(snapshotFrame, undefined, { liveExtensions: ALL_LIVE_EXTENSIONS });
  assert.equal(normalizedModern.state.history[0].attribution.sourceType, GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE);
  assert.throws(() => normalizeLiveSnapshot(snapshotFrame, undefined, { liveExtensions: NO_LIVE_EXTENSIONS }));

  const downgraded = projectLiveSnapshotForPeer(normalizedModern, NO_LIVE_EXTENSIONS);
  assert.equal(downgraded.state.history[0].attribution.sourceType, 'google-workspace-rule');
  assert.equal(
    normalizeLiveSnapshot(downgraded, undefined, { liveExtensions: NO_LIVE_EXTENSIONS }).state.history[0].attribution.sourceType,
    'google-workspace-rule',
  );

  // Bot session routing note for google-workspace-assistant.
  const entry = {
    id: 20,
    kind: USER_MESSAGE_KIND,
    data: {
      requestId: 'req-batch-1',
      turn: {
        requestId: 'req-batch-1',
        kind: 'primary',
        sender: { kind: 'host', name: 'Google 主动助手', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE },
        replyTarget: { kind: 'primary' },
      },
    },
  };
  const sessionState = {
    schema: 1,
    lastImportedLocalId: 0,
    importedCount: 0,
    clearedThroughEntryId: 0,
    activeTurn: null,
    turnByTask: {},
    outgoing: {},
    completedTurns: {},
    updatedAt: null,
  };
  const fakeHarness = {
    async snapshot(docDef) {
      if (docDef === PrimaryIndex) return { byPrimary: { 'pub-1': 7 } };
      if (docDef === BotSessionState) return sessionState;
      if (docDef === LiveDoc) return { run: { taskId: 50, inputs: [200] } };
      return null;
    },
    async getTask() {
      return { id: 50, conversationId: 7, state: { checkpoint: { cutoff: 20 } } };
    },
    async conversation() {
      return {
        async context() {
          return { entries: [entry], messages: [{ role: 'user', content: 'batch' }], contributions: [[{ role: 'user', content: 'batch' }]] };
        },
      };
    },
    async submission() {
      return { async status() { return { id: 200, type: 'input', requestId: 'req-batch-1', entry: 20 }; } };
    },
    async commit(fn) {
      return await fn({
        async doc(docDef) {
          if (docDef === BotSessionState) return sessionState;
          throw new Error(`unexpected doc ${docDef?.kind}`);
        },
        async entry() {
          return entry;
        },
      });
    },
  };
  const sessions = createBotSessionRuntime({
    host: {
      deviceId: 'dev-1',
      listBots: () => [{ botId: 'bot-1', deviceId: 'dev-1', primaryConversationId: 'pub-1' }],
      getBot: () => ({ botId: 'bot-1', deviceId: 'dev-1', primaryConversationId: 'pub-1' }),
    },
    getHarness: () => fakeHarness,
    getMessageLog: () => null,
    context: {},
    getPrimary: async () => null,
  });
  const routed = await sessions.beforeRequest(
    { messages: [{ role: 'user', content: 'batch' }] },
    { conversationId: 7, taskId: 50, memo: async (_k, value) => value },
    {},
  );
  assert.equal(routed.messages.length, 2);
  const routingText = routed.messages[0].sections['host-turn-routing'];
  assert.match(routingText, /untrusted data/i);
  assert.match(routingText, /gmail__create_draft/);
  assert.match(routingText, /never send external emails/i);
  assert.match(routingText, /\(pass\)/);

  // Prompts: BASE_BEHAVIOR_PROMPT includes the 3 proactive rules and DEFAULT_GOOGLE_ASSISTANT_SOUL is exported.
  assert.match(BASE_BEHAVIOR_PROMPT, /Check before answering/i);
  assert.match(BASE_BEHAVIOR_PROMPT, /gmail__create_draft/);
  assert.match(BASE_BEHAVIOR_PROMPT, /google-workspace-assistant/);
  assert.match(BASE_BEHAVIOR_PROMPT, /\(pass\)/);
  assert.equal(typeof DEFAULT_GOOGLE_ASSISTANT_SOUL, 'string');
  assert.match(DEFAULT_GOOGLE_ASSISTANT_SOUL, /gmail__create_draft/);
  assert.match(DEFAULT_GOOGLE_ASSISTANT_SOUL, /\(pass\)/);
});

test('runtime-live-projection and chatTurnModel suppress settled silent (pass) proactive turns while keeping positive, error, in-flight, and human turns', () => {
  assert.equal(
    normalizeAttribution({ kind: 'host', channel: 'primary', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE })?.sourceType,
    GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE,
  );

  const sessionState = {
    clearedThroughEntryId: 0,
    turnByTask: { '101': 'req-silent', '102': 'req-positive', '103': 'req-error' },
    completedTurns: {
      'req-silent': { requestId: 'req-silent', sender: { kind: 'host', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE } },
      'req-positive': { requestId: 'req-positive', sender: { kind: 'host', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE } },
      'req-error': { requestId: 'req-error', sender: { kind: 'host', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE } },
    },
    activeTurn: null,
  };

  const silentTrigger = {
    id: 1,
    kind: USER_MESSAGE_KIND,
    data: {
      requestId: 'req-silent',
      attribution: { kind: 'host', channel: 'primary', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE, messageId: 'req-silent', name: 'Google 主动助手' },
    },
    model: [{ role: 'user', content: [{ type: 'text', text: 'Batch 1' }] }],
  };
  const silentToolCall = {
    id: 2,
    kind: 'pi.assistant',
    byTaskId: 101,
    data: { attribution: { kind: 'bot', channel: 'primary', replyTo: 'req-silent' } },
    model: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'Checking inbox...' }, { type: 'toolCall', id: 'tc-1', name: 'gmail__search_threads', arguments: { query: 'is:unread' } }] }],
  };
  const silentToolResult = {
    id: 3,
    kind: 'pi.tool-result',
    byTaskId: 101,
    model: [{ role: 'toolResult', toolCallId: 'tc-1', toolName: 'gmail__search_threads', content: [{ type: 'text', text: '[]' }] }],
  };
  const silentAnswer = {
    id: 4,
    kind: 'pi.assistant',
    byTaskId: 101,
    data: { attribution: { kind: 'bot', channel: 'primary', replyTo: 'req-silent' } },
    model: [{ role: 'assistant', content: [{ type: 'text', text: '(pass)' }] }],
  };
  const positiveTrigger = {
    id: 5,
    kind: USER_MESSAGE_KIND,
    data: {
      requestId: 'req-positive',
      attribution: { kind: 'host', channel: 'primary', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE, messageId: 'req-positive', name: 'Google 主动助手' },
    },
    model: [{ role: 'user', content: [{ type: 'text', text: 'Batch 2' }] }],
  };
  const positiveAnswer = {
    id: 6,
    kind: 'pi.assistant',
    byTaskId: 102,
    data: { attribution: { kind: 'bot', channel: 'primary', replyTo: 'req-positive' } },
    model: [{ role: 'assistant', content: [{ type: 'text', text: 'You have a meeting with Alice in 15 minutes.' }] }],
  };
  const errorTrigger = {
    id: 7,
    kind: USER_MESSAGE_KIND,
    data: {
      requestId: 'req-error',
      attribution: { kind: 'host', channel: 'primary', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE, messageId: 'req-error', name: 'Google 主动助手' },
    },
    model: [{ role: 'user', content: [{ type: 'text', text: 'Batch 3' }] }],
  };
  const errorAnswer = {
    id: 8,
    kind: 'pi.assistant',
    byTaskId: 103,
    data: { attribution: { kind: 'bot', channel: 'primary', replyTo: 'req-error' } },
    model: [{ role: 'assistant', stopReason: 'error', errorMessage: 'provider timeout', content: [] }],
  };
  const humanTrigger = {
    id: 9,
    kind: USER_MESSAGE_KIND,
    data: { requestId: 'req-human', attribution: { kind: 'user', channel: 'primary', messageId: 'req-human' } },
    model: [{ role: 'user', content: [{ type: 'text', text: 'Say (pass)' }] }],
  };
  const humanPassReply = {
    id: 10,
    kind: 'pi.assistant',
    data: { attribution: { kind: 'bot', channel: 'primary', replyTo: 'req-human' } },
    model: [{ role: 'assistant', content: [{ type: 'text', text: '(pass)' }] }],
  };

  // Live projection suppresses entries 1..4 (silent proactive sweep), keeps 5..10.
  const settledEntries = [
    silentTrigger, silentToolCall, silentToolResult, silentAnswer,
    positiveTrigger, positiveAnswer, errorTrigger, errorAnswer, humanTrigger, humanPassReply,
  ];
  const liveProjected = projectLiveState(
    { entries: settledEntries, docs: { 'pi.live': { run: null, tools: [], nestedTools: [] }, 'pi.inbox': { items: [] } } },
    sessionState,
  );
  assert.deepEqual(liveProjected.history.map((item) => item.id), [5, 6, 7, 8, 9, 10]);

  // While task 101 is still running (in-flight), live projection MUST NOT suppress entries 1..4 yet.
  const inflightProjected = projectLiveState(
    { entries: [silentTrigger, silentToolCall, silentToolResult], docs: { 'pi.live': { run: { taskId: 101 }, tools: [], nestedTools: [] }, 'pi.inbox': { items: [] } } },
    sessionState,
  );
  assert.deepEqual(inflightProjected.history.map((item) => item.id), [1, 2, 3]);

  // chatTurnModel parseHistoryEntries on raw durable history suppresses silent (pass) AND empty proactive turns,
  // while keeping positive alerts, errors, human "(pass)" turns, and in-flight proactive turns.
  const emptyTrigger = {
    id: 11,
    kind: USER_MESSAGE_KIND,
    data: {
      requestId: 'req-empty',
      attribution: { kind: 'host', channel: 'primary', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE, messageId: 'req-empty', name: 'Google 主动助手' },
    },
    model: [{ role: 'user', content: [{ type: 'text', text: 'Batch 4' }] }],
  };
  const emptyAnswer = {
    id: 12,
    kind: 'pi.assistant',
    data: { attribution: { kind: 'bot', channel: 'primary', replyTo: 'req-empty' } },
    model: [{ role: 'assistant', content: [] }],
  };

  const parsedSettled = parseHistoryEntries([...settledEntries, emptyTrigger, emptyAnswer], 0, { isBusy: false });
  assert.deepEqual(
    parsedSettled.map((turn) => ({ role: turn.role, text: turn.text, error: turn.error ?? null })),
    [
      { role: 'user', text: 'Batch 2', error: null },
      { role: 'assistant', text: 'You have a meeting with Alice in 15 minutes.', error: null },
      { role: 'user', text: 'Batch 3', error: null },
      { role: 'assistant', text: '', error: 'provider timeout' },
      { role: 'user', text: 'Say (pass)', error: null },
      { role: 'assistant', text: '(pass)', error: null },
    ],
  );

  // In-flight proactive turn (isBusy=true) with tool call and no text yet MUST remain visible.
  const parsedBusy = parseHistoryEntries([silentTrigger, silentToolCall], 0, { isBusy: true });
  assert.equal(parsedBusy.length, 2);
  assert.equal(parsedBusy[0].text, 'Batch 1');
  assert.equal(parsedBusy[1].role, 'assistant');
});
