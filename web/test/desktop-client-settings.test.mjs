import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDesktopClient } from '../../host-core/desktop-client.js';

test('settings_set remains known and respects parameter, Center and closed-client errors', async () => {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'pibot-desktop-settings-'));
  const client = openDesktopClient({ dataRoot, persistCenterCredentials: false });
  try {
    await assert.rejects(client.request('settings_set', null), {
      code: 'INVALID_ARGUMENT', outcome: 'not-sent', message: 'settings_set params must be a plain object',
    });
    await assert.rejects(client.request('settings_set'), {
      code: 'NOT_CONNECTED', outcome: 'not-sent', message: 'center is disconnected',
    });
    await client.close();
    await assert.rejects(client.request('settings_set', null), {
      code: 'NOT_CONNECTED', outcome: 'not-sent', message: 'desktop client is closed',
    });
  } finally {
    await client.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
