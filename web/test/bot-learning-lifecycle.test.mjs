import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { openBotManagement } from '../../center-server/bot-management.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { runLearningJob } from '../../center-server/learning-engine/index.js';
import { openLearningService } from '../../center-server/learning/index.js';
import { openOperations } from '../../center-server/operations/index.js';
import { openPackageManager } from '../../center-server/packages/index.js';
import { openSkillManager } from '../../center-server/skills/index.js';
import { BotLearningBoundary, createBotLearning } from '../../host-core/bot-learning.js';
import { createBotManagementTools } from '../../host-core/bot-management-tools.js';
import { normalizeLiveSnapshot } from '../../host-core/remote-live-protocol.js';
import { normalizeSkillReviewInput } from '../../host-core/skill-review-protocol.js';

const require = createRequire(new URL('../../center-server/package.json', import.meta.url));
const NPM_CLI = path.join(path.dirname(require.resolve('npm/package.json')), 'bin', 'npm-cli.js');
const ENCRYPTION_KEY = new Uint8Array(32).fill(11);

function makeSkillMd(name, description, body) {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`;
}

async function withSkillHarness(run, { runLearningJob } = {}) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-bot-learning-lifecycle-'));
  const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
  const notifications = [];
  const packages = await openPackageManager({
    dataRoot,
    store,
    npmPath: NPM_CLI,
    onChange: () => {},
    withActivation: async (_id, publish) => {
      await publish();
      return true;
    },
    probeCenterMcp: async () => ({ tools: [] }),
  });
  let skills = await openSkillManager({
    dataRoot,
    store,
    packages,
    notify: (deviceId) => notifications.push(deviceId),
  });
  const botManagement = openBotManagement({
    store,
    packages,
    notify: (deviceId) => notifications.push(deviceId),
  });
  const learning = runLearningJob
    ? await openLearningService({ dataRoot, store, skills, runLearningJob })
    : null;

  store.replaceDeviceBots('dev-1', [
    { deviceId: 'dev-1', botId: 'bot-a', name: 'Bot A', isPrimary: true },
    { deviceId: 'dev-1', botId: 'bot-b', name: 'Bot B', isPrimary: false },
  ]);
  store.replaceDeviceBots('dev-2', [
    { deviceId: 'dev-2', botId: 'bot-c', name: 'Bot C', isPrimary: true },
  ]);

  const reopenSkills = async () => {
    await skills.close();
    skills = await openSkillManager({
      dataRoot,
      store,
      packages,
      notify: (deviceId) => notifications.push(deviceId),
    });
    return skills;
  };

  try {
    await run({
      dataRoot,
      store,
      packages,
      getSkills: () => skills,
      reopenSkills,
      botManagement,
      learning,
      notifications,
    });
  } finally {
    await learning?.close();
    await skills?.close();
    await packages?.close();
    store.close();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
}

test('learned skills auto-publish to owner Bot without approval gate and support rollback, pin/lock, archive/restore, and legacy draft migration', async () => {
  await withSkillHarness(async ({ dataRoot, store, getSkills, reopenSkills }) => {
    const skills = getSkills();
    const botA = { deviceId: 'dev-1', botId: 'bot-a' };

    const createRaw = await skills.learningTool(
      {
        ...botA,
        origin: 'background_review',
        sessionId: 'job-review-1',
        learningSource: { mode: 'review', jobId: 'job-review-1', conversationId: 'conv-1', afterEntryId: 1, throughEntryId: 4 },
      },
      'skill_manage',
      {
        action: 'create',
        name: 'deploy-helper',
        content: makeSkillMd('deploy-helper', 'Automate release checks', 'Step 1: Run release checks.'),
      },
    );
    const created = JSON.parse(createRaw);
    assert.equal(created.success, true);
    assert.equal(created.published, true);
    assert.equal(created.reviewRequired, undefined);
    assert.deepEqual(created.updatedSkills, ['deploy-helper']);

    // Learned skills panel listing shows active auto-published skill immediately.
    const listed = await skills.review(botA, { action: 'list' });
    assert.equal(listed.items.length, 1);
    const item = listed.items[0];
    assert.equal(item.name, 'deploy-helper');
    assert.equal(item.state, 'active');
    assert.equal(item.visibilityScope, 'private');
    assert.ok(item.installationId, 'expected auto-published installationId');

    const inst = store.getInstallation(item.installationId);
    assert.ok(inst);
    assert.equal(inst.visibilityScope, 'private');
    assert.deepEqual(inst.ownerBot, {
      deviceId: 'dev-1',
      botId: 'bot-a',
      skillId: inst.ownerBot.skillId,
      skillName: 'deploy-helper',
    });
    assert.equal(store.getBotCapability('dev-1', 'bot-a', item.installationId).enabled, true);

    // Edit in a second review job -> rev 2 auto-published.
    await skills.learningTool({ ...botA, origin: 'background_review', sessionId: 'job-review-2' }, 'skill_view', {
      name: 'deploy-helper',
    });
    const editedRaw = await skills.learningTool(
      { ...botA, origin: 'background_review', sessionId: 'job-review-2' },
      'skill_manage',
      {
        action: 'edit',
        name: 'deploy-helper',
        content: makeSkillMd('deploy-helper', 'Automate release checks v2', 'Step 1: Run v2 checks.'),
      },
    );
    const edited = JSON.parse(editedRaw);
    assert.equal(edited.success, true);
    assert.equal(edited.published, true);
    const updatedInst = store.getInstallation(item.installationId);
    assert.match(updatedInst.targetVersion, /^0\.0\.0-h[a-f0-9]{12}$/);
    assert.notEqual(updatedInst.targetVersion, inst.targetVersion);

    // Read detail, then pin, lock, archive, restore via review endpoint.
    const detail = await skills.review(botA, { action: 'read', skillId: item.skillId });
    assert.match(detail.files['SKILL.md'], /Step 1: Run v2 checks\./);

    const pinned = await skills.review(botA, {
      action: 'pin',
      skillId: item.skillId,
      pinned: true,
      expectedRevision: detail.stateRevision,
      requestId: 'req-pin-1',
    });
    assert.equal(pinned.pinned, true);

    const locked = await skills.review(botA, {
      action: 'lock',
      skillId: item.skillId,
      locked: true,
      expectedRevision: pinned.stateRevision,
      requestId: 'req-lock-1',
    });
    assert.equal(locked.locked, true);

    const archived = await skills.review(botA, {
      action: 'archive',
      skillId: item.skillId,
      expectedRevision: locked.stateRevision,
      requestId: 'req-archive-1',
    });
    assert.equal(archived.state, 'archived');
    assert.equal(store.getBotCapability('dev-1', 'bot-a', item.installationId).enabled, false);
    assert.equal((await skills.review(botA, { action: 'list', includeArchived: false })).items.length, 0);
    assert.equal((await skills.review(botA, { action: 'list' })).items.length, 1);

    const restored = await skills.review(botA, {
      action: 'restore',
      skillId: item.skillId,
      expectedRevision: archived.stateRevision,
      requestId: 'req-restore-1',
    });
    assert.equal(restored.state, 'active');
    assert.equal(store.getBotCapability('dev-1', 'bot-a', item.installationId).enabled, true);

    // Simulate a legacy unpublished draft row before upgrade and verify migrateExistingSkills auto-publishes on reopen.
    const dbPath = path.join(dataRoot, 'skills', 'skills.sqlite');
    const rawDb = new DatabaseSync(dbPath);
    const nowIso = new Date().toISOString();
    rawDb.exec(`
      CREATE TABLE IF NOT EXISTS skill_revisions (
        skill_id TEXT NOT NULL,
        rev INTEGER NOT NULL,
        files TEXT NOT NULL,
        description TEXT,
        origin TEXT NOT NULL,
        request_id TEXT,
        created_at TEXT NOT NULL,
        learning_source TEXT,
        PRIMARY KEY (skill_id, rev)
      );
    `);
    rawDb.prepare(
      'INSERT INTO skills (id, device_id, bot_id, name, fm_name, category, revision, head_rev, installation_id, package_id, source, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('legacy-skill-1', 'dev-1', 'bot-a', 'legacy-draft', 'legacy-draft', null, 1, 1, null, null, 'managed', '{}', nowIso, nowIso);
    rawDb.prepare(
      'INSERT INTO skill_revisions (skill_id, rev, files, description, origin, request_id, created_at, learning_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'legacy-skill-1',
      1,
      JSON.stringify({ 'SKILL.md': makeSkillMd('legacy-draft', 'Legacy draft skill', 'Recovered automatically.') }),
      'Legacy draft skill',
      'background_review',
      null,
      nowIso,
      JSON.stringify({ mode: 'review', jobId: 'legacy-job' }),
    );
    rawDb.close();

    const reopened = await reopenSkills();
    const afterMigration = await reopened.review(botA, { action: 'list' });
    const migrated = afterMigration.items.find((entry) => entry.skillId === 'legacy-skill-1');
    assert.ok(migrated, 'expected legacy draft to appear in learned skills');
    assert.ok(migrated.installationId, 'expected legacy draft to auto-publish on startup');
    assert.equal(store.getInstallation(migrated.installationId)?.visibilityScope, 'private');
    const migratedDetail = await reopened.review(botA, { action: 'read', skillId: 'legacy-skill-1' });
    assert.match(migratedDetail.files['SKILL.md'], /Recovered automatically\./);
  });
});

test('3-tier visibility scope (private, assigned, global) isolates private skills, enables cross-Bot sharing & usage rollup, and protects shared skills from auto-archival', async () => {
  await withSkillHarness(async ({ store, packages, getSkills, botManagement }) => {
    const skills = getSkills();
    const botA = { deviceId: 'dev-1', botId: 'bot-a' };
    const botB = { deviceId: 'dev-1', botId: 'bot-b' };
    const botC = { deviceId: 'dev-2', botId: 'bot-c' };

    const created = JSON.parse(
      await skills.learningTool(
        { ...botA, origin: 'background_review', sessionId: 'job-vis-1' },
        'skill_manage',
        {
          action: 'create',
          name: 'sql-tuning',
          content: makeSkillMd('sql-tuning', 'PostgreSQL query tuning checklist', 'Inspect EXPLAIN ANALYZE.'),
        },
      ),
    );
    assert.equal(created.success, true);
    const ownerSkillItem = (await skills.review(botA, { action: 'list' })).items.find((x) => x.name === 'sql-tuning');
    const installationId = ownerSkillItem?.installationId;
    assert.ok(installationId);

    // 1. Private scope: hidden from Bot B capabilities & catalog; binding Bot B fails FORBIDDEN.
    assert.equal(
      store.listBotCapabilities('dev-1', 'bot-b').some((entry) => entry.installation.installationId === installationId),
      false,
    );
    const catalogBPrivate = await botManagement.execute(botB, { action: 'catalog' });
    assert.equal(catalogBPrivate.installations.some((entry) => entry.installationId === installationId), false);
    assert.throws(
      () => store.putBotCapability('dev-1', 'bot-b', installationId, { expectedRevision: 0, enabled: true, overrides: {} }),
      (err) => err?.code === 'FORBIDDEN',
    );

    // 2. Switch to 'assigned': visible to Bot B, bindable on Bot B, read-only installed skill on Bot B.
    const currentInst = store.getInstallation(installationId);
    const assignedInst = store.renameInstallation(installationId, {
      expectedRevision: currentInst.revision,
      visibilityScope: 'assigned',
    });
    assert.equal(assignedInst.visibilityScope, 'assigned');
    assert.equal(
      store.listBotCapabilities('dev-1', 'bot-b').some((entry) => entry.installation.installationId === installationId),
      true,
    );

    store.putBotCapability('dev-1', 'bot-b', installationId, {
      expectedRevision: 0,
      enabled: true,
      overrides: {},
    });
    await packages.reconcileDevice('dev-1');

    const bSkillList = await skills.execute(botB, { action: 'list' });
    assert.equal(bSkillList.installed.some((entry) => entry.installationId === installationId && entry.enabled), true);

    // Cross-Bot usage observation from Bot B credits owner Bot A's skill_usage!
    await skills.reportUse(botB, {
      requestId: 'a'.repeat(64),
      installationId,
      version: assignedInst.targetVersion,
      skillName: 'sql-tuning',
      skillPath: '.',
      path: 'SKILL.md',
    });

    const curatedReport = await skills.learningTool({ ...botA, origin: 'curator' }, 'skill_usage.curated_report', {});
    const reportEntry = curatedReport.find((entry) => entry.name === 'sql-tuning');
    assert.ok(reportEntry);
    assert.equal(reportEntry.use_count, 1, 'expected Bot B usage to roll up to owner Bot A');
    assert.equal(reportEntry.pinned, true, 'expected shared skill to carry pinned immunity in curated_report');
    assert.equal(reportEntry.shared, true);

    // Autonomous single-Bot archival and Curator consolidation delete must refuse shared skills!
    const [archivedOk, archivedMsg] = await skills.learningTool({ ...botA, origin: 'curator' }, 'skill_usage.archive_skill', {
      name: 'sql-tuning',
    });
    assert.equal(archivedOk, false);
    assert.match(archivedMsg, /shared across Bots/i);

    // Create a target skill so we can attempt curator consolidation delete on sql-tuning.
    await skills.learningTool({ ...botA, origin: 'curator' }, 'skill_manage', {
      action: 'create',
      name: 'db-playbook',
      content: makeSkillMd('db-playbook', 'Unified database playbook', 'Covers SQL tuning.'),
    });
    await skills.learningTool({ ...botA, origin: 'curator' }, 'skill_view', { name: 'sql-tuning' });
    await skills.learningTool({ ...botA, origin: 'curator' }, 'skill_view', { name: 'db-playbook' });
    const deleteShared = JSON.parse(
      await skills.learningTool({ ...botA, origin: 'curator' }, 'skill_manage', {
        action: 'delete',
        name: 'sql-tuning',
        absorbed_into: 'db-playbook',
      }),
    );
    assert.equal(deleteShared.success, false);
    assert.match(deleteShared.error, /shared across Bots/i);

    // 3. Switch to 'global': respects explicit opt-out (revision > 0) while auto-enabling untouched & future Bots.
    const bCurrentCap = store.getBotCapability('dev-1', 'bot-b', installationId);
    store.putBotCapability('dev-1', 'bot-b', installationId, {
      expectedRevision: bCurrentCap.revision,
      enabled: false,
      overrides: {},
    });
    assert.equal(store.getBotCapability('dev-2', 'bot-c', installationId).enabled, false);

    const globalInst = store.renameInstallation(installationId, {
      expectedRevision: store.getInstallation(installationId).revision,
      visibilityScope: 'global',
    });
    assert.equal(globalInst.visibilityScope, 'global');
    assert.equal(store.getBotCapability('dev-2', 'bot-c', installationId).enabled, true, 'untouched Bot C auto-enabled');
    assert.equal(store.getBotCapability('dev-1', 'bot-b', installationId).enabled, false, 'explicit opt-out on Bot B preserved');

    // Future newly created Bot D on dev-2 also gets global skill enabled automatically!
    store.replaceDeviceBots('dev-2', [
      { deviceId: 'dev-2', botId: 'bot-c', name: 'Bot C', isPrimary: true },
      { deviceId: 'dev-2', botId: 'bot-d', name: 'Bot D', isPrimary: false },
    ]);
    assert.equal(store.getBotCapability('dev-2', 'bot-d', installationId).enabled, true, 'new Bot D auto-enabled');
  });
});

test('curator lifecycle transitions (mark_stale, archive_skill) and optional consolidation delete archive private skills while keeping history', async () => {
  await withSkillHarness(async ({ store, getSkills }) => {
    const skills = getSkills();
    const botA = { deviceId: 'dev-1', botId: 'bot-a' };
    const curator = { ...botA, origin: 'curator', sessionId: 'job-curate-1' };

    const s1 = JSON.parse(
      await skills.learningTool(curator, 'skill_manage', {
        action: 'create',
        name: 'old-helper',
        content: makeSkillMd('old-helper', 'Rarely used helper', 'Legacy steps.'),
      }),
    );
    const s2 = JSON.parse(
      await skills.learningTool(curator, 'skill_manage', {
        action: 'create',
        name: 'dup-helper',
        content: makeSkillMd('dup-helper', 'Duplicate helper', 'Duplicate steps.'),
      }),
    );
    const s3 = JSON.parse(
      await skills.learningTool(curator, 'skill_manage', {
        action: 'create',
        name: 'canonical-helper',
        content: makeSkillMd('canonical-helper', 'Canonical helper', 'Merged canonical steps.'),
      }),
    );
    assert.equal(s1.success && s2.success && s3.success, true);
    const initialItems = (await skills.review(botA, { action: 'list' })).items;
    const s1InstId = initialItems.find((x) => x.name === 'old-helper')?.installationId;
    const s2InstId = initialItems.find((x) => x.name === 'dup-helper')?.installationId;
    assert.ok(s1InstId && s2InstId);

    // 14-day stale mark -> 30-day archive_skill disables Bot capability binding while keeping skill recoverable.
    await skills.learningTool(curator, 'skill_usage.set_state', { name: 'old-helper', state: 'stale' });
    assert.equal((await skills.review(botA, { action: 'list' })).items.find((x) => x.name === 'old-helper')?.state, 'stale');

    const [archivedOk] = await skills.learningTool(curator, 'skill_usage.archive_skill', { name: 'old-helper' });
    assert.equal(archivedOk, true);
    assert.equal(store.getBotCapability('dev-1', 'bot-a', s1InstId).enabled, false);

    // Curator consolidation delete(absorbed_into=...) archives dup-helper instead of hard-deleting revisions.
    await skills.learningTool(curator, 'skill_view', { name: 'dup-helper' });
    await skills.learningTool(curator, 'skill_view', { name: 'canonical-helper' });
    const consolidated = JSON.parse(
      await skills.learningTool(curator, 'skill_manage', {
        action: 'delete',
        name: 'dup-helper',
        absorbed_into: 'canonical-helper',
      }),
    );
    assert.equal(consolidated.success, true);
    assert.equal(consolidated.archived, true);
    assert.equal(consolidated.absorbed_into ?? consolidated.absorbedInto, 'canonical-helper');
    assert.equal(store.getBotCapability('dev-1', 'bot-a', s2InstId).enabled, false);

    const allWithArchived = await skills.review(botA, { action: 'list', includeArchived: true });
    assert.equal(allWithArchived.items.find((x) => x.name === 'dup-helper')?.state, 'archived');
    assert.equal(allWithArchived.items.find((x) => x.name === 'canonical-helper')?.state, 'active');
  });
});

test('batch skill_manage rollback preserves center.sqlite binding, global->assigned shrinks auto-seeded capabilities while keeping explicit ones, and review archive rejects shared skills', async () => {
  await withSkillHarness(async ({ store, getSkills }) => {
    const skills = getSkills();
    const botA = { deviceId: 'dev-1', botId: 'bot-a' };
    const curator = { ...botA, origin: 'curator', sessionId: 'job-batch-rollback-1' };

    // 1. Batch skill_manage cross-DB rollback safety (skills.sqlite + center.sqlite)
    for (const name of ['rollback-victim', 'surviving-skill', 'scope-shrink-skill']) {
      const created = JSON.parse(
        await skills.learningTool(curator, 'skill_manage', {
          action: 'create',
          name,
          content: makeSkillMd(name, `Skill ${name}`, `Steps for ${name}.`),
        }),
      );
      assert.equal(created.success, true);
    }

    const listedBefore = (await skills.review(botA, { action: 'list' })).items;
    const victimItem = listedBefore.find((x) => x.name === 'rollback-victim');
    const shrinkItem = listedBefore.find((x) => x.name === 'scope-shrink-skill');
    assert.ok(victimItem?.installationId);
    assert.ok(shrinkItem?.installationId);
    assert.equal(store.getBotCapability('dev-1', 'bot-a', victimItem.installationId).enabled, true);

    await skills.learningTool(curator, 'skill_view', { name: 'rollback-victim' });
    await skills.learningTool(curator, 'skill_view', { name: 'surviving-skill' });

    const batchRolledBack = JSON.parse(
      await skills.learningTool(curator, 'skill_manage', {
        operations: [
          {
            action: 'delete',
            name: 'rollback-victim',
            absorbed_into: 'surviving-skill',
          },
          {
            action: 'intentional_invalid_op',
            name: 'surviving-skill',
          },
        ],
      }),
    );
    assert.equal(batchRolledBack.success, false);
    assert.equal(batchRolledBack.rolled_back, true);
    assert.equal(batchRolledBack.operations_applied, 0);
    assert.equal(batchRolledBack.results?.[0]?.success, true);
    assert.equal(batchRolledBack.results?.[1]?.success, false);

    const listedAfterRollback = (await skills.review(botA, { action: 'list' })).items;
    assert.equal(
      listedAfterRollback.find((x) => x.name === 'rollback-victim')?.state,
      'active',
      'skills.sqlite state must remain active after batch rollback',
    );
    assert.equal(
      store.getBotCapability('dev-1', 'bot-a', victimItem.installationId).enabled,
      true,
      'center.sqlite capability binding must remain enabled: true after batch rollback',
    );

    // 2. visibilityScope 'global' -> 'assigned' permission shrinkage
    // First set to 'assigned' and explicitly grant Bot C via putBotCapability, leaving Bot B untouched.
    const instId = shrinkItem.installationId;
    const assignedFirst = store.renameInstallation(instId, {
      expectedRevision: store.getInstallation(instId).revision,
      visibilityScope: 'assigned',
    });
    assert.equal(assignedFirst.visibilityScope, 'assigned');

    const explicitBotC = store.putBotCapability('dev-2', 'bot-c', instId, {
      expectedRevision: store.getBotCapability('dev-2', 'bot-c', instId).revision,
      enabled: true,
      overrides: {},
    });
    assert.equal(explicitBotC.enabled, true);
    assert.equal('explicitAssigned' in explicitBotC, false);
    assert.equal(store.getBotCapability('dev-1', 'bot-b', instId).enabled, false);

    // Promote to 'global' -> untouched non-owner Bot B automatically receives enabled: true.
    const promotedGlobal = store.renameInstallation(instId, {
      expectedRevision: store.getInstallation(instId).revision,
      visibilityScope: 'global',
    });
    assert.equal(promotedGlobal.visibilityScope, 'global');
    const autoBotBCap = store.getBotCapability('dev-1', 'bot-b', instId);
    assert.equal(autoBotBCap.enabled, true, 'non-owner Bot B auto-enabled under global scope');
    assert.equal('autoSeeded' in autoBotBCap, false);
    assert.equal(store.getBotCapability('dev-2', 'bot-c', instId).enabled, true);

    // 3a. Manual archive via foreground review() must reject while 'global' with INVALID_STATE + 'shared'
    const currentShrinkGlobal = (await skills.review(botA, { action: 'list' })).items.find(
      (x) => x.skillId === shrinkItem.skillId,
    );
    await assert.rejects(
      skills.review(botA, {
        action: 'archive',
        skillId: shrinkItem.skillId,
        expectedRevision: currentShrinkGlobal.stateRevision,
        requestId: 'req-manual-archive-global',
      }),
      (err) => err?.code === 'INVALID_STATE' && String(err?.message ?? '').toLowerCase().includes('shared'),
    );

    // Downgrade 'global' -> 'assigned': auto-seeded Bot B shrinks to enabled: false, while explicit Bot C stays enabled: true!
    const downgradedAssigned = store.renameInstallation(instId, {
      expectedRevision: store.getInstallation(instId).revision,
      visibilityScope: 'assigned',
    });
    assert.equal(downgradedAssigned.visibilityScope, 'assigned');
    assert.equal(
      store.getBotCapability('dev-1', 'bot-b', instId).enabled,
      false,
      'auto-seeded non-owner Bot B binding must shrink to enabled: false when downgraded to assigned',
    );
    assert.equal(
      store.getBotCapability('dev-2', 'bot-c', instId).enabled,
      true,
      'explicitly assigned Bot C binding must remain enabled: true when downgraded to assigned',
    );
    assert.equal(store.getBotCapability('dev-1', 'bot-a', instId).enabled, true);

    // 3b. Manual archive via foreground review() must also reject while 'assigned' with INVALID_STATE + 'shared'
    const currentShrinkAssigned = (await skills.review(botA, { action: 'list' })).items.find(
      (x) => x.skillId === shrinkItem.skillId,
    );
    await assert.rejects(
      skills.review(botA, {
        action: 'archive',
        skillId: shrinkItem.skillId,
        expectedRevision: currentShrinkAssigned.stateRevision,
        requestId: 'req-manual-archive-assigned',
      }),
      (err) => err?.code === 'INVALID_STATE' && String(err?.message ?? '').toLowerCase().includes('shared'),
    );
  });
});

test('center learning defaults consolidate=false and restores automatic review counters when preempted before mutation', async () => {
  const activeSignals = [];
  await withSkillHarness(
    async ({ learning }) => {
      const botA = { deviceId: 'dev-1', botId: 'bot-a' };
      const initial = await learning.execute(botA, { action: 'status' });
      assert.equal(initial.settings.curator.consolidate, false);
      assert.equal(initial.settings.curator.staleAfterDays, 14);
      assert.equal(initial.settings.curator.archiveAfterDays, 30);
      assert.equal(initial.settings.review.memoryEvery, 10);
      assert.equal(initial.settings.review.skillEvery, 10);
      assert.deepEqual(initial.policy, {
        globalEnabled: false,
        globalRevision: 0,
        overrideEnabled: null,
        effectiveEnabled: false,
        enabledEpoch: null,
      });
      assert.equal(initial.settings.review.enabled, false);
      assert.equal(initial.settings.enabled, false);
      assert.equal(initial.settings.curator.enabled, false);
      assert.equal(initial.settings.curator.paused, true);

      // Explicitly enable botA and configure lower thresholds and consolidate=true.
      const configured = await learning.execute(botA, {
        action: 'configure',
        expectedRevision: initial.settings.revision,
        config: {
          review: { enabled: true, memoryEvery: 2, skillEvery: 4 },
          curator: { consolidate: true },
        },
      });
      assert.equal(configured.settings.curator.consolidate, true);
      assert.equal(configured.settings.review.memoryEvery, 2);
      assert.equal(configured.settings.review.skillEvery, 4);
      assert.equal(configured.policy.effectiveEnabled, true);
      const policyEpoch = configured.policy.enabledEpoch;
      assert.ok(Number.isSafeInteger(policyEpoch) && policyEpoch > 0);

      const baseSnapshot = {
        messages: [
          { role: 'user', content: 'Run deployment checks' },
          { role: 'assistant', content: 'Done.' },
        ],
        model: 'gpt-test',
        provider: 'openai',
        sessionId: 'conv-1',
        memoryEnabled: true,
        memory: { enabled: true, canRead: true, canWrite: true, mode: 'read-write' },
      };

      // Start an automatic review job that consumes turns=2, iterations=4, then cancel it before any mutation.
      const started = await learning.execute(botA, {
        action: 'start',
        mode: 'review',
        automatic: true,
        policyEpoch,
        requestId: 'auto-review-1',
        turns: 2,
        iterations: 4,
        snapshot: { ...baseSnapshot, span: { afterEntryId: 0, throughEntryId: 4 } },
      });
      assert.ok(started.jobId);
      assert.equal(started.status, 'queued');

      await learning.execute(botA, { action: 'cancel', jobId: started.jobId });
      await new Promise((r) => setTimeout(r, 20));

      const afterCancel = await learning.execute(botA, { action: 'status' });
      assert.equal(afterCancel.lastJob?.status, 'cancelled');
      assert.equal(afterCancel.counters.turnsSinceMemoryReview, 2, 'unmutated cancelled job must restore memory counter');
      assert.equal(afterCancel.counters.itersSinceSkillReview, 4, 'unmutated cancelled job must restore skill counter');

      // Because counters were restored, the next idle automatic start (even with turns=0, iterations=0) launches immediately!
      const retried = await learning.execute(botA, {
        action: 'start',
        mode: 'review',
        automatic: true,
        policyEpoch,
        requestId: 'auto-review-2',
        turns: 0,
        iterations: 0,
        snapshot: { ...baseSnapshot, span: { afterEntryId: 4, throughEntryId: 4 } },
      });
      assert.ok(retried.jobId, 'expected restored counters to trigger review on next idle window');
      activeSignals.at(-1)?.resolveNow({ status: 'completed', summary: 'Nothing to save.' });
      await new Promise((r) => setTimeout(r, 30));

      const afterFinish = await learning.execute(botA, { action: 'status' });
      assert.equal(afterFinish.counters.turnsSinceMemoryReview, 0);
      assert.equal(afterFinish.counters.itersSinceSkillReview, 0);
    },
    {
      runLearningJob: (_payload, { signal }) =>
        new Promise((resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (signal?.aborted) return onAbort();
          signal?.addEventListener('abort', onAbort, { once: true });
          activeSignals.push({
            resolveNow(value) {
              signal?.removeEventListener('abort', onAbort);
              resolve(value);
            },
          });
        }),
    },
  );
});

test('automatic learning defaults off, honors 3-state precedence, unifies review/curate gating, enforces boundary epochs, and migrates legacy settings', async () => {
  const runs = [];
  let holdNextJob = false;
  const runJob = async ({ mode, snapshot, config }, { signal }) => {
    runs.push({ mode, automatic: config.automatic, messageCount: (snapshot?.messages ?? []).length });
    if (holdNextJob) {
      holdNextJob = false;
      await new Promise((_, reject) => {
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    return { summary: 'Done.' };
  };
  await withSkillHarness(async ({ dataRoot, store, getSkills, learning: initialLearning }) => {
    const botA = { deviceId: 'dev-1', botId: 'bot-a' };
    const botB = { deviceId: 'dev-1', botId: 'bot-b' };
    const botC = { deviceId: 'dev-2', botId: 'bot-c' };

    // Simulate a pre-v1 legacy learning.sqlite with omitted enabled, default-filled enabled=true + 10000, and explicit enabled=false.
    await initialLearning.close();
    {
      using legacy = new DatabaseSync(path.join(dataRoot, 'learning.sqlite'));
      legacy.exec('DROP TABLE IF EXISTS learning_policy; PRAGMA user_version = 0;');
      legacy.prepare('INSERT INTO learning_settings VALUES (?, ?, ?, ?)').run(
        botA.deviceId, botA.botId, JSON.stringify({ review: { memoryEvery: 2, skillEvery: 4 } }), 1,
      );
      legacy.prepare('INSERT INTO learning_settings VALUES (?, ?, ?, ?)').run(
        botB.deviceId, botB.botId, JSON.stringify({ review: { enabled: true, memoryEvery: 10000, skillEvery: 10000 } }), 2,
      );
      legacy.prepare('INSERT INTO learning_settings VALUES (?, ?, ?, ?)').run(
        botC.deviceId, botC.botId, JSON.stringify({ review: { enabled: false, memoryEvery: 3, skillEvery: 6 } }), 1,
      );
    }

    const learning = await openLearningService({ dataRoot, store, skills: getSkills(), runLearningJob: runJob });
    const driver = createBotLearning({
      host: { deviceId: botA.deviceId, getBot: (id) => (id === 'bot-a' ? { ...botA, primaryConversationId: 'conv-1' } : null) },
      getCenterClient: () => ({
        botLearning: (deviceId, botId, input) => learning.execute({ deviceId, botId }, input),
      }),
    });
    try {
      // 1. v0 -> v1 migration: global defaults OFF; omitted and legacy true become null (inherit); explicit false and 10000 preserved.
      assert.equal(learning.getPolicy().enabled, false);
      assert.equal(learning.getPolicy().revision, 0);
      assert.equal(learning.getPolicy().enabledEpoch, 0);
      const statusA0 = await learning.execute(botA, { action: 'status' });
      assert.deepEqual(statusA0.policy, {
        globalEnabled: false, globalRevision: 0, overrideEnabled: null, effectiveEnabled: false, enabledEpoch: null,
      });
      assert.deepEqual(statusA0.settings.review, { enabled: false, memoryEvery: 2, skillEvery: 4 });
      assert.equal(statusA0.settings.revision, 1);
      assert.equal(statusA0.settings.curator.enabled, false);
      assert.equal(statusA0.settings.curator.paused, true);

      const statusB0 = await learning.execute(botB, { action: 'status' });
      assert.equal(statusB0.policy.overrideEnabled, null);
      assert.equal(statusB0.policy.effectiveEnabled, false);
      assert.equal(statusB0.settings.review.memoryEvery, 10000);
      assert.equal(statusB0.settings.review.skillEvery, 10000);

      const statusC0 = await learning.execute(botC, { action: 'status' });
      assert.equal(statusC0.policy.overrideEnabled, false);
      assert.equal(statusC0.policy.effectiveEnabled, false);

      // 2. Tool & authorized MCP schema + authorization checks.
      const tool = createBotManagementTools({
        collaboration: { manageBotLearning: ({ botId, input }) => driver.manageBotLearning(botId, input) },
        memoRequestId: () => 'configure-auto-learning',
      }).find((item) => item.name === 'manage_bot_learning');
      assert.deepEqual(tool.properties.config.properties.review.properties.enabled.type, ['boolean', 'null']);

      const operations = openOperations({
        store,
        bridge: { call: () => assert.fail('Configuring learning must not require a Host bridge call') },
        owner: (method, route, { params, body }) => {
          if (route === '/api/learning-policy') {
            return method === 'GET' ? learning.getPolicy() : learning.putPolicy(body);
          }
          assert.equal(method, 'POST');
          assert.equal(route, '/api/devices/:deviceId/bots/:botId/learning');
          return learning.execute(params, body);
        },
      });
      const oauth = { kind: 'oauth', clientId: 'learning-settings' };
      const configureMcp = (permission, args) => operations.call({
        ...oauth, scopes: [`pibot:capabilities:${permission}`],
      }, 'capability_learning_configure', args);
      await assert.rejects(configureMcp('read', { ...botA, expectedRevision: 1, config: { review: { enabled: true } } }), { code: 'FORBIDDEN' });
      await assert.rejects(configureMcp('write', { ...botA, expectedRevision: 1, config: { review: { enabled: 'false' } } }), { code: 'INVALID_ARGUMENT' });

      // 3. Explicit per-Bot enable overrides global OFF; old Host missing policyEpoch and stale policyEpoch are deferred safely.
      const enabledA = await tool.run(
        { ...botA, action: 'configure', expectedRevision: 1, config: { review: { enabled: true } } },
        botA, null, {}, {},
      );
      assert.equal(enabledA.policy.overrideEnabled, true);
      assert.equal(enabledA.policy.effectiveEnabled, true);
      const botAEpoch = enabledA.policy.enabledEpoch;
      assert.ok(Number.isSafeInteger(botAEpoch) && botAEpoch > 0);
      assert.equal((await learning.execute(botB, { action: 'status' })).policy.effectiveEnabled, false);

      const baseStart = {
        action: 'start', mode: 'review', automatic: true,
        turns: 2, iterations: 4,
        snapshot: {
          model: 'gpt-test',
          sessionId: 'conv-1',
          span: { afterEntryId: 0, throughEntryId: 4 },
          memory: { enabled: true, canRead: true, canWrite: true, mode: 'read-write' },
        },
      };
      const beforeBoundaryChecks = await learning.execute(botA, { action: 'status' });
      assert.deepEqual(
        await learning.execute(botA, { ...baseStart, requestId: 'old-host-no-epoch' }),
        { status: 'deferred', jobId: null, reason: 'policy-boundary-required' },
      );
      assert.deepEqual(
        await learning.execute(botA, { ...baseStart, policyEpoch: botAEpoch + 99, requestId: 'stale-epoch-start' }),
        { status: 'deferred', jobId: null, reason: 'policy-changed' },
      );
      assert.deepEqual((await learning.execute(botA, { action: 'status' })).counters, beforeBoundaryChecks.counters);

      // 4. Active automatic review on explicitly-enabled botA survives global ON -> OFF toggle undisturbed.
      holdNextJob = true;
      const activeA = await learning.execute(botA, {
        ...baseStart, policyEpoch: botAEpoch, requestId: 'review-before-disable',
      });
      assert.ok(activeA.jobId);

      const globalOn = learning.putPolicy({ expectedRevision: 0, enabled: true });
      assert.equal(globalOn.enabled, true);
      assert.equal((await learning.execute(botB, { action: 'status' })).policy.effectiveEnabled, true);
      assert.equal((await learning.execute(botC, { action: 'status' })).policy.effectiveEnabled, false, 'explicit false overrides global ON');
      assert.equal((await learning.execute(botA, { action: 'status' })).policy.enabledEpoch, botAEpoch);

      const globalOff = learning.putPolicy({ expectedRevision: globalOn.revision, enabled: false });
      assert.equal(globalOff.enabled, false);
      assert.equal((await learning.execute(botB, { action: 'status' })).policy.effectiveEnabled, false);
      const statusAWhileGlobalOff = await learning.execute(botA, { action: 'status' });
      assert.equal(statusAWhileGlobalOff.policy.effectiveEnabled, true);
      assert.equal(statusAWhileGlobalOff.policy.enabledEpoch, botAEpoch);
      assert.equal(statusAWhileGlobalOff.activeJob?.jobId, activeA.jobId, 'global toggle must not cancel explicitly enabled Bot job');

      // 5. Explicitly disabling botA cancels active automatic review without restoring counters and blocks BOTH auto review & auto curate.
      const disabledA = await tool.run(
        { ...botA, action: 'configure', expectedRevision: enabledA.settings.revision, config: { review: { enabled: false } } },
        botA, null, {}, {},
      );
      assert.deepEqual(disabledA.settings.review, { enabled: false, memoryEvery: 2, skillEvery: 4 });
      assert.equal(disabledA.policy.overrideEnabled, false);
      assert.equal(disabledA.policy.effectiveEnabled, false);
      assert.equal((await learning.execute(botA, { action: 'next', jobId: activeA.jobId })).status, 'cancelled');
      const afterDisableA = await learning.execute(botA, { action: 'status' });
      assert.equal(afterDisableA.counters.turnsSinceMemoryReview, 0, 'policy-disabled cancellation must not restore counters');
      assert.equal(afterDisableA.counters.itersSinceSkillReview, 0);

      for (const blocked of [
        { ...baseStart, policyEpoch: botAEpoch, requestId: 'review-while-disabled' },
        { ...baseStart, requestId: 'old-host-review-while-disabled' },
        { action: 'start', mode: 'curate', automatic: true, requestId: 'curate-while-disabled', snapshot: { sessionId: 'conv-1', messages: [{ role: 'user', content: 'should-strip' }] } },
      ]) {
        assert.deepEqual(await learning.execute(botA, blocked), { status: 'deferred', jobId: null, reason: 'disabled' });
      }
      assert.deepEqual((await learning.execute(botA, { action: 'status' })).counters, afterDisableA.counters);

      // Manual review and manual curate (with messages stripped to empty) remain allowed while disabled.
      for (const [mode, snapshot] of [
        ['review', baseStart.snapshot],
        ['curate', { model: 'gpt-test', sessionId: 'conv-1', messages: [{ role: 'user', content: 'never-keep-in-curate' }] }],
      ]) {
        const receipt = await learning.execute(botA, {
          action: 'start', mode, automatic: false, requestId: `manual-while-off-${mode}`, snapshot,
        });
        assert.ok(receipt.jobId);
        assert.equal((await learning.execute(botA, { action: 'next', jobId: receipt.jobId })).status, 'completed');
      }
      assert.equal(runs.at(-1)?.mode, 'curate');
      assert.equal(runs.at(-1)?.messageCount, 0, 'curate must strip chat messages');

      // 6. Restart preserves explicit override=false even when global turns ON; restoring null follows global with a fresh epoch & anchor cursor.
      await learning.close();
      const reopened = await openLearningService({ dataRoot, store, skills: getSkills(), runLearningJob: runJob });
      try {
        const globalOnAgain = reopened.putPolicy({ expectedRevision: globalOff.revision, enabled: true });
        const reopenedA = await reopened.execute(botA, { action: 'status' });
        assert.equal(reopenedA.policy.overrideEnabled, false);
        assert.equal(reopenedA.policy.effectiveEnabled, false);

        const operationsReopened = openOperations({
          store,
          bridge: { call: () => assert.fail('Configuring learning must not require a Host bridge call') },
          owner: (_method, _route, { params, body }) => reopened.execute(params, body),
        });
        const inherited = await operationsReopened.call(
          { ...oauth, scopes: ['pibot:capabilities:write'] },
          'capability_learning_configure',
          { ...botA, expectedRevision: reopenedA.settings.revision, config: { review: { enabled: null } } },
        );
        assert.equal(inherited.policy.overrideEnabled, null);
        assert.equal(inherited.policy.effectiveEnabled, true);
        const resumedEpoch = inherited.policy.enabledEpoch;
        assert.ok(resumedEpoch > botAEpoch);

        // First automatic review in new epoch accepts Host-anchored afterEntryId skipping disabled entries 5..10.
        const resumed = await reopened.execute(botA, {
          ...baseStart,
          policyEpoch: resumedEpoch,
          requestId: 'review-after-reenable-skip-off-period',
          snapshot: { ...baseStart.snapshot, span: { afterEntryId: 10, throughEntryId: 14 } },
        });
        assert.ok(resumed.jobId);
        assert.equal((await reopened.execute(botA, { action: 'next', jobId: resumed.jobId })).status, 'completed');
        assert.deepEqual((await reopened.execute(botA, { action: 'status' })).counters.reviewCursor, {
          sessionId: 'conv-1', throughEntryId: 14, epoch: resumedEpoch,
        });

        // 7. Global disable also cancels an active automatic curate job on an inheriting Bot.
        holdNextJob = true;
        const activeCurateB = await reopened.execute(botB, {
          action: 'start', mode: 'curate', automatic: true,
          policyEpoch: globalOnAgain.enabledEpoch,
          requestId: 'auto-curate-b-before-global-off',
          snapshot: { model: 'gpt-test', sessionId: 'conv-b', messages: [] },
        });
        assert.ok(activeCurateB.jobId);
        reopened.putPolicy({ expectedRevision: globalOnAgain.revision, enabled: false });
        assert.equal((await reopened.execute(botB, { action: 'next', jobId: activeCurateB.jobId })).status, 'cancelled');
      } finally {
        await reopened.close();
      }
    } finally {
      await driver.close();
      await learning.close();
    }
  }, { runLearningJob: runJob });
});

test('host bot-learning waits for idle settle, preempts on foreground activity, includes delegated Scope work turns, and emits live mascot states', async () => {
  let botIdle = true;
  let snapshotReads = 0;
  const liveStates = [];
  const centerCalls = [];
  const allEntries = [
    {
      id: 1,
      kind: 'input',
      data: { turn: { sender: { kind: 'user' } } },
      model: [{ role: 'user', content: 'First task' }],
    },
    {
      id: 2,
      kind: 'answer',
      model: [
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'tc1', name: 'bash', arguments: { cmd: 'ls' } }],
        },
        {
          role: 'toolResult',
          toolCallId: 'tc1',
          content: [{ type: 'text', text: 'ok' }],
        },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Completed first task.' }],
        },
      ],
    },
    {
      id: 3,
      kind: 'input',
      data: { turn: { sender: { kind: 'user' } } },
      model: [{ role: 'user', content: 'Second task' }],
    },
    {
      id: 4,
      kind: 'answer',
      model: [{ role: 'assistant', content: [{ type: 'text', text: 'Completed second task.' }] }],
    },
    {
      id: 5,
      kind: 'host.work-trigger',
      data: { attribution: { kind: 'bot', channel: 'room' } },
      model: [{ role: 'user', content: 'Delegated room work' }],
    },
    {
      id: 6,
      kind: 'answer',
      model: [{ role: 'assistant', content: [{ type: 'text', text: 'Completed delegated work.' }] }],
    },
  ];
  const entries = [];
  const submissions = new Map([
    ['sub-1', { type: 'input', entry: 1, answer: 2 }],
    ['sub-2', { type: 'input', entry: 3, answer: 4 }],
    ['sub-work-1', { type: 'input', entry: 5, answer: 6 }],
  ]);

  let resolveNextPoll = null;
  let activeJobCounter = 0;
  let jobsCancelled = 0;

  const botObj = {
    botId: 'bot-a',
    deviceId: 'dev-1',
    name: 'Bot A',
    cwd: process.cwd(),
    primaryConversationId: 'conv-1',
    archivedAt: null,
    createdAt: new Date(Date.now() - 86_400_000).toISOString(),
    lastActivityAt: new Date().toISOString(),
  };

  const botLearning = createBotLearning({
    host: {
      deviceId: 'dev-1',
      getBot: (id) => (id === 'bot-a' ? botObj : null),
      listBots: () => [botObj],
      getBotSoul: () => ({ text: 'You are Bot A.' }),
    },
    getHarness: () => ({
      submission: async (subId) =>
        submissions.has(subId) ? { status: async () => submissions.get(subId) } : null,
      commit: async (fn) =>
        fn({
          entry: (entryId) => entries.find((e) => e.id === entryId) ?? null,
        }),
    }),
    models: { getModel: () => ({ id: 'test-model' }) },
    getBotModels: () => ({ 'bot-a': { modelRef: 'openai/gpt-test' } }),
    getCenterClient: () => ({
      botLearning: async (_deviceId, _botId, payload, signal) => {
        centerCalls.push(payload);
        if (payload.action === 'status') {
          return {
            policy: {
              globalEnabled: true, globalRevision: 1, overrideEnabled: null,
              effectiveEnabled: true, enabledEpoch: 1,
            },
            settings: {
              reviewModelRef: null, curatorModelRef: null, curator: { minIdleHours: 2 },
              review: { enabled: true },
            },
            counters: {
              reviewCursor: activeJobCounter > 0 ? { sessionId: 'conv-1', throughEntryId: 6, epoch: 1 } : null,
              jobsCancelled,
              jobsInterrupted: 0,
            },
            activeJob: null,
          };
        }
        if (payload.action === 'start') {
          const jobId = `job-${++activeJobCounter}`;
          return { jobId, status: 'running' };
        }
        if (payload.action === 'next') {
          return await new Promise((resolve, reject) => {
            const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            if (signal?.aborted) return onAbort();
            signal?.addEventListener('abort', onAbort, { once: true });
            resolveNextPoll = (val) => {
              signal?.removeEventListener('abort', onAbort);
              resolve(val);
            };
          });
        }
        if (payload.action === 'cancel') {
          jobsCancelled += 1;
          return { jobId: payload.jobId, status: 'cancelled' };
        }
        return { status: 'ok' };
      },
    }),
    plugins: {
      actionByName: async () => {
        throw Object.assign(new Error('disabled'), { code: 'EXTENSION_DISABLED' });
      },
    },
    schedules: { listTasks: () => [] },
    getUsableModelRefs: () => new Set(['openai/gpt-test']),
    registry: { install: () => {}, uninstall: () => {} },
    context: {},
    openPrimaryConversation: async () => {
      snapshotReads += 1;
      return { entries: async () => ({ items: [...entries].reverse(), next: null }) };
    },
    dropEnvFor: () => {},
    isBotIdle: async () => botIdle,
    onLearningStateChange: (botId, state) => {
      liveStates.push({ botId, state: structuredClone(state) });
    },
    idleSettleMs: 40,
  });

  try {
    // 0. Default OFF (before snapshot) and legacy snapshots without learningPolicy make ZERO Center calls and ZERO conversation reads.
    botLearning.noteCompletedSubmission('bot-a', { status: 'done', submissionId: 'sub-1' });
    botLearning.noteCompletedWorkTurn('bot-a', { unified: true, submissionId: 'sub-work-1' });
    await botLearning.applyLearningSnapshot({ protocol: 1, revision: 1 });
    botLearning.noteCompletedSubmission('bot-a', { status: 'done', submissionId: 'sub-1' });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(centerCalls, [], 'disabled automatic learning must not poll Center status or start');
    assert.equal(snapshotReads, 0, 'disabled automatic learning must not read the primary conversation');

    // Enable automatic learning on an empty conversation (anchors cutoffEntryId = 0), then append post-enable turns.
    await botLearning.applyLearningSnapshot({
      protocol: 1,
      revision: 2,
      learningPolicy: { enabled: true, enabledEpoch: 1, bots: { 'bot-a': { effectiveEnabled: true, enabledEpoch: 1 } } },
    });
    entries.push(...allEntries);

    // 1. Trigger submission, then immediately preempt before the 40ms settle window expires.
    botLearning.noteCompletedSubmission('bot-a', { status: 'done', submissionId: 'sub-1' });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(centerCalls.filter((c) => c.action === 'start').length, 0, 'must not start learning before idle settle window');

    botIdle = false;
    botLearning.preemptForForeground('bot-a');
    await new Promise((r) => setTimeout(r, 55));
    assert.equal(centerCalls.filter((c) => c.action === 'start').length, 0, 'must not start learning while preempted / foreground busy');

    // 2. Complete second submission + a delegated Scope work turn, then return to idle.
    botIdle = true;
    botLearning.noteCompletedSubmission('bot-a', { status: 'done', submissionId: 'sub-2' });
    botLearning.noteCompletedWorkTurn('bot-a', { unified: true, submissionId: 'sub-work-1' });

    await new Promise((r) => setTimeout(r, 80));
    const startCall = centerCalls.find((c) => c.action === 'start');
    assert.ok(startCall, 'expected settled idle window to send coalesced start');
    assert.equal(startCall.policyEpoch, 1);
    assert.equal(startCall.turns, 3, '2 primary user turns + 1 delegated Scope work turn');
    assert.equal(startCall.iterations, 4, '4 assistant iterations across primary + Scope work turns');
    assert.equal(startCall.snapshot.messages.length, 8, 'full multi-turn trajectory preserved');

    // Active mascot reflection state was emitted!
    assert.equal(liveStates.some((s) => s.state?.active === true && s.state?.phase === 'reviewing'), true);

    // 3. Preempt an actively running automatic review job when user speaks again -> aborts & cancels remote job!
    botLearning.preemptForForeground('bot-a');
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(centerCalls.some((c) => c.action === 'cancel' && c.jobId === 'job-1'), true);
    assert.equal(liveStates.at(-1)?.state?.active, false);
    assert.equal(liveStates.at(-1)?.state?.lastOutcome?.status, 'cancelled');

    // 4. Schedule idle check again -> retries preempted check even with unchanged cursor and completes cleanly!
    const retryPromise = new Promise((resolve) => {
      const check = setInterval(() => {
        if (centerCalls.filter((c) => c.action === 'next').length >= 2 && resolveNextPoll) {
          clearInterval(check);
          resolve();
        }
      }, 10);
    });
    botLearning.scheduleIdleCheck('bot-a');
    await retryPromise;
    resolveNextPoll({
      status: 'completed',
      result: { summary: 'Created skill `release-check`.', updatedSkills: ['release-check'] },
    });
    await new Promise((r) => setTimeout(r, 35));

    const finalState = liveStates.at(-1)?.state;
    assert.equal(finalState?.active, false);
    assert.equal(finalState?.lastOutcome?.status, 'completed');
    assert.equal(finalState?.lastOutcome?.summary, 'Created skill `release-check`.');
    assert.deepEqual(finalState?.lastOutcome?.updatedSkills, ['release-check']);
  } finally {
    await botLearning.close();
  }
});

test('host automatic curator tick stays silent when disabled, never reads chat messages, and respects Center nextCuratorEligibleAt when enabled', async (t) => {
  const fixedNow = Date.parse('2026-12-02T10:00:00.000Z');
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: fixedNow });
  // 'future' | 'due' | 'null' (first run) | 'missing' (older Center)
  let eligibility = 'future';
  let omitStatusPolicy = false;
  let snapshotReads = 0;
  let idleChecks = 0;
  let modelChecks = 0;
  const centerCalls = [];
  const botObj = {
    botId: 'bot-a', deviceId: 'dev-1', name: 'Bot A', cwd: process.cwd(),
    primaryConversationId: 'conv-1', archivedAt: null,
    createdAt: new Date(fixedNow - 86_400_000).toISOString(),
    lastActivityAt: new Date(fixedNow - 3 * 3_600_000).toISOString(),
  };
  const entries = [
    { id: 1, kind: 'input', data: { turn: { sender: { kind: 'user' } } }, model: [{ role: 'user', content: 'Private task' }] },
    { id: 2, kind: 'answer', model: [{ role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }] },
  ];
  const botLearning = createBotLearning({
    host: {
      deviceId: 'dev-1',
      getBot: (id) => (id === 'bot-a' ? botObj : null),
      listBots: () => [botObj],
      getBotSoul: () => ({ text: 'You are Bot A.' }),
    },
    getHarness: () => ({}),
    models: { getModel: () => ({ id: 'gpt-test' }) },
    getBotModels: () => ({ 'bot-a': { modelRef: 'openai/gpt-test' } }),
    getCenterClient: () => ({
      botLearning: async (_deviceId, _botId, payload) => {
        centerCalls.push(payload);
        if (payload.action === 'status') {
          const status = {
            ...(omitStatusPolicy ? {} : {
              policy: {
                globalEnabled: true, globalRevision: 1, overrideEnabled: null,
                effectiveEnabled: true, enabledEpoch: 1,
              },
            }),
            settings: { reviewModelRef: null, curatorModelRef: 'openai/gpt-test', curator: { minIdleHours: 2 } },
            counters: { reviewCursor: null },
            activeJob: null,
          };
          if (eligibility === 'future') status.nextCuratorEligibleAt = new Date(Date.now() + 3_600_000).toISOString();
          if (eligibility === 'due') status.nextCuratorEligibleAt = new Date(Date.now()).toISOString();
          if (eligibility === 'null') status.nextCuratorEligibleAt = null;
          return status;
        }
        if (payload.action === 'start') return { status: 'deferred', jobId: null, mode: payload.mode, automatic: payload.automatic };
        return { status: 'ok' };
      },
    }),
    plugins: {
      actionByName: async () => {
        throw Object.assign(new Error('disabled'), { code: 'EXTENSION_DISABLED' });
      },
    },
    schedules: { listTasks: () => [] },
    getUsableModelRefs: () => {
      modelChecks += 1;
      return new Set(['openai/gpt-test']);
    },
    registry: { install: () => {}, uninstall: () => {} },
    context: {},
    openPrimaryConversation: async () => {
      snapshotReads += 1;
      return { id: 'conv-1', entries: async () => ({ items: [...entries].reverse(), next: null }) };
    },
    dropEnvFor: () => {},
    isBotIdle: async () => {
      idleChecks += 1;
      return true;
    },
    dataPrivacy: {
      filterConversationEntriesForLearning: async (_id, list) => ({
        cleanEntries: list, isolatedCount: 0, tainted: false, taintStartEntryId: null,
      }),
      isConversationTainted: async () => false,
    },
  });
  const tick = async () => {
    t.mock.timers.tick(60_000);
    await botLearning.drainAdmissions();
  };
  const starts = () => centerCalls.filter((call) => call.action === 'start');
  const statuses = () => centerCalls.filter((call) => call.action === 'status');

  try {
    // Default OFF and old Center snapshot lacking learningPolicy: zero status polling, zero reads, zero starts.
    for (let i = 0; i < 3; i += 1) await tick();
    await botLearning.applyLearningSnapshot({ protocol: 1, revision: 0 });
    for (let i = 0; i < 3; i += 1) await tick();
    assert.equal(statuses().length, 0);
    assert.equal(snapshotReads, 0);
    assert.equal(starts().length, 0);
    assert.equal(idleChecks, 0);
    assert.equal(modelChecks, 0);

    // Manual curate works while disabled and never reads or transmits chat messages.
    await botLearning.manageBotLearning('bot-a', { action: 'curate' });
    assert.equal(snapshotReads, 0, 'manual curate must not read primary conversation');
    assert.equal(starts().length, 1);
    assert.deepEqual(
      {
        mode: starts()[0].mode,
        automatic: starts()[0].automatic,
        messages: starts()[0].snapshot.messages,
        model: starts()[0].snapshot.model,
        provider: starts()[0].snapshot.provider,
        sessionId: starts()[0].snapshot.sessionId,
      },
      { mode: 'curate', automatic: false, messages: [], model: 'gpt-test', provider: 'openai', sessionId: 'conv-1' },
    );

    // Enable automatic learning -> anchors boundary once (head read), then future eligibility ticks only poll Center status.
    await botLearning.applyLearningSnapshot({
      protocol: 1,
      revision: 1,
      learningPolicy: { enabled: true, enabledEpoch: 1, bots: { 'bot-a': { effectiveEnabled: true, enabledEpoch: 1 } } },
    });
    const readsAfterAnchor = snapshotReads;
    const statusesBeforeTicks = statuses().length;
    for (let i = 0; i < 3; i += 1) await tick();
    assert.equal(statuses().length, statusesBeforeTicks + 3);
    assert.equal(snapshotReads, readsAfterAnchor, 'future eligibility must not read the primary conversation');
    assert.equal(starts().length, 1, 'future eligibility must not POST start');
    assert.equal(idleChecks, 0);
    assert.equal(modelChecks, 1, 'only manual curate checked curatorModelRef so far');

    // Due (boundary equals now), first run (null), and missing field start automatic curate with empty messages & policyEpoch.
    for (const [index, value] of ['due', 'null', 'missing'].entries()) {
      eligibility = value;
      await tick();
      assert.equal(snapshotReads, readsAfterAnchor, `automatic curate (${value}) must not read primary conversation`);
      assert.equal(starts().length, 2 + index);
      assert.deepEqual(
        {
          mode: starts().at(-1).mode,
          automatic: starts().at(-1).automatic,
          policyEpoch: starts().at(-1).policyEpoch,
          messages: starts().at(-1).snapshot.messages,
          model: starts().at(-1).snapshot.model,
          provider: starts().at(-1).snapshot.provider,
          sessionId: starts().at(-1).snapshot.sessionId,
        },
        { mode: 'curate', automatic: true, policyEpoch: 1, messages: [], model: 'gpt-test', provider: 'openai', sessionId: 'conv-1' },
      );
    }

    // Missing status.policy (older Center response) fails closed without starting automatic curate.
    omitStatusPolicy = true;
    const startsBeforeMissingPolicy = starts().length;
    const idleChecksBeforeMissingPolicy = idleChecks;
    await tick();
    assert.equal(starts().length, startsBeforeMissingPolicy, 'missing status.policy must fail closed');
    assert.equal(idleChecks, idleChecksBeforeMissingPolicy, 'missing status.policy must stop before idle check');
    omitStatusPolicy = false;

    // Disabling automatic learning stops curator timer polling completely.
    await botLearning.applyLearningSnapshot({
      protocol: 1,
      revision: 2,
      learningPolicy: { enabled: false, enabledEpoch: 1, bots: { 'bot-a': { effectiveEnabled: false, enabledEpoch: null } } },
    });
    const statusesAfterDisable = statuses().length;
    const startsAfterDisable = starts().length;
    for (let i = 0; i < 3; i += 1) await tick();
    assert.equal(statuses().length, statusesAfterDisable, 'disabled policy must stop curator status polling');
    assert.equal(starts().length, startsAfterDisable);

    // Re-enabling then receiving a legacy snapshot lacking learningPolicy also stops curator timer completely.
    await botLearning.applyLearningSnapshot({
      protocol: 1,
      revision: 3,
      learningPolicy: { enabled: true, enabledEpoch: 2, bots: { 'bot-a': { effectiveEnabled: true, enabledEpoch: 2 } } },
    });
    await botLearning.applyLearningSnapshot({ protocol: 1, revision: 4 });
    const statusesAfterLegacy = statuses().length;
    for (let i = 0; i < 3; i += 1) await tick();
    assert.equal(statuses().length, statusesAfterLegacy, 'legacy snapshot without learningPolicy must stop curator timer');
  } finally {
    await botLearning.close();
  }
});

test('host bot-learning isolates disabled-period history across first enable/new bot, disable/re-enable, restart, offline/fast-toggle, edit fork, out-of-order configure, and privacy', async () => {
  const waitFor = async (predicate, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail('Timed out waiting for expected learning state');
  };

  const holdSessionIds = new Set();
  const startedSnapshots = [];
  const runJob = async ({ mode, snapshot, config }, { signal }) => {
    startedSnapshots.push({ mode, automatic: config.automatic, snapshot: structuredClone(snapshot) });
    if (snapshot?.sessionId && holdSessionIds.has(snapshot.sessionId)) {
      holdSessionIds.delete(snapshot.sessionId);
      await new Promise((_, reject) => {
        const onAbort = () => reject(signal.reason);
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    return { summary: 'Done.' };
  };

  await withSkillHarness(async ({ store, learning }) => {
    // Configure fast 1-iteration trigger while keeping both Bots inheriting global (enabled: null).
    for (const botId of ['bot-a', 'bot-b']) {
      const st = await learning.execute({ deviceId: 'dev-1', botId }, { action: 'status' });
      await learning.execute({ deviceId: 'dev-1', botId }, {
        action: 'configure',
        expectedRevision: st.settings.revision,
        config: { review: { memoryEvery: 1, skillEvery: 1 } },
      });
    }

    // Shared durable store backing BotLearningBoundary across Host restarts (matches pi-durable defineDoc shape).
    const boundaryKind = BotLearningBoundary.definition.kind;
    assert.equal(boundaryKind, 'host.bot-learning-boundary');
    const durableDocs = new Map();
    const entriesByBot = { 'bot-a': [], 'bot-b': [] };
    const convIdByBot = { 'bot-a': 10, 'bot-b': 20 };
    const submissionsByBot = { 'bot-a': new Map(), 'bot-b': new Map() };
    let nextEntryId = 0;
    let nextSubId = 0;
    let taintedAfterEntryId = null;
    let delayConfigureResponse = null;
    let onConfigureReachedCenter = null;

    const appendTurn = (botId, userText, assistantText) => {
      const userId = ++nextEntryId;
      const answerId = ++nextEntryId;
      entriesByBot[botId].push(
        { id: userId, kind: 'host.user-message', data: { turn: { sender: { kind: 'user' } } }, model: [{ role: 'user', content: userText }] },
        { id: answerId, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: assistantText }] }] },
      );
      const subId = `sub-${++nextSubId}`;
      submissionsByBot[botId].set(subId, { type: 'input', entry: userId, answer: answerId });
      return { subId, userId, answerId };
    };

    const botRecords = {
      'bot-a': {
        botId: 'bot-a', deviceId: 'dev-1', name: 'Bot A', cwd: process.cwd(),
        primaryConversationId: 'conv-a', archivedAt: null,
        createdAt: new Date(Date.now() - 86_400_000).toISOString(),
        lastActivityAt: new Date().toISOString(),
      },
      'bot-b': {
        botId: 'bot-b', deviceId: 'dev-1', name: 'Bot B', cwd: process.cwd(),
        primaryConversationId: 'conv-b', archivedAt: null,
        createdAt: new Date(Date.now() - 86_400_000).toISOString(),
        lastActivityAt: new Date().toISOString(),
      },
    };

    const centerCalls = [];
    let conversationReads = 0;
    const createHostDriver = () => createBotLearning({
      host: {
        deviceId: 'dev-1',
        getBot: (id) => botRecords[id] ?? null,
        listBots: () => Object.values(botRecords),
        getBotSoul: (id) => ({ text: `Soul for ${id}` }),
      },
      getHarness: () => ({
        snapshot: async (docDef) => {
          const kind = docDef.definition.kind;
          return durableDocs.has(kind) ? structuredClone(durableDocs.get(kind)) : undefined;
        },
        commit: async (fn) => fn({
          doc: async (docDef) => {
            const { kind, initial } = docDef.definition;
            if (!durableDocs.has(kind)) durableDocs.set(kind, initial());
            return durableDocs.get(kind);
          },
          entry: (entryId) => Object.values(entriesByBot).flat().find((e) => e.id === entryId) ?? null,
        }),
        submission: async (subId) => {
          for (const map of Object.values(submissionsByBot)) {
            if (map.has(subId)) return { status: async () => map.get(subId) };
          }
          return null;
        },
      }),
      models: { getModel: () => ({ id: 'gpt-test' }) },
      getBotModels: () => Object.fromEntries(Object.keys(botRecords).map((id) => [id, { modelRef: 'openai/gpt-test' }])),
      getCenterClient: () => ({
        botLearning: async (deviceId, botId, payload) => {
          centerCalls.push({ botId, payload: structuredClone(payload) });
          const res = await learning.execute({ deviceId, botId }, payload);
          if (payload.action === 'configure' && delayConfigureResponse) {
            const gate = delayConfigureResponse;
            delayConfigureResponse = null;
            onConfigureReachedCenter?.();
            onConfigureReachedCenter = null;
            await gate;
          }
          return res;
        },
      }),
      plugins: {
        actionByName: async () => {
          throw Object.assign(new Error('disabled'), { code: 'EXTENSION_DISABLED' });
        },
      },
      schedules: { learningSkillCall: async () => [] },
      getUsableModelRefs: () => new Set(['openai/gpt-test']),
      registry: { install: () => {}, uninstall: () => {} },
      context: {},
      openPrimaryConversation: async (bot) => {
        conversationReads += 1;
        const list = entriesByBot[bot.botId] ?? [];
        if (list.length === 0) return null;
        return {
          id: convIdByBot[bot.botId],
          entries: async (_query, limit) => {
            const desc = [...list].reverse();
            return { items: typeof limit === 'number' ? desc.slice(0, limit) : desc, next: null };
          },
        };
      },
      dropEnvFor: () => {},
      isBotIdle: async () => true,
      idleSettleMs: 15,
      dataPrivacy: {
        filterConversationEntriesForLearning: async (_id, list) => {
          if (taintedAfterEntryId === null) {
            return { cleanEntries: list, isolatedCount: 0, tainted: false, taintStartEntryId: null };
          }
          const cleanEntries = list.filter((e) => e.id < taintedAfterEntryId);
          return {
            cleanEntries,
            isolatedCount: list.length - cleanEntries.length,
            tainted: cleanEntries.length < list.length,
            taintStartEntryId: taintedAfterEntryId,
          };
        },
        isConversationTainted: async () => false,
      },
    });

    const host1 = createHostDriver();
    let host2 = null;
    let host3 = null;
    try {
      // 1. Default OFF: disabled-period Turn 1 causes ZERO Center calls and ZERO primary conversation reads.
      const turn1 = appendTurn('bot-a', 'Disabled secret turn 1', 'Reply 1');
      host1.noteCompletedSubmission('bot-a', { status: 'done', submissionId: turn1.subId });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(centerCalls.length, 0);
      assert.equal(conversationReads, 0);

      // Manual review and manual curate still work while OFF; manual curate never reads primary conversation.
      const manualCurate = await host1.manageBotLearning('bot-a', { action: 'curate' });
      assert.ok(manualCurate.jobId);
      await host1.waitForJobs();
      assert.equal(conversationReads, 0, 'manual curate must not read primary conversation');
      assert.deepEqual(startedSnapshots.at(-1)?.snapshot.messages, []);

      const manualReview = await host1.manageBotLearning('bot-a', { action: 'review' });
      assert.ok(manualReview.jobId);
      await host1.waitForJobs();
      assert.match(JSON.stringify(startedSnapshots.at(-1)?.snapshot.messages), /Disabled secret turn 1/);

      // 2. First enable globally (epoch 1) -> anchors bot-a at turn1.answerId and new empty bot-new at 0.
      const p1 = learning.putPolicy({ expectedRevision: 0, enabled: true });
      await host1.applyLearningSnapshot({ protocol: 1, revision: 1, learningPolicy: learning.getDeviceLearningPolicy('dev-1') });
      assert.deepEqual(durableDocs.get(boundaryKind)?.byBot?.['bot-a'], {
        epoch: p1.enabledEpoch, sessionId: 'conv-a', cutoffEntryId: turn1.answerId,
      });

      // Newly created Bot while global is ON syncs snapshot before first input -> very first message IS learned.
      botRecords['bot-new'] = {
        botId: 'bot-new', deviceId: 'dev-1', name: 'Bot New', cwd: process.cwd(),
        primaryConversationId: 'conv-new', archivedAt: null,
        createdAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(),
      };
      entriesByBot['bot-new'] = [];
      convIdByBot['bot-new'] = 30;
      submissionsByBot['bot-new'] = new Map();
      store.replaceDeviceBots('dev-1', [
        { deviceId: 'dev-1', botId: 'bot-a', name: 'Bot A', isPrimary: true },
        { deviceId: 'dev-1', botId: 'bot-b', name: 'Bot B', isPrimary: false },
        { deviceId: 'dev-1', botId: 'bot-new', name: 'Bot New', isPrimary: false },
      ]);
      const stNew = await learning.execute({ deviceId: 'dev-1', botId: 'bot-new' }, { action: 'status' });
      await learning.execute({ deviceId: 'dev-1', botId: 'bot-new' }, {
        action: 'configure', expectedRevision: stNew.settings.revision, config: { review: { memoryEvery: 1, skillEvery: 1 } },
      });
      await host1.applyLearningSnapshot({ protocol: 1, revision: 2, learningPolicy: learning.getDeviceLearningPolicy('dev-1') });
      assert.deepEqual(durableDocs.get(boundaryKind)?.byBot?.['bot-new'], {
        epoch: p1.enabledEpoch, sessionId: 'conv-new', cutoffEntryId: 0,
      });
      const firstNewTurn = appendTurn('bot-new', 'Very first message of new Bot', 'Welcome reply');
      host1.noteCompletedSubmission('bot-new', { status: 'done', submissionId: firstNewTurn.subId });
      await waitFor(() => centerCalls.some((c) => c.botId === 'bot-new' && c.payload.action === 'start' && c.payload.automatic === true));
      await host1.drainAdmissions();
      await host1.waitForJobs();
      const newBotStart = centerCalls.find((c) => c.botId === 'bot-new' && c.payload.action === 'start' && c.payload.automatic === true).payload;
      assert.equal(newBotStart.policyEpoch, p1.enabledEpoch);
      assert.deepEqual(newBotStart.snapshot.span, { afterEntryId: 0, throughEntryId: firstNewTurn.answerId, truncated: 0 });
      assert.match(JSON.stringify(newBotStart.snapshot.messages), /Very first message of new Bot/);

      // Turn 2 on bot-a after enable: automatic review sends ONLY Turn 2, excluding Disabled secret turn 1!
      const turn2 = appendTurn('bot-a', 'Post-enable turn 2', 'Reply 2');
      host1.noteCompletedSubmission('bot-a', { status: 'done', submissionId: turn2.subId });
      await waitFor(() => centerCalls.some((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true));
      await host1.drainAdmissions();
      await host1.waitForJobs();

      const autoStart1 = centerCalls.find((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true).payload;
      assert.equal(autoStart1.policyEpoch, p1.enabledEpoch);
      assert.deepEqual(autoStart1.snapshot.span, { afterEntryId: turn1.answerId, throughEntryId: turn2.answerId, truncated: 0 });
      assert.equal(autoStart1.turns, 1);
      assert.equal(autoStart1.iterations, 1);
      const start1Text = JSON.stringify(autoStart1.snapshot.messages);
      assert.ok(start1Text.includes('Post-enable turn 2'));
      assert.ok(!start1Text.includes('Disabled secret turn 1'), 'disabled-period messages must never enter automatic review');

      // 3. Host restart while STILL enabled at the same epoch keeps persisted cutoffEntryId and learns unreviewed post-enable Turn 3.
      const turn3 = appendTurn('bot-a', 'Post-enable turn 3 before restart', 'Reply 3');
      await host1.close();

      host2 = createHostDriver();
      await host2.applyLearningSnapshot({ protocol: 1, revision: 3, learningPolicy: learning.getDeviceLearningPolicy('dev-1') });
      assert.equal(durableDocs.get(boundaryKind)?.byBot?.['bot-a']?.cutoffEntryId, turn1.answerId, 'restart at same epoch must preserve persisted cutoff');

      const autoStartsBeforeTurn3 = centerCalls.filter((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true).length;
      host2.noteCompletedSubmission('bot-a', { status: 'done', submissionId: turn3.subId });
      await waitFor(() => centerCalls.filter((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true).length > autoStartsBeforeTurn3);
      await host2.drainAdmissions();
      await host2.waitForJobs();

      const autoStart2 = centerCalls.filter((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true).at(-1).payload;
      assert.equal(autoStart2.policyEpoch, p1.enabledEpoch);
      assert.deepEqual(autoStart2.snapshot.span, { afterEntryId: turn2.answerId, throughEntryId: turn3.answerId, truncated: 0 });
      const start2Text = JSON.stringify(autoStart2.snapshot.messages);
      assert.ok(start2Text.includes('Post-enable turn 3 before restart'));
      assert.ok(!start2Text.includes('Disabled secret turn 1'), 'restart must keep disabled-period messages isolated');

      // 4. Cross-Bot isolation: explicit override on bot-b keeps running while global disable aborts inheriting bot-a's active auto job.
      const stB = await learning.execute({ deviceId: 'dev-1', botId: 'bot-b' }, { action: 'status' });
      await host2.manageBotLearning('bot-b', {
        action: 'configure', expectedRevision: stB.settings.revision, config: { review: { enabled: true } },
      });
      await host2.applyLearningSnapshot({ protocol: 1, revision: 4, learningPolicy: learning.getDeviceLearningPolicy('dev-1') });

      holdSessionIds.add('conv-a');
      holdSessionIds.add('conv-b');
      const turn4 = appendTurn('bot-a', 'Turn 4 triggers running job', 'Reply 4');
      const turnB1 = appendTurn('bot-b', 'Bot B explicit job', 'Reply B1');
      host2.noteCompletedSubmission('bot-a', { status: 'done', submissionId: turn4.subId });
      host2.noteCompletedSubmission('bot-b', { status: 'done', submissionId: turnB1.subId });
      await waitFor(() => host2.isActive('bot-a') && host2.isActive('bot-b'));

      // Disable globally -> bot-a active automatic job cancelled; explicitly enabled bot-b keeps running undisturbed!
      const pOff = learning.putPolicy({ expectedRevision: p1.revision, enabled: false });
      await host2.applyLearningSnapshot({ protocol: 1, revision: 5, learningPolicy: learning.getDeviceLearningPolicy('dev-1') });
      await waitFor(() => !host2.isActive('bot-a'));
      assert.equal(host2.isActive('bot-b'), true, 'global disable must not cancel explicitly enabled Bot B job');
      // Disabling bot-b via Host configure stops its active automatic job immediately even before SSE snapshot arrives.
      const stBActive = await learning.execute({ deviceId: 'dev-1', botId: 'bot-b' }, { action: 'status' });
      await host2.manageBotLearning('bot-b', {
        action: 'configure', expectedRevision: stBActive.settings.revision, config: { review: { enabled: false } },
      });
      await waitFor(() => !host2.isActive('bot-b'));
      await host2.waitForJobs();

      // 5. While OFF: disabled-period Turn 5 & Turn 6 occur; offline fast-toggle ON(epoch A) -> OFF -> ON(epoch B) skips intermediate snapshots!
      const turn5 = appendTurn('bot-a', 'Disabled period secret 5', 'Reply 5');
      const turn6 = appendTurn('bot-a', 'Disabled period secret 6', 'Reply 6');
      host2.notifyOffline();
      const pFast1 = learning.putPolicy({ expectedRevision: pOff.revision, enabled: true });
      const pFastOff = learning.putPolicy({ expectedRevision: pFast1.revision, enabled: false });
      const pFast2 = learning.putPolicy({ expectedRevision: pFastOff.revision, enabled: true });
      assert.ok(pFast2.enabledEpoch > pFast1.enabledEpoch);

      await host2.applyLearningSnapshot({ protocol: 1, revision: 6, learningPolicy: learning.getDeviceLearningPolicy('dev-1') });
      host2.resume();
      assert.deepEqual(durableDocs.get(boundaryKind)?.byBot?.['bot-a'], {
        epoch: pFast2.enabledEpoch, sessionId: 'conv-a', cutoffEntryId: turn6.answerId,
      });

      // Turn 7 after fast-toggle re-enable: ONLY Turn 7 enters automatic review — ZERO disabled-period history!
      const turn7 = appendTurn('bot-a', 'Fresh post-reenable turn 7', 'Reply 7');
      const autoStartsBeforeTurn7 = centerCalls.filter((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true).length;
      host2.noteCompletedSubmission('bot-a', { status: 'done', submissionId: turn7.subId });
      await waitFor(() => centerCalls.filter((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true).length > autoStartsBeforeTurn7);
      await host2.drainAdmissions();
      await host2.waitForJobs();

      const autoStart3 = centerCalls.filter((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true).at(-1).payload;
      assert.equal(autoStart3.policyEpoch, pFast2.enabledEpoch);
      assert.deepEqual(autoStart3.snapshot.span, { afterEntryId: turn6.answerId, throughEntryId: turn7.answerId, truncated: 0 });
      assert.equal(autoStart3.turns, 1);
      assert.equal(autoStart3.iterations, 1);
      const start3Text = JSON.stringify(autoStart3.snapshot.messages);
      assert.ok(start3Text.includes('Fresh post-reenable turn 7'));
      for (const forbidden of ['Disabled secret turn 1', 'Post-enable turn 2', 'Disabled period secret 5', 'Disabled period secret 6']) {
        assert.ok(!start3Text.includes(forbidden), `must not leak pre-reenable message: ${forbidden}`);
      }
      assert.deepEqual((await learning.execute({ deviceId: 'dev-1', botId: 'bot-a' }, { action: 'status' })).counters.reviewCursor, {
        sessionId: 'conv-a', throughEntryId: turn7.answerId, epoch: pFast2.enabledEpoch,
      });

      // 6. History edit / fork: forked conversation copies disabled-period entries (<= cutoffEntryId) and appends new monotonic entries (> cutoffEntryId).
      convIdByBot['bot-a'] = 11;
      entriesByBot['bot-a'] = entriesByBot['bot-a'].filter((e) => e.id <= turn6.answerId);
      const turn8Edited = appendTurn('bot-a', 'Post-fork edited turn 8', 'Edited reply 8');
      const autoStartsBeforeFork = centerCalls.filter((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true).length;
      host2.noteCompletedSubmission('bot-a', { status: 'done', submissionId: turn8Edited.subId });
      await waitFor(() => centerCalls.filter((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true).length > autoStartsBeforeFork);
      await host2.drainAdmissions();
      await host2.waitForJobs();

      const autoStartFork = centerCalls.filter((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true).at(-1).payload;
      assert.equal(autoStartFork.policyEpoch, pFast2.enabledEpoch);
      assert.deepEqual(autoStartFork.snapshot.span, { afterEntryId: turn7.answerId, throughEntryId: turn8Edited.answerId, truncated: 0 });
      const forkText = JSON.stringify(autoStartFork.snapshot.messages);
      assert.ok(forkText.includes('Post-fork edited turn 8'));
      for (const forbidden of ['Disabled secret turn 1', 'Disabled period secret 5', 'Disabled period secret 6']) {
        assert.ok(!forkText.includes(forbidden), `forked conversation must keep disabled-period message isolated: ${forbidden}`);
      }

      // 7. Google Workspace privacy isolation remains enforced on post-enable turns.
      const turn9Tainted = appendTurn('bot-a', 'Confidential Google Workspace email', 'Budget summary');
      taintedAfterEntryId = turn9Tainted.userId;
      const autoStartsBeforeTainted = centerCalls.filter((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true).length;
      host2.noteCompletedSubmission('bot-a', { status: 'done', submissionId: turn9Tainted.subId });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(
        centerCalls.filter((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true).length,
        autoStartsBeforeTainted,
        'Google Workspace tainted post-enable turn must remain isolated from automatic review',
      );
      taintedAfterEntryId = null;

      // 8. Out-of-order delayed configure response must NOT overwrite a newer applyLearningSnapshot disable or regress boundary epoch.
      let releaseDelayedConfigure;
      let configureArrived;
      const configureReached = new Promise((resolve) => { configureArrived = resolve; });
      onConfigureReachedCenter = configureArrived;
      delayConfigureResponse = new Promise((resolve) => { releaseDelayedConfigure = resolve; });
      const stABeforeRace = await learning.execute({ deviceId: 'dev-1', botId: 'bot-a' }, { action: 'status' });
      const inflightConfigure = host2.manageBotLearning('bot-a', {
        action: 'configure', expectedRevision: stABeforeRace.settings.revision, config: { review: { enabled: true } },
      });
      await configureReached;
      // While the configure response is delayed, a newer global+bot disable snapshot arrives and wins.
      const stAAfterEnable = await learning.execute({ deviceId: 'dev-1', botId: 'bot-a' }, { action: 'status' });
      await learning.execute({ deviceId: 'dev-1', botId: 'bot-a' }, {
        action: 'configure', expectedRevision: stAAfterEnable.settings.revision, config: { review: { enabled: false } },
      });
      await host2.applyLearningSnapshot({ protocol: 1, revision: 7, learningPolicy: learning.getDeviceLearningPolicy('dev-1') });
      releaseDelayedConfigure();
      await inflightConfigure;

      const callsAfterRaceDisable = centerCalls.length;
      const turn10 = appendTurn('bot-a', 'Turn 10 while disabled after configure race', 'Reply 10');
      host2.noteCompletedSubmission('bot-a', { status: 'done', submissionId: turn10.subId });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(centerCalls.length, callsAfterRaceDisable, 'stale delayed configure must not re-enable automatic learning over newer snapshot');

      // 9. Missing/corrupted persisted boundary in flushIdleReview fails CLOSED (re-anchors at head instead of defaulting to 0).
      await host2.close();
      const stAReenable = await learning.execute({ deviceId: 'dev-1', botId: 'bot-a' }, { action: 'status' });
      const reenabled = await learning.execute({ deviceId: 'dev-1', botId: 'bot-a' }, {
        action: 'configure', expectedRevision: stAReenable.settings.revision, config: { review: { enabled: true } },
      });
      // Wipe durable boundary after snapshot to simulate corrupted/missing durable boundary before flushIdleReview.
      host3 = createHostDriver();
      await host3.applyLearningSnapshot({ protocol: 1, revision: 8, learningPolicy: learning.getDeviceLearningPolicy('dev-1') });
      durableDocs.delete(boundaryKind);
      // Also test direct boundary-missing check by simulating a sessionId mismatch on a fresh host.
      botRecords['bot-a'] = { ...botRecords['bot-a'], primaryConversationId: 'conv-a-changed' };
      const autoStartsBeforeFailClosed = centerCalls.filter((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true).length;
      host3.noteCompletedSubmission('bot-a', { status: 'done', submissionId: turn10.subId });
      await new Promise((r) => setTimeout(r, 60));
      await host3.drainAdmissions();
      assert.equal(
        centerCalls.filter((c) => c.botId === 'bot-a' && c.payload.action === 'start' && c.payload.automatic === true).length,
        autoStartsBeforeFailClosed,
        'missing or session-mismatched boundary must fail closed and re-anchor instead of uploading old entries from 0',
      );
      assert.deepEqual(durableDocs.get(boundaryKind)?.byBot?.['bot-a'], {
        epoch: reenabled.policy.enabledEpoch, sessionId: 'conv-a-changed', cutoffEntryId: turn10.answerId,
      });
    } finally {
      await host1.close();
      await host2?.close();
      await host3?.close();
    }
  }, { runLearningJob: runJob });
});

test('skill-review-protocol and remote-live-protocol preserve learned-skills actions and live learning state', () => {
  assert.deepEqual(normalizeSkillReviewInput({ action: 'list', includeArchived: true }), {
    action: 'list',
    includeArchived: true,
  });
  assert.equal(
    normalizeSkillReviewInput({
      action: 'pin',
      skillId: 's1',
      pinned: true,
      expectedRevision: 1,
      requestId: 'r2',
    }).pinned,
    true,
  );

  const normalized = normalizeLiveSnapshot({
    type: 'snapshot',
    botId: 'bot-a',
    conversationId: 'conv-1',
    sequence: 7,
    state: {
      history: [],
      historyTruncated: false,
      lastEntryId: null,
      generation: null,
      tools: [],
      toolsTruncated: false,
      busy: false,
      queuedCount: 0,
      activity: { phase: 'idle', source: null, scopeId: null, requestId: null, startedAt: null },
      learning: {
        active: true,
        jobId: 'job-9',
        mode: 'review',
        automatic: true,
        phase: 'writing',
        toolName: 'skill_manage',
        startedAt: '2026-11-12T10:00:00.000Z',
        lastOutcome: {
          seq: 2,
          jobId: 'job-8',
          mode: 'review',
          status: 'completed',
          finishedAt: '2026-11-12T09:59:00.000Z',
          updatedSkills: ['deploy-helper'],
          archivedSkills: [],
          memoryUpdated: false,
          summary: 'Updated deploy-helper',
        },
      },
    },
  });
  assert.equal(normalized.state.learning?.active, true);
  assert.equal(normalized.state.learning?.phase, 'writing');
  assert.equal(normalized.state.learning?.toolName, 'skill_manage');
  assert.deepEqual(normalized.state.learning?.lastOutcome?.updatedSkills, ['deploy-helper']);
});

function detectPythonCommand() {
  for (const candidate of [process.env.PIBOT_LEARNING_PYTHON, 'python3', 'python'].filter(Boolean)) {
    const res = spawnSync(candidate, ['-c', 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'], {
      stdio: 'ignore',
    });
    if (res.status === 0) return candidate;
  }
  return null;
}

test('real Python learning-engine executes upstream Hermes curator deterministic 14d stale and 30d archive transitions while exempting shared skills', async (t) => {
  const pyCmd = detectPythonCommand();
  if (!pyCmd) {
    t.skip('Python 3.10+ not available in PATH');
    return;
  }
  const prevPy = process.env.PIBOT_LEARNING_PYTHON;
  process.env.PIBOT_LEARNING_PYTHON = pyCmd;
  try {
    await withSkillHarness(
      async ({ dataRoot, store, getSkills, learning }) => {
        const skills = getSkills();
        const botA = { deviceId: 'dev-1', botId: 'bot-a' };
        const creator = { ...botA, origin: 'background_review', sessionId: 'seed-job' };

        for (const name of ['stale-target', 'archive-target', 'shared-protected']) {
          const out = JSON.parse(
            await skills.learningTool(creator, 'skill_manage', {
              action: 'create',
              name,
              content: makeSkillMd(name, `Skill ${name}`, `Instructions for ${name}.`),
            }),
          );
          assert.equal(out.success, true);
        }

        // Share 'shared-protected' with Bot B ('assigned' scope) so it must resist 30-day single-Bot auto-archival!
        const itemsBefore = (await skills.review(botA, { action: 'list' })).items;
        const sharedInstId = itemsBefore.find((x) => x.name === 'shared-protected').installationId;
        const archiveInstId = itemsBefore.find((x) => x.name === 'archive-target').installationId;
        store.renameInstallation(sharedInstId, {
          expectedRevision: store.getInstallation(sharedInstId).revision,
          visibilityScope: 'assigned',
        });

        // Backdate last activity timestamps in skill_usage SQLite:
        // - stale-target: 20 days ago (> 14d, < 30d) -> becomes 'stale'
        // - archive-target: 35 days ago (> 30d) -> becomes 'archived' and disables Bot capability
        // - shared-protected: 45 days ago (> 30d, but shared!) -> stays 'active' and enabled!
        const dbPath = path.join(dataRoot, 'skills', 'skills.sqlite');
        const rawDb = new DatabaseSync(dbPath);
        const setAgeDays = (skillName, daysAgo) => {
          const row = rawDb.prepare('SELECT revision, json FROM skill_usage WHERE device_id = ? AND bot_id = ? AND name = ?').get(
            'dev-1',
            'bot-a',
            skillName,
          );
          const rec = JSON.parse(row.json);
          const ts = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
          rec.first_seen_at = ts;
          rec.last_used_at = ts;
          rec.last_patched_at = ts;
          rec.last_viewed_at = ts;
          rawDb.prepare('UPDATE skill_usage SET json = ? WHERE device_id = ? AND bot_id = ? AND name = ?').run(
            JSON.stringify(rec),
            'dev-1',
            'bot-a',
            skillName,
          );
        };
        setAgeDays('stale-target', 20);
        setAgeDays('archive-target', 35);
        setAgeDays('shared-protected', 45);
        rawDb.close();

        // Manual curate run (consolidate=false by default -> zero LLM calls needed, pure deterministic lifecycle pass!).
        const started = await learning.execute(botA, {
          action: 'start',
          mode: 'curate',
          automatic: false,
          requestId: 'real-py-curate-1',
          snapshot: { messages: [], sessionId: 'conv-1' },
        });
        assert.ok(started.jobId);

        // Drive poll loop until finished (schedule.call may ask for referenced_skill_names).
        let finalPoll = null;
        for (let i = 0; i < 40; i += 1) {
          const poll = await learning.execute(botA, { action: 'next', jobId: started.jobId });
          if (['completed', 'failed', 'cancelled', 'interrupted'].includes(poll.status)) {
            finalPoll = poll;
            break;
          }
          if (poll.call) {
            await learning.execute(botA, {
              action: 'respond',
              jobId: started.jobId,
              callId: poll.call.id,
              result: [],
            });
          }
        }
        assert.equal(finalPoll?.status, 'completed', `expected curate completed, got ${JSON.stringify(finalPoll)}`);

        const itemsAfter = (await skills.review(botA, { action: 'list' })).items;
        assert.equal(itemsAfter.find((x) => x.name === 'stale-target')?.state, 'stale');
        assert.equal(itemsAfter.find((x) => x.name === 'archive-target')?.state, 'archived');
        assert.equal(store.getBotCapability('dev-1', 'bot-a', archiveInstId).enabled, false);
        assert.equal(itemsAfter.find((x) => x.name === 'shared-protected')?.state, 'active');
        assert.equal(store.getBotCapability('dev-1', 'bot-a', sharedInstId).enabled, true);
      },
      { runLearningJob },
    );
  } finally {
    if (prevPy === undefined) delete process.env.PIBOT_LEARNING_PYTHON;
    else process.env.PIBOT_LEARNING_PYTHON = prevPy;
  }
});
