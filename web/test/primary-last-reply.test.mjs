import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openTestHostRuntime } from './helpers/antigravity-sync-harness.mjs';

test('primary lastReply follows history across clear and cannot be revived by a pre-reset receipt after restart', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'pibot-last-reply-'));
  let env;
  t.after(async () => {
    await env?.close();
    rmSync(rootDir, { recursive: true, force: true });
  });
  const open = () => openTestHostRuntime({
    rootDir,
    antigravityClient: {
      async *run() {
        yield { type: 'text_delta', delta: 'same preview' };
        yield { type: 'turn_done' };
      },
    },
  });
  env = await open();
  const { botId } = env.bot;
  const current = () => env.host.getBot(botId);
  const submit = async (requestId) => {
    await env.runtime.submit(botId, { requestId, text: requestId });
    const receipt = await env.waitForSubmission(botId, requestId);
    assert.equal(receipt.status, 'done');
    const page = await env.runtime.history(botId);
    const { lastPreview, lastReply } = current();
    assert.equal(lastPreview, 'same preview');
    assert.deepEqual(lastReply, {
      entryId: page.items.findLast((entry) => entry.kind === 'pi.assistant').id,
      lineage: page.historyLineage,
      clearedThroughEntryId: page.clearedThroughEntryId,
    });
    assert.equal(receipt.historyLineage, lastReply.lineage);
    assert.equal(receipt.answerEntryId, lastReply.entryId);
    return lastReply;
  };
  const first = await submit('first');
  const { clearedThroughEntryId } = await env.runtime.clearHistory(botId);
  assert.equal(current().lastPreview, null);
  assert.ok(!('lastReply' in current()));
  await env.close();
  env = await open();
  assert.equal((await env.runtime.getSubmission(botId, 'first')).status, 'done');
  assert.equal(current().lastPreview, null);
  assert.ok(!('lastReply' in current()));
  const second = await submit('second');
  assert.equal(second.lineage, first.lineage);
  assert.equal(second.clearedThroughEntryId, clearedThroughEntryId);
  assert.ok(second.entryId > clearedThroughEntryId && clearedThroughEntryId > first.entryId);
});
