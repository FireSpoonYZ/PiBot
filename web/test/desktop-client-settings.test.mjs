import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDesktopClient } from '../../host-core/desktop-client.js';

test('pending_get validates exactly one local selector before requiring a pending profile', async () => {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'pibot-desktop-pending-'));
  const client = openDesktopClient({ dataRoot, persistCenterCredentials: false });
  try {
    const id = '458cae7c-f059-4f4e-98bf-3fdd08bcfe96';
    const key = { kind: 'primary', targetDeviceId: 'host', botId: 'bot', requestId: 'request' };
    for (const params of [
      {}, { id: 'bad' }, { id, key }, { id, key: undefined }, { id: undefined, key }, { key, extra: true },
      { key: null }, { key: { ...key, requestId: '' } }, { key: { ...key, messageId: 'mixed' } },
    ]) {
      await assert.rejects(client.request('pending_get', params), { code: 'INVALID_ARGUMENT', outcome: 'not-sent' });
    }
    for (const params of [{ id }, { key }, { key: { kind: 'room', targetDeviceId: 'host', scopeId: 'room', messageId: 'msg' } }]) {
      await assert.rejects(client.request('pending_get', params), {
        code: 'NOT_CONNECTED', outcome: 'not-sent', message: 'no connection profile has been configured for pending operations',
      });
    }
  } finally {
    await client.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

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
