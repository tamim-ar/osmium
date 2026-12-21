/**
 * Text diffing utilities: LCS-based line diff with a bounded dynamic-programming table,
 * token-level word diff, and summary helpers. Pure TypeScript, browser-safe.
 */

/** A single line-level diff entry. Line numbers are 1-based; `null` when the line is absent on that side. */
export interface DiffLine {
  type: 'equal' | 'add' | 'remove';
  text: string;
  leftLine: number | null;
  rightLine: number | null;
}

/** A single token-level diff entry. Adjacent tokens of the same type are coalesced. */
export interface DiffWord {
  type: 'equal' | 'add' | 'remove';
  text: string;
}

/** Aggregate counts for a line diff. */
export interface DiffStats {
  added: number;
  removed: number;
  unchanged: number;
}

/** Human-friendly summary derived from a line diff. */
export interface DiffSummary extends DiffStats {
  /** True when at least one line was added or removed. */
  changed: boolean;
  /** One-line text summary, e.g. `+2 -1 (~3 unchanged)` or `No changes`. */
  text: string;
}

/**
 * Maximum number of LCS table cells (`n * m`) before falling back to a plain
 * remove-all/add-all block. Keeps pathological inputs (e.g. 5000 unrelated lines)
 * fast and memory-bounded while still producing a correct edit script.
 */
export const DIFF_LCS_CELL_LIMIT = 4_000_000;

type DiffOp<T> = { type: 'equal' | 'add' | 'remove'; item: T };

/** Generic LCS diff over two sequences using strict equality. */
function diffSequences<T>(left: readonly T[], right: readonly T[]): DiffOp<T>[] {
  const maxPrefix = Math.min(left.length, right.length);
  let prefix = 0;
  while (prefix < maxPrefix && left[prefix] === right[prefix]) prefix += 1;

  let suffix = 0;
  while (suffix < maxPrefix - prefix && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) {
    suffix += 1;
  }

  const leftMid = left.slice(prefix, left.length - suffix);
  const rightMid = right.slice(prefix, right.length - suffix);
  const ops: DiffOp<T>[] = [];

  for (let i = 0; i < prefix; i += 1) ops.push({ type: 'equal', item: left[i] });

  const n = leftMid.length;
  const m = rightMid.length;

  if (n === 0) {
    for (const item of rightMid) ops.push({ type: 'add', item });
  } else if (m === 0) {
    for (const item of leftMid) ops.push({ type: 'remove', item });
  } else if (n * m > DIFF_LCS_CELL_LIMIT) {
    // Fallback: a single replace block. Correct, deterministic and linear.
    for (const item of leftMid) ops.push({ type: 'remove', item });
    for (const item of rightMid) ops.push({ type: 'add', item });
  } else {
    // Suffix LCS table: dp[i][j] = LCS length of leftMid[i..] and rightMid[j..].
    // Under the cell limit min(n, m) <= sqrt(limit) < 2000, so 16-bit entries cannot overflow.
    const width = m + 1;
    const dp = new Uint16Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      const row = i * width;
      const nextRow = row + width;
      for (let j = m - 1; j >= 0; j -= 1) {
        if (leftMid[i] === rightMid[j]) {
          dp[row + j] = dp[nextRow + j + 1] + 1;
        } else {
          const skipLeft = dp[nextRow + j];
          const skipRight = dp[row + j + 1];
          dp[row + j] = skipLeft >= skipRight ? skipLeft : skipRight;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (leftMid[i] === rightMid[j]) {
        ops.push({ type: 'equal', item: leftMid[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
        ops.push({ type: 'remove', item: leftMid[i] });
        i += 1;
      } else {
        ops.push({ type: 'add', item: rightMid[j] });
        j += 1;
      }
    }
    while (i < n) {
      ops.push({ type: 'remove', item: leftMid[i] });
      i += 1;
    }
    while (j < m) {
      ops.push({ type: 'add', item: rightMid[j] });
      j += 1;
    }
  }

  for (let i = 0; i < suffix; i += 1) {
    ops.push({ type: 'equal', item: left[left.length - suffix + i] });
  }
  return ops;
}

/** Split text into lines after normalizing CRLF and lone CR to LF. Empty input has zero lines. */
function splitLines(text: string): string[] {
  if (text === '') return [];
  return text.replace(/\r\n?/g, '\n').split('\n');
}

/**
 * Compute a line-level diff between two texts using LCS with common prefix/suffix trimming.
 * CRLF and CR line endings are normalized to LF. An empty string is treated as zero lines;
 * a trailing newline produces a final empty line. Output is deterministic: on LCS ties,
 * removals are emitted before additions.
 * @example diffLines('a\nb\n', 'a\nc\n')
 */
export function diffLines(left: string, right: string): DiffLine[] {
  const leftLines = splitLines(left);
  const rightLines = splitLines(right);
  const ops = diffSequences(leftLines, rightLines);

  const result: DiffLine[] = [];
  let leftNo = 1;
  let rightNo = 1;
  for (const op of ops) {
    if (op.type === 'equal') {
      result.push({ type: 'equal', text: op.item, leftLine: leftNo, rightLine: rightNo });
      leftNo += 1;
      rightNo += 1;
    } else if (op.type === 'remove') {
      result.push({ type: 'remove', text: op.item, leftLine: leftNo, rightLine: null });
      leftNo += 1;
    } else {
      result.push({ type: 'add', text: op.item, leftLine: null, rightLine: rightNo });
      rightNo += 1;
    }
  }
  return result;
}

/** Tokenize text into words, whitespace runs and individual punctuation characters. */
function tokenizeWords(text: string): string[] {
  if (text === '') return [];
  return text.match(/\s+|[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/g) ?? [];
}

/**
 * Compute a word-level diff. Input is tokenized into word runs, whitespace runs and single
 * punctuation characters; adjacent tokens of the same diff type are coalesced, so
 * `equal + remove` reproduces `left` and `equal + add` reproduces `right` exactly.
 */
export function diffWords(left: string, right: string): DiffWord[] {
  const ops = diffSequences(tokenizeWords(left), tokenizeWords(right));
  const result: DiffWord[] = [];
  for (const op of ops) {
    const last = result[result.length - 1];
    if (last && last.type === op.type) {
      last.text += op.item;
    } else {
      result.push({ type: op.type, text: op.item });
    }
  }
  return result;
}

/** Count added, removed and unchanged lines in a line diff. */
export function diffStats(lines: readonly DiffLine[]): DiffStats {
  let added = 0;
  let removed = 0;
  let unchanged = 0;
  for (const line of lines) {
    if (line.type === 'add') added += 1;
    else if (line.type === 'remove') removed += 1;
    else unchanged += 1;
  }
  return { added, removed, unchanged };
}

/**
 * Summarize a line diff with counts and a readable one-line description.
 * @example summarizeDiff(diffLines('a', 'b')).text // '+1 -1 (~0 unchanged)'
 */
export function summarizeDiff(lines: readonly DiffLine[]): DiffSummary {
  const stats = diffStats(lines);
  const changed = stats.added > 0 || stats.removed > 0;
  return {
    ...stats,
    changed,
    text: changed ? `+${stats.added} -${stats.removed} (~${stats.unchanged} unchanged)` : 'No changes',
  };
}
