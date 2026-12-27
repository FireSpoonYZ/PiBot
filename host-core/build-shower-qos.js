// Build the same RustDesk controller for desktop Node and Node Mobile.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Bundled brokers have no source tree alongside the executable.
export function rustdeskProtoDefine() {
  const schema = readFileSync(new URL('./third-party/rustdesk/message.proto', import.meta.url), 'utf8');
  return { 'import.meta.rustdeskProto': JSON.stringify(schema) };
}

export function buildShowerQos() {
  const root = import.meta.dirname;
  const output = path.join(root, 'build', 'rustdesk-qos.wasm');
  mkdirSync(path.dirname(output), { recursive: true });
  execFileSync('rustc', [
    '--edition=2021', '--crate-type=cdylib', '--target=wasm32-unknown-unknown',
    '-Copt-level=s', '-Cpanic=abort', '-Cstrip=symbols',
    'third-party/rustdesk/lib.rs', '-o', output,
  ], { cwd: root, stdio: 'inherit' });
  return output;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) buildShowerQos();
