import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { probeAcpAuth } from '../../center-server/antigravity/auth.ts';
import { probeAcpCatalog } from '../../center-server/antigravity/catalog.ts';
import { parseCliVersion, smokeTestCliBinary } from '../../center-server/antigravity/cli-update.js';
import { closeProbeConnection } from '../../center-server/antigravity/probe-close.ts';
import { AGENT_NAME, BRIDGE_ALLOW_RULE, resolveProfile } from '../../center-server/antigravity/profile.ts';
import { waitUntil } from './helpers/antigravity-sync-harness.mjs';

const FAKE_ACP_SCRIPT = String.raw`
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

const logFile = path.join(__dirname, 'probe-log.jsonl');
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'fake-acp-config.json'), 'utf8'));
const log = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + '\n');
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');

log({
  event: 'start',
  pid: process.pid,
  script: path.basename(process.argv[1] || ''),
  argv: process.argv.slice(2),
});

if (cfg.ignoreStdinEnd) {
  setInterval(() => {}, 60_000);
}

let gcReady = Promise.resolve();
if (cfg.spawnSameGroupGrandchild && process.platform !== 'win32') {
  const gc = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setTimeout(() => {}, 5000);"],
    { cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'ignore'], detached: false, windowsHide: true },
  );
  log({ event: 'grandchild', pid: gc.pid });
  gcReady = new Promise((resolve) => {
    gc.stdout.once('data', () => {
      gc.stdout.destroy();
      resolve();
    });
    gc.once('exit', () => resolve());
  });
}

process.on('exit', (code) => log({ event: 'exit', code }));

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  log({ event: 'rpc', method, params });

  if (method === 'initialize') {
    if (cfg.initAction === 'hang') return;
    gcReady.then(() => send({ id, result: { agentInfo: { name: 'fake-agy', version: '1.5.25' } } }));
    return;
  }
  if (method === 'session/new') {
    if (cfg.newSessionAction === 'hang') return;
    if (cfg.newSessionAction === 'unauthenticated') {
      send({ id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    send({ id, result: { sessionId: cfg.sessionId || 'probe-sess-1', configOptions: cfg.configOptions || [] } });
    return;
  }
  if (method === 'session/set_config_option') {
    if (cfg.setConfigAction === 'error') {
      send({ id, error: { code: -32603, message: 'catalog backend boom' } });
      return;
    }
    const perModel = cfg.perModelConfigOptions || {};
    send({ id, result: { configOptions: perModel[params.value] || cfg.configOptions || [] } });
    return;
  }
  if (method === 'session/close') {
    if (cfg.closeSessionAction === 'hang') return;
    if (cfg.closeSessionAction === 'unsupported') {
      send({ id, error: { code: -32601, message: 'method not found: session/close' } });
      return;
    }
    send({ id, result: {} });
    return;
  }
  if (id !== undefined) send({ id, result: {} });
});

rl.on('close', () => log({ event: 'stdin_end' }));
`;

const CATALOG_CONFIG = [
  {
    id: 'model',
    category: 'model',
    currentValue: 'gemini-4-neon',
    options: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-4-pro', name: 'Gemini 4 Pro' },
    ],
  },
  {
    id: 'thought_level',
    category: 'thought_level',
    currentValue: 'medium',
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
  },
];

const PRO_MODEL_CONFIG = [
  { ...CATALOG_CONFIG[0], currentValue: 'gemini-4-pro' },
  {
    id: 'thought_level',
    category: 'thought_level',
    currentValue: 'high',
    options: [{ value: 'low' }, { value: 'high' }],
  },
];

function installFakeAcpWorkspace(workspaceDir, config = {}) {
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
  fs.writeFileSync(path.join(workspaceDir, 'fake-acp-config.json'), JSON.stringify(config), 'utf8');
  fs.writeFileSync(path.join(workspaceDir, 'acp'), FAKE_ACP_SCRIPT, 'utf8');
  return path.join(workspaceDir, 'probe-log.jsonl');
}

function readEvents(logFile) {
  if (!fs.existsSync(logFile)) return [];
  try {
    const raw = fs.readFileSync(logFile, 'utf8').trim();
    return raw ? raw.split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  } catch {
    return [];
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function withProbeFixture(prefix, config, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const profile = resolveProfile({
    dataRoot: root,
    bin: process.execPath,
    geminiHome: path.join(root, 'antigravity', 'gemini'),
  });
  const logFile = installFakeAcpWorkspace(profile.workspaceDir, config);
  try {
    return await fn({ root, profile, logFile });
  } finally {
    for (const entry of readEvents(logFile)) {
      if (entry.event === 'grandchild' && Number.isInteger(entry.pid)) {
        try {
          process.kill(entry.pid, 'SIGKILL');
        } catch {
          /* already exited */
        }
      }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function assertCleanGracefulProbe(
  events,
  profile,
  expectedMethods,
  { closedSessionId, processPerSession = false } = {},
) {
  const start = events.find((e) => e.event === 'start');
  assert.ok(start);
  assert.equal(start.script, 'acp');
  const expectedArgv = processPerSession
    ? ['--agent', AGENT_NAME, '--process-per-session', '--gemini-dir', profile.geminiHome]
    : ['--agent', AGENT_NAME, '--gemini-dir', profile.geminiHome];
  assert.deepEqual(start.argv, expectedArgv);

  const rpcs = events.filter((e) => e.event === 'rpc');
  assert.deepEqual(rpcs.map((e) => e.method), expectedMethods);
  if (closedSessionId) {
    assert.deepEqual(rpcs.at(-1)?.params, { sessionId: closedSessionId });
  }
  assert.ok(events.some((e) => e.event === 'stdin_end'));
  assert.ok(events.some((e) => e.event === 'exit' && e.code === 0));
  assert.equal(isPidAlive(start.pid), false);
}

test('probeAcpAuth and probeAcpCatalog omit --process-per-session, close via session/close + EOF, and never mask probe errors', { timeout: 15_000 }, async () => {
  const cases = [
    {
      name: 'auth success',
      config: { sessionId: 'auth-probe-1' },
      run: async ({ profile }) => {
        assert.equal(await probeAcpAuth(profile), true);
        assert.match(fs.readFileSync(profile.agentPath, 'utf8'), new RegExp(`^name: ${AGENT_NAME}$`, 'm'));
        const settings = JSON.parse(fs.readFileSync(profile.settingsPath, 'utf8'));
        assert.ok(settings.permissions?.allow?.includes(BRIDGE_ALLOW_RULE));
      },
      methods: ['initialize', 'session/new', 'session/close'],
      closedSessionId: 'auth-probe-1',
    },
    {
      name: 'auth unauthenticated (-32000)',
      config: { newSessionAction: 'unauthenticated' },
      run: async ({ profile }) => {
        assert.equal(await probeAcpAuth(profile), false);
      },
      methods: ['initialize', 'session/new'],
    },
    {
      name: 'catalog success',
      config: {
        sessionId: 'cat-probe-1',
        configOptions: CATALOG_CONFIG,
        perModelConfigOptions: { 'gemini-4-pro': PRO_MODEL_CONFIG },
      },
      run: async ({ profile }) => {
        const models = await probeAcpCatalog(profile);
        assert.deepEqual(models.map((m) => m.id), ['gemini-4-neon', 'gemini-4-pro']);
        assert.equal(models[0].thinkingLevelMap?.medium, 'medium');
        assert.equal(models[1].thinkingLevelMap?.medium, null);
        assert.equal(models[1].thinkingLevelMap?.high, 'high');
      },
      methods: ['initialize', 'session/new', 'session/set_config_option', 'session/close'],
      closedSessionId: 'cat-probe-1',
    },
    {
      name: 'catalog error unmasked when session/close returns -32601',
      config: {
        sessionId: 'cat-fail-1',
        configOptions: CATALOG_CONFIG,
        setConfigAction: 'error',
        closeSessionAction: 'unsupported',
      },
      run: async ({ profile }) => {
        await assert.rejects(() => probeAcpCatalog(profile), /catalog backend boom/);
      },
      methods: ['initialize', 'session/new', 'session/set_config_option', 'session/close'],
      closedSessionId: 'cat-fail-1',
    },
  ];

  for (const tc of cases) {
    await withProbeFixture('pibot-probe-', tc.config, async ({ profile, logFile }) => {
      await tc.run({ profile });
      assertCleanGracefulProbe(readEvents(logFile), profile, tc.methods, {
        closedSessionId: tc.closedSessionId,
      });
    });
  }

  // Spawn failure (ENOENT) fails promptly without hanging cleanup.
  const rootMissing = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-probe-enoent-'));
  try {
    const missingProfile = resolveProfile({
      dataRoot: rootMissing,
      bin: path.join(rootMissing, 'nonexistent-agy-bin'),
      geminiHome: path.join(rootMissing, 'antigravity', 'gemini'),
    });
    await assert.rejects(() => probeAcpAuth(missingProfile), /ENOENT|EPIPE|connection exited/i);
  } finally {
    fs.rmSync(rootMissing, { recursive: true, force: true });
  }
});

test('closeProbeConnection enforces bounded timeouts deterministically without altering waitForExit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  const createStub = ({ pid = 4242, closeSession } = {}) => {
    const calls = [];
    let isAlive = true;
    let resolveExit;
    const exitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });
    return {
      calls,
      resolveExit: () => {
        isAlive = false;
        resolveExit();
      },
      conn: {
        get alive() {
          return isAlive;
        },
        pid,
        async closeSession(sessionId, timeoutMs) {
          calls.push(['closeSession', sessionId, timeoutMs]);
          if (closeSession) return await closeSession(sessionId, timeoutMs);
        },
        endInput() {
          calls.push(['endInput']);
          isAlive = false;
        },
        kill() {
          calls.push(['kill']);
          isAlive = false;
        },
        waitForExit() {
          return exitPromise;
        },
      },
    };
  };

  try {
    // 1. Hung session/close times out at 1500ms -> skips EOF wait -> escalates directly to kill().
    const hangLogs = [];
    const hangStub = createStub({
      closeSession: (_sid, ms) =>
        new Promise((_res, rej) => setTimeout(() => rej(new Error('ACP request timed out (session/close)')), ms)),
    });
    const hangDone = closeProbeConnection(hangStub.conn, {
      sessionId: 's-hang',
      log: (msg, data) => hangLogs.push({ msg, data }),
    });
    await flush();
    t.mock.timers.tick(1_500);
    await flush();
    assert.deepEqual(hangStub.calls, [['closeSession', 's-hang', 1_500], ['kill']]);
    assert.equal(hangLogs[0]?.msg, 'probe-close-session-failed');
    assert.equal(hangLogs[0]?.data?.timedOut, true);
    hangStub.resolveExit();
    await hangDone;
    assert.equal(hangLogs.length, 1);

    // 2. Unsupported session/close (-32601) -> endInput() -> bounded 1500ms EOF grace -> kill().
    const eofStub = createStub({
      closeSession: async () => {
        throw new Error('method not found: session/close');
      },
    });
    const eofDone = closeProbeConnection(eofStub.conn, { sessionId: 's-eof', log: () => {} });
    await flush();
    t.mock.timers.tick(1_499);
    await flush();
    assert.deepEqual(eofStub.calls, [['closeSession', 's-eof', 1_500], ['endInput']]);
    t.mock.timers.tick(1);
    await flush();
    assert.deepEqual(eofStub.calls, [['closeSession', 's-eof', 1_500], ['endInput'], ['kill']]);
    eofStub.resolveExit();
    await eofDone;

    // 3. Unresponsive exit after kill() -> hard 2500ms cap logs warning without mutating waitForExit().
    const capLogs = [];
    const capStub = createStub({ pid: 9001 });
    let exitSettled = false;
    void capStub.conn.waitForExit().then(() => {
      exitSettled = true;
    });
    let doneSettled = false;
    const capDone = closeProbeConnection(capStub.conn, {
      force: true,
      log: (msg, data) => capLogs.push({ msg, data }),
    }).then(() => {
      doneSettled = true;
    });
    await flush();
    assert.deepEqual(capStub.calls, [['kill']]);
    t.mock.timers.tick(2_499);
    await flush();
    assert.equal(doneSettled, false);
    t.mock.timers.tick(1);
    await flush();
    await capDone;
    assert.equal(doneSettled, true);
    assert.deepEqual(capLogs, [{ msg: 'probe-close-timeout', data: { pid: 9001, timeoutMs: 2_500 } }]);
    assert.equal(exitSettled, false, 'hard cap must not forge completion of shared waitForExit()');
    capStub.resolveExit();
    await flush();
    assert.equal(exitSettled, true);
  } finally {
    t.mock.timers.reset();
  }
});

test('probeAcpAuth and probeAcpCatalog handle pre-abort, mid-flight abort with POSIX same-group sweep, and cleanup abort', { timeout: 15_000 }, async () => {
  // 1. Pre-aborted signal rejects without spawning.
  await withProbeFixture('pibot-probe-preabort-', {}, async ({ profile, logFile }) => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => probeAcpAuth(profile, { signal: ac.signal }), /aborted/i);
    await assert.rejects(() => probeAcpCatalog(profile, { signal: ac.signal }), /aborted/i);
    assert.equal(fs.existsSync(logFile), false);
  });

  // 2. Mid-flight abort kills leader; on POSIX, leader exit immediately sweeps SIGTERM-ignoring same-group grandchild.
  await withProbeFixture(
    'pibot-probe-midabort-',
    { newSessionAction: 'hang', ignoreStdinEnd: true, spawnSameGroupGrandchild: true },
    async ({ profile, logFile }) => {
      const ac = new AbortController();
      const pending = probeAcpAuth(profile, { signal: ac.signal });
      pending.catch(() => {});

      await waitUntil(
        () => readEvents(logFile).some((e) => e.event === 'rpc' && e.method === 'session/new'),
        { timeoutMs: 5_000, label: 'session/new sent' },
      );
      ac.abort();

      await assert.rejects(() => pending);
      const events = readEvents(logFile);
      const start = events.find((e) => e.event === 'start');
      assert.ok(start);
      assert.equal(isPidAlive(start.pid), false);
      if (process.platform !== 'win32') {
        const gc = events.find((e) => e.event === 'grandchild');
        assert.ok(gc?.pid);
        await waitUntil(() => !isPidAlive(gc.pid), { timeoutMs: 2_000, label: 'same-group grandchild exit' });
      }
    },
  );

  // 3. Abort during hung session/close interrupts cleanup via kill() without masking resolved catalog result.
  await withProbeFixture(
    'pibot-probe-closeabort-',
    {
      sessionId: 'cat-close-abort',
      configOptions: [{ ...CATALOG_CONFIG[0], options: [CATALOG_CONFIG[0].options[0]] }],
      closeSessionAction: 'hang',
      ignoreStdinEnd: true,
    },
    async ({ profile, logFile }) => {
      const ac = new AbortController();
      const pending = probeAcpCatalog(profile, { signal: ac.signal });
      pending.catch(() => {});

      await waitUntil(
        () => readEvents(logFile).some((e) => e.event === 'rpc' && e.method === 'session/close'),
        { timeoutMs: 5_000, label: 'session/close sent' },
      );
      ac.abort();

      const models = await pending;
      assert.deepEqual(models.map((m) => m.id), ['gemini-4-neon']);
      const events = readEvents(logFile);
      const start = events.find((e) => e.event === 'start');
      assert.ok(start);
      assert.equal(events.some((e) => e.event === 'stdin_end'), false);
      assert.equal(isPidAlive(start.pid), false);
    },
  );
});

test('smokeTestCliBinary keeps --process-per-session for real chat startup parity and cleans up on success and abort', { timeout: 15_000 }, async () => {
  const expectedVersion = parseCliVersion(process.version);
  assert.ok(expectedVersion, 'expected valid Node semver for mock CLI version check');

  const withStage = async (config, fn) => {
    const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-smoke-'));
    const probeProfile = resolveProfile({
      dataRoot: path.join(stageDir, 'probe'),
      bin: process.execPath,
      geminiHome: path.join(stageDir, 'probe', 'antigravity', 'gemini'),
    });
    const logFile = installFakeAcpWorkspace(probeProfile.workspaceDir, config);
    try {
      await fn({ stageDir, probeProfile, logFile });
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  };

  // 1. Success path retains --process-per-session and exits cleanly on stdin EOF.
  await withStage({}, async ({ stageDir, probeProfile, logFile }) => {
    await smokeTestCliBinary(process.execPath, expectedVersion, stageDir);
    assertCleanGracefulProbe(readEvents(logFile), probeProfile, ['initialize'], {
      processPerSession: true,
    });
  });

  // 2. Mid-initialize abort forcefully terminates the smoke child.
  await withStage({ initAction: 'hang', ignoreStdinEnd: true }, async ({ stageDir, logFile }) => {
    const ac = new AbortController();
    const pending = smokeTestCliBinary(process.execPath, expectedVersion, stageDir, { signal: ac.signal });
    pending.catch(() => {});

    await waitUntil(
      () => readEvents(logFile).some((e) => e.event === 'rpc' && e.method === 'initialize'),
      { timeoutMs: 5_000, label: 'smoke initialize sent' },
    );
    ac.abort();

    await assert.rejects(() => pending);
    const start = readEvents(logFile).find((e) => e.event === 'start');
    assert.ok(start);
    assert.equal(isPidAlive(start.pid), false);
  });
});
