import { describe, expect, it } from 'vitest';
import { parseEnvContent, validateEnvContent, type EnvEntry } from '../src';

describe('parseEnvContent', () => {
  it('parses basic, exported, quoted and empty entries while skipping comments and blank lines', () => {
    const content = [
      '# App configuration',
      '',
      'NODE_ENV=production',
      'PORT=3000',
      'export DEBUG=true',
      'APP_NAME="My App"',
      "SINGLE='literal \\n value'",
      'EMPTY=',
    ].join('\n');
    const result = parseEnvContent(content);
    expect(result.errors).toEqual([]);
    expect(result.entries).toEqual([
      { key: 'NODE_ENV', value: 'production', line: 3, quote: 'none', hasInlineComment: false },
      { key: 'PORT', value: '3000', line: 4, quote: 'none', hasInlineComment: false },
      { key: 'DEBUG', value: 'true', line: 5, quote: 'none', hasInlineComment: false },
      { key: 'APP_NAME', value: 'My App', line: 6, quote: 'double', hasInlineComment: false },
      { key: 'SINGLE', value: 'literal \\n value', line: 7, quote: 'single', hasInlineComment: false },
      { key: 'EMPTY', value: '', line: 8, quote: 'none', hasInlineComment: false },
    ]);
  });

  it('handles inline comments, hash characters in values and escapes', () => {
    const content = [
      'URL=https://example.com/#section',
      'COLOR=#fff',
      'GREETING=hello world # trailing comment',
      'QUOTED="value # not a comment" # real comment',
      'WITH_HASH="abc"#no-space',
      'SPACED=  padded value   ',
      'INNER_QUOTES=foo"bar',
      'KEEP_SPACES="  keep  "',
      'ESCAPED="line1\\nline2\\t\\\\ \\"quoted\\" \\$5"',
      'UNKNOWN_ESCAPE="a\\db"',
      "SINGLE='text' # comment",
    ].join('\n');
    const result = parseEnvContent(content);
    expect(result.errors).toEqual([]);
    const byKey = new Map(result.entries.map((entry) => [entry.key, entry]));

    expect(byKey.get('URL')).toMatchObject({ value: 'https://example.com/#section', quote: 'none', hasInlineComment: false });
    expect(byKey.get('COLOR')).toMatchObject({ value: '#fff', hasInlineComment: false });
    expect(byKey.get('GREETING')).toMatchObject({ value: 'hello world', quote: 'none', hasInlineComment: true });
    expect(byKey.get('QUOTED')).toMatchObject({
      value: 'value # not a comment',
      quote: 'double',
      hasInlineComment: true,
    });
    expect(byKey.get('WITH_HASH')).toMatchObject({ value: 'abc', quote: 'double', hasInlineComment: true });
    expect(byKey.get('SPACED')).toMatchObject({ value: 'padded value', hasInlineComment: false });
    expect(byKey.get('INNER_QUOTES')).toMatchObject({ value: 'foo"bar', quote: 'none' });
    expect(byKey.get('KEEP_SPACES')).toMatchObject({ value: '  keep  ', quote: 'double' });
    expect(byKey.get('ESCAPED')?.value).toBe('line1\nline2\t\\ "quoted" $5');
    expect(byKey.get('UNKNOWN_ESCAPE')?.value).toBe('a\\db');
    expect(byKey.get('SINGLE')).toMatchObject({ value: 'text', quote: 'single', hasInlineComment: true });

    const commented = parseEnvContent('EMPTY_WITH_COMMENT= # nothing here');
    expect(commented.entries).toEqual([
      { key: 'EMPTY_WITH_COMMENT', value: '', line: 1, quote: 'none', hasInlineComment: true },
    ]);
  });

  it('normalizes CRLF line endings and strips a UTF-8 BOM', () => {
    const result = parseEnvContent('\uFEFF# header\r\n\r\nA=1\r\nB="two"\r\n');
    expect(result.errors).toEqual([]);
    expect(result.entries).toEqual([
      { key: 'A', value: '1', line: 3, quote: 'none', hasInlineComment: false },
      { key: 'B', value: 'two', line: 4, quote: 'double', hasInlineComment: false },
    ]);
  });

  it('keeps the last value of duplicate keys and marks duplicateOf', () => {
    const result = parseEnvContent('FOO=1\nBAR=2\nFOO=3\nFOO=4');
    expect(result.entries).toEqual([
      { key: 'BAR', value: '2', line: 2, quote: 'none', hasInlineComment: false },
      { key: 'FOO', value: '4', line: 4, quote: 'none', hasInlineComment: false, duplicateOf: 3 },
    ]);
    expect(result.errors).toEqual([
      {
        severity: 'error',
        line: 3,
        key: 'FOO',
        message: 'Duplicate key "FOO" (previously defined on line 1); the later value is kept.',
      },
      {
        severity: 'error',
        line: 4,
        key: 'FOO',
        message: 'Duplicate key "FOO" (previously defined on line 3); the later value is kept.',
      },
    ]);
  });

  it('reports invalid lines, invalid key names, unclosed quotes and trailing junk', () => {
    const content = [
      'GOOD=1',
      'NO_EQUALS_HERE',
      '=missing-name',
      '1BAD=value',
      'BAD KEY=value',
      'BAD-KEY=value',
      'UNCLOSED="abc',
      "UNCLOSED_SINGLE='abc",
      'AFTER="abc" trailing',
      'export =nope',
    ].join('\n');
    const result = parseEnvContent(content);
    expect(result.entries).toEqual([{ key: 'GOOD', value: '1', line: 1, quote: 'none', hasInlineComment: false }]);
    expect(result.errors).toEqual([
      { severity: 'error', line: 2, message: 'Invalid line: expected KEY=VALUE.' },
      { severity: 'error', line: 3, message: 'Invalid line: missing variable name before "=".' },
      {
        severity: 'error',
        line: 4,
        message: 'Invalid variable name "1BAD": names must match [A-Za-z_][A-Za-z0-9_]*.',
      },
      {
        severity: 'error',
        line: 5,
        message: 'Invalid variable name "BAD KEY": names must match [A-Za-z_][A-Za-z0-9_]*.',
      },
      {
        severity: 'error',
        line: 6,
        message: 'Invalid variable name "BAD-KEY": names must match [A-Za-z_][A-Za-z0-9_]*.',
      },
      { severity: 'error', line: 7, message: 'Unclosed double-quoted value.' },
      { severity: 'error', line: 8, message: 'Unclosed single-quoted value.' },
      { severity: 'error', line: 9, message: 'Unexpected characters after closing quote: "trailing".' },
      { severity: 'error', line: 10, message: 'Invalid line: missing variable name before "=".' },
    ]);
  });

  it('handles tab-separated export, export-like keys and empty content', () => {
    expect(parseEnvContent('export\tA=1\nexported=2').entries).toEqual([
      { key: 'A', value: '1', line: 1, quote: 'none', hasInlineComment: false },
      { key: 'exported', value: '2', line: 2, quote: 'none', hasInlineComment: false },
    ] as EnvEntry[]);
    expect(parseEnvContent('')).toEqual({ entries: [], errors: [] });
    expect(parseEnvContent('# only a comment\n\n')).toEqual({ entries: [], errors: [] });
    expect(parseEnvContent(null as unknown as string)).toEqual({ entries: [], errors: [] });
  });
});

describe('validateEnvContent', () => {
  it('accepts a valid file with required keys and schema rules', () => {
    const content = [
      'NODE_ENV=production',
      'PORT=3000',
      'DEBUG=false',
      'API_URL=https://api.example.com/v1',
      'APP_NAME="Demo"',
    ].join('\n');
    const report = validateEnvContent(content, {
      requiredKeys: ['NODE_ENV'],
      schema: {
        PORT: { required: true, type: 'number' },
        DEBUG: { type: 'boolean' },
        API_URL: { type: 'url', required: true },
        NODE_ENV: { pattern: '^(development|production|test)$', patternMessage: 'must be development, production or test' },
        APP_NAME: { type: 'string' },
      },
    });
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.summary).toEqual({ total: 5, empty: 0, duplicates: 0, invalidLines: 0 });
    expect(report.entries).toHaveLength(5);
  });

  it('reports missing required keys from options and schema without duplicating schema-required keys', () => {
    const report = validateEnvContent('A=1', {
      requiredKeys: ['A', 'B', 'C'],
      schema: { C: { required: true } },
    });
    expect(report.ok).toBe(false);
    expect(report.issues).toEqual([
      { severity: 'error', line: null, key: 'C', message: 'Missing required key "C".' },
      { severity: 'error', line: null, key: 'B', message: 'Missing required key "B".' },
    ]);
  });

  it('flags required keys with empty values', () => {
    const viaOptions = validateEnvContent('A=', { requiredKeys: ['A'] });
    expect(viaOptions.ok).toBe(false);
    expect(viaOptions.issues).toEqual([
      { severity: 'warning', line: 1, key: 'A', message: '"A" has an empty value.' },
      { severity: 'error', line: 1, key: 'A', message: '"A" is required but has an empty value.' },
    ]);

    const viaSchema = validateEnvContent('A=', { schema: { A: { required: true } } });
    expect(viaSchema.ok).toBe(false);
    expect(viaSchema.issues).toContainEqual({
      severity: 'error',
      line: 1,
      key: 'A',
      message: '"A" is required but has an empty value.',
    });
  });

  it('warns about empty values without failing validation', () => {
    const report = validateEnvContent('EMPTY=\nPRESENT=1\nALSO_EMPTY=""');
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([
      { severity: 'warning', line: 1, key: 'EMPTY', message: '"EMPTY" has an empty value.' },
      { severity: 'warning', line: 3, key: 'ALSO_EMPTY', message: '"ALSO_EMPTY" has an empty value.' },
    ]);
    expect(report.summary).toEqual({ total: 3, empty: 2, duplicates: 0, invalidLines: 0 });
  });

  it('validates number, boolean and url types', () => {
    const good = validateEnvContent(
      ['NUM=42', 'NEG=-3.14', 'SCI=1e5', 'FRAC=.5', 'FLAG=true', 'FLAG2=FALSE', 'FLAG3=1', 'FLAG4=0', 'URL=https://example.com', 'URL2=http://localhost:3000/a?b=1'].join('\n'),
      {
        schema: {
          NUM: { type: 'number' },
          NEG: { type: 'number' },
          SCI: { type: 'number' },
          FRAC: { type: 'number' },
          FLAG: { type: 'boolean' },
          FLAG2: { type: 'boolean' },
          FLAG3: { type: 'boolean' },
          FLAG4: { type: 'boolean' },
          URL: { type: 'url' },
          URL2: { type: 'url' },
        },
      },
    );
    expect(good.ok).toBe(true);
    expect(good.issues).toEqual([]);

    const bad = validateEnvContent(
      ['NUM=abc', 'NUM2=12px', 'FLAG=yes', 'URL=ftp://example.com', 'URL2=not a url'].join('\n'),
      {
        schema: {
          NUM: { type: 'number' },
          NUM2: { type: 'number' },
          FLAG: { type: 'boolean' },
          URL: { type: 'url' },
          URL2: { type: 'url' },
        },
      },
    );
    expect(bad.ok).toBe(false);
    expect(bad.issues).toEqual([
      { severity: 'error', line: 1, key: 'NUM', message: '"NUM" must be a number (got "abc").' },
      { severity: 'error', line: 2, key: 'NUM2', message: '"NUM2" must be a number (got "12px").' },
      { severity: 'error', line: 3, key: 'FLAG', message: '"FLAG" must be a boolean (true, false, 1 or 0).' },
      { severity: 'error', line: 4, key: 'URL', message: '"URL" must be a valid http(s) URL.' },
      { severity: 'error', line: 5, key: 'URL2', message: '"URL2" must be a valid http(s) URL.' },
    ]);
  });

  it('skips type and pattern checks for empty values', () => {
    const report = validateEnvContent('PORT=', { schema: { PORT: { type: 'number', pattern: '^\\d+$' } } });
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([{ severity: 'warning', line: 1, key: 'PORT', message: '"PORT" has an empty value.' }]);
  });

  it('validates patterns, custom messages and invalid pattern configuration', () => {
    const passing = validateEnvContent('VERSION=v1.2', {
      schema: { VERSION: { pattern: '^v\\d+\\.\\d+$', patternMessage: 'must look like v1.2' } },
    });
    expect(passing.ok).toBe(true);

    const failing = validateEnvContent('VERSION=1.2', {
      schema: { VERSION: { pattern: '^v\\d+\\.\\d+$', patternMessage: 'must look like v1.2' } },
    });
    expect(failing.ok).toBe(false);
    expect(failing.issues).toEqual([
      { severity: 'error', line: 1, key: 'VERSION', message: 'must look like v1.2' },
    ]);

    const defaultMessage = validateEnvContent('CODE=abc', { schema: { CODE: { pattern: '^\\d+$' } } });
    expect(defaultMessage.issues).toEqual([
      { severity: 'error', line: 1, key: 'CODE', message: '"CODE" does not match pattern /^\\d+$/.' },
    ]);

    const broken = validateEnvContent('CODE=abc', { schema: { CODE: { pattern: '[' } } });
    expect(broken.ok).toBe(false);
    expect(broken.issues).toHaveLength(1);
    expect(broken.issues[0]).toMatchObject({ severity: 'error', line: null, key: 'CODE' });
    expect(broken.issues[0].message).toContain('Invalid pattern configured for "CODE"');
  });

  it('warns about literal secrets without failing validation', () => {
    const content = ['DB_PASSWORD=hunter2', 'JWT_SECRET="s3cr3t"', 'API_KEY=abc', 'TOKEN_TTL=3600', 'TOKEN=', 'APP_NAME=demo'].join('\n');
    const report = validateEnvContent(content);
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([
      { severity: 'warning', line: 1, key: 'DB_PASSWORD', message: '"DB_PASSWORD" contains a literal secret; prefer secret storage.' },
      { severity: 'warning', line: 2, key: 'JWT_SECRET', message: '"JWT_SECRET" contains a literal secret; prefer secret storage.' },
      { severity: 'warning', line: 3, key: 'API_KEY', message: '"API_KEY" contains a literal secret; prefer secret storage.' },
      { severity: 'warning', line: 4, key: 'TOKEN_TTL', message: '"TOKEN_TTL" contains a literal secret; prefer secret storage.' },
      { severity: 'warning', line: 5, key: 'TOKEN', message: '"TOKEN" has an empty value.' },
    ]);
  });

  it('warns about trailing whitespace on non-empty lines', () => {
    const report = validateEnvContent('A=1  \nB=2\n# comment \n\nC="x"\t\n');
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([
      { severity: 'warning', line: 1, key: 'A', message: 'Line has trailing whitespace.' },
      { severity: 'warning', line: 3, message: 'Line has trailing whitespace.' },
      { severity: 'warning', line: 5, key: 'C', message: 'Line has trailing whitespace.' },
    ]);
  });

  it('summarizes duplicates, invalid lines and empty values while keeping parse errors', () => {
    const report = validateEnvContent('A=1\nA=2\nBAD LINE\nB=\nB=ok\nC=\n', { requiredKeys: ['D'] });
    expect(report.ok).toBe(false);
    expect(report.entries).toEqual([
      { key: 'A', value: '2', line: 2, quote: 'none', hasInlineComment: false, duplicateOf: 1 },
      { key: 'B', value: 'ok', line: 5, quote: 'none', hasInlineComment: false, duplicateOf: 4 },
      { key: 'C', value: '', line: 6, quote: 'none', hasInlineComment: false },
    ]);
    expect(report.summary).toEqual({ total: 3, empty: 1, duplicates: 2, invalidLines: 1 });
    expect(report.issues).toEqual([
      {
        severity: 'error',
        line: 2,
        key: 'A',
        message: 'Duplicate key "A" (previously defined on line 1); the later value is kept.',
      },
      { severity: 'error', line: 3, message: 'Invalid line: expected KEY=VALUE.' },
      {
        severity: 'error',
        line: 5,
        key: 'B',
        message: 'Duplicate key "B" (previously defined on line 4); the later value is kept.',
      },
      { severity: 'warning', line: 6, key: 'C', message: '"C" has an empty value.' },
      { severity: 'error', line: null, key: 'D', message: 'Missing required key "D".' },
    ]);
  });

  it('handles empty content with required keys', () => {
    const report = validateEnvContent('', { requiredKeys: ['API_URL'] });
    expect(report.ok).toBe(false);
    expect(report.entries).toEqual([]);
    expect(report.summary).toEqual({ total: 0, empty: 0, duplicates: 0, invalidLines: 0 });
    expect(report.issues).toEqual([{ severity: 'error', line: null, key: 'API_URL', message: 'Missing required key "API_URL".' }]);
  });
});
