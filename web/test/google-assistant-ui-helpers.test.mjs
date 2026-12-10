import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ASSISTANT_CALENDAR_LEAD_MINUTES,
  assistantRuntimeBadgeMeta,
  buildGoogleAssistantSetupPayload,
  buildGoogleRuleFormSaveBody,
  canonicalChoices,
  googleApiEnableUrl,
  pickDefaultAssistantDeviceId,
  pickDefaultExistingAssistantBot,
  shouldPromptGoogleAssistantSetup,
} from '../src/center-admin/googleHelpers.ts';
import { googleReadinessFace, googleReadinessRows } from '../src/google/googleCopy.ts';

const enT = (_zh, en) => en;
const zhT = (zh, _en) => zh;
const base = {
  deviceId: 'dev-1',
  accounts: ['ada@acme.dev'],
  calendarEnabled: true,
  calendarLeadMinutes: DEFAULT_ASSISTANT_CALENDAR_LEAD_MINUTES,
};

test('assistant setup sends only the selected Bot, accounts and Calendar settings', () => {
  assert.deepEqual(buildGoogleAssistantSetupPayload({
    ...base, mode: 'dedicated', deviceId: ' dev-1 ',
    role: ' 邮件与日程管家 ', modelRef: ' openai/gpt-4o-mini ',
    accounts: [' ada@acme.dev ', 'ADA@acme.dev', 'bob@acme.dev'],
  }, enT), {
    ok: true,
    payload: {
      mode: 'dedicated', deviceId: 'dev-1',
      createBot: { role: '邮件与日程管家', modelRef: 'openai/gpt-4o-mini' },
      accounts: ['ada@acme.dev', 'bob@acme.dev'],
      calendarEnabled: true, calendarLeadMinutes: 15,
    },
  });
  assert.deepEqual(buildGoogleAssistantSetupPayload({
    ...base, mode: 'dedicated', botId: 'bot-dedicated', calendarEnabled: false, calendarLeadMinutes: '',
  }, enT), {
    ok: true,
    payload: { ...base, mode: 'dedicated', botId: 'bot-dedicated', calendarEnabled: false },
  });
  assert.deepEqual(buildGoogleAssistantSetupPayload({
    ...base, mode: 'existing', botId: ' bot-main ', calendarLeadMinutes: '0',
  }, enT), {
    ok: true,
    payload: { ...base, mode: 'existing', botId: 'bot-main', calendarLeadMinutes: 0 },
  });
});

test('assistant setup rejects missing targets or invalid Calendar lead times', () => {
  const dedicated = { ...base, mode: 'dedicated', role: 'Mail Assistant' };
  for (const patch of [
    { mode: 'invalid' },
    { deviceId: ' ' },
    { accounts: [' '] },
    { role: '' },
    { role: 'a'.repeat(65) },
    { modelRef: 'openai/gpt 4o' },
    { mode: 'existing', botId: '' },
    ...[-1, 1441, 5.5, 'xyz', ''].map((calendarLeadMinutes) => ({ calendarLeadMinutes })),
  ]) {
    const result = buildGoogleAssistantSetupPayload({ ...dedicated, ...patch }, enT);
    assert.equal(result.ok, false, JSON.stringify(patch));
    assert.ok(result.error);
  }
  assert.equal(buildGoogleAssistantSetupPayload({ ...dedicated, calendarLeadMinutes: 1440 }, enT).ok, true);
});

test('Gmail rule form edits carry the id but clear the sender only for a migration pause', () => {
  const selected = { deviceId: 'dev-2', botId: 'bot-2', account: ' ada@example.test ', source: 'gmail', enabled: true };
  const form = { ...selected, instruction: ' Notify me ', subjectContains: ' ', calendar: 'unused', minutesBefore: '30' };
  const expected = { ...selected, instruction: 'Notify me', subjectContains: null };
  const stored = {
    ...expected, id: 'rule-1', deviceId: 'dev-1', botId: 'bot-1', account: 'other@example.test', enabled: false,
    name: 'Old name', to: 'team@example.test', label: 'Inbox', runtime: { status: 'paused_disabled' },
  };
  for (const from of ['old@example.test', null]) {
    assert.deepEqual(buildGoogleRuleFormSaveBody({ ...stored, from }, form), { ...expected, id: stored.id });
  }
  assert.deepEqual(buildGoogleRuleFormSaveBody(
    { ...stored, runtime: { status: 'paused_legacy_from' } }, { ...form, subjectContains: ' invoice ' },
  ), { ...expected, id: stored.id, enabled: false, from: null, subjectContains: 'invoice' });
});

test('Calendar rule forms default blank reminders to 15 minutes but retain zero', () => {
  const selected = {
    deviceId: 'dev-1', botId: 'bot-1', account: 'ada@example.test', source: 'calendar', enabled: false, instruction: 'Notify me',
  };
  const form = { ...selected, subjectContains: 'unused', calendar: ' ', minutesBefore: '' };
  assert.deepEqual(buildGoogleRuleFormSaveBody(null, form), { ...selected, calendar: 'primary', minutesBefore: 15 });
  assert.deepEqual(buildGoogleRuleFormSaveBody(null, { ...form, calendar: ' team ', minutesBefore: '0' }), {
    ...selected, calendar: 'team', minutesBefore: 0,
  });
});

test('Google service choices keep Files grouped and Contacts readiness independent', () => {
  assert.deepEqual(canonicalChoices(['contacts', 'files', 'gmail', 'files']), ['gmail', 'files', 'contacts']);
  const rows = googleReadinessRows({ services: [
    { service: 'gmail', state: 'ready' },
    { service: 'drive', state: 'ready' },
    { service: 'docs', state: 'api-disabled' },
    { service: 'sheets', state: 'needs-permission' },
    { service: 'contacts', state: 'blocked-by-admin' },
  ] }, enT);
  assert.deepEqual(rows.map(({ key, readiness }) => [key, readiness.service, readiness.state]), [
    ['gmail', 'gmail', 'ready'],
    ['files', 'docs', 'api-disabled'],
    ['contacts', 'contacts', 'blocked-by-admin'],
  ]);
  assert.equal(googleReadinessFace(rows[1].readiness, enT).fix, 'turn-on');
  assert.equal(googleReadinessFace(rows[2].readiness, enT).fix, 'copy-for-admin');

  const enableDocs = new URL(googleApiEnableUrl('docs', 'project-1'));
  assert.equal(enableDocs.pathname, '/flows/enableapi');
  assert.equal(enableDocs.searchParams.get('apiid'), 'docsmcp.googleapis.com,docs.googleapis.com');
  assert.equal(enableDocs.searchParams.get('project'), 'project-1');
  assert.equal(new URL(googleApiEnableUrl('contacts')).pathname, '/apis/library/people.googleapis.com');
});

test('shouldPromptGoogleAssistantSetup prompts only when unconfigured and at least one account is connected', () => {
  assert.equal(shouldPromptGoogleAssistantSetup(null, 1), true);
  assert.equal(shouldPromptGoogleAssistantSetup(null, 2), true);
  assert.equal(shouldPromptGoogleAssistantSetup(null, 0), false);
  assert.equal(shouldPromptGoogleAssistantSetup(undefined, 1), true);

  const sampleAssistant = {
    enabled: true,
    deviceId: 'dev-1',
    botId: 'bot-1',
    mode: 'dedicated',
    accounts: ['ada@acme.dev'],
    calendarEnabled: true,
    calendarLeadMinutes: 15,
    revision: 1,
    listeningSince: null,
    createdAt: '2026-11-24T00:00:00.000Z',
    updatedAt: '2026-11-24T00:00:00.000Z',
  };
  assert.equal(shouldPromptGoogleAssistantSetup(sampleAssistant, 1), false);
  assert.equal(shouldPromptGoogleAssistantSetup({ ...sampleAssistant, enabled: false }, 2), false);
});

test('device/bot selection and runtime status helpers pick sensible defaults', () => {
  const devices = [
    { deviceId: 'dev-offline', online: false },
    { deviceId: 'dev-online', online: true },
  ];
  assert.equal(pickDefaultAssistantDeviceId(devices), 'dev-online');
  assert.equal(pickDefaultAssistantDeviceId(devices, 'dev-offline'), 'dev-online');
  assert.equal(pickDefaultAssistantDeviceId([{ deviceId: 'dev-offline', online: false }]), 'dev-offline');

  const bots = [
    { deviceId: 'dev-offline', botId: 'bot-arch', isPrimary: true, archivedAt: '2026-01-01T00:00:00Z', online: false },
    { deviceId: 'dev-online', botId: 'bot-sec', isPrimary: false, archivedAt: null, online: true },
    { deviceId: 'dev-online', botId: 'bot-main', isPrimary: true, archivedAt: null, online: true },
  ];
  assert.equal(pickDefaultExistingAssistantBot(bots, devices)?.botId, 'bot-main');
  assert.equal(pickDefaultExistingAssistantBot([], devices), null);

  const makeRuntime = (status, extra = {}) => ({
    status,
    pendingDeliveryCount: 0,
    missedCount: 0,
    ...extra,
  });

  assert.equal(assistantRuntimeBadgeMeta({ enabled: false }, null, zhT).tone, 'muted');
  assert.equal(assistantRuntimeBadgeMeta({ enabled: true }, makeRuntime('paused_disabled'), enT).tone, 'muted');
  assert.equal(assistantRuntimeBadgeMeta({ enabled: true }, makeRuntime('running'), enT).tone, 'ok');
  assert.equal(assistantRuntimeBadgeMeta({ enabled: true }, makeRuntime('backing_off'), enT).tone, 'warn');
  assert.equal(assistantRuntimeBadgeMeta({ enabled: true }, makeRuntime('paused_account_reconnect'), enT).tone, 'warn');
  assert.equal(assistantRuntimeBadgeMeta({ enabled: true }, makeRuntime('paused_service_unavailable'), enT).tone, 'warn');
  assert.equal(assistantRuntimeBadgeMeta({ enabled: true }, makeRuntime('paused_bot_unavailable'), enT).tone, 'danger');
  assert.equal(assistantRuntimeBadgeMeta({ enabled: true }, makeRuntime('paused_account_missing'), enT).tone, 'danger');
  assert.equal(
    assistantRuntimeBadgeMeta({ enabled: true }, makeRuntime('running', { targetOnline: false }), enT).tone,
    'warn',
  );
  assert.equal(assistantRuntimeBadgeMeta({ enabled: true }, makeRuntime('error'), enT).tone, 'danger');
});
