import { describe, expect, it } from 'vitest';
import { formatTimestamp, parseTimestamp, relativeTime, toUnix } from '../src';

describe('parseTimestamp', () => {
  it('parses 10-digit Unix seconds', () => {
    const result = parseTimestamp('1700000000');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.seconds).toBe(1_700_000_000);
    expect(result.milliseconds).toBe(1_700_000_000_000);
    expect(result.date.toISOString()).toBe('2023-11-14T22:13:20.000Z');
  });

  it('parses 13-digit Unix milliseconds', () => {
    const result = parseTimestamp('1700000000123');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.milliseconds).toBe(1_700_000_000_123);
    expect(result.seconds).toBe(1_700_000_000);
    expect(result.date.toISOString()).toBe('2023-11-14T22:13:20.123Z');
  });

  it('parses decimal seconds and trims whitespace', () => {
    const result = parseTimestamp('  1700000000.5  ');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.milliseconds).toBe(1_700_000_000_500);
      expect(result.seconds).toBe(1_700_000_000);
    }
  });

  it('parses ISO-8601 strings with explicit timezones', () => {
    const cases: Array<[string, string]> = [
      ['2024-01-15T10:30:00Z', '2024-01-15T10:30:00.000Z'],
      ['2024-01-15T10:30:00z', '2024-01-15T10:30:00.000Z'],
      ['2024-01-15T10:30:00.123Z', '2024-01-15T10:30:00.123Z'],
      ['2024-01-15T10:30:00.5Z', '2024-01-15T10:30:00.500Z'],
      ['2024-01-15T10:30:00.123456Z', '2024-01-15T10:30:00.123Z'],
      ['2024-01-15T12:30:00+02:00', '2024-01-15T10:30:00.000Z'],
      ['2024-01-15T16:00:00+0530', '2024-01-15T10:30:00.000Z'],
      ['2024-01-15T05:30:00-05:00', '2024-01-15T10:30:00.000Z'],
      ['2024-01-15 10:30:00Z', '2024-01-15T10:30:00.000Z'],
      ['2024-01-15T10:30Z', '2024-01-15T10:30:00.000Z'],
    ];
    for (const [input, expectedIso] of cases) {
      const result = parseTimestamp(input);
      expect(result.ok, input).toBe(true);
      if (result.ok) {
        expect(result.date.toISOString(), input).toBe(expectedIso);
        expect(result.milliseconds, input).toBe(result.date.getTime());
        expect(result.seconds, input).toBe(Math.floor(result.milliseconds / 1000));
      }
    }
  });

  it('treats naive date-time strings and common YYYY-MM-DD HH:mm:ss as local time', () => {
    const isoNaive = parseTimestamp('2024-01-15T10:30:00');
    const spaceNaive = parseTimestamp('2024-01-15 10:30:00');
    const expected = new Date(2024, 0, 15, 10, 30, 0, 0).getTime();
    expect(isoNaive.ok).toBe(true);
    expect(spaceNaive.ok).toBe(true);
    if (isoNaive.ok) {
      expect(isoNaive.milliseconds).toBe(expected);
      expect(isoNaive.date.getFullYear()).toBe(2024);
      expect(isoNaive.date.getMonth()).toBe(0);
      expect(isoNaive.date.getDate()).toBe(15);
      expect(isoNaive.date.getHours()).toBe(10);
      expect(isoNaive.date.getMinutes()).toBe(30);
    }
    if (spaceNaive.ok) expect(spaceNaive.milliseconds).toBe(expected);

    const withFraction = parseTimestamp('2024-01-15 10:30:45.250');
    expect(withFraction.ok).toBe(true);
    if (withFraction.ok) expect(withFraction.milliseconds).toBe(new Date(2024, 0, 15, 10, 30, 45, 250).getTime());
  });

  it('treats date-only strings as local midnight', () => {
    const result = parseTimestamp('2024-03-01');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.date.getFullYear()).toBe(2024);
      expect(result.date.getMonth()).toBe(2);
      expect(result.date.getDate()).toBe(1);
      expect(result.date.getHours()).toBe(0);
      expect(result.date.getMinutes()).toBe(0);
      expect(result.date.getSeconds()).toBe(0);
      expect(result.date.getMilliseconds()).toBe(0);
    }
  });

  it('accepts leap days and rejects invalid calendar dates', () => {
    expect(parseTimestamp('2024-02-29').ok).toBe(true);

    const notLeap = parseTimestamp('2023-02-29');
    expect(notLeap.ok).toBe(false);
    if (!notLeap.ok) expect(notLeap.error).toContain('Invalid calendar date');

    const april31 = parseTimestamp('2024-04-31');
    expect(april31.ok).toBe(false);
    if (!april31.ok) expect(april31.error).toContain('Invalid calendar date');
  });

  it('rejects out-of-range date and time components', () => {
    const cases: Array<[string, RegExp]> = [
      ['2024-13-01', /Invalid month/],
      ['2024-00-10', /Invalid month/],
      ['2024-01-32', /Invalid day/],
      ['2024-01-00', /Invalid day/],
      ['2024-01-15T24:00:00Z', /Invalid hour/],
      ['2024-01-15T10:60:00Z', /Invalid minute/],
      ['2024-01-15T10:30:60Z', /Invalid second/],
      ['2024-01-15T10:30:00+25:00', /Invalid timezone offset/],
      ['2024-01-15T10:30:00+02:75', /Invalid timezone offset/],
    ];
    for (const [input, pattern] of cases) {
      const result = parseTimestamp(input);
      expect(result.ok, input).toBe(false);
      if (!result.ok) expect(result.error, input).toMatch(pattern);
    }
  });

  it('rejects empty, ambiguous, malformed and non-string input', () => {
    expect(parseTimestamp('')).toEqual({ ok: false, error: 'Timestamp is empty.' });
    expect(parseTimestamp('   ')).toEqual({ ok: false, error: 'Timestamp is empty.' });
    expect(parseTimestamp(12345 as unknown as string)).toEqual({ ok: false, error: 'Timestamp must be a string.' });

    for (const input of ['hello', '2024-1-5', '15/01/2024', '2024-01-15T10:30:00+02:00 extra', '1700000000.5.5']) {
      const result = parseTimestamp(input);
      expect(result.ok, input).toBe(false);
      if (!result.ok) expect(result.error, input).toContain('Unrecognized timestamp');
    }

    for (const input of ['12345', '123456789012', '-1700000000', '12345678901234', '20240115']) {
      const result = parseTimestamp(input);
      expect(result.ok, input).toBe(false);
      if (!result.ok) expect(result.error, input).toContain('Unrecognized numeric timestamp');
    }
  });
});

describe('formatTimestamp', () => {
  const date = new Date(Date.UTC(2024, 0, 15, 10, 30, 45, 123));

  it('formats UTC values in ISO and readable styles', () => {
    expect(formatTimestamp(date, { timezone: 'utc', style: 'iso' })).toBe('2024-01-15T10:30:45.123Z');
    expect(formatTimestamp(date, { timezone: 'utc', style: 'readable' })).toBe('2024-01-15 10:30:45 UTC');
  });

  it('defaults to UTC ISO output', () => {
    expect(formatTimestamp(date)).toBe('2024-01-15T10:30:45.123Z');
    expect(formatTimestamp(date, {})).toBe('2024-01-15T10:30:45.123Z');
  });

  it('formats local values with an explicit numeric offset that parses back to the same instant', () => {
    const localDate = new Date(2024, 0, 15, 10, 30, 45, 123);
    const iso = formatTimestamp(localDate, { timezone: 'local', style: 'iso' });
    expect(iso).toMatch(/^2024-01-15T10:30:45\.123[+-]\d{2}:\d{2}$/);
    const reparsed = parseTimestamp(iso);
    expect(reparsed.ok).toBe(true);
    if (reparsed.ok) expect(reparsed.milliseconds).toBe(localDate.getTime());

    const readable = formatTimestamp(localDate, { timezone: 'local', style: 'readable' });
    expect(readable).toMatch(/^2024-01-15 10:30:45 UTC[+-]\d{2}:\d{2}$/);
    expect(readable.startsWith('2024-01-15 10:30:45 UTC')).toBe(true);
  });

  it('returns Invalid Date for invalid dates', () => {
    expect(formatTimestamp(new Date('nope'))).toBe('Invalid Date');
    expect(formatTimestamp(new Date(Number.NaN), { timezone: 'local', style: 'readable' })).toBe('Invalid Date');
  });
});

describe('relativeTime', () => {
  const now = new Date('2024-06-15T12:00:00.000Z');
  const ago = (ms: number): string => relativeTime(new Date(now.getTime() - ms), now);
  const ahead = (ms: number): string => relativeTime(new Date(now.getTime() + ms), now);

  const SECOND = 1000;
  const MINUTE = 60 * SECOND;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  it('returns "just now" for differences under 45 seconds', () => {
    expect(relativeTime(now, now)).toBe('just now');
    expect(ago(10 * SECOND)).toBe('just now');
    expect(ahead(30 * SECOND)).toBe('just now');
    expect(ago(44 * SECOND)).toBe('just now');
  });

  it('describes minutes, hours, days, months and years in the past', () => {
    expect(ago(60 * SECOND)).toBe('1 minute ago');
    expect(ago(5 * MINUTE)).toBe('5 minutes ago');
    expect(ago(44 * MINUTE)).toBe('44 minutes ago');
    expect(ago(2 * HOUR)).toBe('2 hours ago');
    expect(ago(21 * HOUR)).toBe('21 hours ago');
    expect(ago(2 * DAY)).toBe('2 days ago');
    expect(ago(10 * DAY)).toBe('10 days ago');
    expect(ago(60 * DAY)).toBe('2 months ago');
    expect(ago(400 * DAY)).toBe('1 year ago');
    expect(ago(730 * DAY)).toBe('2 years ago');
  });

  it('describes future times with "in ..."', () => {
    expect(ahead(3 * HOUR)).toBe('in 3 hours');
    expect(ahead(1 * HOUR)).toBe('in 1 hour');
    expect(ahead(1 * MINUTE)).toBe('in 1 minute');
    expect(ahead(3 * DAY)).toBe('in 3 days');
    expect(ahead(90 * DAY)).toBe('in 3 months');
    expect(ahead(2 * 365 * DAY)).toBe('in 2 years');
  });

  it('applies unit thresholds deterministically', () => {
    expect(ago(45 * SECOND)).toBe('1 minute ago');
    expect(ago(45 * MINUTE)).toBe('1 hour ago');
    expect(ago(22 * HOUR)).toBe('1 day ago');
    expect(ago(25 * HOUR)).toBe('1 day ago');
    expect(ago(26 * DAY)).toBe('1 month ago');
    expect(ago(319 * DAY)).toBe('11 months ago');
    expect(ago(320 * DAY)).toBe('1 year ago');
  });

  it('defaults to the current time and handles invalid dates', () => {
    expect(relativeTime(new Date(Date.now() - 5 * SECOND))).toBe('just now');
    expect(relativeTime(new Date('invalid'), now)).toBe('Invalid date');
    expect(relativeTime(now, new Date('invalid'))).toBe('Invalid date');
    expect(relativeTime(null as unknown as Date, now)).toBe('Invalid date');
  });
});

describe('toUnix', () => {
  it('converts dates to Unix seconds and milliseconds', () => {
    expect(toUnix(new Date(1_700_000_000_123))).toEqual({ seconds: 1_700_000_000, milliseconds: 1_700_000_000_123 });
    expect(toUnix(new Date(1_700_000_000_999))).toEqual({ seconds: 1_700_000_000, milliseconds: 1_700_000_000_999 });
    expect(toUnix(new Date(0))).toEqual({ seconds: 0, milliseconds: 0 });
    expect(toUnix(new Date(-1500))).toEqual({ seconds: -2, milliseconds: -1500 });
  });

  it('returns NaN fields for invalid dates', () => {
    const result = toUnix(new Date('invalid'));
    expect(Number.isNaN(result.seconds)).toBe(true);
    expect(Number.isNaN(result.milliseconds)).toBe(true);
  });

  it('round-trips with parseTimestamp', () => {
    const parsed = parseTimestamp('2024-03-10T08:15:30Z');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const unix = toUnix(parsed.date);
      expect(unix.seconds).toBe(parsed.seconds);
      expect(unix.milliseconds).toBe(parsed.milliseconds);
    }
  });
});
