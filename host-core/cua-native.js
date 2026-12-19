import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveCuaDriverPath } from './cua-driver.js';
import { CuaMcpClient } from './cua-mcp.js';
import { messageError } from './message-protocol.js';

const SESSION_ENV = new Set([
  'DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'AT_SPI_BUS_ADDRESS',
  'DESKTOP_SESSION', 'SWAYSOCK', 'HYPRLAND_INSTANCE_SIGNATURE', 'NIRI_SOCKET',
  'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_DESKTOP', 'XDG_SESSION_ID',
]);

// Pass the interactive session and CUA policy, not Host credentials or approval overrides.
const DESKTOP_ENV = new Set([
  ...SESSION_ENV,
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TMP', 'TEMP',
  'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'USERNAME', 'USERDOMAIN',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES',
  'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PUBLIC', 'SESSIONNAME', 'COMPUTERNAME',
  'CUA_DRIVER_POLICY_FILE', 'CUA_DRIVER_MANAGED_POLICY_FILE', 'CUA_DRIVER_DISABLE_UNRESTRICTED',
  'CUA_DRIVER_CAPABILITY_MANIFEST_FILE', 'CUA_DRIVER_SESSION_POLICY_FILE', 'CUA_DRIVER_PERMISSION_MODE',
]);

// A lingering user service may have started before login. Read that user's
// systemd environment as data, never as shell commands or an inferred DISPLAY.
async function readUserSession(env, signal) {
  const { stdout } = await promisify(execFile)('/usr/bin/busctl', [
    '--user', '--json=short', 'get-property', 'org.freedesktop.systemd1',
    '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager', 'Environment',
  ], { env, signal, timeout: 3000, maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout).data;
}

export async function nativeCuaEnvironment({
  source = process.env, platform = process.platform, readSession = readUserSession, signal,
} = {}) {
  const env = { DO_NOT_TRACK: '1' };
  for (const [key, value] of Object.entries(source)) {
    if (DESKTOP_ENV.has(key.toUpperCase()) || key.startsWith('LC_')) env[key] = value;
  }
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    if (source.INVOCATION_ID) {
      try {
        for (const item of await readSession(env, signal)) {
          const index = item.indexOf('=');
          const key = item.slice(0, index);
          if (index > 0 && SESSION_ENV.has(key)) env[key] = item.slice(index + 1);
        }
      } catch {
        // Never include manager environment or subprocess output in errors.
        if (signal?.aborted) throw messageError('CANCELLED', 'CUA cancelled before dispatch');
        throw messageError('CONTROL_UNAVAILABLE', 'Cannot read the Linux user graphical session');
      }
    }
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
      throw messageError('CONTROL_UNAVAILABLE', 'No graphical session for Native Computer Use; log in on the Host');
    }
  }
  if (env.WAYLAND_DISPLAY) env.CUA_DRIVER_RS_ENABLE_WAYLAND = '1';
  return env;
}

async function desktopDriver(signal) {
  return new CuaMcpClient({
    command: resolveCuaDriverPath(),
    args: ['mcp', '--direct'],
    env: await nativeCuaEnvironment({ signal }),
    // Applications opened on the user's desktop must outlive the driver.
    ownProcessGroup: false,
  });
}

// Keep capture handles local to one Bot. No shared desktop queue or automatic retry.
export function createNativeCua(createClient = desktopDriver) {
  const sessions = new Map();
  let closed = false;

  async function release(botId) {
    const entry = sessions.get(botId);
    if (!entry) return;
    if (entry.client) await entry.client.close();
    if (sessions.get(botId) === entry) sessions.delete(botId);
  }

  async function start(botId, entry, signal) {
    const client = await createClient(signal);
    if (sessions.get(botId) !== entry) throw messageError('CANCELLED', 'CUA session released before startup');
    entry.client = client;
    client.onClose = () => {
      if (sessions.get(botId) === entry) sessions.delete(botId);
    };
    await client.connect({ signal });
  }

  async function call(botId, request, { signal } = {}) {
    if (closed) throw messageError('CONTROL_UNAVAILABLE', 'Native Computer Use is closed');
    if (signal?.aborted) throw messageError('CANCELLED', 'CUA cancelled before dispatch');
    let entry = sessions.get(botId);
    if (!entry) {
      entry = {};
      sessions.set(botId, entry);
      entry.ready = start(botId, entry, signal);
    }
    try {
      await entry.ready;
      return await entry.client.call(request, { signal });
    } catch (error) {
      // A transport failure can leave input in flight; never replay the request.
      if (sessions.get(botId) === entry) await release(botId);
      throw error;
    }
  }

  async function close() {
    closed = true;
    await Promise.all([...sessions.keys()].map(release));
  }

  return { call, release, close };
}
