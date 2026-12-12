/**
 * Reads what the user pasted into the "pairing code" box. Shared by the desktop client and the
 * Android UI, so both react to a paste in exactly the same way.
 *
 * The wire format belongs to the center (`center-server/pairing.js`):
 *   "pibot1." + base64url(JSON { u: centerOrigin, c: oneTimeSecret, a?: caPem })
 *
 * This is only a front-door check so the UI can react at once (and show which center the
 * code points at): it must not accept anything the native layer would refuse, because a valid
 * paste starts pairing by itself. The authoritative decode happens natively (`pairing_code.rs`
 * and `host_service.rs` on desktop, `PairingCode.java` on Android), and the secret and
 * certificate never enter frontend state beyond the pasted text itself.
 */

export const PAIRING_CODE_PREFIX = 'pibot1.';
export const QR_LOGIN_PREFIX = 'pibotlogin1.';

export function pairingCodeError(code: string, t: (zh: string, en: string) => string): string | undefined {
  switch (code) {
    case 'NOT_A_PAIRING_CODE':
      return t('这不是配对码。请在中心管理的「设备 → 配对设备」获取', 'That is not a pairing code. Get one from “Pair Device” on the center’s Devices page.');
    case 'INVALID_PAIRING_CODE':
      return t('配对码不完整或已损坏，请重新复制完整的配对码', 'The pairing code is incomplete or damaged. Copy the whole code again.');
    case 'UNSUPPORTED_PAIRING_CODE':
      return t('配对码版本较新，请先更新 PiBot', 'This pairing code comes from a newer center. Update PiBot first.');
    case 'PAIRING_CODE_INVALID':
      return t('配对码无效，请在中心重新生成', 'The pairing code is not valid. Generate a new one on the center.');
    case 'PAIRING_CODE_USED':
      return t('配对码已被使用，请在中心重新生成', 'The pairing code has already been used. Generate a new one on the center.');
    case 'PAIRING_CODE_EXPIRED':
      return t('配对码已过期（10 分钟有效），请在中心重新生成', 'The pairing code has expired (it is valid for 10 minutes). Generate a new one on the center.');
    case 'PAIRING_CODE_REVOKED':
      return t('配对码已作废，请在中心重新生成', 'This pairing code was revoked. Generate a new one in the center.');
    case 'PAIRING_CODE_DEVICE_MISMATCH':
      return t('这个配对码是为另一台设备生成的，不能用于本机。请在中心为本机重新生成', 'This pairing code was issued for a different device and cannot be used here. Generate one for this device on the center.');
  }
}

export type PasteKind =
  /** Nothing pasted yet. */
  | { kind: 'empty' }
  /** A complete code; `centerHost` is for display ("center.example.com:8443"). */
  | { kind: 'code'; centerHost: string }
  /** Some other text: a URL, a password, a stray sentence. */
  | { kind: 'not-code' }
  /** A `pibotN.` code from a center newer than this client. */
  | { kind: 'unsupported' }
  /** Starts like a code but is cut off, garbled or carries an address that cannot be used. */
  | { kind: 'damaged' };

export type ScannedCodeKind =
  | PasteKind
  | {
      kind: 'web-login';
      centerUrl: string;
      centerHost: string;
      challengeId: string;
      qrNonce: string;
    };

const SECRET = /^[A-Za-z0-9_-]{32,64}$/;
const QR_LOGIN_NONCE = /^[A-Za-z0-9_-]{16,128}$/;
/** Same limits as the native decoders. */
const MAX_CODE_CHARS = 96 * 1024;
const MAX_CA_CHARS = 64 * 1024;
const MAX_URL_CHARS = 2048;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** `pibot2.…` and friends. */
const isOtherVersion = (compact: string): boolean => /^pibot\d+\./.test(compact) && !compact.startsWith(PAIRING_CODE_PREFIX);

function decodePayload(body: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return undefined;
  const padded = body.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(body.length / 4) * 4, '=');
  try {
    const bytes = Uint8Array.from(atob(padded), char => char.charCodeAt(0));
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

/**
 * The host to show for a center address, or undefined when the address cannot be used: it must be a
 * bare origin (scheme, host and optional port, at most one trailing slash), with `https`, or plain
 * `http` for a loopback host only (a development center next to the desktop client; the phone's own
 * loopback is never the center, so Android turns that off). A path, query, fragment or userinfo would redirect requests or hide
 * the real host, so such a code is treated as damaged instead of being sent on to be refused later.
 */
function centerHostOf(raw: string, allowLoopbackHttp: boolean): string | undefined {
  if (raw.length > MAX_URL_CHARS || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') return undefined;
    if (url.protocol === 'https:' || (allowLoopbackHttp && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) return url.host;
  } catch {
    // Not a URL at all.
  }
  return undefined;
}

export interface ReadPasteOptions {
  /** Accept `http://localhost`-style centers (desktop development setups). Default true. */
  allowLoopbackHttp?: boolean;
}

/** Whitespace anywhere is ignored: chat apps and terminals like to wrap long strings. */
export function readPaste(text: string, options: ReadPasteOptions = {}): PasteKind {
  const compact = text.replace(/\s+/g, '');
  if (compact === '') return { kind: 'empty' };
  if (!compact.startsWith(PAIRING_CODE_PREFIX)) return { kind: isOtherVersion(compact) ? 'unsupported' : 'not-code' };
  if (compact.length > MAX_CODE_CHARS) return { kind: 'damaged' };

  const payload = decodePayload(compact.slice(PAIRING_CODE_PREFIX.length)) as { u?: unknown; c?: unknown; a?: unknown } | undefined;
  if (!payload || typeof payload !== 'object' || typeof payload.u !== 'string' || typeof payload.c !== 'string' || !SECRET.test(payload.c)) {
    return { kind: 'damaged' };
  }
  if (payload.a !== undefined && payload.a !== null) {
    if (typeof payload.a !== 'string') return { kind: 'damaged' };
    const ca = payload.a.trim();
    if (ca !== '' && (ca.length > MAX_CA_CHARS || !ca.includes('-----BEGIN CERTIFICATE-----'))) return { kind: 'damaged' };
  }
  const centerHost = centerHostOf(payload.u.trim(), options.allowLoopbackHttp !== false);
  return centerHost === undefined ? { kind: 'damaged' } : { kind: 'code', centerHost };
}

/**
 * Reads either a device pairing code (`pibot1.`) or a center web QR login code (`pibotlogin1.`).
 */
export function readScannedCode(text: string, options: ReadPasteOptions = {}): ScannedCodeKind {
  const compact = text.replace(/\s+/g, '');
  if (compact.startsWith(QR_LOGIN_PREFIX)) {
    if (compact.length > MAX_CODE_CHARS) return { kind: 'damaged' };
    const payload = decodePayload(compact.slice(QR_LOGIN_PREFIX.length)) as { u?: unknown; id?: unknown; s?: unknown } | undefined;
    if (
      !payload ||
      typeof payload !== 'object' ||
      Array.isArray(payload) ||
      typeof payload.u !== 'string' ||
      typeof payload.id !== 'string' ||
      typeof payload.s !== 'string'
    ) {
      return { kind: 'damaged' };
    }
    if (payload.id.length < 1 || payload.id.length > 128 || payload.id.trim() === '') {
      return { kind: 'damaged' };
    }
    if (!QR_LOGIN_NONCE.test(payload.s)) {
      return { kind: 'damaged' };
    }
    const rawUrl = payload.u.trim();
    const centerHost = centerHostOf(rawUrl, options.allowLoopbackHttp !== false);
    if (centerHost === undefined) return { kind: 'damaged' };
    const centerUrl = new URL(rawUrl).origin;
    return {
      kind: 'web-login',
      centerUrl,
      centerHost,
      challengeId: payload.id,
      qrNonce: payload.s,
    };
  }
  return readPaste(text, options);
}
