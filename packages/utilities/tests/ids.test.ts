import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_TOKEN_LENGTH,
  MAX_UUID_BATCH,
  formatUuid,
  generateToken,
  generateUuid,
  generateUuids,
  isValidUuid,
} from '../src';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('generateUuid', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('generates RFC 4122 v4 UUIDs', () => {
    const uuids = new Set<string>();
    for (let i = 0; i < 100; i += 1) {
      const uuid = generateUuid();
      expect(uuid).toMatch(UUID_V4);
      expect(isValidUuid(uuid)).toBe(true);
      uuids.add(uuid);
    }
    expect(uuids.size).toBe(100);
  });

  it('falls back to getRandomValues when randomUUID throws', () => {
    vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => {
      throw new Error('randomUUID unavailable');
    });
    const uuid = generateUuid();
    expect(uuid).toMatch(UUID_V4);
  });

  it('builds the fallback UUID deterministically from random bytes', () => {
    vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => {
      throw new Error('randomUUID unavailable');
    });
    vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      if (array instanceof Uint8Array) array.fill(0xff);
      return array;
    });
    // 0xff bytes with version 4 and variant 10xx patched in.
    expect(generateUuid()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
  });

  it('throws when Web Crypto is unavailable', () => {
    vi.stubGlobal('crypto', undefined);
    expect(() => generateUuid()).toThrow(/Web Crypto API is not available/);
    expect(() => generateToken(8)).toThrow(/Web Crypto API is not available/);
  });
});

describe('generateUuids', () => {
  it('generates unique batches and respects the count', () => {
    const batch = generateUuids(25);
    expect(batch).toHaveLength(25);
    expect(new Set(batch).size).toBe(25);
    for (const uuid of batch) expect(uuid).toMatch(UUID_V4);

    expect(generateUuids(2.9)).toHaveLength(2);
    expect(generateUuids(0)).toEqual([]);
    expect(generateUuids(-5)).toEqual([]);
    expect(generateUuids(Number.NaN)).toEqual([]);
    expect(generateUuids(Number.POSITIVE_INFINITY)).toEqual([]);
  });

  it('caps batches at MAX_UUID_BATCH', () => {
    expect(MAX_UUID_BATCH).toBe(500);
    const capped = generateUuids(10_000);
    expect(capped).toHaveLength(500);
    expect(new Set(capped).size).toBe(500);
  });
});

describe('isValidUuid', () => {
  it('accepts canonical, braced, uppercase and unhyphenated forms', () => {
    expect(isValidUuid('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(isValidUuid('550E8400-E29B-41D4-A716-446655440000')).toBe(true);
    expect(isValidUuid('{550e8400-e29b-41d4-a716-446655440000}')).toBe(true);
    expect(isValidUuid('550e8400e29b41d4a716446655440000')).toBe(true);
    expect(isValidUuid('00000000-0000-0000-0000-000000000000')).toBe(true);
    expect(isValidUuid('ffffffff-ffff-ffff-ffff-ffffffffffff')).toBe(true);
  });

  it('rejects malformed values', () => {
    const invalid = [
      '',
      'not-a-uuid',
      '550e8400-e29b-41d4-a716-44665544000',
      '550e8400-e29b-41d4-a716-4466554400000',
      '550e8400-e29b-41d4-a716-44665544zzzz',
      '550e8400e29b-41d4-a716-446655440000',
      '{550e8400-e29b-41d4-a716-446655440000',
      '550e8400-e29b-41d4-a716-446655440000}',
      '{{550e8400-e29b-41d4-a716-446655440000}}',
      '550e8400-e29b-41d4-a716-446655440000 ',
      '550e8400e29b41d4a71644665544000g',
    ];
    for (const value of invalid) expect(isValidUuid(value), value).toBe(false);
    expect(isValidUuid(null as unknown as string)).toBe(false);
    expect(isValidUuid(undefined as unknown as string)).toBe(false);
    expect(isValidUuid(123 as unknown as string)).toBe(false);
  });
});

describe('formatUuid', () => {
  const canonical = '550e8400-e29b-41d4-a716-446655440000';

  it('normalizes and reformats UUIDs', () => {
    expect(formatUuid('550E8400-E29B-41D4-A716-446655440000')).toBe(canonical);
    expect(formatUuid(`{${canonical}}`)).toBe(canonical);
    expect(formatUuid('550e8400e29b41d4a716446655440000')).toBe(canonical);
    expect(formatUuid(canonical, { uppercase: true })).toBe('550E8400-E29B-41D4-A716-446655440000');
    expect(formatUuid(canonical, { noDashes: true })).toBe('550e8400e29b41d4a716446655440000');
    expect(formatUuid(canonical, { braces: true })).toBe(`{${canonical}}`);
    expect(formatUuid(canonical, { uppercase: true, noDashes: true, braces: true })).toBe(
      '{550E8400E29B41D4A716446655440000}',
    );
  });

  it('throws for invalid UUID input', () => {
    expect(() => formatUuid('nope')).toThrow(/Invalid UUID/);
    expect(() => formatUuid('')).toThrow(/Invalid UUID/);
    expect(() => formatUuid(123 as unknown as string)).toThrow(/Invalid UUID/);
  });
});

describe('generateToken', () => {
  it('generates URL-safe tokens of the requested length', () => {
    const token = generateToken();
    expect(token).toHaveLength(21);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);

    for (const length of [0, 1, 8, 16, 32, 64, 256]) {
      const value = generateToken(length);
      expect(value).toHaveLength(length);
      if (length > 0) expect(value).toMatch(/^[A-Za-z0-9_-]+$/);
    }
  });

  it('produces unique tokens', () => {
    const tokens = new Set<string>();
    for (let i = 0; i < 300; i += 1) tokens.add(generateToken(16));
    expect(tokens.size).toBe(300);
  });

  it('supports custom alphabets', () => {
    for (const token of [generateToken(200, 'abc'), generateToken(500, 'abcdefghij')]) {
      const allowed = token.length === 200 ? 'abc' : 'abcdefghij';
      for (const char of token) expect(allowed).toContain(char);
    }
    expect(generateToken(10, 'x')).toBe('xxxxxxxxxx');
    expect(generateToken(0, 'abc')).toBe('');
  });

  it('validates length and alphabet', () => {
    expect(MAX_TOKEN_LENGTH).toBe(1024);
    expect(() => generateToken(-1)).toThrow(RangeError);
    expect(() => generateToken(2.5)).toThrow(RangeError);
    expect(() => generateToken(Number.NaN)).toThrow(RangeError);
    expect(() => generateToken(MAX_TOKEN_LENGTH + 1)).toThrow(RangeError);
    expect(() => generateToken(8, '')).toThrow(/alphabet/);
    expect(() => generateToken(8, 5 as unknown as string)).toThrow(/alphabet/);
  });
});
