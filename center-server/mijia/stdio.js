import { accessSync, constants, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const python = process.env.PIBOT_MIJIA_PYTHON || '/opt/pibot-mijia/bin/python';

export function installed() {
  try {
    accessSync(python, constants.X_OK);
    return isAbsolute(python);
  } catch { return false; }
}

// The upstream adapter owns its HOME, including its auth, QR, logs and spec cache.
// Never run in the operator's home, follow paths from MCP, or forward stderr.
export async function startSession(auth) {
  const root = process.platform === 'linux' && existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
  const home = await mkdtemp(join(root, 'pibot-mijia-'));
  const dir = join(home, '.miot-mcp');
  const file = join(dir, 'auth_data.json');
  const client = new Client({ name: 'pibot-mijia', version: '1' });
  const transport = new StdioClientTransport({
    command: python,
    args: ['-I', '-u', '-X', 'utf8', '-c', 'import os,logging,runpy; os.umask(0o077); logging.disable(logging.CRITICAL); runpy.run_module("mcp_server.mcp_server",run_name="__main__")'],
    cwd: home, stderr: 'ignore', maxBufferSize: 8 * 1024 * 1024,
    env: { HOME: home, USERPROFILE: home, MIJIA_QR_OPEN_MODE: 'none', MIJIA_LOG_LEVEL: 'CRITICAL' },
  });
  async function close() {
    try { await transport.close(); }
    finally { await rm(home, { recursive: true, force: true, maxRetries: 3 }); }
  }
  try {
    await mkdir(dir, { mode: 0o700 });
    if (auth) await writeFile(file, JSON.stringify(auth), { mode: 0o600 });
    await client.connect(transport, { timeout: 10000 });
    return {
      close,
      async auth() {
        const data = await readFile(file, 'utf8');
        if (data.length > 65536) throw new Error('Invalid Mijia session');
        return JSON.parse(data);
      },
      async qr() {
        const image = await readFile(join(dir, 'qr.png'));
        if (image.length > 131072 || image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('Invalid Mijia QR');
        return `data:image/png;base64,${image.toString('base64')}`;
      },
      async call(name, args = {}) {
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 15000 });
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
    await close();
    throw error;
  }
}
