import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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
    'find . -maxdepth 2',
    'rg TODO host-core/',
    'cargo test',
    'pytest tests/',
    'npx tsc --noEmit',
    'npm run build',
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
    // Machine-readable flags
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
    const errRes = await wrappedBash.execute({ command: 'git nonexistent-subcommand-rtk-test' }, errRun.api, {});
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
