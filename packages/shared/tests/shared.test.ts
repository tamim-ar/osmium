import { describe, expect, it } from 'vitest';
import { AppError, createLogger, isAppError, newId, redactSecrets, redactValue, truncate, type LogRecord } from '../src';

describe('AppError', () => {
  it('creates typed errors with status codes', () => {
    const error = AppError.notFound('Project', 'p1');
    expect(isAppError(error)).toBe(true);
    expect(error.status).toBe(404);
    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toContain('p1');
  });
});

describe('redactSecrets', () => {
  it('redacts common credential formats', () => {
    const input = [
      'token ghp_abcdefghijklmnopqrstuvwxyz0123456789 end',
      'groq gsk_abcdefghijklmnopqrstuvwxyz0123456789',
      'Authorization: Bearer abcdefghijklmnopqrstuvwxyz.123456.signature',
      'postgres://admin:supersecret@db.local:5432/app',
      'API_KEY=my-super-secret-value-123',
      'const password = "hunter2hunter2";',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    ].join('\n');
    const result = redactSecrets(input);
    expect(result.text).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(result.text).not.toContain('gsk_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(result.text).not.toContain('supersecret');
    expect(result.text).not.toContain('my-super-secret-value-123');
    expect(result.text).not.toContain('hunter2hunter2');
    expect(result.text).not.toContain('SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c');
    expect(result.redactedCount).toBeGreaterThanOrEqual(6);
    expect(result.categories).toEqual(expect.arrayContaining(['github-token', 'groq-key', 'url-credentials']));
  });

  it('leaves harmless text untouched', () => {
    const result = redactSecrets('function add(a, b) { return a + b; }');
    expect(result.text).toBe('function add(a, b) { return a + b; }');
    expect(result.redactedCount).toBe(0);
  });

  it('redacts private key blocks', () => {
    const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----';
    expect(redactSecrets(key).text).toBe('[REDACTED PRIVATE KEY]');
  });
});

describe('redactValue', () => {
  it('redacts sensitive keys deeply and query string secrets in strings', () => {
    const redacted = redactValue({
      name: 'demo',
      apiKey: 'plain-value',
      nested: { password: 'p@ss', note: 'see https://x.test/?token=abc123&x=1' },
      headers: { Authorization: 'Bearer xyz' },
    });
    expect(redacted.name).toBe('demo');
    expect(redacted.apiKey).toBe('[REDACTED]');
    expect(redacted.nested.password).toBe('[REDACTED]');
    expect(redacted.nested.note).toContain('token=[REDACTED]');
    expect(redacted.headers.Authorization).toBe('[REDACTED]');
  });
});

describe('logger', () => {
  it('emits structured records and respects level', () => {
    const records: LogRecord[] = [];
    const logger = createLogger('test', { level: 'info', sink: (r) => records.push(r) });
    logger.debug('hidden');
    logger.info('visible', { a: 1 });
    logger.child('sub').error('boom');
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ level: 'info', scope: 'test', message: 'visible', data: { a: 1 } });
    expect(records[1]).toMatchObject({ level: 'error', scope: 'test:sub' });
  });
});

describe('utils', () => {
  it('generates unique ids and truncates', () => {
    expect(newId('x')).not.toBe(newId('x'));
    expect(truncate('abcdefghij', 5)).toBe('abcde');
    expect(truncate('abc', 10)).toBe('abc');
  });
});
