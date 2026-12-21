import { describe, expect, it } from 'vitest';
import {
  buildQueryString,
  decodeBase64,
  decodeBase64Url,
  decodeUrl,
  decodeUrlComponent,
  encodeBase64,
  encodeBase64Url,
  encodeUrl,
  encodeUrlComponent,
  parseQueryString,
} from '../src';

describe('Base64 encoding', () => {
  it('matches RFC 4648 test vectors', () => {
    expect(encodeBase64('')).toBe('');
    expect(encodeBase64('f')).toBe('Zg==');
    expect(encodeBase64('fo')).toBe('Zm8=');
    expect(encodeBase64('foo')).toBe('Zm9v');
    expect(encodeBase64('foob')).toBe('Zm9vYg==');
    expect(encodeBase64('fooba')).toBe('Zm9vYmE=');
    expect(encodeBase64('foobar')).toBe('Zm9vYmFy');
  });

  it('encodes UTF-8 text safely (no btoa Unicode pitfalls)', () => {
    expect(encodeBase64('héllo')).toBe('aMOpbGxv');
    expect(encodeBase64('Hello, 世界! 🚀')).toBe('SGVsbG8sIOS4lueVjCEg8J+agA==');
  });

  it('encodes raw bytes and pads correctly', () => {
    expect(encodeBase64(new Uint8Array([0, 255, 16]))).toBe('AP8Q');
    expect(encodeBase64(new Uint8Array([0xfb]))).toBe('+w==');
    expect(encodeBase64(new Uint8Array([]))).toBe('');
  });

  it('supports the URL-safe alphabet without padding', () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0xfe]);
    expect(encodeBase64(bytes)).toBe('+//+');
    expect(encodeBase64(bytes, { urlSafe: true })).toBe('-__-');
    expect(encodeBase64Url(bytes)).toBe('-__-');
    expect(encodeBase64Url(new Uint8Array([0xfb]))).toBe('-w');
    expect(encodeBase64(new Uint8Array([0xfb]), { urlSafe: true, padding: true })).toBe('-w==');
  });
});

describe('Base64 decoding', () => {
  it('decodes back to text and bytes', () => {
    const result = decodeBase64('aMOpbGxv');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toBe('héllo');
      expect(Array.from(result.bytes)).toEqual(Array.from(new TextEncoder().encode('héllo')));
    }
  });

  it('round-trips Unicode text', () => {
    const text = 'Hello, 世界! 🚀 line1\nline2';
    const decoded = decodeBase64(encodeBase64(text));
    expect(decoded.ok && decoded.text).toBe(text);
    const urlDecoded = decodeBase64Url(encodeBase64Url(text));
    expect(urlDecoded.ok && urlDecoded.text).toBe(text);
  });

  it('tolerates whitespace, newlines and missing padding', () => {
    for (const [encoded, expected] of [
      ['Zm9v\nYmFy', 'foobar'],
      [' Zm9v YmFy ', 'foobar'],
      ['Zm9v\r\nYmFy\t', 'foobar'],
      ['Zg', 'f'],
      ['Zm8', 'fo'],
      ['Zm9vYg', 'foob'],
      ['Zm9vYmE', 'fooba'],
    ] as const) {
      const result = decodeBase64(encoded);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.text).toBe(expected);
    }
  });

  it('accepts the URL-safe alphabet by default and rejects it when urlSafe is false', () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0xfe]);
    const urlSafe = decodeBase64Url('-__-');
    expect(urlSafe.ok).toBe(true);
    if (urlSafe.ok) expect(Array.from(urlSafe.bytes)).toEqual([0xfb, 0xff, 0xfe]);
    expect(Array.from((decodeBase64('-__-') as { ok: true; bytes: Uint8Array }).bytes)).toEqual([0xfb, 0xff, 0xfe]);

    const strict = decodeBase64('-__-', { urlSafe: false });
    expect(strict.ok).toBe(false);
    if (!strict.ok) expect(strict.error).toContain('Invalid standard base64 character');
    const strictStandard = decodeBase64(encodeBase64(bytes), { urlSafe: false });
    expect(strictStandard.ok).toBe(true);
  });

  it('returns raw bytes for non-UTF-8 data', () => {
    const result = decodeBase64('AP8Q');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Array.from(result.bytes)).toEqual([0, 255, 16]);
      expect(result.text.length).toBe(3);
    }
  });

  it('decodes the empty string', () => {
    const result = decodeBase64('');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toBe('');
      expect(result.bytes.length).toBe(0);
    }
  });

  it('reports invalid characters and malformed padding', () => {
    const invalidChar = decodeBase64('Zm9v***');
    expect(invalidChar).toEqual({ ok: false, error: 'Invalid base64 character "*" at index 4.' });

    const nonAscii = decodeBase64('Zm9é');
    expect(nonAscii.ok).toBe(false);
    if (!nonAscii.ok) expect(nonAscii.error).toContain('Invalid base64 character');

    const strayPadding = decodeBase64('Zm9v=YmFy');
    expect(strayPadding.ok).toBe(false);
    if (!strayPadding.ok) expect(strayPadding.error).toContain('unexpected "="');

    const truncated = decodeBase64('Z');
    expect(truncated.ok).toBe(false);
    if (!truncated.ok) expect(truncated.error).toContain('truncated');

    const badPadding = decodeBase64('Zg=');
    expect(badPadding.ok).toBe(false);
    if (!badPadding.ok) expect(badPadding.error).toContain('padding');

    const tooMuchPadding = decodeBase64('Zg===');
    expect(tooMuchPadding.ok).toBe(false);

    const notAString = decodeBase64(null as unknown as string);
    expect(notAString).toEqual({ ok: false, error: 'Input must be a string.' });
  });
});

describe('URL encoding', () => {
  it('encodes and decodes URI components', () => {
    const encoded = encodeUrlComponent('a b&c=d/é?x#y');
    expect(encoded).toBe('a%20b%26c%3Dd%2F%C3%A9%3Fx%23y');
    expect(decodeUrlComponent(encoded)).toEqual({ ok: true, text: 'a b&c=d/é?x#y' });
  });

  it('returns an error result for malformed URI components', () => {
    const result = decodeUrlComponent('%E0%A4%A');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Malformed URI component');
  });

  it('encodes full URIs while preserving reserved characters', () => {
    const encoded = encodeUrl('https://example.com/a b?x=1&y=é#frag');
    expect(encoded).toBe('https://example.com/a%20b?x=1&y=%C3%A9#frag');
    expect(decodeUrl(encoded)).toEqual({ ok: true, text: 'https://example.com/a b?x=1&y=é#frag' });
  });

  it('returns an error result for malformed full URIs', () => {
    const result = decodeUrl('https://example.com/%E0%A4%A');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Malformed URI');
  });
});

describe('query strings', () => {
  it('parses pairs, repeated keys, + spaces and valueless keys', () => {
    expect(parseQueryString('?a=1&b=hello+world&a=2&flag&empty=')).toEqual([
      { key: 'a', value: '1' },
      { key: 'b', value: 'hello world' },
      { key: 'a', value: '2' },
      { key: 'flag', value: '' },
      { key: 'empty', value: '' },
    ]);
    expect(parseQueryString('a=1')).toEqual([{ key: 'a', value: '1' }]);
  });

  it('handles empty input and empty segments', () => {
    expect(parseQueryString('')).toEqual([]);
    expect(parseQueryString('?')).toEqual([]);
    expect(parseQueryString('a=1&&b=2&')).toEqual([
      { key: 'a', value: '1' },
      { key: 'b', value: '2' },
    ]);
  });

  it('percent-decodes keys and values and tolerates malformed escapes', () => {
    expect(parseQueryString('q=%E4%BD%A0%E5%A5%BD&x=a%2Bb&a%20b=c+d')).toEqual([
      { key: 'q', value: '你好' },
      { key: 'x', value: 'a+b' },
      { key: 'a b', value: 'c d' },
    ]);
    expect(parseQueryString('bad=%E4%ZZ')).toEqual([{ key: 'bad', value: '%E4%ZZ' }]);
  });

  it('builds encoded query strings and round-trips through the parser', () => {
    expect(
      buildQueryString([
        { key: 'a', value: '1' },
        { key: 'b', value: 'hello world' },
        { key: 'x', value: 'a+b&c' },
        { key: 'n', value: 5 },
        { key: 'ok', value: true },
      ]),
    ).toBe('a=1&b=hello%20world&x=a%2Bb%26c&n=5&ok=true');
    expect(buildQueryString([])).toBe('');

    const pairs = [
      { key: 'q', value: '你好 世界' },
      { key: 'tag', value: 'a&b=c' },
      { key: 'q', value: 'again' },
    ];
    expect(parseQueryString(`?${buildQueryString(pairs)}`)).toEqual(pairs);
  });
});
