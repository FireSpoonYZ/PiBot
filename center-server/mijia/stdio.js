import { accessSync, constants, existsSync, lstatSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const DEFAULT_PACKAGE_PYTHON = '/opt/pibot-mijia/bin/python';
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SOURCE_VENV_DIR = join(REPO_ROOT, 'build', 'mijia-venv');
const SOURCE_VENV_PYTHON = process.platform === 'win32'
  ? join(SOURCE_VENV_DIR, 'Scripts', 'python.exe')
  : join(SOURCE_VENV_DIR, 'bin', 'python');
const INSTALLING_MAX_AGE_MS = 15 * 60 * 1000;
const DISABLED_VALUES = new Set(['false', '0', 'no', 'off']);
const LAUNCHER = 'import importlib.util,logging,os,runpy,sys; os.umask(0o077); logging.disable(logging.CRITICAL); '
  + '(open(os.path.join(os.environ["HOME"],".mijia-missing"),"w").close(),sys.exit(1)) '
  + 'if any(importlib.util.find_spec(m) is None for m in ("mcp","mijiaAPI","mcp_server")) '
  + 'else runpy.run_module("mcp_server.mcp_server",run_name="__main__")';

const coded = code => Object.assign(new Error(code), { code });

function executable(file) {
  if (typeof file !== 'string' || !file || !isAbsolute(file)) return false;
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch { return false; }
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM indicates the installer process is alive under another user (e.g. DEB postinst).
    return error?.code === 'EPERM';
  }
}

function isInstalling(venvDir) {
  const marker = join(venvDir, '.installing');
  try {
    const info = lstatSync(marker);
    if (!info.isFile() || info.size > 64) return false;
    const age = Date.now() - info.mtimeMs;
    if (age < -60_000 || age > INSTALLING_MAX_AGE_MS) return false;
    const raw = readFileSync(marker, 'utf8').trim();
    if (!/^\d{1,10}$/.test(raw)) return false;
    return pidAlive(Number(raw));
  } catch { return false; }
}

export function runtimeState(env = process.env) {
  const explicit = typeof env.PIBOT_MIJIA_PYTHON === 'string' ? env.PIBOT_MIJIA_PYTHON.trim() : '';
  const installFlag = typeof env.PIBOT_MIJIA_INSTALL === 'string' ? env.PIBOT_MIJIA_INSTALL.trim().toLowerCase() : '';
  const disabled = DISABLED_VALUES.has(installFlag);
  if (explicit) {
    if (!disabled && isAbsolute(explicit) && isInstalling(dirname(dirname(explicit)))) {
      return { state: 'installing', python: null };
    }
    if (executable(explicit)) return { state: 'ready', python: explicit };
    return { state: 'not_installed', python: null };
  }
  if (disabled) return { state: 'not_installed', python: null };

  // Package path takes priority over static source-tree venv; never inspect process.cwd().
  if (process.platform !== 'win32') {
    if (isInstalling('/opt/pibot-mijia')) return { state: 'installing', python: null };
    if (executable(DEFAULT_PACKAGE_PYTHON)) return { state: 'ready', python: DEFAULT_PACKAGE_PYTHON };
  }
  if (isInstalling(SOURCE_VENV_DIR)) return { state: 'installing', python: null };
  if (executable(SOURCE_VENV_PYTHON)) return { state: 'ready', python: SOURCE_VENV_PYTHON };
  return { state: 'not_installed', python: null };
}

export function installed() {
  return runtimeState().state === 'ready';
}

async function wipeFile(path) {
  if (!existsSync(path)) return;
  try { await writeFile(path, '', { mode: 0o600 }); } catch {}
  try { await unlink(path); } catch {}
}

// The upstream adapter owns its HOME, including its auth, QR, logs and spec cache.
// Never run in the operator's home, follow paths from MCP, or forward stderr.
export async function startSession(auth) {
  const runtime = runtimeState();
  if (runtime.state !== 'ready' || !runtime.python) throw coded('MIJIA_NOT_INSTALLED');
  const root = process.platform === 'linux' && existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
  let home;
  try {
    home = await mkdtemp(join(root, 'pibot-mijia-'));
  } catch {
    throw coded('MIJIA_START_FAILED');
  }
  const dir = join(home, '.miot-mcp');
  const file = join(dir, 'auth_data.json');
  const backupFile = join(dir, 'auth_data.backup.json');
  const tmpFile = join(dir, 'auth_data.tmp');
  const qrFile = join(dir, 'qr.png');
  const qrHtmlFile = join(dir, 'qr.html');
  const missingMarker = join(home, '.mijia-missing');
  const client = new Client({ name: 'pibot-mijia', version: '1' });
  const transport = new StdioClientTransport({
    command: runtime.python,
    args: ['-I', '-u', '-X', 'utf8', '-c', LAUNCHER],
    cwd: home, stderr: 'ignore', maxBufferSize: 8 * 1024 * 1024,
    env: { HOME: home, USERPROFILE: home, MIJIA_QR_OPEN_MODE: 'none', MIJIA_LOG_LEVEL: 'CRITICAL' },
  });
  let closed = false;
  let closing;
  let spawnError;
  let connected = false;

  function close() {
    closed = true;
    if (!closing) {
      closing = (async () => {
        try { await transport.close(); } catch {}
        // Wipe auth backups and qr.html (contains plaintext loginurl) before removing temp HOME.
        await Promise.all([wipeFile(file), wipeFile(backupFile), wipeFile(tmpFile), wipeFile(qrFile), wipeFile(qrHtmlFile)]);
        await rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      })();
    }
    return closing;
  }

  client.onerror = error => {
    if (!spawnError) spawnError = error;
  };
  client.onclose = () => {
    closed = true;
    if (connected) void close();
  };

  try {
    await mkdir(dir, { mode: 0o700 });
    if (auth) await writeFile(file, JSON.stringify(auth), { mode: 0o600 });
    await client.connect(transport, { timeout: 10000 });
    connected = true;
    return {
      get alive() { return !closed; },
      close,
      async clearQr() {
        await Promise.all([wipeFile(qrFile), wipeFile(qrHtmlFile)]);
      },
      async auth() {
        const data = await readFile(file, 'utf8');
        if (data.length > 65536) throw new Error('Invalid Mijia session');
        return JSON.parse(data);
      },
      async qr() {
        const image = await readFile(qrFile);
        await wipeFile(qrHtmlFile);
        if (image.length > 131072 || image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('Invalid Mijia QR');
        return `data:image/png;base64,${image.toString('base64')}`;
      },
      async call(name, args = {}) {
        if (closed) throw coded('MIJIA_UNAVAILABLE');
        let result;
        try {
          result = await client.callTool({ name, arguments: args }, undefined, { timeout: 15000 });
        } catch (error) {
          await close();
          throw error;
        }
        const data = result.structuredContent;
        // miot-mcp reports a background QR wait as an error, not a successful login.
        if (result.isError || data?.success !== true) {
          if (['prepare_login', 'reconnect_service'].includes(name) && data?.service?.qr?.login_state === 'pending') return data;
          throw new Error('Mijia call failed');
        }
        return data;
      },
    };
  } catch (error) {
    const missing = error?.code === 'ENOENT' || spawnError?.code === 'ENOENT' || existsSync(missingMarker);
    await close();
    throw coded(missing ? 'MIJIA_NOT_INSTALLED' : 'MIJIA_START_FAILED');
  }
}
