/**
 * JWT / JWS compact-token decoder. Parts are Base64URL-decoded and parsed as JSON.
 *
 * IMPORTANT: this module only DECODES tokens. It does not verify signatures, issuer,
 * audience or any other claim, and must never be used to make trust decisions.
 */
import { decodeBase64Url } from './encoding';

/** Successfully decoded (but NOT verified) JWT. */
export interface DecodedJwt {
  ok: true;
  /** Decoded JOSE header. */
  header: Record<string, unknown>;
  /** Decoded payload claims. */
  payload: Record<string, unknown>;
  /** Raw Base64URL signature segment as it appeared in the token (not verified). */
  signature: string;
  /** `iat` claim as a Date, when present. */
  issuedAt: Date | null;
  /** `exp` claim as a Date, when present. */
  expiresAt: Date | null;
  /** `nbf` claim as a Date, when present. */
  notBefore: Date | null;
  /** True when `exp` is present and `now >= exp`; null when there is no `exp` claim. */
  isExpired: boolean | null;
  /** True when `nbf` is present and `now < nbf`; null when there is no `nbf` claim. */
  isNotYetValid: boolean | null;
  /** Whole seconds until `exp` (negative once expired, floored); null when there is no `exp` claim. */
  secondsUntilExpiry: number | null;
}

/** Result of {@link decodeJwt}. */
export type JwtDecodeResult = DecodedJwt | { ok: false; error: string };

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeJsonSegment(segment: string, label: string): { ok: true; value: JsonObject } | { ok: false; error: string } {
  const decoded = decodeBase64Url(segment);
  if (!decoded.ok) return { ok: false, error: `Invalid JWT ${label}: ${decoded.error}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded.text);
  } catch {
    return { ok: false, error: `Invalid JWT ${label}: segment is not valid JSON.` };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: `Invalid JWT ${label}: expected a JSON object.` };
  }
  return { ok: true, value: parsed };
}

function readNumericDate(payload: JsonObject, claim: 'iat' | 'exp' | 'nbf'): number | null | 'invalid' {
  if (!Object.prototype.hasOwnProperty.call(payload, claim)) return null;
  const value = payload[claim];
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'invalid';
  // Reject values outside the range a JavaScript Date can represent.
  const date = new Date(value * 1000);
  if (Number.isNaN(date.getTime())) return 'invalid';
  return value;
}

/**
 * Decode a JWT compact token (`header.payload.signature`) WITHOUT verifying its signature.
 * `now` is injectable for deterministic tests and defaults to the current time.
 * @example const result = decodeJwt(token); // result.ok && result.payload.sub
 */
export function decodeJwt(token: string, now: Date = new Date()): JwtDecodeResult {
  if (typeof token !== 'string') return { ok: false, error: 'Token must be a string.' };
  const trimmed = token.trim();
  if (trimmed === '') return { ok: false, error: 'Token is empty.' };

  const segments = trimmed.split('.');
  if (segments.length !== 3) {
    return { ok: false, error: `Invalid JWT: expected 3 dot-separated segments, got ${segments.length}.` };
  }
  const [rawHeader, rawPayload, signature] = segments;

  const header = decodeJsonSegment(rawHeader, 'header');
  if (!header.ok) return header;
  const payload = decodeJsonSegment(rawPayload, 'payload');
  if (!payload.ok) return payload;

  if (signature !== '') {
    const signatureBytes = decodeBase64Url(signature);
    if (!signatureBytes.ok) return { ok: false, error: `Invalid JWT signature: ${signatureBytes.error}` };
  }

  const issuedAtSeconds = readNumericDate(payload.value, 'iat');
  const expiresAtSeconds = readNumericDate(payload.value, 'exp');
  const notBeforeSeconds = readNumericDate(payload.value, 'nbf');
  for (const [claim, value] of [
    ['iat', issuedAtSeconds],
    ['exp', expiresAtSeconds],
    ['nbf', notBeforeSeconds],
  ] as const) {
    if (value === 'invalid') {
      return { ok: false, error: `Invalid JWT payload: "${claim}" must be a finite numeric Unix timestamp.` };
    }
  }

  const nowSeconds = now.getTime() / 1000;
  const hasExp = typeof expiresAtSeconds === 'number';
  const hasNbf = typeof notBeforeSeconds === 'number';

  return {
    ok: true,
    header: header.value,
    payload: payload.value,
    signature,
    issuedAt: typeof issuedAtSeconds === 'number' ? new Date(issuedAtSeconds * 1000) : null,
    expiresAt: hasExp ? new Date((expiresAtSeconds as number) * 1000) : null,
    notBefore: hasNbf ? new Date((notBeforeSeconds as number) * 1000) : null,
    isExpired: hasExp ? nowSeconds >= (expiresAtSeconds as number) : null,
    isNotYetValid: hasNbf ? nowSeconds < (notBeforeSeconds as number) : null,
    secondsUntilExpiry: hasExp ? Math.floor((expiresAtSeconds as number) - nowSeconds) : null,
  };
}

/**
 * Format a Unix timestamp in seconds as an ISO-8601 UTC string.
 * Non-finite or out-of-range inputs return `'Invalid timestamp'`.
 * @example formatUnixTime(0) // '1970-01-01T00:00:00.000Z'
 */
export function formatUnixTime(unixSeconds: number): string {
  if (typeof unixSeconds !== 'number' || !Number.isFinite(unixSeconds)) return 'Invalid timestamp';
  const date = new Date(unixSeconds * 1000);
  if (Number.isNaN(date.getTime())) return 'Invalid timestamp';
  return date.toISOString();
}
