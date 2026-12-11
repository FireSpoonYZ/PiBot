import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import * as bodyParts from '../src/center-files/bodyParts.ts';

const cjsRequire = createRequire(import.meta.url);
const ts = cjsRequire('typescript');

function depsEqual(prev, next) {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

function createComponentRuntime() {
  const slots = [];
  let cursor = 0;
  let pendingEffects = [];
  let dirty = false;
  let unmounted = false;

  const hooks = {
    useState(initial) {
      const idx = cursor++;
      if (idx >= slots.length) {
        const value = typeof initial === 'function' ? initial() : initial;
        const setState = (updater) => {
          if (unmounted) return;
          const prev = slots[idx].value;
          const next = typeof updater === 'function' ? updater(prev) : updater;
          if (!Object.is(prev, next)) {
            slots[idx].value = next;
            dirty = true;
          }
        };
        slots[idx] = { kind: 'state', value, setState };
      }
      return [slots[idx].value, slots[idx].setState];
    },
    useRef(initial) {
      const idx = cursor++;
      if (idx >= slots.length) {
        slots[idx] = { kind: 'ref', ref: { current: initial } };
      }
      return slots[idx].ref;
    },
    useMemo(factory, deps) {
      const idx = cursor++;
      if (idx >= slots.length || !depsEqual(slots[idx].deps, deps)) {
        slots[idx] = { kind: 'memo', value: factory(), deps };
      }
      return slots[idx].value;
    },
    useCallback(fn, deps) {
      return hooks.useMemo(() => fn, deps);
    },
    useEffect(effect, deps) {
      const idx = cursor++;
      if (idx >= slots.length) {
        slots[idx] = { kind: 'effect', deps: undefined, cleanup: undefined, mounted: false };
      }
      const slot = slots[idx];
      if (!slot.mounted || !depsEqual(slot.deps, deps)) {
        pendingEffects.push({ slot, effect, deps });
      }
    },
  };

  function render(fn) {
    if (unmounted) throw new Error('Cannot render after unmount');
    let result;
    for (let pass = 0; pass < 16; pass += 1) {
      dirty = false;
      cursor = 0;
      pendingEffects = [];
      result = fn();
      const effects = pendingEffects;
      pendingEffects = [];
      for (const item of effects) {
        if (typeof item.slot.cleanup === 'function') {
          item.slot.cleanup();
          item.slot.cleanup = undefined;
        }
        item.slot.deps = item.deps;
        item.slot.mounted = true;
        item.slot.cleanup = item.effect();
      }
      if (!dirty) break;
    }
    return result;
  }

  function unmount() {
    if (unmounted) return;
    unmounted = true;
    for (const slot of slots) {
      if (slot.kind === 'effect' && typeof slot.cleanup === 'function') {
        slot.cleanup();
        slot.cleanup = undefined;
      }
    }
  }

  return { hooks, render, unmount };
}

const filesPanelSource = readFileSync(new URL('../src/center-files/FilesPanel.tsx', import.meta.url), 'utf8');
const transpiledFilesPanel = ts.transpileModule(filesPanelSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
  },
  fileName: 'FilesPanel.tsx',
}).outputText;

const stableT = (zh) => zh;

function loadFilesPanel(hooks) {
  const iconStubs = new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === '__esModule') return true;
        return function MockIcon(props) {
          return { type: String(prop), props };
        };
      },
    },
  );
  const jsxFactory = (type, props) => ({ type, props });
  const stubs = {
    react: hooks,
    'react/jsx-runtime': {
      jsx: jsxFactory,
      jsxs: jsxFactory,
      Fragment: Symbol.for('react.fragment'),
    },
    'lucide-react': iconStubs,
    '../ui': { useText: () => stableT },
    './bodyParts': bodyParts,
    './FilePreviewModal': {
      FileDetailContent: () => null,
      FileKindIcon: () => null,
      FilePreviewModal: () => null,
    },
    './UploadProgressStrip': {
      UploadProgressStrip: () => null,
    },
    './FilesPanel.css': {},
  };

  const moduleObj = { exports: {} };
  const localRequire = (specifier) => {
    if (Object.prototype.hasOwnProperty.call(stubs, specifier)) {
      return stubs[specifier];
    }
    throw new Error(`Unexpected import in FilesPanel.tsx test loader: ${specifier}`);
  };
  const fakeWindow = {
    innerWidth: 1024,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };
  const evaluate = new Function('exports', 'require', 'module', 'window', transpiledFilesPanel);
  evaluate(moduleObj.exports, localRequire, moduleObj, fakeWindow);
  return moduleObj.exports.FilesPanel;
}

function createMockFilesTransport() {
  const listeners = new Set();
  const stats = {
    listCalls: 0,
    policyCalls: 0,
    subscribeCalls: 0,
    unsubscribeCalls: 0,
  };
  const transport = {
    async list() {
      stats.listCalls += 1;
      return { items: [], nextCursor: null };
    },
    async resolve() {
      return { libraryId: 'lib-1', items: [] };
    },
    async getPolicy() {
      stats.policyCalls += 1;
      return {
        maxFileBytes: 256 * 1024 * 1024,
        quotaBytes: 10 * 1024 * 1024 * 1024,
        usedBytes: 0,
        inFlightBytes: 0,
        revision: 1,
      };
    },
    async preview() {
      return { kind: 'none' };
    },
    async download() {
      return {};
    },
    async rename() {
      throw new Error('not implemented');
    },
    async remove() {},
    subscribeInvalidation(cb) {
      stats.subscribeCalls += 1;
      listeners.add(cb);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(cb);
        stats.unsubscribeCalls += 1;
      };
    },
  };
  return {
    transport,
    stats,
    listeners,
    emitInvalidation() {
      for (const listener of [...listeners]) listener();
    },
    resetRefreshCounts() {
      stats.listCalls = 0;
      stats.policyCalls = 0;
    },
  };
}

function parseTsx(relPath) {
  const text = readFileSync(new URL(relPath, import.meta.url), 'utf8');
  return {
    text,
    sourceFile: ts.createSourceFile(relPath, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX),
  };
}

function findJsxOpenings(sourceFile, tagName) {
  const found = [];
  const visit = (node) => {
    if (
      (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
      node.tagName.getText(sourceFile) === tagName
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function readJsxProps(jsxNode, sourceFile) {
  const props = new Map();
  for (const attr of jsxNode.attributes.properties) {
    if (!ts.isJsxAttribute(attr)) continue;
    const name = attr.name.getText(sourceFile);
    if (!attr.initializer) {
      props.set(name, true);
    } else if (ts.isStringLiteral(attr.initializer)) {
      props.set(name, attr.initializer.text);
    } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
      props.set(name, attr.initializer.expression.getText(sourceFile));
    }
  }
  return props;
}

test('FilesPanel delegates invalidation to a shell via subscribeInvalidation={false} without double refresh', () => {
  const mock = createMockFilesTransport();
  const panelRuntime = createComponentRuntime();
  const FilesPanel = loadFilesPanel(panelRuntime.hooks);

  let shellVersion = 0;
  let unsubscribeShell = null;
  try {
    // Mobile HostPage shell subscribes once and relays invalidation into refreshKey.
    unsubscribeShell = mock.transport.subscribeInvalidation(() => {
      shellVersion += 1;
      panelRuntime.render(() =>
        FilesPanel({
          transport: mock.transport,
          compact: true,
          refreshKey: shellVersion,
          subscribeInvalidation: false,
        }),
      );
    });

    panelRuntime.render(() =>
      FilesPanel({
        transport: mock.transport,
        compact: true,
        refreshKey: shellVersion,
        subscribeInvalidation: false,
      }),
    );

    assert.equal(mock.stats.listCalls, 1);
    assert.equal(mock.stats.policyCalls, 1);
    assert.equal(mock.stats.subscribeCalls, 1, 'only the shell should subscribe when subscribeInvalidation is false');
    assert.equal(mock.listeners.size, 1);

    // One transport invalidation triggers exactly 1 list + 1 getPolicy (never 2 + 2).
    mock.resetRefreshCounts();
    mock.emitInvalidation();
    assert.equal(mock.stats.listCalls, 1);
    assert.equal(mock.stats.policyCalls, 1);

    // Independent shell version bump (center switch / foreground resume) still triggers 1 + 1.
    mock.resetRefreshCounts();
    shellVersion += 1;
    panelRuntime.render(() =>
      FilesPanel({
        transport: mock.transport,
        compact: true,
        refreshKey: shellVersion,
        subscribeInvalidation: false,
      }),
    );
    assert.equal(mock.stats.listCalls, 1);
    assert.equal(mock.stats.policyCalls, 1);

    // Unmounting FilesPanel leaves the shell listener intact for ChatScreen; unmounting the shell releases it.
    panelRuntime.unmount();
    assert.equal(mock.listeners.size, 1);
    unsubscribeShell();
    unsubscribeShell = null;
    assert.equal(mock.listeners.size, 0);
    assert.equal(mock.stats.unsubscribeCalls, 1);
  } finally {
    panelRuntime.unmount();
    if (unsubscribeShell) unsubscribeShell();
  }
});

test('FilesPanel keeps independent invalidation subscription by default even when refreshKey is passed', () => {
  // 1) Desktop mount passes refreshKey for drag-and-drop / modal actions without delegating invalidation.
  {
    const mock = createMockFilesTransport();
    const runtime = createComponentRuntime();
    const FilesPanel = loadFilesPanel(runtime.hooks);
    try {
      let dropRefreshKey = 0;
      runtime.render(() => FilesPanel({ transport: mock.transport, refreshKey: dropRefreshKey }));
      assert.equal(mock.stats.listCalls, 1);
      assert.equal(mock.stats.policyCalls, 1);
      assert.equal(mock.listeners.size, 1, 'refreshKey alone must not disable transport.subscribeInvalidation');

      mock.resetRefreshCounts();
      mock.emitInvalidation();
      assert.equal(mock.stats.listCalls, 1);
      assert.equal(mock.stats.policyCalls, 1);

      mock.resetRefreshCounts();
      dropRefreshKey += 1;
      runtime.render(() => FilesPanel({ transport: mock.transport, refreshKey: dropRefreshKey }));
      assert.equal(mock.stats.listCalls, 1);
      assert.equal(mock.stats.policyCalls, 1);
    } finally {
      runtime.unmount();
    }
    assert.equal(mock.listeners.size, 0);
    assert.equal(mock.stats.unsubscribeCalls, 1);
  }

  // 2) Standalone Center Web / FilesTab mount omits refreshKey and supports toggling subscribeInvalidation cleanly.
  {
    const mock = createMockFilesTransport();
    const runtime = createComponentRuntime();
    const FilesPanel = loadFilesPanel(runtime.hooks);
    try {
      runtime.render(() => FilesPanel({ transport: mock.transport }));
      assert.equal(mock.stats.listCalls, 1);
      assert.equal(mock.stats.policyCalls, 1);
      assert.equal(mock.listeners.size, 1);

      mock.resetRefreshCounts();
      mock.emitInvalidation();
      assert.equal(mock.stats.listCalls, 1);
      assert.equal(mock.stats.policyCalls, 1);

      // Toggling subscribeInvalidation off releases the subscription; toggling back on re-subscribes.
      mock.resetRefreshCounts();
      runtime.render(() => FilesPanel({ transport: mock.transport, subscribeInvalidation: false }));
      assert.equal(mock.listeners.size, 0);
      mock.emitInvalidation();
      assert.equal(mock.stats.listCalls, 0);
      assert.equal(mock.stats.policyCalls, 0);

      runtime.render(() => FilesPanel({ transport: mock.transport, subscribeInvalidation: true }));
      assert.equal(mock.listeners.size, 1);
      mock.emitInvalidation();
      assert.equal(mock.stats.listCalls, 1);
      assert.equal(mock.stats.policyCalls, 1);
    } finally {
      runtime.unmount();
    }
    assert.equal(mock.listeners.size, 0);
  }
});

test('mobile, desktop, Center Admin, and chat mounts preserve invalidation and refresh contracts', () => {
  // Mobile HostPage: shell relays invalidation, foreground resume, and center switch into centerFilesVersion.
  const host = parseTsx('../src/Host.tsx');
  assert.match(
    host.text,
    /effectiveFilesTransport\?\.subscribeInvalidation[\s\S]*?setCenterFilesVersion\(v => v \+ 1\)/,
  );
  assert.match(
    host.text,
    /document\.addEventListener\('visibilitychange',\s*onVisibility\)[\s\S]*?document\.removeEventListener\('visibilitychange',\s*onVisibility\)/,
  );
  assert.match(
    host.text,
    /useEffect\(\(\) => \{\s*setCenterFilesVersion\(v => v \+ 1\);\s*\},\s*\[connectionEpoch,\s*activeCenter\]\);/,
  );

  const hostFilesPanels = findJsxOpenings(host.sourceFile, 'FilesPanel');
  assert.equal(hostFilesPanels.length, 1);
  const hostPanelProps = readJsxProps(hostFilesPanels[0], host.sourceFile);
  assert.equal(hostPanelProps.get('transport'), 'effectiveFilesTransport');
  assert.equal(hostPanelProps.get('refreshKey'), 'centerFilesVersion');
  assert.equal(hostPanelProps.get('subscribeInvalidation'), 'false');

  // Mobile ChatScreen still receives both filesTransport and filesRefreshKey from the shell.
  const hostChatScreens = findJsxOpenings(host.sourceFile, 'ChatScreen');
  assert.equal(hostChatScreens.length, 1);
  const chatScreenProps = readJsxProps(hostChatScreens[0], host.sourceFile);
  assert.equal(chatScreenProps.get('filesTransport'), 'effectiveFilesTransport');
  assert.equal(chatScreenProps.get('filesRefreshKey'), 'centerFilesVersion');

  // Mobile embedded Center Admin still passes filesTransport through FilesTab (which keeps default independent subscription).
  const hostAdminScreens = findJsxOpenings(host.sourceFile, 'SettingsCenterAdminScreen');
  assert.equal(hostAdminScreens.length, 1);
  assert.equal(readJsxProps(hostAdminScreens[0], host.sourceFile).get('filesTransport'), 'effectiveFilesTransport');

  // Desktop Files view keeps independent subscription alongside drag-and-drop / modal refreshKey.
  const desktopApp = parseTsx('../../desktop/web/src/App.tsx');
  const desktopFilesPanels = findJsxOpenings(desktopApp.sourceFile, 'FilesPanel');
  assert.equal(desktopFilesPanels.length, 1);
  const desktopPanelProps = readJsxProps(desktopFilesPanels[0], desktopApp.sourceFile);
  assert.equal(desktopPanelProps.get('transport'), 'transport');
  assert.equal(desktopPanelProps.get('refreshKey'), 'refreshKey');
  assert.equal(desktopPanelProps.has('subscribeInvalidation'), false);

  // Center Admin FilesTab (standalone web + embedded desktop/mobile) keeps default independent subscription.
  const filesTab = parseTsx('../src/center-admin/FilesTab.tsx');
  const tabFilesPanels = findJsxOpenings(filesTab.sourceFile, 'FilesPanel');
  assert.equal(tabFilesPanels.length, 1);
  const tabPanelProps = readJsxProps(tabFilesPanels[0], filesTab.sourceFile);
  assert.equal(tabPanelProps.get('transport'), 'activeFilesTransport');
  assert.equal(tabPanelProps.has('subscribeInvalidation'), false);

  // Mobile ChatScreen re-resolves referenced file badges/cards on filesRefreshKey.
  const chatScreen = parseTsx('../src/screens/ChatScreen.tsx');
  assert.match(chatScreen.text, /\[visible,\s*filesTransport,\s*referencedFileIdsSig,\s*filesRefreshKey\]/);

  // Chat @-mention picker stays on-demand (limit 20) without sharing FilesPanel state or invalidation subscription.
  const mentionEditor = parseTsx('../src/center-files/FileMentionEditor.tsx');
  assert.match(mentionEditor.text, /\.list\(\{\s*q:\s*query \|\| undefined,\s*limit:\s*20\s*\}\)/);
  assert.doesNotMatch(mentionEditor.text, /subscribeInvalidation/);
});
