/** Small isomorphic helpers shared by all OSMIUM packages. */

/** Generate a new RFC 4122 v4 identifier. Uses Web Crypto (available in Node 20+ and browsers). */
export function newId(prefix?: string): string {
  const uuid = globalThis.crypto.randomUUID();
  return prefix ? `${prefix}_${uuid}` : uuid;
}

/** Current time as ISO-8601 UTC string. */
export function nowIso(clock: () => Date = () => new Date()): string {
  return clock().toISOString();
}

/** Extract a concise message from an unknown thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/** Extract a stack/message detail object from an unknown thrown value. */
export function errorDetails(error: unknown): { name: string; message: string; stack?: string; code?: string } {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      code: (error as { code?: string }).code,
    };
  }
  return { name: 'UnknownError', message: String(error) };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Truncate a string to `maxLength` characters, appending an ellipsis marker when shortened. */
export function truncate(value: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (value.length <= maxLength) return value;
  const marker = '\n…[truncated]';
  if (maxLength <= marker.length) return value.slice(0, maxLength);
  return value.slice(0, maxLength - marker.length) + marker;
}

/** Keep only the last `maxLength` characters of a string. */
export function tail(value: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (value.length <= maxLength) return value;
  return `…[truncated]${value.slice(value.length - maxLength)}`;
}

/** Parse JSON without throwing; returns the fallback when parsing fails. */
export function safeJsonParse<T>(input: string, fallback: T): T {
  try {
    return JSON.parse(input) as T;
  } catch {
    return fallback;
  }
}

export function uniqueBy<T, K>(items: T[], keyFn: (item: T) => K): T[] {
  const seen = new Set<K>();
  const out: T[] = [];
  for (const item of items) {
    const key = keyFn(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** Escape a user-provided string for use inside a RegExp. */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Case-insensitive substring match used by simple search filters. */
export function matchesQuery(query: string | undefined, ...fields: Array<string | null | undefined>): boolean {
  const needle = query?.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((field) => (field ?? '').toLowerCase().includes(needle));
}

/** Lexicographically sortable timestamp-based id suffix helper (kept for readable ids). */
export function isoDateCompact(date: Date = new Date()): string {
  return date.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
}

/** Build a query-string safe representation of flat parameters. */
export function toQueryString(params: Record<string, string | number | boolean | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}
