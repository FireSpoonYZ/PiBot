// plugins/rtk/entry.js
// Native Pi Durable plugin: wraps the existing `bash` tool via `host.sdk.wrapTool`
// to compress common human-readable command outputs using the bundled rtk-oss v1.3.0
// binary. Programmatic/Code Mode nested calls, pipelines, machine-readable outputs,
// and unrewritable commands execute once with the original command untouched.

import { resolveBundledRtkBinary } from './binary.js';
import { rewriteCommandWithRtk } from './rewrite.js';

async function isProgrammaticCall(api, context) {
  if (typeof api?.getTask === 'function' && api?.taskId !== undefined) {
    try {
      const task = await api.getTask(api.taskId, context);
      if (task?.input?.kind === 'nested') return true;
    } catch (err) {
      if (context?.abortSignal?.aborted) throw err;
      // If task metadata cannot be read, fall back to callId check below.
    }
  }
  return typeof api?.callId === 'string' && api.callId.includes('/');
}

export function createPlugin({ installationId, packageRoot, dataDir, host }) {
  const bots = new Set();
  let binaryPath = null;
  let binaryResolved = false;

  const getBinaryPath = () => {
    if (!binaryResolved) {
      binaryPath = resolveBundledRtkBinary(packageRoot, { dataDir });
      binaryResolved = true;
    }
    return binaryPath;
  };

  return {
    async forBot({ botId }) {
      let active = false;
      let closed = false;

      const bashWrap = host.sdk.wrapTool({ name: 'bash' }, (original) => ({
        ...original,
        async execute(args, api, context) {
          context?.abortSignal?.throwIfAborted?.();
          const rtkBin = getBinaryPath();
          if (!active || closed || !rtkBin || typeof args?.command !== 'string') {
            return original.execute(args, api, context);
          }

          if (await isProgrammaticCall(api, context)) {
            return original.execute(args, api, context);
          }

          const rewritten = await rewriteCommandWithRtk(args.command, {
            binaryPath: rtkBin,
            signal: context?.abortSignal,
          });
          context?.abortSignal?.throwIfAborted?.();

          if (!rewritten) {
            return original.execute(args, api, context);
          }
          return original.execute({ ...args, command: rewritten }, api, context);
        },
      }));

      const bot = {
        durableContributions: { wraps: [bashWrap] },
        async prepare() {
          getBinaryPath();
        },
        async activate() {
          if (closed) {
            throw Object.assign(new Error('RTK plugin is closed.'), { code: 'EXTENSION_DISABLED' });
          }
          host.assertCapabilityAllowed(botId, installationId);
          active = true;
        },
        async quiesce() {
          active = false;
        },
        async close() {
          closed = true;
          active = false;
          bots.delete(bot);
        },
      };

      bots.add(bot);
      return bot;
    },

    async close() {
      await Promise.all([...bots].map((bot) => bot.close()));
    },
  };
}
