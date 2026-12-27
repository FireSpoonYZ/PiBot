#!/usr/bin/env node
// scripts/install-mijia.mjs — install/upgrade the pinned Mi Home stdio runtime in an
// isolated virtualenv (wheel-only, bounded timeouts, idempotent, never touches manual dirs or CENTER_DATA_ROOT).
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync, chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_TARGET = fileURLToPath(new URL('../build/mijia-venv', import.meta.url));
const DEFAULT_REQUIREMENTS = fileURLToPath(new URL('../center-server/mijia/requirements.txt', import.meta.url));
const DISABLED = new Set(['false', '0', 'no', 'off']);
const LOCK_FILE = '.installing';
const MANAGED_FILE = '.pibot-managed';
const IMPORT_CHECK = 'import mcp, mijiaAPI, mcp_server.mcp_server';

function parseArgs(argv) {
  let target = DEFAULT_TARGET;
  let requirements = DEFAULT_REQUIREMENTS;
  let background = false;
  let locked = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--background') background = true;
    else if (arg === '--locked') locked = true;
    else if (arg === '--target' && i + 1 < argv.length) target = path.resolve(argv[++i]);
    else if (arg === '--requirements' && i + 1 < argv.length) requirements = path.resolve(argv[++i]);
    else if (arg === '-h' || arg === '--help') {
      process.stdout.write('Usage: node scripts/install-mijia.mjs [--target <dir>] [--requirements <file>] [--background]\n');
      process.exit(0);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return { target, requirements, background, locked };
}

const isDisabled = v => typeof v === 'string' && DISABLED.has(v.trim().toLowerCase());
const isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0;
const dirMode = () => (isRoot() ? 0o755 : 0o700);
const pythonPath = dir => (process.platform === 'win32' ? path.join(dir, 'Scripts', 'python.exe') : path.join(dir, 'bin', 'python'));
const retryCmd = target => `${process.execPath} ${SCRIPT_PATH} --target ${target}`;

function isExecutable(file) {
  try { accessSync(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK); return true; }
  catch { return false; }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (err) { if (err?.code !== 'EPERM') return false; }
  if (process.platform === 'linux') {
    try { if (/\)\s+Z\s/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'))) return false; } catch {}
  }
  return true;
}

function isActiveLock(lockPath) {
  try {
    const st = lstatSync(lockPath);
    if (!st.isFile() || Date.now() - st.mtimeMs > 15 * 60 * 1000) return false;
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (!raw) return Date.now() - st.mtimeMs < 5000;
    return /^\d+$/.test(raw) && isPidAlive(Number(raw));
  } catch { return false; }
}

function acquireLock(lockPath, pid = null) {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      if (pid !== null) { writeSync(fd, `${pid}\n`); closeSync(fd); return true; }
      return fd;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (isActiveLock(lockPath)) return null;
      try { unlinkSync(lockPath); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
    }
  }
  return null;
}

function releaseOwnLock(lockPath) {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (!raw || raw === String(process.pid)) unlinkSync(lockPath);
  } catch {}
}

function isManagedMarker(file) {
  try { const st = lstatSync(file); return st.isFile() && !st.isSymbolicLink(); }
  catch { return false; }
}

function writeManagedMarker(target, reqHash = null) {
  const marker = path.join(target, MANAGED_FILE);
  try {
    const st = lstatSync(marker);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error(`Refusing to overwrite non-regular marker at ${marker}`);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(marker, flags, isRoot() ? 0o644 : 0o600);
  try {
    writeSync(fd, reqHash ? `pibot-mijia\nsha256:${reqHash}\n` : 'pibot-mijia\n');
  } finally { closeSync(fd); }
}

function isStampedReady(target, reqHash) {
  const marker = path.join(target, MANAGED_FILE);
  if (!isManagedMarker(marker)) return false;
  try { return readFileSync(marker, 'utf8').includes(`sha256:${reqHash}`); }
  catch { return false; }
}

function inspectTarget(target) {
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink()) return { kind: 'symlink' };
    if (!st.isDirectory()) return { kind: 'not_dir' };
    const entries = readdirSync(target);
    const managed = isManagedMarker(path.join(target, MANAGED_FILE));
    const empty = entries.every(name => name === LOCK_FILE || name === MANAGED_FILE);
    return { kind: 'dir', managed, empty };
  } catch (err) {
    if (err?.code === 'ENOENT') return { kind: 'missing' };
    throw err;
  }
}

function cleanManaged(target) {
  if (!isManagedMarker(path.join(target, MANAGED_FILE))) return;
  for (const name of readdirSync(target)) {
    if (name === LOCK_FILE || name === MANAGED_FILE) continue;
    rmSync(path.join(target, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function isolatedEnv() {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'pibot-mijia-setup-'));
  if (process.platform !== 'win32') chmodSync(scratch, 0o700);
  mkdirSync(path.join(scratch, '.miot-mcp'), { recursive: true, mode: 0o700 });
  return {
    scratch,
    env: {
      ...process.env,
      HOME: scratch, USERPROFILE: scratch, TMPDIR: scratch, TEMP: scratch, TMP: scratch,
      XDG_CACHE_HOME: path.join(scratch, 'cache'), XDG_CONFIG_HOME: path.join(scratch, 'config'),
      PIP_NO_CACHE_DIR: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1',
      PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1',
      MIJIA_QR_OPEN_MODE: 'none', MIJIA_LOG_LEVEL: 'CRITICAL',
    },
  };
}

// On Windows, restrict pip's PATH to the active interpreter and system dirs so PATH shims
// (e.g. mise/rustc) do not hang pip's user-agent probe under the isolated USERPROFILE.
function pipEnv(baseEnv, workPython, baseDir) {
  if (process.platform !== 'win32') return baseEnv;
  const env = {};
  let sysRoot = '';
  for (const [k, v] of Object.entries(baseEnv)) {
    const upper = k.toUpperCase();
    if (upper === 'PATH') continue;
    if ((upper === 'SYSTEMROOT' || upper === 'WINDIR') && !sysRoot && v) sysRoot = v;
    env[k] = v;
  }
  const root = sysRoot || 'C:\\Windows';
  const dirs = [
    path.dirname(workPython),
    baseDir,
    path.join(root, 'System32'),
    root,
    path.join(root, 'System32', 'Wbem'),
  ].filter(Boolean);
  env.PATH = Array.from(new Set(dirs)).join(path.delimiter);
  return env;
}

function findBasePython(env) {
  const list = process.platform === 'win32'
    ? [['python'], ['python3'], ['py', '-3']]
    : [['python3'], ['python3.12'], ['python3.11'], ['python3.13'], ['python3.10']];
  const probe = 'import os, sys, venv, ensurepip; (3, 10) <= sys.version_info < (4, 0) or sys.exit(1); print(os.path.realpath(sys.executable))';
  for (const [cmd, ...prefix] of list) {
    try {
      const out = execFileSync(cmd, [...prefix, '-c', probe], {
        env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, windowsHide: true,
      }).trim();
      return { cmd, prefix, dir: out ? path.dirname(out) : null };
    } catch {}
  }
  throw new Error('Python 3.10+ with venv/ensurepip not found (on Debian/Ubuntu install python3-venv)');
}

function runCmd(cmd, args, { env, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Installation aborted')); return; }
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let tail = '';
    const append = buf => { tail = (tail + buf.toString('utf8')).slice(-4096); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    let timedOut = false;
    let killTimer;
    const stop = () => {
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 5000);
      killTimer.unref();
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    timer.unref();
    signal?.addEventListener('abort', stop, { once: true });
    const done = () => { clearTimeout(timer); if (killTimer) clearTimeout(killTimer); signal?.removeEventListener('abort', stop); };
    child.once('error', err => { done(); reject(err); });
    child.once('close', (code, sig) => {
      done();
      if (code === 0) { resolve(); return; }
      const detail = tail.trim().split(/\r?\n/).slice(-6).join(' | ');
      const reason = timedOut ? `timed out after ${Math.round(timeoutMs / 1000)}s` : signal?.aborted ? 'interrupted' : sig ? `killed by ${sig}` : `exited with code ${code}`;
      reject(new Error(detail ? `${reason}: ${detail}` : reason));
    });
  });
}

function verifyImports(python, env) {
  try { execFileSync(python, ['-I', '-c', IMPORT_CHECK], { env, stdio: 'ignore', timeout: 20_000, windowsHide: true }); return true; }
  catch { return false; }
}

function hideUntilReady(target) {
  const finalPy = pythonPath(target);
  if (process.platform === 'win32') {
    const staged = path.join(path.dirname(finalPy), `.python.${process.pid}.exe`);
    renameSync(finalPy, staged);
    return { workPython: staged, publish: () => renameSync(staged, finalPy) };
  }
  const binDir = path.join(target, 'bin');
  const names = readdirSync(binDir);
  const base = names.includes('python3') ? 'python3' : names.find(n => /^python3\.\d+$/.test(n));
  if (!base) return { workPython: finalPy, publish: () => {} };
  try { unlinkSync(finalPy); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
  return {
    workPython: path.join(binDir, base),
    publish() {
      const tmp = path.join(binDir, `.python.${process.pid}.tmp`);
      rmSync(tmp, { force: true });
      symlinkSync(base, tmp);
      renameSync(tmp, finalPy);
    },
  };
}

async function main() {
  const { target, requirements, background, locked } = parseArgs(process.argv.slice(2));
  const finalPy = pythonPath(target);
  const lockPath = path.join(target, LOCK_FILE);
  const log = msg => (locked ? process.stderr : process.stdout).write(`${msg}\n`);

  if (process.env.PIBOT_MIJIA_PYTHON?.trim()) {
    if (!background && !locked) log('[mijia] Skipping install: PIBOT_MIJIA_PYTHON is set.');
    if (locked) releaseOwnLock(lockPath);
    return;
  }
  if (isDisabled(process.env.PIBOT_MIJIA_INSTALL)) {
    if (!background && !locked) log('[mijia] Skipping install: disabled by PIBOT_MIJIA_INSTALL.');
    if (locked) releaseOwnLock(lockPath);
    return;
  }

  const reqExists = existsSync(requirements) && lstatSync(requirements).isFile();
  if (background) {
    if (!reqExists) { process.stderr.write(`[mijia] Skipping auto-install: requirements not found at ${requirements}\n`); return; }
    const reqHash = createHash('sha256').update(readFileSync(requirements)).digest('hex');
    const state = inspectTarget(target);
    if (state.kind === 'symlink' || state.kind === 'not_dir') return;
    if (state.kind === 'dir' && !state.managed && (!state.empty || isExecutable(finalPy))) return;
    if (state.kind === 'dir' && state.managed && isExecutable(finalPy) && isStampedReady(target, reqHash)) return;
    try {
      if (state.kind === 'missing') {
        mkdirSync(target, { recursive: true, mode: dirMode() });
        if (process.platform !== 'win32') chmodSync(target, dirMode());
      }
      const fd = acquireLock(lockPath);
      if (fd === null) return;
      try {
        writeManagedMarker(target);
        const child = spawn(process.execPath, [SCRIPT_PATH, '--target', target, '--requirements', requirements, '--locked'], {
          detached: true, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true,
        });
        if (!child.pid) throw new Error('Failed to spawn background installer');
        writeSync(fd, `${child.pid}\n`);
        closeSync(fd);
        child.unref();
      } catch (err) {
        try { closeSync(fd); } catch {}
        try { unlinkSync(lockPath); } catch {}
        throw err;
      }
    } catch (err) {
      process.stderr.write(`[mijia] Background install failed to start: ${err?.message || err}\n[mijia] Retry: ${retryCmd(target)}\n`);
    }
    return;
  }

  let ownsLock = locked;
  let scratch = null;
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    if (!reqExists) throw new Error(`Requirements file not found: ${requirements}`);
    const reqHash = createHash('sha256').update(readFileSync(requirements)).digest('hex');
    const state = inspectTarget(target);
    if (state.kind === 'symlink' || state.kind === 'not_dir') throw new Error(`Target is not a regular directory: ${target}`);

    const iso = isolatedEnv();
    scratch = iso.scratch;

    if (state.kind === 'dir' && isExecutable(finalPy)) {
      if (state.managed) {
        if (isStampedReady(target, reqHash) && verifyImports(finalPy, iso.env)) {
          log(`[mijia] Mi Home runtime ready at ${finalPy}`);
          return;
        }
      } else {
        if (verifyImports(finalPy, iso.env)) {
          log(`[mijia] Mi Home runtime ready at ${finalPy}`);
          return;
        }
        throw new Error(`Existing Python at ${finalPy} is missing Mi Home packages and ${target} is not PiBot-managed.`);
      }
    } else if (state.kind === 'dir' && !state.empty && !state.managed) {
      throw new Error(`Directory ${target} is non-empty and not PiBot-managed.`);
    }

    if (state.kind === 'missing') {
      mkdirSync(target, { recursive: true, mode: dirMode() });
      if (process.platform !== 'win32') chmodSync(target, dirMode());
    }
    if (!ownsLock) {
      if (!acquireLock(lockPath, process.pid)) { log(`[mijia] Installation already in progress for ${target}.`); return; }
      ownsLock = true;
    } else {
      writeFileSync(lockPath, `${process.pid}\n`, { encoding: 'utf8', mode: 0o600 });
    }

    // Clear ready stamp before wiping so SIGKILL at any point triggers recovery on next start.
    writeManagedMarker(target);
    cleanManaged(target);

    const base = findBasePython(iso.env);
    log(`[mijia] Installing pinned Mi Home runtime into ${target} ...`);
    await runCmd(base.cmd, [...base.prefix, '-m', 'venv', target], { env: iso.env, timeoutMs: 60_000, signal: abort.signal });
    const { workPython, publish } = hideUntilReady(target);
    await runCmd(
      workPython,
      ['-m', 'pip', 'install', '--no-cache-dir', '--disable-pip-version-check', '--only-binary=:all:', '--timeout', '20', '--retries', '2', '--no-input', '-r', requirements],
      { env: pipEnv(iso.env, workPython, base.dir), timeoutMs: 240_000, signal: abort.signal },
    );
    await runCmd(workPython, ['-I', '-c', IMPORT_CHECK], { env: iso.env, timeoutMs: 20_000, signal: abort.signal });
    publish();
    writeManagedMarker(target, reqHash);
    if (process.platform !== 'win32') { try { chmodSync(target, dirMode()); } catch {} }
    log(`[mijia] Mi Home runtime installed and verified at ${finalPy}`);
  } catch (err) {
    if (ownsLock) { try { cleanManaged(target); } catch {} }
    process.stderr.write(
      `[mijia] Failed to install Mi Home runtime into ${target}: ${err?.message || err}\n`
      + `[mijia] Retry: ${retryCmd(target)} (or set PIBOT_MIJIA_INSTALL=false to disable)\n`,
    );
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (ownsLock) releaseOwnLock(lockPath);
  }
}

await main();
