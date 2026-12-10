# RTK Built-in Plugin (`e-launcher.rtk`)

Built-in Pi Durable plugin that wraps the existing `bash` tool via `host.sdk.wrapTool` and compresses verbose, human-readable CLI outputs using the pinned upstream `rtk-oss v1.3.0` binary (Apache-2.0).

## Platform Support

- **Supported**: Windows (`x64`) and Linux (`x64`, `arm64`, static musl).
- **Android**: Not supported (`platforms: ["windows", "linux"]`). Android requires native APK packaging and never falls back to a Linux binary.

## Behavior

- Enabled or disabled per Bot through the standard Center capability binding mechanism; when disabled, `bash` runs unwrapped.
- Only rewrites single, common human-readable commands (such as `git status`, `git log`, `git diff`, `ls`, `grep`, `rg`, `cargo`, `pytest`, `go`, `tsc`, `eslint`, `vitest`, `jest`, `docker`, `kubectl`, `gradlew`, `mvn`).
- Preserves raw commands unchanged for:
  - Code Mode / nested programmatic calls (`task.input.kind === 'nested'`)
  - Pipelines, redirections, command chains, subshells, and multiline scripts
  - Machine-readable flags (`--json`, `--porcelain`, `--format`, `--name-only`, `-o`, etc.)
  - Raw content readers (`cat`, `head`, `tail`, `jq`, `curl`, `sed`, `awk`, `node`, `python`, etc.)
  - Package manager script runners (`npm run`, `npm test`, `pnpm`, `bun`, `deno task`), `find`, and `git show`
- Rewrite decisions happen before execution; the plugin invokes the underlying `bash` tool only once (no fallback retry on failure), preserving original errors, exit codes, and abort cancellation.
