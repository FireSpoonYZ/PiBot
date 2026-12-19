import { DesktopRemoteError } from '../../web/src/connection/remoteError.ts';

const MAX_ID_BYTES = 256;
const UTF8_ENCODER = new TextEncoder();

export function utf8Bytes(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

// Unicode mode matches lone surrogates, not valid pairs.
export function isWellFormedString(value: string): boolean {
  return !/[\uD800-\uDFFF]/u.test(value);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function invalidArg(message: string): DesktopRemoteError {
  return new DesktopRemoteError({ code: 'INVALID_ARGUMENT', message, outcome: 'not-sent' });
}

export function rejectUnknownFields(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw invalidArg(`${label} has unknown field: ${key}`);
    }
  }
}

export function isValidId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    isWellFormedString(value) &&
    value.trim() !== '' &&
    utf8Bytes(value) <= MAX_ID_BYTES
  );
}

export function assertId(value: unknown, name: string): string {
  if (!isValidId(value)) {
    throw invalidArg(`${name} must be a well-formed non-blank string of at most ${MAX_ID_BYTES} UTF-8 bytes`);
  }
  return value;
}
