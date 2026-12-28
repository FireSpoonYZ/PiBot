import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { probeAcpAuth } from '../../center-server/antigravity/auth.ts';
import { probeAcpCatalog } from '../../center-server/antigravity/catalog.ts';
import { parseCliVersion, smokeTestCliBinary } from '../../center-server/antigravity/cli-update.js';
import { AGENT_NAME, BRIDGE_ALLOW_RULE, resolveProfile } from '../../center-server/antigravity/profile.ts';
import { AcpConnection } from '../../center-server/antigravity/vendor/acp/connection.ts';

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

if (cfg.ignoreSigterm && process.platform !== 'win32') {
  process.on('SIGTERM', () => {
    log({ event: 'sigterm_ignored' });
  });
}

if (cfg.ignoreStdinEnd) {
  setInterval(() => {}, 60_000);
}

if (cfg.spawnGrandchild === 'same-group') {
  const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
    cwd: os.tmpdir(),
    stdio: 'ignore',
    detached: false,
    windowsHide: true,
  });
  log({ event: 'grandchild', pid: gc.pid });
} else if (cfg.spawnGrandchild === 'detached-stdio') {
  const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
    cwd: os.tmpdir(),
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: true,
    windowsHide: true,
  });
  gc.unref();
  log({ event: 'grandchild', pid: gc.pid });
}

process.on('exit', (code) => {
  log({ event: 'exit', code });
});

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  log({ event: 'rpc', method, params });

  if (method === 'initialize') {
    if (cfg.initAction === 'hang') return;
    if (cfg.initAction === 'error') {
      send({ id, error: { code: -32603, message: 'initialize boom' } });
      return;
    }
    send({ id, result: { agentInfo: { name: 'fake-agy', version: '1.5.25' } } });
    return;
  }

  if (method === 'session/new') {
    if (cfg.newSessionAction === 'hang') return;
    if (cfg.newSessionAction === 'unauthenticated') {
      send({ id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    if (cfg.newSessionAction === 'error') {
      send({ id, error: { code: -32603, message: 'session new boom' } });
      return;
    }
    send({
      id,
      result: {
        sessionId: cfg.sessionId || 'probe-sess-1',
        configOptions: cfg.configOptions || [],
      },
    });
    return;
  }

  if (method === 'session/set_config_option') {
    if (cfg.setConfigAction === 'hang') return;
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

  if (id !== undefined) {
    send({ id, result: {} });
  }
});

rl.on('close', () => {
  log({ event: 'stdin_end' });
});
`;

function installFakeAcpWorkspace(workspaceDir, config = {}) {
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
  fs.writeFileSync(path.join(workspaceDir, 'fake-acp-config.json'), JSON.stringify(config), 'utf8');
  fs.writeFileSync(path.join(workspaceDir, 'acp'), FAKE_ACP_SCRIPT, 'utf8');
  return {
    scriptPath: path.join(workspaceDir, 'acp'),
    logFile: path.join(workspaceDir, 'probe-log.jsonl'),
  };
}

function readEvents(logFile) {
  if (!fs.existsSync(logFile)) return [];
  const raw = fs.readFileSync(logFile, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function readEventsSafe(logFile) {
  try {
    return readEvents(logFile);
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

async function waitUntil(predicate, { timeoutMs = 5_000, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function killRecordedGrandchildren(logFile) {
  for (const entry of readEventsSafe(logFile)) {
    if (entry.event === 'grandchild' && Number.isInteger(entry.pid) && entry.pid > 0) {
      try {
        process.kill(entry.pid, 'SIGKILL');
      } catch {
        /* already exited */
      }
    }
  }
}

function assertIsolatedProfilePreserved(profile) {
  assert.equal(fs.existsSync(profile.agentPath), true);
  assert.match(fs.readFileSync(profile.agentPath, 'utf8'), new RegExp(`^name: ${AGENT_NAME}$`, 'm'));
  const settings = JSON.parse(fs.readFileSync(profile.settingsPath, 'utf8'));
  assert.ok(Array.isArray(settings.permissions?.allow));
  assert.ok(settings.permissions.allow.includes(BRIDGE_ALLOW_RULE));
}

function cleanupRoot(root) {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

test('probeAcpAuth omits --process-per-session, preserves isolated profile, and gracefully closes on auth success and -32000', { timeout: 15_000 }, async () => {
  // 1. Authenticated probe: session/close -> stdin EOF -> clean exit 0
  const rootOk = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-probe-auth-ok-'));
  try {
    const profile = resolveProfile({
      dataRoot: rootOk,
      bin: process.execPath,
      geminiHome: path.join(rootOk, 'antigravity', 'gemini'),
    });
    const { logFile } = installFakeAcpWorkspace(profile.workspaceDir, { sessionId: 'auth-probe-1' });

    const authenticated = await probeAcpAuth(profile);
    assert.equal(authenticated, true);
    assertIsolatedProfilePreserved(profile);

    const events = readEvents(logFile);
    const start = events.find((e) => e.event === 'start');
    assert.ok(start);
    assert.equal(start.script, 'acp');
    assert.deepEqual(start.argv, ['--agent', AGENT_NAME, '--gemini-dir', profile.geminiHome]);
    assert.equal(start.argv.includes('--process-per-session'), false);

    const rpcs = events.filter((e) => e.event === 'rpc');
    assert.deepEqual(rpcs.map((e) => e.method), ['initialize', 'session/new', 'session/close']);
    assert.deepEqual(rpcs[2].params, { sessionId: 'auth-probe-1' });
    assert.ok(events.some((e) => e.event === 'stdin_end'));
    assert.ok(events.some((e) => e.event === 'exit' && e.code === 0));
    assert.equal(isPidAlive(start.pid), false);
  } finally {
    cleanupRoot(rootOk);
  }

  // 2. Unauthenticated (-32000) probe: no session/close, still closes stdin cleanly -> exit 0
  const rootUnauth = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-probe-auth-unauth-'));
  try {
    const profile = resolveProfile({
      dataRoot: rootUnauth,
      bin: process.execPath,
      geminiHome: path.join(rootUnauth, 'antigravity', 'gemini'),
    });
    const { logFile } = installFakeAcpWorkspace(profile.workspaceDir, { newSessionAction: 'unauthenticated' });

    const authenticated = await probeAcpAuth(profile);
    assert.equal(authenticated, false);

    const events = readEvents(logFile);
    const start = events.find((e) => e.event === 'start');
    assert.ok(start);
    assert.deepEqual(start.argv, ['--agent', AGENT_NAME, '--gemini-dir', profile.geminiHome]);
    assert.deepEqual(events.filter((e) => e.event === 'rpc').map((e) => e.method), ['initialize', 'session/new']);
    assert.ok(events.some((e) => e.event === 'stdin_end'));
    assert.ok(events.some((e) => e.event === 'exit' && e.code === 0));
    assert.equal(isPidAlive(start.pid), false);
  } finally {
    cleanupRoot(rootUnauth);
  }
});

test('probeAcpCatalog omits --process-per-session, closes gracefully on success, and never masks probe errors on close failure', { timeout: 15_000 }, async () => {
  const initialConfig = [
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
  const proConfig = [
    {
      id: 'model',
      category: 'model',
      currentValue: 'gemini-4-pro',
      options: initialConfig[0].options,
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      currentValue: 'high',
      options: [{ value: 'low' }, { value: 'high' }],
    },
  ];

  // 1. Success path
  const rootOk = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-probe-cat-ok-'));
  try {
    const profile = resolveProfile({
      dataRoot: rootOk,
      bin: process.execPath,
      geminiHome: path.join(rootOk, 'antigravity', 'gemini'),
    });
    const { logFile } = installFakeAcpWorkspace(profile.workspaceDir, {
      sessionId: 'cat-probe-1',
      configOptions: initialConfig,
      perModelConfigOptions: { 'gemini-4-pro': proConfig },
    });

    const models = await probeAcpCatalog(profile);
    assert.deepEqual(models.map((m) => m.id), ['gemini-4-neon', 'gemini-4-pro']);
    assert.equal(models[0].thinkingLevelMap?.medium, 'medium');
    assert.equal(models[1].thinkingLevelMap?.medium, null);
    assert.equal(models[1].thinkingLevelMap?.high, 'high');
    assertIsolatedProfilePreserved(profile);

    const events = readEvents(logFile);
    const start = events.find((e) => e.event === 'start');
    assert.ok(start);
    assert.deepEqual(start.argv, ['--agent', AGENT_NAME, '--gemini-dir', profile.geminiHome]);
    assert.equal(start.argv.includes('--process-per-session'), false);

    const rpcs = events.filter((e) => e.event === 'rpc');
    assert.deepEqual(
      rpcs.map((e) => e.method),
      ['initialize', 'session/new', 'session/set_config_option', 'session/close'],
    );
    assert.deepEqual(rpcs[3].params, { sessionId: 'cat-probe-1' });
    assert.ok(events.some((e) => e.event === 'stdin_end'));
    assert.ok(events.some((e) => e.event === 'exit' && e.code === 0));
    assert.equal(isPidAlive(start.pid), false);
  } finally {
    cleanupRoot(rootOk);
  }

  // 2. Failure mid-probe + session/close unsupported (-32601): original error must not be masked
  const rootErr = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-probe-cat-err-'));
  try {
    const profile = resolveProfile({
      dataRoot: rootErr,
      bin: process.execPath,
      geminiHome: path.join(rootErr, 'antigravity', 'gemini'),
    });
    const { logFile } = installFakeAcpWorkspace(profile.workspaceDir, {
      sessionId: 'cat-fail-1',
      configOptions: initialConfig,
      setConfigAction: 'error',
      closeSessionAction: 'unsupported',
    });

    await assert.rejects(() => probeAcpCatalog(profile), /catalog backend boom/);

    const events = readEvents(logFile);
    const start = events.find((e) => e.event === 'start');
    assert.ok(start);
    const rpcs = events.filter((e) => e.event === 'rpc');
    assert.deepEqual(
      rpcs.map((e) => e.method),
      ['initialize', 'session/new', 'session/set_config_option', 'session/close'],
    );
    assert.deepEqual(rpcs[3].params, { sessionId: 'cat-fail-1' });
    assert.ok(events.some((e) => e.event === 'stdin_end'));
    assert.ok(events.some((e) => e.event === 'exit' && e.code === 0));
    assert.equal(isPidAlive(start.pid), false);
  } finally {
    cleanupRoot(rootErr);
  }
});

test('AcpConnection.close bounds hung session/close and stdin EOF, escalates to SIGKILL/process-group, and does not hang on inherited stdio grandchild', { timeout: 20_000 }, async () => {
  // 1. Hung session/close + ignored stdin EOF + ignored SIGTERM (POSIX) + same-group grandchild
  const rootHung = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-close-hung-'));
  const { scriptPath: hungScript, logFile: hungLog } = installFakeAcpWorkspace(rootHung, {
    sessionId: 'hung-sess',
    closeSessionAction: 'hang',
    ignoreStdinEnd: true,
    ignoreSigterm: true,
    spawnGrandchild: process.platform !== 'win32' ? 'same-group' : null,
  });
  const hungExits = [];
  const hungConn = new AcpConnection({
    cwd: rootHung,
    bin: process.execPath,
    binArgs: [hungScript],
    log: () => {},
    onExit: (info) => hungExits.push(info),
  });
  try {
    await hungConn.start();
    const { sessionId } = await hungConn.newSession(rootHung);
    const childPid = hungConn.pid;
    assert.ok(childPid);

    await hungConn.close({ sessionId, sessionCloseTimeoutMs: 120, gracefulExitTimeoutMs: 120 });
    assert.equal(hungExits.length, 1);
    assert.equal(isPidAlive(childPid), false);

    const events = readEvents(hungLog);
    assert.ok(events.some((e) => e.event === 'rpc' && e.method === 'session/close'));
    if (process.platform !== 'win32') {
      assert.ok(events.some((e) => e.event === 'sigterm_ignored'), 'expected SIGTERM trap before SIGKILL escalation');
      const gc = events.find((e) => e.event === 'grandchild');
      assert.ok(gc?.pid);
      await waitUntil(() => !isPidAlive(gc.pid), { timeoutMs: 2_000, label: 'process-group grandchild exit' });
    }
  } finally {
    hungConn.kill();
    await hungConn.waitForExit();
    killRecordedGrandchildren(hungLog);
    cleanupRoot(rootHung);
  }

  // 2. Responsive -32601 on session/close, but child ignores stdin EOF -> bounded grace timeout then kill
  const rootEof = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-close-eof-'));
  const { scriptPath: eofScript, logFile: eofLog } = installFakeAcpWorkspace(rootEof, {
    sessionId: 'eof-sess',
    closeSessionAction: 'unsupported',
    ignoreStdinEnd: true,
  });
  const eofConn = new AcpConnection({
    cwd: rootEof,
    bin: process.execPath,
    binArgs: [eofScript],
    log: () => {},
    onExit: () => {},
  });
  try {
    await eofConn.start();
    const { sessionId } = await eofConn.newSession(rootEof);
    const childPid = eofConn.pid;
    assert.ok(childPid);

    await eofConn.close({ sessionId, sessionCloseTimeoutMs: 250, gracefulExitTimeoutMs: 120 });
    assert.equal(isPidAlive(childPid), false);
    const events = readEvents(eofLog);
    assert.ok(events.some((e) => e.event === 'stdin_end'));
  } finally {
    eofConn.kill();
    await eofConn.waitForExit();
    cleanupRoot(rootEof);
  }

  // 3. Direct child exits cleanly while a detached grandchild holds inherited stdout/stderr open for 15s
  const rootPipe = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-close-pipe-'));
  const { scriptPath: pipeScript, logFile: pipeLog } = installFakeAcpWorkspace(rootPipe, {
    sessionId: 'pipe-sess',
    spawnGrandchild: 'detached-stdio',
  });
  const pipeExits = [];
  const pipeConn = new AcpConnection({
    cwd: rootPipe,
    bin: process.execPath,
    binArgs: [pipeScript],
    log: () => {},
    onExit: (info) => pipeExits.push(info),
  });
  try {
    await pipeConn.start();
    const { sessionId } = await pipeConn.newSession(rootPipe);
    const childPid = pipeConn.pid;
    assert.ok(childPid);

    const startedAt = performance.now();
    await pipeConn.close({ sessionId, sessionCloseTimeoutMs: 500, gracefulExitTimeoutMs: 500 });
    const elapsedMs = performance.now() - startedAt;

    assert.ok(elapsedMs < 8_000, `close() must not hang on grandchild inherited stdio (took ${Math.round(elapsedMs)}ms)`);
    assert.equal(pipeExits.length, 1);
    assert.equal(pipeExits[0].code, 0);
    assert.equal(pipeExits[0].signal, null);
    assert.equal(isPidAlive(childPid), false);
  } finally {
    pipeConn.kill();
    await pipeConn.waitForExit();
    killRecordedGrandchildren(pipeLog);
    cleanupRoot(rootPipe);
  }
});

test('probeAcpAuth and probeAcpCatalog handle pre-abort, mid-flight abort, cleanup abort, and default hung-close timeout reliably', { timeout: 20_000 }, async () => {
  // 1. Pre-aborted signals must reject without spawning
  const rootPre = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-probe-preabort-'));
  try {
    const profile = resolveProfile({
      dataRoot: rootPre,
      bin: process.execPath,
      geminiHome: path.join(rootPre, 'antigravity', 'gemini'),
    });
    const { logFile } = installFakeAcpWorkspace(profile.workspaceDir, {});
    const ac = new AbortController();
    ac.abort();

    await assert.rejects(() => probeAcpAuth(profile, { signal: ac.signal }), /aborted/i);
    await assert.rejects(() => probeAcpCatalog(profile, { signal: ac.signal }), /aborted/i);
    assert.equal(fs.existsSync(logFile), false);
  } finally {
    cleanupRoot(rootPre);
  }

  // 2. Mid-flight abort during hung session/new (with SIGTERM ignored on POSIX -> SIGKILL)
  const rootMid = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-probe-midabort-'));
  try {
    const profile = resolveProfile({
      dataRoot: rootMid,
      bin: process.execPath,
      geminiHome: path.join(rootMid, 'antigravity', 'gemini'),
    });
    const { logFile } = installFakeAcpWorkspace(profile.workspaceDir, {
      newSessionAction: 'hang',
      ignoreStdinEnd: true,
      ignoreSigterm: true,
    });
    const ac = new AbortController();
    const pending = probeAcpAuth(profile, { signal: ac.signal });
    pending.catch(() => {});

    await waitUntil(
      () => readEventsSafe(logFile).some((e) => e.event === 'rpc' && e.method === 'session/new'),
      { label: 'session/new sent' },
    );
    ac.abort();

    await assert.rejects(() => pending);
    const events = readEvents(logFile);
    const start = events.find((e) => e.event === 'start');
    assert.ok(start);
    assert.equal(isPidAlive(start.pid), false);
    if (process.platform !== 'win32') {
      assert.ok(events.some((e) => e.event === 'sigterm_ignored'));
    }
  } finally {
    cleanupRoot(rootMid);
  }

  // 3. Abort arriving during catalog cleanup interrupts hung session/close without masking result
  const rootCloseAbort = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-probe-closeabort-'));
  try {
    const profile = resolveProfile({
      dataRoot: rootCloseAbort,
      bin: process.execPath,
      geminiHome: path.join(rootCloseAbort, 'antigravity', 'gemini'),
    });
    const { logFile } = installFakeAcpWorkspace(profile.workspaceDir, {
      sessionId: 'cat-close-abort',
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'gemini-4-neon',
          options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
      ],
      closeSessionAction: 'hang',
      ignoreStdinEnd: true,
    });
    const ac = new AbortController();
    const pending = probeAcpCatalog(profile, { signal: ac.signal });
    pending.catch(() => {});

    await waitUntil(
      () => readEventsSafe(logFile).some((e) => e.event === 'rpc' && e.method === 'session/close'),
      { label: 'session/close sent' },
    );
    ac.abort();

    const models = await pending;
    assert.deepEqual(models.map((m) => m.id), ['gemini-4-neon']);
    const events = readEvents(logFile);
    const start = events.find((e) => e.event === 'start');
    assert.ok(start);
    assert.equal(events.some((e) => e.event === 'stdin_end'), false, 'abort during session/close should escalate directly to kill');
    assert.equal(isPidAlive(start.pid), false);
  } finally {
    cleanupRoot(rootCloseAbort);
  }

  // 4. Default probeAcpAuth bounded timeout recovers from hung session/close without abort
  const rootDefaultHung = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-probe-defaulthung-'));
  try {
    const profile = resolveProfile({
      dataRoot: rootDefaultHung,
      bin: process.execPath,
      geminiHome: path.join(rootDefaultHung, 'antigravity', 'gemini'),
    });
    const { logFile } = installFakeAcpWorkspace(profile.workspaceDir, {
      sessionId: 'auth-hung-close',
      closeSessionAction: 'hang',
      ignoreStdinEnd: true,
    });

    const authenticated = await probeAcpAuth(profile);
    assert.equal(authenticated, true);
    const events = readEvents(logFile);
    const start = events.find((e) => e.event === 'start');
    assert.ok(start);
    assert.ok(events.some((e) => e.event === 'rpc' && e.method === 'session/close' && e.params?.sessionId === 'auth-hung-close'));
    assert.equal(isPidAlive(start.pid), false);
  } finally {
    cleanupRoot(rootDefaultHung);
  }
});

test('smokeTestCliBinary keeps --process-per-session for real chat startup parity and cleans up on success and abort', { timeout: 15_000 }, async () => {
  const expectedVersion = parseCliVersion(process.version);
  assert.ok(expectedVersion, 'expected valid Node semver for mock CLI version check');

  // 1. Success path: retains --process-per-session and exits cleanly on stdin EOF
  const stageOk = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-smoke-ok-'));
  try {
    const probeRoot = path.join(stageOk, 'probe');
    const expectedProfile = resolveProfile({
      dataRoot: probeRoot,
      bin: process.execPath,
      geminiHome: path.join(probeRoot, 'antigravity', 'gemini'),
    });
    const { logFile } = installFakeAcpWorkspace(expectedProfile.workspaceDir, {});

    await smokeTestCliBinary(process.execPath, expectedVersion, stageOk);

    const events = readEvents(logFile);
    const start = events.find((e) => e.event === 'start');
    assert.ok(start);
    assert.equal(start.script, 'acp');
    assert.deepEqual(
      start.argv,
      ['--agent', AGENT_NAME, '--process-per-session', '--gemini-dir', expectedProfile.geminiHome],
    );
    assert.deepEqual(events.filter((e) => e.event === 'rpc').map((e) => e.method), ['initialize']);
    assert.ok(events.some((e) => e.event === 'stdin_end'));
    assert.ok(events.some((e) => e.event === 'exit' && e.code === 0));
    assert.equal(isPidAlive(start.pid), false);
  } finally {
    cleanupRoot(stageOk);
  }

  // 2. Abort mid-initialize: forcefully terminates direct child
  const stageAbort = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-smoke-abort-'));
  try {
    const probeRoot = path.join(stageAbort, 'probe');
    const expectedProfile = resolveProfile({
      dataRoot: probeRoot,
      bin: process.execPath,
      geminiHome: path.join(probeRoot, 'antigravity', 'gemini'),
    });
    const { logFile } = installFakeAcpWorkspace(expectedProfile.workspaceDir, {
      initAction: 'hang',
      ignoreStdinEnd: true,
    });
    const ac = new AbortController();
    const pending = smokeTestCliBinary(process.execPath, expectedVersion, stageAbort, { signal: ac.signal });
    pending.catch(() => {});

    await waitUntil(
      () => readEventsSafe(logFile).some((e) => e.event === 'rpc' && e.method === 'initialize'),
      { label: 'smoke initialize sent' },
    );
    ac.abort();

    await assert.rejects(() => pending);
    const events = readEvents(logFile);
    const start = events.find((e) => e.event === 'start');
    assert.ok(start);
    assert.equal(isPidAlive(start.pid), false);
  } finally {
    cleanupRoot(stageAbort);
  }
});
