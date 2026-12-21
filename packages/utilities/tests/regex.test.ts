import { describe, expect, it } from 'vitest';
import { ALLOWED_REGEX_FLAGS, MAX_REGEX_MATCHES, replaceRegex, testRegex } from '../src';

describe('testRegex', () => {
  it('collects all global matches with indices and capture groups', () => {
    const result = testRegex('(\\d+)-(\\d+)', 'g', '10-20 and 30-40');
    expect(result).toEqual({
      ok: true,
      truncated: false,
      matches: [
        { match: '10-20', index: 0, groups: ['10', '20'], namedGroups: {} },
        { match: '30-40', index: 10, groups: ['30', '40'], namedGroups: {} },
      ],
    });
  });

  it('returns only the first match without the g flag', () => {
    const result = testRegex('\\d+', '', 'a1 b22 c333');
    expect(result).toEqual({
      ok: true,
      truncated: false,
      matches: [{ match: '1', index: 1, groups: [], namedGroups: {} }],
    });
  });

  it('exposes named capture groups', () => {
    const result = testRegex('(?<year>\\d{4})-(?<month>\\d{2})', 'g', '2024-01 and 2025-12');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.matches).toHaveLength(2);
    expect(result.matches[0]).toEqual({
      match: '2024-01',
      index: 0,
      groups: ['2024', '01'],
      namedGroups: { year: '2024', month: '01' },
    });
    expect(result.matches[1].namedGroups).toEqual({ year: '2025', month: '12' });
    expect(result.matches[1].index).toBe(12);
  });

  it('reports non-participating groups as empty strings / undefined named groups', () => {
    const positional = testRegex('(a)|(b)', 'g', 'a b');
    expect(positional.ok).toBe(true);
    if (positional.ok) {
      expect(positional.matches.map((m) => m.groups)).toEqual([
        ['a', ''],
        ['', 'b'],
      ]);
    }

    const named = testRegex('(?<x>a)|(?<y>b)', 'g', 'a b');
    expect(named.ok).toBe(true);
    if (named.ok) {
      expect(named.matches[0].namedGroups).toEqual({ x: 'a', y: undefined });
      expect(named.matches[1].namedGroups).toEqual({ x: undefined, y: 'b' });
      expect('y' in named.matches[0].namedGroups).toBe(true);
    }
  });

  it('supports the i, m, s, u and d flags', () => {
    const insensitive = testRegex('hello', 'gi', 'Hello HELLO');
    expect(insensitive.ok && insensitive.matches.map((m) => m.match)).toEqual(['Hello', 'HELLO']);

    const multiline = testRegex('^b', 'gm', 'a\nb');
    expect(multiline.ok && multiline.matches).toEqual([{ match: 'b', index: 2, groups: [], namedGroups: {} }]);

    const dotAll = testRegex('a.b', 's', 'a\nb');
    expect(dotAll.ok && dotAll.matches[0].match).toBe('a\nb');

    const unicode = testRegex('\\p{Letter}+', 'gu', 'héllo 123 wörld');
    expect(unicode.ok && unicode.matches.map((m) => m.match)).toEqual(['héllo', 'wörld']);

    const indices = testRegex('a(b)', 'd', 'ab');
    expect(indices.ok && indices.matches[0]).toMatchObject({ match: 'ab', index: 0, groups: ['b'] });
  });

  it('advances past zero-length matches without hanging', () => {
    const result = testRegex('a*', 'g', 'baaac');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.truncated).toBe(false);
    expect(result.matches.map((m) => [m.index, m.match])).toEqual([
      [0, ''],
      [1, 'aaa'],
      [4, ''],
      [5, ''],
    ]);
  });

  it('advances by code point for zero-length matches in unicode mode', () => {
    // Mirrors String.prototype.matchAll: the emoji occupies two UTF-16 units (indices 0 and 2).
    const result = testRegex('', 'gu', '🚀');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.matches.map((m) => m.index)).toEqual([0, 2]);

    const ascii = testRegex('', 'g', 'ab');
    expect(ascii.ok && ascii.matches.map((m) => m.index)).toEqual([0, 1, 2]);
  });

  it('caps matches at MAX_REGEX_MATCHES and sets truncated', () => {
    expect(MAX_REGEX_MATCHES).toBe(1000);
    expect(ALLOWED_REGEX_FLAGS).toEqual(['d', 'g', 'i', 'm', 's', 'u', 'y']);

    const capped = testRegex('', 'g', 'x'.repeat(1500));
    expect(capped.ok).toBe(true);
    if (capped.ok) {
      expect(capped.matches).toHaveLength(1000);
      expect(capped.truncated).toBe(true);
      expect(capped.matches[999].index).toBe(999);
    }

    const exact = testRegex('', 'g', 'x'.repeat(999));
    expect(exact.ok).toBe(true);
    if (exact.ok) {
      expect(exact.matches).toHaveLength(1000);
      expect(exact.truncated).toBe(false);
    }
  });

  it('reports invalid patterns and flags as errors', () => {
    const badPattern = testRegex('(abc', 'g', 'abc');
    expect(badPattern.ok).toBe(false);
    if (!badPattern.ok) expect(badPattern.error).toContain('Invalid regular expression');

    const badFlag = testRegex('abc', 'x', 'abc');
    expect(badFlag.ok).toBe(false);
    if (!badFlag.ok) expect(badFlag.error).toBe('Invalid regular expression flag "x" (allowed: d, g, i, m, s, u, y).');

    const vFlag = testRegex('abc', 'v', 'abc');
    expect(vFlag.ok).toBe(false);

    const duplicate = testRegex('abc', 'gg', 'abc');
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.error).toBe('Duplicate regular expression flag "g".');

    expect(testRegex(123 as unknown as string, 'g', 'abc')).toEqual({ ok: false, error: 'Pattern must be a string.' });
    expect(testRegex('a', null as unknown as string, 'abc')).toEqual({ ok: false, error: 'Flags must be a string.' });
    expect(testRegex('a', 'g', undefined as unknown as string)).toEqual({ ok: false, error: 'Input must be a string.' });
  });
});

describe('replaceRegex', () => {
  it('replaces all matches when g is set and the first match otherwise', () => {
    expect(replaceRegex('a', 'g', 'banana', 'X')).toEqual({ ok: true, output: 'bXnXnX' });
    expect(replaceRegex('a', '', 'banana', 'X')).toEqual({ ok: true, output: 'bXnana' });
    expect(replaceRegex('\\d+', 'g', 'a1b22c', '#')).toEqual({ ok: true, output: 'a#b#c' });
  });

  it('supports capture group references and $& in the replacement', () => {
    expect(replaceRegex('(\\w+)@(\\w+)', 'g', 'a@b c@d', '$2:$1')).toEqual({ ok: true, output: 'b:a d:c' });
    expect(replaceRegex('cat', 'g', 'cat dog', '[$&]')).toEqual({ ok: true, output: '[cat] dog' });
    expect(replaceRegex('o', 'gi', 'Foo BOO', '0')).toEqual({ ok: true, output: 'F00 B00' });
  });

  it('treats a replacement with no special tokens literally', () => {
    expect(replaceRegex('x', 'g', 'x-x', '')).toEqual({ ok: true, output: '-' });
  });

  it('returns errors for invalid patterns, flags and arguments', () => {
    const badPattern = replaceRegex('[a-', 'g', 'abc', 'x');
    expect(badPattern.ok).toBe(false);
    if (!badPattern.ok) expect(badPattern.error).toContain('Invalid regular expression');

    const badFlag = replaceRegex('a', 'q', 'abc', 'x');
    expect(badFlag.ok).toBe(false);
    if (!badFlag.ok) expect(badFlag.error).toContain('Invalid regular expression flag "q"');

    expect(replaceRegex('a', 'g', 5 as unknown as string, 'x')).toEqual({ ok: false, error: 'Input must be a string.' });
    expect(replaceRegex('a', 'g', 'abc', 5 as unknown as string)).toEqual({ ok: false, error: 'Replacement must be a string.' });
  });
});
