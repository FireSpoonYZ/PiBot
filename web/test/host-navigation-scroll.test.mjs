import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useStickToBottom } from '../src/layout/useStickToBottom.ts';

import {
  ROOT_SCREENS,
  createNavStack,
  currentNavEntry,
  isExitRootScreen,
  isRootScreen,
  navEntryToHash,
  parseHashToRootEntry,
  popNavEntry,
  previousNavEntry,
  pushNavEntry,
  replaceTopNavEntry,
  resetNavStack,
  resetNavStackChain,
  syncLocationHash,
} from '../src/hub/navigationLogic.ts';
import {
  getOverlayStackDepth,
  hasOpenOverlay,
  registerOverlayBackHandler,
} from '../src/components/ui/overlayStack.ts';
import { chatScrollMetrics, decideChatAutoScroll, hasIncomingChatContent } from '../src/hub/chatScrollLogic.ts';

test('4 root screens IA excludes pending and archived-bots from roots', () => {
  assert.deepEqual([...ROOT_SCREENS], ['hub', 'tasks', 'board', 'settings']);
  assert.equal(isRootScreen('hub'), true);
  assert.equal(isRootScreen('tasks'), true);
  assert.equal(isRootScreen('board'), true);
  assert.equal(isRootScreen('settings'), true);
  assert.equal(isRootScreen('pending'), false);
  assert.equal(isRootScreen('archived-bots'), false);
  assert.equal(isRootScreen('chat'), false);
});

test('navigation stack pushes LIFO subpages and pops cleanly until root hands off to native', () => {
  let stack = createNavStack('hub');
  stack = pushNavEntry(stack, { screen: 'chat', botKey: 'local:b1' });
  stack = pushNavEntry(stack, { screen: 'bot-profile', botKey: 'local:b1' });
  stack = pushNavEntry(stack, { screen: 'bot-soul', botKey: 'local:b1' });

  assert.equal(stack.length, 4);
  assert.equal(currentNavEntry(stack).screen, 'bot-soul');
  assert.equal(previousNavEntry(stack)?.screen, 'bot-profile');

  const p1 = popNavEntry(stack);
  assert.equal(p1.popped, true);
  assert.equal(p1.current.screen, 'bot-profile');

  const p2 = popNavEntry(p1.stack);
  assert.equal(p2.popped, true);
  assert.equal(p2.current.screen, 'chat');

  const p3 = popNavEntry(p2.stack);
  assert.equal(p3.popped, true);
  assert.equal(p3.current.screen, 'hub');

  // At root, pop returns popped: false so native Back handling takes over.
  const p4 = popNavEntry(p3.stack);
  assert.equal(p4.popped, false);
  assert.equal(p4.current.screen, 'hub');
});

test('navigation stack prevents bot-profile <-> settings-center-admin ping-pong cycle', () => {
  let stack = createNavStack('hub');
  stack = pushNavEntry(stack, { screen: 'chat', botKey: 'local:b1' });
  stack = pushNavEntry(stack, { screen: 'bot-profile', botKey: 'local:b1' });
  stack = pushNavEntry(stack, { screen: 'settings-center-admin' });
  // Navigating from center admin back to the same bot profile unwinds instead of cycling.
  stack = pushNavEntry(stack, { screen: 'bot-profile', botKey: 'local:b1' });

  assert.deepEqual(
    stack.map(entry => entry.screen),
    ['hub', 'chat', 'bot-profile'],
  );

  // Continuous back presses terminate cleanly at hub without looping.
  const visited = [currentNavEntry(stack).screen];
  let cur = stack;
  for (let i = 0; i < 10; i += 1) {
    const res = popNavEntry(cur);
    if (!res.popped) break;
    cur = res.stack;
    visited.push(res.current.screen);
  }
  assert.deepEqual(visited, ['bot-profile', 'chat', 'hub']);
});

test('navigation stack supports configuring a different Bot from center admin without cycling', () => {
  let stack = createNavStack('settings', { settingsPage: 'overview' });
  stack = pushNavEntry(stack, { screen: 'settings-center-admin' });
  stack = pushNavEntry(stack, { screen: 'bot-profile', botKey: 'remote:b2' });

  assert.deepEqual(
    stack.map(entry => entry.screen),
    ['settings', 'settings-center-admin', 'bot-profile'],
  );

  // Jumping back to center admin unwinds instead of adding a duplicate center-admin frame.
  stack = pushNavEntry(stack, { screen: 'settings-center-admin' });
  assert.deepEqual(
    stack.map(entry => entry.screen),
    ['settings', 'settings-center-admin'],
  );

  const popped = popNavEntry(stack);
  assert.equal(popped.popped, true);
  assert.equal(popped.current.screen, 'settings');
  assert.equal(popped.current.settingsPage, 'overview');
});

test('settings subpages push over overview and drawer resetTo clears deep stacks', () => {
  let stack = resetNavStack('settings', { settingsPage: 'overview' });
  stack = pushNavEntry(stack, { screen: 'settings', settingsPage: 'connection' });
  assert.equal(stack.length, 2);
  assert.equal(currentNavEntry(stack).settingsPage, 'connection');

  const backToOverview = popNavEntry(stack);
  assert.equal(backToOverview.popped, true);
  assert.equal(backToOverview.current.screen, 'settings');
  assert.equal(backToOverview.current.settingsPage, 'overview');

  // Drawer switch resets deep stack to new single root.
  stack = pushNavEntry(backToOverview.stack, { screen: 'archived-bots' });
  stack = pushNavEntry(stack, { screen: 'chat', botKey: 'local:old' });
  const switched = resetNavStack('board');
  assert.equal(switched.length, 1);
  assert.equal(currentNavEntry(switched).screen, 'board');
  assert.equal(popNavEntry(switched).popped, false);
});

test('replaceTopNavEntry replaces wizard screen so Back skips the creation form', () => {
  let stack = createNavStack('hub');
  stack = pushNavEntry(stack, { screen: 'bot-edit' });
  stack = replaceTopNavEntry(stack, { screen: 'chat', botKey: 'local:new' });

  assert.deepEqual(
    stack.map(entry => entry.screen),
    ['hub', 'chat'],
  );
  const res = popNavEntry(stack);
  assert.equal(res.popped, true);
  assert.equal(res.current.screen, 'hub');
});

test('hash mapping and syncLocationHash use replaceState without conflicting history pushes', () => {
  assert.equal(navEntryToHash({ screen: 'hub' }), '#/');
  assert.equal(navEntryToHash({ screen: 'tasks' }), '#/tasks');
  assert.equal(navEntryToHash({ screen: 'board' }), '#/board');
  assert.equal(navEntryToHash({ screen: 'settings', settingsPage: 'overview' }), '#/settings');
  assert.equal(navEntryToHash({ screen: 'settings', settingsPage: 'connection' }), '#/settings/connection');
  assert.equal(navEntryToHash({ screen: 'pending' }), '#/settings/pending');
  assert.equal(navEntryToHash({ screen: 'archived-bots' }), '#/settings/archived-bots');

  assert.deepEqual(parseHashToRootEntry('#/tasks'), { screen: 'tasks' });
  assert.deepEqual(parseHashToRootEntry('#/board'), { screen: 'board' });
  assert.deepEqual(parseHashToRootEntry('#/settings/connection'), { screen: 'settings', settingsPage: 'overview' });
  assert.deepEqual(parseHashToRootEntry('#/chat'), { screen: 'hub' });
  assert.deepEqual(parseHashToRootEntry(''), { screen: 'hub' });

  const calls = [];
  const fakeLoc = { pathname: '/index.html', search: '', hash: '#/' };
  const fakeHist = {
    replaceState: (_data, _unused, url) => {
      calls.push(String(url));
      fakeLoc.hash = String(url).slice(String(url).indexOf('#'));
    },
  };
  assert.equal(syncLocationHash({ screen: 'hub' }, fakeLoc, fakeHist), false);
  assert.equal(syncLocationHash({ screen: 'settings', settingsPage: 'manual' }, fakeLoc, fakeHist), true);
  assert.deepEqual(calls, ['/index.html#/settings/manual']);
  // Calling again with same target is a no-op.
  assert.equal(syncLocationHash({ screen: 'settings', settingsPage: 'manual' }, fakeLoc, fakeHist), false);
});

test('main chat follows layout growth but not a reader 34px above the bottom', () => {
  const el = {
    scrollHeight: 1000, clientHeight: 500, clientWidth: 320, top: 0,
    get scrollTop() { return this.top; },
    set scrollTop(value) { this.top = Math.min(value, this.scrollHeight - this.clientHeight); },
  };
  const content = { clientWidth: 230 };
  let chat;
  renderToStaticMarkup(createElement(() => {
    chat = useStickToBottom({ current: el }, { current: content });
    return null;
  }));
  chat.scrollToBottom();
  el.scrollHeight += 24;
  el.clientHeight -= 100;
  chat.handleScroll(); // queued scroll from the previous pin, before ResizeObserver
  assert.equal(chat.isStuckRef.current, true);

  chat.scrollToBottom();
  el.scrollHeight -= 180;
  el.scrollTop = el.scrollHeight - el.clientHeight; // browser clamp on reflow
  el.scrollHeight += 81; // streaming update before the queued scroll event
  chat.handleScroll();
  assert.equal(chat.isStuckRef.current, true);
  assert.equal(el.scrollTop, el.scrollHeight - el.clientHeight);

  el.scrollHeight = el.clientHeight + 1453;
  chat.scrollToBottom();
  content.clientWidth = 309;
  el.scrollTop = 1237; // WebView2 clamped before the stream grew past the previous bottom.
  el.scrollHeight = el.clientHeight + 1462;
  chat.handleScroll();
  assert.equal(chat.isStuckRef.current, true);
  assert.equal(el.scrollTop, 1462);

  el.clientHeight += 40;
  el.scrollTop = el.scrollHeight - el.clientHeight;
  el.scrollHeight += 50;
  chat.handleScroll();
  assert.equal(chat.isStuckRef.current, true);
  assert.equal(el.scrollTop, el.scrollHeight - el.clientHeight);

  el.scrollTop -= 34;
  chat.handleScroll();
  assert.equal(chat.isStuckRef.current, false);
  content.clientWidth = 320;
  chat.handleScroll();
  assert.equal(chat.isStuckRef.current, false);
  assert.equal(el.scrollTop, el.scrollHeight - el.clientHeight - 34);
  el.scrollHeight += 24;
  el.scrollTop = el.scrollHeight - el.clientHeight - 8;
  chat.handleScroll();
  assert.equal(chat.isStuckRef.current, false);
  el.scrollTop += 7.5;
  chat.handleScroll();
  assert.equal(chat.isStuckRef.current, true);
  el.scrollTop -= 34;
  chat.handleScroll();
  assert.equal(chat.isStuckRef.current, false);
  el.scrollTo = () => {}; // Deliver smooth scroll frames manually.
  chat.scrollToBottom('smooth');
  el.scrollTop += 20;
  chat.handleScroll();
  assert.equal(chat.isStuckRef.current, true);
  el.scrollTop -= 12;
  chat.handleScroll();
  assert.equal(chat.isStuckRef.current, false);
  chat.scrollToBottom();
  assert.equal(chat.isStuckRef.current, true);
  assert.equal(el.scrollTop, el.scrollHeight - el.clientHeight);
});

test('a live → held → durable reply only announces new visible content while reading above the tail', () => {
  const user = { id: '7-0', role: 'user', text: 'a longer question' };
  const live = { id: 'live-assistant', renderKey: 'answer:7', role: 'assistant', text: 'answer',
    isStreaming: true, tools: [{ name: 'read', status: 'running' }] };
  const held = { ...live, isStreaming: false, tools: [{ name: 'read', status: 'done' }] };
  const durable = { ...held, id: '8-0' };
  const metrics = (tail, len = 0, tool = null, failure) =>
    chatScrollMetrics('bot|scope', tail ? [user, tail] : [user], len, tool, failure);
  const busy = metrics(live, live.text.length, 'read');
  const idle = metrics(held);
  const saved = metrics(durable);
  const failed = metrics(durable, 0, null, { detail: 'failed' });
  for (const [prev, current, expected] of [
    [busy, idle, false],
    [idle, saved, false],
    [busy, saved, false],
    [idle, metrics(null), false],
    [saved, metrics({ ...durable, text: 'ans', tools: [] }), false],
    [failed, saved, false],
    [saved, metrics({ ...durable, text: 'answer!' }), true],
    [saved, metrics({ ...durable, tools: [...durable.tools, { name: 'ls' }] }), true],
    [saved, metrics({ ...durable, error: 'failed' }), true],
    [saved, failed, true],
    [saved, metrics({ ...durable, renderKey: 'answer:9' }), true],
    [metrics(null), saved, true],
  ]) {
    assert.equal(hasIncomingChatContent(prev, current), expected);
    assert.equal(decideChatAutoScroll({ prev, current, stickToBottom: false, searchOpen: false }).type,
      expected ? 'show-jump-pill' : 'noop');
  }
});

test('decideChatAutoScroll prioritizes saved and pending anchors over entry, reset and incoming content', () => {
  const empty = {
    targetKey: 'bot|scope', turnsCount: 0, latestTurnId: '', latestTurnLen: 0,
    latestTurnTools: 0, generatingLen: 0, liveToolName: '', failureNotice: '',
  };
  const prev = { ...empty, turnsCount: 2, latestTurnId: 't2', latestTurnLen: 20 };
  const current = { ...prev, turnsCount: 3, latestTurnId: 't3', latestTurnLen: 45 };
  const other = { ...prev, targetKey: 'bot|other' };
  const anchor = { atBottom: false, turnId: 't2', offsetTop: -12, scrollTop: 400 };
  const pendingRestore = { targetKey: prev.targetKey, anchor };
  const decide = overrides => decideChatAutoScroll({
    prev, current, savedAnchor: undefined, pendingRestore: null,
    stickToBottom: false, searchOpen: false, ...overrides,
  });

  const restore = { type: 'restore-anchor', anchor };
  assert.deepEqual(decide({ prev: null, savedAnchor: anchor, current: empty }), restore);
  assert.deepEqual(decide({ prev: other, savedAnchor: anchor }), restore);
  assert.deepEqual(decide({ pendingRestore, prev: empty, current: empty }), restore);
  assert.deepEqual(decide({ pendingRestore, prev: empty, savedAnchor: { atBottom: true } }), restore);

  for (const [scenario, overrides, expected] of [
    ['fresh entry', { prev: null, current: empty }, 'force-bottom'],
    ['switch during search drops pending restore', { current: other, pendingRestore, searchOpen: true }, 'force-bottom'],
    ['cleared history', { current: empty }, 'reset-empty'],
    ['no change', { current: prev }, 'noop'],
    ['already following', { stickToBottom: true }, 'noop'],
    ['search open', { searchOpen: true }, 'noop'],
    ['new turn while reading', { savedAnchor: anchor }, 'show-jump-pill'],
    ['longer reply', { current: { ...prev, latestTurnLen: 21 } }, 'show-jump-pill'],
    ['new tool', { current: { ...prev, latestTurnTools: 1 } }, 'show-jump-pill'],
    ['stream only', { prev: empty, current: { ...empty, generatingLen: 1 } }, 'show-jump-pill'],
    ['live tool only', { prev: empty, current: { ...empty, liveToolName: 'read' } }, 'show-jump-pill'],
    ['failure only', { prev: empty, current: { ...empty, failureNotice: 'failed' } }, 'show-jump-pill'],
  ]) {
    assert.equal(decide(overrides).type, expected, scenario);
  }
});

test('isExitRootScreen only allows hub to exit/background the app at stack bottom', () => {
  assert.equal(isExitRootScreen('hub'), true);
  assert.equal(isExitRootScreen('tasks'), false);
  assert.equal(isExitRootScreen('board'), false);
  assert.equal(isExitRootScreen('settings'), false);
  assert.equal(isExitRootScreen('chat'), false);
  assert.equal(isExitRootScreen('bot-profile'), false);
});

test('resetNavStackChain builds clean [hub, chat] notification launch stack that pops to hub then hands off', () => {
  const stack = resetNavStackChain({ screen: 'hub' }, { screen: 'chat', botKey: 'local:local:b1' });
  assert.deepEqual(stack, [
    { screen: 'hub' },
    { screen: 'chat', botKey: 'local:local:b1' },
  ]);

  const backToHub = popNavEntry(stack);
  assert.equal(backToHub.popped, true);
  assert.deepEqual(backToHub.current, { screen: 'hub' });
  assert.equal(backToHub.stack.length, 1);

  const atRoot = popNavEntry(backToHub.stack);
  assert.equal(atRoot.popped, false);
  assert.deepEqual(atRoot.current, { screen: 'hub' });
});

test('cross-screen TaskDetail, Updates, and Group-Create stacks pop cleanly to their origins', () => {
  // Chat -> TaskDetail has non-tasks previous entry and pops straight back to chat.
  let chatTaskStack = createNavStack('hub');
  chatTaskStack = pushNavEntry(chatTaskStack, { screen: 'chat', botKey: 'local:local:b1' });
  chatTaskStack = pushNavEntry(chatTaskStack, { screen: 'tasks', taskId: 't1' });
  assert.equal(previousNavEntry(chatTaskStack)?.screen, 'chat');
  const backToChat = popNavEntry(chatTaskStack);
  assert.equal(backToChat.popped, true);
  assert.deepEqual(backToChat.current, { screen: 'chat', botKey: 'local:local:b1' });

  // Multi-hop Task A -> Chat -> Task B unwinds Task B -> Chat -> Task A cleanly.
  let multiHop = createNavStack('tasks', { taskId: 'tA' });
  multiHop = pushNavEntry(multiHop, { screen: 'chat', botKey: 'local:local:b1' });
  multiHop = pushNavEntry(multiHop, { screen: 'tasks', taskId: 'tB' });
  assert.equal(multiHop.length, 3);
  assert.equal(previousNavEntry(multiHop)?.screen, 'chat');

  const hop1 = popNavEntry(multiHop);
  assert.equal(hop1.popped, true);
  assert.deepEqual(hop1.current, { screen: 'chat', botKey: 'local:local:b1' });

  const hop2 = popNavEntry(hop1.stack);
  assert.equal(hop2.popped, true);
  assert.deepEqual(hop2.current, { screen: 'tasks', taskId: 'tA' });

  const backToTaskList = replaceTopNavEntry(hop2.stack, { ...hop2.current, taskId: null });
  assert.deepEqual(backToTaskList, [{ screen: 'tasks', taskId: null }]);
  assert.equal(popNavEntry(backToTaskList).popped, false);

  // Pushing settings/updates onto hub, tasks, board, or chat pops straight back to the origin.
  const origins = [
    createNavStack('hub'),
    createNavStack('tasks'),
    createNavStack('board'),
    pushNavEntry(createNavStack('hub'), { screen: 'chat', botKey: 'local:local:b1' }),
  ];
  for (const originStack of origins) {
    const originTop = currentNavEntry(originStack);
    const withUpdates = pushNavEntry(originStack, { screen: 'settings', settingsPage: 'updates' });
    assert.equal(withUpdates.length, originStack.length + 1);
    assert.deepEqual(currentNavEntry(withUpdates), { screen: 'settings', settingsPage: 'updates' });
    // Pushing updates again while already on updates does not duplicate the frame.
    assert.equal(
      pushNavEntry(withUpdates, { screen: 'settings', settingsPage: 'updates' }).length,
      withUpdates.length,
    );
    const popped = popNavEntry(withUpdates);
    assert.equal(popped.popped, true);
    assert.deepEqual(popped.current, originTop);
  }

  // Group-Create -> Bot-Edit keeps group-create beneath top and pops back to group-create.
  let groupCreateStack = createNavStack('hub');
  groupCreateStack = pushNavEntry(groupCreateStack, { screen: 'group-create' });
  groupCreateStack = pushNavEntry(groupCreateStack, { screen: 'bot-edit' });
  assert.equal(previousNavEntry(groupCreateStack)?.screen, 'group-create');
  const backToGroupCreate = popNavEntry(groupCreateStack);
  assert.equal(backToGroupCreate.popped, true);
  assert.deepEqual(backToGroupCreate.current, { screen: 'group-create' });
  assert.deepEqual(
    backToGroupCreate.stack.map(entry => entry.screen),
    ['hub', 'group-create'],
  );
});

test('overlayStack LIFO invokes topmost drawer/modal before page handler and stays clean on out-of-order unregister', () => {
  const prevWindow = globalThis.window;
  const listeners = new Map();
  const fakeWindow = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchBack() {
      const event = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopImmediatePropagation() {},
      };
      for (const fn of listeners.get('app-back') ?? []) {
        fn(event);
        if (event.defaultPrevented) break;
      }
      return event.defaultPrevented;
    },
  };
  globalThis.window = fakeWindow;
  const cleanups = [];
  try {
    assert.equal(hasOpenOverlay(), false);
    assert.equal(getOverlayStackDepth(), 0);
    assert.equal(fakeWindow.dispatchBack(), false);

    const calls = [];
    let unregPage = () => {};
    let unregDrawer = () => {};
    unregPage = registerOverlayBackHandler(() => {
      calls.push('page');
      unregPage();
    });
    cleanups.push(unregPage);
    unregDrawer = registerOverlayBackHandler(() => {
      calls.push('drawer');
      unregDrawer();
    });
    cleanups.push(unregDrawer);

    assert.equal(hasOpenOverlay(), true);
    assert.equal(getOverlayStackDepth(), 2);

    // Topmost drawer/modal closes first.
    assert.equal(fakeWindow.dispatchBack(), true);
    assert.deepEqual(calls, ['drawer']);
    assert.equal(getOverlayStackDepth(), 1);

    // Underlying page-level handler runs second.
    assert.equal(fakeWindow.dispatchBack(), true);
    assert.deepEqual(calls, ['drawer', 'page']);
    assert.equal(getOverlayStackDepth(), 0);
    assert.equal(hasOpenOverlay(), false);

    // Empty stack returns false so native/Host fallback runs.
    assert.equal(fakeWindow.dispatchBack(), false);

    // Out-of-order unregistration preserves remaining LIFO order cleanly.
    const order = [];
    const unregA = registerOverlayBackHandler(() => order.push('A'));
    const unregB = registerOverlayBackHandler(() => order.push('B'));
    const unregC = registerOverlayBackHandler(() => order.push('C'));
    cleanups.push(unregA, unregB, unregC);

    unregB();
    unregB(); // duplicate unregister is a no-op
    assert.equal(getOverlayStackDepth(), 2);

    assert.equal(fakeWindow.dispatchBack(), true);
    assert.deepEqual(order, ['C']);
    unregC();

    assert.equal(fakeWindow.dispatchBack(), true);
    assert.deepEqual(order, ['C', 'A']);
    unregA();

    assert.equal(getOverlayStackDepth(), 0);
    assert.equal(fakeWindow.dispatchBack(), false);
  } finally {
    for (const fn of cleanups) fn();
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
});

test('TauriMainActivity handleBackNavigation dispatches app-back with dialog Escape & moveTaskToBack and omits dead hooks', () => {
  const javaSource = readFileSync(
    new URL('../../app/src/main/java/com/example/launcherprobe/TauriMainActivity.java', import.meta.url),
    'utf8',
  );
  const startIdx = javaSource.indexOf('private void handleBackNavigation()');
  assert.notEqual(startIdx, -1, 'handleBackNavigation method should exist');
  const nextMethodIdx = javaSource.indexOf('private float getDisplayDensity', startIdx);
  assert.notEqual(nextMethodIdx, -1, 'Expected method boundary after handleBackNavigation');
  const methodBody = javaSource.slice(startIdx, nextMethodIdx);

  assert.match(methodBody, /new Event\('app-back',\{cancelable:true\}\)/);
  assert.match(methodBody, /\[role=\\"dialog\\"\]:not\(\[aria-hidden=\\"true\\"\]\)/);
  assert.match(methodBody, /key:'Escape'/);
  assert.match(methodBody, /moveTaskToBack\(true\)/);
  assert.doesNotMatch(javaSource, /composer-back/);
  assert.doesNotMatch(methodBody, /window\.history\.state/);
});
