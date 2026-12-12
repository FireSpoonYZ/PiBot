import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  BOT_PRESET_CATEGORIES,
  BOT_PRESET_SKILL_PACKAGE_PREFIX,
  BOT_PRESET_SKILLS,
  BOT_PRESETS,
  SOUL_SNIPPETS,
} from '../../center-contract/bot-presets.js';
import { operationCatalog, operationScopes } from '../../center-contract/operations/index.js';
import { registerAuth } from '../../center-server/auth.js';
import { hashOwnerPassword } from '../../center-server/config.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { MCP_OAUTH_PATHS, registerMcpOAuth } from '../../center-server/mcp/oauth.js';
import { registerMcp } from '../../center-server/mcp/server.js';
import { listBotPresets } from '../../center-server/operations/bots.js';
import { openOperations } from '../../center-server/operations/index.js';
import { openPackageManager } from '../../center-server/packages/index.js';
import { registerRoutes } from '../../center-server/routes.js';
import { errorStatus } from '../../center-server/server.js';
import { createOperationTools } from '../../host-core/operation-tools.js';
import { formatInitialBotSoul } from '../../host-core/bot-prompt.js';
import { applyBotPresetAfterCreate, formatPresetApplyWarning, initialBotModelPatch, initialBotSoul, presetDraftFields } from '../src/botPresets.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const centerRequire = createRequire(new URL('../../center-server/package.json', import.meta.url));
const hostRequire = createRequire(new URL('../../host-core/package.json', import.meta.url));
const Fastify = centerRequire('fastify');
const NPM_CLI = path.join(path.dirname(centerRequire.resolve('npm/package.json')), 'bin', 'npm-cli.js');
const tar = hostRequire('tar');

const PUBLIC_URL = 'https://center.example.test';
const OWNER_PASSWORD = 'owner-password-for-bot-presets-tests';

const form = (fields) => new URLSearchParams(fields).toString();
const cookieOf = (response) => String(response.headers['set-cookie'] ?? '').split(';')[0];

function parseSkillFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    let value = trimmed.slice(colon + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    fields[key] = value;
  }
  return { fields, body: match[2] };
}

const HAS_CJK = /[\u4e00-\u9fff]/;
const ASCII_SLUG = /^[a-z0-9-]+$/;
// Five or more consecutive English words signals an untranslated prose sentence
// while still allowing natural Chinese tech abbreviations (PR, CI, Bug, GitHub Issue, etc.).
const UNTRANSLATED_ENGLISH_PROSE = /\b[A-Za-z]{3,}(?:\s+[A-Za-z]{2,}){4,}\b/;

const EXPECTED_SKILL_DISPLAY_NAMES = Object.freeze({
  'pr-review-checklist': 'PR 审查清单',
  'bug-reproduction': 'Bug 复现排查',
  'ci-failure-triage': 'CI 失败诊断',
  'release-readiness': '发版就绪检查',
  'release-notes-style': '发版说明规范',
  'dependency-upgrade': '依赖升级评估',
  'security-checklist': '安全审查清单',
  'issue-triage': 'Issue 分流归类',
  'feedback-themes': '用户反馈归纳',
  'status-brief': '进展简报规范',
  'spec-format': '方案规格模板',
  'incident-timeline': '故障时间线整理',
  'workspace-hygiene': '工作区清理检查',
});

/**
 * Pack real `preset-skills/<dir>/` entries (or custom test skill contents) using the exact
 * archive & manifest format emitted by `scripts/prepare-builtin-plugins.mjs`, and load a
 * verbatim temp copy of `center-server/builtin-plugins.js` alongside it so tests never depend
 * on a missing or stale repo `build/builtin-plugins/` directory.
 */
async function createIsolatedBuiltinSkillFixture(
  skills = BOT_PRESET_SKILLS,
  { version = '1.1.0', skillMdFor = null } = {},
) {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'pibot-preset-builtin-fixture-'));
  const builtinDir = path.join(fixtureRoot, 'build', 'builtin-plugins');
  const stageRoot = path.join(fixtureRoot, 'stage');
  const serverDir = path.join(fixtureRoot, 'center-server');
  await mkdir(builtinDir, { recursive: true });
  await mkdir(stageRoot, { recursive: true });
  await mkdir(serverDir, { recursive: true });
  await writeFile(path.join(fixtureRoot, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');

  const manifest = [];
  for (const item of skills) {
    const stage = path.join(stageRoot, 'skill-' + item.dir);
    if (skillMdFor) {
      await mkdir(stage, { recursive: true });
      await writeFile(path.join(stage, 'SKILL.md'), skillMdFor(item));
    } else {
      await cp(path.join(ROOT, 'preset-skills', item.dir), stage, { recursive: true });
    }
    await writeFile(
      path.join(stage, 'package.json'),
      JSON.stringify({ name: item.packageId, version }, null, 2) + '\n',
    );
    const file = 'skill-' + item.dir + '.tgz';
    await tar.create(
      { cwd: stage, file: path.join(builtinDir, file), gzip: true, portable: true },
      await readdir(stage),
    );
    manifest.push({
      id: item.packageId,
      kind: 'skill',
      version,
      displayName: item.displayName,
      enabled: true,
      file,
    });
  }
  await writeFile(path.join(builtinDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  const builtinPluginsCopy = path.join(serverDir, 'builtin-plugins.js');
  await cp(path.join(ROOT, 'center-server', 'builtin-plugins.js'), builtinPluginsCopy);
  const { initializeBuiltinPlugins } = await import(pathToFileURL(builtinPluginsCopy).href);

  return {
    fixtureRoot,
    builtinDir,
    manifest,
    initializeBuiltinPlugins,
    async cleanup() {
      await rm(fixtureRoot, { recursive: true, force: true });
    },
  };
}

async function openTestPackages(dataRoot, store, onChange = () => {}) {
  return openPackageManager({
    dataRoot,
    store,
    npmPath: NPM_CLI,
    onChange,
    withActivation: async (_id, publish) => {
      await publish();
      return true;
    },
    probeCenterMcp: async () => ({ tools: [] }),
  });
}

async function completePackageOp(store, packages, accepted) {
  await packages.idle();
  const op = store.getOperation(accepted.operationId);
  assert.ok(op, 'operation record should exist');
  assert.notEqual(op.phase, 'failed', `package operation failed: ${JSON.stringify(op.error)}`);
  return op;
}

// ---------------------------------------------------------------------------
// 1. Catalog & license integrity
// ---------------------------------------------------------------------------

test('catalog integrity: 24 Orca presets across 6 categories, 13 unique skills with valid SKILL.md, MIT license, and 4 SOUL snippets', () => {
  assert.deepEqual([...BOT_PRESET_CATEGORIES], [
    'coding',
    'releases',
    'support',
    'planning',
    'ops',
    'personal',
  ]);
  assert.equal(BOT_PRESET_SKILL_PACKAGE_PREFIX, 'e-launcher.preset-skill.');

  // All 13 skills have globally unique packageId, skillName, and dir, and valid SKILL.md on disk
  assert.equal(BOT_PRESET_SKILLS.length, 13);
  const skillPackageIds = new Set();
  const skillNames = new Set();
  const skillDirs = new Set();
  const skillByPackageId = new Map();

  for (const skill of BOT_PRESET_SKILLS) {
    assert.equal(typeof skill.packageId, 'string');
    assert.equal(typeof skill.skillName, 'string');
    assert.equal(typeof skill.dir, 'string');
    assert.equal(typeof skill.displayName, 'string');
    assert.match(skill.skillName, ASCII_SLUG, `skillName must be lowercase ASCII slug: ${skill.skillName}`);
    assert.match(skill.dir, ASCII_SLUG, `dir must be lowercase ASCII slug: ${skill.dir}`);
    assert.ok(skill.displayName.trim().length > 0);
    assert.equal(
      skill.displayName,
      EXPECTED_SKILL_DISPLAY_NAMES[skill.skillName],
      `unexpected localized displayName for ${skill.skillName}`,
    );
    assert.match(skill.displayName, HAS_CJK, `skill displayName must be localized in Chinese: ${skill.skillName}`);
    assert.equal(
      UNTRANSLATED_ENGLISH_PROSE.test(skill.displayName),
      false,
      `skill displayName contains untranslated English prose: ${skill.displayName}`,
    );
    assert.equal(skill.packageId, BOT_PRESET_SKILL_PACKAGE_PREFIX + skill.skillName);
    assert.equal(skillPackageIds.has(skill.packageId), false, `duplicate packageId: ${skill.packageId}`);
    assert.equal(skillNames.has(skill.skillName), false, `duplicate skillName: ${skill.skillName}`);
    assert.equal(skillDirs.has(skill.dir), false, `duplicate dir: ${skill.dir}`);
    skillPackageIds.add(skill.packageId);
    skillNames.add(skill.skillName);
    skillDirs.add(skill.dir);
    skillByPackageId.set(skill.packageId, skill);

    const skillFile = path.join(ROOT, 'preset-skills', skill.dir, 'SKILL.md');
    assert.equal(fs.existsSync(skillFile), true, `missing SKILL.md for ${skill.dir}`);
    const content = fs.readFileSync(skillFile, 'utf8');
    const parsed = parseSkillFrontmatter(content);
    assert.ok(parsed, `invalid YAML frontmatter in preset-skills/${skill.dir}/SKILL.md`);
    assert.match(parsed.fields.name ?? '', ASCII_SLUG, `frontmatter name must be lowercase ASCII slug in ${skill.dir}`);
    assert.equal(parsed.fields.name, skill.skillName, `frontmatter name mismatch in ${skill.dir}`);
    assert.equal(typeof parsed.fields.description, 'string');
    assert.ok(parsed.fields.description.trim().length > 0, `empty frontmatter description in ${skill.dir}`);
    assert.match(
      parsed.fields.description,
      HAS_CJK,
      `frontmatter description must be localized in Chinese in ${skill.dir}`,
    );
    assert.equal(
      UNTRANSLATED_ENGLISH_PROSE.test(parsed.fields.description),
      false,
      `frontmatter description contains untranslated English prose in ${skill.dir}`,
    );
    assert.ok(parsed.body.trim().length > 0, `empty markdown body in ${skill.dir}`);
    assert.match(parsed.body, HAS_CJK, `SKILL.md body must be localized in Chinese in ${skill.dir}`);
    assert.equal(
      UNTRANSLATED_ENGLISH_PROSE.test(parsed.body),
      false,
      `SKILL.md body contains untranslated English prose in ${skill.dir}`,
    );
  }

  // Exact directory match under preset-skills/ (no orphan skill folders)
  const diskSkillDirs = fs
    .readdirSync(path.join(ROOT, 'preset-skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(diskSkillDirs, [...skillDirs].sort());

  // workspace-hygiene adapted away from Orca-only CLI
  const hygieneDoc = fs.readFileSync(path.join(ROOT, 'preset-skills', 'workspace-hygiene', 'SKILL.md'), 'utf8');
  assert.equal(/orca\s+worktree/i.test(hygieneDoc), false);

  // All 24 presets across the 6 categories with non-empty localized fields and registered skill refs
  assert.equal(BOT_PRESETS.length, 24);
  const categoryCounts = Object.fromEntries(BOT_PRESET_CATEGORIES.map((category) => [category, 0]));
  const presetIds = new Set();

  for (const preset of BOT_PRESETS) {
    assert.equal(typeof preset.id, 'string');
    assert.match(preset.id, ASCII_SLUG, `preset id must be lowercase ASCII slug: ${preset.id}`);
    assert.equal(presetIds.has(preset.id), false, `duplicate preset id: ${preset.id}`);
    presetIds.add(preset.id);

    assert.equal(Object.hasOwn(categoryCounts, preset.category), true, `invalid category on ${preset.id}`);
    categoryCounts[preset.category] += 1;

    assert.equal(typeof preset.role, 'string');
    assert.ok(preset.role.trim().length > 0, `empty role on ${preset.id}`);
    assert.match(preset.role, HAS_CJK, `role must be localized in Chinese on ${preset.id}`);
    assert.equal(UNTRANSLATED_ENGLISH_PROSE.test(preset.role), false, `role has untranslated English on ${preset.id}`);

    assert.equal(typeof preset.description, 'string');
    assert.ok(preset.description.trim().length > 0, `empty description on ${preset.id}`);
    assert.match(preset.description, HAS_CJK, `description must be localized in Chinese on ${preset.id}`);
    assert.equal(
      UNTRANSLATED_ENGLISH_PROSE.test(preset.description),
      false,
      `description has untranslated English on ${preset.id}`,
    );

    assert.equal(typeof preset.soul, 'string');
    assert.ok(preset.soul.trim().length > 0, `empty soul on ${preset.id}`);
    assert.match(preset.soul, HAS_CJK, `soul must be localized in Chinese on ${preset.id}`);
    assert.equal(UNTRANSLATED_ENGLISH_PROSE.test(preset.soul), false, `soul has untranslated English on ${preset.id}`);
    assert.ok(Array.isArray(preset.skills));

    const seenInPreset = new Set();
    for (const ref of preset.skills) {
      const descriptor = skillByPackageId.get(ref.packageId);
      assert.ok(descriptor, `preset ${preset.id} references unknown skill ${ref.packageId}`);
      assert.equal(ref.skillName, descriptor.skillName);
      assert.equal(seenInPreset.has(ref.packageId), false, `duplicate skill in preset ${preset.id}`);
      seenInPreset.add(ref.packageId);
    }
  }

  assert.deepEqual(categoryCounts, {
    coding: 6,
    releases: 4,
    support: 4,
    planning: 4,
    ops: 2,
    personal: 4,
  });

  // MIT attribution file
  const licensePath = path.join(ROOT, 'licenses', 'orca-MIT.txt');
  assert.equal(fs.existsSync(licensePath), true, 'licenses/orca-MIT.txt must exist');
  const licenseText = fs.readFileSync(licensePath, 'utf8');
  assert.match(licenseText, /stablyai\/orca/);
  assert.match(licenseText, /MIT License/);
  assert.match(licenseText, /Permission is hereby granted, free of charge/);
  assert.match(licenseText, /THE SOFTWARE IS PROVIDED "AS IS"/);

  // Unified SOUL_SNIPPETS (4 entries)
  assert.equal(SOUL_SNIPPETS.length, 4);
  assert.deepEqual(
    SOUL_SNIPPETS.map((item) => item.id),
    ['mission', 'style', 'room-rules', 'boundaries'],
  );
  for (const snippet of SOUL_SNIPPETS) {
    assert.equal(typeof snippet.zh, 'string');
    assert.ok(snippet.zh.trim().length > 0);
    assert.equal(typeof snippet.en, 'string');
    assert.ok(snippet.en.trim().length > 0);
    assert.equal(typeof snippet.content, 'string');
    assert.ok(snippet.content.trim().length > 0);
    assert.equal(snippet.content.startsWith('# '), true, `snippet ${snippet.id} should start cleanly with "# "`);
  }
});

// ---------------------------------------------------------------------------
// 2. Option B built-in skill packaging & Center startup init
// ---------------------------------------------------------------------------

test('initializeBuiltinPlugins installs preset skills globally (no ownerBot, default OFF per Bot), supports per-Bot independent toggles, and honors receipt across restarts', async () => {
  const fixture = await createIsolatedBuiltinSkillFixture();
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'pibot-preset-startup-'));
  const encryptionKey = randomBytes(32);

  let store = openCenterStore({ dataRoot, encryptionKey });
  let packages = await openTestPackages(dataRoot, store);

  try {
    // Pre-existing Bot created before built-in skill startup initialization.
    store.upsertDeviceBot('dev-1', { botId: 'bot-existing', name: 'Existing Bot', isPrimary: true });

    await fixture.initializeBuiltinPlugins({ dataRoot, store, packages });

    // All 13 built-in preset skills are installed & globally enabled with no ownerBot / visibilityScope.
    const installedSkills = store
      .listInstallations()
      .filter((inst) => inst.kind === 'skill' && inst.target === 'host');
    assert.equal(installedSkills.length, BOT_PRESET_SKILLS.length);

    const byPackageId = new Map(installedSkills.map((inst) => [inst.packageId, inst]));
    for (const skill of BOT_PRESET_SKILLS) {
      const inst = byPackageId.get(skill.packageId);
      assert.ok(inst, `expected installed built-in skill ${skill.packageId}`);
      assert.equal(inst.kind, 'skill');
      assert.equal(inst.target, 'host');
      assert.equal(inst.displayName, skill.displayName);
      assert.equal(inst.enabled, true);
      assert.equal(inst.activation?.status, 'enabled');
      assert.equal(inst.ownerBot, undefined);
      assert.equal(inst.visibilityScope, undefined);
      assert.match(inst.targetVersion, /^0\.0\.0-h[a-f0-9]{12}$/);
    }

    // Receipt records every built-in preset skill version.
    const receipt = JSON.parse(await readFile(path.join(dataRoot, 'builtin-plugins.json'), 'utf8'));
    for (const skill of BOT_PRESET_SKILLS) {
      assert.equal(receipt[skill.packageId], '1.1.0');
    }

    // Newly created ordinary Bot AND pre-existing Bot both default to OFF (enabled: false, revision: 0).
    store.upsertDeviceBot('dev-1', { botId: 'bot-ordinary', name: 'Ordinary Bot', isPrimary: false });
    store.backfillDefaultBindings();

    for (const inst of installedSkills) {
      const existingCap = store.getBotCapability('dev-1', 'bot-existing', inst.installationId);
      assert.equal(existingCap.enabled, false, `pre-existing bot should default OFF for ${inst.packageId}`);
      assert.equal(existingCap.revision, 0);

      const ordinaryCap = store.getBotCapability('dev-1', 'bot-ordinary', inst.installationId);
      assert.equal(ordinaryCap.enabled, false, `new ordinary bot should default OFF for ${inst.packageId}`);
      assert.equal(ordinaryCap.revision, 0);
    }

    // Explicitly enable one preset skill on bot-ordinary, then turn it back off -> stays OFF independently ("不跟随上游").
    const prSkill = byPackageId.get(BOT_PRESET_SKILL_PACKAGE_PREFIX + 'pr-review-checklist');
    const enabledBinding = store.putBotCapability('dev-1', 'bot-ordinary', prSkill.installationId, {
      expectedRevision: 0,
      enabled: true,
      overrides: {},
    });
    assert.equal(enabledBinding.enabled, true);
    assert.equal(enabledBinding.revision, 1);
    assert.equal(store.getBotCapability('dev-1', 'bot-existing', prSkill.installationId).enabled, false);

    const disabledBinding = store.putBotCapability('dev-1', 'bot-ordinary', prSkill.installationId, {
      expectedRevision: 1,
      enabled: false,
      overrides: {},
    });
    assert.equal(disabledBinding.enabled, false);
    assert.equal(disabledBinding.revision, 2);

    // Upstream global disable -> re-enable + backfill must NOT turn bot-ordinary back on.
    await completePackageOp(store, packages, await packages.disable(prSkill.installationId, { requestId: randomUUID() }));
    await completePackageOp(store, packages, await packages.enable(prSkill.installationId, { requestId: randomUUID() }));
    store.backfillDefaultBindings();
    const afterUpstreamReenable = store.getBotCapability('dev-1', 'bot-ordinary', prSkill.installationId);
    assert.equal(afterUpstreamReenable.enabled, false);
    assert.equal(afterUpstreamReenable.revision, 2);

    // Globally disable one skill and globally uninstall another skill, then simulate Center restart.
    const bugSkill = byPackageId.get(BOT_PRESET_SKILL_PACKAGE_PREFIX + 'bug-reproduction');
    const ciSkill = byPackageId.get(BOT_PRESET_SKILL_PACKAGE_PREFIX + 'ci-failure-triage');
    await completePackageOp(store, packages, await packages.disable(bugSkill.installationId, { requestId: randomUUID() }));
    const uninstallOp = await completePackageOp(
      store,
      packages,
      await packages.uninstall(ciSkill.installationId, { requestId: randomUUID() }),
    );
    assert.equal(uninstallOp.action, 'uninstall');
    assert.equal(store.getInstallation(bugSkill.installationId).enabled, false);
    assert.equal(store.getInstallation(ciSkill.installationId).enabled, false);

    // Simulate full Center restart on the same dataRoot.
    await packages.close();
    store.close();
    store = openCenterStore({ dataRoot, encryptionKey });
    packages = await openTestPackages(dataRoot, store);

    await fixture.initializeBuiltinPlugins({ dataRoot, store, packages });

    // No duplicate installations were created; global disable & uninstall choices survived restart.
    const afterRestart = store
      .listInstallations()
      .filter((inst) => inst.kind === 'skill' && inst.target === 'host');
    assert.equal(afterRestart.length, BOT_PRESET_SKILLS.length);
    assert.equal(store.getInstallation(bugSkill.installationId).enabled, false);
    assert.equal(store.getInstallation(bugSkill.installationId).activation?.status, 'disabled');
    assert.equal(store.getInstallation(ciSkill.installationId).enabled, false);
    assert.equal(store.getInstallation(ciSkill.installationId).activation?.status, 'disabled');
    assert.equal(store.getInstallation(prSkill.installationId).enabled, true);
    assert.equal(store.getInstallation(prSkill.installationId).activation?.status, 'enabled');

    // Per-Bot independent OFF state also survives restart.
    const botCapAfterRestart = store.getBotCapability('dev-1', 'bot-ordinary', prSkill.installationId);
    assert.equal(botCapAfterRestart.enabled, false);
    assert.equal(botCapAfterRestart.revision, 2);

    // Receipt also prevents re-installing a skill whose installation was completely removed from DB.
    const cleanDataRoot = await mkdtemp(path.join(os.tmpdir(), 'pibot-preset-receipt-skip-'));
    const cleanStore = openCenterStore({ dataRoot: cleanDataRoot, encryptionKey: randomBytes(32) });
    const cleanPackages = await openTestPackages(cleanDataRoot, cleanStore);
    try {
      const removedId = BOT_PRESET_SKILL_PACKAGE_PREFIX + 'ci-failure-triage';
      await writeFile(
        path.join(cleanDataRoot, 'builtin-plugins.json'),
        JSON.stringify({ [removedId]: '1.1.0' }) + '\n',
      );
      await fixture.initializeBuiltinPlugins({ dataRoot: cleanDataRoot, store: cleanStore, packages: cleanPackages });
      const cleanInstalled = cleanStore.listInstallations();
      assert.equal(cleanInstalled.length, BOT_PRESET_SKILLS.length - 1);
      assert.equal(
        cleanInstalled.some((inst) => inst.packageId === removedId),
        false,
        'receipt-marked uninstalled skill must not be re-installed on startup',
      );
    } finally {
      await cleanPackages.close();
      cleanStore.close();
      await rm(cleanDataRoot, { recursive: true, force: true });
    }
  } finally {
    await packages.close();
    store.close();
    await rm(dataRoot, { recursive: true, force: true });
    await fixture.cleanup();
  }
});

test('initializeBuiltinPlugins upgrades 1.0.0 English preset skills in place to 1.1.0 Chinese without re-enabling disabled or reinstalling uninstalled skills', async () => {
  const v1Skills = [
    {
      packageId: BOT_PRESET_SKILL_PACKAGE_PREFIX + 'pr-review-checklist',
      skillName: 'pr-review-checklist',
      dir: 'pr-review-checklist',
      displayName: 'PR Review Checklist',
    },
    {
      packageId: BOT_PRESET_SKILL_PACKAGE_PREFIX + 'bug-reproduction',
      skillName: 'bug-reproduction',
      dir: 'bug-reproduction',
      displayName: 'Bug Reproduction',
    },
  ];
  const v2Skills = BOT_PRESET_SKILLS.filter((skill) =>
    ['pr-review-checklist', 'bug-reproduction', 'ci-failure-triage'].includes(skill.skillName),
  );

  const fixtureV1 = await createIsolatedBuiltinSkillFixture(v1Skills, {
    version: '1.0.0',
    skillMdFor: (item) =>
      `---\nname: ${item.skillName}\ndescription: Legacy English ${item.displayName}\n---\n\n# ${item.displayName}\nLegacy v1.0.0 content.\n`,
  });
  const fixtureV2 = await createIsolatedBuiltinSkillFixture(v2Skills, { version: '1.1.0' });

  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'pibot-preset-upgrade-'));
  const encryptionKey = randomBytes(32);

  let store = openCenterStore({ dataRoot, encryptionKey });
  let packages = await openTestPackages(dataRoot, store);

  try {
    // 1) Seed pre-initialized v1.0.0 Center (English skills + one bound Bot + one disabled skill + one uninstalled receipt).
    store.upsertDeviceBot('dev-1', { botId: 'bot-1', name: '审查助手', isPrimary: true });
    await fixtureV1.initializeBuiltinPlugins({ dataRoot, store, packages });

    const prBefore = store
      .listInstallations()
      .find((inst) => inst.packageId === BOT_PRESET_SKILL_PACKAGE_PREFIX + 'pr-review-checklist');
    const bugBefore = store
      .listInstallations()
      .find((inst) => inst.packageId === BOT_PRESET_SKILL_PACKAGE_PREFIX + 'bug-reproduction');
    assert.ok(prBefore && bugBefore);
    assert.equal(prBefore.displayName, 'PR Review Checklist');
    assert.equal(bugBefore.displayName, 'Bug Reproduction');

    // Bind pr-review-checklist to bot-1 and disable bug-reproduction globally.
    const botBindingBefore = store.putBotCapability('dev-1', 'bot-1', prBefore.installationId, {
      expectedRevision: 0,
      enabled: true,
      overrides: {},
    });
    assert.equal(botBindingBefore.enabled, true);
    await completePackageOp(store, packages, await packages.disable(bugBefore.installationId, { requestId: randomUUID() }));
    assert.equal(store.getInstallation(bugBefore.installationId).enabled, false);

    // Record ci-failure-triage as previously initialized at 1.0.0 with no installation row (user uninstalled).
    const ciPackageId = BOT_PRESET_SKILL_PACKAGE_PREFIX + 'ci-failure-triage';
    const receiptPath = path.join(dataRoot, 'builtin-plugins.json');
    const receiptV1 = JSON.parse(await readFile(receiptPath, 'utf8'));
    receiptV1[ciPackageId] = '1.0.0';
    await writeFile(receiptPath, JSON.stringify(receiptV1) + '\n');

    // 2) Restart Center with v1.1.0 localized preset skills.
    await packages.close();
    store.close();
    store = openCenterStore({ dataRoot, encryptionKey });
    packages = await openTestPackages(dataRoot, store);

    await fixtureV2.initializeBuiltinPlugins({ dataRoot, store, packages });

    const installedAfterUpgrade = store
      .listInstallations()
      .filter((inst) => inst.kind === 'skill' && inst.target === 'host');
    assert.equal(installedAfterUpgrade.length, 2, 'uninstalled skill must not be reinstalled on 1.0.0 -> 1.1.0 upgrade');
    assert.equal(
      installedAfterUpgrade.some((inst) => inst.packageId === ciPackageId),
      false,
    );

    // Enabled skill upgraded in place to Chinese artifact & displayName while keeping enabled state & Bot binding.
    const prAfter = store.getInstallation(prBefore.installationId);
    assert.equal(prAfter.displayName, 'PR 审查清单');
    assert.equal(prAfter.enabled, true);
    assert.equal(prAfter.activation?.status, 'enabled');
    assert.notEqual(prAfter.source.artifactRef, prBefore.source.artifactRef);
    assert.notEqual(prAfter.targetVersion, prBefore.targetVersion);
    const botBindingAfter = store.getBotCapability('dev-1', 'bot-1', prBefore.installationId);
    assert.equal(botBindingAfter.enabled, true);
    assert.equal(botBindingAfter.revision, botBindingBefore.revision);

    // Disabled skill updated artifact & Chinese displayName WITHOUT being re-enabled.
    const bugAfter = store.getInstallation(bugBefore.installationId);
    assert.equal(bugAfter.displayName, 'Bug 复现排查');
    assert.equal(bugAfter.enabled, false);
    assert.equal(bugAfter.activation?.status, 'disabled');
    assert.notEqual(bugAfter.source.artifactRef, bugBefore.source.artifactRef);
    assert.notEqual(bugAfter.targetVersion, bugBefore.targetVersion);

    // listBotPresets surfaces localized displayNames and preserved enabled/uninstalled states.
    const presetsAfterUpgrade = listBotPresets(store);
    assert.equal(presetsAfterUpgrade.find((p) => p.id === 'pr-review').skills[0].displayName, 'PR 审查清单');
    assert.equal(presetsAfterUpgrade.find((p) => p.id === 'pr-review').skills[0].enabled, true);
    assert.equal(presetsAfterUpgrade.find((p) => p.id === 'bug-investigation').skills[0].displayName, 'Bug 复现排查');
    assert.equal(presetsAfterUpgrade.find((p) => p.id === 'bug-investigation').skills[0].enabled, false);
    assert.equal(presetsAfterUpgrade.find((p) => p.id === 'ci-failures').skills[0].installationId, null);

    // Receipt advanced to 1.1.0 for all three skills (including the uninstalled one).
    const receiptV2 = JSON.parse(await readFile(receiptPath, 'utf8'));
    assert.equal(receiptV2[prBefore.packageId], '1.1.0');
    assert.equal(receiptV2[bugBefore.packageId], '1.1.0');
    assert.equal(receiptV2[ciPackageId], '1.1.0');

    // 3) Subsequent restart at 1.1.0 is completely idempotent (no new operations or mutations).
    const opCountBefore = store.listOperations().length;
    const prRevBefore = prAfter.revision;
    const bugRevBefore = bugAfter.revision;

    await packages.close();
    store.close();
    store = openCenterStore({ dataRoot, encryptionKey });
    packages = await openTestPackages(dataRoot, store);

    await fixtureV2.initializeBuiltinPlugins({ dataRoot, store, packages });

    assert.equal(store.listOperations().length, opCountBefore);
    assert.equal(store.getInstallation(prBefore.installationId).revision, prRevBefore);
    assert.equal(store.getInstallation(bugBefore.installationId).revision, bugRevBefore);
    assert.equal(store.getInstallation(bugBefore.installationId).enabled, false);
    assert.equal(store.listInstallations().some((inst) => inst.packageId === ciPackageId), false);
  } finally {
    await packages.close();
    store.close();
    await rm(dataRoot, { recursive: true, force: true });
    await fixtureV1.cleanup();
    await fixtureV2.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Unified backend across HTTP, Bot tool, and Center MCP + unauthorized denial
// ---------------------------------------------------------------------------

test('unified listBotPresets parity across Owner HTTP, Host HTTP, Bot operation, and Center MCP + strict OAuth/authz denial', async () => {
  // Install a subset of skills (2 enabled, 1 disabled, rest uninstalled) to exercise all live states.
  const subset = BOT_PRESET_SKILLS.filter((skill) =>
    ['pr-review-checklist', 'bug-reproduction', 'workspace-hygiene'].includes(skill.skillName),
  );
  const fixture = await createIsolatedBuiltinSkillFixture(subset);
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'pibot-presets-unified-'));
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  const bridge = openHostBridge({
    dataRoot,
    store,
    linkUrl: 'wss://center.example.test/v1/link',
    relay: { getStatus: () => ({ onlineDeviceIds: [] }) },
  });
  let routes;
  const packages = await openTestPackages(dataRoot, store, (id) => routes?.notifyInstallation(id));
  const app = Fastify({ logger: false });

  try {
    app.setErrorHandler((err, _req, reply) => {
      const code = errorStatus[err.code] ? err.code : 'INTERNAL_ERROR';
      reply.code(errorStatus[code] ?? 500).send({ error: { code } });
    });
    await registerAuth(app, {
      ownerPasswordHash: hashOwnerPassword(OWNER_PASSWORD),
      sessionKey: randomBytes(32),
    });
    routes = registerRoutes(app, {
      store,
      packages,
      bridge,
      execution: {},
      oauth: {},
      linkUrl: 'wss://center.example.test/v1/link',
      turns: {},
      catalog: { status: () => ({ source: 'test' }) },
      publicUrl: PUBLIC_URL,
      createOperations: openOperations,
    });

    const botsReadClient = {
      clientId: 'bots-read-only-client',
      clientSecret: randomBytes(32).toString('base64url'),
      redirectUris: ['https://mcp-client.example.test/callback'],
      scopes: ['pibot:bots:read'],
    };
    const centerReadClient = {
      clientId: 'center-read-only-client',
      clientSecret: randomBytes(32).toString('base64url'),
      redirectUris: ['https://mcp-client.example.test/callback'],
      scopes: ['pibot:center:read'],
    };
    const { authenticate } = registerMcpOAuth(app, {
      publicUrl: PUBLIC_URL,
      clients: [botsReadClient, centerReadClient],
      supportedScopes: operationScopes,
    });
    registerMcp(app, { publicUrl: PUBLIC_URL, authenticate, operations: routes.operations });
    await app.ready();

    // Seed built-in skills via startup init, then disable bug-reproduction globally.
    await fixture.initializeBuiltinPlugins({ dataRoot, store, packages });
    const installedByPackage = new Map(
      store.listInstallations().map((inst) => [inst.packageId, inst]),
    );
    const prInst = installedByPackage.get(BOT_PRESET_SKILL_PACKAGE_PREFIX + 'pr-review-checklist');
    const bugInst = installedByPackage.get(BOT_PRESET_SKILL_PACKAGE_PREFIX + 'bug-reproduction');
    const hygieneInst = installedByPackage.get(BOT_PRESET_SKILL_PACKAGE_PREFIX + 'workspace-hygiene');
    assert.ok(prInst && bugInst && hygieneInst);
    await completePackageOp(store, packages, await packages.disable(bugInst.installationId, { requestId: randomUUID() }));

    // Register paired Host device + active Bot.
    const deviceId = 'dev-presets-1';
    const botId = 'bot-presets-1';
    const deviceToken = randomBytes(32).toString('base64url');
    bridge.registry.register({ deviceId, token: deviceToken, displayName: 'Presets Host' });
    store.ensureDeviceOAuthGrant(deviceId);
    store.replaceDeviceBots(deviceId, [{ deviceId, botId, name: 'Presets Bot', isPrimary: true }]);
    const hostHeaders = { authorization: `Bearer ${deviceToken}`, 'x-device-id': deviceId };

    // Verify contract scope & Bot tool exposure.
    const opDef = operationCatalog.find((op) => op.name === 'pibot_bot_presets_list');
    assert.ok(opDef);
    assert.equal(opDef.scope, 'pibot:bots:read');
    assert.equal(opDef.readOnly, true);
    assert.equal(opDef.destructive, false);
    assert.deepEqual([...opDef.audiences].sort(), ['bot', 'oauth']);

    const botTool = createOperationTools({}).find((item) => item.name === 'pibot_bot_presets_list');
    assert.ok(botTool, 'pibot_bot_presets_list must be exposed to Bots via createOperationTools');
    assert.equal(botTool.deferred, true);
    assert.equal(botTool.replay, 'safe');

    // Login as owner for owner HTTP + OAuth consent.
    const sessionInit = await app.inject({ method: 'GET', url: '/api/session' });
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/session',
      headers: { cookie: cookieOf(sessionInit), 'x-csrf-token': sessionInit.json().csrfToken },
      payload: { password: OWNER_PASSWORD },
    });
    assert.equal(loginRes.statusCode, 200, loginRes.body);
    const ownerHeaders = { cookie: cookieOf(loginRes) };

    const resource = `${PUBLIC_URL}/mcp`;
    const issueToken = async (client) => {
      const verifier = randomBytes(32).toString('base64url');
      const consent = await app.inject({
        method: 'GET',
        url:
          MCP_OAUTH_PATHS.authorize +
          '?' +
          form({
            response_type: 'code',
            client_id: client.clientId,
            redirect_uri: client.redirectUris[0],
            scope: client.scopes.join(' '),
            state: 'presets-test-state',
            resource,
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
            code_challenge_method: 'S256',
          }),
        headers: ownerHeaders,
      });
      assert.equal(consent.statusCode, 200, consent.body);
      const approved = await app.inject({
        method: 'POST',
        url: MCP_OAUTH_PATHS.authorize,
        headers: { ...ownerHeaders, 'content-type': 'application/x-www-form-urlencoded' },
        payload: form({
          consent_id: /name="consent_id" value="([^"]+)"/.exec(consent.body)[1],
          csrf_token: /name="csrf_token" value="([^"]+)"/.exec(consent.body)[1],
          decision: 'approve',
        }),
      });
      assert.equal(approved.statusCode, 302, approved.body);
      const tokenRes = await app.inject({
        method: 'POST',
        url: MCP_OAUTH_PATHS.token,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: form({
          grant_type: 'authorization_code',
          code: new URL(approved.headers.location).searchParams.get('code'),
          code_verifier: verifier,
          redirect_uri: client.redirectUris[0],
          client_id: client.clientId,
          client_secret: client.clientSecret,
          resource,
        }),
      });
      assert.equal(tokenRes.statusCode, 200, tokenRes.body);
      return tokenRes.json().access_token;
    };

    const botsReadToken = await issueToken(botsReadClient);
    const centerReadToken = await issueToken(centerReadClient);

    const mcpRpc = (method, params, bearer) =>
      app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: 'application/json, text/event-stream',
        },
        payload: { jsonrpc: '2.0', id: 1, method, params },
      });

    // 1) Owner HTTP: GET /api/bot-presets
    const ownerRes = await app.inject({ method: 'GET', url: '/api/bot-presets', headers: ownerHeaders });
    assert.equal(ownerRes.statusCode, 200, ownerRes.body);
    const ownerBody = ownerRes.json();

    // 2) Host HTTP: GET /api/host/bot-presets (device Bearer, no admin password)
    const hostRes = await app.inject({ method: 'GET', url: '/api/host/bot-presets', headers: hostHeaders });
    assert.equal(hostRes.statusCode, 200, hostRes.body);
    const hostBody = hostRes.json();

    // 3) Bot operation: POST /api/host/operations/call (pibot_bot_presets_list)
    const botOpRes = await app.inject({
      method: 'POST',
      url: '/api/host/operations/call',
      headers: hostHeaders,
      payload: { botId, name: 'pibot_bot_presets_list', args: {} },
    });
    assert.equal(botOpRes.statusCode, 200, botOpRes.body);
    const botOpBody = botOpRes.json();

    // 4) Center MCP: tools/call pibot_bot_presets_list with OAuth pibot:bots:read
    const mcpListRes = await mcpRpc('tools/list', {}, botsReadToken);
    assert.equal(mcpListRes.statusCode, 200, mcpListRes.body);
    const botsReadTools = mcpListRes.json().result.tools;
    const mcpPresetTool = botsReadTools.find((t) => t.name === 'pibot_bot_presets_list');
    assert.ok(mcpPresetTool, 'pibot_bot_presets_list must appear in MCP tools/list for pibot:bots:read');
    assert.equal(mcpPresetTool.annotations?.readOnlyHint, true);
    assert.equal(botsReadTools.some((t) => t.name === 'pibot_bot_create'), false);
    assert.equal(botsReadTools.some((t) => t.name === 'capability_bot_binding_set'), false);

    const mcpCallRes = await mcpRpc('tools/call', { name: 'pibot_bot_presets_list', arguments: {} }, botsReadToken);
    assert.equal(mcpCallRes.statusCode, 200, mcpCallRes.body);
    const mcpResult = mcpCallRes.json().result;
    assert.ok(mcpResult && !mcpResult.isError, mcpCallRes.body);
    const mcpBody = mcpResult.structuredContent ?? JSON.parse(mcpResult.content[0].text);

    // All 4 surfaces return identical payload matching direct listBotPresets(store).
    const directExpected = { presets: listBotPresets(store) };
    assert.deepEqual(ownerBody, directExpected);
    assert.deepEqual(hostBody, directExpected);
    assert.deepEqual(botOpBody, directExpected);
    assert.deepEqual(mcpBody, directExpected);

    // Verify live resolved installationId & enabled states in the returned payload:
    // - pr-review -> enabled skill
    const prPreset = ownerBody.presets.find((p) => p.id === 'pr-review');
    assert.deepEqual(prPreset.skills, [
      {
        packageId: BOT_PRESET_SKILL_PACKAGE_PREFIX + 'pr-review-checklist',
        skillName: 'pr-review-checklist',
        displayName: 'PR 审查清单',
        installationId: prInst.installationId,
        enabled: true,
      },
    ]);
    // - bug-investigation -> installed but globally disabled skill
    const bugPreset = ownerBody.presets.find((p) => p.id === 'bug-investigation');
    assert.deepEqual(bugPreset.skills, [
      {
        packageId: BOT_PRESET_SKILL_PACKAGE_PREFIX + 'bug-reproduction',
        skillName: 'bug-reproduction',
        displayName: 'Bug 复现排查',
        installationId: bugInst.installationId,
        enabled: false,
      },
    ]);
    // - ci-failures -> not installed in Center
    const ciPreset = ownerBody.presets.find((p) => p.id === 'ci-failures');
    assert.deepEqual(ciPreset.skills, [
      {
        packageId: BOT_PRESET_SKILL_PACKAGE_PREFIX + 'ci-failure-triage',
        skillName: 'ci-failure-triage',
        displayName: 'CI 失败诊断',
        installationId: null,
        enabled: false,
      },
    ]);

    // Live state change propagates identically across all 4 surfaces.
    await completePackageOp(store, packages, await packages.disable(prInst.installationId, { requestId: randomUUID() }));
    const ownerAfter = (await app.inject({ method: 'GET', url: '/api/bot-presets', headers: ownerHeaders })).json();
    const hostAfter = (await app.inject({ method: 'GET', url: '/api/host/bot-presets', headers: hostHeaders })).json();
    const botOpAfter = (
      await app.inject({
        method: 'POST',
        url: '/api/host/operations/call',
        headers: hostHeaders,
        payload: { botId, name: 'pibot_bot_presets_list', args: {} },
      })
    ).json();
    const mcpAfterResult = (
      await mcpRpc('tools/call', { name: 'pibot_bot_presets_list', arguments: {} }, botsReadToken)
    ).json().result;
    const mcpAfter = mcpAfterResult.structuredContent ?? JSON.parse(mcpAfterResult.content[0].text);
    assert.equal(ownerAfter.presets.find((p) => p.id === 'pr-review').skills[0].enabled, false);
    assert.deepEqual(hostAfter, ownerAfter);
    assert.deepEqual(botOpAfter, ownerAfter);
    assert.deepEqual(mcpAfter, ownerAfter);

    // --- Unauthorized denial checks (AGENTS.md mandatory) ---

    // A. OAuth token WITHOUT pibot:bots:read (holds only pibot:center:read) is DENIED on pibot_bot_presets_list.
    const centerListRes = await mcpRpc('tools/list', {}, centerReadToken);
    assert.equal(centerListRes.statusCode, 200, centerListRes.body);
    assert.equal(
      centerListRes.json().result.tools.some((t) => t.name === 'pibot_bot_presets_list'),
      false,
    );
    const deniedPresetsCall = await mcpRpc(
      'tools/call',
      { name: 'pibot_bot_presets_list', arguments: {} },
      centerReadToken,
    );
    assert.equal(deniedPresetsCall.statusCode, 200);
    assert.equal(deniedPresetsCall.json().result?.isError, true, deniedPresetsCall.body);
    assert.equal(JSON.parse(deniedPresetsCall.json().result.content[0].text).error.code, 'TOOL_NOT_FOUND');

    await assert.rejects(
      () =>
        routes.operations.call(
          { kind: 'oauth', clientId: centerReadClient.clientId, scopes: ['pibot:center:read'] },
          'pibot_bot_presets_list',
          {},
        ),
      (err) => err?.code === 'FORBIDDEN',
    );

    // B. Read-only OAuth token with ONLY pibot:bots:read succeeds on pibot_bot_presets_list,
    //    but is DENIED on pibot_bot_create (pibot:bots:write) and capability_bot_binding_set (pibot:capabilities:write).
    const deniedCreateRes = await mcpRpc(
      'tools/call',
      { name: 'pibot_bot_create', arguments: { deviceId, name: 'Should Not Exist' } },
      botsReadToken,
    );
    assert.equal(deniedCreateRes.statusCode, 200);
    assert.equal(deniedCreateRes.json().result?.isError, true, deniedCreateRes.body);
    assert.equal(JSON.parse(deniedCreateRes.json().result.content[0].text).error.code, 'TOOL_NOT_FOUND');

    await assert.rejects(
      () =>
        routes.operations.call(
          { kind: 'oauth', clientId: botsReadClient.clientId, scopes: ['pibot:bots:read'] },
          'pibot_bot_create',
          { deviceId, name: 'Should Not Exist' },
        ),
      (err) => err?.code === 'FORBIDDEN',
    );
    assert.equal(store.listDeviceBots(deviceId).length, 1);

    const deniedBindingRes = await mcpRpc(
      'tools/call',
      {
        name: 'capability_bot_binding_set',
        arguments: {
          deviceId,
          botId,
          installationId: hygieneInst.installationId,
          expectedRevision: 0,
          enabled: true,
        },
      },
      botsReadToken,
    );
    assert.equal(deniedBindingRes.statusCode, 200);
    assert.equal(deniedBindingRes.json().result?.isError, true, deniedBindingRes.body);
    assert.equal(JSON.parse(deniedBindingRes.json().result.content[0].text).error.code, 'TOOL_NOT_FOUND');

    await assert.rejects(
      () =>
        routes.operations.call(
          { kind: 'oauth', clientId: botsReadClient.clientId, scopes: ['pibot:bots:read'] },
          'capability_bot_binding_set',
          {
            deviceId,
            botId,
            installationId: hygieneInst.installationId,
            expectedRevision: 0,
            enabled: true,
          },
        ),
      (err) => err?.code === 'FORBIDDEN',
    );
    assert.equal(store.getBotCapability(deviceId, botId, hygieneInst.installationId).enabled, false);
    assert.equal(store.getBotCapability(deviceId, botId, hygieneInst.installationId).revision, 0);

    // C. Credential boundary & HTTP unauthenticated / invalid-arg denials.
    assert.equal((await app.inject({ method: 'GET', url: '/api/bot-presets' })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/api/host/bot-presets' })).statusCode, 401);
    assert.equal(
      (await app.inject({ method: 'GET', url: '/api/bot-presets', headers: { authorization: `Bearer ${botsReadToken}` } })).statusCode,
      401,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: '/api/host/bot-presets', headers: { authorization: `Bearer ${botsReadToken}`, 'x-device-id': deviceId } })).statusCode,
      401,
    );
    const deviceOnMcp = await mcpRpc('tools/list', {}, deviceToken);
    assert.equal(deviceOnMcp.statusCode, 401);
    assert.match(deviceOnMcp.headers['www-authenticate'], /resource_metadata=/);

    const extraArgRes = await app.inject({
      method: 'POST',
      url: '/api/host/operations/call',
      headers: hostHeaders,
      payload: { botId, name: 'pibot_bot_presets_list', args: { unexpected: true } },
    });
    assert.equal(extraArgRes.statusCode, 400);

    store.setDeviceOAuthGrantEnabled(deviceId, false);
    const revokedGrantRes = await app.inject({
      method: 'POST',
      url: '/api/host/operations/call',
      headers: hostHeaders,
      payload: { botId, name: 'pibot_bot_presets_list', args: {} },
    });
    assert.equal(revokedGrantRes.statusCode, 403);
  } finally {
    routes?.close();
    await app.close();
    await packages.close();
    bridge.close();
    store.close();
    await rm(dataRoot, { recursive: true, force: true });
    await fixture.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Shared client helper (web/src/botPresets.ts)
// ---------------------------------------------------------------------------

test('choosing, switching and removing presets only replaces suggested fields', () => {
  const first = { role: 'Planner', description: 'Plan' };
  const second = { role: 'Reviewer', description: 'Review' };
  const primary = { role: '主 Bot', description: '' };
  assert.deepEqual(presetDraftFields(primary, null, first, primary.role), first);
  assert.deepEqual(presetDraftFields(first, first, second), second);
  assert.deepEqual(presetDraftFields(second, second, null, primary.role), primary);
  const named = { ...primary, role: 'Sandra' };
  assert.deepEqual(presetDraftFields(named, null, first), { ...first, role: 'Sandra' });
  const edited = { role: 'Sandra', description: 'Custom' };
  assert.deepEqual(presetDraftFields(edited, first, second), edited);
  assert.deepEqual(presetDraftFields(edited, second, null), edited);
});

test('applyBotPresetAfterCreate & formatPresetApplyWarning: happy path writes SOUL and enables globally active skills', async () => {
  const calls = [];
  const preset = {
    id: 'pr-review',
    category: 'coding',
    role: 'PR 审查',
    description: '审查指派给你的 PR，标出高风险改动和遗漏测试。',
    soul: '# PR 审查\n仔细核查 Diff 风险与漏测点。\n',
    skills: [
      {
        packageId: BOT_PRESET_SKILL_PACKAGE_PREFIX + 'pr-review-checklist',
        skillName: 'pr-review-checklist',
        displayName: 'PR 审查清单',
        installationId: 'inst-1',
        enabled: true,
      },
      {
        packageId: BOT_PRESET_SKILL_PACKAGE_PREFIX + 'security-checklist',
        skillName: 'security-checklist',
        displayName: '安全审查清单',
        installationId: 'inst-2',
        enabled: true,
      },
      {
        packageId: BOT_PRESET_SKILL_PACKAGE_PREFIX + 'workspace-hygiene',
        skillName: 'workspace-hygiene',
        displayName: '',
        installationId: 'inst-3',
        enabled: true,
      },
    ],
  };

  const result = await applyBotPresetAfterCreate({
    preset,
    getSoul: async () => {
      calls.push(['getSoul']);
      return { revision: 'a'.repeat(64) };
    },
    setSoul: async (expectedRevision, text) => {
      calls.push(['setSoul', expectedRevision, text]);
    },
    enableSkill: async (installationId) => {
      calls.push(['enableSkill', installationId]);
    },
  });

  assert.deepEqual(result, {
    soulApplied: true,
    enabledSkillNames: ['PR 审查清单', '安全审查清单', 'workspace-hygiene'],
    warnings: [],
  });
  assert.deepEqual(calls, [
    ['getSoul'],
    ['setSoul', 'a'.repeat(64), preset.soul],
    ['enableSkill', 'inst-1'],
    ['enableSkill', 'inst-2'],
    ['enableSkill', 'inst-3'],
  ]);
  assert.equal(formatPresetApplyWarning(result), null);
});

test('applyBotPresetAfterCreate skips disabled/uninstalled skills with non-fatal warnings and honors custom translator', async () => {
  const enabledIds = [];
  const preset = {
    id: 'mixed',
    category: 'coding',
    role: '混合模板',
    description: '包含启用、停用和未安装技能。',
    soul: '   ',
    skills: [
      {
        packageId: BOT_PRESET_SKILL_PACKAGE_PREFIX + 'pr-review-checklist',
        skillName: 'pr-review-checklist',
        displayName: 'PR 审查清单',
        installationId: 'inst-active',
        enabled: true,
      },
      {
        packageId: BOT_PRESET_SKILL_PACKAGE_PREFIX + 'bug-reproduction',
        skillName: 'bug-reproduction',
        displayName: 'Bug 复现排查',
        installationId: 'inst-disabled',
        enabled: false,
      },
      {
        packageId: BOT_PRESET_SKILL_PACKAGE_PREFIX + 'ci-failure-triage',
        skillName: 'ci-failure-triage',
        displayName: 'CI 失败诊断',
        installationId: null,
        enabled: true,
      },
    ],
  };

  let soulCalled = false;
  const zh = (zhText) => zhText;
  const result = await applyBotPresetAfterCreate({
    preset,
    getSoul: async () => {
      soulCalled = true;
      return { revision: 'b'.repeat(64) };
    },
    setSoul: async () => {
      soulCalled = true;
    },
    enableSkill: async (installationId) => {
      enabledIds.push(installationId);
    },
    t: zh,
  });

  assert.equal(result.incomplete, undefined);
  assert.equal(soulCalled, false, 'whitespace-only soul should not call getSoul/setSoul');
  assert.equal(result.soulApplied, false);
  assert.deepEqual(result.enabledSkillNames, ['PR 审查清单']);
  assert.deepEqual(enabledIds, ['inst-active']);
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings[0], /Bug 复现排查/);
  assert.match(result.warnings[1], /CI 失败诊断/);

  const notice = formatPresetApplyWarning(result, zh);
  assert.equal(typeof notice, 'string');
  assert.match(notice, /^Bot 已创建，但部分模板初始化未完成：/);
  assert.match(notice, /Bug 复现排查.*；.*CI 失败诊断/);
});

test('applyBotPresetAfterCreate never throws on partial SOUL or skill failures and collects actionable warnings', async () => {
  const preset = {
    id: 'partial-failures',
    category: 'ops',
    role: '故障纪要整理',
    description: '测试部分失败的非致命提示。',
    soul: '# 故障纪要整理\n严格按事实记录时间线。\n',
    skills: [
      {
        packageId: BOT_PRESET_SKILL_PACKAGE_PREFIX + 'incident-timeline',
        skillName: 'incident-timeline',
        displayName: '故障时间线整理',
        installationId: 'inst-ok',
        enabled: true,
      },
      {
        packageId: BOT_PRESET_SKILL_PACKAGE_PREFIX + 'status-brief',
        skillName: 'status-brief',
        displayName: '进展简报规范',
        installationId: 'inst-fail',
        enabled: true,
      },
      {
        packageId: BOT_PRESET_SKILL_PACKAGE_PREFIX + 'spec-format',
        skillName: 'spec-format',
        displayName: '方案规格模板',
        installationId: 'inst-ok-2',
        enabled: true,
      },
    ],
  };

  // Case 1: setSoul throws, second skill fails -> still enables first and third skills without throwing.
  const res1 = await applyBotPresetAfterCreate({
    preset,
    getSoul: async () => ({ revision: 'c'.repeat(64) }),
    setSoul: async () => {
      throw new Error('RUNTIME_BUSY');
    },
    enableSkill: async (installationId) => {
      if (installationId === 'inst-fail') {
        throw { message: 'REVISION_CONFLICT' };
      }
    },
  });

  assert.equal(res1.incomplete, true);
  assert.equal(res1.soulApplied, false);
  assert.deepEqual(res1.enabledSkillNames, ['故障时间线整理', '方案规格模板']);
  assert.equal(res1.warnings.length, 2);
  assert.match(res1.warnings[0], /Failed to apply SOUL: RUNTIME_BUSY/);
  assert.match(res1.warnings[1], /Failed to enable skill "进展简报规范": REVISION_CONFLICT/);

  const notice1 = formatPresetApplyWarning(res1);
  assert.equal(typeof notice1, 'string');
  assert.match(notice1, /Bot created, but part of the preset setup was skipped or failed:/);
  assert.match(notice1, /RUNTIME_BUSY/);
  assert.match(notice1, /REVISION_CONFLICT/);

  // Case 2: getSoul returns missing revision -> reports missing revision warning and still applies skills.
  const res2 = await applyBotPresetAfterCreate({
    preset: { ...preset, skills: [preset.skills[0]] },
    getSoul: async () => ({ revision: '   ' }),
    setSoul: async () => {
      throw new Error('setSoul must not be called when revision is missing');
    },
    enableSkill: async () => {},
  });

  assert.equal(res2.soulApplied, false);
  assert.deepEqual(res2.enabledSkillNames, ['故障时间线整理']);
  assert.equal(res2.warnings.length, 1);
  assert.match(res2.warnings[0], /missing current revision/);
  assert.ok(formatPresetApplyWarning(res2));
});

test('create setup never borrows a later SOUL or model revision', () => {
  const en = (_, text) => text;
  assert.throws(() => initialBotSoul({ text: 'a later edit', revision: 'edited' }, 'Original', en), /not overwritten/);
  assert.throws(() => initialBotSoul({ text: 'Original', revision: 'role-only-edit' }, 'Original', en), /not overwritten/);
  assert.equal(initialBotSoul({ text: formatInitialBotSoul('Original'), revision: 'seed' }, 'Original', en).revision, 'seed');
  const cfg = { overrides: { thinkingLevel: 'high' }, revision: 0 };
  assert.deepEqual(initialBotModelPatch(cfg, 'A', en), { expectedRevision: 0, value: { thinkingLevel: 'high', modelRef: 'A' } });
  assert.throws(() => initialBotModelPatch({ ...cfg, revision: 1 }, 'A', en), /not overwritten/);
  assert.equal(initialBotModelPatch({ revision: 2, overrides: { modelRef: 'A' } }, 'A', en), null);
});
