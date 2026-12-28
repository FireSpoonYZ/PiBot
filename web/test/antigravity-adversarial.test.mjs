import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AGY_ACCOUNT_DISABLED_FAILURE,
  AGY_HISTORY_CHANGED,
  AGY_QUOTA_EXHAUSTED,
  ANTIGRAVITY_PROVIDER_ID,
} from '../../center-contract/antigravity.js';
import {
  classifyTurnError,
  classifyTurnNotice,
  isEmptyOutputRetryChunk,
} from '../../center-server/antigravity/dialect.ts';
import { AGENT_NAME } from '../../center-server/antigravity/profile.ts';
import { openMessageLog } from '../../host-core/messages.js';
import { registerAuth } from '../../center-server/auth.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { registerRoutes } from '../../center-server/routes.js';
import { errorStatus } from '../../center-server/server.js';
import { makeSessionKey, SessionStore } from '../../center-server/antigravity/sessions.ts';
import { AcpDriver, AcpSharedServer } from '../../center-server/antigravity/vendor/acp/driver.ts';
import { mapStopReason, mapUpdate, TextAccumulator } from '../../center-server/antigravity/vendor/acp/events.ts';
import {
  collectRunEvents,
  createControlledAcpDriverHarness,
  openAntigravity,
  openTestHostRuntime,
  waitUntil,
} from './helpers/antigravity-sync-harness.mjs';

const requireCenter = createRequire(new URL('../../center-server/package.json', import.meta.url));
const Fastify = requireCenter('fastify');

const DEVICE_ID = 'adversarial-device';
const SESSION_ID = 'adversarial-session';
const MODEL_A = 'gemini-4-hydrogen';
const MODEL_B = 'gemini-4-neon';

function installFakeAcpWorkspace(rootDir, scriptSource) {
  const workspaceDir = path.join(rootDir, 'antigravity', 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
  fs.writeFileSync(path.join(workspaceDir, 'acp'), scriptSource, 'utf8');
  return workspaceDir;
}

const STANDARD_FAKE_ACP = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');

const logFile = path.join(__dirname, 'rpc-log.jsonl');
const flag = (name) => path.join(__dirname, name);
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const holdUntil = (releasePath, fn) => {
  const timer = setInterval(() => {
    if (!fs.existsSync(releasePath)) return;
    clearInterval(timer);
    fn();
  }, 10);
  timer.unref?.();
};

let seq = 0;
let currentModel = 'gemini-4-hydrogen';
let currentThought = 'medium';
const mcpBySession = new Map();
const configOptions = () => [
  { id: 'model', currentValue: currentModel, options: [{ value: 'gemini-4-hydrogen' }, { value: 'gemini-4-neon' }] },
  { id: 'thought_level', currentValue: currentThought, options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
];

for (const rl of [createInterface({ input: process.stdin })]) {
  rl.on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), method, params }) + '\n');
    if (method === 'initialize') {
      send({ id, result: { agentInfo: { name: 'fake-agy', version: '1.5.12' } } });
      return;
    }
    if (method === 'session/new') {
      const sessionId = 'native-conv-' + (++seq);
      const reply = () => {
        mcpBySession.set(sessionId, params.mcpServers?.[0] ?? null);
        send({ id, result: { sessionId, configOptions: configOptions() } });
      };
      if (fs.existsSync(flag('delay-new.flag'))) {
        fs.rmSync(flag('delay-new.flag'), { force: true });
        fs.writeFileSync(flag('new-held.flag'), sessionId, 'utf8');
        holdUntil(flag('release-new.flag'), reply);
        return;
      }
      reply();
      return;
    }
    if (method === 'session/resume') {
      if (fs.existsSync(flag('fail-resume.flag'))) {
        send({ id, error: { code: -32602, message: 'native session not found' } });
        return;
      }
      const reply = () => {
        mcpBySession.set(params.sessionId, params.mcpServers?.[0] ?? null);
        send({ id, result: { configOptions: configOptions() } });
      };
      if (fs.existsSync(flag('delay-resume.flag'))) {
        fs.rmSync(flag('delay-resume.flag'), { force: true });
        fs.writeFileSync(flag('resume-held.flag'), params.sessionId, 'utf8');
        holdUntil(flag('release-resume.flag'), reply);
        return;
      }
      reply();
      return;
    }
    if (method === 'session/close') {
      mcpBySession.delete(params?.sessionId);
      if (fs.existsSync(flag('hang-close.flag'))) {
        fs.rmSync(flag('hang-close.flag'), { force: true });
        fs.writeFileSync(flag('close-held.flag'), params?.sessionId || '', 'utf8');
        return;
      }
      if (fs.existsSync(flag('fail-close.flag'))) {
        const target = fs.readFileSync(flag('fail-close.flag'), 'utf8').trim();
        if (!target || target === params?.sessionId) {
          send({ id, error: { code: -32603, message: 'close failed Authorization: Bearer ya29.supersecretvalue123456' } });
          return;
        }
      }
      send({ id, result: {} });
      return;
    }
    if (method === 'session/set_config_option') {
      const reply = () => {
        if (params.configId === 'model') currentModel = params.value;
        if (params.configId === 'thought_level') currentThought = params.value;
        send({ id, result: { configOptions: configOptions() } });
      };
      if (fs.existsSync(flag('delay-config.flag'))) {
        fs.rmSync(flag('delay-config.flag'), { force: true });
        fs.writeFileSync(flag('config-held.flag'), params.sessionId || '', 'utf8');
        holdUntil(flag('release-config.flag'), reply);
        return;
      }
      reply();
      return;
    }
    if (method === 'session/prompt') {
      const promptText = Array.isArray(params?.prompt)
        ? params.prompt.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
        : '';
      const mcp = mcpBySession.get(params.sessionId);
      if (promptText.includes('CALL_TOOL') && mcp) {
        const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
        for (const h of mcp.headers ?? []) headers[h.name] = h.value;
        void fetch(mcp.url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'echo_tool', arguments: { sid: params.sessionId } },
          }),
        }).then(async (res) => {
          const body = await res.text();
          const ok = res.status === 200 && body.includes('tool-ok') && !body.includes('"isError":true');
          send({
            method: 'session/update',
            params: {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tool:' + (ok ? 'ok' : 'bad') + ':' + params.sessionId } },
            },
          });
          send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
        }).catch((err) => {
          send({ id, error: { code: -32603, message: String(err) } });
        });
        return;
      }
      send({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok:' + currentModel + ':' + currentThought } },
        },
      });
      send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
      return;
    }
    if (id !== undefined) send({ id, result: {} });
  });
}
`;

test('an ACP account-disabled notice returns one failure to the original DM sender; quoting it remains a normal answer', async () => {
  const notice = '⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-account-disabled-'));
  const driver = createControlledAcpDriverHarness(({ emit, finish }) => {
    emit({ type: 'text', delta: notice.slice(0, 40) });
    emit({ type: 'text', delta: notice.slice(40) });
    finish(); // ACP reports a successful end_turn even for this notice.
  });
  const center = openAntigravity({ dataRoot: root, bin: 'mocked-agy', geminiHome: path.join(root, 'gemini') });
  let env;
  let log;
  try {
    env = await openTestHostRuntime({
      rootDir: root,
      antigravityClient: { run: (params, options) => center.run({ ...params, deviceId: env.deviceId }, options) },
    });
    const sender = await env.runtime.createBot({ requestId: 'sender', role: 'Win主助手' });
    log = openMessageLog({ dataRoot: env.host.dataRoot });
    const { scope } = log.createScope({
      requestId: 'dm', kind: 'dm',
      members: [sender, env.bot].map(({ botId }) => ({ deviceId: env.deviceId, botId })),
    });
    const request = log.publish({
      messageId: 'check-status', scopeId: scope.scopeId, author: { kind: 'bot', botId: sender.botId },
      category: 'request', text: '请核查', replyTo: null,
    });
    const activity = await waitUntil(async () => {
      const state = await env.runtime.getWorkActivity(env.bot.botId, scope.scopeId);
      return !state.pending && state.handledLocalId >= request.localId ? state : null;
    });
    assert.equal(activity.lastDecision.outcome, 'failed');
    assert.equal(activity.lastError.code, 'AGY_ACCOUNT_DISABLED');
    const replies = () => log.inbox(sender.botId, { scopeId: scope.scopeId }).items
      .map(({ message }) => message).filter(message => message.replyTo === 'check-status');
    await waitUntil(() => replies().length > 0);
    assert.equal(replies().length, 1);
    assert.equal(replies()[0].category, 'reply');
    assert.match(replies()[0].text, /AGY_ACCOUNT_DISABLED.*申诉/);
    assert.equal(driver.runs.length, 1, 'a permanent failure must not prompt the model again');

    const explanation = '\n这是上游提示的原文。';
    driver.setHandler(({ emit, finish }) => {
      emit({ type: 'text', delta: notice });
      emit({ type: 'text', delta: explanation });
      finish();
    });
    await env.runtime.submit(env.bot.botId, { requestId: 'quote', text: '解释这条提示' });
    const result = await env.waitForSubmission(env.bot.botId, 'quote');
    assert.equal(result.status, 'done');
    assert.equal(result.answerText, notice + explanation);
    assert.equal(replies().length, 1);
  } finally {
    log?.close();
    await env?.close();
    await center.close();
    driver.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Hot reuse skips session/new + session/resume + unchanged config, and switches AGY model via set_config_option without rebuild', { timeout: 20_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-hot-switch-'));
  const workspaceDir = installFakeAcpWorkspace(root, STANDARD_FAKE_ACP);
  const logFile = path.join(workspaceDir, 'rpc-log.jsonl');
  const readLog = () => fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);

  const service = openAntigravity({
    dataRoot: root,
    bin: process.execPath,
    geminiHome: path.join(root, 'antigravity', 'gemini'),
  });

  try {
    // Turn 1: cold session/new
    const events1 = await collectRunEvents(service.run({
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      runId: 'hot-1',
      modelId: MODEL_A,
      reasoning: 'high',
      initialSystemPrompt: 'SOUL V1',
      tools: [],
      inputs: [{ text: 'First turn' }],
    }));
    assert.equal(events1.at(-1)?.type, 'turn_done');
    assert.equal(events1.at(-1)?.conversationId, 'native-conv-1');
    const afterTurn1 = readLog();
    const pid1 = afterTurn1[0].pid;

    // Turn 2: same session, same model + reasoning -> hot reuse, ZERO set_config_option / session/new / session/resume!
    const events2 = await collectRunEvents(service.run({
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      runId: 'hot-2',
      modelId: MODEL_A,
      reasoning: 'high',
      tools: [],
      inputs: [{ text: 'Second turn same model' }],
    }));
    assert.equal(events2.at(-1)?.type, 'turn_done');
    assert.equal(events2.at(-1)?.conversationId, 'native-conv-1');
    const afterTurn2 = readLog();
    const turn2Frames = afterTurn2.slice(afterTurn1.length);
    assert.ok(turn2Frames.every((f) => f.pid === pid1));
    assert.deepEqual(turn2Frames.map((f) => f.method), ['session/prompt']);

    // Turn 3: same session, switch AGY model A -> B -> set_config_option without rebuilding session!
    const events3 = await collectRunEvents(service.run({
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      runId: 'hot-3',
      modelId: MODEL_B,
      reasoning: 'high',
      tools: [],
      inputs: [{ text: 'Third turn switched model' }],
    }));
    assert.equal(events3.at(-1)?.type, 'turn_done');
    assert.equal(events3.at(-1)?.conversationId, 'native-conv-1');
    assert.equal(events3.filter((e) => e.type === 'text_delta').map((e) => e.delta).join(''), `ok:${MODEL_B}:high`);
    const turn3Frames = readLog().slice(afterTurn2.length);
    assert.ok(turn3Frames.every((f) => f.pid === pid1), 'switching AGY model must keep the same hot ACP process');
    assert.equal(turn3Frames.some((f) => f.method === 'session/new' || f.method === 'session/resume'), false);
    assert.deepEqual(
      turn3Frames.filter((f) => f.method === 'session/set_config_option').map((f) => [f.params.configId, f.params.value]),
      [['model', MODEL_B], ['thought_level', 'high']],
    );
  } finally {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Cold restart calls session/resume + re-applies model & thought_level; lost native session returns AGY_HISTORY_CHANGED without session/new', { timeout: 20_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-cold-resume-'));
  const workspaceDir = installFakeAcpWorkspace(root, STANDARD_FAKE_ACP);
  const logFile = path.join(workspaceDir, 'rpc-log.jsonl');
  const readLog = () => fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
  const openSvc = () => openAntigravity({
    dataRoot: root,
    bin: process.execPath,
    geminiHome: path.join(root, 'antigravity', 'gemini'),
  });

  let service = openSvc();
  try {
    const events1 = await collectRunEvents(service.run({
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      runId: 'cold-1',
      modelId: MODEL_A,
      reasoning: 'low',
      initialSystemPrompt: 'SOUL COLD',
      tools: [],
      inputs: [{ text: 'Before restart' }],
    }));
    assert.equal(events1.at(-1)?.type, 'turn_done');
    const after1 = readLog();
    const pid1 = after1[0].pid;

    await service.close();
    service = openSvc();

    const events2 = await collectRunEvents(service.run({
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      runId: 'cold-2',
      modelId: MODEL_B,
      reasoning: 'high',
      tools: [],
      inputs: [{ text: 'After restart' }],
    }));
    assert.equal(events2.at(-1)?.type, 'turn_done');
    assert.equal(events2.at(-1)?.conversationId, 'native-conv-1');
    const after2 = readLog();
    const turn2Frames = after2.slice(after1.length);
    assert.notEqual(turn2Frames[0].pid, pid1, 'cold restart must launch a fresh ACP child process');
    assert.equal(turn2Frames.some((f) => f.method === 'session/load'), false);
    assert.equal(turn2Frames.some((f) => f.method === 'session/new'), false);
    assert.equal(turn2Frames.some((f) => f.method === 'session/resume' && f.params.sessionId === 'native-conv-1'), true);
    assert.deepEqual(
      turn2Frames.filter((f) => f.method === 'session/set_config_option').map((f) => [f.params.configId, f.params.value]),
      [['model', MODEL_B], ['thought_level', 'high'], ['mode', 'default']],
    );

    // Simulate lost native session on subsequent cold restart
    await service.close();
    fs.writeFileSync(path.join(workspaceDir, 'fail-resume.flag'), '1', 'utf8');
    service = openSvc();

    const events3 = await collectRunEvents(service.run({
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      runId: 'cold-3',
      modelId: MODEL_B,
      reasoning: 'high',
      tools: [],
      inputs: [{ text: 'Missing native session' }],
    }));
    assert.equal(events3.at(-1)?.type, 'error');
    assert.equal(events3.at(-1)?.code, AGY_HISTORY_CHANGED);
    const turn3Frames = readLog().slice(after2.length);
    assert.equal(turn3Frames.some((f) => f.method === 'session/resume'), true);
    assert.equal(turn3Frames.some((f) => f.method === 'session/new'), false, 'failed resume must never silently session/new');
    assert.equal(turn3Frames.some((f) => f.method === 'session/prompt'), false);
  } finally {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Steer baton handoff keeps stream open when P1 ends early and merges usage1 + usage2 on P2 settlement', { timeout: 20_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-steer-baton-'));
  installFakeAcpWorkspace(root, String.raw`
const { createInterface } = require('node:readline');

const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
function parseRpcBody(text) {
  if (text.trimStart().startsWith('{')) return JSON.parse(text);
  const lines = text.split('\n').filter((l) => l.startsWith('data:'));
  return JSON.parse(lines.at(-1).slice('data:'.length).trim());
}

let mcpServer = null;
let p1Id = null;
let mcpPromise = null;
let promptCount = 0;

for (const rl of [createInterface({ input: process.stdin })]) {
  rl.on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') {
      send({ id, result: { agentInfo: { name: 'fake-steer', version: '1.5.12' } } });
      return;
    }
    if (method === 'session/new') {
      mcpServer = params.mcpServers?.[0] ?? null;
      send({ id, result: { sessionId: 'steer-conv-1', configOptions: [] } });
      return;
    }
    if (method === 'session/prompt') {
      promptCount += 1;
      if (promptCount === 1) {
        p1Id = id;
        send({
          method: 'session/update',
          params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'P1:' } } },
        });
        const headers = {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        };
        for (const h of mcpServer?.headers ?? []) headers[h.name] = h.value;
        mcpPromise = fetch(mcpServer.url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'slow_tool', arguments: { mode: 'baton' } },
          }),
        }).then(async (res) => parseRpcBody(await res.text()));
        return;
      }

      // P2 arrived via steer while P1 tool is still parked:
      // 1) Immediately settle P1 with end_turn + usage1.
      send({
        id: p1Id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 20, thoughtTokens: 10, cachedReadTokens: 40, totalTokens: 170 },
        },
      });
      // 2) On next tick, emit a text chunk proving the run & stream stayed open after P1 settled.
      const p2Id = id;
      const p2Text = params.prompt.at(-1).text;
      setImmediate(() => {
        send({
          method: 'session/update',
          params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HANDOFF:' } } },
        });
      });
      // 3) Wait for the parked tool result, then settle P2 with usage2.
      void mcpPromise.then((rpc) => {
        const toolText = rpc.result.content[0].text;
        send({
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: toolText + ':' + p2Text } },
          },
        });
        send({
          id: p2Id,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 50, outputTokens: 30, thoughtTokens: 5, cachedReadTokens: 10, totalTokens: 95 },
          },
        });
      });
      return;
    }
    if (id !== undefined) send({ id, result: {} });
  });
}
`);

  const service = openAntigravity({
    dataRoot: root,
    bin: process.execPath,
    geminiHome: path.join(root, 'antigravity', 'gemini'),
  });

  try {
    const stream = service.run({
      deviceId: DEVICE_ID,
      sessionId: 'steer-baton-session',
      runId: 'steer-baton-1',
      modelId: MODEL_A,
      tools: [{ name: 'slow_tool', parameters: { type: 'object', properties: {} } }],
      inputs: [{ text: 'Initial prompt' }],
    });
    const iter = stream[Symbol.asyncIterator]();
    const collected = [];
    let toolCallId = null;

    while (!toolCallId) {
      const step = await iter.next();
      assert.equal(step.done, false);
      collected.push(step.value);
      if (step.value.type === 'tool_request') toolCallId = step.value.callId;
    }

    // Send steer P2 while the MCP tool is suspended.
    await service.steer({
      deviceId: DEVICE_ID,
      sessionId: 'steer-baton-session',
      runId: 'steer-baton-1',
      inputs: [{ text: 'STEER_P2' }],
    });

    // Wait for HANDOFF text emitted AFTER P1 already returned end_turn + usage1.
    let sawHandoff = false;
    while (!sawHandoff) {
      const step = await iter.next();
      assert.equal(step.done, false, 'P1 end_turn must NOT close the stream while steer P2 is still in flight');
      assert.notEqual(step.value.type, 'turn_done', 'turn_done must wait for steer P2 to settle');
      collected.push(step.value);
      if (step.value.type === 'text_delta' && step.value.delta.includes('HANDOFF:')) {
        sawHandoff = true;
      }
    }

    // Resolve the parked tool so P2 can complete and merge usage1 + usage2.
    await service.submitToolResult({
      deviceId: DEVICE_ID,
      sessionId: 'steer-baton-session',
      runId: 'steer-baton-1',
      callId: toolCallId,
      content: [{ type: 'text', text: 'TOOL_OK' }],
    });

    for (;;) {
      const step = await iter.next();
      if (step.done) break;
      collected.push(step.value);
    }

    const doneEvents = collected.filter((ev) => ev.type === 'turn_done');
    assert.equal(doneEvents.length, 1);
    assert.equal(doneEvents[0].conversationId, 'steer-conv-1');
    assert.deepEqual(doneEvents[0].usage, {
      input: 150, // 100 + 50
      output: 65, // (20 + 10) + (30 + 5)
      cacheRead: 50, // 40 + 10
      cacheWrite: 0,
      totalTokens: 250, // 150 + 50 + ceil(50 / 1)
    });
    assert.equal(
      collected.filter((ev) => ev.type === 'text_delta').map((ev) => ev.delta).join(''),
      'P1:HANDOFF:TOOL_OK:STEER_P2',
    );

    // After turn_done, steer must reject with INVALID_STATE (409).
    await assert.rejects(
      service.steer({
        deviceId: DEVICE_ID,
        sessionId: 'steer-baton-session',
        runId: 'steer-baton-1',
        inputs: [{ text: 'late steer' }],
      }),
      (err) => err?.code === 'INVALID_STATE',
    );
  } finally {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Legacy sessions.json binding (missing agentName) is marked legacy and run() immediately returns AGY_HISTORY_CHANGED', { timeout: 10_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-legacy-'));
  const agyDir = path.join(root, 'antigravity');
  const sessionsPath = path.join(agyDir, 'sessions.json');
  fs.mkdirSync(agyDir, { recursive: true });
  const key = makeSessionKey(DEVICE_ID, SESSION_ID);
  fs.writeFileSync(sessionsPath, JSON.stringify({
    [key]: { conversationId: 'legacy-conv-42', phase: 'ready', history: { messages: [] } },
  }), 'utf8');

  const store = new SessionStore(sessionsPath);
  assert.deepEqual(store.get(key), { conversationId: 'legacy-conv-42', agentName: '', legacy: true });

  const harness = createControlledAcpDriverHarness();
  const service = openAntigravity({
    dataRoot: root,
    bin: 'mocked-agy',
    geminiHome: path.join(agyDir, 'gemini'),
  });
  try {
    const events = await collectRunEvents(service.run({
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      runId: 'legacy-run-1',
      modelId: MODEL_A,
      tools: [],
      inputs: [{ text: 'hello legacy' }],
    }));
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'error');
    assert.equal(events[0].code, AGY_HISTORY_CHANGED);
    assert.match(events[0].message, /\/clear/);
    assert.equal(harness.runs.length, 0);
  } finally {
    await service.close();
    harness.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Persistence barrier blocks dispatch when store.flush() fails during beforePrompt', { timeout: 10_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-persist-barrier-'));
  let promptDispatched = 0;
  const harness = createControlledAcpDriverHarness((ctx) => {
    promptDispatched += 1;
    ctx.emit({ type: 'text', delta: 'dispatched' });
    ctx.finish();
  });
  const service = openAntigravity({
    dataRoot: root,
    bin: 'mocked-agy',
    geminiHome: path.join(root, 'antigravity', 'gemini'),
  });

  const origRename = fs.promises.rename;
  let failRename = true;
  t.mock.method(fs.promises, 'rename', async function (from, to) {
    if (failRename && path.basename(String(to)) === 'sessions.json') {
      throw new Error('ENOSPC sessions flush');
    }
    return origRename.call(this, from, to);
  });

  try {
    const failedEvents = await collectRunEvents(service.run({
      deviceId: DEVICE_ID,
      sessionId: 'barrier-session',
      runId: 'barrier-1',
      modelId: MODEL_A,
      tools: [],
      inputs: [{ text: 'Blocked by flush error' }],
    }));
    assert.equal(failedEvents.at(-1)?.type, 'error');
    assert.match(failedEvents.at(-1)?.message ?? '', /ENOSPC sessions flush/);
    assert.equal(promptDispatched, 0, 'failed beforePrompt flush must block prompt dispatch');
    assert.equal(fs.existsSync(path.join(root, 'antigravity', 'sessions.json')), false);
    assert.equal(harness.closes.some((c) => c.cause === 'unpersisted session cleanup'), true);
    assert.equal(harness.runs[0].driver.alive, false);

    failRename = false;
    const recovered = await collectRunEvents(service.run({
      deviceId: DEVICE_ID,
      sessionId: 'barrier-session',
      runId: 'barrier-2',
      modelId: MODEL_A,
      tools: [],
      inputs: [{ text: 'Recovered after storage frees up' }],
    }));
    assert.equal(recovered.at(-1)?.type, 'turn_done');
    assert.equal(promptDispatched, 1);
    assert.notEqual(harness.runs[1].conversationId, harness.runs[0].conversationId);
  } finally {
    failRename = false;
    await service.close();
    harness.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MAX_IDLE_SESSIONS=4 evicts oldest idle drivers while preserving active and queued runs, and isolates (deviceId, sessionId)', { timeout: 20_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-evict-iso-'));
  let activeCtx1 = null;
  let activeCtx2 = null;
  const harness = createControlledAcpDriverHarness((ctx) => {
    if (ctx.req.prompt.includes('KEEP_ACTIVE_SESSION_1')) {
      activeCtx1 = ctx;
      return;
    }
    if (ctx.req.prompt.includes('KEEP_ACTIVE_SESSION_2')) {
      activeCtx2 = ctx;
      return;
    }
    ctx.emit({ type: 'text', delta: 'ok' });
    ctx.finish();
  });
  const service = openAntigravity({
    dataRoot: root,
    bin: 'mocked-agy',
    geminiHome: path.join(root, 'antigravity', 'gemini'),
  });

  try {
    // 1. Strict (deviceId, sessionId) isolation
    const [eA1, eB1, eA2] = await Promise.all([
      collectRunEvents(service.run({ deviceId: 'dev-A', sessionId: 'shared-sess', runId: 'iso-1', modelId: MODEL_A, tools: [], inputs: [{ text: 'A1' }] })),
      collectRunEvents(service.run({ deviceId: 'dev-B', sessionId: 'shared-sess', runId: 'iso-2', modelId: MODEL_A, tools: [], inputs: [{ text: 'B1' }] })),
      collectRunEvents(service.run({ deviceId: 'dev-A', sessionId: 'other-sess', runId: 'iso-3', modelId: MODEL_A, tools: [], inputs: [{ text: 'A2' }] })),
    ]);
    assert.equal(eA1.at(-1)?.type, 'turn_done');
    assert.equal(eB1.at(-1)?.type, 'turn_done');
    assert.equal(eA2.at(-1)?.type, 'turn_done');
    const [r0, r1, r2] = harness.runs.slice(0, 3);
    assert.equal(new Set([r0.driver, r1.driver, r2.driver]).size, 3);
    assert.equal(new Set([r0.conversationId, r1.conversationId, r2.conversationId]).size, 3);
    assert.deepEqual([r0.req.agentName, r1.req.agentName, r2.req.agentName], [AGENT_NAME, AGENT_NAME, AGENT_NAME]);
    assert.equal(new Set([r0.mcp.token, r1.mcp.token, r2.mcp.token]).size, 3);

    // 2. Active session + queued follow-up + 3 more idle sessions => 6 total idle sessions -> 2 oldest evicted
    const activeRun1 = collectRunEvents(service.run({
      deviceId: 'dev-active',
      sessionId: 'active-sess',
      runId: 'active-1',
      modelId: MODEL_A,
      tools: [],
      inputs: [{ text: 'KEEP_ACTIVE_SESSION_1' }],
    }));
    await waitUntil(() => activeCtx1, { label: 'active session start' });
    const activeRun2 = collectRunEvents(service.run({
      deviceId: 'dev-active',
      sessionId: 'active-sess',
      runId: 'active-2',
      modelId: MODEL_A,
      tools: [],
      inputs: [{ text: 'KEEP_ACTIVE_SESSION_2' }],
    }));

    for (let i = 0; i < 3; i += 1) {
      const ev = await collectRunEvents(service.run({
        deviceId: 'dev-idle',
        sessionId: `idle-${i}`,
        runId: `idle-run-${i}`,
        modelId: MODEL_A,
        tools: [],
        inputs: [{ text: `idle ${i}` }],
      }));
      assert.equal(ev.at(-1)?.type, 'turn_done');
    }

    await waitUntil(
      () => harness.closes.filter((c) => c.cause === 'idle session limit').length >= 2,
      { label: 'idle drivers above MAX_IDLE_SESSIONS=4 to be evicted' },
    );

    const aliveDrivers = new Set(harness.runs.map((r) => r.driver).filter((d) => d.alive));
    assert.equal(aliveDrivers.size, 5, 'expected 4 idle + 1 active alive drivers');
    assert.equal(activeCtx1.driver.alive, true, 'idle eviction must never close the active session driver');
    assert.equal(harness.closes.some((c) => c.driver === activeCtx1.driver), false);

    // Finishing run 1 hands off directly to queued run 2 on the same hot driver without eviction.
    activeCtx1.emit({ type: 'text', delta: 'active-1-done' });
    activeCtx1.finish();
    await waitUntil(() => activeCtx2, { label: 'queued active-2 handoff' });
    assert.equal(activeCtx2.driver, activeCtx1.driver);
    assert.equal(activeCtx2.driver.alive, true);
    assert.equal(harness.closes.some((c) => c.driver === activeCtx1.driver), false);

    activeCtx2.emit({ type: 'text', delta: 'active-2-done' });
    activeCtx2.finish();
    assert.equal((await activeRun1).at(-1)?.type, 'turn_done');
    assert.equal((await activeRun2).at(-1)?.type, 'turn_done');

    await waitUntil(
      () => harness.closes.filter((c) => c.cause === 'idle session limit').length >= 3,
      { label: '5th idle driver eviction after active turn finishes' },
    );
    const finalAliveDrivers = new Set(harness.runs.map((r) => r.driver).filter((d) => d.alive));
    assert.equal(finalAliveDrivers.size, 4, 'at most 4 idle drivers may stay cached');
  } finally {
    await service.close();
    harness.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Idle TTL (10m) proactively closes idle sessions without new requests, protects active turns, clears on close, and recovers colliding turns', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-idle-ttl-'));
  const realSetTimeout = globalThis.setTimeout;
  const waitReal = async (predicate, label) => {
    const deadline = performance.now() + 5_000;
    while (performance.now() < deadline) {
      const value = await predicate();
      if (value) return value;
      await new Promise((resolve) => realSetTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };
  const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

  let activeCtx = null;
  const harness = createControlledAcpDriverHarness((ctx) => {
    if (ctx.req.prompt.includes('HOLD_ACTIVE_TTL')) {
      activeCtx = ctx;
      return;
    }
    ctx.emit({ type: 'text', delta: `ok:${ctx.req.prompt}` });
    ctx.finish();
  });

  const origPatchedClose = AcpDriver.prototype.close;
  let pauseNextIdleClose = null;
  let releaseClose = null;
  AcpDriver.prototype.close = async function patchedClose(reason, cause) {
    if (pauseNextIdleClose && cause === 'idle session timeout') {
      const gate = pauseNextIdleClose;
      pauseNextIdleClose = null;
      gate.onEnter();
      await gate.promise;
    }
    return await origPatchedClose.call(this, reason, cause);
  };

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-06-01T00:00:00Z') });
  const service = openAntigravity({
    dataRoot: root,
    bin: 'mocked-agy',
    geminiHome: path.join(root, 'antigravity', 'gemini'),
  });
  const runTurn = (sessionId, runId, text) => collectRunEvents(service.run({
    deviceId: DEVICE_ID,
    sessionId,
    runId,
    modelId: MODEL_A,
    tools: [],
    inputs: [{ text }],
  }));

  try {
    // 1. One idle session + one long-running active session at T=0
    const evIdle1 = await runTurn('ttl-idle-sess', 'ttl-idle-1', 'first');
    assert.equal(evIdle1.at(-1)?.type, 'turn_done');
    const convId = evIdle1.at(-1).conversationId;
    const idleRun1 = harness.runs.at(-1);

    const activeRun = runTurn('ttl-active-sess', 'ttl-active-1', 'HOLD_ACTIVE_TTL');
    await waitReal(() => activeCtx, 'active TTL session start');
    await nextTurn();

    // 2. At 9m59s untouched; at 10m00s with NO new requests, idle session closes while active turn survives.
    t.mock.timers.tick(9 * 60 * 1000 + 59_000);
    await nextTurn();
    assert.equal(harness.closes.length, 0);

    t.mock.timers.tick(1_000);
    await waitReal(
      () => harness.closes.some((c) => c.driver === idleRun1.driver && c.cause === 'idle session timeout'),
      '10m proactive idle close',
    );
    await nextTurn();
    assert.equal(idleRun1.driver.alive, false);
    assert.equal(idleRun1.mcp.unregistered, true);
    assert.equal(activeCtx.driver.alive, true, 'active turn must survive past 10m idle TTL');
    assert.equal(harness.closes.some((c) => c.driver === activeCtx.driver), false);
    assert.equal(
      new SessionStore(path.join(root, 'antigravity', 'sessions.json')).get(makeSessionKey(DEVICE_ID, 'ttl-idle-sess'))?.conversationId,
      convId,
    );

    // 3. Subsequent turn cold-resumes preserved conversationId on a new slot.
    const evIdle2 = await runTurn('ttl-idle-sess', 'ttl-idle-2', 'after-evict');
    assert.equal(evIdle2.at(-1)?.conversationId, convId);
    const idleRun2 = harness.runs.at(-1);
    assert.notEqual(idleRun2.driver, idleRun1.driver);
    assert.equal(harness.getDriverState(idleRun2.driver).sessionsLoaded, 1);
    await nextTurn();

    // 4. Request colliding with an in-flight idle close waits and safely recovers via session/resume.
    const closeEntered = Promise.withResolvers();
    const closeReleased = Promise.withResolvers();
    releaseClose = closeReleased.resolve;
    pauseNextIdleClose = { onEnter: closeEntered.resolve, promise: closeReleased.promise };

    t.mock.timers.tick(10 * 60 * 1000);
    await closeEntered.promise;

    const runsBeforeCollide = harness.runs.length;
    const collidingRun = runTurn('ttl-idle-sess', 'ttl-collide-1', 'colliding');
    await new Promise((resolve) => realSetTimeout(resolve, 25));
    assert.equal(harness.runs.length, runsBeforeCollide, 'colliding request must wait for in-flight close');

    releaseClose();
    releaseClose = null;
    const evCollide = await collidingRun;
    assert.equal(evCollide.at(-1)?.conversationId, convId);
    const collideRun = harness.runs.at(-1);
    assert.equal(collideRun.driver, idleRun2.driver);
    assert.equal(harness.getDriverState(idleRun2.driver).sessionsLoaded, 2);
    assert.equal(idleRun2.mcp.unregistered, true);
    assert.notEqual(collideRun.mcp.token, idleRun2.mcp.token);

    // 5. Active turn finishes cleanly after 20m; service.close() clears the pending idle timer.
    activeCtx.emit({ type: 'text', delta: 'active-ok' });
    activeCtx.finish();
    assert.equal((await activeRun).at(-1)?.type, 'turn_done');
    await nextTurn();

    const timeoutClosesBeforeShutdown = harness.closes.filter((c) => c.cause === 'idle session timeout').length;
    await service.close();
    t.mock.timers.tick(15 * 60 * 1000);
    await nextTurn();
    assert.equal(harness.closes.filter((c) => c.cause === 'idle session timeout').length, timeoutClosesBeforeShutdown);
  } finally {
    pauseNextIdleClose = null;
    releaseClose?.();
    AcpDriver.prototype.close = origPatchedClose;
    t.mock.timers.reset();
    await service.close();
    harness.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Real shared --process-per-session ACP handles idle eviction, unpersisted/cancelled handshake cleanup, serialized resume retry, and fast shutdown', { timeout: 25_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-real-evict-'));
  const workspaceDir = installFakeAcpWorkspace(root, STANDARD_FAKE_ACP);
  const flag = (name) => path.join(workspaceDir, name);
  const logFile = path.join(workspaceDir, 'rpc-log.jsonl');
  const readLog = () => (fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : []);

  let activeExitListeners = 0;
  const origOnConnectionExit = AcpSharedServer.prototype.onConnectionExit;
  t.mock.method(AcpSharedServer.prototype, 'onConnectionExit', function (listener) {
    activeExitListeners += 1;
    let released = false;
    const unsub = origOnConnectionExit.call(this, listener);
    return () => {
      if (!released) {
        released = true;
        activeExitListeners -= 1;
      }
      return unsub();
    };
  });

  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.map(String).join(' ')));

  const activeIdleTimers = new Set();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', function (fn, delay, ...args) {
    const handle = origSetTimeout.call(globalThis, fn, delay, ...args);
    if (typeof delay === 'number' && delay >= 9 * 60 * 1000 && delay <= 10 * 60 * 1000) activeIdleTimers.add(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', function (handle) {
    activeIdleTimers.delete(handle);
    return origClearTimeout.call(globalThis, handle);
  });

  const origRename = fs.promises.rename;
  let failFlush = false;
  let holdFlushOnce = null;
  t.mock.method(fs.promises, 'rename', async function (from, to) {
    if (path.basename(String(to)) === 'sessions.json') {
      if (holdFlushOnce) {
        const gate = holdFlushOnce;
        holdFlushOnce = null;
        gate.entered.resolve();
        await gate.release.promise;
      }
      if (failFlush) throw new Error('ENOSPC real flush');
    }
    return origRename.call(this, from, to);
  });

  const service = openAntigravity({
    dataRoot: root,
    bin: process.execPath,
    geminiHome: path.join(root, 'antigravity', 'gemini'),
  });
  const runSimple = (sessionId, runId, text, extra = {}) => collectRunEvents(service.run({
    deviceId: DEVICE_ID,
    sessionId,
    runId,
    modelId: MODEL_A,
    tools: [],
    inputs: [{ text }],
    ...extra,
  }));
  const runWithTool = async ({ sessionId, runId, text }) => {
    const iter = service.run({
      deviceId: DEVICE_ID,
      sessionId,
      runId,
      modelId: MODEL_A,
      tools: [{ name: 'echo_tool', parameters: { type: 'object', properties: {} } }],
      inputs: [{ text }],
    })[Symbol.asyncIterator]();
    const events = [];
    for (;;) {
      const step = await iter.next();
      if (step.done) break;
      events.push(step.value);
      if (step.value.type === 'tool_request') {
        await service.submitToolResult({
          deviceId: DEVICE_ID,
          sessionId,
          runId,
          callId: step.value.callId,
          content: [{ type: 'text', text: 'tool-ok' }],
        });
      }
    }
    return events;
  };

  try {
    // 1. 5 distinct sessions -> oldest (native-conv-1) evicted via real session/close; unref timer + exit listener bound.
    for (let i = 1; i <= 5; i += 1) {
      const ev = await runSimple(`real-sess-${i}`, `real-run-${i}`, `turn ${i}`);
      assert.equal(ev.at(-1)?.conversationId, `native-conv-${i}`);
    }
    await waitUntil(
      () => readLog().some((f) => f.method === 'session/close' && f.params?.sessionId === 'native-conv-1') &&
        activeExitListeners === 4,
      { label: 'real session/close for native-conv-1 and exit listener cleanup' },
    );
    assert.equal(activeIdleTimers.size, 1);
    assert.equal([...activeIdleTimers][0].hasRef(), false, 'idle TTL timer must be unref()d');
    const sharedPid = readLog()[0].pid;
    assert.ok(readLog()[0].argv.includes('--process-per-session'));

    // 2. Failed session/close logs redacted warning; cold resume reuses same shared PID and evicts native-conv-3.
    fs.writeFileSync(flag('fail-close.flag'), 'native-conv-2', 'utf8');
    assert.equal((await runSimple('real-sess-6', 'real-run-6', 'turn 6')).at(-1)?.conversationId, 'native-conv-6');
    await waitUntil(
      () => warnings.some((w) => w.includes('session close failed')) && activeExitListeners === 4,
      { label: 'redacted warning on failed session/close' },
    );
    const closeWarning = warnings.find((w) => w.includes('session close failed'));
    assert.equal(closeWarning.includes('ya29.supersecretvalue123456'), false);
    assert.equal(closeWarning.includes('<redacted>'), true);

    fs.rmSync(flag('fail-close.flag'), { force: true });
    const logBeforeResume = readLog().length;
    assert.equal((await runSimple('real-sess-1', 'real-run-1-resume', 'resume 1')).at(-1)?.conversationId, 'native-conv-1');
    await waitUntil(
      () => readLog().some((f) => f.method === 'session/close' && f.params?.sessionId === 'native-conv-3') &&
        activeExitListeners === 4,
      { label: 'eviction of native-conv-3 after cold resume' },
    );
    const resumeFrames = readLog().slice(logBeforeResume);
    assert.equal(resumeFrames.some((f) => f.method === 'session/resume' && f.params?.sessionId === 'native-conv-1'), true);
    assert.equal(resumeFrames.some((f) => f.method === 'session/new'), false);

    // 3. Cancel during failing beforePrompt flush blocks successor until rollback + session/close; persistence barrier is never bypassed.
    failFlush = true;
    const flushGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    holdFlushOnce = flushGate;
    const logBeforeFlush = readLog().length;
    const flushARun = runSimple('flush-fail-sess', 'flush-fail-A', 'blocked-cancel');
    await flushGate.entered.promise;
    await service.cancel({ deviceId: DEVICE_ID, sessionId: 'flush-fail-sess', runId: 'flush-fail-A' });
    assert.equal((await flushARun).at(-1)?.aborted, true);

    const flushBRun = runSimple('flush-fail-sess', 'flush-fail-B', 'must-not-penetrate');
    await new Promise((resolve) => origSetTimeout(resolve, 25));
    assert.equal(
      readLog().slice(logBeforeFlush).filter((f) => f.method === 'session/new' || f.method === 'session/resume').length,
      1,
      'successor must wait behind cancelled beforePrompt rollback + session/close',
    );
    flushGate.release.resolve();
    const flushBEv = await flushBRun;
    assert.equal(flushBEv.at(-1)?.type, 'error');
    assert.match(flushBEv.at(-1)?.message ?? '', /ENOSPC real flush/);

    failFlush = false;
    const flushCEv = await runSimple('flush-fail-sess', 'flush-fail-C', 'recovered');
    assert.equal(flushCEv.at(-1)?.type, 'turn_done');
    assert.equal(flushCEv.at(-1)?.conversationId, 'native-conv-9');
    const flushFrames = readLog().slice(logBeforeFlush);
    assert.equal(flushFrames.some((f) => f.method === 'session/close' && f.params?.sessionId === 'native-conv-7'), true);
    assert.equal(flushFrames.some((f) => f.method === 'session/close' && f.params?.sessionId === 'native-conv-8'), true);
    assert.equal(flushFrames.some((f) => f.method === 'session/resume' && f.params?.sessionId === 'native-conv-7'), false);
    assert.equal(
      flushFrames.some((f) => f.method === 'session/prompt' && (f.params?.sessionId === 'native-conv-7' || f.params?.sessionId === 'native-conv-8')),
      false,
    );
    await waitUntil(() => activeExitListeners === 4, { label: 'listener count steady at 4 after flush recovery' });

    // 4. Delayed session/new -> cancel returns promptly -> successor B serializes behind slot cleanup and succeeds with tool.
    fs.writeFileSync(flag('delay-new.flag'), '1', 'utf8');
    const logBeforeNew = readLog().length;
    const newARun = runSimple('cancel-new-sess', 'cancel-new-A', 'slow new');
    await waitUntil(() => fs.existsSync(flag('new-held.flag')), { label: 'held session/new' });
    const heldNewId = fs.readFileSync(flag('new-held.flag'), 'utf8').trim();
    await service.cancel({ deviceId: DEVICE_ID, sessionId: 'cancel-new-sess', runId: 'cancel-new-A' });
    assert.equal((await newARun).at(-1)?.aborted, true);

    const newBPromise = runWithTool({ sessionId: 'cancel-new-sess', runId: 'cancel-new-B', text: 'CALL_TOOL retry-new' });
    await new Promise((resolve) => origSetTimeout(resolve, 25));
    assert.equal(
      readLog().slice(logBeforeNew).filter((f) => f.method === 'session/new').length,
      1,
      'successor must wait behind cancelled session/new cleanup',
    );
    fs.writeFileSync(flag('release-new.flag'), '1', 'utf8');
    const evNewB = await newBPromise;
    const newBId = evNewB.at(-1)?.conversationId;
    assert.equal(evNewB.at(-1)?.type, 'turn_done');
    assert.notEqual(newBId, heldNewId);
    assert.equal(evNewB.filter((e) => e.type === 'text_delta').map((e) => e.delta).join(''), `tool:ok:${newBId}`);
    const newFrames = readLog().slice(logBeforeNew);
    const firstNewIdx = newFrames.findIndex((f) => f.method === 'session/new');
    const closeAIdx = newFrames.findIndex((f) => f.method === 'session/close' && f.params?.sessionId === heldNewId);
    const newBIdx = newFrames.findIndex((f, i) => i > firstNewIdx && f.method === 'session/new');
    assert.ok(firstNewIdx >= 0 && closeAIdx > firstNewIdx && newBIdx > closeAIdx);
    assert.equal(newFrames.some((f) => f.method === 'session/close' && f.params?.sessionId === newBId), false);
    await waitUntil(() => activeExitListeners === 4, { label: 'listener count steady at 4 after delayed new retry' });

    // 5. Delayed session/resume on evicted real-sess-3 -> cancel returns promptly -> successor B waits & succeeds with tool.
    fs.writeFileSync(flag('delay-resume.flag'), '1', 'utf8');
    const logBeforeDelayedResume = readLog().length;
    const resumeARun = runSimple('real-sess-3', 'cancel-resume-A', 'slow resume');
    await waitUntil(() => fs.existsSync(flag('resume-held.flag')), { label: 'held session/resume' });
    await service.cancel({ deviceId: DEVICE_ID, sessionId: 'real-sess-3', runId: 'cancel-resume-A' });
    assert.equal((await resumeARun).at(-1)?.aborted, true);

    const resumeBPromise = runWithTool({ sessionId: 'real-sess-3', runId: 'cancel-resume-B', text: 'CALL_TOOL retry-resume' });
    await new Promise((resolve) => origSetTimeout(resolve, 25));
    assert.equal(
      readLog().slice(logBeforeDelayedResume).filter((f) => f.method === 'session/resume' && f.params?.sessionId === 'native-conv-3').length,
      1,
      'successor resume must serialize behind cancelled resume cleanup',
    );
    fs.writeFileSync(flag('release-resume.flag'), '1', 'utf8');
    const evResumeB = await resumeBPromise;
    assert.equal(evResumeB.at(-1)?.type, 'turn_done');
    assert.equal(evResumeB.at(-1)?.conversationId, 'native-conv-3');
    assert.equal(evResumeB.filter((e) => e.type === 'text_delta').map((e) => e.delta).join(''), 'tool:ok:native-conv-3');
    const resumeCycle = readLog()
      .slice(logBeforeDelayedResume)
      .filter((f) => f.params?.sessionId === 'native-conv-3')
      .map((f) => f.method);
    assert.deepEqual(resumeCycle.slice(0, 3), ['session/resume', 'session/close', 'session/resume']);
    assert.equal(resumeCycle.at(-1), 'session/prompt');

    // 6. Cancelling queued B during cold A config preserves A's MCP; cancelling hot model switch never leaks effort to successor D.
    fs.writeFileSync(flag('delay-config.flag'), '1', 'utf8');
    const coldARun = runWithTool({ sessionId: 'queue-cancel-sess', runId: 'queue-A', text: 'CALL_TOOL survive-b-cancel' });
    await waitUntil(() => fs.existsSync(flag('config-held.flag')), { label: 'held cold set_config_option' });
    const queuedBRun = runSimple('queue-cancel-sess', 'queue-B', 'cancel while queued');
    await service.cancel({ deviceId: DEVICE_ID, sessionId: 'queue-cancel-sess', runId: 'queue-B' });
    assert.equal((await queuedBRun).at(-1)?.aborted, true);
    fs.writeFileSync(flag('release-config.flag'), '1', 'utf8');
    const evColdA = await coldARun;
    const queueConvId = evColdA.at(-1)?.conversationId;
    assert.equal(evColdA.at(-1)?.type, 'turn_done');
    assert.equal(evColdA.filter((e) => e.type === 'text_delta').map((e) => e.delta).join(''), `tool:ok:${queueConvId}`);

    fs.rmSync(flag('config-held.flag'), { force: true });
    fs.rmSync(flag('release-config.flag'), { force: true });
    fs.writeFileSync(flag('delay-config.flag'), '1', 'utf8');
    const logBeforeHotCfg = readLog().length;
    const hotCRun = runSimple('queue-cancel-sess', 'hot-cfg-C', 'cancel-hot-config', { modelId: MODEL_B, reasoning: 'high' });
    await waitUntil(() => fs.existsSync(flag('config-held.flag')), { label: 'held hot set_config_option' });
    await service.cancel({ deviceId: DEVICE_ID, sessionId: 'queue-cancel-sess', runId: 'hot-cfg-C' });
    assert.equal((await hotCRun).at(-1)?.aborted, true);

    const hotDRun = runSimple('queue-cancel-sess', 'hot-cfg-D', 'after-hot-cancel', { modelId: MODEL_A, reasoning: 'low' });
    await new Promise((resolve) => origSetTimeout(resolve, 25));
    assert.equal(readLog().slice(logBeforeHotCfg).filter((f) => f.method === 'session/set_config_option').length, 1);
    fs.writeFileSync(flag('release-config.flag'), '1', 'utf8');
    const evHotD = await hotDRun;
    assert.equal(evHotD.at(-1)?.type, 'turn_done');
    assert.equal(evHotD.at(-1)?.conversationId, queueConvId);
    assert.equal(evHotD.filter((e) => e.type === 'text_delta').map((e) => e.delta).join(''), 'ok:gemini-4-hydrogen:low');
    const hotFrames = readLog().slice(logBeforeHotCfg).filter((f) => f.params?.sessionId === queueConvId);
    assert.deepEqual(
      hotFrames.filter((f) => f.method === 'session/set_config_option').map((f) => [f.params.configId, f.params.value]),
      [['model', MODEL_B], ['model', MODEL_A], ['thought_level', 'low']],
    );
    assert.equal(hotFrames.some((f) => f.method === 'session/new' || f.method === 'session/resume' || f.method === 'session/close'), false);
    assert.ok(readLog().every((f) => f.pid === sharedPid), 'shared ACP parent PID must remain intact throughout');

    // 7. Hung session/close in idleTrim does not stall service.close(); timer and exit listeners are fully released.
    await waitUntil(() => activeExitListeners === 4, { label: 'listener count at 4 before shutdown' });
    fs.writeFileSync(flag('hang-close.flag'), '1', 'utf8');
    assert.equal((await runSimple('real-sess-hang', 'real-run-hang', 'trigger hang close')).at(-1)?.type, 'turn_done');
    await waitUntil(() => fs.existsSync(flag('close-held.flag')), { label: 'hung session/close in idleTrim' });
    const closeStart = Date.now();
    await service.close();
    assert.ok(Date.now() - closeStart < 5_000, 'service.close() must abort shared server instead of waiting for hung session/close');
    assert.equal(activeIdleTimers.size, 0, 'service.close() must clear the pending idle timer');
    assert.equal(activeExitListeners, 0, 'service.close() must release all sharedServer exit listeners');

    // 8. Logout held on beforePrompt flush rejects concurrent same-key run B without RPCs and rolls back A.
    const logoutService = openAntigravity({
      dataRoot: root,
      bin: process.execPath,
      geminiHome: path.join(root, 'antigravity', 'gemini'),
    });
    const logoutFlushGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    try {
      fs.rmSync(flag('hang-close.flag'), { force: true });
      fs.rmSync(flag('close-held.flag'), { force: true });
      holdFlushOnce = logoutFlushGate;
      const logoutARun = collectRunEvents(logoutService.run({
        deviceId: DEVICE_ID,
        sessionId: 'logout-flush-sess',
        runId: 'logout-flush-A',
        modelId: MODEL_A,
        tools: [],
        inputs: [{ text: 'hold during logout' }],
      }));
      await logoutFlushGate.entered.promise;
      assert.equal(activeExitListeners, 1);

      let logoutDone = false;
      const logoutPromise = logoutService.logout().finally(() => { logoutDone = true; });
      await waitUntil(() => activeExitListeners === 0, { label: 'logout retired slot and cleared sessions' });
      assert.equal((await logoutARun).at(-1)?.aborted, true);
      assert.equal(logoutDone, false, 'logout must wait for held beforePrompt flush cleanup');

      const logDuringLogout = readLog().length;
      const logoutBEv = await collectRunEvents(logoutService.run({
        deviceId: DEVICE_ID,
        sessionId: 'logout-flush-sess',
        runId: 'logout-flush-B',
        modelId: MODEL_A,
        tools: [],
        inputs: [{ text: 'must be rejected during logout' }],
      }));
      assert.equal(logoutBEv.at(-1)?.type, 'error');
      assert.match(logoutBEv.at(-1)?.message ?? '', /logout/i);
      assert.equal(logoutDone, false);
      assert.equal(readLog().length, logDuringLogout, 'run during logout must not spawn or send any ACP RPC');

      logoutFlushGate.release.resolve();
      await logoutPromise;
      assert.equal(readLog().length, logDuringLogout, 'logout cleanup must not send any post-logout ACP RPC');
      assert.equal(
        new SessionStore(path.join(root, 'antigravity', 'sessions.json')).get(makeSessionKey(DEVICE_ID, 'logout-flush-sess')),
        null,
        'rolled-back session from cancelled beforePrompt must not remain persisted after logout',
      );
      assert.equal(activeExitListeners, 0);
    } finally {
      logoutFlushGate.release.resolve();
      await logoutService.close();
    }
  } finally {
    holdFlushOnce?.release.resolve();
    holdFlushOnce = null;
    failFlush = false;
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mapStopReason and TextAccumulator regression assertions', () => {
  assert.deepEqual(mapStopReason('end_turn'), { status: 'OK', aborted: false });
  assert.deepEqual(mapStopReason('cancelled'), { status: 'OK', aborted: true });
  for (const reason of ['max_tokens', 'refusal', 'max_turn_requests', 'unknown_stop_reason', undefined, null, '']) {
    const mapped = mapStopReason(reason);
    assert.equal(mapped.status, 'ERROR', `stop reason ${String(reason)} must fail closed`);
    assert.equal(mapped.aborted, false);
    assert.ok(typeof mapped.error === 'string' && mapped.error.length > 0);
  }

  // Repeated identical text chunks must be preserved verbatim (never deduplicated as cumulative resends).
  const repeated = new TextAccumulator();
  repeated.append('x'.repeat(32));
  repeated.append('x'.repeat(33));
  repeated.flush();
  assert.equal(repeated.text, 'x'.repeat(65));

  // <SYSTEM_MESSAGE> blocks split across chunk boundaries are stripped while keeping assistant text intact.
  const sanitized = new TextAccumulator();
  sanitized.append('Hello ');
  sanitized.append('The following is a <SYST');
  sanitized.append('EM_MESSAGE>\n<SYSTEM_MESSAGE>\n[Message] background noise\n</SYSTEM_MES');
  sanitized.append('SAGE>\nWorld!');
  sanitized.flush();
  assert.equal(sanitized.text, 'Hello World!');
});

test('center-server/routes.js allows bot and global model switches across AGY without Host preflight even when devices are offline', { timeout: 15_000 }, async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-preflight-routes-'));
  const salt = randomBytes(16);
  const password = 'preflight-owner-password';
  const ownerPasswordHash = `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`;

  const bridgeCalls = [];
  let deviceOnline = false;
  let registeredDeviceId = '';

  const store = openCenterStore({ dataRoot, encryptionKey: new Uint8Array(32).fill(5) });
  const relay = {
    getStatus: () => ({ onlineDeviceIds: deviceOnline && registeredDeviceId ? [registeredDeviceId] : [] }),
    async call(_from, target, method, params) {
      bridgeCalls.push({ target, method, params });
      throw Object.assign(new Error('Bridge should not be called during model switch'), { code: AGY_HISTORY_CHANGED });
    },
  };
  const bridge = openHostBridge({ dataRoot, store, relay });
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    let code = error.code;
    if (code === 'FST_CSRF_INVALID_TOKEN' || code === 'FST_CSRF_MISSING_SECRET') code = 'CSRF_INVALID';
    else if (error.statusCode === 400 && !errorStatus[code]) code = 'INVALID_ARGUMENT';
    if (!errorStatus[code]) code = 'INTERNAL_ERROR';
    reply.code(errorStatus[code] || 500).send({ error: { code } });
  });
  await registerAuth(app, { sessionKey: randomBytes(32), ownerPasswordHash });
  const routes = registerRoutes(app, {
    store,
    packages: {},
    bridge,
    execution: {},
    oauth: {},
    linkUrl: 'wss://127.0.0.1:1',
    turns: {},
    publicUrl: 'https://center.example.com',
  });
  await app.ready();

  const cookieOf = (res, prev = '') => {
    const raw = res.headers['set-cookie'];
    const parts = (Array.isArray(raw) ? raw : [raw]).filter(Boolean).map((v) => v.split(';')[0]);
    return parts.length ? parts.join('; ') : prev;
  };

  try {
    let res = await app.inject({ method: 'GET', url: '/api/session' });
    let cookie = cookieOf(res);
    res = await app.inject({
      method: 'POST',
      url: '/api/session',
      headers: { cookie, 'x-csrf-token': res.json().csrfToken },
      payload: { password },
    });
    assert.equal(res.statusCode, 200);
    cookie = cookieOf(res, cookie);
    res = await app.inject({ method: 'GET', url: '/api/session', headers: { cookie } });
    const csrf = res.json().csrfToken;
    cookie = cookieOf(res, cookie);
    const writeHeaders = { cookie, 'x-csrf-token': csrf };

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: writeHeaders,
      payload: { displayName: 'Offline Host', platform: 'windows' },
    });
    assert.equal(regRes.statusCode, 201);
    registeredDeviceId = regRes.json().deviceId;
    store.replaceDeviceBots(registeredDeviceId, [{
      deviceId: registeredDeviceId,
      botId: 'bot-1',
      name: 'Bot 1',
      isPrimary: true,
    }]);

    const putBotModel = (modelRef) => {
      const current = store.getBotModelConfig(registeredDeviceId, 'bot-1');
      return app.inject({
        method: 'PUT',
        url: `/api/devices/${registeredDeviceId}/bots/bot-1/model-config`,
        headers: writeHeaders,
        payload: { expectedRevision: current.revision, value: { modelRef } },
      });
    };

    // 1. Offline device: bot model switches across non-AGY -> AGY -> AGY -> non-AGY all succeed with 0 bridge calls.
    assert.equal((await putBotModel('openai/gpt-5')).statusCode, 200);
    assert.equal((await putBotModel(`${ANTIGRAVITY_PROVIDER_ID}/${MODEL_A}`)).statusCode, 200);
    assert.equal(
      store.getBotModelConfig(registeredDeviceId, 'bot-1').effective.modelRef,
      `${ANTIGRAVITY_PROVIDER_ID}/${MODEL_A}`,
    );
    assert.equal((await putBotModel(`${ANTIGRAVITY_PROVIDER_ID}/${MODEL_B}`)).statusCode, 200);
    assert.equal((await putBotModel('openai/gpt-5')).statusCode, 200);
    assert.equal(bridgeCalls.length, 0, 'bot model switches must never call Host preflight');

    // 2. Online device: still no bridge preflight call (Host enforces continuation on turn execution instead).
    deviceOnline = true;
    assert.equal((await putBotModel(`${ANTIGRAVITY_PROVIDER_ID}/${MODEL_A}`)).statusCode, 200);
    assert.equal((await putBotModel('openai/gpt-5')).statusCode, 200);
    assert.equal(bridgeCalls.length, 0);

    // 3. Global default model switches: succeed even when registered device is offline and bots inherit global config.
    deviceOnline = false;
    const curBot = store.getBotModelConfig(registeredDeviceId, 'bot-1');
    store.putBotModelConfig(registeredDeviceId, 'bot-1', curBot.revision, {});
    const putGlobal = (modelRef) => {
      const cfg = store.getModelConfig();
      return app.inject({
        method: 'PUT',
        url: '/api/model-config',
        headers: writeHeaders,
        payload: { expectedRevision: cfg.revision, value: { modelRef } },
      });
    };
    assert.equal((await putGlobal(`${ANTIGRAVITY_PROVIDER_ID}/${MODEL_A}`)).statusCode, 200);
    assert.equal(store.getModelConfig().global.modelRef, `${ANTIGRAVITY_PROVIDER_ID}/${MODEL_A}`);
    assert.equal((await putGlobal(`${ANTIGRAVITY_PROVIDER_ID}/${MODEL_B}`)).statusCode, 200);
    assert.equal((await putGlobal('openai/gpt-5')).statusCode, 200);
    assert.equal(store.getModelConfig().global.modelRef, 'openai/gpt-5');
    assert.equal(bridgeCalls.length, 0, 'global model switches must never call Host preflight');
  } finally {
    routes.close();
    await app.close();
    bridge.close();
    store.close();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('AntigravityDialect suppresses empty-output retry chunks, classifies quota/executor/RPC/poisoning notices, and preserves multi-paragraph prose', async () => {
  // 1. Empty-output retry chunks are suppressed at both mapUpdate and openAntigravity stream levels.
  assert.equal(isEmptyOutputRetryChunk('⚠ Model produced invalid output.\n'), true);
  assert.equal(isEmptyOutputRetryChunk('  ⚠️ Model produced invalid output.  '), true);
  assert.equal(isEmptyOutputRetryChunk('⚠ Model produced invalid output. More text.'), false);
  assert.equal(
    mapUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ Model produced invalid output.\n' } }),
    null,
  );

  // 2. Standalone quota notices -> AGY_QUOTA_EXHAUSTED; multi-line or >2048 chars rejected.
  assert.deepEqual(
    classifyTurnNotice('⚠ You have exhausted your quota on this model. Try again in 2 hours.'),
    { code: AGY_QUOTA_EXHAUSTED, message: 'You have exhausted your quota on this model. Try again in 2 hours.' },
  );
  assert.deepEqual(
    classifyTurnNotice('⚠ You have exhausted your capacity on this model'),
    { code: AGY_QUOTA_EXHAUSTED, message: 'You have exhausted your capacity on this model' },
  );
  assert.deepEqual(
    classifyTurnNotice('⚠ Individual quota reached for claude-opus-4-6.'),
    { code: AGY_QUOTA_EXHAUSTED, message: 'Individual quota reached for claude-opus-4-6.' },
  );
  assert.equal(
    classifyTurnNotice('⚠ You have exhausted your quota on this model.\n\nHere is how to switch models.'),
    null,
  );
  assert.equal(
    classifyTurnNotice('⚠ You have exhausted your quota on this model. ' + 'x'.repeat(2050)),
    null,
  );

  // 3. Standalone executor / Google RPC / network failure notices -> turn error (unless multi-paragraph prose!).
  for (const notice of [
    '⚠ agent executor error: upstream stream reset by peer',
    '⚠ failed to construct executor: missing backend config',
    '⚠ request failed: HTTP 502 Bad Gateway',
    '⚠ RESOURCE_EXHAUSTED: model overloaded',
    '⚠ DEADLINE_EXCEEDED: backend timed out',
    '⚠ INTERNAL: Internal error encountered.',
    '⚠ UNAVAILABLE: service temporarily unavailable',
    '⚠ There was a network issue connecting to the server, please try again.',
  ]) {
    const classified = classifyTurnNotice(notice);
    assert.ok(classified, `expected notice to be classified: ${notice}`);
    assert.equal(classified.code, undefined);
    assert.equal(classified.message.startsWith('⚠'), false);
    assert.equal(classifyTurnNotice(`${notice}\n\nExplanation paragraph quoting the notice above.`), null);
  }
  assert.deepEqual(
    classifyTurnNotice('⚠ UNAUTHENTICATED: Request had invalid authentication credentials.'),
    { code: 'UNAUTHENTICATED', message: 'UNAUTHENTICATED: Request had invalid authentication credentials.' },
  );
  assert.deepEqual(
    classifyTurnNotice('⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.'),
    { code: AGY_ACCOUNT_DISABLED_FAILURE.code, message: AGY_ACCOUNT_DISABLED_FAILURE.message },
  );

  // 4. Session loss & poisoning notices and RPC errors -> AGY_HISTORY_CHANGED (/clear).
  for (const poisonedNotice of [
    '⚠ Session not found: conv-abc',
    '⚠ Failed to rebuild agent: missing trajectory step',
    '⚠ INVALID_ARGUMENT: 400 Corrupted thought signature in turn 3',
    '⚠ agent executor error: unknown model key MODEL_PLACEHOLDER_M26',
    '⚠ failed to construct executor: plan model not specified',
  ]) {
    const res = classifyTurnNotice(poisonedNotice);
    assert.equal(res?.code, AGY_HISTORY_CHANGED, `expected AGY_HISTORY_CHANGED for: ${poisonedNotice}`);
    assert.match(res?.message ?? '', /\/clear/);
  }
  // Ordinary assistant prose mentioning "Session not found" without ⚠ must NEVER be misclassified!
  assert.equal(classifyTurnNotice('Session not found in the application cache.'), null);

  for (const rpcErr of [
    new Error('Session not found'),
    new Error('Failed to rebuild agent: corrupted state'),
    Object.assign(new Error('Request failed with 400'), { data: { message: 'Corrupted thought signature' } }),
    new Error('unknown model key MODEL_PLACEHOLDER_M18'),
    new Error('failed to construct executor: plan model not specified'),
  ]) {
    const res = classifyTurnError(rpcErr);
    assert.equal(res.code, AGY_HISTORY_CHANGED);
    assert.match(res.message, /\/clear/);
  }

  // 5. End-to-end through openAntigravity: retry chunk stripped before real answer, and standalone quota notice turns into error event!
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-dialect-e2e-'));
  let mode = 'retry-then-ok';
  const harness = createControlledAcpDriverHarness(({ emit, finish }) => {
    if (mode === 'retry-then-ok') {
      emit({ type: 'text', delta: '⚠ Model produced invalid output.\n' });
      emit({ type: 'text', delta: 'Clean answer after internal retry.' });
      finish({ response: 'Clean answer after internal retry.' });
      return;
    }
    const quotaText = '⚠ You have exhausted your quota on this model.';
    emit({ type: 'text', delta: quotaText });
    finish({ response: quotaText });
  });
  const service = openAntigravity({ dataRoot: root, bin: 'mocked-agy', geminiHome: path.join(root, 'antigravity', 'gemini') });
  try {
    const ev1 = await collectRunEvents(service.run({
      deviceId: DEVICE_ID,
      sessionId: 'dialect-s1',
      runId: 'dialect-r1',
      modelId: MODEL_A,
      tools: [],
      inputs: [{ text: 'test retry' }],
    }));
    assert.equal(ev1.at(-1)?.type, 'turn_done');
    assert.equal(ev1.filter((e) => e.type === 'text_delta').map((e) => e.delta).join(''), 'Clean answer after internal retry.');

    mode = 'quota';
    const ev2 = await collectRunEvents(service.run({
      deviceId: DEVICE_ID,
      sessionId: 'dialect-s1',
      runId: 'dialect-r2',
      modelId: MODEL_A,
      tools: [],
      inputs: [{ text: 'test quota' }],
    }));
    assert.equal(ev2.at(-1)?.type, 'error');
    assert.equal(ev2.at(-1)?.code, AGY_QUOTA_EXHAUSTED);
    assert.equal(ev2.some((e) => e.type === 'turn_done'), false);
  } finally {
    await service.close();
    harness.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Two-Slot AcpTurnFlight caps wire concurrency at 2 (active + steering), queues 3rd+ steers in pendingSteers, handles early steering settlement, and isolates cancel per session', { timeout: 20_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-agy-two-slot-flight-'));
  const workspaceDir = installFakeAcpWorkspace(root, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');

const reportFile = path.join(__dirname, 'flight-report.json');
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');

let sessionSeq = 0;
let inFlightOnWire = 0;
let maxInFlightOnWire = 0;
const wireHistory = [];
const activePromptsBySession = new Map();

function recordStart(sessionId, id, text) {
  inFlightOnWire += 1;
  if (inFlightOnWire > maxInFlightOnWire) maxInFlightOnWire = inFlightOnWire;
  wireHistory.push({ event: 'start', sessionId, text, inFlightOnWire });
  const list = activePromptsBySession.get(sessionId) ?? [];
  list.push({ id, text });
  activePromptsBySession.set(sessionId, list);
  fs.writeFileSync(reportFile, JSON.stringify({ maxInFlightOnWire, wireHistory }, null, 2));
}

function finishPrompt(sessionId, entry, stopReason, usage, chunkText) {
  const list = activePromptsBySession.get(sessionId) ?? [];
  const idx = list.indexOf(entry);
  if (idx === -1) return;
  list.splice(idx, 1);
  inFlightOnWire = Math.max(0, inFlightOnWire - 1);
  wireHistory.push({ event: 'end', sessionId, text: entry.text, stopReason, inFlightOnWire });
  fs.writeFileSync(reportFile, JSON.stringify({ maxInFlightOnWire, wireHistory }, null, 2));
  if (chunkText) {
    send({
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunkText } } },
    });
  }
  send({ id: entry.id, result: { stopReason, ...(usage ? { usage } : {}) } });
}

for (const rl of [createInterface({ input: process.stdin })]) {
  rl.on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') {
      send({ id, result: { agentInfo: { name: 'fake-two-slot', version: '1.5.25' } } });
      return;
    }
    if (method === 'session/new') {
      send({ id, result: { sessionId: 'flight-conv-' + (++sessionSeq), configOptions: [] } });
      return;
    }
    if (method === 'session/cancel') {
      const list = [...(activePromptsBySession.get(params.sessionId) ?? [])];
      for (const entry of list) {
        finishPrompt(params.sessionId, entry, 'cancelled');
      }
      return;
    }
    if (method === 'session/prompt') {
      const text = params.prompt.at(-1).text;
      const sid = params.sessionId;
      const entry = { id, text };
      recordStart(sid, id, text);
      // Fix the list entry reference to the exact one stored by recordStart:
      const stored = activePromptsBySession.get(sid).at(-1);

      if (text === 'P1_INITIAL') {
        send({
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[P1_READY]' } } },
        });
        // Hold P1 until S1 arrives AND settles early, proving early-settled steering promotion!
        return;
      }
      if (text === 'S1_EARLY') {
        const p1 = (activePromptsBySession.get(sid) ?? []).find((e) => e.text === 'P1_INITIAL');
        // Settle S1 FIRST while P1 is still active on the wire!
        setTimeout(() => {
          finishPrompt(sid, stored, 'end_turn', { inputTokens: 20, outputTokens: 5, totalTokens: 25 }, '[S1]');
          // Then settle P1 20ms later -> flight must promote already-settled S1 and dispatch S2 + S3 (2 at a time)!
          setTimeout(() => {
            if (p1) finishPrompt(sid, p1, 'end_turn', { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, '[P1]');
          }, 20);
        }, 25);
        return;
      }
      if (text === 'S2_QUEUED' || text === 'S3_QUEUED') {
        setTimeout(() => {
          finishPrompt(sid, stored, 'end_turn', { inputTokens: 30, outputTokens: 10, totalTokens: 40 }, '[' + text.slice(0, 2) + ']');
        }, 25);
        return;
      }
      if (text === 'SIBLING_CANCEL_TARGET') {
        send({
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TARGET_OPEN' } } },
        });
        return;
      }
      if (text === 'SIBLING_SURVIVOR') {
        setTimeout(() => {
          finishPrompt(sid, stored, 'end_turn', { inputTokens: 7, outputTokens: 3, totalTokens: 10 }, 'SURVIVOR_DONE');
        }, 80);
        return;
      }
      finishPrompt(sid, stored, 'end_turn', { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, 'ok');
      return;
    }
    if (id !== undefined) send({ id, result: {} });
  });
}
`);

  const service = openAntigravity({
    dataRoot: root,
    bin: process.execPath,
    geminiHome: path.join(root, 'antigravity', 'gemini'),
  });

  try {
    // Part 1: P1 + 3 steers (S1, S2, S3) -> strictly <= 2 prompts on the wire at once!
    const stream = service.run({
      deviceId: DEVICE_ID,
      sessionId: 'flight-sess-1',
      runId: 'flight-run-1',
      modelId: MODEL_A,
      tools: [],
      inputs: [{ text: 'P1_INITIAL' }],
    });
    const iter = stream[Symbol.asyncIterator]();
    const events = [];
    while (!events.some((e) => e.type === 'text_delta' && e.delta.includes('[P1_READY]'))) {
      const step = await iter.next();
      assert.equal(step.done, false);
      events.push(step.value);
    }

    // Queue 3 steers rapidly while P1_INITIAL is still active on the wire:
    // S1 enters `steeringSlot` (wire=2); S2 and S3 must stay in `pendingSteers[]` (wire stays 2)!
    await service.steer({ deviceId: DEVICE_ID, sessionId: 'flight-sess-1', runId: 'flight-run-1', inputs: [{ text: 'S1_EARLY' }] });
    await service.steer({ deviceId: DEVICE_ID, sessionId: 'flight-sess-1', runId: 'flight-run-1', inputs: [{ text: 'S2_QUEUED' }] });
    await service.steer({ deviceId: DEVICE_ID, sessionId: 'flight-sess-1', runId: 'flight-run-1', inputs: [{ text: 'S3_QUEUED' }] });

    for (;;) {
      const step = await iter.next();
      if (step.done) break;
      events.push(step.value);
    }

    const done = events.filter((e) => e.type === 'turn_done');
    assert.equal(done.length, 1);
    assert.deepEqual(done[0].usage, {
      input: 90, // 10 + 20 + 30 + 30
      output: 30, // 5 + 5 + 10 + 10
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
    });
    const fullText = events.filter((e) => e.type === 'text_delta').map((e) => e.delta).join('');
    assert.ok(fullText.includes('[S1]') && fullText.includes('[P1]') && fullText.includes('[S2]') && fullText.includes('[S3]'));

    const report = JSON.parse(fs.readFileSync(path.join(workspaceDir, 'flight-report.json'), 'utf8'));
    assert.equal(report.maxInFlightOnWire, 2, 'Two-Slot flight must never exceed 2 concurrent prompts on the wire');
    const startedTexts = report.wireHistory.filter((h) => h.event === 'start').map((h) => h.text);
    assert.deepEqual(startedTexts, ['P1_INITIAL', 'S1_EARLY', 'S2_QUEUED', 'S3_QUEUED']);

    // Part 2: Cancelling one session on the shared server never kills a concurrent sibling session!
    const targetStream = service.run({
      deviceId: DEVICE_ID,
      sessionId: 'cancel-target-sess',
      runId: 'cancel-target-run',
      modelId: MODEL_A,
      tools: [],
      inputs: [{ text: 'SIBLING_CANCEL_TARGET' }],
    });
    const survivorPromise = collectRunEvents(service.run({
      deviceId: DEVICE_ID,
      sessionId: 'survivor-sess',
      runId: 'survivor-run',
      modelId: MODEL_A,
      tools: [],
      inputs: [{ text: 'SIBLING_SURVIVOR' }],
    }));

    const targetIter = targetStream[Symbol.asyncIterator]();
    let sawTargetOpen = false;
    while (!sawTargetOpen) {
      const step = await targetIter.next();
      assert.equal(step.done, false);
      if (step.value.type === 'text_delta' && step.value.delta.includes('TARGET_OPEN')) sawTargetOpen = true;
    }

    await service.cancel({ deviceId: DEVICE_ID, sessionId: 'cancel-target-sess', runId: 'cancel-target-run' });
    const targetRest = [];
    for (;;) {
      const step = await targetIter.next();
      if (step.done) break;
      targetRest.push(step.value);
    }
    assert.equal(targetRest.at(-1)?.type, 'error');
    assert.equal(targetRest.at(-1)?.aborted, true);

    const survivorEvents = await survivorPromise;
    assert.equal(survivorEvents.at(-1)?.type, 'turn_done', 'sibling session on shared server must finish unharmed');
    assert.equal(survivorEvents.filter((e) => e.type === 'text_delta').map((e) => e.delta).join(''), 'SURVIVOR_DONE');
  } finally {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
