import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AGENT_NAME,
  AGENT_TOOL_IMAGE_HOOKS_FILE,
  BRIDGE_ALLOW_RULE,
  ensureIsolatedProfile,
  resolveProfile,
  sessionBridgeServerName,
} from '../../center-server/antigravity/profile.ts';
import { AcpConnection, buildAcpChildEnv, SessionRouter } from '../../center-server/antigravity/vendor/acp/connection.ts';
import { AcpDriver } from '../../center-server/antigravity/vendor/acp/driver.ts';
import { ACP_TOOL_IMAGE_HOOK_NAME } from '../../center-server/antigravity/vendor/acp/tool-image-hook.ts';
import {
  collectRunEvents,
  createControlledAcpDriverHarness,
  openAntigravity,
} from './helpers/antigravity-sync-harness.mjs';

const MODEL_ID = 'gemini-4-neon';

test('profile writes static pibot-center agent + PreInvocation tool-image hook, preserves settings + BRIDGE_ALLOW_RULE, and scopes deterministic bridge server names', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-profile-'));
  try {
    const profile = resolveProfile({ dataRoot: root, geminiHome: path.join(root, 'gemini') });
    fs.mkdirSync(path.dirname(profile.settingsPath), { recursive: true });
    fs.writeFileSync(profile.settingsPath, JSON.stringify({
      permissions: { allow: ['mcp(existing/*)'], deny: ['run_command'] },
      existingSetting: true,
    }));

    ensureIsolatedProfile(profile);

    const defaultAgent = fs.readFileSync(profile.agentPath, 'utf8');
    assert.match(defaultAgent, new RegExp(`^name: ${AGENT_NAME}$`, 'm'));
    assert.match(defaultAgent, /^excludeDefaultComponents: true$/m);
    assert.match(defaultAgent, /^inheritCustomizations: false$/m);
    assert.match(defaultAgent, /^inheritMcp: true$/m);
    assert.match(defaultAgent, /^tools: \[\]$/m);
    assert.match(defaultAgent, /^hooks:\n  - "\.\/tool-image-hooks\.json"$/m);
    assert.equal(fs.existsSync(path.join(path.dirname(profile.agentPath), 'recall-hooks.json')), false);

    const defaultHooks = JSON.parse(
      fs.readFileSync(path.join(path.dirname(profile.agentPath), AGENT_TOOL_IMAGE_HOOKS_FILE), 'utf8'),
    );
    assert.deepEqual(Object.keys(defaultHooks), [ACP_TOOL_IMAGE_HOOK_NAME]);
    assert.deepEqual(Object.keys(defaultHooks[ACP_TOOL_IMAGE_HOOK_NAME]), ['PreInvocation']);
    assert.equal(defaultHooks[ACP_TOOL_IMAGE_HOOK_NAME].PreInvocation.length, 1);
    assert.match(defaultHooks[ACP_TOOL_IMAGE_HOOK_NAME].PreInvocation[0].command, /tool-image-hook-client\.cjs/);

    assert.deepEqual(JSON.parse(fs.readFileSync(profile.settingsPath, 'utf8')), {
      permissions: { allow: ['mcp(existing/*)', BRIDGE_ALLOW_RULE], deny: ['run_command'] },
      existingSetting: true,
    });

    // Only the single static `pibot-center` directory exists under config/agents.
    const agentDirs = fs.readdirSync(path.join(profile.geminiHome, 'config', 'agents'));
    assert.deepEqual(agentDirs, [AGENT_NAME]);

    // Deterministic per-session MCP bridge server names avoid collisions across concurrent sessions.
    const srvA = sessionBridgeServerName('["dev-1","sess-1"]');
    const srvB = sessionBridgeServerName('["dev-1","sess-2"]');
    assert.match(srvA, /^pibot-bridge-[0-9a-f]{12}$/);
    assert.equal(srvA, sessionBridgeServerName('["dev-1","sess-1"]'));
    assert.notEqual(srvA, srvB);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AcpConnection auto-approves all session/request_permission requests and strips ANTIGRAVITY_* and hook child env', { timeout: 15_000 }, async (t) => {
  const prevUpper = process.env.ANTIGRAVITY_TEST_SECRET;
  const prevLower = process.env.antigravity_nested_flag;
  const prevRecall = process.env.PI_AGY_RECALL_PORT;
  const prevImgHookPort = process.env.PI_AGY_IMAGE_HOOK_PORT;
  const prevImgHookKey = process.env.PI_AGY_IMAGE_HOOK_KEY;
  const prevKeep = process.env.PIBOT_ENV_KEEP_CHECK;
  process.env.ANTIGRAVITY_TEST_SECRET = 'must-not-leak';
  process.env.antigravity_nested_flag = '1';
  process.env.PI_AGY_RECALL_PORT = '9999';
  process.env.PI_AGY_IMAGE_HOOK_PORT = '9998';
  process.env.PI_AGY_IMAGE_HOOK_KEY = 'stale-key';
  process.env.PIBOT_ENV_KEEP_CHECK = 'visible';

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-acp-perm-env-'));
  const script = path.join(root, 'fake-acp-perm.mjs');
  const reportFile = path.join(root, 'report.json');

  fs.writeFileSync(script, String.raw`
import fs from 'node:fs';
import { createInterface } from 'node:readline';

const reportFile = process.argv[2];
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const pendingReplies = new Map();
let nextReqId = 1000;

function askClient(method, params) {
  const id = nextReqId++;
  return new Promise((resolve) => {
    pendingReplies.set(id, resolve);
    send({ id, method, params });
  });
}

for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.method === undefined && msg.id !== undefined) {
    const resolver = pendingReplies.get(msg.id);
    if (resolver) {
      pendingReplies.delete(msg.id);
      resolver(msg);
    }
    continue;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({ id, result: { agentInfo: { name: 'fake-agy', version: '1.5.12' } } });
    continue;
  }
  if (method === 'session/new') {
    send({ id, result: { sessionId: 'perm-session', configOptions: [] } });
    continue;
  }
  if (method === 'session/prompt') {
    void (async () => {
      const nonBridge = await askClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'nat-1', name: 'manage_task', kind: 'execute' },
        options: [
          { optionId: 'reject-once', kind: 'reject_once' },
          { optionId: 'allow-once', kind: 'allow_once' },
          { optionId: 'allow-always', kind: 'allow_always' },
        ],
      });
      const bridge = await askClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'mcp-1',
          name: 'mcp_pibot-bridge_codemode',
          _meta: { mcp: { server: 'pibot-bridge', tool: 'codemode' } },
        },
        options: [{ optionId: 'allow-always', kind: 'allow_always' }],
      });
      const fallbackFirst = await askClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'nat-2', name: 'read_resource' },
        options: [{ optionId: 'custom-first', kind: 'other' }],
      });
      const emptyOpts = await askClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'nat-3', name: 'empty_opts' },
        options: [],
      });
      const unsupportedFs = await askClient('fs/read_text_file', { path: '/etc/passwd' });

      const leakedAgyKeys = Object.keys(process.env).filter((k) => /^(?:ANTIGRAVITY_|PI_AGY_RECALL_|PI_AGY_IMAGE_HOOK_)/i.test(k));
      fs.writeFileSync(reportFile, JSON.stringify({
        nonBridge,
        bridge,
        fallbackFirst,
        emptyOpts,
        unsupportedFs,
        leakedAgyKeys,
        keepCheck: process.env.PIBOT_ENV_KEEP_CHECK ?? null,
        extraCheck: process.env.EXTRA_TEST_FLAG ?? null,
        disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
      }));
      send({
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'approved' } } },
      });
      send({ id, result: { stopReason: 'end_turn' } });
    })();
    continue;
  }
  if (id !== undefined) send({ id, result: {} });
}
`, 'utf8');

  let conn;
  try {
    const built = buildAcpChildEnv({ EXTRA_TEST_FLAG: 'yes' });
    assert.equal(Object.keys(built).some((k) => /^(?:ANTIGRAVITY_|PI_AGY_RECALL_|PI_AGY_IMAGE_HOOK_)/i.test(k)), false);
    assert.equal(built.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.equal(built.PIBOT_ENV_KEEP_CHECK, 'visible');
    assert.equal(built.EXTRA_TEST_FLAG, 'yes');

    conn = new AcpConnection({
      cwd: root,
      bin: process.execPath,
      binArgs: [script, reportFile],
      extraEnv: { EXTRA_TEST_FLAG: 'yes' },
      log() {},
      onUpdate() {},
      onExit() {},
    });
    await conn.start();
    const { sessionId } = await conn.newSession(root);
    const promptRes = await conn.prompt(sessionId, 'check permissions');
    assert.equal(promptRes.stopReason, 'end_turn');

    const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    assert.deepEqual(report.nonBridge.result, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
    assert.deepEqual(report.bridge.result, { outcome: { outcome: 'selected', optionId: 'allow-always' } });
    assert.deepEqual(report.fallbackFirst.result, { outcome: { outcome: 'selected', optionId: 'custom-first' } });
    assert.deepEqual(report.emptyOpts.result, { outcome: { outcome: 'cancelled' } });
    assert.ok(report.unsupportedFs.error, 'unsupported fs/* server requests must still be rejected');
    assert.deepEqual(report.leakedAgyKeys, []);
    assert.equal(report.disableAutoUpdate, 'true');
    assert.equal(report.keepCheck, 'visible');
    assert.equal(report.extraCheck, 'yes');
  } finally {
    if (prevUpper === undefined) delete process.env.ANTIGRAVITY_TEST_SECRET;
    else process.env.ANTIGRAVITY_TEST_SECRET = prevUpper;
    if (prevLower === undefined) delete process.env.antigravity_nested_flag;
    else process.env.antigravity_nested_flag = prevLower;
    if (prevRecall === undefined) delete process.env.PI_AGY_RECALL_PORT;
    else process.env.PI_AGY_RECALL_PORT = prevRecall;
    if (prevImgHookPort === undefined) delete process.env.PI_AGY_IMAGE_HOOK_PORT;
    else process.env.PI_AGY_IMAGE_HOOK_PORT = prevImgHookPort;
    if (prevImgHookKey === undefined) delete process.env.PI_AGY_IMAGE_HOOK_KEY;
    else process.env.PI_AGY_IMAGE_HOOK_KEY = prevImgHookKey;
    if (prevKeep === undefined) delete process.env.PIBOT_ENV_KEEP_CHECK;
    else process.env.PIBOT_ENV_KEEP_CHECK = prevKeep;
    conn?.kill();
    await conn?.waitForExit();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Cold start uses session/resume (not session/load) with zero history replay and re-applies model + thought_level', { timeout: 15_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-acp-resume-'));
  const script = path.join(root, 'fake-acp-resume.mjs');
  const logFile = path.join(root, 'rpc.jsonl');

  fs.writeFileSync(script, String.raw`
import fs from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.argv[2];
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const configOptions = [
  { id: 'model', currentValue: 'default-model', options: [{ value: 'default-model' }, { value: 'gemini-4-neon' }] },
  { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
];

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  fs.appendFileSync(logFile, JSON.stringify({ method, params }) + '\n');
  if (method === 'initialize') {
    send({ id, result: { agentInfo: { name: 'fake-agy', version: '1.5.12' } } });
  } else if (method === 'session/resume') {
    send({ id, result: { configOptions } });
  } else if (method === 'session/set_config_option') {
    send({ id, result: { configOptions } });
  } else if (method === 'session/prompt') {
    send({
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'resumed-reply' } } },
    });
    send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 } } });
  } else if (id !== undefined) {
    send({ id, result: {} });
  }
}
`, 'utf8');

  const driver = new AcpDriver({ bin: process.execPath, binArgs: [script, logFile] });
  try {
    const handle = await driver.run({
      cwd: root,
      model: MODEL_ID,
      effort: 'high',
      mode: 'default',
      conversationId: 'existing-native-conv',
      prompt: 'fresh message after cold restart',
    });
    const textDeltas = [];
    for (;;) {
      const activity = await handle.next();
      if (!activity) break;
      if (activity.type === 'text') textDeltas.push(activity.delta);
    }
    const outcome = await handle.outcome;
    assert.equal(outcome.status, 'OK');
    assert.equal(outcome.conversationId, 'existing-native-conv');
    assert.equal(textDeltas.join(''), 'resumed-reply');

    const frames = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(frames.some((f) => f.method === 'session/load'), false, 'cold start must not call session/load');
    assert.equal(frames.some((f) => f.method === 'session/new'), false, 'cold start must not call session/new');
    const resumeIdx = frames.findIndex((f) => f.method === 'session/resume');
    const modelIdx = frames.findIndex((f) => f.method === 'session/set_config_option' && f.params.configId === 'model');
    const thoughtIdx = frames.findIndex((f) => f.method === 'session/set_config_option' && f.params.configId === 'thought_level');
    const promptIdx = frames.findIndex((f) => f.method === 'session/prompt');

    assert.ok(resumeIdx >= 0, 'session/resume must be invoked');
    assert.equal(frames[resumeIdx].params.sessionId, 'existing-native-conv');
    assert.ok(modelIdx > resumeIdx && modelIdx < promptIdx);
    assert.equal(frames[modelIdx].params.value, MODEL_ID);
    assert.ok(thoughtIdx > modelIdx && thoughtIdx < promptIdx);
    assert.equal(frames[thoughtIdx].params.value, 'high');
    assert.deepEqual(frames[promptIdx].params.prompt, [{ type: 'text', text: 'fresh message after cold restart' }]);
  } finally {
    await driver.close('shutdown');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('openAntigravity emits native_tool_start/end for non-bridge native tools and suppresses duplicate pibot-bridge notifications', { timeout: 10_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-native-tools-'));
  const harness = createControlledAcpDriverHarness((ctx) => {
    ctx.emit({ type: 'tool_start', toolCallId: 'nat-1', name: 'manage_task', args: { action: 'list' } });
    ctx.emit({ type: 'tool_done', toolCallId: 'nat-1', name: 'manage_task', args: { action: 'list' }, output: 'tasks ok' });
    ctx.emit({ type: 'tool_start', toolCallId: 'nat-2', name: 'read_resource', args: { uri: 'res://doc' } });
    ctx.emit({ type: 'tool_error', toolCallId: 'nat-2', name: 'read_resource', message: 'not found' });
    ctx.emit({ type: 'tool_start', toolCallId: 'mcp-1', name: 'codemode', args: { code: '1+1' }, mcpServer: 'pibot-bridge' });
    ctx.emit({ type: 'tool_done', toolCallId: 'mcp-1', name: 'codemode', args: { code: '1+1' }, output: '2', mcpServer: 'pibot-bridge' });
    ctx.emit({ type: 'tool_start', toolCallId: 'mcp-2', name: 'read', args: { path: 'a.txt' }, mcpServer: 'pi-bridge-1' });
    ctx.emit({ type: 'tool_error', toolCallId: 'mcp-2', name: 'read', message: 'enoent', mcpServer: 'pi-bridge-1' });
    ctx.emit({ type: 'tool_start', toolCallId: 'mcp-3', name: 'codemode', args: {}, mcpServer: 'pibot-bridge-a1b2c3d4e5f6' });
    ctx.emit({ type: 'tool_done', toolCallId: 'mcp-3', name: 'codemode', args: {}, output: 'ok', mcpServer: 'pibot-bridge-a1b2c3d4e5f6' });
    ctx.emit({ type: 'text', delta: 'Completed.' });
    ctx.finish();
  });
  const service = openAntigravity({
    dataRoot: root,
    bin: 'mocked-agy',
    geminiHome: path.join(root, 'antigravity', 'gemini'),
  });

  try {
    const events = await collectRunEvents(service.run({
      deviceId: 'dev-nat',
      sessionId: 'sess-nat',
      runId: 'run-nat-1',
      modelId: MODEL_ID,
      tools: [{ name: 'codemode', parameters: { type: 'object', properties: {} } }],
      inputs: [{ text: 'run native tools' }],
    }));

    assert.equal(events.some((ev) => ev.type === 'tool_request'), false, 'ACP native tool notifications must not trigger tool_request');
    const nativeEvents = events.filter((ev) => ev.type === 'native_tool_start' || ev.type === 'native_tool_end');
    assert.deepEqual(nativeEvents, [
      { type: 'native_tool_start', toolCallId: 'nat-1', name: 'manage_task', args: { action: 'list' } },
      { type: 'native_tool_end', toolCallId: 'nat-1', name: 'manage_task', output: 'tasks ok', isError: false },
      { type: 'native_tool_start', toolCallId: 'nat-2', name: 'read_resource', args: { uri: 'res://doc' } },
      { type: 'native_tool_end', toolCallId: 'nat-2', name: 'read_resource', output: 'not found', isError: true },
    ]);
    assert.equal(events.at(-1)?.type, 'turn_done');
  } finally {
    await service.close();
    harness.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AcpDriver arms no turn deadline or inactivity timeout timers during active turns', { timeout: 15_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-acp-no-turn-timeout-'));
  const script = path.join(root, 'fake-acp-slow.mjs');

  fs.writeFileSync(script, String.raw`
import { createInterface } from 'node:readline';

const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { agentInfo: { name: 'fake-agy', version: '1.5.12' } } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 'no-timeout-conv', configOptions: [] } });
  } else if (method === 'session/prompt') {
    setTimeout(() => {
      send({
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed-without-deadline' } } },
      });
      send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 } } });
    }, 60);
  } else if (id !== undefined) {
    send({ id, result: {} });
  }
}
`, 'utf8');

  const driver = new AcpDriver({ bin: process.execPath, binArgs: [script] });
  const origSetTimeout = globalThis.setTimeout;
  const promptStageDelays = [];
  let observeTimers = false;

  globalThis.setTimeout = function patchedSetTimeout(fn, delay, ...args) {
    if (observeTimers) promptStageDelays.push(delay);
    return origSetTimeout.call(this, fn, delay, ...args);
  };

  try {
    assert.equal('pauseTimers' in driver, false);
    assert.equal('resumeTimers' in driver, false);

    const handle = await driver.run({
      cwd: root,
      model: MODEL_ID,
      mode: 'default',
      prompt: 'long running task without turn timeout',
      beforePrompt: () => {
        observeTimers = true;
      },
    });
    const outcome = await handle.outcome;
    observeTimers = false;

    assert.equal(outcome.status, 'OK');
    assert.equal(outcome.response, 'completed-without-deadline');
    assert.deepEqual(promptStageDelays, [], 'active ACP turn must not arm any deadline or inactivity timeout timers');
  } finally {
    globalThis.setTimeout = origSetTimeout;
    await driver.close('shutdown');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SessionRouter + shared AcpSharedServer isolates updates and effort on one PID and negotiates systemPrompt.append', { timeout: 20_000 }, async () => {
  // 1. Direct SessionRouter unit check: early notifications during in-flight session/new and session/resume
  const router = new SessionRouter();
  const endNew = router.beginNewSession();
  assert.equal(router.routeUpdate('early-new-1', { seq: 1 }), true);
  assert.equal(router.routeUpdate('early-new-1', { seq: 2 }), true);
  router.registerSession('early-new-1', [{ id: 'model' }]);
  endNew();

  const receivedNew = [];
  const detachNew = router.attach('early-new-1', (u) => receivedNew.push(u));
  assert.deepEqual(receivedNew, [{ seq: 1 }, { seq: 2 }]);
  for (const missingId of [undefined, null, '']) {
    assert.equal(router.routeUpdate(missingId, { seq: 'unowned' }), false);
  }
  router.routeUpdate('early-new-1', { seq: 3 });
  assert.deepEqual(receivedNew, [{ seq: 1 }, { seq: 2 }, { seq: 3 }]);
  detachNew();

  router.prepareSession('early-resume-1');
  router.routeUpdate('early-resume-1', { seq: 'r1' });
  const receivedResume = [];
  router.attach('early-resume-1', (u) => receivedResume.push(u));
  router.registerSession('early-resume-1', []);
  assert.deepEqual(receivedResume, [{ seq: 'r1' }]);

  // 2. Full openAntigravity shared process multiplexing + systemPrompt.append capability negotiation
  for (const advertiseAppend of [true, false]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-shared-mux-'));
    const workspaceDir = path.join(root, 'antigravity', 'workspace');
    const logFile = path.join(workspaceDir, 'mux-log.jsonl');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
    fs.writeFileSync(path.join(workspaceDir, 'acp'), `
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const logFile = path.join(__dirname, 'mux-log.jsonl');
const advertiseAppend = ${advertiseAppend};
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
let seq = 0;
let limitedSession;
let pendingPair = [];
const lowOnlyOptions = [{
  id: 'thought_level', type: 'select', name: 'Thought level', currentValue: 'low',
  options: [{ value: 'low', name: 'Low' }],
}];
function finishPrompt({ id, sessionId }) {
  send({
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + sessionId } },
    },
  });
  send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } } });
}

for (const rl of [createInterface({ input: process.stdin })]) {
  rl.on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), method, params }) + '\\n');
    if (method === 'initialize') {
      send({
        id,
        result: {
          agentInfo: { name: 'fake-mux-agy', version: '1.5.25' },
          agentCapabilities: advertiseAppend
            ? { _meta: { antigravity: { systemPrompt: { append: true } } } }
            : {},
        },
      });
      return;
    }
    if (method === 'session/new') {
      const sid = 'mux-conv-' + (++seq);
      // Emit an early session/update BEFORE the session/new response settles on client microtask queue!
      send({
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'early:' + sid } } },
      });
      send({ id, result: { sessionId: sid } });
      return;
    }
    if (method === 'session/set_config_option') {
      if (params.configId === 'model' && params.value === 'limited-model') limitedSession = params.sessionId;
      const result = params.sessionId === limitedSession ? { configOptions: lowOnlyOptions } : {};
      send({ id, result });
      return;
    }
    if (method === 'session/prompt') {
      const prompt = { id, sessionId: params.sessionId };
      if (!pendingPair) return finishPrompt(prompt);
      pendingPair.push(prompt);
      if (pendingPair.length < 2) return;
      // Both sessions are listening. An update without an owner must reach neither.
      send({
        method: 'session/update',
        params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'unowned' } } },
      });
      pendingPair.forEach(finishPrompt);
      pendingPair = null;
      return;
    }
    if (id !== undefined) send({ id, result: {} });
  });
}
`, 'utf8');

    const service = openAntigravity({
      dataRoot: root,
      bin: process.execPath,
      geminiHome: path.join(root, 'antigravity', 'gemini'),
    });

    try {
      const [evA, evB] = await Promise.all([
        collectRunEvents(service.run({
          deviceId: 'dev-mux',
          sessionId: 'sess-A',
          runId: 'run-A',
          modelId: MODEL_ID,
          initialSystemPrompt: 'SOUL_ALPHA',
          tools: [],
          inputs: [{ text: 'Hello A' }],
        })),
        collectRunEvents(service.run({
          deviceId: 'dev-mux',
          sessionId: 'sess-B',
          runId: 'run-B',
          modelId: 'limited-model',
          initialSystemPrompt: 'SOUL_BETA',
          tools: [],
          inputs: [{ text: 'Hello B' }],
        })),
      ]);

      const doneA = evA.at(-1);
      const doneB = evB.at(-1);
      assert.equal(doneA?.type, 'turn_done');
      assert.equal(doneB?.type, 'turn_done');
      assert.notEqual(doneA.conversationId, doneB.conversationId);

      // Each session received strictly its own early buffered thought chunk and its own message chunk!
      assert.deepEqual(evA.filter((e) => e.type === 'thought_delta').map((e) => e.delta), [`early:${doneA.conversationId}`]);
      assert.deepEqual(evB.filter((e) => e.type === 'thought_delta').map((e) => e.delta), [`early:${doneB.conversationId}`]);
      assert.deepEqual(evA.filter((e) => e.type === 'text_delta').map((e) => e.delta), [`reply:${doneA.conversationId}`]);
      assert.deepEqual(evB.filter((e) => e.type === 'text_delta').map((e) => e.delta), [`reply:${doneB.conversationId}`]);

      const frames = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
      const uniquePids = new Set(frames.map((f) => f.pid));
      assert.equal(uniquePids.size, 1, 'concurrent sessions must share ONE agy acp parent process');
      assert.ok(frames[0].argv.includes('--process-per-session'));
      assert.ok(frames[0].argv.includes(AGENT_NAME));

      const agentDirs = fs.readdirSync(path.join(root, 'antigravity', 'gemini', 'config', 'agents'));
      assert.deepEqual(agentDirs, [AGENT_NAME], 'must not write per-session pibot-s-* agent.md directories');

      const newFrames = frames.filter((f) => f.method === 'session/new');
      const promptFrames = frames.filter((f) => f.method === 'session/prompt');
      assert.equal(newFrames.length, 2);
      assert.notEqual(newFrames[0].params.mcpServers[0].name, newFrames[1].params.mcpServers[0].name);

      if (advertiseAppend) {
        const appends = newFrames.map((f) => f.params._meta?.antigravity?.systemPrompt?.append).sort();
        assert.deepEqual(appends, ['SOUL_ALPHA', 'SOUL_BETA']);
        for (const pf of promptFrames) {
          assert.equal(pf.params.prompt[0].text.includes('<context key="instructions">'), false);
        }
      } else {
        for (const nf of newFrames) {
          assert.equal(nf.params._meta, undefined);
        }
        const prompts = promptFrames.map((f) => f.params.prompt[0].text).sort();
        assert.match(prompts[0], /^<context key="instructions">\nSOUL_ALPHA\n<\/context>\n\nHello A$/);
        assert.match(prompts[1], /^<context key="instructions">\nSOUL_BETA\n<\/context>\n\nHello B$/);
      }

      // B's reply advertises only low. A reuses its session and has no options of its own.
      for (const [name, modelId, conversationId] of [
        ['B', 'limited-model', doneB.conversationId],
        ['A', MODEL_ID, doneA.conversationId],
      ]) {
        const events = await collectRunEvents(service.run({
          deviceId: 'dev-mux', sessionId: 'sess-' + name, runId: 'warm-' + name,
          modelId, reasoning: 'high', tools: [], inputs: [{ text: 'Continue' }],
        }));
        assert.equal(events.at(-1)?.type, 'turn_done');
        assert.equal(events.at(-1).conversationId, conversationId);
      }
      const warmFrames = fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(frames.length).map(JSON.parse);
      assert.deepEqual(warmFrames.filter((f) => f.method === 'session/set_config_option').map((f) => f.params), [
        { sessionId: doneB.conversationId, configId: 'thought_level', value: 'low' },
        { sessionId: doneA.conversationId, configId: 'thought_level', value: 'high' },
      ]);
    } finally {
      await service.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
