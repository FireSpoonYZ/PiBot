import assert from 'node:assert/strict';
import test from 'node:test';
import * as shared from '../src/hub/chatPending.ts';

function createMemoryStorage(options = {}) {
  const data = new Map(Object.entries(options.initial ?? {}));
  return {
    data,
    getItem(key) {
      if (options.onGet) return options.onGet(key, data);
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      if (options.onSet) {
        options.onSet(key, String(value), data);
        return;
      }
      data.set(key, String(value));
    },
    removeItem(key) {
      if (options.onRemove) {
        options.onRemove(key, data);
        return;
      }
      data.delete(key);
    },
  };
}

function remoteBot(profileId, deviceId, botId, generation = 1, kind = 'relay') {
  return {
    key: `remote:${profileId}:${deviceId}:${botId}`,
    hostKind: 'remote',
    deviceId,
    botId,
    remoteIdentity: { profileId, targetDeviceId: deviceId, generation, kind },
  };
}

function localBot(deviceId, botId) {
  return {
    key: `local:local:${botId}`,
    hostKind: 'local',
    deviceId,
    botId,
  };
}

test('canUpdateRemoteRequest fences replacements and late results after a Host receipt', () => {
  const pending = { botKey: 'remote:p:d:b', scopeKey: 'scope', requestId: 'original' };
  const receipt = { requestId: pending.requestId, botId: 'b', status: 'placed', submissionId: 1 };
  const canUpdate = (entry, update) => shared.canUpdateRemoteRequest(entry, pending.scopeKey, pending.botKey, pending.requestId, update);
  for (const disposition of ['not-sent', 'queued', 'unconfirmed', 'rejected', 'accepted']) {
    const update = { disposition, receipt: null };
    assert.equal(canUpdate({ pending }, update), true);
    assert.equal(canUpdate({ pending, receipt }, update), false);
  }
  const accepted = { disposition: 'accepted', receipt: { ...receipt, status: 'done' } };
  assert.equal(canUpdate({ pending, receipt }, accepted), true);
  for (const field of ['requestId', 'botKey', 'scopeKey']) {
    assert.equal(canUpdate({ pending: { ...pending, [field]: 'other' } }, accepted), false);
  }
});

test('chat pending slots separate profiles and local hosts without coupling to connection generation or changing chatStorageKey', async t => {
  const {
    chatStorageKey,
    chatPendingOwnerKey,
    chatPendingSlotKey,
    readChatPending,
    writeChatPending,
    removeChatPending,
  } = shared;

  const scopeKey = chatStorageKey('https://center.example', 'dev-1', 'bot-1');
  assert.equal(scopeKey, 'bot-chat-v1:["https://center.example","dev-1","bot-1"]');

  const botAGen1 = remoteBot('profile-a', 'dev-1', 'bot-1', 1, 'relay');
  const botAGen9 = remoteBot('profile-a', 'dev-1', 'bot-1', 9, 'local');
  const botB = remoteBot('profile-b', 'dev-1', 'bot-1', 2, 'relay');
  const local = localBot('dev-1', 'bot-1');
  const unprovenRemote = { key: 'remote:profile-a:dev-1:bot-1', hostKind: 'remote', deviceId: 'dev-1', botId: 'bot-1' };
  const mismatchedRemote = {
    key: 'remote:profile-b:dev-1:bot-1',
    hostKind: 'remote',
    deviceId: 'dev-1',
    botId: 'bot-1',
    remoteIdentity: { profileId: 'profile-a', targetDeviceId: 'dev-1', generation: 1, kind: 'relay' },
  };

  assert.equal(chatPendingOwnerKey(botAGen1), 'remote:profile-a:dev-1:bot-1');
  assert.equal(chatPendingOwnerKey(botAGen9), chatPendingOwnerKey(botAGen1));
  assert.equal(chatPendingSlotKey(scopeKey, chatPendingOwnerKey(botAGen1)), chatPendingSlotKey(scopeKey, chatPendingOwnerKey(botAGen9)));
  assert.notEqual(chatPendingOwnerKey(botAGen1), chatPendingOwnerKey(botB));
  assert.notEqual(chatPendingOwnerKey(botAGen1), chatPendingOwnerKey(local));
  assert.equal(chatPendingOwnerKey(unprovenRemote), '');
  assert.equal(chatPendingOwnerKey(mismatchedRemote), '');

  const storage = createMemoryStorage();
  const frozenA = {
    pending: {
      botKey: botAGen1.key,
      scopeKey,
      requestId: 'req-a-1',
      text: 'frozen from profile A',
      bodyParts: [{ type: 'text', text: 'frozen from profile A' }],
      attachments: ['att-a-1'],
      delivery: 'steer',
      pendingId: 'outbox-a-1',
      afterEntryId: 12,
      phase: 'sending',
    },
  };
  assert.equal(writeChatPending(frozenA, botAGen1, storage), true);
  assert.equal(writeChatPending(frozenA, botB, storage), false);
  assert.equal(writeChatPending(frozenA, unprovenRemote, storage), false);

  // Profile B sees nothing, and writing/removing its own pending never touches Profile A.
  assert.equal(readChatPending(scopeKey, botB, storage), undefined);
  assert.equal(readChatPending(scopeKey, local, storage), undefined);
  assert.equal(readChatPending(scopeKey, unprovenRemote, storage), undefined);

  const entryB = {
    pending: {
      botKey: botB.key,
      scopeKey,
      requestId: 'req-b-1',
      text: 'message from profile B',
      afterEntryId: 12,
      phase: 'sending',
    },
  };
  assert.equal(writeChatPending(entryB, botB, storage), true);
  removeChatPending(scopeKey, botB, 'req-a-1', storage);
  removeChatPending(scopeKey, botB, 'req-b-1', storage);
  assert.equal(readChatPending(scopeKey, botB, storage), undefined);

  // Switching back to Profile A (or cold restarting with a new generation) recovers A's original frozen input.
  const restoredA = readChatPending(scopeKey, botAGen9, storage);
  assert.ok(restoredA);
  assert.equal(restoredA.pending.botKey, 'remote:profile-a:dev-1:bot-1');
  assert.equal(restoredA.pending.requestId, 'req-a-1');
  assert.equal(restoredA.pending.text, 'frozen from profile A');
  assert.deepEqual(restoredA.pending.attachments, ['att-a-1']);
  assert.equal(restoredA.pending.delivery, 'steer');
  assert.equal(restoredA.pending.pendingId, 'outbox-a-1');
  assert.equal(restoredA.pending.phase, 'recovering');
});

test('legacy :pending is adopted only for same scope + proven owner (including old remote key and local) and never claimed by strangers', async t => {
  const {
    chatStorageKey,
    chatPendingOwnerKey,
    chatPendingSlotKey,
    readChatPending,
    writeChatPending,
    removeChatPending,
  } = shared;

  const scopeKey = chatStorageKey('https://center.example', 'dev-1', 'bot-1');
  const legacyKey = `${scopeKey}:pending`;
  const botA = remoteBot('profile-a', 'dev-1', 'bot-1', 3);
  const botB = remoteBot('profile-b', 'dev-1', 'bot-1', 4);
  const local = localBot('dev-1', 'bot-1');
  const slotA = chatPendingSlotKey(scopeKey, chatPendingOwnerKey(botA));
  const slotLocal = chatPendingSlotKey(scopeKey, chatPendingOwnerKey(local));

  // 1) Old same-profile remote botKey (without deviceId) + legacy draft field.
  const oldProfileARaw = JSON.stringify({
    pending: {
      botKey: 'remote:profile-a:bot-1',
      scopeKey,
      requestId: 'req-legacy-a',
      text: 'legacy frozen A',
      draft: 'stale-draft',
      afterEntryId: 5,
      phase: 'sending',
    },
  });
  const storage = createMemoryStorage({ initial: { [legacyKey]: oldProfileARaw } });

  // Profile B and local cannot view, claim, overwrite, or delete Profile A's legacy entry.
  assert.equal(readChatPending(scopeKey, botB, storage), undefined);
  assert.equal(readChatPending(scopeKey, local, storage), undefined);
  assert.equal(storage.data.get(legacyKey), oldProfileARaw);

  assert.equal(
    writeChatPending({
      pending: { botKey: botB.key, scopeKey, requestId: 'req-b-own', text: 'B msg', afterEntryId: 5, phase: 'sending' },
    }, botB, storage),
    true,
  );
  removeChatPending(scopeKey, botB, 'req-legacy-a', storage);
  removeChatPending(scopeKey, botB, 'req-b-own', storage);
  assert.equal(storage.data.get(legacyKey), oldProfileARaw);

  // Profile A adopts & migrates it, upgrading botKey and removing legacyKey only after verified write.
  const migratedA = readChatPending(scopeKey, botA, storage);
  assert.ok(migratedA);
  assert.equal(migratedA.pending.botKey, botA.key);
  assert.equal(migratedA.pending.requestId, 'req-legacy-a');
  assert.equal(migratedA.pending.text, 'legacy frozen A');
  assert.equal(migratedA.pending.phase, 'recovering');
  assert.equal('draft' in migratedA.pending, false);
  assert.ok(storage.data.has(slotA));
  assert.equal(storage.data.has(legacyKey), false);

  // 2) Legacy local/native entry is ignored by remote profiles and migrated for the local bot.
  const legacyLocalRaw = JSON.stringify({
    pending: {
      botKey: 'local:local:bot-1',
      scopeKey,
      requestId: 'req-local-legacy',
      text: 'local frozen',
      afterEntryId: 9,
      phase: 'sending',
    },
  });
  const localStorage = createMemoryStorage({ initial: { [legacyKey]: legacyLocalRaw } });
  assert.equal(readChatPending(scopeKey, botA, localStorage), undefined);
  assert.equal(readChatPending(scopeKey, botB, localStorage), undefined);
  assert.equal(localStorage.data.get(legacyKey), legacyLocalRaw);

  const migratedLocal = readChatPending(scopeKey, local, localStorage);
  assert.ok(migratedLocal);
  assert.equal(migratedLocal.pending.botKey, local.key);
  assert.equal(migratedLocal.pending.requestId, 'req-local-legacy');
  assert.ok(localStorage.data.has(slotLocal));
  assert.equal(localStorage.data.has(legacyKey), false);

  // 3) Stranger / insufficient-evidence entries are never shown, claimed, or deleted.
  const strangerPayloads = [
    JSON.stringify({ pending: { scopeKey, requestId: 'req-no-owner', text: 'x', afterEntryId: 1, phase: 'recovering' } }),
    JSON.stringify({ pending: { botKey: '', scopeKey, requestId: 'req-empty-owner', text: 'x', afterEntryId: 1, phase: 'recovering' } }),
    JSON.stringify({ pending: { botKey: 'remote:profile-c:dev-1:bot-1', scopeKey, requestId: 'req-c', text: 'x', afterEntryId: 1, phase: 'recovering' } }),
    JSON.stringify({ pending: { botKey: 'remote:profile-a:dev-2:bot-1', scopeKey, requestId: 'req-other-dev', text: 'x', afterEntryId: 1, phase: 'recovering' } }),
    JSON.stringify({ pending: { botKey: botA.key, scopeKey: chatStorageKey('https://other.example', 'dev-1', 'bot-1'), requestId: 'req-other-scope', text: 'x', afterEntryId: 1, phase: 'recovering' } }),
    '{not-json',
  ];
  for (const raw of strangerPayloads) {
    const s = createMemoryStorage({ initial: { [legacyKey]: raw } });
    assert.equal(readChatPending(scopeKey, botA, s), undefined);
    assert.equal(readChatPending(scopeKey, botB, s), undefined);
    assert.equal(readChatPending(scopeKey, local, s), undefined);
    assert.equal(s.data.get(legacyKey), raw);
  }
});

test('migration and write failures preserve the sole legacy :pending copy until the scoped slot is verified persisted', async t => {
  const {
    chatStorageKey,
    chatPendingOwnerKey,
    chatPendingSlotKey,
    readChatPending,
    writeChatPending,
    removeChatPending,
  } = shared;

  const scopeKey = chatStorageKey('https://center.example', 'dev-1', 'bot-1');
  const legacyKey = `${scopeKey}:pending`;
  const botA = remoteBot('profile-a', 'dev-1', 'bot-1', 1);
  const botB = remoteBot('profile-b', 'dev-1', 'bot-1', 1);
  const slotA = chatPendingSlotKey(scopeKey, chatPendingOwnerKey(botA));
  const legacyRaw = JSON.stringify({
    pending: {
      botKey: 'remote:profile-a:bot-1',
      scopeKey,
      requestId: 'req-sole',
      text: 'do not lose me',
      afterEntryId: 3,
      phase: 'recovering',
    },
  });

  // 1) setItem throws QuotaExceededError -> legacyKey must remain intact as the sole copy.
  let failWrites = true;
  const quotaStorage = createMemoryStorage({
    initial: { [legacyKey]: legacyRaw },
    onSet(key, value, data) {
      if (failWrites) throw new Error('QuotaExceededError');
      data.set(key, value);
    },
  });
  const firstRead = readChatPending(scopeKey, botA, quotaStorage);
  assert.ok(firstRead);
  assert.equal(firstRead.pending.requestId, 'req-sole');
  assert.equal(quotaStorage.data.has(slotA), false);
  assert.equal(quotaStorage.data.get(legacyKey), legacyRaw);

  // Failed writeChatPending also returns false without deleting legacyKey.
  assert.equal(writeChatPending(firstRead, botA, quotaStorage), false);
  assert.equal(quotaStorage.data.get(legacyKey), legacyRaw);

  // Another profile cannot remove Profile A's sole legacy copy even with the same requestId.
  removeChatPending(scopeKey, botB, 'req-sole', quotaStorage);
  assert.equal(quotaStorage.data.get(legacyKey), legacyRaw);

  // Profile A removing a non-matching requestId also preserves it.
  removeChatPending(scopeKey, botA, 'req-other', quotaStorage);
  assert.equal(quotaStorage.data.get(legacyKey), legacyRaw);

  // Once storage recovers, a fresh cold read migrates and then removes legacyKey.
  failWrites = false;
  const recoveredRead = readChatPending(scopeKey, botA, quotaStorage);
  assert.ok(recoveredRead);
  assert.equal(recoveredRead.pending.requestId, 'req-sole');
  assert.ok(quotaStorage.data.has(slotA));
  assert.equal(quotaStorage.data.has(legacyKey), false);

  // 2) Silent-drop setItem (write accepted without throwing, but read-back missing) -> must NOT delete legacyKey.
  const silentDropStorage = createMemoryStorage({
    initial: { [legacyKey]: legacyRaw },
    onSet() {
      // Drop write silently.
    },
  });
  const silentRead = readChatPending(scopeKey, botA, silentDropStorage);
  assert.ok(silentRead);
  assert.equal(silentRead.pending.requestId, 'req-sole');
  assert.equal(silentDropStorage.data.get(legacyKey), legacyRaw);

  // If Profile A confirms and clears while migration never persisted slotA, removeChatPending cleans legacyKey.
  removeChatPending(scopeKey, botA, 'req-sole', silentDropStorage);
  assert.equal(silentDropStorage.data.has(legacyKey), false);

  // 3) removeItem fails during migration -> slotA is kept, and a later read cleans up legacyKey once removeItem works.
  let failLegacyRemove = true;
  const removeFailStorage = createMemoryStorage({
    initial: { [legacyKey]: legacyRaw },
    onRemove(key, data) {
      if (failLegacyRemove && key === legacyKey) throw new Error('remove failed');
      data.delete(key);
    },
  });
  const afterPartial = readChatPending(scopeKey, botA, removeFailStorage);
  assert.ok(afterPartial);
  assert.ok(removeFailStorage.data.has(slotA));
  assert.equal(removeFailStorage.data.get(legacyKey), legacyRaw);

  failLegacyRemove = false;
  assert.equal(readChatPending(scopeKey, botB, removeFailStorage), undefined);
  assert.equal(removeFailStorage.data.get(legacyKey), legacyRaw);
  const afterCleanup = readChatPending(scopeKey, botA, removeFailStorage);
  assert.ok(afterCleanup);
  assert.equal(afterCleanup.pending.requestId, 'req-sole');
  assert.equal(removeFailStorage.data.has(legacyKey), false);
});
