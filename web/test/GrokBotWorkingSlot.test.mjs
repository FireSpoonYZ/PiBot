import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const vite = await createServer({
  root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false,
  server: { middlewareMode: true, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
  esbuild: { jsx: 'automatic' },
});
test.after(() => vite.close());
const { GrokBotWorkingSlot } = await vite.ssrLoadModule('/web/src/GrokBotAvatar.tsx');

// Keep the slot's hooks across render-phase updates without mounting the animation controller.
function renderSlot(first, last) {
  const startedAt = Date.now();
  function Probe() {
    const [busy, setBusy] = useState(true);
    if (busy && last) setBusy(false);
    return GrokBotWorkingSlot({
      botKey: 'probe', preset: {}, isBusy: busy, isStreaming: false, startedAt,
      activity: { phase: busy ? 'running' : 'idle' }, t: (_, en) => en,
      ...(busy ? first : last),
    });
  }
  return renderToStaticMarkup(createElement(Probe));
}

test('GrokBotWorkingSlot announces the action separately from the ticking timer', () => {
  const html = renderSlot({ activeToolName: 'read' });
  assert.match(html, /role="status">Reading<\/span><span[^>]*role="timer"/);
  assert.doesNotMatch(html, /aria-live="polite"|is-shimmering/);
  assert.match(renderSlot({ activeToolName: 'vault_unlock', t: zh => zh }), /正在等待解锁/);
  assert.match(renderSlot({ activeToolName: 'mcp__gmail__get_message' }), /gmail \/ get_message/);
});

test('GrokBotWorkingSlot reserves space without flashing Done except for substantial successes', () => {
  assert.match(renderSlot({}, {}), /is-idle[^>]*height:44px/);
  assert.equal(renderSlot({}, { reserveSlot: false }), '');
  assert.match(renderSlot({ toolCount: 3 }, {}), /data-grok-state="excited".*>Done</);
  assert.match(renderSlot({ startedAt: Date.now() - 21_000 }, {}), />Done</);
  const busy = { toolCount: 3 };
  for (const last of [{ hasError: true }, { isRecovering: true }, { activity: undefined }, { activity: { phase: 'failed' } }]) {
    assert.doesNotMatch(renderSlot(busy, last), /excited|>Done</);
  }
  assert.doesNotMatch(renderSlot({ ...busy, activity: { phase: 'stopping' } }, {}), /excited|>Done</);
  const stopped = renderSlot(busy, { activity: { phase: 'stopped', webhookStopPending: true } });
  assert.match(stopped, /Stopped locally, awaiting Center sync/);
  assert.doesNotMatch(stopped, /excited|>Done</);
});
