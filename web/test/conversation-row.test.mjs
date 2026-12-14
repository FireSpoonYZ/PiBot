import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const vite = await createServer({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  configFile: false,
  server: { middlewareMode: true, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
  esbuild: { jsx: 'automatic' },
});
test.after(() => vite.close());

const { ConversationRow } = await vite.ssrLoadModule('/web/src/gbot-ui/ConversationRow.tsx');

function renderRow(props) {
  return renderToStaticMarkup(
    createElement(ConversationRow, {
      title: 'K90主助手',
      avatar: createElement('span', { className: 'avatar-stub' }),
      onOpen: () => {},
      ...props,
    }),
  );
}

test('ConversationRow omits pin icon next to pinned title and hides device label from summary', () => {
  const html = renderRow({
    pinned: true,
    deviceLabel: 'Redmi K90 Pro Max',
    preview: '向导已就绪',
    groupLabel: '主 Bot',
    onOpenMenu: () => {},
  });

  const head = html.match(/<span class="gbot-conversation-row__head">[\s\S]*?<\/span><span class="gbot-conversation-row__summary">/)?.[0] ?? '';
  assert.ok(head.length > 0, 'expected head before summary');
  assert.doesNotMatch(head, /<svg\b/);
  assert.match(html, /data-pinned="true"/);

  const summary = html.match(/<span class="gbot-conversation-row__summary">[\s\S]*?<\/span><\/span><\/button>/)?.[0] ?? '';
  assert.ok(summary.length > 0, 'expected summary markup');
  assert.doesNotMatch(summary, /gbot-conversation-row__device/);
  assert.doesNotMatch(summary, /Redmi K90 Pro Max/);
  assert.match(summary, /<span class="gbot-conversation-row__preview">向导已就绪<\/span>/);

  // Accessible metadata retains pin state and device identity.
  assert.match(html, /hidden="">[^<]*已置顶[^<]*Redmi K90 Pro Max/);
  assert.match(html, /aria-label="K90主助手 · Redmi K90 Pro Max 的会话操作"/);
});

test('ConversationRow falls back to groupLabel when preview is empty and separates status from preview', () => {
  const noPreviewHtml = renderRow({
    title: 'maco主助手',
    deviceLabel: 'maco',
    groupLabel: '主 Bot',
  });
  const noPreviewSummary = noPreviewHtml.match(/<span class="gbot-conversation-row__summary">[\s\S]*?<\/span><\/span><\/button>/)?.[0] ?? '';
  assert.doesNotMatch(noPreviewSummary, /maco/);
  assert.match(noPreviewSummary, /<span class="gbot-conversation-row__preview">主 Bot<\/span>/);

  const offlineHtml = renderRow({
    title: '打卡小助手',
    deviceLabel: 'Redmi K90 Pro Max',
    preview: '早班打卡',
    offline: true,
    connectionLabel: '离线',
  });
  const offlineSummary = offlineHtml.match(/<span class="gbot-conversation-row__summary">[\s\S]*?<\/span><\/span><\/button>/)?.[0] ?? '';
  assert.doesNotMatch(offlineSummary, /Redmi K90 Pro Max/);
  assert.match(
    offlineSummary,
    /<span class="gbot-conversation-row__status" title="离线">离线<\/span><span aria-hidden="true">·<\/span><span class="gbot-conversation-row__preview">早班打卡<\/span>/,
  );
});
