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

const { LanguageOverride } = await vite.ssrLoadModule('/web/src/ui.tsx');

function renderRow(props, language = 'zh') {
  const row = createElement(ConversationRow, {
    title: 'K90主助手',
    avatar: createElement('span', { className: 'avatar-stub' }),
    onOpen: () => {},
    ...props,
  });
  return renderToStaticMarkup(createElement(LanguageOverride, { value: language }, row));
}

test('ConversationRow keeps unread and device metadata accessible without cluttering the title or summary', () => {
  const props = {
    unread: true,
    deviceLabel: 'Redmi K90 Pro Max',
    preview: '向导已就绪',
    groupLabel: '主 Bot',
    onOpenMenu: () => {},
  };
  const html = renderRow(props);

  const head = html.match(/<span class="gbot-conversation-row__head">[\s\S]*?<\/span><span class="gbot-conversation-row__summary">/)?.[0] ?? '';
  assert.ok(head.length > 0, 'expected head before summary');
  assert.doesNotMatch(head, /<svg\b/);
  assert.match(html, /data-unread="true"/);
  assert.doesNotMatch(html, /data-pinned|已置顶/);

  const summary = html.match(/<span class="gbot-conversation-row__summary">[\s\S]*?<\/span><\/span><\/button>/)?.[0] ?? '';
  assert.ok(summary.length > 0, 'expected summary markup');
  assert.doesNotMatch(summary, /gbot-conversation-row__device/);
  assert.doesNotMatch(summary, /Redmi K90 Pro Max/);
  assert.match(summary, /<span class="gbot-conversation-row__preview">向导已就绪<\/span>/);

  assert.match(html, /hidden="">[^<]*未读[^<]*Redmi K90 Pro Max/);
  assert.match(html, /aria-label="K90主助手 · Redmi K90 Pro Max 的会话操作"/);
  const english = renderRow(props, 'en');
  assert.match(english, /hidden="">Unread, Redmi K90 Pro Max/);
  assert.match(english, /aria-label="Conversation actions for K90主助手 · Redmi K90 Pro Max"/);
});

test('grouped list and chat header exclude the local primary and archives, not a remote primary', async t => {
  const { useBotGroups } = await vite.ssrLoadModule('/web/src/gbot-ui/useBotGroups.ts');
  const { BotGroupList, BotGroupButton } = await vite.ssrLoadModule('/web/src/gbot-ui/BotGroupList.tsx');
  const primary = { deviceId: 'desk', botId: 'main', role: 'Local', isPrimary: true, createdAt: '' };
  const remote = { ...primary, deviceId: 'phone', role: 'Remote' };
  const archive = { ...primary, botId: 'old', role: 'Archive', isPrimary: false, archivedAt: '2026-01-01' };
  const bots = [primary, remote, archive];
  const rooms = [{ scope: { scope: { scopeId: 'team' } }, title: 'Team' }];
  // A promotion can happen on another client while this one is offline.
  const stored = JSON.stringify({
    groups: [
      { id: 'custom-1', name: 'Work', collapsed: false, keys: ['bot:desk:main', 'bot:phone:main'] },
      { id: 'ungrouped', name: '', collapsed: false, keys: [] },
      { id: 'inactive', name: '', collapsed: true, keys: [] },
    ],
    rooms: [], activity: { 'bot:desk:main': 1, 'bot:phone:main': 1 }, previous: {},
  });
  const storage = { getItem: key => key === 'pibot-bot-groups:v1:test|relay' ? stored : null };
  t.mock.getter(globalThis, 'localStorage', () => storage);
  function Probe() {
    const model = useBotGroups('test|relay', bots, 'desk', rooms, { pinnedKeys: ['bot:desk:main'] }, true);
    // Keep the local primary's synced slot intact for other devices while hiding it locally.
    assert.deepEqual(model.layout.groups[0].keys, ['bot:desk:main', 'bot:phone:main']);
    assert.equal(model.groupFor('bot:desk:main'), undefined);
    assert.equal(model.groupFor('bot:phone:main')?.id, 'custom-1');
    assert.equal(model.groupFor('bot:desk:old'), undefined);
    return createElement('div', null,
      createElement(BotGroupList, {
        model, bots, rooms, active: true, searching: false, unread: new Set(),
        renderBot: bot => bot.role, renderRoom: room => room.title,
      }),
      ...bots.map(bot => createElement(BotGroupButton, { model, bot, key: bot.role })),
    );
  }
  const html = renderToStaticMarkup(createElement(Probe));
  assert.deepEqual([...html.matchAll(/data-sort-key="([^"]+)"/g)].map(match => match[1]), ['bot:phone:main']);
  assert.equal(html.match(/class="bot-group-trigger"/g)?.length, 1);
  assert.match(html, /class="bot-group-name">Work</);
  assert.match(html, /class="bot-group-count">1</);
  assert.match(html, /data-flip-key="room:team">Team/);
  assert.doesNotMatch(html, />Local<|>Archive</);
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
