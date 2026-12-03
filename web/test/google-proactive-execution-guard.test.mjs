import test from 'node:test';
import assert from 'node:assert/strict';
import { GOOGLE_ASSISTANT_ALLOWED_TOOLS, GOOGLE_WORKSPACE_INSTALLATION_ID } from '../../center-contract/google-workspace.js';
import { openCenterExecution } from '../../center-server/execution.js';
import { createGoogleWorkspaceMcpAdapter } from '../../center-server/google-workspace/mcp-server.js';

const TARGET = { deviceId: 'host-1', botId: 'google-bot' };
const ADA = 'ada@example.test';
const BLOCKED = [
  'gmail__send_email', 'gmail__trash_message', 'calendar__create_event', 'drive__share_file',
  'drive__download_file_content', 'docs__update_doc', 'sheets__update_values', 'contacts__create_contact',
];
const FOREGROUND = { backgroundProactive: false, interactiveApproval: true };
const BACKGROUND = { backgroundProactive: true, interactiveApproval: true };

function fixture(t, mode) {
  const env = { calls: [], grants: [], result: { structuredContent: { ok: true } } };
  const products = ['gmail', 'calendar', 'drive', 'docs', 'sheets', 'contacts'];
  const nativeTools = Object.fromEntries(products.map(product => [product, []]));
  for (const name of [...new Set([...GOOGLE_ASSISTANT_ALLOWED_TOOLS, ...BLOCKED])]) {
    const [product, upstreamName] = name.split('__');
    nativeTools[product].push({ name: upstreamName, inputSchema: { type: 'object', properties: {} } });
  }
  const adapter = createGoogleWorkspaceMcpAdapter({
    accounts: {
      connectedProducts: () => products,
      resolveGrant(account, options) {
        env.grants.push({ account, ...options });
        return { sub: 'sub-ada', email: ADA, getAccessToken: () => 'access-test' };
      },
    },
    getAssistantBinding: () => ({ ...TARGET, mode, enabled: true, accounts: [ADA] }),
    fetchImpl(url, init) {
      const request = JSON.parse(init.body);
      if (request.method === 'tools/list') {
        const parsed = new URL(url);
        const host = parsed.hostname;
        const product = host === 'people.googleapis.com' ? 'contacts' : host.split('mcp.')[0];
        const isSelf = parsed.pathname === '/mcp/v1self';
        // Real Google /mcp/v1 exposes interactive-only tools like send_email that /mcp/v1self omits.
        const tools = isSelf
          ? nativeTools[product].filter(item => item.name !== 'send_email')
          : nativeTools[product];
        return Response.json({ jsonrpc: '2.0', id: request.id, result: { tools } });
      }
      env.calls.push({ url, params: request.params });
      return Response.json({ jsonrpc: '2.0', id: request.id, result: env.result });
    },
  });
  const execution = openCenterExecution({
    store: { listDeviceBots: deviceId => deviceId === TARGET.deviceId ? [{ botId: TARGET.botId }] : [] },
    builtinAdapters: { [GOOGLE_WORKSPACE_INSTALLATION_ID]: adapter },
  });
  t.after(() => execution.close());
  env.list = options => execution.listTools(TARGET.deviceId, GOOGLE_WORKSPACE_INSTALLATION_ID, { botId: TARGET.botId, ...options });
  env.call = (name, args = {}, options = FOREGROUND) => execution.callTool(TARGET.deviceId, GOOGLE_WORKSPACE_INSTALLATION_ID, {
    botId: TARGET.botId, callId: 'tool-call', name, args, ...options,
  });
  return env;
}

function assertError(result, code) {
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).error.code, code);
}

for (const [mode, options] of [['dedicated', FOREGROUND], ['existing', BACKGROUND]]) {
  test(`${mode} assistant turn lists and executes only the read and in-thread draft allowlist`, async (t) => {
    const env = fixture(t, mode);
    const { tools } = await env.list(options);
    assert.deepEqual(tools.map(({ name }) => name).sort(), [...GOOGLE_ASSISTANT_ALLOWED_TOOLS].sort());
    for (const name of BLOCKED) assertError(await env.call(name, {}, options), 'FORBIDDEN');
    assert.deepEqual(env.calls, []);

    const result = await env.call('gmail__search_threads', { query: 'is:unread', backgroundProactive: false, interactiveApproval: true }, options);
    assert.deepEqual(JSON.parse(result.content[0].text), { ok: true });
    const { url, params } = env.calls[0];
    assert.equal(url, 'https://gmailmcp.googleapis.com/mcp/v1self');
    assert.deepEqual(params.arguments, { query: 'is:unread' });
    assert.deepEqual(env.grants.at(-1).allowedAccounts, new Set([ADA]));
  });

  test(`${mode} assistant rejects drafts with missing reply context, recipient fields, or attachments`, async (t) => {
    const env = fixture(t, mode);
    const draft = { replyToMessageId: 'existing-message', body: 'Reply only' };
    for (const args of [
      { body: 'not a reply' }, { replyToMessageId: 'existing-message' }, { ...draft, replyToMessageId: ' ' },
      ...['to', 'cc', 'bcc', 'attachments', 'subject'].map(field => ({ ...draft, [field]: [] })),
    ]) {
      assertError(await env.call('gmail__create_draft', args, options), 'FORBIDDEN');
    }
    assert.deepEqual(env.calls, []);
    for (const args of [draft, { replyToMessageId: draft.replyToMessageId, htmlBody: '<p>Reply only</p>' }]) {
      const result = await env.call('gmail__create_draft', args, options);
      assert.deepEqual(JSON.parse(result.content[0].text), { ok: true });
      assert.equal(env.calls.at(-1).params.name, 'create_draft');
      assert.deepEqual(env.calls.at(-1).params.arguments, args);
    }
  });
}

test('an existing Bot can use interactive foreground tools but background approval is skipped at the self endpoint', async (t) => {
  const env = fixture(t, 'existing');
  const foreground = await env.list(FOREGROUND);
  assert.ok(foreground.tools.some(({ name }) => name === 'gmail__send_email'));
  const sent = await env.call('gmail__send_email', { body: 'user-requested' });
  assert.deepEqual(JSON.parse(sent.content[0].text), { ok: true });
  assert.equal(env.calls[0].url, 'https://gmailmcp.googleapis.com/mcp/v1');
  assert.equal(env.grants.at(-1).allowedAccounts, null);

  env.result = {
    resultType: 'input_required', requestState: 'private-state',
    inputRequests: { approval_choice: { method: 'elicitation/create', params: {
      mode: 'form', message: 'Approve draft',
      requestedSchema: { type: 'object', properties: { approval_choice: { type: 'string', enum: ['ALLOW_ONCE', 'DENY_ONCE'] } } },
    } } },
  };
  const skipped = await env.call('gmail__create_draft', { replyToMessageId: 'message-1', body: 'reply' }, BACKGROUND);
  assertError(skipped, 'GOOGLE_APPROVAL_REQUIRED');
  assert.equal(env.calls.length, 2);
  assert.equal(env.calls[1].url, 'https://gmailmcp.googleapis.com/mcp/v1self');
  assert.deepEqual(env.calls[1].params._meta['io.modelcontextprotocol/clientCapabilities'], {});
  assert.doesNotMatch(JSON.stringify(skipped), /input_required|challengeId|requestState|private-state|google-approval/);
});
