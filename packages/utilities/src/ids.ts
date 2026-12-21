/**
 * Identifier generators and formatters: RFC 4122 v4 UUIDs and nanoid-style URL-safe tokens.
 * Uses Web Crypto via `globalThis.crypto` only (works in browsers and Node 20+).
 */

const DEFAULT_TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Maximum number of UUIDs produced by a single {@link generateUuids} call. */
export const MAX_UUID_BATCH = 500;

/** Maximum length accepted by {@link generateToken}. */
export const MAX_TOKEN_LENGTH = 1024;

/** Minimal structural view of the Web Crypto API used here (avoids DOM/Node type dependencies). */
interface CryptoLike {
  randomUUID?: () => string;
  getRandomValues?: (array: Uint8Array | Uint32Array) => Uint8Array | Uint32Array;
}

function getCrypto(): CryptoLike {
  const crypto = (globalThis as { crypto?: CryptoLike }).crypto;
  if (!crypto) {
    throw new Error('Web Crypto API is not available in this environment (globalThis.crypto is missing).');
  }
  return crypto;
}

function randomBytes(length: number): Uint8Array {
  const crypto = getCrypto();
  if (typeof crypto.getRandomValues !== 'function') {
    throw new Error('crypto.getRandomValues is not available in this environment.');
  }
  const bytes = new Uint8Array(length);
  // getRandomValues accepts at most 65,536 bytes per call.
  for (let offset = 0; offset < length; offset += 65_536) {
    crypto.getRandomValues(bytes.subarray(offset, Math.min(length, offset + 65_536)));
  }
  return bytes;
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex: string[] = [];
  for (let i = 0; i < 16; i += 1) hex.push(bytes[i].toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex
    .slice(8, 10)
    .join('')}-${hex.slice(10, 16).join('')}`;
}

function randomUuidV4(): string {
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  return bytesToUuid(bytes);
}

/**
 * Generate a random RFC 4122 version 4 UUID. Prefers `crypto.randomUUID` and falls back to
 * `crypto.getRandomValues` when `randomUUID` is unavailable (e.g. non-secure browser contexts).
 */
export function generateUuid(): string {
  const crypto = getCrypto();
  if (typeof crypto.randomUUID === 'function') {
    try {
      return crypto.randomUUID();
    } catch {
      // Fall through to the getRandomValues-based implementation.
    }
  }
  return randomUuidV4();
}

/**
 * Generate up to {@link MAX_UUID_BATCH} (500) unique v4 UUIDs. Counts are floored and clamped;
 * non-positive counts return an empty array.
 */
export function generateUuids(count: number): string[] {
  if (!Number.isFinite(count) || count <= 0) return [];
  const total = Math.min(MAX_UUID_BATCH, Math.floor(count));
  const result: string[] = [];
  for (let i = 0; i < total; i += 1) result.push(generateUuid());
  return result;
}

const UUID_PATTERN =
  /^(?:\{[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{32})$/i;

/**
 * Check whether a value is a syntactically valid UUID: canonical 8-4-4-4-12 hex (any case,
 * optional surrounding braces) or 32 unhyphenated hex digits. Nil and max UUIDs are accepted;
 * version and variant nibbles are not restricted so v1–v8 and non-standard ids validate.
 */
export function isValidUuid(value: string): boolean {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

/** Options for {@link formatUuid}. */
export interface FormatUuidOptions {
  uppercase?: boolean;
  noDashes?: boolean;
  braces?: boolean;
}

/**
 * Reformat a UUID: change case, strip dashes and/or wrap it in braces.
 * Accepts canonical, braced or 32-hex inputs and throws on invalid values.
 * @example formatUuid('550e8400-e29b-41d4-a716-446655440000', { uppercase: true, braces: true })
 */
export function formatUuid(uuid: string, options: FormatUuidOptions = {}): string {
  if (typeof uuid !== 'string') throw new Error('Invalid UUID: expected a string.');
  const trimmed = uuid.trim();
  let hex: string;
  if (/^\{[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\}$/i.test(trimmed)) {
    hex = trimmed.slice(1, -1).replace(/-/g, '');
  } else if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(trimmed)) {
    hex = trimmed.replace(/-/g, '');
  } else if (/^[0-9a-f]{32}$/i.test(trimmed)) {
    hex = trimmed;
  } else {
    throw new Error(`Invalid UUID: "${uuid}".`);
  }

  if (options.uppercase) hex = hex.toUpperCase();
  else hex = hex.toLowerCase();
  let formatted = options.noDashes
    ? hex
    : `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  if (options.braces) formatted = `{${formatted}}`;
  return formatted;
}

/**
 * Generate a random URL-safe token (nanoid-style) from a cryptographic source.
 * Uses unbiased rejection sampling over 32-bit random values, so any custom alphabet works.
 * @param length Number of characters to produce (integer, 0..1024). Defaults to 21.
 * @param alphabet Characters to draw from. Defaults to `A-Z a-z 0-9 - _`.
 */
export function generateToken(length: number = 21, alphabet: string = DEFAULT_TOKEN_ALPHABET): string {
  if (!Number.isInteger(length) || length < 0 || length > MAX_TOKEN_LENGTH) {
    throw new RangeError(`Token length must be an integer between 0 and ${MAX_TOKEN_LENGTH}.`);
  }
  if (typeof alphabet !== 'string' || alphabet.length === 0) {
    throw new Error('Token alphabet must be a non-empty string.');
  }
  if (length === 0) return '';

  const size = alphabet.length;
  const crypto = getCrypto();
  if (typeof crypto.getRandomValues !== 'function') {
    throw new Error('crypto.getRandomValues is not available in this environment.');
  }

  // Largest multiple of `size` that fits in 32 bits; values above it are rejected (unbiased).
  const limit = 0x1_0000_0000 - (0x1_0000_0000 % size);
  const chunks = new Uint32Array(Math.min(16_384, Math.max(length, 1)));
  const out: string[] = [];
  let chunkIndex = chunks.length; // force a refill on first use

  while (out.length < length) {
    if (chunkIndex >= chunks.length) {
      crypto.getRandomValues(chunks);
      chunkIndex = 0;
    }
    const value = chunks[chunkIndex];
    chunkIndex += 1;
    if (value < limit) out.push(alphabet.charAt(value % size));
  }
  return out.join('');
}
