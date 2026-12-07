import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { onPetPrePlacement, petWindow, petSurfaceWidth } from '../../desktop/web/src/pet/windowApi.ts';
import { placePetPanels } from '../../desktop/web/src/pet/screenPlacement.ts';

const petCss = readFileSync(new URL('../../desktop/web/src/pet/pet.css', import.meta.url), 'utf8');
const petAppTsx = readFileSync(new URL('../../desktop/web/src/pet/PetApp.tsx', import.meta.url), 'utf8');
const petProtocolTs = readFileSync(new URL('../../desktop/web/src/pet/protocol.ts', import.meta.url), 'utf8');
const desktopPetRs = readFileSync(new URL('../../desktop/src-tauri/src/desktop_pet.rs', import.meta.url), 'utf8');

function extractRule(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:^|[},\\n])\\s*${escaped}\\s*(?:,[^{]*)?\\{([^}]*)\\}`, 'gm');
  const blocks = [...css.matchAll(pattern)].map((match) => match[1]);
  assert.ok(blocks.length > 0, `Expected CSS rule for ${selector}`);
  return blocks.join('\n');
}

test('desktop pet quick composer stays adjacent to the mascot on either side', () => {
  assert.doesNotMatch(petCss, /\.pet-dock-row\b/, 'pet.css should no longer lay out composer beside mascot in .pet-dock-row');
  assert.doesNotMatch(petAppTsx, /className="pet-dock-row"/, 'PetApp.tsx should place .pet-composer-area directly under .pet-dock inside .pet-envelope');

  const bubbleDefault = extractRule(petCss, '.pet-bubble-wrap');
  const dockDefault = extractRule(petCss, '.pet-dock');
  const composerDefault = extractRule(petCss, '.pet-composer-area');
  assert.match(bubbleDefault, /order\s*:\s*1\s*;/);
  assert.match(dockDefault, /order\s*:\s*2\s*;/);
  assert.match(composerDefault, /order\s*:\s*3\s*;/);
  assert.match(composerDefault, /margin-top\s*:\s*8px\s*;/);

  // Near top screen edge (panel-side="bottom"), keep composer directly below dock (not flipped above it)
  assert.doesNotMatch(
    petCss,
    /\.pet-stage\[data-panel-side="bottom"\]\s+\.pet-envelope\s*\{[^}]*column-reverse/,
    'bottom panel orientation must not column-reverse composer above mascot',
  );
  const dockBottom = extractRule(petCss, '.pet-stage[data-panel-side="bottom"] .pet-dock');
  const composerBottom = extractRule(petCss, '.pet-stage[data-panel-side="bottom"] .pet-composer-area');
  const bubbleBottom = extractRule(petCss, '.pet-stage[data-panel-side="bottom"] .pet-bubble-wrap');
  assert.match(dockBottom, /order\s*:\s*1\s*;/);
  assert.match(composerBottom, /order\s*:\s*2\s*;/);
  assert.match(bubbleBottom, /order\s*:\s*3\s*;/);

  const composerAbove = extractRule(petCss, '.pet-stage[data-composer-above="true"] .pet-composer-area');
  assert.match(composerAbove, /order\s*:\s*1\s*;/);
  assert.match(composerAbove, /margin-bottom\s*:\s*8px\s*;/);
  assert.match(petAppTsx, /data-composer-above=\{layout\.composerAbove/);

  // Center dock alignment keeps composer, mascot, and bubble centered along one vertical axis
  const centerStage = extractRule(petCss, '.pet-stage[data-dock-side="center"]');
  const centerEnvelope = extractRule(petCss, '.pet-stage[data-dock-side="center"] .pet-envelope');
  const centerComposer = extractRule(petCss, '.pet-stage[data-dock-side="center"] .pet-composer-area');
  assert.match(centerStage, /align-items\s*:\s*center\s*;/);
  assert.match(centerEnvelope, /align-items\s*:\s*center\s*;/);
  assert.match(centerComposer, /align-items\s*:\s*center\s*;/);

  assert.match(petProtocolTs, /export type PetDockSide\s*=\s*'left'\s*\|\s*'right'\s*\|\s*'center'\s*;/);
  assert.match(petProtocolTs, /composerHeight\?\s*:\s*number\s*;/);
  assert.match(petAppTsx, /composerHeight/);
});

test('desktop pet quick composer dismisses automatically on focus loss without breaking avatar click or internal controls', () => {
  assert.match(petProtocolTs, /focused\?\s*:\s*boolean\s*;/);
  assert.match(desktopPetRs, /WindowEvent::Focused\(focused\)/);
  assert.match(petAppTsx, /window\.addEventListener\('blur',\s*onWindowBlur\)/);
  assert.match(petAppTsx, /typeof payload\.focused === 'boolean'/);
  assert.match(petAppTsx, /className="pet-composer-area"[\s\S]*?onBlur=/);
  assert.match(petAppTsx, /dockRef\.current\?\.contains\(next\)/);
  assert.match(petAppTsx, /avatarPressValidRef\.current \|\| pointerRef\.current/);
});

test('desktop pet CSS covers all six dockSide x panelSide orientations and speech tail alignment', () => {
  // Default orientation: dockSide="right" + panelSide="top"
  const stageDefault = extractRule(petCss, '.pet-stage');
  const envelopeDefault = extractRule(petCss, '.pet-envelope');
  const composerDefault = extractRule(petCss, '.pet-composer-area');
  const tailDefault = extractRule(petCss, '.pet-bubble-tail');
  assert.match(stageDefault, /justify-content\s*:\s*flex-end\s*;/);
  assert.match(stageDefault, /align-items\s*:\s*flex-end\s*;/);
  assert.match(envelopeDefault, /align-items\s*:\s*flex-end\s*;/);
  assert.match(composerDefault, /align-items\s*:\s*flex-end\s*;/);
  assert.match(tailDefault, /bottom\s*:\s*-7px\s*;/);
  assert.match(tailDefault, /right\s*:\s*41px\s*;/);

  // Left dock orientation
  const stageLeft = extractRule(petCss, '.pet-stage[data-dock-side="left"]');
  const envelopeLeft = extractRule(petCss, '.pet-stage[data-dock-side="left"] .pet-envelope');
  const composerLeft = extractRule(petCss, '.pet-stage[data-dock-side="left"] .pet-composer-area');
  const tailLeft = extractRule(petCss, '.pet-stage[data-dock-side="left"] .pet-bubble-tail');
  assert.match(stageLeft, /align-items\s*:\s*flex-start\s*;/);
  assert.match(envelopeLeft, /align-items\s*:\s*flex-start\s*;/);
  assert.match(composerLeft, /align-items\s*:\s*flex-start\s*;/);
  assert.match(tailLeft, /left\s*:\s*41px\s*;/);

  // Center dock orientation keeps avatar centered even with hover rail column
  const tailCenter = extractRule(petCss, '.pet-stage[data-dock-side="center"] .pet-bubble-tail');
  const dockCenter = extractRule(petCss, '.pet-stage[data-dock-side="center"] .pet-dock:not(.is-composer-open)');
  assert.match(tailCenter, /left\s*:\s*50%\s*;/);
  assert.match(dockCenter, /grid-template-columns\s*:\s*37px 96px 37px\s*;/);
  assert.match(dockCenter, /width\s*:\s*170px\s*;/);

  // Bottom panel orientation flips vertical flow and hides tail when composer sits between dock and bubble
  const stageBottom = extractRule(petCss, '.pet-stage[data-panel-side="bottom"]');
  const tailBottom = extractRule(petCss, '.pet-stage[data-panel-side="bottom"] .pet-bubble-tail');
  const tailBottomOpen = extractRule(
    petCss,
    '.pet-stage[data-panel-side="bottom"][data-composer-open="true"][data-composer-above="false"] .pet-bubble-tail',
  );
  assert.match(stageBottom, /justify-content\s*:\s*flex-start\s*;/);
  assert.match(tailBottom, /top\s*:\s*-7px\s*;/);
  assert.match(tailBottomOpen, /display\s*:\s*none\s*;/);

  // Stage DOM attributes remain bound in PetApp.tsx
  assert.match(petAppTsx, /data-dock-side=\{layout\.dockSide\}/);
  assert.match(petAppTsx, /data-panel-side=\{layout\.panelSide\}/);
  assert.match(petAppTsx, /data-composer-open=/);
  assert.match(petAppTsx, /data-composited=/);
});

test('desktop pet CSS dimensions stay mathematically aligned with native desktop_pet.rs anchors and interactions', () => {
  const stageRule = extractRule(petCss, '.pet-stage');
  const dockRule = extractRule(petCss, '.pet-dock');
  const dockOpenRule = extractRule(petCss, '.pet-dock.is-composer-open');
  const avatarRule = extractRule(petCss, '.pet-avatar');
  const composerAreaRule = extractRule(petCss, '.pet-composer-area');
  const composerPillRule = extractRule(petCss, '.pet-composer-pill');
  const recallChipRule = extractRule(petCss, '.pet-recall-chip');

  assert.match(stageRule, /padding\s*:\s*12px\s*;/);
  assert.match(dockRule, /height\s*:\s*104px\s*;/);
  assert.match(dockOpenRule, /width\s*:\s*96px\s*;/);
  assert.match(avatarRule, /width\s*:\s*96px\s*;/);
  assert.match(avatarRule, /height\s*:\s*96px\s*;/);
  assert.match(composerAreaRule, /gap\s*:\s*5px\s*;/);
  assert.match(composerAreaRule, /margin-top\s*:\s*8px\s*;/);
  assert.match(composerPillRule, /width\s*:\s*296px\s*;/);
  assert.match(recallChipRule, /height\s*:\s*22px\s*;/);

  // Native geometry constants match CSS: 12 + 104 + 12 = 128, 96 / 2 = 48, 12 + 104 / 2 = 64
  assert.match(desktopPetRs, /const COLLAPSED_SIZE:\s*\(f64,\s*f64\)\s*=\s*\(164\.0,\s*128\.0\)\s*;/);
  assert.match(desktopPetRs, /const STAGE_PADDING:\s*f64\s*=\s*12\.0\s*;/);
  assert.match(desktopPetRs, /const AVATAR_HALF_SIZE:\s*f64\s*=\s*48\.0\s*;/);
  assert.match(desktopPetRs, /const DOCK_CENTER_OFFSET_Y:\s*f64\s*=\s*64\.0\s*;/);

  // Escape dismissal & recall chip remain wired
  assert.match(petAppTsx, /event\.key !== 'Escape'/);
  assert.match(petAppTsx, /className="pet-recall-chip"/);
});


test('Floating UI flips and aligns using the pet monitor, including after a drag or textarea growth', async () => {
  const layout = { width: 356, height: 404, composerHeight: 52 };
  const screen = (x, y) => ({ width: 1920, height: 1080, dock: { x, y, width: 120, height: 128 } });
  for (const [x, y, dockSide, panelSide, composerAbove] of [
    [0, 0, 'left', 'bottom', false], [1800, 0, 'right', 'bottom', false],
    [0, 952, 'left', 'top', true], [1800, 952, 'right', 'top', true],
    [900, 476, 'center', 'top', false],
  ]) {
    assert.deepEqual(await placePetPanels(screen(x, y), layout), { dockSide, panelSide, composerAbove });
  }
  const dragged = { ...screen(0, 0), dockSide: 'right', panelSide: 'top' };
  assert.deepEqual(await placePetPanels(dragged, layout), { dockSide: 'left', panelSide: 'bottom', composerAbove: false });
  const nearBottom = screen(1751, 890);
  assert.equal((await placePetPanels(nearBottom, { width: 320, height: 180, composerHeight: 52 })).composerAbove, false);
  assert.equal((await placePetPanels(nearBottom, { width: 320, height: 210, composerHeight: 82 })).composerAbove, true);
});

test('Windows keeps one surface and alignment across a composer toggle without reporting closed content as expanded', async (t) => {
  const screen = { width: 1920, height: 1080, dock: { x: 0, y: 0, width: 120, height: 128 } };
  let reserveComposerWidth = true;
  const originalWindow = globalThis.window;
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (cmd, args) => {
    if (cmd === 'desktop_pet_screen') return screen;
    return args.action === 'status' ? { reserveComposerWidth } : args;
  } } };
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  });
  const closed = { width: 164, height: 128 };
  const open = { width: 320, height: 180, composerHeight: 52 };
  await petWindow('status');
  for (const [x, y, side] of [[0, 0, 'left'], [600, 450, 'center'], [1800, 952, 'right']]) {
    Object.assign(screen.dock, { x, y });
    const idle = await petWindow('set-layout', undefined, closed);
    const chat = await petWindow('set-layout', undefined, open);
    assert.equal(idle.expanded, false);
    assert.equal(chat.expanded, true);
    assert.equal(idle.layout.width, chat.layout.width);
    assert.equal(idle.layout.placement.dockSide, side);
    assert.equal(chat.layout.placement.dockSide, side);
  }
  // Closing a wider bubble discards the obsolete edge alignment; the next normal open is centered.
  Object.assign(screen.dock, { x: 110, y: 450 });
  const bubble = await petWindow('set-layout', undefined, { width: 356, height: 404 });
  assert.equal(bubble.layout.width, 356);
  assert.equal(bubble.layout.placement.dockSide, 'left');
  screen.dockSide = bubble.layout.placement.dockSide;
  assert.equal((await petWindow('set-layout', undefined, closed)).layout.placement.dockSide, 'center');
  reserveComposerWidth = false;
  await petWindow('status');
  assert.equal(petSurfaceWidth(closed.width), closed.width);
  assert.equal((await petWindow('set-layout', undefined, closed)).layout.placement, undefined);
});

test('niri reserves 320px width, preserves horizontal dock across open/close/vertical-flip, and falls back cleanly without IPC', async (t) => {
  // 1. Vertical flip (`top <-> bottom`) preserves original horizontal alignment instead of jumping to `center`
  const topMidLeft = {
    width: 1920,
    height: 1080,
    dock: { x: 400, y: 16, width: 120, height: 128 },
    dockSide: 'left',
    panelSide: 'top',
  };
  assert.deepEqual(
    await placePetPanels(topMidLeft, { width: 320, height: 340, composerHeight: 0 }),
    { dockSide: 'left', panelSide: 'bottom', composerAbove: false },
  );
  const topMidRight = {
    width: 1920,
    height: 1080,
    dock: { x: 1400, y: 16, width: 120, height: 128 },
    dockSide: 'right',
    panelSide: 'top',
  };
  assert.deepEqual(
    await placePetPanels(topMidRight, { width: 320, height: 340, composerHeight: 0 }),
    { dockSide: 'right', panelSide: 'bottom', composerAbove: false },
  );

  // 2. Native niri (`compositorPositioned: true, reserveComposerWidth: true`) across corners, drags, small screens & IPC fallback
  let currentScreen = {
    width: 1920,
    height: 1080,
    dock: { x: 16, y: 16, width: 120, height: 128 },
    dockSide: 'left',
  };
  let ipcShouldReject = false;
  const events = [];
  const originalWindow = globalThis.window;
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd, args) => {
        if (cmd === 'desktop_pet_screen') {
          events.push('screen');
          if (ipcShouldReject) throw new Error('niri socket unavailable');
          return currentScreen;
        }
        events.push(`pet:${args.action}`);
        if (args.action === 'status') {
          return { reserveComposerWidth: true, compositorPositioned: true };
        }
        return args;
      },
    },
  };
  const stopPrePlacement = onPetPrePlacement((p) => {
    events.push(`pre:${p.dockSide}:${p.panelSide}:${p.composerAbove}`);
  });
  t.after(() => {
    stopPrePlacement();
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  });

  const closed = { width: 164, height: 128 };
  const menu = { width: 238, height: 336 };
  const composer = { width: 320, height: 180, composerHeight: 52 };

  await petWindow('status');
  assert.equal(petSurfaceWidth(164), 320);
  assert.equal(petSurfaceWidth(238), 320);
  assert.equal(petSurfaceWidth(320), 320);

  // Dragged from top-left (`dockSide: 'left'`) to middle `(600, 500)`: open composer, menu, and close all keep `'left'`!
  currentScreen = {
    width: 1920,
    height: 1080,
    dock: { x: 600, y: 500, width: 120, height: 128 },
    dockSide: 'left',
  };
  const openMid = await petWindow('set-layout', undefined, composer);
  assert.equal(openMid.expanded, true);
  assert.equal(openMid.layout.width, 320);
  assert.deepEqual(openMid.layout.placement, { dockSide: 'left', panelSide: 'top', composerAbove: false });

  const menuMid = await petWindow('set-layout', undefined, menu);
  assert.equal(menuMid.expanded, true);
  assert.equal(menuMid.layout.width, 320);
  assert.deepEqual(menuMid.layout.placement, { dockSide: 'left', panelSide: 'top', composerAbove: false });

  const closedMid = await petWindow('set-layout', undefined, closed);
  assert.equal(closedMid.expanded, false);
  assert.equal(closedMid.layout.width, 320);
  assert.equal(closedMid.layout.placement.dockSide, 'left');

  // Dragged from left all the way to bottom-right `(1800, 952)`: flips once to `'right'` + `composerAbove: true`,
  // fires pre-placement BEFORE native resize IPC, and stays `'right'` across close & menu reopen!
  currentScreen = {
    width: 1920,
    height: 1080,
    dock: { x: 1800, y: 952, width: 120, height: 128 },
    dockSide: 'left',
  };
  events.length = 0;
  const openBottomRight = await petWindow('set-layout', undefined, composer);
  assert.deepEqual(openBottomRight.layout.placement, { dockSide: 'right', panelSide: 'top', composerAbove: true });
  assert.deepEqual(events, ['screen', 'pre:right:top:true', 'pet:set-layout']);

  currentScreen.dockSide = 'right';
  const closeBottomRight = await petWindow('set-layout', undefined, closed);
  assert.equal(closeBottomRight.expanded, false);
  assert.equal(closeBottomRight.layout.placement.dockSide, 'right');

  const menuBottomRight = await petWindow('set-layout', undefined, menu);
  assert.deepEqual(menuBottomRight.layout.placement, { dockSide: 'right', panelSide: 'top', composerAbove: false });

  // Small screen / fractional scale capped bounds (`300 x 240`)
  currentScreen = {
    width: 300,
    height: 240,
    dock: { x: 170, y: 112, width: 120, height: 128 },
    dockSide: 'right',
  };
  const smallOpen = await petWindow('set-layout', undefined, { width: 368, height: 480, composerHeight: 52 });
  assert.equal(smallOpen.layout.placement.composerAbove, true);

  // NIRI_SOCKET unavailable / IPC error fallback: degrades cleanly to `placement: undefined` without failing `set-layout`
  ipcShouldReject = true;
  const fallbackOpen = await petWindow('set-layout', undefined, composer);
  assert.equal(fallbackOpen.layout.width, 320);
  assert.equal(fallbackOpen.layout.placement, undefined);
});

test('upward-opening composer CSS and context menu focus/co-open wiring stay intact', () => {
  const openingAbove = extractRule(petCss, '.pet-stage[data-composer-phase="opening"][data-composer-above="true"]');
  const closingAbove = extractRule(petCss, '.pet-stage[data-composer-phase="closing"][data-composer-above="true"]');
  assert.match(openingAbove, /justify-content\s*:\s*flex-end\s*;/);
  assert.match(closingAbove, /justify-content\s*:\s*flex-end\s*;/);

  assert.match(petAppTsx, /getCurrentWindow\(\)\.onFocusChanged\(/);
  assert.match(petAppTsx, /kind:\s*'window-state-snapshot'/);
  assert.match(petAppTsx, /kind:\s*'tauri-focus-changed'/);
  assert.match(petAppTsx, /className="pet-ctx-menu"[\s\S]*?onMouseDown=\{\(event\)\s*=>\s*\{[\s\S]*?event\.preventDefault\(\)/);
  assert.match(petAppTsx, /const shouldClosePrompt =[\s\S]*?composerRequested \|\|/);
});
