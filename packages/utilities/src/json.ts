/**
 * JSON formatting, validation and semantic comparison helpers.
 * Pure TypeScript and browser-safe (no Node.js APIs).
 */

/** The JSON value categories reported by {@link jsonType}. */
export type JsonType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

/** Result of a formatting or minification operation. */
export type JsonParseResult =
  | { ok: true; output: string }
  | { ok: false; error: string; line?: number; column?: number };

/** Options for {@link formatJson}. */
export interface JsonFormatOptions {
  /** Number of spaces per indentation level (clamped to 0..10). Defaults to 2. */
  indent?: number;
  /** Recursively sort object keys alphabetically. Defaults to false. */
  sortKeys?: boolean;
}

/** Result of {@link validateJson}. */
export interface JsonValidationResult {
  valid: boolean;
  error?: string;
  line?: number;
  column?: number;
}

/** Kind of difference reported by {@link compareJson}. */
export type JsonDiffKind = 'added' | 'removed' | 'changed' | 'type_changed';

/** A single difference between two JSON values. */
export interface JsonDiffEntry {
  /** JSONPath-like location, e.g. `$`, `$.user.name`, `$.items[0]`. */
  path: string;
  kind: JsonDiffKind;
  left?: unknown;
  right?: unknown;
}

interface ErrorLocation {
  line?: number;
  column?: number;
}

/**
 * Minimal JSON syntax scanner used only as a fallback when the engine error message does not
 * mention a position. Returns the offset of the first offending character (or undefined when
 * the scanner cannot find one).
 */
function findJsonErrorOffset(text: string): number | undefined {
  const length = text.length;
  let index = 0;

  const skipWhitespace = (): void => {
    while (index < length) {
      const c = text[index];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') index += 1;
      else break;
    }
  };

  const scanString = (): boolean => {
    if (text[index] !== '"') return false;
    index += 1;
    while (index < length) {
      const c = text[index];
      if (c === '"') {
        index += 1;
        return true;
      }
      if (c === '\\') {
        const next = text[index + 1];
        if (next === undefined) return false;
        if ('"\\/bfnrt'.includes(next)) {
          index += 2;
          continue;
        }
        if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(index + 2, index + 6))) {
          index += 6;
          continue;
        }
        return false;
      }
      if (c.charCodeAt(0) < 0x20) return false;
      index += 1;
    }
    return false;
  };

  const scanNumber = (): boolean => {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(index));
    if (!match) return false;
    index += match[0].length;
    return true;
  };

  const scanValue = (): boolean => {
    skipWhitespace();
    if (index >= length) return false;
    const c = text[index];
    if (c === '{') {
      index += 1;
      skipWhitespace();
      if (text[index] === '}') {
        index += 1;
        return true;
      }
      for (;;) {
        skipWhitespace();
        if (!scanString()) return false;
        skipWhitespace();
        if (text[index] !== ':') return false;
        index += 1;
        if (!scanValue()) return false;
        skipWhitespace();
        if (text[index] === ',') {
          index += 1;
          continue;
        }
        if (text[index] === '}') {
          index += 1;
          return true;
        }
        return false;
      }
    }
    if (c === '[') {
      index += 1;
      skipWhitespace();
      if (text[index] === ']') {
        index += 1;
        return true;
      }
      for (;;) {
        if (!scanValue()) return false;
        skipWhitespace();
        if (text[index] === ',') {
          index += 1;
          continue;
        }
        if (text[index] === ']') {
          index += 1;
          return true;
        }
        return false;
      }
    }
    if (c === '"') return scanString();
    if (c === '-' || (c >= '0' && c <= '9')) return scanNumber();
    for (const literal of ['true', 'false', 'null']) {
      if (text.startsWith(literal, index)) {
        index += literal.length;
        return true;
      }
    }
    return false;
  };

  const ok = scanValue();
  if (ok) {
    skipWhitespace();
    if (index === length) return undefined;
  }
  return Math.min(index, length);
}

/** Convert a zero-based string offset into a 1-based line/column pair. */
function locateOffset(input: string, offset: number): ErrorLocation {
  const clamped = Math.max(0, Math.min(offset, input.length));
  let line = 1;
  let column = 1;
  for (let i = 0; i < clamped; i += 1) {
    if (input.charCodeAt(i) === 10) {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}

/**
 * Best-effort extraction of line/column information from engine-specific JSON.parse errors.
 * Handles V8 (`at position N (line L column C)` or `at position N`), SpiderMonkey/JSC
 * (`line L column C`) and falls back to scanning the error for `position N`.
 */
function locateJsonError(input: string, error: unknown): ErrorLocation {
  const message = error instanceof Error ? error.message : String(error);

  const lineColumn = /line (\d+) column (\d+)/i.exec(message);
  if (lineColumn) {
    return { line: Number(lineColumn[1]), column: Number(lineColumn[2]) };
  }

  const position = /position (\d+)/i.exec(message);
  if (position) {
    return locateOffset(input, Number(position[1]));
  }

  // Engine gave no position (e.g. V8 "Unexpected token '}', ... is not valid JSON"): scan manually.
  const offset = findJsonErrorOffset(input);
  if (offset !== undefined) return locateOffset(input, offset);

  return {};
}

/** Parse JSON, returning either the value or a normalized error with best-effort location. */
function parseJson(input: string): { ok: true; value: unknown } | { ok: false; error: string; line?: number; column?: number } {
  if (typeof input !== 'string') {
    return { ok: false, error: 'Input must be a string.' };
  }
  if (input.trim() === '') {
    return { ok: false, error: 'Input is empty.', line: 1, column: 1 };
  }
  try {
    return { ok: true, value: JSON.parse(input) as unknown };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const location = locateJsonError(input, error);
    return { ok: false, error: message, ...location };
  }
}

/** Compare strings by UTF-16 code units for deterministic, locale-independent ordering. */
function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Recursively rebuild a value with object keys sorted; arrays keep their order. */
function sortValueDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortValueDeep(item));
  }
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort(compareStrings)) {
      sorted[key] = sortValueDeep(source[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Pretty-print a JSON string.
 * @example formatJson('{"b":1,"a":[2,3]}', { indent: 2, sortKeys: true })
 */
export function formatJson(input: string, options: JsonFormatOptions = {}): JsonParseResult {
  const parsed = parseJson(input);
  if (!parsed.ok) return parsed;

  const requestedIndent = options.indent ?? 2;
  const indent = Number.isFinite(requestedIndent) ? Math.min(10, Math.max(0, Math.floor(requestedIndent))) : 2;
  const value = options.sortKeys ? sortValueDeep(parsed.value) : parsed.value;
  const output = indent === 0 ? JSON.stringify(value) : JSON.stringify(value, null, indent);
  return { ok: true, output: output ?? 'null' };
}

/** Remove all insignificant whitespace from a JSON string. */
export function minifyJson(input: string): JsonParseResult {
  const parsed = parseJson(input);
  if (!parsed.ok) return parsed;
  const output = JSON.stringify(parsed.value);
  return { ok: true, output: output ?? 'null' };
}

/** Check whether a string is valid JSON, returning error details with location when invalid. */
export function validateJson(input: string): JsonValidationResult {
  const parsed = parseJson(input);
  if (parsed.ok) return { valid: true };
  const result: JsonValidationResult = { valid: false, error: parsed.error };
  if (parsed.line !== undefined) result.line = parsed.line;
  if (parsed.column !== undefined) result.column = parsed.column;
  return result;
}

/**
 * Classify a JavaScript value into its JSON category.
 * Values with no JSON representation (`undefined`, functions, symbols, bigints) are
 * reported as `'null'`, which is how JSON serializes them inside arrays.
 */
export function jsonType(value: unknown): JsonType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'object':
      return 'object';
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    default:
      return 'null';
  }
}

const IDENTIFIER_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Append an object key to a JSON path, using `$.key` when safe and `$["k"]` otherwise. */
function joinKey(path: string, key: string): string {
  return IDENTIFIER_KEY.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function diffValues(left: unknown, right: unknown, path: string, out: JsonDiffEntry[]): void {
  if (Object.is(left, right) || left === right) return;

  const leftType = jsonType(left);
  const rightType = jsonType(right);

  if (leftType !== rightType) {
    out.push({ path, kind: 'type_changed', left, right });
    return;
  }

  if (leftType === 'array') {
    const leftItems = left as unknown[];
    const rightItems = right as unknown[];
    const shared = Math.min(leftItems.length, rightItems.length);
    for (let i = 0; i < shared; i += 1) {
      diffValues(leftItems[i], rightItems[i], `${path}[${i}]`, out);
    }
    for (let i = shared; i < leftItems.length; i += 1) {
      out.push({ path: `${path}[${i}]`, kind: 'removed', left: leftItems[i] });
    }
    for (let i = shared; i < rightItems.length; i += 1) {
      out.push({ path: `${path}[${i}]`, kind: 'added', right: rightItems[i] });
    }
    return;
  }

  if (leftType === 'object') {
    const leftObject = left as Record<string, unknown>;
    const rightObject = right as Record<string, unknown>;
    const keys = Array.from(new Set([...Object.keys(leftObject), ...Object.keys(rightObject)])).sort(compareStrings);
    for (const key of keys) {
      const hasLeft = Object.prototype.hasOwnProperty.call(leftObject, key);
      const hasRight = Object.prototype.hasOwnProperty.call(rightObject, key);
      const childPath = joinKey(path, key);
      if (hasLeft && !hasRight) {
        out.push({ path: childPath, kind: 'removed', left: leftObject[key] });
      } else if (!hasLeft && hasRight) {
        out.push({ path: childPath, kind: 'added', right: rightObject[key] });
      } else {
        diffValues(leftObject[key], rightObject[key], childPath, out);
      }
    }
    return;
  }

  // Same JSON type, different primitive value (string, number, boolean).
  out.push({ path, kind: 'changed', left, right });
}

/**
 * Deeply compare two JSON-compatible values and return a deterministic, ordered list of differences.
 * Objects are compared over the sorted union of their keys; arrays are compared index by index
 * (extra items in the longer array are reported as `added` or `removed`).
 * @example compareJson({ a: 1 }, { a: 2 }) // [{ path: '$.a', kind: 'changed', left: 1, right: 2 }]
 */
export function compareJson(a: unknown, b: unknown): JsonDiffEntry[] {
  const out: JsonDiffEntry[] = [];
  diffValues(a, b, '$', out);
  return out;
}
