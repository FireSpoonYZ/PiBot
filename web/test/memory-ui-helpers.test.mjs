import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MEMORY_PACKAGE_IDS,
  isMemoryPluginPackageId as isMemoryPluginPackageIdFromTypes,
} from '../src/memory/types.ts';
import {
  formatCrossBackendSwitchMessage,
  formatHindsightBaseUrlError,
  formatMemoryModeLabel,
  getCrossBackendSwitchNotice,
  isMemoryDraftDirty,
  isMemoryPluginPackageId,
  normalizeHindsightDraft,
  readHindsightProjectId,
  resolveEffectiveMemoryMode,
  validateHindsightBaseUrl,
} from '../src/memory/memoryHelpers.ts';
import { createMemoryClient } from '../src/memory/memoryClient.ts';

const enT = (_zh, en) => en;
const zhT = (zh, _en) => zh;

test('validateHindsightBaseUrl accepts https and loopback http, normalizing trailing slashes', () => {
  const validCases = [
    ['https://memory.example.com', 'https://memory.example.com'],
    ['https://memory.example.com/', 'https://memory.example.com'],
    ['  https://memory.example.com:8443/api/hindsight///  ', 'https://memory.example.com:8443/api/hindsight'],
    ['http://localhost:8888', 'http://localhost:8888'],
    ['http://LOCALHOST:8888/', 'http://localhost:8888'],
    ['http://127.0.0.1:8888/', 'http://127.0.0.1:8888'],
    ['http://[::1]:8888/v1/', 'http://[::1]:8888/v1'],
    ['http://[::1]', 'http://[::1]'],
  ];

  for (const [input, expected] of validCases) {
    const result = validateHindsightBaseUrl(input);
    assert.deepEqual(result, { ok: true, normalized: expected }, `expected valid URL for ${input}`);
  }
});

test('validateHindsightBaseUrl rejects empty, remote http, non-http(s), credentials, query, and fragment', () => {
  for (const empty of ['', '   ', '\t\n']) {
    assert.deepEqual(
      validateHindsightBaseUrl(empty),
      { ok: false, code: 'EMPTY' },
      `expected EMPTY for ${JSON.stringify(empty)}`,
    );
  }
  assert.deepEqual(validateHindsightBaseUrl(/** @type {any} */ (null)), { ok: false, code: 'EMPTY' });
  assert.deepEqual(validateHindsightBaseUrl(/** @type {any} */ (undefined)), { ok: false, code: 'EMPTY' });

  for (const remoteHttp of [
    'http://memory.example.com',
    'http://memory.example.com:8888',
    'http://192.168.1.10:8888',
    'http://10.0.0.5:8888',
    'http://0.0.0.0:8888',
    'http://internal-hindsight:8888',
    'http://localhost.evil.com:8888',
  ]) {
    assert.deepEqual(
      validateHindsightBaseUrl(remoteHttp),
      { ok: false, code: 'HTTPS_REQUIRED' },
      `expected HTTPS_REQUIRED for ${remoteHttp}`,
    );
  }

  for (const invalid of [
    'not-a-url',
    'localhost:8888',
    'ftp://localhost:8888',
    'ws://localhost:8888',
    'file:///tmp/hindsight',
    'https://user:pass@memory.example.com',
    'https://user@memory.example.com',
    'http://user:pass@localhost:8888',
    'https://memory.example.com?token=abc',
    'https://memory.example.com?',
    'https://memory.example.com#frag',
    'https://memory.example.com#',
    'http://127.0.0.1:8888/api?foo=bar',
    'http://127.0.0.1:8888/api#section',
  ]) {
    assert.deepEqual(
      validateHindsightBaseUrl(invalid),
      { ok: false, code: 'INVALID_URL' },
      `expected INVALID_URL for ${invalid}`,
    );
  }
});

test('formatHindsightBaseUrlError returns non-empty localized guidance for every error code', () => {
  for (const code of ['EMPTY', 'HTTPS_REQUIRED', 'INVALID_URL']) {
    const enMsg = formatHindsightBaseUrlError(code, enT);
    const zhMsg = formatHindsightBaseUrlError(code, zhT);
    assert.equal(typeof enMsg, 'string');
    assert.equal(typeof zhMsg, 'string');
    assert.ok(enMsg.length > 0, `expected non-empty en message for ${code}`);
    assert.ok(zhMsg.length > 0, `expected non-empty zh message for ${code}`);
    assert.notEqual(enMsg, zhMsg);
  }
});

test('resolveEffectiveMemoryMode resolves all 3x4 global x override combinations', () => {
  const modes = ['off', 'file', 'hindsight'];
  for (const globalMode of modes) {
    assert.equal(resolveEffectiveMemoryMode(globalMode, null), globalMode);
    for (const overrideMode of modes) {
      assert.equal(resolveEffectiveMemoryMode(globalMode, overrideMode), overrideMode);
    }
  }
});

test('getCrossBackendSwitchNotice & formatCrossBackendSwitchMessage trigger only between file and hindsight', () => {
  assert.equal(getCrossBackendSwitchNotice('file', 'hindsight'), true);
  assert.equal(getCrossBackendSwitchNotice('hindsight', 'file'), true);

  const nonCrossPairs = [
    ['off', 'off'],
    ['off', 'file'],
    ['off', 'hindsight'],
    ['file', 'off'],
    ['file', 'file'],
    ['hindsight', 'off'],
    ['hindsight', 'hindsight'],
  ];
  for (const [prev, next] of nonCrossPairs) {
    assert.equal(getCrossBackendSwitchNotice(prev, next), false, `expected false for ${prev} -> ${next}`);
    assert.equal(formatCrossBackendSwitchMessage(prev, next, enT), '');
    assert.equal(formatCrossBackendSwitchMessage(prev, next, zhT), '');
  }

  const f2hEn = formatCrossBackendSwitchMessage('file', 'hindsight', enT);
  const f2hZh = formatCrossBackendSwitchMessage('file', 'hindsight', zhT);
  const h2fEn = formatCrossBackendSwitchMessage('hindsight', 'file', enT);
  const h2fZh = formatCrossBackendSwitchMessage('hindsight', 'file', zhT);
  assert.match(f2hEn, /Hindsight/i);
  assert.match(f2hEn, /notes\.json/);
  assert.match(f2hZh, /Hindsight/);
  assert.match(h2fEn, /File Base/i);
  assert.match(h2fEn, /Hindsight/i);
  assert.match(h2fZh, /Hindsight/);
});

test('normalizeHindsightDraft strips blank/null/undefined/non-finite fields while preserving valid values', () => {
  assert.deepEqual(
    normalizeHindsightDraft({
      baseUrl: '  https://memory.example.com  ',
      apiKeyRef: '   ',
      projectId: '  proj-alpha  ',
      mode: 'read-write',
      agentUse: '',
      sharedMemory: false,
      timeoutMs: 15000,
      reflectTimeoutMs: Number.NaN,
      badInf: Number.POSITIVE_INFINITY,
      removed: null,
      omitted: undefined,
    }),
    {
      baseUrl: 'https://memory.example.com',
      projectId: 'proj-alpha',
      mode: 'read-write',
      sharedMemory: false,
      timeoutMs: 15000,
    },
  );

  assert.deepEqual(normalizeHindsightDraft({}), {});
  assert.deepEqual(normalizeHindsightDraft(/** @type {any} */ (null)), {});
  assert.deepEqual(normalizeHindsightDraft(/** @type {any} */ ([])), {});
});

test('isMemoryDraftDirty detects real changes and ignores empty/whitespace or key-order noise', () => {
  assert.equal(
    isMemoryDraftDirty(
      { mode: 'hindsight', hindsightConfig: { baseUrl: 'http://localhost:8888', projectId: 'p1', timeoutMs: 10000 } },
      { mode: 'hindsight', hindsightConfig: { timeoutMs: 10000, projectId: '  p1  ', baseUrl: ' http://localhost:8888 ', apiKeyRef: '   ', topic: undefined } },
    ),
    false,
  );

  assert.equal(
    isMemoryDraftDirty(
      { mode: 'off', hindsightConfig: {} },
      { mode: 'file', hindsightConfig: {} },
    ),
    true,
  );

  assert.equal(
    isMemoryDraftDirty(
      { mode: null, hindsightConfig: {} },
      { mode: 'file', hindsightConfig: {} },
    ),
    true,
  );

  assert.equal(
    isMemoryDraftDirty(
      { mode: 'hindsight', hindsightConfig: { baseUrl: 'http://localhost:8888' } },
      { mode: 'hindsight', hindsightConfig: { baseUrl: 'http://localhost:8888', sharedMemory: false } },
    ),
    true,
  );
});

test('formatMemoryModeLabel and readHindsightProjectId format labels and prefer projectId over legacy topic', () => {
  assert.equal(formatMemoryModeLabel('off', zhT), '关闭');
  assert.equal(formatMemoryModeLabel('file', zhT), '文件 Base');
  assert.equal(formatMemoryModeLabel('hindsight', zhT), 'Hindsight Base');
  assert.equal(formatMemoryModeLabel('off', enT), 'Off');
  assert.equal(formatMemoryModeLabel('file', enT), 'File Base');
  assert.equal(formatMemoryModeLabel('hindsight', enT), 'Hindsight Base');

  assert.equal(readHindsightProjectId({ projectId: ' new-proj ', topic: 'old-topic' }), 'new-proj');
  assert.equal(readHindsightProjectId({ projectId: '   ', topic: ' legacy-topic ' }), 'legacy-topic');
  assert.equal(readHindsightProjectId({ topic: 'only-topic' }), 'only-topic');
  assert.equal(readHindsightProjectId({}), '');
  assert.equal(readHindsightProjectId(null), '');
  assert.equal(readHindsightProjectId(undefined), '');
});

test('isMemoryPluginPackageId and MEMORY_PACKAGE_IDS match only built-in memory plugins', () => {
  assert.deepEqual(MEMORY_PACKAGE_IDS, {
    file: 'e-launcher.file-memory',
    hindsight: 'e-launcher.hindsight',
  });

  for (const fn of [isMemoryPluginPackageId, isMemoryPluginPackageIdFromTypes]) {
    assert.equal(fn('e-launcher.file-memory'), true);
    assert.equal(fn('e-launcher.hindsight'), true);
    assert.equal(fn('e-launcher.webfox'), false);
    assert.equal(fn('e-launcher.vault'), false);
    assert.equal(fn('e-launcher.tasks'), false);
    assert.equal(fn(''), false);
    assert.equal(fn(null), false);
    assert.equal(fn(undefined), false);
  }
});

test('createMemoryClient maps all 5 memory endpoints with URL-encoded deviceId and botId', async () => {
  const calls = [];
  const client = createMemoryClient(async (method, urlPath, body) => {
    calls.push({ method, path: urlPath, body });
    return { ok: true };
  });

  await client.getMemoryPolicy();
  await client.putMemoryPolicy({ expectedRevision: 0, mode: 'file' });
  await client.getBotMemoryPolicy('dev/1', 'bot alpha');
  await client.putBotMemoryPolicy('dev/1', 'bot alpha', { expectedRevision: 1, overrideMode: null });
  await client.probeHindsight({ baseUrl: 'http://127.0.0.1:8888', apiKeyRef: 'cred-hs' });

  assert.deepEqual(calls, [
    { method: 'GET', path: '/api/memory-policy', body: undefined },
    { method: 'PUT', path: '/api/memory-policy', body: { expectedRevision: 0, mode: 'file' } },
    { method: 'GET', path: '/api/devices/dev%2F1/bots/bot%20alpha/memory-policy', body: undefined },
    {
      method: 'PUT',
      path: '/api/devices/dev%2F1/bots/bot%20alpha/memory-policy',
      body: { expectedRevision: 1, overrideMode: null },
    },
    {
      method: 'POST',
      path: '/api/memory-policy/hindsight/probe',
      body: { baseUrl: 'http://127.0.0.1:8888', apiKeyRef: 'cred-hs' },
    },
  ]);
});
