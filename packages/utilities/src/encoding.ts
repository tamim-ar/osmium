/**
 * Encoding helpers: UTF-8 safe Base64 / Base64URL (own implementation, no `btoa`/`atob`
 * Unicode pitfalls), URL component encoding, full-URI encoding and query-string tools.
 * Pure TypeScript, browser-safe.
 */

const BASE64_STANDARD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function buildLookup(alphabet: string): Int16Array {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < alphabet.length; i += 1) table[alphabet.charCodeAt(i)] = i;
  return table;
}

const STANDARD_LOOKUP = buildLookup(BASE64_STANDARD_ALPHABET);
// Default decoding accepts both alphabets, so `-` and `_` map to the same values as `+` and `/`.
const BOTH_ALPHABETS_LOOKUP = buildLookup(BASE64_STANDARD_ALPHABET);
BOTH_ALPHABETS_LOOKUP['-'.charCodeAt(0)] = 62;
BOTH_ALPHABETS_LOOKUP['_'.charCodeAt(0)] = 63;

/** Options for {@link encodeBase64}. */
export interface Base64EncodeOptions {
  /** Use the URL-safe alphabet (`-` and `_`). Defaults to false. */
  urlSafe?: boolean;
  /** Emit `=` padding. Defaults to true for standard and false for URL-safe output. */
  padding?: boolean;
}

/** Options for {@link decodeBase64}. */
export interface Base64DecodeOptions {
  /**
   * When false, URL-safe characters `-` and `_` are rejected.
   * Defaults to true (both alphabets are accepted).
   */
  urlSafe?: boolean;
}

/** Successful decode result carrying both the UTF-8 decoded text and the raw bytes. */
export interface Base64DecodeSuccess {
  ok: true;
  /** UTF-8 decoded text. Invalid UTF-8 byte sequences become U+FFFD replacement characters. */
  text: string;
  /** Raw decoded bytes. */
  bytes: Uint8Array;
}

/** Result of a Base64 decode. */
export type Base64DecodeResult = Base64DecodeSuccess | { ok: false; error: string };

/** Result of decoding a URL component or URI. */
export type DecodeResult = { ok: true; text: string } | { ok: false; error: string };

/** A key/value pair in a query string. */
export interface QueryPair {
  key: string;
  value: string;
}

function toUtf8Bytes(input: string | Uint8Array): Uint8Array {
  return typeof input === 'string' ? new TextEncoder().encode(input) : input;
}

/**
 * Encode UTF-8 text or raw bytes as Base64.
 * @example encodeBase64('héllo') // 'aMOpbGxv'
 */
export function encodeBase64(input: string | Uint8Array, options: Base64EncodeOptions = {}): string {
  const urlSafe = options.urlSafe ?? false;
  const padding = options.padding ?? !urlSafe;
  const alphabet = urlSafe ? BASE64_URL_ALPHABET : BASE64_STANDARD_ALPHABET;
  const bytes = toUtf8Bytes(input);
  const length = bytes.length;
  let output = '';

  for (let i = 0; i < length; i += 3) {
    const b0 = bytes[i];
    const hasB1 = i + 1 < length;
    const hasB2 = i + 2 < length;
    const b1 = hasB1 ? bytes[i + 1] : 0;
    const b2 = hasB2 ? bytes[i + 2] : 0;

    output += alphabet[b0 >> 2];
    output += alphabet[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (hasB1) output += alphabet[((b1 & 0x0f) << 2) | (b2 >> 6)];
    else if (padding) output += '=';
    if (hasB2) output += alphabet[b2 & 0x3f];
    else if (padding) output += '=';
  }
  return output;
}

/** Encode UTF-8 text or raw bytes as unpadded URL-safe Base64 (RFC 4648 §5). */
export function encodeBase64Url(input: string | Uint8Array): string {
  return encodeBase64(input, { urlSafe: true, padding: false });
}

/**
 * Decode Base64 into raw bytes plus UTF-8 text. Whitespace and newlines are ignored,
 * missing padding is tolerated and both the standard and URL-safe alphabets are accepted
 * unless `urlSafe: false` is passed.
 */
export function decodeBase64(input: string, options: Base64DecodeOptions = {}): Base64DecodeResult {
  if (typeof input !== 'string') return { ok: false, error: 'Input must be a string.' };
  const allowUrlSafe = options.urlSafe ?? true;
  const lookup = allowUrlSafe ? BOTH_ALPHABETS_LOOKUP : STANDARD_LOOKUP;
  const cleaned = input.replace(/\s+/g, '');

  let bodyEnd = cleaned.length;
  while (bodyEnd > 0 && cleaned[bodyEnd - 1] === '=') bodyEnd -= 1;
  const body = cleaned.slice(0, bodyEnd);
  const paddingCount = cleaned.length - bodyEnd;

  const strayPadding = body.indexOf('=');
  if (strayPadding !== -1) {
    return { ok: false, error: `Invalid base64: unexpected "=" at index ${strayPadding}.` };
  }
  if (paddingCount > 0 && cleaned.length % 4 !== 0) {
    return { ok: false, error: 'Invalid base64: padding length does not complete a 4-character block.' };
  }
  if (body.length % 4 === 1) {
    return { ok: false, error: 'Invalid base64: truncated input (length is 1 more than a multiple of 4).' };
  }

  const bytes = new Uint8Array(Math.floor((body.length * 3) / 4));
  let byteIndex = 0;
  let buffer = 0;
  let bits = 0;

  for (let i = 0; i < body.length; i += 1) {
    const code = body.charCodeAt(i);
    const value = code < 128 ? lookup[code] : -1;
    if (value < 0) {
      const what = allowUrlSafe ? 'base64' : 'standard base64';
      return { ok: false, error: `Invalid ${what} character "${body[i]}" at index ${i}.` };
    }
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[byteIndex] = (buffer >> bits) & 0xff;
      byteIndex += 1;
      buffer &= (1 << bits) - 1;
    }
  }

  const text = new TextDecoder('utf-8').decode(bytes);
  return { ok: true, text, bytes };
}

/** Decode URL-safe Base64 (unpadded or padded; standard characters are also tolerated). */
export function decodeBase64Url(input: string): Base64DecodeResult {
  return decodeBase64(input, { urlSafe: true });
}

/** Encode a URI component (`encodeURIComponent`). Returns the encoded string. */
export function encodeUrlComponent(input: string): string {
  return encodeURIComponent(input);
}

/** Decode a URI component, returning a result object instead of throwing on malformed input. */
export function decodeUrlComponent(input: string): DecodeResult {
  try {
    return { ok: true, text: decodeURIComponent(input) };
  } catch {
    return { ok: false, error: 'Malformed URI component: invalid percent-encoding.' };
  }
}

/** Encode a full URI (`encodeURI`); reserved characters such as `:/?#&=` are preserved. */
export function encodeUrl(input: string): string {
  return encodeURI(input);
}

/** Decode a full URI (`decodeURI`), returning a result object instead of throwing on malformed input. */
export function decodeUrl(input: string): DecodeResult {
  try {
    return { ok: true, text: decodeURI(input) };
  } catch {
    return { ok: false, error: 'Malformed URI: invalid percent-encoding.' };
  }
}

/** Decode a percent-encoded query value, treating `+` as a space and tolerating bad escapes. */
function decodeQueryPart(part: string): string {
  const withSpaces = part.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(withSpaces);
  } catch {
    return withSpaces;
  }
}

/**
 * Parse a query string into ordered key/value pairs. A leading `?` is optional, `+` decodes
 * to a space, repeated keys are preserved in order and segments without `=` yield an empty
 * value. Empty segments (e.g. from `&&` or a trailing `&`) are skipped.
 */
export function parseQueryString(query: string): QueryPair[] {
  const source = query.startsWith('?') ? query.slice(1) : query;
  if (source === '') return [];
  const pairs: QueryPair[] = [];
  for (const segment of source.split('&')) {
    if (segment === '') continue;
    const equals = segment.indexOf('=');
    const rawKey = equals === -1 ? segment : segment.slice(0, equals);
    const rawValue = equals === -1 ? '' : segment.slice(equals + 1);
    pairs.push({ key: decodeQueryPart(rawKey), value: decodeQueryPart(rawValue) });
  }
  return pairs;
}

/**
 * Build a percent-encoded query string (without a leading `?`) from key/value pairs.
 * Spaces are encoded as `%20`; empty input yields an empty string.
 */
export function buildQueryString(pairs: ReadonlyArray<{ key: string; value: string | number | boolean }>): string {
  return pairs
    .map((pair) => `${encodeURIComponent(pair.key)}=${encodeURIComponent(String(pair.value))}`)
    .join('&');
}
