import { describe, expect, it } from 'vitest';
import { decodeJwt, encodeBase64Url, formatUnixTime } from '../src';

function b64urlJson(value: unknown): string {
  return encodeBase64Url(JSON.stringify(value));
}

function makeToken(header: unknown, payload: unknown, signature = 'c2lnbmF0dXJl'): string {
  return `${b64urlJson(header)}.${b64urlJson(payload)}.${signature}`;
}

const HEADER = { alg: 'HS256', typ: 'JWT' };

describe('decodeJwt', () => {
  it('decodes header, payload and time claims', () => {
    const token = makeToken(HEADER, {
      sub: 'user-1',
      name: 'Ada',
      iat: 1_700_000_000,
      nbf: 1_700_000_000,
      exp: 1_700_003_600,
    });
    const result = decodeJwt(token, new Date(1_700_001_800_000));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.header).toEqual(HEADER);
    expect(result.payload).toMatchObject({ sub: 'user-1', name: 'Ada' });
    expect(result.signature).toBe('c2lnbmF0dXJl');
    expect(result.issuedAt).toEqual(new Date(1_700_000_000_000));
    expect(result.notBefore).toEqual(new Date(1_700_000_000_000));
    expect(result.expiresAt).toEqual(new Date(1_700_003_600_000));
    expect(result.isExpired).toBe(false);
    expect(result.isNotYetValid).toBe(false);
    expect(result.secondsUntilExpiry).toBe(1800);
  });

  it('reports expired tokens using now >= exp', () => {
    const token = makeToken(HEADER, { exp: 1_700_003_600 });
    const atBoundary = decodeJwt(token, new Date(1_700_003_600_000));
    expect(atBoundary.ok && atBoundary.isExpired).toBe(true);
    expect(atBoundary.ok && atBoundary.secondsUntilExpiry).toBe(0);

    const later = decodeJwt(token, new Date(1_700_003_610_000));
    expect(later.ok && later.isExpired).toBe(true);
    expect(later.ok && later.secondsUntilExpiry).toBe(-10);
    const fractional = decodeJwt(token, new Date(1_700_003_610_500));
    expect(fractional.ok && fractional.secondsUntilExpiry).toBe(-11);
  });

  it('reports tokens that are not yet valid', () => {
    const token = makeToken(HEADER, { nbf: 1_700_000_000, exp: 1_700_003_600 });
    const before = decodeJwt(token, new Date(1_699_999_999_000));
    expect(before.ok && before.isNotYetValid).toBe(true);
    expect(before.ok && before.isExpired).toBe(false);
    expect(before.ok && before.secondsUntilExpiry).toBe(3601);
  });

  it('returns null time fields when time claims are absent', () => {
    const result = decodeJwt(makeToken(HEADER, { sub: 'abc' }), new Date(1_700_000_000_000));
    expect(result).toEqual({
      ok: true,
      header: HEADER,
      payload: { sub: 'abc' },
      signature: 'c2lnbmF0dXJl',
      issuedAt: null,
      expiresAt: null,
      notBefore: null,
      isExpired: null,
      isNotYetValid: null,
      secondsUntilExpiry: null,
    });
  });

  it('defaults now to the current time', () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const result = decodeJwt(makeToken(HEADER, { exp: future }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.isExpired).toBe(false);
      expect(result.secondsUntilExpiry).toBeGreaterThan(3500);
      expect(result.secondsUntilExpiry).toBeLessThanOrEqual(3600);
    }
  });

  it('accepts unsecured tokens with an empty signature segment and trims whitespace', () => {
    const token = `  ${makeToken({ alg: 'none' }, { sub: 'x' }, '')}  `;
    const result = decodeJwt(token);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.signature).toBe('');
      expect(result.header).toEqual({ alg: 'none' });
    }
  });

  it('accepts URL-safe signature segments', () => {
    const result = decodeJwt(makeToken(HEADER, { sub: 'x' }, 'ab-_cd'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.signature).toBe('ab-_cd');
  });

  it('rejects empty tokens, wrong segment counts and non-string input', () => {
    expect(decodeJwt('')).toEqual({ ok: false, error: 'Token is empty.' });
    expect(decodeJwt('   ')).toEqual({ ok: false, error: 'Token is empty.' });
    const two = decodeJwt('abc.def');
    expect(two.ok).toBe(false);
    if (!two.ok) expect(two.error).toContain('expected 3 dot-separated segments, got 2');
    const four = decodeJwt('a.b.c.d');
    expect(four.ok).toBe(false);
    if (!four.ok) expect(four.error).toContain('got 4');
    expect(decodeJwt(null as unknown as string)).toEqual({ ok: false, error: 'Token must be a string.' });
  });

  it('rejects non-JSON and non-object header or payload segments', () => {
    const badHeaderJson = decodeJwt(`${encodeBase64Url('not json')}.${b64urlJson({})}.sig`);
    expect(badHeaderJson).toEqual({ ok: false, error: 'Invalid JWT header: segment is not valid JSON.' });

    const badPayloadJson = decodeJwt(`${b64urlJson(HEADER)}.${encodeBase64Url('{broken')}.sig`);
    expect(badPayloadJson).toEqual({ ok: false, error: 'Invalid JWT payload: segment is not valid JSON.' });

    const arrayPayload = decodeJwt(makeToken(HEADER, [1, 2]));
    expect(arrayPayload).toEqual({ ok: false, error: 'Invalid JWT payload: expected a JSON object.' });

    const arrayHeader = decodeJwt(makeToken(['HS256'], { sub: 'x' }));
    expect(arrayHeader).toEqual({ ok: false, error: 'Invalid JWT header: expected a JSON object.' });

    const stringHeader = decodeJwt(`${encodeBase64Url('"text"')}.${b64urlJson({})}.sig`);
    expect(stringHeader.ok).toBe(false);

    const nullPayload = decodeJwt(`${b64urlJson(HEADER)}.${encodeBase64Url('null')}.sig`);
    expect(nullPayload).toEqual({ ok: false, error: 'Invalid JWT payload: expected a JSON object.' });
  });

  it('rejects invalid base64 segments', () => {
    const badHeader = decodeJwt(`!!!.${b64urlJson({})}.sig`);
    expect(badHeader.ok).toBe(false);
    if (!badHeader.ok) expect(badHeader.error).toContain('Invalid JWT header: Invalid base64 character');

    const badPayload = decodeJwt(`${b64urlJson(HEADER)}.***.sig`);
    expect(badPayload.ok).toBe(false);
    if (!badPayload.ok) expect(badPayload.error).toContain('Invalid JWT payload: Invalid base64 character');

    const badSignature = decodeJwt(`${b64urlJson(HEADER)}.${b64urlJson({})}.***`);
    expect(badSignature.ok).toBe(false);
    if (!badSignature.ok) expect(badSignature.error).toContain('Invalid JWT signature: Invalid base64 character');
  });

  it('rejects malformed numeric time claims', () => {
    for (const claim of ['iat', 'exp', 'nbf']) {
      const stringClaim = decodeJwt(makeToken(HEADER, { [claim]: '1700000000' }));
      expect(stringClaim.ok).toBe(false);
      if (!stringClaim.ok) expect(stringClaim.error).toContain(`"${claim}" must be a finite numeric Unix timestamp`);

      const nullClaim = decodeJwt(makeToken(HEADER, { [claim]: null }));
      expect(nullClaim.ok).toBe(false);

      const hugeClaim = decodeJwt(makeToken(HEADER, { [claim]: 1e20 }));
      expect(hugeClaim.ok).toBe(false);
      if (!hugeClaim.ok) expect(hugeClaim.error).toContain(`"${claim}" must be a finite numeric Unix timestamp`);
    }
  });
});

describe('formatUnixTime', () => {
  it('formats Unix seconds as ISO-8601 UTC strings', () => {
    expect(formatUnixTime(0)).toBe('1970-01-01T00:00:00.000Z');
    expect(formatUnixTime(1_700_000_000)).toBe('2023-11-14T22:13:20.000Z');
    expect(formatUnixTime(1_700_000_000.5)).toBe('2023-11-14T22:13:20.500Z');
  });

  it('returns a placeholder for invalid timestamps', () => {
    expect(formatUnixTime(Number.NaN)).toBe('Invalid timestamp');
    expect(formatUnixTime(Number.POSITIVE_INFINITY)).toBe('Invalid timestamp');
    expect(formatUnixTime(1e20)).toBe('Invalid timestamp');
    expect(formatUnixTime('0' as unknown as number)).toBe('Invalid timestamp');
  });
});
