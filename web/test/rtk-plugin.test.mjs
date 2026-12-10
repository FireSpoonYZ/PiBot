import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Ajv from '../../host-core/node_modules/ajv/dist/ajv.js';
import {
  defineExtension,
  wrapTool,
} from '../../host-core/node_modules/@earendil-works/pi-durable/dist/index.js';
import { createBashTool } from '../../host-core/node_modules/@earendil-works/pi-durable/dist/tools/index.js';
import { createHostExecutionEnv } from '../../host-core/host-environment.js';
import { openManagedInstaller } from '../../host-core/managed-install/index.js';
import { digest } from '../../host-core/managed-install/archive.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { openPackageManager } from '../../center-server/packages/index.js';
import { createPlugin } from '../../plugins/rtk/entry.js';
import {
  extractTarGzEntry,
  isAndroidRuntime,
  resolveBundledRtkArchive,
  resolveBundledRtkBinary,
  RTK_VERSION,
  sha256Hex,
} from '../../plugins/rtk/binary.js';
import { rewriteCommandWithRtk, shouldAttemptRtkRewrite } from '../../plugins/rtk/rewrite.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUILTIN_RTK_TGZ = path.join(ROOT, 'build', 'builtin-plugins', 'rtk.tgz');
const STAGED_RTK_DIR = path.join(ROOT, 'build', 'builtin-plugin-source', 'rtk');
const centerRequire = createRequire(new URL('../../center-server/package.json', import.meta.url));
const hostRequire = createRequire(new URL('../../host-core/package.json', import.meta.url));
const NPM_CLI = path.join(path.dirname(centerRequire.resolve('npm/package.json')), 'bin', 'npm-cli.js');
const tar = hostRequire('tar');

function makeToolApi(env, { taskKind = 'model', callId = 'call-1' } = {}) {
  let text = '';
  const diagnostics = [];
  return {
    api: {
      taskId: 1,
      conversationId: 1,
      callId,
      env,
      output(chunk) {
        text += chunk;
      },
      retainedOutput() {
        return { text, truncated: false };
      },
      diagnostic(d) {
        diagnostics.push(d);
      },
      async getTask() {
        return { id: 1, input: { kind: taskKind } };
      },
    },
    getText: () => text,
    diagnostics,
  };
}

test('plugins/rtk/capability.json matches manifest schema and excludes android', () => {
  const schema = JSON.parse(readFileSync(path.join(ROOT, 'center-contract', 'manifest.schema.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'plugins', 'rtk', 'capability.json'), 'utf8'));
  const ajv = new Ajv({ strict: false });
  const valid = ajv.validate(schema, manifest);
  assert.equal(valid, true, JSON.stringify(ajv.errors));
  assert.equal(manifest.id, 'e-launcher.rtk');
  assert.deepEqual(manifest.platforms, ['windows', 'linux']);
  assert.equal(manifest.platforms.includes('android'), false);
});

test('resolveBundledRtkBinary refuses Android and never treats Linux binary as Android support', () => {
  assert.equal(isAndroidRuntime({ ANDROID_ROOT: '/system' }, 'linux'), true);
  assert.equal(isAndroidRuntime({}, 'android'), true);
  assert.equal(isAndroidRuntime({}, 'linux'), false);

  if (existsSync(STAGED_RTK_DIR)) {
    assert.equal(
      resolveBundledRtkBinary(STAGED_RTK_DIR, { platform: 'linux', arch: 'arm64', env: { ANDROID_ROOT: '/system' } }),
      null,
    );
    assert.equal(
      resolveBundledRtkBinary(STAGED_RTK_DIR, { platform: 'android', arch: 'arm64', env: {} }),
      null,
    );
    for (const [platform, arch, ext] of [
      ['win32', 'x64', '.zip'],
      ['linux', 'x64', '.tar.gz'],
      ['linux', 'arm64', '.tar.gz'],
    ]) {
      const found = resolveBundledRtkArchive(STAGED_RTK_DIR, { platform, arch, env: {} });
      assert.ok(found && found.archivePath.endsWith(ext), `missing bundled archive for ${platform}-${arch}`);
      const bytes = readFileSync(found.archivePath);
      assert.equal(sha256Hex(bytes), found.spec.sha256);
      if (ext === '.tar.gz') {
        const elf = extractTarGzEntry(bytes, (entry) => path.posix.basename(entry) === 'rtk');
        assert.ok(elf && elf.length > 1_000_000 && elf.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])));
      }
    }
  }
});

test('shouldAttemptRtkRewrite only targets single human-readable commands and leaves pipelines/machine-readable/raw reads alone', () => {
  for (const ok of [
    'git status',
    'git -C /tmp/repo status',
    'git log -n 10',
    'git diff',
    'ls -la',
    'ls -l',
    'rg TODO host-core/',
    'cargo test',
    'pytest tests/',
    'npx tsc --noEmit',
    'npm install',
    'npm ci',
  ]) {
    assert.equal(shouldAttemptRtkRewrite(ok), true, `expected eligible: ${ok}`);
  }

  for (const skip of [
    // Pipelines, redirects, chains, subshells, multiline
    'git status | grep foo',
    'git log -n 5 | wc -l',
    'ls -la > files.txt',
    'git status && git diff',
    'git status; echo done',
    'echo $(git status)',
    'git status\ngit diff',
    // Machine-readable flags (including after `--`)
    'git status --porcelain',
    'git status -sb',
    'git status -s',
    'git log --format=%H',
    'git log --oneline -n 5',
    'git diff --name-only',
    'git diff --numstat',
    'ls -1',
    'rg --json foo',
    'grep -l foo src/',
    'grep -c foo src/',
    'kubectl get pods -o json',
    'gh pr list --json number,title',
    'cargo test -- --format json',
    'npx vitest run -- --reporter=json',
    // Package manager script runners
    'npm run lint',
    'npm run build',
    'npm run test -- --json',
    'npm test',
    'pnpm lint',
    'pnpm run lint',
    'bun run lint',
    'deno task lint',
    // Excluded commands with semantic/truncation divergence (`git show`, `find`)
    'git show HEAD',
    'git show HEAD:large.json',
    'find .',
    'find . -maxdepth 2',
    'find blocked',
    // Raw file/data readers & scripts
    'cat package.json',
    'head -n 20 package.json',
    'jq . package.json',
    'curl -s https://example.com',
    'node -e "console.log(1)"',
    'echo hello',
    'rtk git status',
    'FOO=1 git status',
  ]) {
    assert.equal(shouldAttemptRtkRewrite(skip), false, `expected passthrough: ${skip}`);
  }
});

test('RTK plugin wraps bash via Durable wrapTool, shortens real git/ls output, skips Code Mode, preserves exit codes & abort', async (t) => {
  if (!existsSync(STAGED_RTK_DIR)) {
    t.skip('run `node scripts/prepare-builtin-plugins.mjs` first to stage bundled rtk-oss v' + RTK_VERSION);
    return;
  }
  const dataDir = mkdtempSync(path.join(tmpdir(), 'rtk-plugin-data-'));
  const bundledBin = resolveBundledRtkBinary(STAGED_RTK_DIR, { dataDir });
  if (!bundledBin) {
    rmSync(dataDir, { recursive: true, force: true });
    t.skip(`no bundled rtk binary for ${process.platform}-${process.arch}`);
    return;
  }

  // Verify rewriteCommandWithRtk against the real pinned rtk-oss binary
  const rewritten = await rewriteCommandWithRtk('git log -n 10', { binaryPath: bundledBin });
  assert.ok(rewritten && rewritten.includes('git log -n 10'));
  assert.equal(await rewriteCommandWithRtk('git status --porcelain', { binaryPath: bundledBin }), null);
  assert.equal(await rewriteCommandWithRtk('echo plain_only', { binaryPath: bundledBin }), null);

  const bashTool = createBashTool();
  const plugin = createPlugin({
    installationId: 'inst-rtk',
    packageRoot: STAGED_RTK_DIR,
    dataDir,
    host: {
      sdk: { wrapTool, defineExtension },
      assertCapabilityAllowed() {},
    },
  });

  try {
    const bot = await plugin.forBot({ botId: 'bot-1' });
    await bot.prepare();
    await bot.activate();

    assert.equal(bot.durableContributions.tools, undefined);
    assert.equal(bot.durableContributions.wraps.length, 1);
    assert.equal(bot.durableContributions.wraps[0].tool, 'bash');

    let execCount = 0;
    const seenCommands = [];
    const countingBash = {
      ...bashTool,
      async execute(args, api, context) {
        execCount += 1;
        seenCommands.push(args.command);
        return bashTool.execute(args, api, context);
      },
    };
    const wrappedBash = bot.durableContributions.wraps[0].wrap(countingBash);
    const env = createHostExecutionEnv({ cwd: ROOT });

    // 1. Direct model call: `git log -n 10` runs ONCE via RTK and is noticeably shorter than raw
    const rawRun = makeToolApi(env, { taskKind: 'model' });
    const rawRes = await bashTool.execute({ command: 'git log -n 10' }, rawRun.api, {});
    assert.equal(rawRes.isError, undefined);

    const rtkRun = makeToolApi(env, { taskKind: 'model' });
    const rtkRes = await wrappedBash.execute({ command: 'git log -n 10' }, rtkRun.api, {});
    assert.equal(rtkRes.isError, undefined);
    assert.equal(rtkRes.structuredOutput.exitCode, 0);
    assert.equal(execCount, 1);
    assert.match(seenCommands[0], /rtk/);
    assert.ok(
      Buffer.byteLength(rtkRun.getText(), 'utf8') < Buffer.byteLength(rawRun.getText(), 'utf8'),
      `expected RTK git log (${Buffer.byteLength(rtkRun.getText(), 'utf8')}B) < raw (${Buffer.byteLength(rawRun.getText(), 'utf8')}B)`,
    );

    // 2. Code Mode / nested call: `git log -n 10` is NOT rewritten, preserving exact output
    const nestedRun = makeToolApi(env, { taskKind: 'nested', callId: 'call-parent/1' });
    const nestedRes = await wrappedBash.execute({ command: 'git log -n 10' }, nestedRun.api, {});
    assert.equal(nestedRes.isError, undefined);
    assert.equal(execCount, 2);
    assert.equal(seenCommands[1], 'git log -n 10');
    assert.equal(nestedRun.getText(), rawRun.getText());

    // 3. Machine-readable flag: `git status --porcelain` runs ONCE unchanged
    const porcelainRun = makeToolApi(env, { taskKind: 'model' });
    const porcelainRes = await wrappedBash.execute({ command: 'git status --porcelain' }, porcelainRun.api, {});
    assert.equal(porcelainRes.isError, undefined);
    assert.equal(execCount, 3);
    assert.equal(seenCommands[2], 'git status --porcelain');

    // 4. Error exit code preserved, single execution only
    const errRun = makeToolApi(env, { taskKind: 'model' });
    const errRes = await wrappedBash.execute(
      { command: 'git log -n 1 nonexistent-rev-rtk-test-0000000' },
      errRun.api,
      {},
    );
    assert.match(seenCommands[3], /rtk/);
    assert.equal(errRes.isError, true);
    assert.notEqual(errRes.structuredOutput.exitCode, 0);
    assert.equal(execCount, 4);

    // 5. Aborted signal cancels before executing command
    const controller = new AbortController();
    controller.abort();
    const abortedRun = makeToolApi(env, { taskKind: 'model' });
    await assert.rejects(() => wrappedBash.execute({ command: 'git status' }, abortedRun.api, { abortSignal: controller.signal }));
    assert.equal(execCount, 4);

    // 6. Quiesced/disabled plugin passes through original command unwrapped
    await bot.quiesce();
    const quietRun = makeToolApi(env, { taskKind: 'model' });
    await wrappedBash.execute({ command: 'git status' }, quietRun.api, {});
    assert.equal(execCount, 5);
    assert.equal(seenCommands[4], 'git status');
  } finally {
    await plugin.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('managed-install extracts built rtk.tgz on supported host and rejects Android with PLATFORM_UNSUPPORTED', async (t) => {
  if (!existsSync(BUILTIN_RTK_TGZ)) {
    t.skip('run `node scripts/prepare-builtin-plugins.mjs` first to produce build/builtin-plugins/rtk.tgz');
    return;
  }
  const bytes = readFileSync(BUILTIN_RTK_TGZ);
  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'plugins', 'rtk', 'capability.json'), 'utf8'));
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'rtk-managed-install-'));
  const reports = [];
  const installer = openManagedInstaller({
    dataRoot,
    npmPath: null,
    fetchArtifact: async () => bytes,
    report: async (r) => reports.push(r),
    withActivation: async (_id, fn) => {
      await fn();
      return true;
    },
  });

  const plan = {
    deviceId: 'dev-1',
    installationId: 'inst-rtk',
    operationId: 'op-1',
    planId: 'plan-1',
    desiredRevision: 1,
    kind: 'plugin',
    action: 'install',
    targetVersion: manifest.version,
    manifest,
    artifactRef: 'art-rtk',
    digest: digest(bytes),
    lockfile: null,
  };

  try {
    // Supported host (Windows/Linux) succeeds and exposes bundled binary
    const receipt = await installer.apply(plan);
    assert.equal(receipt.phase, 'applied');
    const installed = await installer.getInstalled('inst-rtk');
    assert.ok(installed);
    const bin = resolveBundledRtkBinary(installed.packageRoot, { dataDir: installed.dataDir });
    assert.ok(bin && existsSync(bin));

    // Simulated Android runtime must reject with PLATFORM_UNSUPPORTED
    const prevAndroid = process.env.ANDROID_ROOT;
    process.env.ANDROID_ROOT = '/system';
    try {
      const androidReceipt = await installer.apply({ ...plan, planId: 'plan-android', desiredRevision: 2 });
      assert.equal(androidReceipt.phase, 'failed');
      assert.equal(androidReceipt.error?.code, 'PLATFORM_UNSUPPORTED');
    } finally {
      if (prevAndroid === undefined) delete process.env.ANDROID_ROOT;
      else process.env.ANDROID_ROOT = prevAndroid;
    }
  } finally {
    await installer.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Center enables e-launcher.rtk by default for Windows/Linux Bots, skips Android, and respects explicit disable', () => {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'rtk-default-binding-'));
  const store = openCenterStore({ dataRoot, encryptionKey: Buffer.alloc(32, 3) });
  try {
    const manifest = JSON.parse(readFileSync(path.join(ROOT, 'plugins', 'rtk', 'capability.json'), 'utf8'));
    const configSchema = JSON.parse(readFileSync(path.join(ROOT, 'plugins', 'rtk', 'config.schema.json'), 'utf8'));
    const platformsByDevice = new Map([
      ['dev-win', 'windows'],
      ['dev-linux', 'linux'],
      ['dev-android', 'android'],
    ]);
    store.setDevicePlatformResolver((deviceId) => platformsByDevice.get(deviceId));

    // Pre-existing Bots across Windows, Linux, and Android
    store.replaceDeviceBots('dev-win', [{ deviceId: 'dev-win', botId: 'bot-win', name: 'WinBot', isPrimary: true }]);
    store.replaceDeviceBots('dev-linux', [{ deviceId: 'dev-linux', botId: 'bot-linux', name: 'LinuxBot', isPrimary: true }]);
    store.replaceDeviceBots('dev-android', [{ deviceId: 'dev-android', botId: 'bot-android', name: 'AndroidBot', isPrimary: true }]);

    store.putPackageVersion({
      packageId: manifest.id,
      version: manifest.version,
      kind: 'plugin',
      target: 'host',
      manifest,
      configSchema,
    });
    const inst = store.putInstallation({
      installationId: 'inst-rtk-default',
      packageId: manifest.id,
      kind: 'plugin',
      target: 'host',
      displayName: manifest.displayName,
      targetVersion: manifest.version,
      enabled: true,
      source: { type: 'artifact', artifactRef: 'art-rtk' },
      activation: { status: 'enabling', error: null, updatedAt: new Date().toISOString() },
    }, null);
    store.putInstallationActivation(inst.installationId, { status: 'enabled', error: null });

    // Existing Windows & Linux Bots are auto-enabled; Android Bot is NOT auto-enabled
    assert.equal(store.getBotCapability('dev-win', 'bot-win', inst.installationId).enabled, true);
    assert.equal(store.getBotCapability('dev-linux', 'bot-linux', inst.installationId).enabled, true);
    assert.equal(store.getBotCapability('dev-android', 'bot-android', inst.installationId).enabled, false);

    // Newly registered Bots follow the same platform-aware default
    store.upsertDeviceBot('dev-win', { botId: 'bot-win-2', name: 'WinBot2', isPrimary: false });
    store.upsertDeviceBot('dev-android', { botId: 'bot-android-2', name: 'AndroidBot2', isPrimary: false });
    assert.equal(store.getBotCapability('dev-win', 'bot-win-2', inst.installationId).enabled, true);
    assert.equal(store.getBotCapability('dev-android', 'bot-android-2', inst.installationId).enabled, false);

    // Explicit user disable survives subsequent backfillDefaultBindings()
    const currentWin = store.getBotCapability('dev-win', 'bot-win', inst.installationId);
    store.putBotCapability('dev-win', 'bot-win', inst.installationId, {
      enabled: false,
      overrides: {},
      expectedRevision: currentWin.revision,
    });
    store.backfillDefaultBindings();
    assert.equal(store.getBotCapability('dev-win', 'bot-win', inst.installationId).enabled, false);
  } finally {
    store.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function makeMinimalRtkPluginArchive(workDir, version) {
  const baseManifest = JSON.parse(readFileSync(path.join(ROOT, 'plugins', 'rtk', 'capability.json'), 'utf8'));
  const configSchema = JSON.parse(readFileSync(path.join(ROOT, 'plugins', 'rtk', 'config.schema.json'), 'utf8'));
  const pkgName = '@e-launcher/plugin-rtk';
  const stage = path.join(workDir, `rtk-${version}`);
  mkdirSync(stage, { recursive: true });

  writeFileSync(
    path.join(stage, 'package.json'),
    JSON.stringify({ name: pkgName, version, private: true, type: 'module' }, null, 2) + '\n',
  );
  writeFileSync(
    path.join(stage, 'capability.json'),
    JSON.stringify({ ...baseManifest, version }, null, 2) + '\n',
  );
  writeFileSync(path.join(stage, 'config.schema.json'), JSON.stringify(configSchema, null, 2) + '\n');
  writeFileSync(
    path.join(stage, 'entry.js'),
    `export function createPlugin() { return { version: '${version}', async forBot() { return {}; }, async close() {} }; }\nexport default createPlugin;\n`,
  );
  writeFileSync(
    path.join(stage, 'package-lock.json'),
    JSON.stringify(
      {
        name: pkgName,
        version,
        lockfileVersion: 3,
        requires: true,
        packages: { '': { name: pkgName, version } },
      },
      null,
      2,
    ) + '\n',
  );

  const archivePath = path.join(workDir, `rtk-${version}.tgz`);
  await tar.create({ cwd: stage, file: archivePath, gzip: true, portable: true }, readdirSync(stage));
  return readFileSync(archivePath);
}

async function createIsolatedRtkBuiltinFixture(archiveBytes, version) {
  const fixtureRoot = mkdtempSync(path.join(tmpdir(), `rtk-builtin-fixture-${version}-`));
  const builtinDir = path.join(fixtureRoot, 'build', 'builtin-plugins');
  const serverDir = path.join(fixtureRoot, 'center-server');
  mkdirSync(builtinDir, { recursive: true });
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(path.join(fixtureRoot, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
  writeFileSync(path.join(builtinDir, 'rtk.tgz'), archiveBytes);
  writeFileSync(
    path.join(builtinDir, 'manifest.json'),
    JSON.stringify(
      [
        {
          id: 'e-launcher.rtk',
          kind: 'plugin',
          version,
          displayName: 'RTK 命令输出压缩',
          enabled: true,
          file: 'rtk.tgz',
        },
      ],
      null,
      2,
    ) + '\n',
  );

  const builtinPluginsCopy = path.join(serverDir, 'builtin-plugins.js');
  copyFileSync(path.join(ROOT, 'center-server', 'builtin-plugins.js'), builtinPluginsCopy);
  const { initializeBuiltinPlugins } = await import(pathToFileURL(builtinPluginsCopy).href);

  return {
    fixtureRoot,
    initializeBuiltinPlugins,
    cleanup() {
      rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

function openOfflineTestPackages(dataRoot, store) {
  return openPackageManager({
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
}

test('initializeBuiltinPlugins upgrades e-launcher.rtk 1.0.0 to 1.0.1 in place, preserves explicit Bot disable, and does not reinstall uninstalled plugin', async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'rtk-builtin-archives-'));
  let fixtureV1 = null;
  let fixtureV2 = null;
  try {
    const rtk100Bytes = await makeMinimalRtkPluginArchive(workDir, '1.0.0');
    const rtk101Bytes = await makeMinimalRtkPluginArchive(workDir, '1.0.1');
    fixtureV1 = await createIsolatedRtkBuiltinFixture(rtk100Bytes, '1.0.0');
    fixtureV2 = await createIsolatedRtkBuiltinFixture(rtk101Bytes, '1.0.1');

    // 1 & 2. Existing 1.0.0 installation upgrades in place to 1.0.1 while keeping explicit Bot-level enabled: false
    {
      const dataRoot = mkdtempSync(path.join(tmpdir(), 'rtk-upgrade-inplace-'));
      const encryptionKey = Buffer.alloc(32, 5);
      const platformsByDevice = new Map([
        ['dev-win', 'windows'],
        ['dev-android', 'android'],
      ]);
      const bridge = {
        registry: {
          get: (deviceId) => (platformsByDevice.has(deviceId) ? { platform: platformsByDevice.get(deviceId) } : null),
        },
      };
      let store = null;
      let packages = null;
      try {
        store = openCenterStore({ dataRoot, encryptionKey });
        store.setDevicePlatformResolver((deviceId) => platformsByDevice.get(deviceId));
        packages = await openOfflineTestPackages(dataRoot, store);

        store.replaceDeviceBots('dev-win', [
          { deviceId: 'dev-win', botId: 'bot-win-keep', name: 'WinKeep', isPrimary: true },
          { deviceId: 'dev-win', botId: 'bot-win-off', name: 'WinOff', isPrimary: false },
        ]);
        store.replaceDeviceBots('dev-android', [
          { deviceId: 'dev-android', botId: 'bot-android', name: 'AndroidBot', isPrimary: true },
        ]);

        await fixtureV1.initializeBuiltinPlugins({ dataRoot, store, packages, bridge });

        const installsV1 = store.listInstallations().filter((inst) => inst.packageId === 'e-launcher.rtk');
        assert.equal(installsV1.length, 1);
        const instV1 = installsV1[0];
        assert.equal(instV1.targetVersion, '1.0.0');
        assert.equal(instV1.enabled, true);
        assert.equal(instV1.activation?.status, 'enabled');

        const receiptV1 = JSON.parse(readFileSync(path.join(dataRoot, 'builtin-plugins.json'), 'utf8'));
        assert.equal(receiptV1['e-launcher.rtk'], '1.0.0');

        assert.equal(store.getBotCapability('dev-win', 'bot-win-keep', instV1.installationId).enabled, true);
        const winOffBefore = store.getBotCapability('dev-win', 'bot-win-off', instV1.installationId);
        assert.equal(winOffBefore.enabled, true);
        assert.equal(store.getBotCapability('dev-android', 'bot-android', instV1.installationId).enabled, false);

        const disabledBinding = store.putBotCapability('dev-win', 'bot-win-off', instV1.installationId, {
          expectedRevision: winOffBefore.revision,
          enabled: false,
          overrides: {},
        });
        assert.equal(disabledBinding.enabled, false);

        // Restart Center with manifest bumped to 1.0.1
        await packages.close();
        packages = null;
        store.close();
        store = null;

        store = openCenterStore({ dataRoot, encryptionKey });
        store.setDevicePlatformResolver((deviceId) => platformsByDevice.get(deviceId));
        packages = await openOfflineTestPackages(dataRoot, store);

        await fixtureV2.initializeBuiltinPlugins({ dataRoot, store, packages, bridge });

        const installsV2 = store.listInstallations().filter((inst) => inst.packageId === 'e-launcher.rtk');
        assert.equal(installsV2.length, 1);
        const instV2 = installsV2[0];
        assert.equal(instV2.installationId, instV1.installationId);
        assert.equal(instV2.targetVersion, '1.0.1');
        assert.notEqual(instV2.source.artifactRef, instV1.source.artifactRef);
        assert.equal(instV2.enabled, true);
        assert.equal(instV2.activation?.status, 'enabled');

        const receiptV2 = JSON.parse(readFileSync(path.join(dataRoot, 'builtin-plugins.json'), 'utf8'));
        assert.equal(receiptV2['e-launcher.rtk'], '1.0.1');

        assert.equal(store.getBotCapability('dev-win', 'bot-win-keep', instV1.installationId).enabled, true);
        const winOffAfter = store.getBotCapability('dev-win', 'bot-win-off', instV1.installationId);
        assert.equal(winOffAfter.enabled, false);
        assert.equal(winOffAfter.revision, disabledBinding.revision);
        assert.equal(store.getBotCapability('dev-android', 'bot-android', instV1.installationId).enabled, false);

        // Subsequent startup at 1.0.1 is a no-op
        const opsBefore = store.listOperations().length;
        await fixtureV2.initializeBuiltinPlugins({ dataRoot, store, packages, bridge });
        assert.equal(store.listOperations().length, opsBefore);
      } finally {
        if (packages) await packages.close();
        if (store) store.close();
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }

    // 3a. Receipt recorded 1.0.0 and installation row was removed: upgrading to 1.0.1 does NOT reinstall and advances receipt to 1.0.1
    {
      const dataRoot = mkdtempSync(path.join(tmpdir(), 'rtk-upgrade-removed-row-'));
      let store = null;
      let packages = null;
      try {
        writeFileSync(
          path.join(dataRoot, 'builtin-plugins.json'),
          JSON.stringify({ 'e-launcher.rtk': '1.0.0' }) + '\n',
        );
        store = openCenterStore({ dataRoot, encryptionKey: Buffer.alloc(32, 6) });
        packages = await openOfflineTestPackages(dataRoot, store);

        await fixtureV2.initializeBuiltinPlugins({ dataRoot, store, packages });

        assert.equal(
          store.listInstallations().some((inst) => inst.packageId === 'e-launcher.rtk'),
          false,
        );
        const receipt = JSON.parse(readFileSync(path.join(dataRoot, 'builtin-plugins.json'), 'utf8'));
        assert.equal(receipt['e-launcher.rtk'], '1.0.1');
      } finally {
        if (packages) await packages.close();
        if (store) store.close();
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }

    // 3b. User ran packages.uninstall after 1.0.0 initialization: upgrading to 1.0.1 never re-enables or creates a duplicate installation, and advances receipt to 1.0.1
    {
      const dataRoot = mkdtempSync(path.join(tmpdir(), 'rtk-upgrade-uninstalled-'));
      let store = null;
      let packages = null;
      try {
        store = openCenterStore({ dataRoot, encryptionKey: Buffer.alloc(32, 7) });
        packages = await openOfflineTestPackages(dataRoot, store);

        await fixtureV1.initializeBuiltinPlugins({ dataRoot, store, packages });
        const instV1 = store.listInstallations().find((inst) => inst.packageId === 'e-launcher.rtk');
        assert.ok(instV1);

        const uninstallAccepted = await packages.uninstall(instV1.installationId, { requestId: randomUUID() });
        await packages.idle();
        assert.equal(store.getOperation(uninstallAccepted.operationId).phase, 'removed');
        assert.equal(store.getInstallation(instV1.installationId).enabled, false);

        await fixtureV2.initializeBuiltinPlugins({ dataRoot, store, packages });

        const installsAfter = store.listInstallations().filter((inst) => inst.packageId === 'e-launcher.rtk');
        assert.equal(installsAfter.length, 1);
        assert.equal(installsAfter[0].enabled, false);
        assert.equal(installsAfter[0].activation?.status, 'disabled');
        const receipt = JSON.parse(readFileSync(path.join(dataRoot, 'builtin-plugins.json'), 'utf8'));
        assert.equal(receipt['e-launcher.rtk'], '1.0.1');
      } finally {
        if (packages) await packages.close();
        if (store) store.close();
        rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  } finally {
    fixtureV1?.cleanup();
    fixtureV2?.cleanup();
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
