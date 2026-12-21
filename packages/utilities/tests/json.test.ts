import { describe, expect, it } from 'vitest';
import { compareJson, formatJson, jsonType, minifyJson, validateJson } from '../src';

describe('formatJson', () => {
  it('pretty-prints with 2 spaces by default', () => {
    const result = formatJson('{"b":1,"a":[2,3]}');
    expect(result).toEqual({
      ok: true,
      output: '{\n  "b": 1,\n  "a": [\n    2,\n    3\n  ]\n}',
    });
  });

  it('sorts object keys recursively when sortKeys is enabled', () => {
    const result = formatJson('{"b":1,"a":[{"z":1,"y":2}],"c":{"n":0,"m":1}}', { sortKeys: true });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.output).toBe(
        [
          '{',
          '  "a": [',
          '    {',
          '      "y": 2,',
          '      "z": 1',
          '    }',
          '  ],',
          '  "b": 1,',
          '  "c": {',
          '    "m": 1,',
          '    "n": 0',
          '  }',
          '}',
        ].join('\n'),
      );
    }
  });

  it('respects custom and clamped indentation', () => {
    const four = formatJson('{"a":1}', { indent: 4 });
    expect(four).toEqual({ ok: true, output: '{\n    "a": 1\n}' });
    const zero = formatJson('{"a": [1, 2]}', { indent: 0 });
    expect(zero).toEqual({ ok: true, output: '{"a":[1,2]}' });
    const negative = formatJson('{"a":1}', { indent: -3 });
    expect(negative).toEqual({ ok: true, output: '{"a":1}' });
  });

  it('reports errors with line and column for invalid JSON', () => {
    const trailingComma = formatJson('{\n  "a": 1,\n}');
    expect(trailingComma.ok).toBe(false);
    if (!trailingComma.ok) {
      expect(trailingComma.error.length).toBeGreaterThan(0);
      expect(trailingComma.line).toBe(3);
      expect(trailingComma.column).toBe(1);
    }

    const missingValue = formatJson('{"a": }');
    expect(missingValue.ok).toBe(false);
    if (!missingValue.ok) {
      expect(missingValue.line).toBe(1);
      expect(missingValue.column).toBe(7);
    }

    const truncated = formatJson('[1, 2');
    expect(truncated.ok).toBe(false);
    if (!truncated.ok) {
      expect(truncated.line).toBe(1);
      expect(truncated.column).toBe(6);
    }
  });

  it('rejects empty and non-string input', () => {
    const empty = formatJson('   ');
    expect(empty).toMatchObject({ ok: false, error: 'Input is empty.', line: 1, column: 1 });
    const bad = formatJson(42 as unknown as string);
    expect(bad).toEqual({ ok: false, error: 'Input must be a string.' });
  });
});

describe('minifyJson', () => {
  it('removes insignificant whitespace', () => {
    const input = '{\n  "name": "demo",\n  "tags": [ "a", "b" ],\n  "ok": true\n}';
    expect(minifyJson(input)).toEqual({ ok: true, output: '{"name":"demo","tags":["a","b"],"ok":true}' });
  });

  it('preserves whitespace inside strings', () => {
    expect(minifyJson('{ "msg" : "hello   world" }')).toEqual({ ok: true, output: '{"msg":"hello   world"}' });
  });

  it('returns the error shape on invalid input', () => {
    const result = minifyJson('{ nope }');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeTruthy();
      expect(result.line).toBe(1);
      expect(result.column).toBe(3);
    }
  });
});

describe('validateJson', () => {
  it('accepts valid JSON documents of every top-level kind', () => {
    for (const input of ['{}', '[]', '"text"', '42', 'true', 'null', '{"nested":[1,{"x":null}]}']) {
      const result = validateJson(input);
      expect(result).toEqual({ valid: true });
    }
  });

  it('reports errors with location for invalid documents', () => {
    const result = validateJson('{\n  "a": 1,\n}');
    expect(result.valid).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.line).toBe(3);
    expect(result.column).toBe(1);
  });

  it('locates a bad literal in the fallback scanner', () => {
    const result = validateJson('{\n  "a": tru\n}');
    expect(result.valid).toBe(false);
    expect(result.line).toBe(2);
    expect(result.column).toBe(8);
  });

  it('flags empty input', () => {
    expect(validateJson('')).toEqual({ valid: false, error: 'Input is empty.', line: 1, column: 1 });
  });
});

describe('jsonType', () => {
  it('classifies JSON values', () => {
    expect(jsonType(null)).toBe('null');
    expect(jsonType([1, 2])).toBe('array');
    expect(jsonType({ a: 1 })).toBe('object');
    expect(jsonType('x')).toBe('string');
    expect(jsonType(1.5)).toBe('number');
    expect(jsonType(false)).toBe('boolean');
  });

  it('maps non-JSON values to null', () => {
    expect(jsonType(undefined)).toBe('null');
    expect(jsonType(() => 1)).toBe('null');
    expect(jsonType(Symbol('s'))).toBe('null');
  });
});

describe('compareJson', () => {
  it('returns an empty list for deeply equal values regardless of key order', () => {
    expect(compareJson({ a: 1, b: [1, 2, { c: 3 }] }, { b: [1, 2, { c: 3 }], a: 1 })).toEqual([]);
    expect(compareJson(null, null)).toEqual([]);
    expect(compareJson('same', 'same')).toEqual([]);
  });

  it('reports changed primitives', () => {
    expect(compareJson({ a: 1, b: 2 }, { a: 1, b: 3 })).toEqual([{ path: '$.b', kind: 'changed', left: 2, right: 3 }]);
    expect(compareJson('old', 'new')).toEqual([{ path: '$', kind: 'changed', left: 'old', right: 'new' }]);
  });

  it('reports added and removed keys in sorted order', () => {
    expect(compareJson({ b: 1, a: 2 }, { c: 3, a: 2 })).toEqual([
      { path: '$.b', kind: 'removed', left: 1 },
      { path: '$.c', kind: 'added', right: 3 },
    ]);
  });

  it('reports type changes with both sides', () => {
    expect(compareJson({ a: 1 }, { a: '1' })).toEqual([{ path: '$.a', kind: 'type_changed', left: 1, right: '1' }]);
    expect(compareJson([1], { 0: 1 })).toEqual([{ path: '$', kind: 'type_changed', left: [1], right: { 0: 1 } }]);
    expect(compareJson(null, {})).toEqual([{ path: '$', kind: 'type_changed', left: null, right: {} }]);
    expect(compareJson({ a: {} }, { a: [] })).toEqual([{ path: '$.a', kind: 'type_changed', left: {}, right: [] }]);
  });

  it('compares arrays index by index and reports length differences', () => {
    expect(compareJson({ items: [1, 2, 3] }, { items: [1, 5] })).toEqual([
      { path: '$.items[1]', kind: 'changed', left: 2, right: 5 },
      { path: '$.items[2]', kind: 'removed', left: 3 },
    ]);
    expect(compareJson([1], [1, 2, 3])).toEqual([
      { path: '$[1]', kind: 'added', right: 2 },
      { path: '$[2]', kind: 'added', right: 3 },
    ]);
  });

  it('walks nested objects and arrays with JSONPath-like paths', () => {
    const left = {
      user: { name: 'Ada', age: 36 },
      items: [{ id: 1, tags: ['a'] }, { id: 2 }],
    };
    const right = {
      user: { name: 'Grace', age: 36 },
      items: [{ id: 1, tags: ['a', 'b'] }, { id: 3 }],
    };
    expect(compareJson(left, right)).toEqual([
      { path: '$.items[0].tags[1]', kind: 'added', right: 'b' },
      { path: '$.items[1].id', kind: 'changed', left: 2, right: 3 },
      { path: '$.user.name', kind: 'changed', left: 'Ada', right: 'Grace' },
    ]);
  });

  it('uses bracket notation for keys that are not identifiers', () => {
    expect(compareJson({ 'first name': 'a', 'kebab-key': 1 }, { 'first name': 'b', 'kebab-key': 1 })).toEqual([
      { path: '$["first name"]', kind: 'changed', left: 'a', right: 'b' },
    ]);
  });

  it('treats nested objects and arrays as added or removed whole values', () => {
    expect(compareJson({}, { config: { retries: 3 } })).toEqual([
      { path: '$.config', kind: 'added', right: { retries: 3 } },
    ]);
  });
});
