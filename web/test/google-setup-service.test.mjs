import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GOOGLE_CONSOLE_ORIGIN,
  GOOGLE_SETUP_STEPS,
  advanceGoogleConsole,
  buildGoogleStepUrls,
  deriveCenterBrandingLinks,
  isValidGoogleProjectId,
  readGoogleConsoleAddress,
  withGoogleAccount,
} from '../../host-core/google-setup/console.js';
import { openGoogleSetupStore } from '../../host-core/google-setup/store.js';
import {
  SETUP_ERROR_CODES,
  assertNoSecretMaterial,
  createGoogleSetupService,
} from '../../host-core/google-setup/service.js';
import { BASE_BEHAVIOR_PROMPT } from '../../host-core/bot-prompt.js';
import { loadSkillFromFile } from '../../host-core/third-party/pi-skills.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PUBLIC_URL = 'https://center.example.com';
const REDIRECT_URI = `${PUBLIC_URL}/api/oauth/google/callback`;

function makeTempRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pibot-google-setup-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeFixture(t, options = {}) {
  const dataRoot = makeTempRoot(t);
  let clock = options.startTime ?? 1_800_000_000_000;
  let foreground = options.foreground ?? true;
  let centerState = options.center ?? {
    reachable: true,
    publicUrl: PUBLIC_URL,
    client: { configured: false, redirectUri: REDIRECT_URI },
    accounts: [],
  };
  const wakeups = [];
  const publishedDetails = [];

  const service = createGoogleSetupService({
    dataRoot,
    getCenterGoogleStatus: async () => {
      if (typeof centerState === 'function') return centerState();
      return centerState;
    },
    enqueueCardAnswerTurn: async (botId, text) => {
      wakeups.push({ botId, text });
    },
    isForegroundUserTurn: async () => foreground,
    resolveBotIdentity: async (conversationId) => {
      if (conversationId === 101) return 'bot-alpha';
      if (conversationId === 202) return { botId: 'bot-beta' };
      throw Object.assign(new Error('unknown conversation'), { code: 'BOT_CONTEXT_REQUIRED' });
    },
    now: () => {
      clock += 10;
      return clock;
    },
  });

  t.after(() => {
    service.close();
  });

  const ext = service.toolsForBot();
  const tool = ext.tools[0];

  async function runTool(args, conversationId = 101) {
    const api = {
      conversationId,
      async details(payload) {
        publishedDetails.push(payload);
      },
    };
    return tool.execute(args, api, {});
  }

  return {
    dataRoot,
    service,
    ext,
    tool,
    wakeups,
    publishedDetails,
    runTool,
    setCenter(next) {
      centerState = next;
    },
    setForeground(value) {
      foreground = value;
    },
  };
}

test('console.js validates project IDs, derives Center branding links, and formats step URLs', () => {
  assert.equal(GOOGLE_CONSOLE_ORIGIN, 'https://console.cloud.google.com');
  assert.deepEqual(GOOGLE_SETUP_STEPS, ['project', 'apis', 'auth_platform', 'client', 'connect']);

  assert.equal(isValidGoogleProjectId('a1234b'), true);
  assert.equal(isValidGoogleProjectId('my-pibot-project-2026'), true);
  assert.equal(isValidGoogleProjectId(`a${'b'.repeat(61)}c`), true);
  assert.equal(isValidGoogleProjectId('a123b'), false);
  assert.equal(isValidGoogleProjectId(`a${'b'.repeat(62)}c`), false);
  assert.equal(isValidGoogleProjectId('My-Project-1'), false);
  assert.equal(isValidGoogleProjectId('1-project-id'), false);
  assert.equal(isValidGoogleProjectId('my-project-'), false);
  assert.equal(isValidGoogleProjectId(null), false);

  assert.deepEqual(deriveCenterBrandingLinks('https://center.example.com/api/oauth/google/callback'), {
    origin: 'https://center.example.com',
    isHttps: true,
    homePage: 'https://center.example.com',
    privacyPolicy: 'https://center.example.com/privacy',
    authorizedDomain: 'center.example.com',
    redirectUri: 'https://center.example.com/api/oauth/google/callback',
  });
  assert.deepEqual(deriveCenterBrandingLinks('http://127.0.0.1:8787'), {
    origin: 'http://127.0.0.1:8787',
    isHttps: false,
    homePage: 'http://127.0.0.1:8787',
    privacyPolicy: 'http://127.0.0.1:8787/privacy',
    authorizedDomain: '127.0.0.1',
    redirectUri: 'http://127.0.0.1:8787/api/oauth/google/callback',
  });
  assert.equal(deriveCenterBrandingLinks('https://onorca.dev'), null);
  assert.equal(deriveCenterBrandingLinks('https://demo.ONORCA.dev/path'), null);
  assert.equal(deriveCenterBrandingLinks('javascript:alert(1)'), null);
  assert.equal(deriveCenterBrandingLinks('https://user:pass@center.example.com'), null);
  assert.equal(deriveCenterBrandingLinks('not-a-url'), null);

  assert.equal(
    withGoogleAccount('https://console.cloud.google.com/projectcreate', 'alice@example.com'),
    'https://console.cloud.google.com/projectcreate?authuser=alice%40example.com',
  );
  assert.equal(
    withGoogleAccount('https://console.cloud.google.com/projectcreate', 'not-an-email'),
    'https://console.cloud.google.com/projectcreate',
  );

  const urls = buildGoogleStepUrls({
    choices: ['gmail'],
    projectId: 'my-pibot-1',
    account: 'alice@example.com',
  });
  assert.equal(urls.project, 'https://console.cloud.google.com/projectcreate?authuser=alice%40example.com');
  assert.equal(
    urls.auth_platform,
    'https://console.cloud.google.com/auth/overview?project=my-pibot-1&authuser=alice%40example.com',
  );
  assert.equal(
    urls.audience,
    'https://console.cloud.google.com/auth/audience?project=my-pibot-1&authuser=alice%40example.com',
  );
  assert.equal(
    urls.client,
    'https://console.cloud.google.com/auth/clients/create?project=my-pibot-1&authuser=alice%40example.com',
  );

  const apisUrl = new URL(urls.apis);
  assert.equal(apisUrl.pathname, '/flows/enableapi');
  assert.equal(apisUrl.searchParams.get('project'), 'my-pibot-1');
  assert.equal(apisUrl.searchParams.get('authuser'), 'alice@example.com');
  const apiIds = (apisUrl.searchParams.get('apiid') ?? '').split(',');
  for (const requiredApi of [
    'gmailmcp.googleapis.com',
    'gmail.googleapis.com',
    'calendarmcp.googleapis.com',
    'calendar-json.googleapis.com',
    'drivemcp.googleapis.com',
    'drive.googleapis.com',
    'docsmcp.googleapis.com',
    'docs.googleapis.com',
    'sheetsmcp.googleapis.com',
    'sheets.googleapis.com',
    'people.googleapis.com',
  ]) {
    assert.ok(apiIds.includes(requiredApi), `expected ${requiredApi} in one-shot enable URL`);
  }

  // Invalid projectId is omitted rather than interpolated.
  const withoutProject = buildGoogleStepUrls({ projectId: 'INVALID_ID' });
  assert.equal(new URL(withoutProject.client).searchParams.get('project'), null);
});

test('console.js parses Google Console & Accounts addresses and folds step transitions accurately', () => {
  assert.deepEqual(
    readGoogleConsoleAddress('https://console.cloud.google.com/projectcreate'),
    { projectId: null, page: 'project-create' },
  );
  assert.deepEqual(
    readGoogleConsoleAddress('https://console.cloud.google.com/flows/enableapi?apiid=gmailmcp.googleapis.com&project=my-proj-1'),
    { projectId: 'my-proj-1', page: 'enable-flow' },
  );
  assert.deepEqual(
    readGoogleConsoleAddress('https://console.cloud.google.com/apis/enableflow?apiid=gmailmcp.googleapis.com&project=my-proj-1'),
    { projectId: 'my-proj-1', page: 'enable-flow' },
  );
  assert.deepEqual(
    readGoogleConsoleAddress('https://console.cloud.google.com/apis/dashboard?project=my-proj-1'),
    { projectId: 'my-proj-1', page: 'apis' },
  );
  assert.deepEqual(
    readGoogleConsoleAddress('https://console.cloud.google.com/auth/overview/create?project=my-proj-1'),
    { projectId: 'my-proj-1', page: 'branding-wizard' },
  );
  assert.deepEqual(
    readGoogleConsoleAddress('https://console.cloud.google.com/auth/overview?project=my-proj-1'),
    { projectId: 'my-proj-1', page: 'branding-overview' },
  );
  assert.deepEqual(
    readGoogleConsoleAddress('https://console.cloud.google.com/auth/audience?project=my-proj-1'),
    { projectId: 'my-proj-1', page: 'audience' },
  );
  assert.deepEqual(
    readGoogleConsoleAddress('https://console.cloud.google.com/auth/clients/create?project=my-proj-1'),
    { projectId: 'my-proj-1', page: 'client-create' },
  );
  assert.deepEqual(
    readGoogleConsoleAddress('https://console.cloud.google.com/auth/clients/12345.apps.googleusercontent.com?project=my-proj-1'),
    { projectId: 'my-proj-1', page: 'clients' },
  );
  assert.deepEqual(
    readGoogleConsoleAddress('https://accounts.google.com/v3/signin/rejected?dsh=123'),
    { projectId: null, page: 'sign-in-refused' },
  );
  assert.deepEqual(
    readGoogleConsoleAddress('https://accounts.google.com/o/oauth2/auth?error=disallowed_useragent'),
    { projectId: null, page: 'sign-in-refused' },
  );
  assert.deepEqual(
    readGoogleConsoleAddress('http://console.cloud.google.com/projectcreate'),
    { projectId: null, page: 'other' },
  );

  // Full progression fold: project-create -> project detected -> enable-flow -> apis -> branding-wizard -> client-create
  let progress = advanceGoogleConsole(undefined, 'https://console.cloud.google.com/projectcreate?project=old-proj-1');
  assert.deepEqual(progress.done, []);
  assert.equal(progress.projectId, null);
  assert.ok(progress.seen.includes('project-create'));

  progress = advanceGoogleConsole(progress, 'https://console.cloud.google.com/welcome?project=new-proj-2');
  assert.deepEqual(progress.done, ['project']);
  assert.equal(progress.projectId, 'new-proj-2');

  progress = advanceGoogleConsole(progress, 'https://console.cloud.google.com/apis/enableflow?apiid=gmailmcp.googleapis.com&project=new-proj-2');
  assert.deepEqual(progress.done, ['project']);

  progress = advanceGoogleConsole(progress, 'https://console.cloud.google.com/apis/dashboard?project=new-proj-2');
  assert.deepEqual(progress.done, ['project', 'apis']);

  progress = advanceGoogleConsole(progress, 'https://console.cloud.google.com/auth/overview/create?project=new-proj-2');
  assert.deepEqual(progress.done, ['project', 'apis']);

  progress = advanceGoogleConsole(progress, 'https://console.cloud.google.com/auth/clients/create?project=new-proj-2');
  assert.deepEqual(progress.done, ['project', 'apis', 'auth_platform']);

  // Direct jump to enable-flow with valid projectId ticks `project` immediately.
  const direct = advanceGoogleConsole(undefined, 'https://console.cloud.google.com/flows/enableapi?project=direct-proj-9');
  assert.deepEqual(direct.done, ['project']);
  assert.equal(direct.projectId, 'direct-proj-9');

  // Sign-in refusal toggles true on accounts.google.com rejection and clears once Console is reached.
  let refused = advanceGoogleConsole(undefined, 'https://accounts.google.com/v3/signin/rejected');
  assert.equal(refused.signInRefused, true);
  refused = advanceGoogleConsole(refused, 'https://console.cloud.google.com/auth/overview?project=direct-proj-9');
  assert.equal(refused.signInRefused, false);
});

test('store.js atomically persists whitelisted metadata at <dataRoot>/google-setup/runs.json', (t) => {
  const dataRoot = makeTempRoot(t);
  const store1 = openGoogleSetupStore({ dataRoot });
  const saved = store1.set(
    'bot-1',
    {
      id: 'run-1',
      botId: 'bot-1',
      state: 'running',
      step: 'apis',
      steps: { project: 'done', apis: 'pending', auth_platform: 'pending', client: 'pending', connect: 'pending' },
      services: ['calendar', 'gmail'],
      projectId: 'my-proj-1',
      account: 'alice@example.com',
      replaceClient: false,
      signInRefused: false,
      keyMissed: null,
      baselineClientSavedAt: null,
      startedAt: 1000,
      updatedAt: 1010,
      revision: 2,
      // Attempted extra sensitive fields must be stripped before persistence.
      clientSecret: 'GOCSPX-should-never-persist',
      rawUrl: 'https://console.cloud.google.com/auth/clients?code=secret',
    },
    { consoleSeen: ['project-create', 'other', 'enable-flow', 'not-a-page'] },
  );

  assert.deepEqual(saved.services, ['gmail', 'calendar']);
  assert.equal(Object.hasOwn(saved, 'clientSecret'), false);
  assert.equal(Object.hasOwn(saved, 'rawUrl'), false);

  const dirFiles = readdirSync(join(dataRoot, 'google-setup'));
  assert.deepEqual(dirFiles, ['runs.json']);
  const diskText = readFileSync(join(dataRoot, 'google-setup', 'runs.json'), 'utf8');
  assert.equal(diskText.includes('GOCSPX-'), false);
  assert.equal(diskText.includes('rawUrl'), false);
  store1.close();

  // Reopen verifies persistence & whitelisted consoleSeen recovery.
  const store2 = openGoogleSetupStore({ dataRoot });
  const reloaded = store2.get('bot-1');
  assert.deepEqual(reloaded, saved);
  assert.deepEqual(store2.getConsoleSeen('run-1'), ['project-create', 'enable-flow']);
  assert.equal(store2.delete('bot-1'), true);
  assert.equal(store2.get('bot-1'), null);
  assert.deepEqual(store2.getConsoleSeen('run-1'), []);
  store2.close();

  // Corrupt JSON degrades safely instead of crashing startup.
  writeFileSync(join(dataRoot, 'google-setup', 'runs.json'), '{not-valid-json', 'utf8');
  const store3 = openGoogleSetupStore({ dataRoot });
  assert.equal(store3.get('bot-1'), null);
  store3.close();
});

test('service.js rejects secret material across all patterns in both tool and owner control paths', async (t) => {
  const { service, runTool } = makeFixture(t);
  assert.deepEqual(SETUP_ERROR_CODES, [
    'SETUP_FORBIDDEN',
    'SETUP_SECRET_REJECTED',
    'SETUP_BACKGROUND_FORBIDDEN',
    'SETUP_NOT_FOUND',
    'SETUP_INVALID_STATE',
    'SETUP_CENTER_UNAVAILABLE',
  ]);

  const secretSamples = [
    'GOCSPX-supersecret123',
    'ya29.a0AfH6SM-token',
    '1//0gRefreshTokenValue',
    '{"web":{"client_secret":"abc"}}',
    'refresh_token=xyz',
    'access_token=xyz',
    'https://center.example.com/api/oauth/google/callback?state=abc',
    'code=4/0AX4XfWh',
    '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----',
  ];

  for (const sample of secretSamples) {
    assert.throws(() => assertNoSecretMaterial(sample), { code: 'SETUP_SECRET_REJECTED' });
  }

  // Tool rejects secret material with structured error result.
  const toolRes = await runTool({ action: 'start', account: 'GOCSPX-leak@example.com' });
  assert.equal(toolRes.isError, true);
  assert.equal(JSON.parse(toolRes.output[0].text).code, 'SETUP_SECRET_REJECTED');

  // Control rejects secret material in syncConsole url and advance keyMissedReason.
  const started = await service.control({ action: 'start', botId: 'bot-alpha' }, { trustedOwner: true });
  await assert.rejects(
    service.control(
      { action: 'syncConsole', botId: 'bot-alpha', runId: started.run.id, url: `${REDIRECT_URI}?code=4/0A&state=1` },
      'owner',
    ),
    { code: 'SETUP_SECRET_REJECTED' },
  );
  await assert.rejects(
    service.control(
      {
        action: 'advance',
        botId: 'bot-alpha',
        runId: started.run.id,
        step: 'client',
        keyMissedReason: 'pasted "client_secret" here',
      },
      { trustedOwner: true },
    ),
    { code: 'SETUP_SECRET_REJECTED' },
  );
});

test('service.js enforces foreground-only tool execution, verified botId, and trusted owner control', async (t) => {
  const { service, runTool, setForeground } = makeFixture(t);

  // Background turns (mail/calendar/webhook/schedule) are strictly forbidden.
  setForeground(false);
  const bgRes = await runTool({ action: 'start' });
  assert.equal(bgRes.isError, true);
  assert.equal(JSON.parse(bgRes.output[0].text).code, 'SETUP_BACKGROUND_FORBIDDEN');

  // Unverified conversation identity fails closed.
  setForeground(true);
  const badConvRes = await runTool({ action: 'show' }, 999);
  assert.equal(badConvRes.isError, true);
  assert.equal(JSON.parse(badConvRes.output[0].text).code, 'SETUP_FORBIDDEN');

  // Untrusted authority is rejected by control().
  await assert.rejects(
    service.control({ action: 'status', botId: 'bot-alpha' }, { trustedOwner: false }),
    { code: 'SETUP_FORBIDDEN' },
  );
  await assert.rejects(
    service.control({ action: 'status', botId: 'bot-alpha' }, 'bot'),
    { code: 'SETUP_FORBIDDEN' },
  );

  // Object identity `{ botId }` from resolveBotIdentity also resolves cleanly.
  const betaRes = await runTool({ action: 'start', services: ['gmail'] }, 202);
  assert.equal(betaRes.isError, undefined);
  assert.equal(betaRes.details.presentation.botId, 'bot-beta');
});

test('service.js drives full setup lifecycle with syncConsole, authoritative client/connect verification, and wakeups', async (t) => {
  const { dataRoot, service, ext, wakeups, publishedDetails, runTool, setCenter } = makeFixture(t);
  assert.equal(ext.name, 'host.google-setup');

  // `show` before any run reports status without creating a run or presentation.
  const initialShow = await runTool({ action: 'show' });
  assert.equal(initialShow.isError, undefined);
  assert.equal(initialShow.details, undefined);
  assert.equal(publishedDetails.length, 0);

  // `start` opens a new run on `project` and publishes rich presentation.
  const startedTool = await runTool({ action: 'start', services: ['gmail', 'calendar'] });
  assert.equal(startedTool.isError, undefined);
  assert.equal(startedTool.details.presentation.kind, 'google-setup');
  assert.equal(startedTool.details.presentation.version, 1);
  assert.equal(startedTool.details.presentation.installationId, 'host.google-setup');
  assert.equal(startedTool.details.presentation.botId, 'bot-alpha');
  assert.equal(startedTool.details.presentation.state, 'running');
  assert.equal(startedTool.details.presentation.step, 'project');
  assert.deepEqual(startedTool.details.presentation.services, ['gmail', 'calendar']);
  assert.equal(publishedDetails.length, 1);
  const runId = startedTool.details.presentation.runId;

  // Passive `syncConsole` URL folding updates project/apis/auth_platform without persisting raw URLs.
  let ctrl = await service.control(
    { action: 'syncConsole', botId: 'bot-alpha', runId, url: 'https://console.cloud.google.com/projectcreate' },
    { trustedOwner: true },
  );
  assert.equal(ctrl.run.step, 'project');
  assert.equal(ctrl.brandingLinks.redirectUri, REDIRECT_URI);

  ctrl = await service.control(
    { action: 'syncConsole', botId: 'bot-alpha', runId, url: 'https://console.cloud.google.com/flows/enableapi?apiid=gmailmcp.googleapis.com&project=my-pibot-7' },
    { trustedOwner: true },
  );
  assert.equal(ctrl.run.projectId, 'my-pibot-7');
  assert.equal(ctrl.run.steps.project, 'done');
  assert.equal(ctrl.run.step, 'apis');

  ctrl = await service.control(
    { action: 'syncConsole', botId: 'bot-alpha', runId, url: 'https://console.cloud.google.com/auth/overview/create?project=my-pibot-7' },
    { trustedOwner: true },
  );
  assert.equal(ctrl.run.steps.apis, 'done');
  assert.equal(ctrl.run.step, 'auth_platform');

  ctrl = await service.control(
    { action: 'syncConsole', botId: 'bot-alpha', runId, url: 'https://console.cloud.google.com/auth/clients/create?project=my-pibot-7' },
    { trustedOwner: true },
  );
  assert.equal(ctrl.run.steps.auth_platform, 'done');
  assert.equal(ctrl.run.step, 'client');

  // Verify raw Console URLs were never written to disk.
  const diskRuns = readFileSync(join(dataRoot, 'google-setup', 'runs.json'), 'utf8');
  assert.equal(diskRuns.includes('https://console.cloud.google.com'), false);
  assert.equal(diskRuns.includes('apiid='), false);

  // `advance` step='client' must reject while Center still has no client configured.
  await assert.rejects(
    service.control({ action: 'advance', botId: 'bot-alpha', runId, step: 'client' }, 'owner'),
    { code: 'SETUP_INVALID_STATE' },
  );
  assert.equal(wakeups.length, 0);

  // Reporting `keyMissedReason` records the note without marking `client` done.
  ctrl = await service.control(
    {
      action: 'advance',
      botId: 'bot-alpha',
      runId,
      step: 'client',
      keyMissedReason: 'Download window closed before JSON capture',
    },
    'owner',
  );
  assert.equal(ctrl.run.steps.client, 'pending');
  assert.equal(ctrl.run.keyMissed, 'Download window closed before JSON capture');

  // Once Center actually stores the Web OAuth client, `advance` step='client' succeeds and wakes Bot.
  setCenter({
    reachable: true,
    publicUrl: PUBLIC_URL,
    client: {
      configured: true,
      clientId: '12345.apps.googleusercontent.com',
      projectId: 'my-pibot-7',
      redirectUri: REDIRECT_URI,
      savedAt: 1000,
    },
    accounts: [],
  });
  ctrl = await service.control({ action: 'advance', botId: 'bot-alpha', runId, step: 'client' }, 'owner');
  assert.equal(ctrl.run.steps.client, 'done');
  assert.equal(ctrl.run.step, 'connect');
  assert.equal(ctrl.run.keyMissed, null);
  assert.equal(wakeups.length, 1);
  assert.deepEqual(wakeups[0], {
    botId: 'bot-alpha',
    text: '[Google Setup] Web OAuth client imported in Center; ready for Google account sign-in.',
  });

  // Bot `done` MUST reject while no account is connected (never trusts chat claim).
  const prematureDone = await runTool({ action: 'done' });
  assert.equal(prematureDone.isError, true);
  assert.equal(JSON.parse(prematureDone.output[0].text).code, 'SETUP_INVALID_STATE');

  // Owner `advance` step='connect' MUST reject when no connected account exists in Center.
  await assert.rejects(
    service.control({ action: 'advance', botId: 'bot-alpha', runId, step: 'connect' }, 'owner'),
    { code: 'SETUP_INVALID_STATE' },
  );

  // Connected account with Calendar still api-disabled wakes Bot but does NOT mark run done.
  setCenter({
    reachable: true,
    publicUrl: PUBLIC_URL,
    client: {
      configured: true,
      clientId: '12345.apps.googleusercontent.com',
      projectId: 'my-pibot-7',
      redirectUri: REDIRECT_URI,
      savedAt: 1000,
    },
    accounts: [
      {
        id: 'sub-1',
        email: 'alice@example.com',
        status: 'connected',
        choices: ['gmail', 'calendar'],
        checkedAt: 1050,
        services: [
          { service: 'gmail', state: 'ready' },
          { service: 'calendar', state: 'api-disabled' },
        ],
      },
    ],
  });
  ctrl = await service.control({ action: 'advance', botId: 'bot-alpha', runId, step: 'connect' }, 'owner');
  assert.equal(ctrl.run.state, 'running');
  assert.equal(ctrl.run.steps.connect, 'pending');
  assert.equal(wakeups.length, 2);
  assert.deepEqual(wakeups[1], {
    botId: 'bot-alpha',
    text: '[Google Setup] Google account authorization completed in system browser; run google_setup show to verify service readiness.',
  });

  // Once both Gmail & Calendar are ready, `advance` step='connect' marks done and `google_setup done` succeeds.
  setCenter({
    reachable: true,
    publicUrl: PUBLIC_URL,
    client: {
      configured: true,
      clientId: '12345.apps.googleusercontent.com',
      projectId: 'my-pibot-7',
      redirectUri: REDIRECT_URI,
      savedAt: 1000,
    },
    accounts: [
      {
        id: 'sub-1',
        email: 'alice@example.com',
        status: 'connected',
        choices: ['gmail', 'calendar'],
        checkedAt: 1100,
        services: [
          { service: 'gmail', state: 'ready' },
          { service: 'calendar', state: 'ready' },
        ],
      },
    ],
  });
  ctrl = await service.control({ action: 'advance', botId: 'bot-alpha', runId, step: 'connect' }, 'owner');
  assert.equal(ctrl.run.steps.connect, 'done');
  assert.equal(ctrl.run.state, 'done');

  const verifiedDone = await runTool({ action: 'done' });
  assert.equal(verifiedDone.isError, undefined);
  assert.equal(verifiedDone.details.presentation.state, 'done');
});

test('service.js handles pre-configured Center client skip and invalid-client replaceClient recovery', async (t) => {
  const { service, wakeups, runTool, setCenter } = makeFixture(t, {
    center: {
      reachable: true,
      publicUrl: PUBLIC_URL,
      client: {
        configured: true,
        clientId: 'old-client.apps.googleusercontent.com',
        projectId: 'existing-proj-1',
        redirectUri: REDIRECT_URI,
        savedAt: 1000,
      },
      accounts: [],
    },
  });

  // Pre-configured valid client skips directly to `connect` with client='skipped'.
  const started = await runTool({ action: 'start', services: ['gmail'] });
  assert.equal(started.details.presentation.step, 'connect');
  assert.equal(started.details.presentation.replaceClient, undefined);
  let status = await service.control({ action: 'status', botId: 'bot-alpha' }, 'owner');
  assert.equal(status.run.steps.project, 'skipped');
  assert.equal(status.run.steps.apis, 'skipped');
  assert.equal(status.run.steps.auth_platform, 'skipped');
  assert.equal(status.run.steps.client, 'skipped');
  assert.equal(status.run.step, 'connect');

  // Account connects, but Center probes MCP and reports `invalid-client` (missing AI-powered agent).
  setCenter({
    reachable: true,
    publicUrl: PUBLIC_URL,
    client: {
      configured: true,
      clientId: 'old-client.apps.googleusercontent.com',
      projectId: 'existing-proj-1',
      redirectUri: REDIRECT_URI,
      savedAt: 1000,
    },
    accounts: [
      {
        id: 'sub-1',
        email: 'alice@example.com',
        status: 'connected',
        choices: ['gmail'],
        checkedAt: 1050,
        services: [{ service: 'gmail', state: 'invalid-client', detail: 'Enable AI-powered agent' }],
      },
    ],
  });

  status = await service.control({ action: 'status', botId: 'bot-alpha' }, 'owner');
  assert.equal(status.center.client.invalid, true);
  assert.equal(status.run.replaceClient, true);
  assert.equal(status.run.baselineClientSavedAt, 1000);
  assert.equal(status.run.steps.client, 'pending');
  assert.equal(status.run.step, 'client');

  // `google_setup show` surfaces `replaceClient: true` on presentation and clear replacement guidance.
  const shown = await runTool({ action: 'show' });
  assert.equal(shown.details.presentation.replaceClient, true);
  assert.equal(shown.details.presentation.step, 'client');
  assert.match(shown.output[0].text, /invalid-client|AI-powered agent/i);

  // `advance` step='client' must reject until a NEW client (`savedAt !== 1000`) is saved.
  await assert.rejects(
    service.control({ action: 'advance', botId: 'bot-alpha', runId: status.run.id, step: 'client' }, 'owner'),
    { code: 'SETUP_INVALID_STATE' },
  );

  // User creates & imports a new Web OAuth client (`savedAt: 2000 > old checkedAt: 1050`).
  setCenter({
    reachable: true,
    publicUrl: PUBLIC_URL,
    client: {
      configured: true,
      clientId: 'new-agentic.apps.googleusercontent.com',
      projectId: 'existing-proj-1',
      redirectUri: REDIRECT_URI,
      savedAt: 2000,
    },
    accounts: [
      {
        id: 'sub-1',
        email: 'alice@example.com',
        status: 'connected',
        choices: ['gmail'],
        checkedAt: 1050,
        services: [{ service: 'gmail', state: 'invalid-client' }],
      },
    ],
  });

  const afterReplace = await service.control(
    { action: 'advance', botId: 'bot-alpha', runId: status.run.id, step: 'client' },
    'owner',
  );
  assert.equal(afterReplace.center.client.invalid, false);
  assert.equal(afterReplace.run.replaceClient, false);
  assert.equal(afterReplace.run.steps.client, 'done');
  assert.equal(afterReplace.run.step, 'connect');
  assert.equal(wakeups.length, 1);

  // After re-authorizing in system browser with the new client, Gmail is ready and setup finishes.
  setCenter({
    reachable: true,
    publicUrl: PUBLIC_URL,
    client: {
      configured: true,
      clientId: 'new-agentic.apps.googleusercontent.com',
      projectId: 'existing-proj-1',
      redirectUri: REDIRECT_URI,
      savedAt: 2000,
    },
    accounts: [
      {
        id: 'sub-1',
        email: 'alice@example.com',
        status: 'connected',
        choices: ['gmail'],
        checkedAt: 2100,
        services: [{ service: 'gmail', state: 'ready' }],
      },
    ],
  });
  const finished = await service.control(
    { action: 'advance', botId: 'bot-alpha', runId: status.run.id, step: 'connect' },
    'owner',
  );
  assert.equal(finished.run.state, 'done');
  assert.equal(finished.run.steps.connect, 'done');
});

test('service.js supports set, cancel, unreachable Center errors, forgetBot, and close', async (t) => {
  const { service, runTool, setCenter } = makeFixture(t);

  const started = await runTool({ action: 'start', services: ['gmail'] });
  const runId = started.details.presentation.runId;

  const updated = await runTool({
    action: 'set',
    projectId: 'custom-proj-42',
    services: ['gmail', 'files'],
    account: 'bob@example.com',
  });
  assert.equal(updated.details.presentation.projectId, 'custom-proj-42');
  assert.deepEqual(updated.details.presentation.services, ['gmail', 'files']);
  assert.equal(updated.details.presentation.step, 'apis');

  // Unreachable Center rejects `done` and `advance` client/connect with SETUP_CENTER_UNAVAILABLE.
  setCenter({ reachable: false, client: { configured: false }, accounts: [] });
  const offlineDone = await runTool({ action: 'done' });
  assert.equal(offlineDone.isError, true);
  assert.equal(JSON.parse(offlineDone.output[0].text).code, 'SETUP_CENTER_UNAVAILABLE');
  await assert.rejects(
    service.control({ action: 'advance', botId: 'bot-alpha', runId, step: 'client' }, 'owner'),
    { code: 'SETUP_CENTER_UNAVAILABLE' },
  );

  // Cancel marks run cancelled and rejects further `set`.
  const cancelled = await runTool({ action: 'cancel' });
  assert.equal(cancelled.details.presentation.state, 'cancelled');
  const setAfterCancel = await runTool({ action: 'set', projectId: 'other-proj-99' });
  assert.equal(setAfterCancel.isError, true);
  assert.equal(JSON.parse(setAfterCancel.output[0].text).code, 'SETUP_INVALID_STATE');

  // forgetBot removes stored run; close rejects subsequent control calls.
  assert.equal(service.forgetBot('bot-alpha'), true);
  const afterForget = await service.control({ action: 'status', botId: 'bot-alpha' }, 'owner');
  assert.equal(afterForget.run, null);

  service.close();
  await assert.rejects(
    service.control({ action: 'status', botId: 'bot-alpha' }, 'owner'),
    { code: 'SETUP_INVALID_STATE' },
  );
});

test('builtin google-account-connection SKILL.md and BASE_BEHAVIOR_PROMPT reflect AI-guided setup and fallback', () => {
  const skillPath = join(REPO_ROOT, 'host-core', 'builtin-skills', 'google-account-connection', 'SKILL.md');
  const { skill, diagnostics } = loadSkillFromFile(skillPath);
  assert.ok(skill, 'google-account-connection SKILL.md must load cleanly');
  assert.equal(skill.name, 'google-account-connection');
  assert.deepEqual(diagnostics, []);

  const skillText = readFileSync(skillPath, 'utf8');
  assert.match(skillText, /google_setup/);
  assert.match(skillText, /Use this client for an AI-powered agent/);
  assert.match(skillText, /\/google/);
  assert.match(skillText, /invalid-client/);

  assert.match(BASE_BEHAVIOR_PROMPT, /google_setup/);
  assert.match(BASE_BEHAVIOR_PROMPT, /Use this client for an AI-powered agent/);
  assert.match(BASE_BEHAVIOR_PROMPT, /\/google/);
});
