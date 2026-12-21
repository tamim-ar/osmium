import path from 'node:path';

/** Sort helper: newest ISO timestamp first. */
export function byNewest<T>(selector: (item: T) => string | null | undefined): (a: T, b: T) => number {
  return (a, b) => {
    const left = selector(a) ?? '';
    const right = selector(b) ?? '';
    if (left === right) return 0;
    return left < right ? 1 : -1;
  };
}

/** Sort helper: oldest ISO timestamp first. */
export function byOldest<T>(selector: (item: T) => string | null | undefined): (a: T, b: T) => number {
  return (a, b) => {
    const left = selector(a) ?? '';
    const right = selector(b) ?? '';
    if (left === right) return 0;
    return left < right ? -1 : 1;
  };
}

/** Strip control characters and path separators from a user-provided file name. */
export function sanitizeFilename(name: string, fallback = 'file'): string {
  const base = path.basename(name.replace(/\\/g, '/'));
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 180);
  return cleaned || fallback;
}

/** Safe file extension (lowercase, alphanumeric, max 10 chars). */
export function safeExtension(filename: string, fallback = ''): string {
  const ext = path.extname(filename).slice(1).toLowerCase();
  if (/^[a-z0-9]{1,10}$/.test(ext)) return ext;
  return fallback;
}

/** True when a repository-relative path is relative, normalized and stays inside its root. */
export function isSafeRelativePath(relativePath: string): boolean {
  if (!relativePath || relativePath.includes('\0')) return false;
  if (path.isAbsolute(relativePath)) return false;
  if (/^[A-Za-z]:/.test(relativePath) || relativePath.startsWith('/') || relativePath.startsWith('\\')) return false;
  const segments = relativePath.split(/[\\/]+/);
  if (segments.some((segment) => segment === '..')) return false;
  return true;
}

/** Resolve a path inside `root` and verify it does not escape. Returns null when unsafe. */
export function resolveInside(root: string, relativePath: string): string | null {
  if (!isSafeRelativePath(relativePath)) return null;
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, relativePath);
  if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) return null;
  return resolved;
}

/**
 * Compile a glob pattern (supporting `**`, `*`, `?`, and `{a,b}` alternatives) into a RegExp.
 * Patterns without a `/` match against the basename (e.g. `.env`, `*.pem`).
 */
export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').trim();
  const matchBasename = !normalized.includes('/');
  let regex = '';
  let i = 0;
  while (i < normalized.length) {
    const char = normalized[i] as string;
    if (char === '*') {
      if (normalized[i + 1] === '*') {
        // `**/` consumes any number of directories; a bare `**` matches everything.
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
        } else {
          regex += '.*';
          i += 2;
        }
      } else {
        regex += '[^/]*';
        i += 1;
      }
    } else if (char === '?') {
      regex += '[^/]';
      i += 1;
    } else if (char === '{') {
      const close = normalized.indexOf('}', i);
      if (close > i) {
        const options = normalized
          .slice(i + 1, close)
          .split(',')
          .map((option) => option.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        regex += `(?:${options.join('|')})`;
        i = close + 1;
      } else {
        regex += '\\{';
        i += 1;
      }
    } else {
      regex += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  const prefix = matchBasename ? '(?:^|.*/)' : '^';
  return new RegExp(`${prefix}${regex}$`, process.platform === 'win32' ? 'i' : '');
}

/** True when `relativePath` matches any of the glob patterns. */
export function matchesAnyGlob(relativePath: string, patterns: string[]): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  return patterns.some((pattern) => {
    try {
      return globToRegExp(pattern).test(normalized);
    } catch {
      return false;
    }
  });
}

/** Paginate an array in memory. */
export function paginate<T>(items: T[], limit?: number, offset?: number): T[] {
  const start = Math.max(0, offset ?? 0);
  const end = limit !== undefined ? start + Math.max(0, limit) : undefined;
  return items.slice(start, end);
}

/** Round to a fixed number of decimals (returns a number). */
export function round(value: number, decimals = 1): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** Compact a long single-line message for titles. */
export function compactTitle(text: string, maxLength = 60): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLength) return single;
  return `${single.slice(0, Math.max(0, maxLength - 1))}…`;
}
