import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeHindsightConfig, parseHindsightOptions } from '../../host-core/hindsight-config.js';

test('legacy Host Hindsight settings stay unresolved until parsed and reject plugin-only options', (t) => {
  const baseUrl = 'http://127.0.0.1:8888';
  const apiKeyEnv = 'PIBOT_TEST_LEGACY_HINDSIGHT_KEY';
  const previous = process.env[apiKeyEnv];
  t.after(() => {
    if (previous === undefined) delete process.env[apiKeyEnv];
    else process.env[apiKeyEnv] = previous;
  });
  const invalid = { name: 'HindsightClientError', code: 'INVALID_ARGUMENT' };
  assert.equal(normalizeHindsightConfig(undefined), undefined);
  assert.equal(parseHindsightOptions(undefined), null);
  assert.deepEqual(parseHindsightOptions({ baseUrl }), {
    baseUrl, apiKey: undefined, sharedMemory: false, timeoutMs: 30_000, reflectTimeoutMs: 120_000,
  });

  const options = { baseUrl: `${baseUrl}/`, apiKeyEnv };
  process.env[apiKeyEnv] = 'not header safe';
  assert.deepEqual(normalizeHindsightConfig(options), { baseUrl, apiKeyEnv, sharedMemory: false });
  assert.throws(() => parseHindsightOptions(options), {
    ...invalid, message: `hindsight apiKeyEnv ${apiKeyEnv} must resolve to a nonempty header-safe ASCII token`,
  });
  process.env[apiKeyEnv] = 'test-token';
  assert.deepEqual(parseHindsightOptions({ ...options, sharedMemory: true, timeoutMs: 500, reflectTimeoutMs: 900 }), {
    baseUrl, apiKey: 'test-token', sharedMemory: true, timeoutMs: 500, reflectTimeoutMs: 900,
  });
  assert.throws(() => parseHindsightOptions({ baseUrl, topic: 'example' }), {
    ...invalid, message: 'unknown hindsight option key: topic',
  });
});
