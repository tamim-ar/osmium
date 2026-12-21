/**
 * Hashing helpers: a pure TypeScript MD5 (synchronous, works everywhere) and Web Crypto
 * based SHA-1/SHA-256/SHA-384/SHA-512 digests plus HMAC. Browser-safe: uses only
 * `globalThis.crypto.subtle`, `TextEncoder` and local Base64 encoding.
 */
import { encodeBase64 } from './encoding';

/** Digest algorithms supported by the async Web Crypto helpers. */
export type HashAlgorithm = 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512';

/** Digest algorithms supported by {@link hmacText}. */
export type HmacAlgorithm = 'SHA-256' | 'SHA-384' | 'SHA-512';

/** Output encoding for digest helpers. */
export type HashEncoding = 'hex' | 'base64';

const SUPPORTED_HASH_ALGORITHMS: readonly string[] = ['SHA-1', 'SHA-256', 'SHA-384', 'SHA-512'];
const SUPPORTED_HMAC_ALGORITHMS: readonly string[] = ['SHA-256', 'SHA-384', 'SHA-512'];

function inputToBytes(input: string | Uint8Array): Uint8Array {
  return typeof input === 'string' ? new TextEncoder().encode(input) : input;
}

/** Encode bytes as lowercase hexadecimal. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function formatBytes(bytes: Uint8Array, encoding: HashEncoding): string {
  if (encoding === 'hex') return bytesToHex(bytes);
  if (encoding === 'base64') return encodeBase64(bytes);
  throw new Error(`Unsupported output encoding "${String(encoding)}" (expected "hex" or "base64").`);
}

// ---------------------------------------------------------------------------
// MD5 (RFC 1321) — synchronous pure TypeScript implementation.
// ---------------------------------------------------------------------------

const MD5_SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];

const MD5_K = (() => {
  const table = new Uint32Array(64);
  for (let i = 0; i < 64; i += 1) {
    table[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x1_0000_0000) >>> 0;
  }
  return table;
})();

function rotateLeft32(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

/**
 * Compute the MD5 digest of UTF-8 text or raw bytes as a 32-character lowercase hex string.
 * MD5 is cryptographically broken and provided for checksum/legacy compatibility only.
 * @example md5('abc') // '900150983cd24fb0d6963f7d28e17f72'
 */
export function md5(input: string | Uint8Array): string {
  const bytes = inputToBytes(input);
  const length = bytes.length;
  // Message + 0x80 + 8-byte bit length, padded to a 64-byte boundary.
  const paddedLength = (((length + 8) >>> 6) + 1) << 6;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(bytes);
  buffer[length] = 0x80;

  const view = new DataView(buffer.buffer);
  // 64-bit little-endian bit length, computed without 32-bit overflow.
  const bitLengthLow = (length % 0x2000_0000) * 8;
  const bitLengthHigh = Math.floor(length / 0x2000_0000);
  view.setUint32(paddedLength - 8, bitLengthLow, true);
  view.setUint32(paddedLength - 4, bitLengthHigh, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const words = new Uint32Array(16);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) words[i] = view.getUint32(offset + i * 4, true);

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i += 1) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (f + a + MD5_K[i] + words[g]) >>> 0;
      const rotated = rotateLeft32(sum, MD5_SHIFTS[(i >> 4) * 4 + (i % 4)]);
      a = d;
      d = c;
      c = b;
      b = (b + rotated) >>> 0;
    }

    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  let hex = '';
  for (const word of [a0, b0, c0, d0]) {
    for (let i = 0; i < 4; i += 1) {
      hex += ((word >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
    }
  }
  return hex;
}

// ---------------------------------------------------------------------------
// Web Crypto subtle helpers.
// ---------------------------------------------------------------------------

interface SubtleCryptoLike {
  digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer>;
  importKey(
    format: 'raw',
    keyData: Uint8Array,
    algorithm: { name: string; hash: string },
    extractable: boolean,
    keyUsages: string[],
  ): Promise<unknown>;
  sign(algorithm: string, key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
}

function getSubtle(): SubtleCryptoLike {
  const subtle = (globalThis as { crypto?: { subtle?: SubtleCryptoLike } }).crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') {
    throw new Error('Web Crypto SubtleCrypto is not available in this environment (a secure context is required).');
  }
  return subtle;
}

/**
 * Hash text (UTF-8 encoded) or raw bytes with a Web Crypto digest algorithm.
 * Returns lowercase hex by default, or Base64 when `encoding` is `'base64'`.
 * MD5 is intentionally not accepted here; use the synchronous {@link md5}.
 * @example await hashText('SHA-256', 'abc') // 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
 */
export async function hashText(
  algorithm: HashAlgorithm,
  input: string | Uint8Array,
  encoding: HashEncoding = 'hex',
): Promise<string> {
  if (!SUPPORTED_HASH_ALGORITHMS.includes(algorithm)) {
    if ((algorithm as string) === 'MD5') {
      throw new Error('MD5 is not supported by hashText; use the synchronous md5() function instead.');
    }
    throw new Error(`Unsupported hash algorithm "${String(algorithm)}". Expected one of: ${SUPPORTED_HASH_ALGORITHMS.join(', ')}.`);
  }
  if (encoding !== 'hex' && encoding !== 'base64') {
    throw new Error(`Unsupported output encoding "${String(encoding)}" (expected "hex" or "base64").`);
  }
  const subtle = getSubtle();
  const digest = await subtle.digest(algorithm, inputToBytes(input));
  return formatBytes(new Uint8Array(digest), encoding);
}

/** Convenience wrapper around {@link hashText} that always returns lowercase hex. */
export function hashTextHex(algorithm: HashAlgorithm, input: string | Uint8Array): Promise<string> {
  return hashText(algorithm, input, 'hex');
}

/**
 * Compute an HMAC signature over UTF-8 text or raw bytes using Web Crypto.
 * The key is used as raw bytes (strings are UTF-8 encoded). Returns hex by default.
 * @example await hmacText('SHA-256', 'key', 'The quick brown fox jumps over the lazy dog')
 */
export async function hmacText(
  algorithm: HmacAlgorithm,
  key: string | Uint8Array,
  message: string | Uint8Array,
  encoding: HashEncoding = 'hex',
): Promise<string> {
  if (!SUPPORTED_HMAC_ALGORITHMS.includes(algorithm)) {
    throw new Error(
      `Unsupported HMAC algorithm "${String(algorithm)}". Expected one of: ${SUPPORTED_HMAC_ALGORITHMS.join(', ')}.`,
    );
  }
  if (encoding !== 'hex' && encoding !== 'base64') {
    throw new Error(`Unsupported output encoding "${String(encoding)}" (expected "hex" or "base64").`);
  }
  const subtle = getSubtle();
  if (typeof subtle.importKey !== 'function' || typeof subtle.sign !== 'function') {
    throw new Error('Web Crypto HMAC operations are not available in this environment.');
  }
  const cryptoKey = await subtle.importKey('raw', inputToBytes(key), { name: 'HMAC', hash: algorithm }, false, ['sign']);
  const signature = await subtle.sign('HMAC', cryptoKey, inputToBytes(message));
  return formatBytes(new Uint8Array(signature), encoding);
}
