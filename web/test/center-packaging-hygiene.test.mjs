import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function splitDockerfileStages(content) {
  const lines = content.split(/\r?\n/);
  const stages = [];
  let current = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^FROM\s+/i.test(line)) {
      current = { header: line, lines: [] };
      stages.push(current);
      continue;
    }
    if (current) current.lines.push(line);
  }
  return stages;
}

test('Dockerfile copies assets and Host types before center-web build and ships only center-web/dist in runtime stage', () => {
  const dockerfile = readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const stages = splitDockerfileStages(dockerfile);
  assert.ok(stages.length >= 2, 'Dockerfile must define both build and runtime stages');

  const buildStage = stages.find((stage) => /\bAS\s+build\b/i.test(stage.header));
  assert.ok(buildStage, 'Dockerfile must define a build stage');

  const copyAssetsIdx = buildStage.lines.findIndex((line) =>
    /^COPY\s+(?:--\S+\s+)*assets\/?\s+(?:\.\/)?assets\/?$/i.test(line),
  );
  const copyHostIdx = buildStage.lines.findIndex((line) =>
    /^COPY\s+(?:--\S+\s+)*host-core\/?\s+(?:\.\/)?host-core\/?$/i.test(line),
  );
  const copyDesktopUiIdx = buildStage.lines.findIndex(line =>
    /^COPY\s+desktop\/web\/src\/?\s+(?:\.\/)?desktop\/web\/src\/?$/i.test(line),
  );
  const buildCenterWebIdx = buildStage.lines.findIndex((line) =>
    /^RUN\b/i.test(line) && /npm\s+run\s+--prefix\s+center-web\s+build\b/.test(line),
  );
  assert.notEqual(copyAssetsIdx, -1, 'Dockerfile build stage must copy assets/ for center-web publicDir');
  assert.notEqual(buildCenterWebIdx, -1, 'Dockerfile build stage must build center-web');
  assert.ok(copyAssetsIdx < buildCenterWebIdx, 'Dockerfile must copy assets/ before building center-web');
  assert.ok(copyHostIdx >= 0 && copyHostIdx < buildCenterWebIdx, 'Shared chat types require host-core/ before building center-web');

  assert.ok(copyDesktopUiIdx >= 0 && copyDesktopUiIdx < buildCenterWebIdx, 'Center Web reuses the desktop private chat pane');
  const runtimeStage = stages.at(-1);
  assert.ok(runtimeStage && runtimeStage !== buildStage, 'Dockerfile must define a separate runtime stage');

  const centerWebCopies = runtimeStage.lines.filter(
    (line) => /^COPY\b/i.test(line) && /(?:^|\s|\/)center-web(?:\/|\s|$)/.test(line),
  );
  assert.equal(centerWebCopies.length, 1, 'Dockerfile runtime stage must copy center-web exactly once');
  assert.match(
    centerWebCopies[0],
    /^COPY\s+(?:--\S+\s+)*\/app\/center-web\/dist\/?\s+(?:\.\/)?center-web\/dist\/?$/i,
    'Dockerfile runtime stage must copy only /app/center-web/dist/ (not full /app/center-web/)',
  );
});

test('center-web/package.json does not declare removed dead dependencies', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'center-web', 'package.json'), 'utf8'));
  const declared = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ]);
  const removedDeps = [
    '@rjsf/core',
    '@rjsf/utils',
    '@rjsf/validator-ajv8',
    '@radix-ui/react-switch',
    '@radix-ui/react-tabs',
  ];
  for (const dep of removedDeps) {
    assert.equal(declared.has(dep), false, `center-web/package.json must not declare unused dependency ${dep}`);
  }
});

test('Center Docker packaging omits bundled agy and keeps host bind-mount overlay in compose/release', () => {
  const dockerfile = readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.doesNotMatch(dockerfile, /\bINSTALL_AGY\b|\bAGY_VERSION\b|antigravity-public\/antigravity-cli/);
  assert.match(dockerfile, /center-docker-start\.sh/);
  assert.match(dockerfile, /\bPIBOT_AGY_BIN=\/usr\/local\/bin\/agy\b/);
  assert.match(dockerfile, /\bPIBOT_AGY_AUTO_UPDATE=false\b/);

  const compose = readFileSync(path.join(ROOT, 'compose.yaml'), 'utf8');
  assert.match(compose, /^\s+init:\s*true\s*$/m);
  assert.doesNotMatch(compose, /target:\s*\/usr\/local\/bin\/agy/);

  const hostAgyCompose = readFileSync(path.join(ROOT, 'compose.host-agy.yaml'), 'utf8');
  assert.match(hostAgyCompose, /^\s+PIBOT_AGY_BIN:\s*\/usr\/local\/bin\/agy\s*$/m);
  assert.match(
    hostAgyCompose,
    /source:\s*\/usr\/local\/bin\/agy[\s\S]*?target:\s*\/usr\/local\/bin\/agy[\s\S]*?read_only:\s*true[\s\S]*?create_host_path:\s*false/,
  );

  const releaseWorkflow = readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(releaseWorkflow, /cp compose\.yaml compose\.https\.yaml compose\.host-agy\.yaml Caddyfile center\.env\.example release-out\//);
});
