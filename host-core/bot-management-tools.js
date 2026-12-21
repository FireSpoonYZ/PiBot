// host-core/bot-management-tools.js
//
// manage_bot_skill / manage_bot_learning / manage_bot_installation model tool
// specs. createCommunicationTools wraps each spec in its shared tool() helper,
// so Bot identity resolution, abort checks and typed error output stay
// identical to the other collaboration tools. boundedCodes marks every
// uppercase service code as a tool-visible error result — the Center bot
// endpoints return bounded typed errors (CAS conflicts included).
import { assertId } from './message-protocol.js';

const ID_SCHEMA = { type: 'string', minLength: 1 };
const REVISION_SCHEMA = { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }] };
const MEMBER_SCHEMA = {
  type: 'object',
  properties: { deviceId: ID_SCHEMA, botId: ID_SCHEMA },
  required: ['deviceId', 'botId'],
  additionalProperties: false,
};

const SKILL_ACTIONS = [
  'list', 'read', 'create', 'update', 'patch', 'delete', 'archive', 'restore',
  'pin', 'lock', 'adopt',
];
const SKILL_WRITE_ACTIONS = new Set(['create', 'update', 'patch', 'adopt']);
const LEARNING_ACTIONS = ['status', 'configure', 'learn', 'review', 'curate', 'cancel'];
const LEARNING_START_ACTIONS = new Set(['learn', 'review', 'curate']);
const INSTALLATION_ACTIONS = [
  'inspect', 'install', 'update', 'enable', 'disable',
  'uninstall', 'operation', 'deployments', 'catalog', 'describe', 'check', 'probe',
];

function assertTargetBot(args) {
  assertId(args.deviceId, 'deviceId');
  assertId(args.botId, 'botId');
}

export function createBotManagementTools({ collaboration, memoRequestId, dataPrivacy = null }) {
  // Everything except the target pair plus a memoized requestId goes to the
  // service verbatim; per-action fields stay owned by the service contract.
  async function scopedCall(args, api, context, invoke) {
    const { deviceId, botId, ...fields } = args;
    const requestId = fields.requestId ?? await memoRequestId(api, context);
    return invoke({ deviceId, botId, input: { ...fields, requestId }, signal: context.abortSignal });
  }

  return [
    {
      name: 'manage_bot_skill',
      deferred: true,
      description:
        "Manage Center-managed skills for the current Bot or a specified target Bot. Omit deviceId/botId " +
        "to manage the current Bot's own skills, or pass both to manage a target Bot's skills. " +
        'Actions: list, read, create, update, patch, delete, archive, restore, pin, lock, adopt. ' +
        'create, update, patch, and adopt save and take effect immediately in a single call — no separate ' +
        'publish step or expectedRevision is required. create/update accept content (full SKILL.md), a ' +
        'files map (SKILL.md and references/, scripts/, templates/, assets/; pass null on update to delete ' +
        "an extra file), or path + content. patch replaces oldText with newText in path (defaults to 'SKILL.md'; " +
        'set replaceAll to replace every match). External or shared skills from others are read-only; use ' +
        'adopt to copy one into an owned skill before modifying it.',
      properties: {
        deviceId: ID_SCHEMA,
        botId: ID_SCHEMA,
        action: { type: 'string', enum: SKILL_ACTIONS },
        skillId: ID_SCHEMA,
        name: { type: 'string', minLength: 1 },
        category: { type: 'string' },
        skillName: { type: 'string', minLength: 1 },
        newName: { type: 'string', minLength: 1 },
        description: { type: 'string' },
        files: {
          type: 'object',
          additionalProperties: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          description: 'Map of relative file path to UTF-8 content; null deletes a file on update.',
        },
        path: { type: 'string', minLength: 1 },
        content: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        oldText: { type: 'string', minLength: 1 },
        newText: { type: 'string' },
        replaceAll: { type: 'boolean' },
        requestId: ID_SCHEMA,
        expectedRevision: REVISION_SCHEMA,
        pinned: { type: 'boolean' },
        locked: { type: 'boolean' },
        installationId: ID_SCHEMA,
      },
      required: ['action'],
      boundedCodes: true,
      async run(args, identity, _log, api, context) {
        const deviceId = args.deviceId ?? identity.deviceId;
        const botId = args.botId ?? identity.botId;
        assertTargetBot({ deviceId, botId });
        if (SKILL_WRITE_ACTIONS.has(args.action) && typeof dataPrivacy?.assertExportAllowed === 'function') {
          await dataPrivacy.assertExportAllowed(api.conversationId, {
            operation: 'manage_bot_skill:' + args.action,
            callContext: context,
          });
        }
        return scopedCall({ ...args, deviceId, botId }, api, context, collaboration.manageBotSkill);
      },
    },
    {
      name: 'manage_bot_learning',
      deferred: true,
      description:
        "Manage the target Bot's learning service (never mutates Center global learning policy; use " +
        'capability_learning_policy_get/capability_learning_policy_set for the global default). ' +
        'Actions: status (effective/override/global auto-learning policy, settings, counters and ' +
        'active/last job), configure (per-Bot settings plus expectedRevision CAS; config.review.enabled ' +
        'accepts true/false/null to force on, force off, or follow Center global policy for automatic ' +
        'memory review, skill extraction, and curator together), learn/review/curate ' +
        '(start a Host-driven manual background job and return its job receipt — the job is not finished ' +
        'when the call returns; poll status for the outcome), cancel (jobId or the active job). ' +
        'learn/review/curate only work where the target Bot runs. learn accepts explicit sources ' +
        '(local paths or http(s) URLs); material tools never run in review/curate. Auxiliary model refs must already be usable on that Host.',
      properties: {
        deviceId: ID_SCHEMA,
        botId: ID_SCHEMA,
        action: { type: 'string', enum: LEARNING_ACTIONS },
        jobId: ID_SCHEMA,
        focus: { type: 'string' },
        sources: { type: 'array', maxItems: 16, items: { type: 'string', minLength: 1, maxLength: 4096 }, description: 'Manual learn only: explicit files/directories relative to target Bot cwd, or http(s) URLs. Never infer sources from focus.' },
        requestId: ID_SCHEMA,
        config: {
          type: 'object',
          additionalProperties: false,
          description: 'Per-Bot learning settings with CAS, including auto-learning override (review.enabled: true/false/null for automatic review, skill extraction, and curator together), review intervals, curator cadence, budget, reviewModelRef, and curatorModelRef. Null model refs follow the Bot model. Explicit refs must be configured and usable on this Host.',
          properties: {
            reviewModelRef: { type: ['string', 'null'] },
            curatorModelRef: { type: ['string', 'null'] },
            review: {
              type: 'object', additionalProperties: false,
              properties: {
                enabled: { type: ['boolean', 'null'], description: 'Per-Bot automatic learning override (controls automatic memory review, skill extraction, and curator together): true = force on, false = force off, null = follow Center global policy.' },
                memoryEvery: { type: 'integer', minimum: 1, maximum: 10_000 },
                skillEvery: { type: 'integer', minimum: 1, maximum: 10_000 },
              },
            },
            curator: {
              type: 'object', additionalProperties: false,
              properties: {
                intervalHours: { type: 'integer', minimum: 1, maximum: 100_000 },
                minIdleHours: { type: 'number', minimum: 0, maximum: 10_000 },
                staleAfterDays: { type: 'integer', minimum: 1, maximum: 100_000 },
                archiveAfterDays: { type: 'integer', minimum: 1, maximum: 100_000 },
                consolidate: { type: 'boolean' },
              },
            },
            budget: {
              type: 'object', additionalProperties: false,
              properties: {
                maxIterations: { type: 'integer', minimum: 1, maximum: 128 },
                maxInputTokens: { type: ['integer', 'null'], minimum: 1, maximum: 10_000_000 },
                callTimeoutMs: { type: 'integer', minimum: 1_000, maximum: 3_600_000 },
                jobTimeoutMs: { type: 'integer', minimum: 10_000, maximum: 14_400_000 },
                pollTimeoutMs: { type: 'integer', minimum: 1_000, maximum: 20_000 },
              },
            },
          },
        },
        expectedRevision: { type: 'integer', minimum: 0 },
      },
      required: ['deviceId', 'botId', 'action'],
      boundedCodes: true,
      async run(args, _identity, _log, api, context) {
        assertTargetBot(args);
        if (LEARNING_START_ACTIONS.has(args.action) && typeof dataPrivacy?.assertExportAllowed === 'function') {
          await dataPrivacy.assertExportAllowed(api.conversationId, {
            operation: 'manage_bot_learning:' + args.action,
            callContext: context,
          });
        }
        return scopedCall(args, api, context, collaboration.manageBotLearning);
      },
    },
    {
      name: 'manage_bot_installation',
      deferred: true,
      description:
        'Manage Center capability installations scoped to the target Bot. Actions: catalog (minimal metadata), ' +
        'describe (schema and credential-reference status, no secret values), check (configuration versus ' +
        'deployment receipts, no network), probe (explicit read-only Webfox/Hindsight request, may incur cost). ' +
        'UNSUPPORTED_TARGET means this installation/version cannot be probed; use describe/check instead of retrying. ' +
        'Enter secrets only in the Center credential UI, never chat/questionnaires. Other actions: inspect, install ' +
        '(creates the installation, globally enables it, then binds this Bot — the reply reports the ' +
        'stage reached; bound means saved binding plus a queued deployment plan), update (directly overwrites ' +
        'the current version; targetVersion optional), enable, disable, uninstall, operation (poll one ' +
        'operation receipt by operationId), ' +
        'deployments (current plan and Host receipts for the target device). Mutations are rejected ' +
        'when the installation is bound to Bots outside the target; use operation/deployments for ' +
        'honest status — a queued plan is never an applied deployment.',
      properties: {
        deviceId: ID_SCHEMA,
        botId: ID_SCHEMA,
        action: { type: 'string', enum: INSTALLATION_ACTIONS },
        requestId: ID_SCHEMA,
        installationId: ID_SCHEMA,
        operationId: ID_SCHEMA,
        kind: { type: 'string', enum: ['plugin', 'mcp', 'skill'] },
        source: {
          type: 'object',
          description: 'Package source: {type:"npm",spec}, {type:"artifact",artifactRef} or {type:"http",url}.',
        },
        target: { type: 'string', enum: ['host', 'center'] },
        displayName: { type: 'string', minLength: 1 },
        targetVersion: { type: 'string', minLength: 1 },
        validationBot: MEMBER_SCHEMA,
      },
      required: ['deviceId', 'botId', 'action'],
      boundedCodes: true,
      async run(args, _identity, _log, api, context) {
        assertTargetBot(args);
        return scopedCall(args, api, context, collaboration.manageBotInstallation);
      },
    },
  ];
}
