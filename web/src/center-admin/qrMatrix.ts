import { encode } from 'uqr';

// Version 25-L has 8 × 106 + 4 × 107 data codewords; byte mode uses a 20-bit header.
const MAX_QR_BYTES = 1273;

export interface QrMatrix {
  size: number;
  modules: Uint8Array;
}

export function encodeQrMatrix(text: string): QrMatrix | null {
  // UTF-8 needs at least one byte per UTF-16 code unit; don't encode an oversized paste.
  if (text.length > MAX_QR_BYTES) return null;
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_QR_BYTES) return null;

  const { size, data } = encode(Array.from(bytes), {
    ecc: 'L', boostEcc: false, minVersion: 1, maxVersion: 25, border: 0,
  });
  return { size, modules: Uint8Array.from(data.flat(), Number) };
}
