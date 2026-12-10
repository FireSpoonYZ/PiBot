// plugins/rtk/rewrite.js
// Pre-execution filter and rtk-oss v1.3.0 command rewriter.
// Only rewrites single, common human-readable commands before execution.
// Leaves pipelines, redirects, subshells, compound scripts, package script
// runners (`npm run`/`test`, `pnpm`, `bun`, `deno task`), `find`, `git show`,
// raw file/data commands, and machine-readable output flags (including after
// `--`) untouched; invokes the underlying shell once without post-error retry.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const REWRITE_TIMEOUT_MS = 2_000;
const REWRITE_MAX_BUFFER = 64 * 1024;

// Reject pipelines, redirections, command lists, subshells, multiline scripts,
// and shell expansions so chained or redirected outputs are never altered.
const UNSAFE_SHELL_SYNTAX_RE = /[\r\n\0|;&><`]/;
const SUBSTITUTION_RE = /\$\(/;

// Human-readable command families worth compacting via rtk-oss.
// Raw data/content readers (cat, head, tail, jq, curl, sed, awk, env, node,
// python, find, etc.) and script-runner managers (pnpm, bun) are intentionally
// excluded so exact content, traversal exit codes, and script outputs are preserved.
const SIMPLE_ALLOWLIST = new Set([
  'ls',
  'tree',
  'grep',
  'rg',
  'pytest',
  'ruff',
  'mypy',
  'tsc',
  'eslint',
  'prettier',
  'jest',
  'vitest',
  'playwright',
  'cargo',
  'go',
  'dotnet',
  'mvn',
  'gradlew',
  './gradlew',
  'docker',
  'kubectl',
  'gh',
  'glab',
  'deno',
]);

const GIT_HUMAN_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'branch',
  'stash',
  'worktree',
  'pull',
  'push',
  'fetch',
  'add',
  'commit',
  'checkout',
  'switch',
  'rebase',
  'merge',
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);

const NPM_HUMAN_SUBCOMMANDS = new Set(['install', 'ci', 'i']);
const NPX_HUMAN_TOOLS = new Set(['tsc', 'eslint', 'prettier', 'vitest', 'jest', 'playwright']);

// Flags indicating machine-readable, structured, exact-field, quiet, or help/version output.
const MACHINE_EXACT_FLAGS = new Set([
  '--json',
  '--jsonl',
  '--ndjson',
  '--porcelain',
  '--raw',
  '--numstat',
  '--name-only',
  '--name-status',
  '--oneline',
  '--short',
  '--null',
  '-z',
  '-0',
  '-print0',
  '--machine',
  '--csv',
  '--tsv',
  '--xml',
  '--junit',
  '--tap',
  '--vimgrep',
  '--files-with-matches',
  '--count',
  '--quiet',
  '-q',
  '--silent',
  '--help',
  '-h',
  '--version',
  '-V',
]);

const MACHINE_PREFIX_FLAGS = [
  '--json=',
  '--porcelain=',
  '--format=',
  '--pretty=',
  '--output=',
  '--output-format=',
  '--reporter=',
  '--template=',
  '--go-template=',
  '-o=',
];

const MACHINE_VALUE_FLAGS = new Set([
  '--format',
  '--pretty',
  '--output',
  '--output-format',
  '--reporter',
  '--template',
  '-o',
]);

/** Simple quote-aware argv splitter; returns null on unbalanced quotes or shell wrappers. */
export function splitSimpleCommand(command) {
  if (typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (!trimmed || UNSAFE_SHELL_SYNTAX_RE.test(trimmed) || SUBSTITUTION_RE.test(trimmed)) {
    return null;
  }
  const tokens = [];
  let current = '';
  let quote = null;
  let hasToken = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < trimmed.length) {
        current += trimmed[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < trimmed.length) {
      current += trimmed[++i];
      hasToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (quote !== null) return null;
  if (hasToken) tokens.push(current);
  return tokens.length > 0 ? tokens : null;
}

function hasMachineReadableFlags(tokens, baseCmd, subCmd) {
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (MACHINE_EXACT_FLAGS.has(tok) || MACHINE_VALUE_FLAGS.has(tok)) return true;
    if (MACHINE_PREFIX_FLAGS.some((prefix) => tok.startsWith(prefix))) return true;
    // `git status -s` / `-sb` is short machine-friendly output.
    if (baseCmd === 'git' && subCmd === 'status' && /^-[a-zA-Z]*s[a-zA-Z]*$/.test(tok)) {
      return true;
    }
    // `ls -1` or `ls -Q` is often used for line-by-line script parsing.
    if (baseCmd === 'ls' && (tok === '-1' || tok === '-Q')) {
      return true;
    }
    // `grep`/`rg` `-l` (files-with-matches) and `-c` (count) produce script-parsed lists/counts.
    if ((baseCmd === 'grep' || baseCmd === 'rg') && (tok === '-l' || tok === '-c')) {
      return true;
    }
  }
  return false;
}

function findGitSubcommand(tokens) {
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    return tok;
  }
  return null;
}

/**
 * Decide before invoking rtk whether a bash command is a safe, single,
 * human-readable command eligible for RTK rewriting.
 */
export function shouldAttemptRtkRewrite(command) {
  const tokens = splitSimpleCommand(command);
  if (!tokens) return false;

  const head = tokens[0];
  // Never rewrite leading env assignments, subshells, already-rtk commands, or paths with variables.
  if (
    !head ||
    head === 'rtk' ||
    head === 'rtk.exe' ||
    head.includes('=') ||
    head.startsWith('(') ||
    head.startsWith('{') ||
    head.startsWith('$')
  ) {
    return false;
  }

  if (head === 'git') {
    const sub = findGitSubcommand(tokens);
    if (!sub || !GIT_HUMAN_SUBCOMMANDS.has(sub)) return false;
    return !hasMachineReadableFlags(tokens, 'git', sub);
  }

  if (head === 'npm') {
    const sub = tokens[1];
    if (!sub || !NPM_HUMAN_SUBCOMMANDS.has(sub)) return false;
    return !hasMachineReadableFlags(tokens, 'npm', sub);
  }

  if (head === 'npx') {
    const sub = tokens[1];
    if (!sub || !NPX_HUMAN_TOOLS.has(sub)) return false;
    return !hasMachineReadableFlags(tokens, 'npx', sub);
  }

  if (head === 'deno' && tokens[1] === 'task') return false;

  if (!SIMPLE_ALLOWLIST.has(head)) return false;
  return !hasMachineReadableFlags(tokens, head, tokens[1] ?? null);
}

export function shellSingleQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

export function formatRtkShellPath(binaryPath, platform = process.platform) {
  const normalized = platform === 'win32' ? binaryPath.replace(/\\/g, '/') : binaryPath;
  return shellSingleQuote(normalized);
}

/**
 * Ask the bundled rtk-oss binary to rewrite `command` before execution.
 * Returns the concrete shell command invoking the bundled rtk binary, or `null`
 * when the command should execute unchanged.
 */
export async function rewriteCommandWithRtk(
  command,
  {
    binaryPath,
    platform = process.platform,
    execFileFn = execFileAsync,
    timeoutMs = REWRITE_TIMEOUT_MS,
    signal,
  } = {},
) {
  if (!binaryPath || typeof command !== 'string') return null;
  if (!shouldAttemptRtkRewrite(command)) return null;
  signal?.throwIfAborted?.();

  let stdout = '';
  try {
    const res = await execFileFn(binaryPath, ['rewrite', '--', command], {
      env: { ...process.env, RTK_TELEMETRY_DISABLED: '1', NO_COLOR: '1' },
      timeout: timeoutMs,
      maxBuffer: REWRITE_MAX_BUFFER,
      windowsHide: true,
      ...(signal ? { signal } : {}),
    });
    stdout = typeof res?.stdout === 'string' ? res.stdout : '';
  } catch (err) {
    if (signal?.aborted) throw err;
    // Upstream `rtk rewrite` returns exit code 3 when a rewrite succeeded but
    // no Claude Code permission rule auto-allowed it.
    if (err?.code === 3 && typeof err?.stdout === 'string') {
      stdout = err.stdout;
    } else {
      return null;
    }
  }

  const rewritten = stdout.trim();
  if (!rewritten || rewritten === command.trim() || /[\r\n\0]/.test(rewritten)) {
    return null;
  }
  if (!rewritten.startsWith('rtk ')) {
    return null;
  }

  const remainder = rewritten.slice(4).trim();
  if (!remainder) return null;

  return `RTK_TELEMETRY_DISABLED=1 NO_COLOR=1 ${formatRtkShellPath(binaryPath, platform)} ${remainder}`;
}
