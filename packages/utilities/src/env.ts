/**
 * `.env` parser and validator. Pure TypeScript, browser-safe (uses only `URL` and `RegExp`).
 *
 * Supported syntax: blank lines, `#` comments, optional `export ` prefix, unquoted values
 * (with optional trailing `#` inline comments), single-quoted literal values and
 * double-quoted values with escapes (`\n`, `\r`, `\t`, `\"`, `\\`, `\$`, `\'`).
 */

/** How an entry's value was quoted in the source. */
export type EnvQuote = 'none' | 'single' | 'double';

/** A parsed environment variable definition. */
export interface EnvEntry {
  key: string;
  value: string;
  /** 1-based line number of the (last) definition. */
  line: number;
  quote: EnvQuote;
  /** True when a `#` comment followed the value on the same line. */
  hasInlineComment: boolean;
  /** 1-based line of the previous definition when this key was defined more than once. */
  duplicateOf?: number;
}

/** A diagnostic produced while parsing or validating env content. */
export interface EnvIssue {
  severity: 'error' | 'warning';
  /** 1-based line number, or `null` for file-level issues (e.g. missing required keys). */
  line: number | null;
  key?: string;
  message: string;
}

/** Result of {@link parseEnvContent}. */
export interface EnvParseResult {
  entries: EnvEntry[];
  errors: EnvIssue[];
}

/** Schema rule for a single variable in {@link validateEnvContent}. */
export interface EnvVarSchema {
  /** Key must be present and non-empty. */
  required?: boolean;
  type?: 'string' | 'number' | 'boolean' | 'url';
  /** Regular expression source the full value must match. */
  pattern?: string;
  /** Custom error message used when `pattern` does not match. */
  patternMessage?: string;
}

/** Options for {@link validateEnvContent}. */
export interface EnvValidateOptions {
  /** Keys that must be present and non-empty. */
  requiredKeys?: string[];
  /** Per-key validation rules. */
  schema?: Record<string, EnvVarSchema>;
}

/** Counts describing an env file. */
export interface EnvValidationSummary {
  /** Number of final entries (after de-duplication). */
  total: number;
  /** Number of final entries with an empty value. */
  empty: number;
  /** Number of redefinitions of already-defined keys. */
  duplicates: number;
  /** Number of lines rejected because of syntax problems. */
  invalidLines: number;
}

/** Result of {@link validateEnvContent}. */
export interface EnvValidationReport {
  /** True when no issue has severity `'error'` (warnings do not fail validation). */
  ok: boolean;
  entries: EnvEntry[];
  issues: EnvIssue[];
  summary: EnvValidationSummary;
}

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_KEY_PATTERN = /(?:PASSWORD|SECRET|TOKEN|API_KEY)/i;
const NUMBER_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const BOOLEAN_PATTERN = /^(?:true|false|1|0)$/i;

function errorIssue(line: number | null, message: string, key?: string): EnvIssue {
  const issue: EnvIssue = { severity: 'error', line, message };
  if (key !== undefined) issue.key = key;
  return issue;
}

function warningIssue(line: number | null, message: string, key?: string): EnvIssue {
  const issue: EnvIssue = { severity: 'warning', line, message };
  if (key !== undefined) issue.key = key;
  return issue;
}

function snippet(text: string, max = 30): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

interface ParsedValue {
  ok: true;
  value: string;
  quote: EnvQuote;
  hasInlineComment: boolean;
}

/** Parse a quoted value whose opening quote has already been consumed. */
function parseQuotedValue(rest: string, quote: 'single' | 'double'): ParsedValue | { ok: false; error: string } {
  let value = '';
  let after = '';
  if (quote === 'single') {
    const closing = rest.indexOf("'");
    if (closing === -1) return { ok: false, error: 'Unclosed single-quoted value.' };
    value = rest.slice(0, closing);
    after = rest.slice(closing + 1);
  } else {
    let index = 0;
    let closed = false;
    while (index < rest.length) {
      const char = rest[index];
      if (char === '\\') {
        const next = rest[index + 1];
        if (next === undefined) break; // dangling escape: treated as unclosed quote
        switch (next) {
          case 'n':
            value += '\n';
            break;
          case 'r':
            value += '\r';
            break;
          case 't':
            value += '\t';
            break;
          case '"':
            value += '"';
            break;
          case '\\':
            value += '\\';
            break;
          case '$':
            value += '$';
            break;
          case "'":
            value += "'";
            break;
          default:
            value += `\\${next}`;
            break;
        }
        index += 2;
        continue;
      }
      if (char === '"') {
        closed = true;
        index += 1;
        break;
      }
      value += char;
      index += 1;
    }
    if (!closed) return { ok: false, error: 'Unclosed double-quoted value.' };
    after = rest.slice(index);
  }

  const trailing = after.trim();
  if (trailing === '') return { ok: true, value, quote, hasInlineComment: false };
  if (trailing.startsWith('#')) return { ok: true, value, quote, hasInlineComment: true };
  return { ok: false, error: `Unexpected characters after closing quote: "${snippet(trailing)}".` };
}

/**
 * Parse an unquoted value: `#` starts a comment only when preceded by whitespace, so
 * `KEY=#fff` keeps `#fff` as the value while `KEY= #fff` is an empty value plus a comment.
 */
function parseUnquotedValue(raw: string): ParsedValue {
  let commentIndex = -1;
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '#' && i > 0 && /\s/.test(raw[i - 1])) {
      commentIndex = i;
      break;
    }
  }
  if (commentIndex === -1) return { ok: true, value: raw.trim(), quote: 'none', hasInlineComment: false };
  return { ok: true, value: raw.slice(0, commentIndex).trim(), quote: 'none', hasInlineComment: true };
}

interface InternalParseResult {
  entries: EnvEntry[];
  errors: EnvIssue[];
  invalidLines: number;
  /** Keys of every syntactically valid line (including shadowed duplicates), by line number. */
  lineKeys: Map<number, string>;
  /** Raw lines with line endings normalized, for line-level checks. */
  lines: string[];
}

function parseEnvInternal(content: string): InternalParseResult {
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const allEntries: EnvEntry[] = [];
  const errors: EnvIssue[] = [];
  const lineKeys = new Map<number, string>();
  const previousByKey = new Map<string, EnvEntry>();
  let invalidLines = 0;

  const fail = (line: number, message: string): void => {
    invalidLines += 1;
    errors.push(errorIssue(line, message));
  };

  for (let index = 0; index < lines.length; index += 1) {
    const lineNo = index + 1;
    let line = lines[index].trim();
    if (line === '' || line.startsWith('#')) continue;

    if (/^export\s/.test(line)) {
      line = line.slice('export'.length).trimStart();
    }

    const equals = line.indexOf('=');
    if (equals === -1) {
      fail(lineNo, 'Invalid line: expected KEY=VALUE.');
      continue;
    }
    const key = line.slice(0, equals).trim();
    if (key === '') {
      fail(lineNo, 'Invalid line: missing variable name before "=".');
      continue;
    }
    if (!KEY_PATTERN.test(key)) {
      fail(lineNo, `Invalid variable name "${snippet(key, 40)}": names must match [A-Za-z_][A-Za-z0-9_]*.`);
      continue;
    }

    const afterEquals = line.slice(equals + 1);
    const valueStart = afterEquals.trimStart();
    let parsed: ParsedValue | { ok: false; error: string };
    if (valueStart.startsWith('"')) {
      parsed = parseQuotedValue(valueStart.slice(1), 'double');
    } else if (valueStart.startsWith("'")) {
      parsed = parseQuotedValue(valueStart.slice(1), 'single');
    } else {
      parsed = parseUnquotedValue(afterEquals);
    }
    if (!parsed.ok) {
      fail(lineNo, parsed.error);
      continue;
    }

    lineKeys.set(lineNo, key);
    const previous = previousByKey.get(key);
    const entry: EnvEntry = {
      key,
      value: parsed.value,
      line: lineNo,
      quote: parsed.quote,
      hasInlineComment: parsed.hasInlineComment,
    };
    if (previous) {
      entry.duplicateOf = previous.line;
      errors.push(
        errorIssue(lineNo, `Duplicate key "${key}" (previously defined on line ${previous.line}); the later value is kept.`, key),
      );
    }
    previousByKey.set(key, entry);
    allEntries.push(entry);
  }

  // Keep only the last definition of each key, preserving the order of the kept definitions.
  const lastLineByKey = new Map<string, number>();
  for (const entry of allEntries) lastLineByKey.set(entry.key, entry.line);
  const entries = allEntries.filter((entry) => lastLineByKey.get(entry.key) === entry.line);

  return { entries, errors, invalidLines, lineKeys, lines };
}

/**
 * Parse `.env` content into entries and syntax/duplicate errors.
 * Duplicate keys keep the last value and are marked with `duplicateOf` (the line of the
 * previous definition). Invalid lines, invalid key names, unclosed quotes and unexpected
 * characters after a closing quote are reported as errors with their 1-based line number
 * and skipped.
 */
export function parseEnvContent(content: string): EnvParseResult {
  const parsed = parseEnvInternal(typeof content === 'string' ? content : '');
  return { entries: parsed.entries, errors: parsed.errors };
}

/**
 * Parse and validate `.env` content against required keys and an optional schema.
 *
 * Issue order is deterministic: (1) parse errors in line order, (2) trailing-whitespace
 * warnings in line order, (3) per-entry warnings (empty values, literal secrets) in entry
 * order, (4) schema checks in schema key order, (5) remaining required-key checks in the
 * order given. Empty values skip type/pattern checks but still produce a warning.
 */
export function validateEnvContent(content: string, options: EnvValidateOptions = {}): EnvValidationReport {
  const parsed = parseEnvInternal(typeof content === 'string' ? content : '');
  const issues: EnvIssue[] = [...parsed.errors];

  // Trailing whitespace warnings on non-empty lines.
  for (let index = 0; index < parsed.lines.length; index += 1) {
    const raw = parsed.lines[index];
    if (raw.trim() === '') continue;
    if (/[ \t]+$/.test(raw)) {
      const lineNo = index + 1;
      issues.push(warningIssue(lineNo, 'Line has trailing whitespace.', parsed.lineKeys.get(lineNo)));
    }
  }

  const entryByKey = new Map<string, EnvEntry>();
  let emptyCount = 0;
  for (const entry of parsed.entries) {
    entryByKey.set(entry.key, entry);
    if (entry.value === '') {
      emptyCount += 1;
      issues.push(warningIssue(entry.line, `"${entry.key}" has an empty value.`, entry.key));
    } else if (SECRET_KEY_PATTERN.test(entry.key)) {
      issues.push(
        warningIssue(entry.line, `"${entry.key}" contains a literal secret; prefer secret storage.`, entry.key),
      );
    }
  }

  const schema = options.schema ?? {};
  const requiredCheckedBySchema = new Set<string>();

  for (const key of Object.keys(schema)) {
    const rule = schema[key];
    const entry = entryByKey.get(key);
    if (rule.required) {
      requiredCheckedBySchema.add(key);
      if (!entry) {
        issues.push(errorIssue(null, `Missing required key "${key}".`, key));
      } else if (entry.value === '') {
        issues.push(errorIssue(entry.line, `"${key}" is required but has an empty value.`, key));
      }
    }
    if (!entry || entry.value === '') continue;

    if (rule.type !== undefined && rule.type !== 'string') {
      if (rule.type === 'number' && !NUMBER_PATTERN.test(entry.value)) {
        issues.push(errorIssue(entry.line, `"${key}" must be a number (got "${snippet(entry.value)}").`, key));
      } else if (rule.type === 'boolean' && !BOOLEAN_PATTERN.test(entry.value)) {
        issues.push(errorIssue(entry.line, `"${key}" must be a boolean (true, false, 1 or 0).`, key));
      } else if (rule.type === 'url') {
        let validUrl = false;
        try {
          const url = new URL(entry.value);
          validUrl = url.protocol === 'http:' || url.protocol === 'https:';
        } catch {
          validUrl = false;
        }
        if (!validUrl) {
          issues.push(errorIssue(entry.line, `"${key}" must be a valid http(s) URL.`, key));
        }
      }
    }

    if (rule.pattern !== undefined) {
      let pattern: RegExp | null = null;
      try {
        pattern = new RegExp(rule.pattern);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        issues.push(errorIssue(null, `Invalid pattern configured for "${key}": ${detail}`, key));
      }
      if (pattern && !pattern.test(entry.value)) {
        issues.push(
          errorIssue(entry.line, rule.patternMessage ?? `"${key}" does not match pattern /${rule.pattern}/.`, key),
        );
      }
    }
  }

  for (const key of options.requiredKeys ?? []) {
    if (requiredCheckedBySchema.has(key)) continue;
    const entry = entryByKey.get(key);
    if (!entry) {
      issues.push(errorIssue(null, `Missing required key "${key}".`, key));
    } else if (entry.value === '') {
      issues.push(errorIssue(entry.line, `"${key}" is required but has an empty value.`, key));
    }
  }

  return {
    ok: !issues.some((issue) => issue.severity === 'error'),
    entries: parsed.entries,
    issues,
    summary: {
      total: parsed.entries.length,
      empty: emptyCount,
      duplicates: parsed.errors.filter((issue) => issue.message.startsWith('Duplicate key ')).length,
      invalidLines: parsed.invalidLines,
    },
  };
}
