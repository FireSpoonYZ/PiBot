import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GOOGLE_SETUP_INSTALLATION_ID,
  GOOGLE_SETUP_PRESENTATION_KIND,
} from '../../center-contract/google-workspace.js';
import {
  normalizeToolPresentation,
  projectToolPresentation,
} from '../../host-core/tool-presentation.js';
import {
  BROWSER_ERROR_CODES,
  BROWSER_SETUP_ERROR_CODES,
  GOOGLE_SETUP_CONTROL_ACTIONS,
  GOOGLE_SETUP_STEPS,
  SETUP_ERROR_CODES,
  normalizeGoogleSetupControl,
  safeGoogleSetupError,
} from '../../host-core/browser-setup-protocol.js';
import {
  CONTROL_ERROR_CODES,
  CONTROL_MEMORY_BROKER_DEADLINE_MS,
  CONTROL_MEMORY_CLIENT_DEADLINE_MS,
  CONTROL_MEMORY_DEADLINE_MS,
  CONTROL_METHODS,
  controlBrokerTimeoutMs,
  controlClientTimeoutMs,
  controlMethodTimeoutMs,
  controlMethodVersion,
  normalizeControlCall,
} from '../../host-core/remote-control-protocol.js';
import { ControlApiError, createControlClient } from '../../host-core/control-client.js';
import { normalizeDesktopError } from '../../host-core/desktop-client.js';
import { selectBotExtensions } from '../../host-core/runtime.js';
import { emptyLiveState } from '../../host-core/runtime-live-projection.js';

test('tool-presentation: google-setup supports legacy tombstone and rich optional fields', () => {
  const legacy = {
    kind: GOOGLE_SETUP_PRESENTATION_KIND,
    version: 1,
    installationId: 'builtin.google-workspace',
  };
  assert.deepEqual(normalizeToolPresentation(legacy), legacy);
  assert.deepEqual(projectToolPresentation({ presentation: legacy }), legacy);

  const services = ['gmail', 'calendar'];
  const rich = {
    kind: GOOGLE_SETUP_PRESENTATION_KIND,
    version: 1,
    installationId: GOOGLE_SETUP_INSTALLATION_ID,
    botId: 'bot-1',
    runId: 'run-1',
    state: 'running',
    step: 'client',
    projectId: 'pibot-prod-123',
    services,
    replaceClient: true,
  };
  const normalized = normalizeToolPresentation(rich);
  assert.deepEqual(normalized, rich);
  services.push('files');
  assert.deepEqual(normalized.services, ['gmail', 'calendar']);
  assert.deepEqual(projectToolPresentation({ presentation: rich }), {
    ...rich,
    services: ['gmail', 'calendar', 'files'],
  });

  for (const state of ['running', 'done', 'cancelled', 'failed']) {
    for (const step of GOOGLE_SETUP_STEPS) {
      const valid = normalizeToolPresentation({
        kind: 'google-setup',
        version: 1,
        installationId: GOOGLE_SETUP_INSTALLATION_ID,
        botId: 'bot-1',
        runId: 'run-1',
        state,
        step,
        services: [],
        replaceClient: false,
      });
      assert.equal(valid.state, state);
      assert.equal(valid.step, step);
      assert.deepEqual(valid.services, []);
      assert.equal(valid.replaceClient, false);
    }
  }

  // Strict wire validation rejects unknown fields; trusted projection strips them.
  const withExtra = {
    ...legacy,
    botId: 'bot-1',
    clientSecret: 'GOCSPX-should-never-pass',
  };
  assert.throws(
    () => normalizeToolPresentation(withExtra),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );
  assert.deepEqual(projectToolPresentation({ presentation: withExtra }), {
    ...legacy,
    botId: 'bot-1',
  });

  const invalidSamples = [
    { ...legacy, botId: '   ' },
    { ...legacy, runId: '' },
    { ...legacy, state: 'pending' },
    { ...legacy, step: 'oauth' },
    { ...legacy, projectId: '' },
    { ...legacy, projectId: '   ' },
    { ...legacy, projectId: 'a'.repeat(129) },
    { ...legacy, services: ['gmail', 'gmail'] },
    { ...legacy, services: ['drive'] },
    { ...legacy, services: 'gmail' },
    { ...legacy, services: ['gmail', 'calendar', 'files', 'contacts', 'gmail'] },
    { ...legacy, replaceClient: 'true' },
  ];
  for (const sample of invalidSamples) {
    assert.throws(
      () => normalizeToolPresentation(sample),
      (err) => err?.code === 'INVALID_ARGUMENT',
    );
    assert.equal(projectToolPresentation({ presentation: sample }), null);
  }
});

test('tool-presentation: google-readiness accepts invalid-client state and rejects unknown states', () => {
  const readiness = {
    kind: 'google-readiness',
    version: 1,
    installationId: 'builtin.google-workspace',
    account: 'alice@example.com',
    service: 'gmail',
    state: 'invalid-client',
    detail: 'OAuth client is missing AI-powered agent setting.',
  };
  assert.deepEqual(normalizeToolPresentation(readiness), readiness);
  assert.deepEqual(projectToolPresentation({ presentation: readiness }), readiness);

  assert.throws(
    () => normalizeToolPresentation({ ...readiness, state: 'not-a-state' }),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );
  assert.equal(
    projectToolPresentation({ presentation: { ...readiness, state: 'not-a-state' } }),
    null,
  );
});

test('browser-setup-protocol: SETUP_ERROR_CODES, normalizeGoogleSetupControl, and safeGoogleSetupError', () => {
  assert.deepEqual(SETUP_ERROR_CODES, [
    'SETUP_FORBIDDEN',
    'SETUP_SECRET_REJECTED',
    'SETUP_BACKGROUND_FORBIDDEN',
    'SETUP_NOT_FOUND',
    'SETUP_INVALID_STATE',
    'SETUP_CENTER_UNAVAILABLE',
  ]);
  assert.deepEqual(BROWSER_SETUP_ERROR_CODES, [...BROWSER_ERROR_CODES, ...SETUP_ERROR_CODES]);
  assert.deepEqual(GOOGLE_SETUP_CONTROL_ACTIONS, ['status', 'start', 'syncConsole', 'advance', 'cancel']);

  assert.deepEqual(normalizeGoogleSetupControl({ action: 'status', botId: 'bot-1' }), {
    action: 'status',
    botId: 'bot-1',
  });

  const startServices = ['gmail', 'contacts'];
  const start = normalizeGoogleSetupControl({
    action: 'start',
    botId: 'bot-1',
    services: startServices,
    replaceClient: true,
    account: '  alice@example.com  ',
  });
  startServices.push('files');
  assert.deepEqual(start, {
    action: 'start',
    botId: 'bot-1',
    services: ['gmail', 'contacts'],
    replaceClient: true,
    account: 'alice@example.com',
  });

  assert.deepEqual(
    normalizeGoogleSetupControl({
      action: 'syncConsole',
      botId: 'bot-1',
      runId: 'run-1',
      url: 'https://console.cloud.google.com/auth/clients/create?project=pibot-demo',
    }),
    {
      action: 'syncConsole',
      botId: 'bot-1',
      runId: 'run-1',
      url: 'https://console.cloud.google.com/auth/clients/create?project=pibot-demo',
    },
  );

  assert.deepEqual(
    normalizeGoogleSetupControl({
      action: 'advance',
      botId: 'bot-1',
      runId: 'run-1',
      step: 'project',
      projectId: 'pibot-demo-01',
      services: ['gmail', 'calendar', 'files', 'contacts'],
      keyMissedReason: 'user chose manual paste',
    }),
    {
      action: 'advance',
      botId: 'bot-1',
      runId: 'run-1',
      step: 'project',
      projectId: 'pibot-demo-01',
      services: ['gmail', 'calendar', 'files', 'contacts'],
      keyMissedReason: 'user chose manual paste',
    },
  );

  assert.deepEqual(normalizeGoogleSetupControl({ action: 'cancel', botId: 'bot-1' }), {
    action: 'cancel',
    botId: 'bot-1',
  });
  assert.deepEqual(normalizeGoogleSetupControl({ action: 'cancel', botId: 'bot-1', runId: 'run-9' }), {
    action: 'cancel',
    botId: 'bot-1',
    runId: 'run-9',
  });

  const rejectedInputs = [
    null,
    [],
    { action: 'unknown', botId: 'bot-1' },
    { action: 'status' },
    { action: 'status', botId: '   ' },
    { action: 'status', botId: 'bot-1', url: 'https://console.cloud.google.com/' },
    { action: 'status', botId: 'bot-1', authority: 'owner' },
    { action: 'start', botId: 'bot-1', trustedOwner: true },
    { action: 'start', botId: 'bot-1', client_secret: 'GOCSPX-nope' },
    { action: 'start', botId: 'bot-1', refresh_token: '1//nope' },
    { action: 'start', botId: 'bot-1', replaceClient: 'yes' },
    { action: 'start', botId: 'bot-1', account: 'a'.repeat(321) },
    { action: 'start', botId: 'bot-1', services: ['gmail', 'gmail'] },
    { action: 'start', botId: 'bot-1', services: ['drive'] },
    { action: 'syncConsole', botId: 'bot-1', runId: 'run-1' },
    { action: 'syncConsole', botId: 'bot-1', url: 'https://console.cloud.google.com/' },
    { action: 'syncConsole', botId: 'bot-1', runId: 'r'.repeat(201), url: 'https://console.cloud.google.com/' },
    { action: 'syncConsole', botId: 'bot-1', runId: 'run-1', url: `https://console.cloud.google.com/${'a'.repeat(4096)}` },
    { action: 'syncConsole', botId: 'bot-1', runId: 'run-1', url: 'https://console.cloud.google.com/\n' },
    { action: 'advance', botId: 'bot-1', runId: 'run-1', step: 'bogus' },
    { action: 'advance', botId: 'bot-1', step: 'client' },
    { action: 'advance', botId: 'bot-1', runId: 'run-1', step: 'project', projectId: 'p'.repeat(129) },
    { action: 'advance', botId: 'bot-1', runId: 'run-1', step: 'client', keyMissedReason: 'k'.repeat(501) },
  ];
  for (const bad of rejectedInputs) {
    assert.throws(
      () => normalizeGoogleSetupControl(bad),
      (err) => err?.code === 'INVALID_ARGUMENT',
    );
  }

  // safeGoogleSetupError preserves known codes without reflecting raw secret messages.
  for (const code of SETUP_ERROR_CODES) {
    const safe = safeGoogleSetupError(Object.assign(new Error('raw GOCSPX-secret detail'), { code }));
    assert.equal(safe.code, code);
    assert.ok(!safe.message.includes('GOCSPX-secret'));
  }
  const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
  assert.equal(safeGoogleSetupError(abortErr).code, 'CANCELLED');
  const unknown = safeGoogleSetupError(new Error('sensitive internal dump'));
  assert.equal(unknown.code, 'SETUP_INVALID_STATE');
  assert.ok(!unknown.message.includes('sensitive internal dump'));
});

test('remote-control-protocol & desktop-client wire registration for googleSetupControl', () => {
  assert.ok(CONTROL_METHODS.includes('googleSetupControl'));
  assert.equal(controlMethodVersion('googleSetupControl'), 2);
  assert.equal(controlMethodTimeoutMs('googleSetupControl'), CONTROL_MEMORY_DEADLINE_MS);
  assert.equal(controlClientTimeoutMs('googleSetupControl'), CONTROL_MEMORY_CLIENT_DEADLINE_MS);
  assert.equal(controlBrokerTimeoutMs('googleSetupControl'), CONTROL_MEMORY_BROKER_DEADLINE_MS);

  for (const code of SETUP_ERROR_CODES) {
    assert.ok(CONTROL_ERROR_CODES.has(code), `CONTROL_ERROR_CODES missing ${code}`);
    const normalized = normalizeDesktopError(Object.assign(new Error('setup error'), { code }), 'unconfirmed');
    assert.equal(normalized.code, code);
    assert.equal(normalized.outcome, 'responded');
  }

  const call = normalizeControlCall('googleSetupControl', {
    action: 'start',
    botId: 'bot-42',
    services: ['gmail', 'calendar'],
  });
  assert.equal(call.method, 'googleSetupControl');
  assert.deepEqual(call.params, {
    action: 'start',
    botId: 'bot-42',
    services: ['gmail', 'calendar'],
  });
  assert.throws(
    () => normalizeControlCall('googleSetupControl', { action: 'status', botId: 'bot-42', client_secret: 'x' }),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );
});

test('control-client: googleSetupControl supports (botId, input) and flat input over POST /v1/google/setup/control', async () => {
  const requests = [];
  const fakeResult = {
    run: null,
    center: { reachable: true, client: { configured: false, invalid: false }, accounts: [] },
    stepUrls: {
      project: 'https://console.cloud.google.com/projectcreate',
      apis: 'https://console.cloud.google.com/flows/enableapi',
      auth_platform: 'https://console.cloud.google.com/auth/overview',
      audience: 'https://console.cloud.google.com/auth/audience',
      client: 'https://console.cloud.google.com/auth/clients/create',
    },
    brandingLinks: null,
  };
  let nextResponse = () => new Response(JSON.stringify(fakeResult), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  const client = createControlClient({
    url: 'http://127.0.0.1:8787',
    token: 'a'.repeat(32),
    fetch: async (target, init) => {
      requests.push({ url: String(target), method: init.method, body: JSON.parse(init.body) });
      return nextResponse();
    },
  });

  const r1 = await client.googleSetupControl('bot-1', { action: 'status' });
  assert.deepEqual(r1, fakeResult);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, 'http://127.0.0.1:8787/v1/google/setup/control');
  assert.deepEqual(requests[0].body, { action: 'status', botId: 'bot-1' });

  const r2 = await client.googleSetupControl({ action: 'start', botId: 'bot-2', replaceClient: true });
  assert.deepEqual(r2, fakeResult);
  assert.deepEqual(requests[1].body, { action: 'start', botId: 'bot-2', replaceClient: true });

  await assert.rejects(
    () => client.googleSetupControl('bot-1', { action: 'status', botId: 'bot-2' }),
    (err) => err instanceof ControlApiError && err.code === 'INVALID_ARGUMENT',
  );

  nextResponse = () => new Response(
    JSON.stringify({ error: { code: 'SETUP_SECRET_REJECTED', message: 'secret GOCSPX-leaked' } }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  );
  await assert.rejects(
    () => client.googleSetupControl('bot-1', { action: 'advance', runId: 'run-1', step: 'project', projectId: 'demo' }),
    (err) => err instanceof ControlApiError && err.code === 'SETUP_SECRET_REJECTED' && err.status === 400 && !err.message.includes('GOCSPX-leaked'),
  );
});

test('runtime selectBotExtensions: allows host.google-setup on dedicated proactive Google assistant Bots while blocking host.bot-browser and unsafe extensions', () => {
  const toolSearchExtension = { name: 'pi.tool-search' };
  const coreExtensions = [
    { name: 'host.base-behavior' },
    { name: 'host.bot-board' },
    { name: GOOGLE_SETUP_INSTALLATION_ID },
    { name: 'host.request-context' },
    toolSearchExtension,
    { name: 'host.bot-browser' },
    { name: 'host.tools' },
    { name: 'host.communication' },
    { name: 'host.operations' },
    { name: 'host.schedule' },
    { name: 'host.cua' },
    { name: 'host.shower' },
    { name: 'host.center-files' },
  ];
  const botHostExtensions = [
    { name: 'host.bot-browser:bot-dedicated' },
  ];
  const pluginExtensions = [
    { name: 'builtin.google-workspace' },
    { name: '@e-launcher/hindsight' },
    { name: 'third-party.shell-plugin' },
  ];

  const dedicated = selectBotExtensions({
    coreExtensions,
    botHostExtensions,
    pluginExtensions,
    toolSearchExtension,
    proactiveAssistant: { role: 'dedicated', accounts: ['owner@example.com'] },
  });
  assert.equal(dedicated.isDedicated, true);
  const dedicatedNames = dedicated.selectedExtensions.map((ext) => ext.name);
  assert.ok(dedicatedNames.includes('host.google-setup'));
  assert.ok(dedicatedNames.includes('host.base-behavior'));
  assert.ok(dedicatedNames.includes('host.bot-board'));
  assert.ok(dedicatedNames.includes('host.request-context'));
  assert.ok(dedicatedNames.includes('pi.tool-search'));
  assert.ok(dedicatedNames.includes('builtin.google-workspace'));
  assert.ok(dedicatedNames.includes('@e-launcher/hindsight'));

  for (const blocked of [
    'host.bot-browser',
    'host.bot-browser:bot-dedicated',
    'host.tools',
    'host.communication',
    'host.operations',
    'host.schedule',
    'host.cua',
    'host.shower',
    'host.center-files',
    'third-party.shell-plugin',
  ]) {
    assert.ok(!dedicatedNames.includes(blocked), `dedicated Bot must NOT receive ${blocked}`);
  }

  const normal = selectBotExtensions({
    coreExtensions,
    botHostExtensions,
    pluginExtensions,
    toolSearchExtension,
    proactiveAssistant: null,
  });
  assert.equal(normal.isDedicated, false);
  const normalNames = normal.selectedExtensions.map((ext) => ext.name);
  assert.ok(normalNames.includes('host.google-setup'));
  assert.ok(normalNames.includes('host.bot-browser:bot-dedicated'));
});

test('rolling-upgrade invariant: LiveState omits googleSetupRevision', () => {
  const live = emptyLiveState();
  assert.equal('googleSetupRevision' in live, false);
});
