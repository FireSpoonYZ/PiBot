import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  choiceToOverride,
  formatBotAutoLearningDescription,
  formatBotAutoLearningSummary,
  formatGlobalLearningScopeNote,
  isLearningRevisionConflictError,
  isUnsupportedLearningPolicyError,
  overrideToChoice,
  resolveBotAutoLearning,
} from '../src/learning/learningPolicyHelpers.ts';
import {
  CenterApiError,
  createCenterApi,
  createFetchCenterTransport,
} from '../src/center-admin/transport.ts';
import { countCssLiterals, countTsxCjkLines } from '../../scripts/check-ui-literals.mjs';

const zhT = (zh, _en) => zh;
const enT = (_zh, en) => en;
const read = relPath => readFileSync(new URL(relPath, import.meta.url), 'utf8');

const baseSettings = {
  revision: 3,
  reviewModelRef: null,
  curatorModelRef: null,
  review: { enabled: false, memoryEvery: 10, skillEvery: 12 },
  curator: { intervalHours: 168, minIdleHours: 2, staleAfterDays: 14, archiveAfterDays: 30, consolidate: false },
  budget: { maxIterations: 16, maxInputTokens: null, callTimeoutMs: 900000, jobTimeoutMs: 1800000, pollTimeoutMs: 20000 },
};

function makeStatus(opts = {}) {
  const { policy, skillEvery = 12 } = opts;
  const reviewEnabled = 'reviewEnabled' in opts ? opts.reviewEnabled : false;
  return {
    deviceId: 'dev-1',
    botId: 'bot-1',
    ...(policy !== undefined ? { policy } : {}),
    settings: {
      ...baseSettings,
      review: { ...baseSettings.review, enabled: reviewEnabled, skillEvery },
    },
    counters: {
      turnsSinceMemoryReview: 0,
      itersSinceSkillReview: 0,
      lastAutomaticReviewAt: null,
      lastCuratorRunAt: null,
      jobsStarted: 0,
      jobsCompleted: 0,
      jobsFailed: 0,
      jobsCancelled: 0,
      jobsInterrupted: 0,
      lastJobId: null,
      lastJobStatus: null,
      lastJobFinishedAt: null,
      lastJobSummary: null,
    },
    activeJob: null,
    lastJob: null,
    nextCuratorEligibleAt: null,
  };
}

test('overrideToChoice and choiceToOverride round-trip all 3 states', () => {
  assert.equal(overrideToChoice(null), 'inherit');
  assert.equal(overrideToChoice(true), 'on');
  assert.equal(overrideToChoice(false), 'off');
  assert.equal(choiceToOverride('inherit'), null);
  assert.equal(choiceToOverride('on'), true);
  assert.equal(choiceToOverride('off'), false);
});

test('resolveBotAutoLearning resolves all global x per-Bot override combinations (explicit override wins)', () => {
  assert.equal(resolveBotAutoLearning(null), null);
  assert.equal(resolveBotAutoLearning(undefined), null);

  const cases = [
    // Default new/upgraded Center: global off + inherit -> effective off
    { globalEnabled: false, overrideEnabled: null, effectiveEnabled: false, choice: 'inherit' },
    // Global on + inherit -> effective on
    { globalEnabled: true, overrideEnabled: null, effectiveEnabled: true, choice: 'inherit' },
    // Global off + Bot explicit on -> effective on
    { globalEnabled: false, overrideEnabled: true, effectiveEnabled: true, choice: 'on' },
    // Global on + Bot explicit on -> effective on
    { globalEnabled: true, overrideEnabled: true, effectiveEnabled: true, choice: 'on' },
    // Global on + Bot explicit off -> effective off
    { globalEnabled: true, overrideEnabled: false, effectiveEnabled: false, choice: 'off' },
    // Global off + Bot explicit off -> effective off
    { globalEnabled: false, overrideEnabled: false, effectiveEnabled: false, choice: 'off' },
  ];

  for (const c of cases) {
    const resolved = resolveBotAutoLearning(
      makeStatus({
        policy: {
          globalEnabled: c.globalEnabled,
          globalRevision: 2,
          overrideEnabled: c.overrideEnabled,
          effectiveEnabled: c.effectiveEnabled,
          enabledEpoch: c.effectiveEnabled ? 4 : null,
        },
        reviewEnabled: c.effectiveEnabled,
      }),
    );
    assert.deepEqual(resolved, {
      supported: true,
      globalEnabled: c.globalEnabled,
      globalRevision: 2,
      overrideEnabled: c.overrideEnabled,
      effectiveEnabled: c.effectiveEnabled,
      choice: c.choice,
    });
  }
});

test('resolveBotAutoLearning falls back cleanly when an older Center omits status.policy', () => {
  const off = resolveBotAutoLearning(makeStatus({ reviewEnabled: false }));
  assert.deepEqual(off, {
    supported: false,
    globalEnabled: false,
    globalRevision: null,
    overrideEnabled: false,
    effectiveEnabled: false,
    choice: 'off',
  });

  const on = resolveBotAutoLearning(makeStatus({ reviewEnabled: true }));
  assert.deepEqual(on, {
    supported: false,
    globalEnabled: true,
    globalRevision: null,
    overrideEnabled: true,
    effectiveEnabled: true,
    choice: 'on',
  });

  const omitted = resolveBotAutoLearning(makeStatus({ reviewEnabled: undefined }));
  assert.equal(omitted.supported, false);
  assert.equal(omitted.effectiveEnabled, true);
  assert.equal(omitted.choice, 'on');
});

test('error classifiers distinguish unsupported legacy Centers from CAS conflicts and auth errors', () => {
  for (const err of [
    new CenterApiError('NOT_FOUND', 'Route not found', 404),
    new CenterApiError('NOT_IMPLEMENTED', 'Not implemented', 501),
    new CenterApiError('METHOD_NOT_FOUND', 'Method not found', 400),
    { status: 501, code: 'HTTP_ERROR', message: 'Request failed (501)' },
  ]) {
    assert.equal(isUnsupportedLearningPolicyError(err), true);
    assert.equal(isLearningRevisionConflictError(err), false);
  }

  for (const err of [
    new CenterApiError('REVISION_CONFLICT', 'Revision mismatch', 409),
    { status: 409, code: 'HTTP_ERROR', message: 'Conflict' },
    { code: 'REVISION_CONFLICT', message: 'stale' },
  ]) {
    assert.equal(isLearningRevisionConflictError(err), true);
    assert.equal(isUnsupportedLearningPolicyError(err), false);
  }

  for (const err of [
    new CenterApiError('FORBIDDEN', 'Denied', 403),
    new CenterApiError('UNAUTHORIZED', 'Login required', 401),
    new CenterApiError('INTERNAL_ERROR', 'Boom', 500),
  ]) {
    assert.equal(isUnsupportedLearningPolicyError(err), false);
    assert.equal(isLearningRevisionConflictError(err), false);
  }
});

test('localized policy copy reflects real intervals (including 10000) and global scope boundaries', () => {
  const inheritedOff = resolveBotAutoLearning(
    makeStatus({
      policy: { globalEnabled: false, globalRevision: 0, overrideEnabled: null, effectiveEnabled: false, enabledEpoch: null },
    }),
  );
  assert.match(formatBotAutoLearningSummary(inheritedOff, zhT), /已关闭.*跟随全局/);
  assert.match(formatBotAutoLearningSummary(inheritedOff, enT), /Off.*Global/);
  assert.match(formatBotAutoLearningDescription(inheritedOff, baseSettings, zhT), /复盘.*提炼.*整理/);
  assert.match(formatBotAutoLearningDescription(inheritedOff, baseSettings, enT), /review.*extraction.*curation/i);

  const overrideOnWith10000 = resolveBotAutoLearning(
    makeStatus({
      policy: { globalEnabled: false, globalRevision: 0, overrideEnabled: true, effectiveEnabled: true, enabledEpoch: 1 },
      reviewEnabled: true,
      skillEvery: 10000,
    }),
  );
  const settingsWith10000 = { ...baseSettings, review: { ...baseSettings.review, enabled: true, skillEvery: 10000 } };
  assert.match(formatBotAutoLearningSummary(overrideOnWith10000, zhT), /已开启.*仅本 Bot/);
  assert.match(formatBotAutoLearningDescription(overrideOnWith10000, settingsWith10000, zhT), /10000/);
  assert.match(formatBotAutoLearningDescription(overrideOnWith10000, settingsWith10000, enT), /10000/);

  assert.match(formatGlobalLearningScopeNote(false, zhT), /默认关闭.*跟随全局.*现有和未来/);
  assert.match(formatGlobalLearningScopeNote(false, enT), /Off by default.*existing and future Bots/i);
  assert.match(formatGlobalLearningScopeNote(true, zhT), /跟随全局.*现有和未来/);
  assert.match(formatGlobalLearningScopeNote(true, enT), /existing and future Bots/i);
});

test('createCenterApi wires GET/PUT /api/learning-policy with CSRF and per-Bot nullable review.enabled', async () => {
  const seen = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    seen.push({ method: init.method, url: String(url), csrf: headers.get('x-csrf-token'), body });

    if (url === '/api/learning-policy' && init.method === 'GET') {
      return new Response(JSON.stringify({ enabled: false, revision: 0, enabledEpoch: 0, updatedAt: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/learning-policy' && init.method === 'PUT') {
      if (body.expectedRevision !== 0) {
        return new Response(JSON.stringify({ error: { code: 'REVISION_CONFLICT', message: 'Revision does not match' } }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ enabled: body.enabled, revision: 1, enabledEpoch: 1, updatedAt: '2026-12-21T00:00:00Z' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/devices/dev-1/bots/bot-1/learning' && init.method === 'POST') {
      return new Response(JSON.stringify({
        settings: { ...baseSettings, revision: body.expectedRevision + 1, review: { ...baseSettings.review, enabled: false } },
        policy: { globalEnabled: false, globalRevision: 0, overrideEnabled: body.config.review.enabled, effectiveEnabled: false, enabledEpoch: null },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found' } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const transport = createFetchCenterTransport();
    const api = createCenterApi(transport);

    const initial = await api.getLearningPolicy();
    assert.deepEqual(initial, { enabled: false, revision: 0, enabledEpoch: 0, updatedAt: null });

    // PUT fails closed without CSRF token (standalone center-web safety).
    await assert.rejects(
      () => api.putLearningPolicy({ expectedRevision: 0, enabled: true }),
      err => err instanceof CenterApiError && err.code === 'CSRF_INVALID' && err.status === 403,
    );

    transport.setCsrfToken('csrf-ok');
    const updated = await api.putLearningPolicy({ expectedRevision: 0, enabled: true });
    assert.equal(updated.enabled, true);
    assert.equal(updated.revision, 1);

    // CAS mismatch surfaces as CenterApiError recognized by isLearningRevisionConflictError.
    await assert.rejects(
      () => api.putLearningPolicy({ expectedRevision: 99, enabled: false }),
      err => err instanceof CenterApiError && isLearningRevisionConflictError(err),
    );

    // Per-Bot configure sends explicit null to restore following global and returns policy.
    const configured = await api.configureBotLearning('dev-1', 'bot-1', 3, { review: { enabled: null } });
    assert.equal(configured.settings.revision, 4);
    assert.equal(configured.policy?.overrideEnabled, null);

    assert.deepEqual(seen.map(s => [s.method, s.url, s.csrf]), [
      ['GET', '/api/learning-policy', null],
      ['PUT', '/api/learning-policy', 'csrf-ok'],
      ['PUT', '/api/learning-policy', 'csrf-ok'],
      ['POST', '/api/devices/dev-1/bots/bot-1/learning', 'csrf-ok'],
    ]);
    assert.deepEqual(seen[3].body, {
      action: 'configure',
      expectedRevision: 3,
      config: { review: { enabled: null } },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('frontend removes fake skill extraction toggle/lastSkillEvery/10000 hack and shares one per-Bot control', () => {
  const usePolicySrc = read('../src/learning/useLearningPolicy.ts');
  const controlSrc = read('../src/learning/BotAutoLearningControl.tsx');
  const skillsPageSrc = read('../src/bot-settings/BotSkillsPage.tsx');
  const devicesTabSrc = read('../src/center-admin/DevicesTab.tsx');
  const capabilitiesTabSrc = read('../src/center-admin/CapabilitiesTab.tsx');
  const learningCss = read('../src/learning/learning-policy.css');

  for (const [name, src] of [
    ['useLearningPolicy.ts', usePolicySrc],
    ['BotAutoLearningControl.tsx', controlSrc],
    ['BotSkillsPage.tsx', skillsPageSrc],
    ['DevicesTab.tsx', devicesTabSrc],
  ]) {
    assert.doesNotMatch(src, /\blastSkillEvery\b/, `${name} must not retain lastSkillEvery`);
    assert.doesNotMatch(src, /\btoggleExtract\b/, `${name} must not retain toggleExtract`);
    assert.doesNotMatch(src, /\bskillDirty\b/, `${name} must not retain skillDirty`);
    assert.doesNotMatch(src, /\bautoExtractEnabled\b/, `${name} must not retain autoExtractEnabled`);
    assert.doesNotMatch(src, /skillEvery\s*(?:<|>=|===|!==)\s*1000\b/, `${name} must not infer toggle from skillEvery threshold`);
    assert.doesNotMatch(src, /:\s*10000\b/, `${name} must not write 10000 as a fake toggle`);
    assert.doesNotMatch(src, /自动提炼|auto-extract/i, `${name} must not retain stale auto-extraction switch copy`);
  }

  // Single shared component used by both BotSkillsPage and DevicesTab.
  assert.match(skillsPageSrc, /<BotAutoLearningControl\b[^>]*variant="skills"/);
  assert.match(devicesTabSrc, /<BotAutoLearningControl\b[^>]*variant="center"/);
  assert.match(controlSrc, /<Segmented<BotAutoLearningChoice>/);
  assert.match(controlSrc, /policy\.setAutoLearning\(choiceToOverride\(/);

  // CapabilitiesTab wires global switch cleanly with CAS reload and legacy Center degradation.
  assert.match(capabilitiesTabSrc, /api\.getLearningPolicy\(/);
  assert.match(capabilitiesTabSrc, /api\.putLearningPolicy\(\{/);
  assert.match(capabilitiesTabSrc, /expectedRevision:\s*learningPolicy\.revision/);
  assert.match(capabilitiesTabSrc, /isLearningRevisionConflictError/);
  assert.match(capabilitiesTabSrc, /isUnsupportedLearningPolicyError/);
  assert.match(capabilitiesTabSrc, /formatGlobalLearningScopeNote/);

  // UI literals & minimum WebView compatibility gates.
  assert.equal(countCssLiterals(learningCss, 'web/src/learning/learning-policy.css'), 0);
  assert.doesNotMatch(learningCss, /\bcolor-mix\s*\(/i, 'Avoid color-mix() for minimum WebView compatibility');
  assert.equal(countTsxCjkLines(controlSrc), 0, 'BotAutoLearningControl.tsx must translate every CJK line');
  assert.equal(countTsxCjkLines(skillsPageSrc), 0, 'BotSkillsPage.tsx must translate every CJK line');
  assert.equal(countTsxCjkLines(devicesTabSrc), 0, 'DevicesTab.tsx must translate every CJK line');
  assert.equal(countTsxCjkLines(capabilitiesTabSrc), 0, 'CapabilitiesTab.tsx must translate every CJK line');
});
