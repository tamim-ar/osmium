/**
 * Timestamp parsing and formatting helpers. Pure TypeScript, browser-safe
 * (uses only `Date`, no timezone database access).
 */

/** Result of {@link parseTimestamp}. */
export type TimestampParseResult =
  | { ok: true; date: Date; milliseconds: number; seconds: number }
  | { ok: false; error: string };

/** Options for {@link formatTimestamp}. */
export interface FormatTimestampOptions {
  /** Render in UTC or in the runtime's local timezone. Defaults to `'utc'`. */
  timezone?: 'utc' | 'local';
  /** `'iso'` renders `YYYY-MM-DDTHH:mm:ss.SSS` (with zone marker); `'readable'` renders `YYYY-MM-DD HH:mm:ss` + zone label. Defaults to `'iso'`. */
  style?: 'iso' | 'readable';
}

/** Unix time in seconds and milliseconds. */
export interface UnixTime {
  seconds: number;
  milliseconds: number;
}

const NUMERIC_SECONDS = /^\d{10}$/;
const NUMERIC_MILLISECONDS = /^\d{13}$/;
const NUMERIC_DECIMAL_SECONDS = /^\d{10}\.\d+$/;

// ISO-8601 / common timestamp: YYYY-MM-DD, optionally followed by [T ]HH:mm[:ss[.fff...]]
// and an optional Z or ±HH:MM / ±HHMM offset. Naive values (no zone) are local time.
const DATE_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

function pad(value: number, length: number): string {
  return String(value).padStart(length, '0');
}

/** Build UTC epoch milliseconds without the `Date.UTC` 0..99 → 1900..1999 year remapping. */
function utcMillis(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  return date.getTime();
}

/** Format a timezone offset in minutes east of UTC as `+HH:MM` / `-HH:MM`. */
function formatOffset(offsetMinutes: number): string {
  const sign = offsetMinutes < 0 ? '-' : '+';
  const absolute = Math.abs(offsetMinutes);
  return `${sign}${pad(Math.floor(absolute / 60), 2)}:${pad(absolute % 60, 2)}`;
}

function parseIsoLike(input: string): TimestampParseResult {
  const match = DATE_TIME_PATTERN.exec(input);
  if (!match) return { ok: false, error: `Unrecognized timestamp: "${input}".` };

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hasTime = match[4] !== undefined;
  const hour = hasTime ? Number(match[4]) : 0;
  const minute = hasTime ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const fraction = match[7] ?? '';
  const millisecond = fraction === '' ? 0 : Number(fraction.slice(0, 3).padEnd(3, '0'));
  const zone = match[8];

  if (month < 1 || month > 12) return { ok: false, error: `Invalid month ${match[2]} in timestamp "${input}".` };
  if (day < 1 || day > 31) return { ok: false, error: `Invalid day ${match[3]} in timestamp "${input}".` };
  if (hour > 23) return { ok: false, error: `Invalid hour ${match[4]} in timestamp "${input}".` };
  if (minute > 59) return { ok: false, error: `Invalid minute ${match[5]} in timestamp "${input}".` };
  if (second > 59) return { ok: false, error: `Invalid second ${match[6]} in timestamp "${input}".` };

  // Calendar validation (rejects e.g. 2023-02-29 and 2024-04-31).
  const calendarCheck = new Date(0);
  calendarCheck.setUTCFullYear(year, month - 1, day);
  calendarCheck.setUTCHours(0, 0, 0, 0);
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return { ok: false, error: `Invalid calendar date in timestamp "${input}".` };
  }

  let epochMs: number;
  if (zone === undefined) {
    // Naive timestamp: interpret as local wall-clock time.
    const local = new Date(0);
    local.setFullYear(year, month - 1, day);
    local.setHours(hour, minute, second, millisecond);
    if (
      local.getFullYear() !== year ||
      local.getMonth() !== month - 1 ||
      local.getDate() !== day ||
      local.getHours() !== hour ||
      local.getMinutes() !== minute ||
      local.getSeconds() !== second
    ) {
      return { ok: false, error: `Local time in timestamp "${input}" does not exist (daylight-saving gap).` };
    }
    epochMs = local.getTime();
  } else {
    let offsetMinutes = 0;
    if (zone.toUpperCase() !== 'Z') {
      const sign = zone[0] === '-' ? -1 : 1;
      const digits = zone.slice(1).replace(':', '');
      const offsetHours = Number(digits.slice(0, 2));
      const offsetMinutesPart = Number(digits.slice(2, 4));
      if (offsetHours > 23 || offsetMinutesPart > 59) {
        return { ok: false, error: `Invalid timezone offset "${zone}" in timestamp "${input}".` };
      }
      offsetMinutes = sign * (offsetHours * 60 + offsetMinutesPart);
    }
    epochMs = utcMillis(year, month, day, hour, minute, second, millisecond) - offsetMinutes * 60_000;
  }

  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) {
    return { ok: false, error: `Timestamp "${input}" is out of range.` };
  }
  return { ok: true, date, milliseconds: epochMs, seconds: Math.floor(epochMs / 1000) };
}

/**
 * Parse a timestamp into a `Date` plus Unix seconds/milliseconds.
 *
 * Accepted formats:
 * - 10-digit integer: Unix seconds (e.g. `1700000000`)
 * - 13-digit integer: Unix milliseconds (e.g. `1700000000000`)
 * - Decimal seconds with a 10-digit integer part (e.g. `1700000000.123`)
 * - ISO-8601: `YYYY-MM-DD`, `YYYY-MM-DDTHH:mm[:ss[.fff]]` with optional `Z` or `±HH:MM` / `±HHMM`
 * - Common log format: `YYYY-MM-DD HH:mm:ss[.fff]`
 *
 * Values without an explicit timezone are interpreted as local time. Invalid calendar dates,
 * nonexistent local times and ambiguous numeric strings are rejected.
 */
export function parseTimestamp(input: string): TimestampParseResult {
  if (typeof input !== 'string') return { ok: false, error: 'Timestamp must be a string.' };
  const trimmed = input.trim();
  if (trimmed === '') return { ok: false, error: 'Timestamp is empty.' };

  if (NUMERIC_SECONDS.test(trimmed)) {
    const seconds = Number(trimmed);
    const milliseconds = seconds * 1000;
    return { ok: true, date: new Date(milliseconds), milliseconds, seconds };
  }
  if (NUMERIC_MILLISECONDS.test(trimmed)) {
    const milliseconds = Number(trimmed);
    return { ok: true, date: new Date(milliseconds), milliseconds, seconds: Math.floor(milliseconds / 1000) };
  }
  if (NUMERIC_DECIMAL_SECONDS.test(trimmed)) {
    const milliseconds = Math.round(Number(trimmed) * 1000);
    return { ok: true, date: new Date(milliseconds), milliseconds, seconds: Math.floor(milliseconds / 1000) };
  }
  if (/^[+-]?\d+(\.\d+)?$/.test(trimmed)) {
    return {
      ok: false,
      error: `Unrecognized numeric timestamp "${trimmed}": expected 10-digit Unix seconds or 13-digit Unix milliseconds.`,
    };
  }
  return parseIsoLike(trimmed);
}

/**
 * Format a Date as an ISO-8601 or readable string in UTC or local time:
 * - ISO UTC → `2024-01-15T10:30:00.000Z`, ISO local → `2024-01-15T11:30:00.000+01:00`
 * - readable UTC → `2024-01-15 10:30:00 UTC`, readable local → `2024-01-15 11:30:00 UTC+01:00`
 * Invalid dates return `'Invalid Date'`.
 */
export function formatTimestamp(date: Date, options: FormatTimestampOptions = {}): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return 'Invalid Date';
  const timezone = options.timezone ?? 'utc';
  const style = options.style ?? 'iso';

  if (timezone === 'utc') {
    if (style === 'iso') return date.toISOString();
    return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)} ${pad(
      date.getUTCHours(),
      2,
    )}:${pad(date.getUTCMinutes(), 2)}:${pad(date.getUTCSeconds(), 2)} UTC`;
  }

  const year = pad(date.getFullYear(), 4);
  const month = pad(date.getMonth() + 1, 2);
  const day = pad(date.getDate(), 2);
  const hours = pad(date.getHours(), 2);
  const minutes = pad(date.getMinutes(), 2);
  const seconds = pad(date.getSeconds(), 2);
  const millis = pad(date.getMilliseconds(), 3);
  // getTimezoneOffset() returns minutes behind UTC (positive west of UTC), so negate it.
  const offset = formatOffset(-date.getTimezoneOffset());

  if (style === 'iso') return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}.${millis}${offset}`;
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds} UTC${offset}`;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MONTH_MS = 30 * DAY_MS;
const YEAR_MS = 365 * DAY_MS;

function plural(value: number, unit: string): string {
  return `${value} ${unit}${value === 1 ? '' : 's'}`;
}

/**
 * Describe the distance between two dates in human terms relative to `to` (defaults to now).
 * Future times render as `in 3 hours`; past times as `2 days ago`; differences under 45 seconds
 * render as `just now`.
 * @example relativeTime(new Date(Date.now() - 2 * 86_400_000)) // '2 days ago'
 */
export function relativeTime(from: Date, to: Date = new Date()): string {
  if (!(from instanceof Date) || !(to instanceof Date)) return 'Invalid date';
  const diff = to.getTime() - from.getTime();
  if (Number.isNaN(diff)) return 'Invalid date';

  const magnitude = Math.abs(diff);
  // diff = to - from: negative means `from` lies in the future relative to `to`.
  const future = diff < 0;

  if (magnitude < 45_000) return 'just now';

  let value: number;
  let unit: string;
  if (magnitude < 45 * MINUTE_MS) {
    value = Math.max(1, Math.round(magnitude / MINUTE_MS));
    unit = 'minute';
  } else if (magnitude < 22 * HOUR_MS) {
    value = Math.max(1, Math.round(magnitude / HOUR_MS));
    unit = 'hour';
  } else if (magnitude < 26 * DAY_MS) {
    value = Math.max(1, Math.round(magnitude / DAY_MS));
    unit = 'day';
  } else if (magnitude < 320 * DAY_MS) {
    value = Math.max(1, Math.round(magnitude / MONTH_MS));
    unit = 'month';
  } else {
    value = Math.max(1, Math.round(magnitude / YEAR_MS));
    unit = 'year';
  }

  const phrase = plural(value, unit);
  return future ? `in ${phrase}` : `${phrase} ago`;
}

/**
 * Convert a Date to Unix time. Invalid dates yield `NaN` for both fields.
 */
export function toUnix(date: Date): UnixTime {
  const milliseconds = date instanceof Date ? date.getTime() : Number.NaN;
  return { seconds: Math.floor(milliseconds / 1000), milliseconds };
}
