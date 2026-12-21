/**
 * Safe regular-expression testing helpers. Patterns and flags are validated, matching is
 * capped and zero-length matches advance correctly so a tester UI can never hang.
 * Pure TypeScript, browser-safe.
 */

/** Maximum number of matches returned by {@link testRegex}. */
export const MAX_REGEX_MATCHES = 1000;

/** Flags accepted by {@link testRegex} and {@link replaceRegex}. */
export const ALLOWED_REGEX_FLAGS = ['d', 'g', 'i', 'm', 's', 'u', 'y'] as const;

/** A single regular-expression match. */
export interface RegexMatch {
  /** Full matched text. */
  match: string;
  /** Zero-based UTF-16 index of the match in the input. */
  index: number;
  /**
   * Capture groups 1..n. Groups that did not participate in the match are reported
   * as empty strings.
   */
  groups: string[];
  /** Named capture groups; groups that did not participate are `undefined`. */
  namedGroups: Record<string, string | undefined>;
}

/** Successful result of {@link testRegex}. */
export interface RegexTestSuccess {
  ok: true;
  matches: RegexMatch[];
  /** True when more than {@link MAX_REGEX_MATCHES} matches existed and the list was cut off. */
  truncated: boolean;
}

/** Result of {@link testRegex}. */
export type RegexTestResult = RegexTestSuccess | { ok: false; error: string };

/** Result of {@link replaceRegex}. */
export type RegexReplaceResult = { ok: true; output: string } | { ok: false; error: string };

/** Validate flag characters and duplicates; returns an error message or null when valid. */
function validateFlags(flags: string): string | null {
  const seen = new Set<string>();
  for (const flag of flags) {
    if (!(ALLOWED_REGEX_FLAGS as readonly string[]).includes(flag)) {
      return `Invalid regular expression flag "${flag}" (allowed: ${ALLOWED_REGEX_FLAGS.join(', ')}).`;
    }
    if (seen.has(flag)) {
      return `Duplicate regular expression flag "${flag}".`;
    }
    seen.add(flag);
  }
  return null;
}

/** Compile a pattern, returning the RegExp or an error message. */
function compileRegex(pattern: string, flags: string): { ok: true; regex: RegExp } | { ok: false; error: string } {
  if (typeof pattern !== 'string') return { ok: false, error: 'Pattern must be a string.' };
  if (typeof flags !== 'string') return { ok: false, error: 'Flags must be a string.' };
  const flagError = validateFlags(flags);
  if (flagError) return { ok: false, error: flagError };
  try {
    return { ok: true, regex: new RegExp(pattern, flags) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Advance a global regex's lastIndex past a zero-length match, respecting surrogate pairs in `u` mode. */
function advanceAfterEmptyMatch(input: string, lastIndex: number, unicode: boolean): number {
  if (lastIndex >= input.length) return input.length + 1;
  if (unicode) {
    const code = input.charCodeAt(lastIndex);
    const isHighSurrogate = code >= 0xd800 && code <= 0xdbff;
    if (isHighSurrogate && lastIndex + 1 < input.length) return lastIndex + 2;
  }
  return lastIndex + 1;
}

/**
 * Run a regular expression against an input string and collect up to {@link MAX_REGEX_MATCHES} matches.
 * Without the `g` flag only the first match is returned, mirroring `RegExp.prototype.exec`.
 * Empty matches are advanced by one code point so iteration always terminates.
 */
export function testRegex(pattern: string, flags: string, input: string): RegexTestResult {
  if (typeof input !== 'string') return { ok: false, error: 'Input must be a string.' };
  const compiled = compileRegex(pattern, flags);
  if (!compiled.ok) return compiled;

  const collectAll = flags.includes('g');
  const unicode = flags.includes('u');
  const regex = collectAll ? compiled.regex : new RegExp(pattern, `${flags}g`);
  const matches: RegexMatch[] = [];
  let truncated = false;

  for (;;) {
    const found = regex.exec(input);
    if (found === null) break;
    if (matches.length >= MAX_REGEX_MATCHES) {
      truncated = true;
      break;
    }
    const namedGroups: Record<string, string | undefined> = {};
    if (found.groups) {
      for (const [name, value] of Object.entries(found.groups)) namedGroups[name] = value;
    }
    matches.push({
      match: found[0],
      index: found.index,
      groups: found.slice(1).map((group) => group ?? ''),
      namedGroups,
    });
    if (found[0].length === 0) {
      regex.lastIndex = advanceAfterEmptyMatch(input, regex.lastIndex, unicode);
    }
    if (!collectAll) break;
  }

  return { ok: true, matches, truncated };
}

/**
 * Replace matches using native `String.prototype.replace` semantics, so the replacement string
 * may use `$&`, `$1`..`$n`, `` $` ``, `$'` and `$$`. With the `g` flag all matches are replaced;
 * otherwise only the first one is.
 * @example replaceRegex('(\\w+)@(\\w+)', 'g', 'a@b c@d', '$2:$1') // 'b:a d:c'
 */
export function replaceRegex(pattern: string, flags: string, input: string, replacement: string): RegexReplaceResult {
  if (typeof input !== 'string') return { ok: false, error: 'Input must be a string.' };
  if (typeof replacement !== 'string') return { ok: false, error: 'Replacement must be a string.' };
  const compiled = compileRegex(pattern, flags);
  if (!compiled.ok) return compiled;
  try {
    return { ok: true, output: input.replace(compiled.regex, replacement) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
