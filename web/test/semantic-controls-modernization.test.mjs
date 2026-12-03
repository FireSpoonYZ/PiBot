import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (relPath) => readFileSync(new URL(relPath, import.meta.url), 'utf8');

test('BotSchedules uses a semantic native <select> for the simple repeat cadence', () => {
  const botSchedulesTsx = read('../../desktop/web/src/BotSchedules.tsx');
  const botSchedulesCss = read('../../desktop/web/src/BotSchedules.css');

  assert.doesNotMatch(botSchedulesTsx, /<Select\b/);
  assert.doesNotMatch(
    botSchedulesTsx,
    /import\s+\{[^}]*\bSelect(?:Option)?\b[^}]*\}\s+from\s+['"][^'"]*components\/ui['"]/,
  );
  assert.match(botSchedulesTsx, /<label\b[^>]*htmlFor="bot-sched-repeat"/);

  const selectMatch = botSchedulesTsx.match(/<select\b[\s\S]*?<\/select>/);
  assert.ok(selectMatch, 'Expected native <select> for repeat cadence in BotSchedules.tsx');
  const repeatSelect = selectMatch[0];
  assert.match(repeatSelect, /\bid="bot-sched-repeat"/);
  assert.match(repeatSelect, /\baria-label=\{t\(/);
  assert.match(repeatSelect, /\bvalue=\{repeatValue\}/);
  assert.match(repeatSelect, /\bdisabled=\{busy\}/);
  assert.match(repeatSelect, /\bonChange=\{[^}]*handleRepeatChange\([^}]*\.target\.value\)/);
  assert.match(repeatSelect, /REPEAT_PRESETS\.map\([\s\S]*?<option\b/);

  assert.match(botSchedulesCss, /\.bot-schedules-panel\s+\.bot-sched-row\s+select\s*\{/);
  assert.match(botSchedulesCss, /\.bot-schedules-panel\s+\.bot-sched-row\s+select:focus\s*\{/);
});

test('WebhooksTab event disclosure uses a semantic <button aria-expanded aria-controls> without div role="button"', () => {
  const webhooksTabTsx = read('../src/center-admin/WebhooksTab.tsx');
  const centerAdminCss = read('../src/center-admin/center-admin.css');

  const eventsStart = webhooksTabTsx.indexOf('visibleEvents.map(');
  assert.notEqual(eventsStart, -1, 'Expected visibleEvents.map in WebhooksTab.tsx');
  const eventsEnd = webhooksTabTsx.indexOf('filteredEvents.length > DEFAULT_EVENT_LIMIT', eventsStart);
  assert.notEqual(eventsEnd, -1, 'Expected event list pagination guard in WebhooksTab.tsx');
  const eventsBlock = webhooksTabTsx.slice(eventsStart, eventsEnd);

  assert.doesNotMatch(webhooksTabTsx, /\brole="button"/);
  assert.doesNotMatch(eventsBlock, /\btabIndex=\{0\}/);
  assert.doesNotMatch(eventsBlock, /\bonKeyDown=/);
  assert.doesNotMatch(eventsBlock, /<details\b/);

  const buttonMatch = eventsBlock.match(/<button\b[\s\S]*?<\/button>/);
  assert.ok(buttonMatch, 'Expected semantic <button> disclosure toggle in WebhooksTab.tsx');
  const disclosureBtn = buttonMatch[0];
  assert.match(disclosureBtn, /\btype="button"/);
  assert.match(disclosureBtn, /\baria-expanded=\{expanded\}/);
  assert.match(disclosureBtn, /\baria-controls=\{expanded \? detailId : undefined\}/);
  assert.match(
    disclosureBtn,
    /\bonClick=\{\(\)\s*=>\s*setExpandedEventId\(expanded \? null : ev\.id\)\}/,
  );
  // Keep disclosure button free of nested interactive controls or block <div> descendants.
  assert.doesNotMatch(disclosureBtn.slice(1), /<(?:button|a|input|select|textarea|div)\b/);

  const afterButton = eventsBlock.slice(buttonMatch.index + disclosureBtn.length);
  assert.match(
    afterButton,
    /\{expanded\s*&&\s*\([\s\S]*?<div\s+id=\{detailId\}[^>]*className="ca-row-disclosure-body smooth-expand-mount"/,
  );

  assert.match(centerAdminCss, /^\.ca-row\.ca-row-disclosure\s*\{/m);
  assert.match(
    centerAdminCss,
    /^\.ca-row\.ca-row-disclosure\s*>\s*\.ca-row-trigger\s*\{[^}]*flex\s*:\s*none\s*;/m,
  );
  assert.match(centerAdminCss, /^\.ca-row-disclosure-body\s*\{/m);
});

test('FileMentionEditor clears DOM with replaceChildren() instead of removeChild loops', () => {
  const fileMentionEditorTsx = read('../src/center-files/FileMentionEditor.tsx');

  const fnStart = fileMentionEditorTsx.indexOf('function renderPartsToDom(');
  assert.notEqual(fnStart, -1, 'Expected renderPartsToDom in FileMentionEditor.tsx');
  const fnEnd = fileMentionEditorTsx.indexOf('function placeCaretAtEnd(', fnStart);
  assert.notEqual(fnEnd, -1, 'Expected placeCaretAtEnd after renderPartsToDom');
  const renderPartsFn = fileMentionEditorTsx.slice(fnStart, fnEnd);

  assert.match(renderPartsFn, /\broot\.replaceChildren\(\)\s*;/);
  assert.doesNotMatch(fileMentionEditorTsx, /while\s*\([^)]*firstChild\s*\)/);
  assert.doesNotMatch(renderPartsFn, /\bremoveChild\s*\(/);
  assert.match(renderPartsFn, /plain\.endsWith\('\\n'\)[\s\S]*?br\.dataset\.cfSentinel\s*=\s*'1'/);
});

test('SmoothExpand and ConditionDock use declarative React 19 inert without manual setAttribute boilerplate', () => {
  const stabilityTsx = read('../src/layout/stability.tsx');
  const conditionDockTsx = read('../src/components/ui/ConditionDock.tsx');

  const smoothStart = stabilityTsx.indexOf('export function SmoothExpand(');
  assert.notEqual(smoothStart, -1, 'Expected SmoothExpand in stability.tsx');
  const smoothEnd = stabilityTsx.indexOf('useBottomChromeMeasure', smoothStart);
  assert.notEqual(smoothEnd, -1, 'Expected useBottomChromeMeasure after SmoothExpand');
  const smoothExpandFn = stabilityTsx.slice(smoothStart, smoothEnd);

  assert.match(smoothExpandFn, /\binert=\{!open\}/);
  assert.match(smoothExpandFn, /\baria-hidden=\{!open \|\| undefined\}/);
  assert.match(smoothExpandFn, /\bdata-collapsed=\{open \? undefined : 'true'\}/);
  assert.doesNotMatch(smoothExpandFn, /\bsetAttribute\s*\(\s*['"]inert['"]/);
  assert.doesNotMatch(smoothExpandFn, /\bremoveAttribute\s*\(\s*['"]inert['"]/);
  assert.doesNotMatch(smoothExpandFn, /\buseIsomorphicLayoutEffect\b/);
  assert.doesNotMatch(smoothExpandFn, /\buseRef\b/);
  assert.doesNotMatch(stabilityTsx, /\bsetAttribute\s*\(\s*['"]inert['"]/);

  assert.doesNotMatch(conditionDockTsx, /\bsetElementInert\b/);
  assert.doesNotMatch(conditionDockTsx, /\bpanelRefsMap\b/);
  assert.doesNotMatch(conditionDockTsx, /\bsetAttribute\s*\(\s*['"]inert['"]/);
  assert.doesNotMatch(conditionDockTsx, /\bremoveAttribute\s*\(\s*['"]inert['"]/);
  assert.match(
    conditionDockTsx,
    /className="ui-condition-dock-body"[\s\S]*?hidden=\{!hasVisible \|\| isCollapsed\}[\s\S]*?inert=\{!hasVisible \|\| isCollapsed\}/,
  );
  assert.match(
    conditionDockTsx,
    /className="ui-condition-dock-panel"[\s\S]*?hidden=\{!isVisible\}[\s\S]*?inert=\{!isVisible\}/,
  );
  assert.match(
    conditionDockTsx,
    /if\s*\(focusedPanelId\s*!==\s*null\s*&&\s*focusedPanelId\s*!==\s*activeVisibleId\)/,
  );
});
