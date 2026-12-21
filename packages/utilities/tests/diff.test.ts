import { describe, expect, it } from 'vitest';
import { DIFF_LCS_CELL_LIMIT, diffLines, diffStats, diffWords, summarizeDiff, type DiffLine } from '../src';

/** Rebuild the left and right texts from a line diff to verify correctness. */
function reconstruct(lines: DiffLine[]): { left: string[]; right: string[] } {
  return {
    left: lines.filter((line) => line.type !== 'add').map((line) => line.text),
    right: lines.filter((line) => line.type !== 'remove').map((line) => line.text),
  };
}

describe('diffLines', () => {
  it('returns equal entries with both line numbers for identical inputs', () => {
    expect(diffLines('a\nb', 'a\nb')).toEqual([
      { type: 'equal', text: 'a', leftLine: 1, rightLine: 1 },
      { type: 'equal', text: 'b', leftLine: 2, rightLine: 2 },
    ]);
  });

  it('emits a removal and an addition for a changed line', () => {
    expect(diffLines('a\nb\nc', 'a\nx\nc')).toEqual([
      { type: 'equal', text: 'a', leftLine: 1, rightLine: 1 },
      { type: 'remove', text: 'b', leftLine: 2, rightLine: null },
      { type: 'add', text: 'x', leftLine: null, rightLine: 2 },
      { type: 'equal', text: 'c', leftLine: 3, rightLine: 3 },
    ]);
  });

  it('handles pure insertions and deletions', () => {
    expect(diffLines('a\nc', 'a\nb\nc')).toEqual([
      { type: 'equal', text: 'a', leftLine: 1, rightLine: 1 },
      { type: 'add', text: 'b', leftLine: null, rightLine: 2 },
      { type: 'equal', text: 'c', leftLine: 2, rightLine: 3 },
    ]);
    expect(diffLines('a\nb\nc', 'a\nc')).toEqual([
      { type: 'equal', text: 'a', leftLine: 1, rightLine: 1 },
      { type: 'remove', text: 'b', leftLine: 2, rightLine: null },
      { type: 'equal', text: 'c', leftLine: 3, rightLine: 2 },
    ]);
  });

  it('normalizes CRLF and CR line endings to LF', () => {
    const result = diffLines('a\r\nb\r\n', 'a\nc\n');
    expect(result).toEqual([
      { type: 'equal', text: 'a', leftLine: 1, rightLine: 1 },
      { type: 'remove', text: 'b', leftLine: 2, rightLine: null },
      { type: 'add', text: 'c', leftLine: null, rightLine: 2 },
      { type: 'equal', text: '', leftLine: 3, rightLine: 3 },
    ]);
    // Identical content with different line endings produces no changes.
    expect(diffLines('x\r\ny', 'x\ry')).toEqual([
      { type: 'equal', text: 'x', leftLine: 1, rightLine: 1 },
      { type: 'equal', text: 'y', leftLine: 2, rightLine: 2 },
    ]);
  });

  it('handles empty inputs and trailing newlines', () => {
    expect(diffLines('', '')).toEqual([]);
    expect(diffLines('', 'a\nb')).toEqual([
      { type: 'add', text: 'a', leftLine: null, rightLine: 1 },
      { type: 'add', text: 'b', leftLine: null, rightLine: 2 },
    ]);
    expect(diffLines('a', '')).toEqual([{ type: 'remove', text: 'a', leftLine: 1, rightLine: null }]);
    expect(diffLines('a\n', 'a')).toEqual([
      { type: 'equal', text: 'a', leftLine: 1, rightLine: 1 },
      { type: 'remove', text: '', leftLine: 2, rightLine: null },
    ]);
  });

  it('produces an LCS-optimal diff with deterministic tie-breaking', () => {
    const result = diffLines('a\nb\nc\nd', 'a\nc\nb\nd');
    expect(result.map((line) => `${line.type}:${line.text}`)).toEqual([
      'equal:a',
      'remove:b',
      'equal:c',
      'add:b',
      'equal:d',
    ]);
  });

  it('reconstructs both sides for mixed edits', () => {
    const left = 'one\ntwo\nthree\nfour\nfive\nsix\nseven';
    const right = 'zero\none\nthree\nfour\nFIVE\nsix\nseven\neight';
    const lines = diffLines(left, right);
    const { left: rebuiltLeft, right: rebuiltRight } = reconstruct(lines);
    expect(rebuiltLeft).toEqual(left.split('\n'));
    expect(rebuiltRight).toEqual(right.split('\n'));

    // Line numbers on each side are consecutive and 1-based.
    expect(lines.filter((l) => l.leftLine !== null).map((l) => l.leftLine)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(lines.filter((l) => l.rightLine !== null).map((l) => l.rightLine)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('handles 5000 mostly-identical lines quickly using prefix/suffix trimming', () => {
    const base = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`);
    const modified = base.slice();
    for (let i = 2000; i < 2050; i += 1) modified[i] = `changed ${i + 1}`;
    const lines = diffLines(base.join('\n'), modified.join('\n'));
    const stats = diffStats(lines);
    expect(stats).toEqual({ added: 50, removed: 50, unchanged: 4950 });
    expect(lines).toHaveLength(5050);
    expect(reconstruct(lines).right).toEqual(modified);
    expect(lines[0]).toEqual({ type: 'equal', text: 'line 1', leftLine: 1, rightLine: 1 });
    expect(lines[lines.length - 1]).toEqual({ type: 'equal', text: 'line 5000', leftLine: 5000, rightLine: 5000 });
  });

  it('falls back to remove/add blocks when the LCS table would exceed the limit', () => {
    const leftLines = Array.from({ length: 5000 }, (_, i) => `left-${i}`);
    const rightLines = Array.from({ length: 5000 }, (_, i) => `right-${i}`);
    expect(leftLines.length * rightLines.length).toBeGreaterThan(DIFF_LCS_CELL_LIMIT);

    const lines = diffLines(leftLines.join('\n'), rightLines.join('\n'));
    expect(lines).toHaveLength(10000);
    expect(diffStats(lines)).toEqual({ added: 5000, removed: 5000, unchanged: 0 });
    // Removals come first, then additions, and both sides rebuild exactly.
    expect(lines[0]).toEqual({ type: 'remove', text: 'left-0', leftLine: 1, rightLine: null });
    expect(lines[4999]).toEqual({ type: 'remove', text: 'left-4999', leftLine: 5000, rightLine: null });
    expect(lines[5000]).toEqual({ type: 'add', text: 'right-0', leftLine: null, rightLine: 1 });
    expect(lines[9999]).toEqual({ type: 'add', text: 'right-4999', leftLine: null, rightLine: 5000 });
    expect(reconstruct(lines)).toEqual({ left: leftLines, right: rightLines });
  });
});

describe('diffWords', () => {
  it('diffs on word boundaries and coalesces adjacent tokens', () => {
    expect(diffWords('hello world', 'hello there')).toEqual([
      { type: 'equal', text: 'hello ' },
      { type: 'remove', text: 'world' },
      { type: 'add', text: 'there' },
    ]);
  });

  it('treats punctuation and whitespace as separate tokens', () => {
    expect(diffWords('a, b', 'a; b')).toEqual([
      { type: 'equal', text: 'a' },
      { type: 'remove', text: ',' },
      { type: 'add', text: ';' },
      { type: 'equal', text: ' b' },
    ]);
  });

  it('returns a single equal chunk for identical text and handles empty inputs', () => {
    expect(diffWords('same text!', 'same text!')).toEqual([{ type: 'equal', text: 'same text!' }]);
    expect(diffWords('', '')).toEqual([]);
    expect(diffWords('', 'new')).toEqual([{ type: 'add', text: 'new' }]);
    expect(diffWords('old', '')).toEqual([{ type: 'remove', text: 'old' }]);
  });

  it('reconstructs both sides exactly', () => {
    const left = 'The quick brown fox jumps over the lazy dog.';
    const right = 'The quick red fox leaps over a lazy dog!';
    const words = diffWords(left, right);
    expect(words.filter((w) => w.type !== 'add').map((w) => w.text).join('')).toBe(left);
    expect(words.filter((w) => w.type !== 'remove').map((w) => w.text).join('')).toBe(right);
  });
});

describe('diffStats and summarizeDiff', () => {
  it('counts additions, removals and unchanged lines', () => {
    const lines = diffLines('a\nb\nc', 'a\nx\nc\nd');
    expect(diffStats(lines)).toEqual({ added: 2, removed: 1, unchanged: 2 });
    expect(summarizeDiff(lines)).toEqual({ added: 2, removed: 1, unchanged: 2, changed: true, text: '+2 -1 (~2 unchanged)' });
  });

  it('summarizes an unchanged diff', () => {
    const lines = diffLines('a\nb', 'a\nb');
    expect(summarizeDiff(lines)).toEqual({ added: 0, removed: 0, unchanged: 2, changed: false, text: 'No changes' });
    expect(summarizeDiff([])).toEqual({ added: 0, removed: 0, unchanged: 0, changed: false, text: 'No changes' });
  });
});
