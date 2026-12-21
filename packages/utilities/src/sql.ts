/**
 * Pragmatic SQL formatter. It is a tokenizer + layout engine, not a full SQL parser:
 * strings, quoted identifiers, comments, dollar-quoted strings and parentheses are
 * respected, keywords are re-cased and major clauses start on new lines indented by
 * parenthesis depth. Unbalanced quotes, comments and parentheses are reported as errors.
 */

/** Options for {@link formatSql}. */
export interface FormatSqlOptions {
  /** Case applied to recognized SQL keywords. Defaults to `'upper'`. */
  keywordCase?: 'upper' | 'lower';
  /** Spaces per parenthesis indentation level (0..8). Defaults to 2. */
  indent?: number;
}

/** Result of {@link formatSql}. */
export type SqlFormatResult = { ok: true; output: string } | { ok: false; error: string };

type TokenKind = 'word' | 'string' | 'quoted' | 'number' | 'parameter' | 'punctuation' | 'operator' | 'line_comment' | 'block_comment';

interface SqlToken {
  kind: TokenKind;
  /** Raw source text of the token. */
  text: string;
  /** Uppercase form used for keyword and clause comparisons. */
  upper: string;
  /** 1-based line where the token starts. */
  line: number;
  /** True for words present in {@link SQL_KEYWORDS}. */
  keyword: boolean;
}

/** SQL keywords recognized by the formatter (uppercased for comparison). */
export const SQL_KEYWORDS: ReadonlySet<string> = new Set([
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'ON', 'AND', 'OR',
  'GROUP', 'BY', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
  'UNION', 'ALL', 'DISTINCT', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'AS', 'IN', 'IS', 'NULL', 'NOT', 'EXISTS',
  'BETWEEN', 'LIKE', 'RETURNING', 'CREATE', 'TABLE', 'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'DEFAULT',
  'CONSTRAINT', 'ADD', 'ALTER', 'DROP', 'INDEX', 'VIEW', 'WITH', 'ASC', 'DESC', 'USING',
  // Common extensions kept deliberately small to avoid re-casing ordinary identifiers.
  'TRUE', 'FALSE', 'ILIKE', 'NATURAL', 'UNIQUE', 'CHECK', 'COLUMN', 'TEMP', 'TEMPORARY', 'IF', 'OVER',
  'PARTITION', 'WINDOW', 'FETCH', 'ROWS', 'ONLY', 'EXPLAIN', 'ANALYZE', 'GRANT', 'REVOKE', 'TRIGGER',
]);

const JOIN_MODIFIERS: ReadonlySet<string> = new Set(['LEFT', 'RIGHT', 'FULL', 'INNER', 'OUTER', 'CROSS', 'NATURAL']);

/** Previous words that turn UPDATE / DELETE into parts of a phrase rather than clause starters. */
const NON_CLAUSE_PREFIXES: ReadonlySet<string> = new Set(['ON', 'FOR', 'DO', 'BEFORE', 'AFTER', 'INSTEAD']);

/** Keywords after which an identifier directly followed by `(` is a table name, not a function call. */
const TABLE_CONTEXT_KEYWORDS: ReadonlySet<string> = new Set([
  'INTO', 'TABLE', 'UPDATE', 'JOIN', 'FROM', 'REFERENCES', 'WITH', 'ON',
]);

/** Keywords that are commonly used as functions and therefore stay tight against `(`. */
const FUNCTION_LIKE_KEYWORDS: ReadonlySet<string> = new Set(['LEFT', 'RIGHT', 'IF']);

// Longest-first multi-character operators.
const MULTI_CHAR_OPERATORS = [
  '->>', '#>>', '!~*', '<=>', '::', '->', '#>', '<>', '!=', '<=', '>=', '||', '&&', ':=', '=>', '<<', '>>',
  '~*', '!~', '?|', '?&', '@>', '<@', '^@',
];

const WORD_START = /[A-Za-z_\u00C0-\uFFFF]/;
const WORD_PART = /[A-Za-z0-9_\u00C0-\uFFFF]/;

/** Split SQL text into tokens, reporting unterminated strings, identifiers and comments. */
function tokenizeSql(sql: string): { ok: true; tokens: SqlToken[] } | { ok: false; error: string } {
  const tokens: SqlToken[] = [];
  const length = sql.length;
  let i = 0;
  let line = 1;

  const push = (kind: TokenKind, text: string, startLine: number, upper?: string): void => {
    const normalizedUpper = upper ?? text.toUpperCase();
    tokens.push({ kind, text, upper: normalizedUpper, line: startLine, keyword: kind === 'word' && SQL_KEYWORDS.has(normalizedUpper) });
  };

  /** Read a quoted run (single-quoted string or quoted identifier) with doubled-delimiter escapes. */
  const readQuoted = (quote: string, kind: TokenKind, errorLabel: string): { ok: true } | { ok: false; error: string } => {
    const startLine = line;
    let j = i + 1;
    let closed = false;
    while (j < length) {
      const c = sql[j];
      if (c === quote) {
        if (sql[j + 1] === quote) {
          j += 2;
          continue;
        }
        j += 1;
        closed = true;
        break;
      }
      if (c === '\n') line += 1;
      j += 1;
    }
    if (!closed) return { ok: false, error: `Unterminated ${errorLabel} starting at line ${startLine}.` };
    push(kind, sql.slice(i, j), startLine);
    i = j;
    return { ok: true };
  };

  while (i < length) {
    const ch = sql[i];

    // Whitespace (including newlines) is collapsed by the layout engine.
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v' || ch === '\u00a0') {
      i += 1;
      continue;
    }

    // Line comment: -- to end of line.
    if (ch === '-' && sql[i + 1] === '-') {
      const newline = sql.indexOf('\n', i);
      const end = newline === -1 ? length : newline;
      push('line_comment', sql.slice(i, end).replace(/[ \t\r]+$/, ''), line);
      i = end;
      continue;
    }

    // Block comment: /* ... */ (non-nested).
    if (ch === '/' && sql[i + 1] === '*') {
      const startLine = line;
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) return { ok: false, error: `Unterminated block comment starting at line ${startLine}.` };
      const text = sql.slice(i, end + 2);
      for (let k = text.indexOf('\n'); k !== -1; k = text.indexOf('\n', k + 1)) line += 1;
      push('block_comment', text, startLine);
      i = end + 2;
      continue;
    }

    // Single-quoted string literal ('it''s' escapes a quote).
    if (ch === "'") {
      const result = readQuoted("'", 'string', 'string literal');
      if (!result.ok) return result;
      continue;
    }

    // Double-quoted identifier ("quoted ""name""" escapes a quote).
    if (ch === '"') {
      const result = readQuoted('"', 'quoted', 'quoted identifier');
      if (!result.ok) return result;
      continue;
    }

    // Backtick-quoted identifier (`name` with doubled-backtick escapes).
    if (ch === '`') {
      const result = readQuoted('`', 'quoted', 'backtick-quoted identifier');
      if (!result.ok) return result;
      continue;
    }

    // Dollar-quoted string ($tag$ ... $tag$), positional parameter ($1) or a plain '$' operator.
    if (ch === '$') {
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const startLine = line;
        const end = sql.indexOf(tag, i + tag.length);
        if (end === -1) {
          return { ok: false, error: `Unterminated dollar-quoted string ${tag} starting at line ${startLine}.` };
        }
        const text = sql.slice(i, end + tag.length);
        for (let k = text.indexOf('\n'); k !== -1; k = text.indexOf('\n', k + 1)) line += 1;
        push('string', text, startLine);
        i = end + tag.length;
        continue;
      }
      const parameter = /^\$\d+/.exec(sql.slice(i));
      if (parameter) {
        push('parameter', parameter[0], line);
        i += parameter[0].length;
        continue;
      }
    }

    // Word / keyword.
    if (WORD_START.test(ch)) {
      let j = i + 1;
      while (j < length && WORD_PART.test(sql[j])) j += 1;
      push('word', sql.slice(i, j), line);
      i = j;
      continue;
    }

    // Number literal (integer, decimal or scientific notation).
    if ((ch >= '0' && ch <= '9') || (ch === '.' && sql[i + 1] !== undefined && sql[i + 1] >= '0' && sql[i + 1] <= '9')) {
      const number = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(sql.slice(i));
      if (number) {
        push('number', number[0], line);
        i += number[0].length;
        continue;
      }
    }

    // Structural punctuation.
    if (ch === '(' || ch === ')' || ch === ',' || ch === ';' || ch === '.') {
      push('punctuation', ch, line);
      i += 1;
      continue;
    }

    // Positional '?' and named ':name' parameters.
    if (ch === '?') {
      const next = sql[i + 1];
      if (next !== '|' && next !== '&') {
        push('parameter', '?', line);
        i += 1;
        continue;
      }
    }
    if (ch === ':' && /[A-Za-z_]/.test(sql[i + 1] ?? '') && sql[i - 1] !== ':') {
      let j = i + 1;
      while (j < length && /[A-Za-z0-9_]/.test(sql[j])) j += 1;
      push('parameter', sql.slice(i, j), line);
      i = j;
      continue;
    }

    // Multi-character operators (longest match).
    let matchedOperator: string | null = null;
    for (const operator of MULTI_CHAR_OPERATORS) {
      if (sql.startsWith(operator, i)) {
        matchedOperator = operator;
        break;
      }
    }
    if (matchedOperator) {
      push('operator', matchedOperator, line);
      i += matchedOperator.length;
      continue;
    }

    // Single-character operator or any other unrecognized character (kept verbatim).
    push('operator', ch, line);
    i += 1;
  }

  return { ok: true, tokens };
}

function previousSignificant(tokens: readonly SqlToken[], index: number): SqlToken | null {
  for (let i = index - 1; i >= 0; i -= 1) {
    const kind = tokens[i].kind;
    if (kind !== 'line_comment' && kind !== 'block_comment') return tokens[i];
  }
  return null;
}

function nextSignificantIndex(tokens: readonly SqlToken[], index: number): number {
  for (let i = index + 1; i < tokens.length; i += 1) {
    const kind = tokens[i].kind;
    if (kind !== 'line_comment' && kind !== 'block_comment') return i;
  }
  return -1;
}

/** Decide whether a keyword token begins a new output line. */
function isClauseStart(tokens: readonly SqlToken[], index: number): boolean {
  const token = tokens[index];
  if (!token.keyword) return false;
  const word = token.upper;
  const prev = previousSignificant(tokens, index);
  const prevWord = prev && prev.kind === 'word' ? prev.upper : null;
  const nextIndex = nextSignificantIndex(tokens, index);
  const nextWord = nextIndex !== -1 && tokens[nextIndex].kind === 'word' ? tokens[nextIndex].upper : null;
  const afterNextIndex = nextIndex !== -1 ? nextSignificantIndex(tokens, nextIndex) : -1;
  const afterNextWord = afterNextIndex !== -1 && tokens[afterNextIndex].kind === 'word' ? tokens[afterNextIndex].upper : null;

  switch (word) {
    case 'SELECT':
    case 'WHERE':
    case 'HAVING':
    case 'LIMIT':
    case 'OFFSET':
    case 'VALUES':
    case 'SET':
    case 'RETURNING':
    case 'UNION':
    case 'WITH':
    case 'CREATE':
    case 'ALTER':
    case 'DROP':
      return true;
    case 'FROM':
      return prevWord !== 'DELETE';
    case 'INSERT':
      return true;
    case 'UPDATE':
    case 'DELETE':
      return !(prevWord !== null && NON_CLAUSE_PREFIXES.has(prevWord));
    case 'ON':
      // `BEFORE UPDATE ON t`, `ON DELETE CASCADE` and `ON UPDATE CURRENT_TIMESTAMP` keep ON attached.
      if (nextWord === 'DELETE' || nextWord === 'UPDATE') return false;
      return !(prevWord !== null && NON_CLAUSE_PREFIXES.has(prevWord));
    case 'JOIN':
      return !(prevWord !== null && JOIN_MODIFIERS.has(prevWord));
    case 'LEFT':
    case 'RIGHT':
    case 'FULL':
      return nextWord === 'JOIN' || (nextWord === 'OUTER' && afterNextWord === 'JOIN');
    case 'INNER':
    case 'CROSS':
    case 'NATURAL':
      return nextWord === 'JOIN';
    case 'GROUP':
    case 'ORDER':
      return nextWord === 'BY';
    default:
      return false;
  }
}

interface EmittedToken {
  kind: TokenKind;
  text: string;
  upper: string;
  keyword: boolean;
  unary: boolean;
}

function isUnaryPosition(prev: EmittedToken | null): boolean {
  if (!prev) return true;
  if (prev.text === '(' || prev.text === ',' || prev.text === ';') return true;
  if (prev.kind === 'operator') return true;
  if (prev.kind === 'parameter') return false;
  if (prev.kind === 'word' && prev.keyword) {
    return prev.upper !== 'NULL' && prev.upper !== 'TRUE' && prev.upper !== 'FALSE' && prev.upper !== 'END';
  }
  return false;
}

/** Spacing rule between two adjacent tokens on the same line (`prev2` is the token before `prev`). */
function needsSpaceBefore(prev: EmittedToken | null, token: EmittedToken, prev2: EmittedToken | null = null): boolean {
  if (!prev) return false;
  const text = token.text;
  if (text === ',' || text === ';' || text === ')' || text === '.' || text === '::' || text === ']' || text === '[') {
    return false;
  }
  if (prev.text === '(' || prev.text === '.' || prev.text === '::' || prev.text === '[') return false;
  if (prev.unary) return false;
  if (text === '(') {
    // Function calls stay tight (`count(*)`, `LEFT(name, 3)`); keywords, operators and
    // table names in DDL/DML clauses get a space (`IN (1, 2)`, `INSERT INTO t (a, b)`).
    if (prev.kind === 'quoted') return false;
    if (prev.kind === 'word') {
      if (prev.keyword) return !FUNCTION_LIKE_KEYWORDS.has(prev.upper);
      return prev2 !== null && prev2.keyword && TABLE_CONTEXT_KEYWORDS.has(prev2.upper);
    }
    return true;
  }
  return true;
}

/**
 * Format a SQL string: re-case keywords, start major clauses on new lines, indent
 * continuation lines by parenthesis depth, collapse whitespace outside literals and
 * normalize spacing around commas, parentheses, dots, casts and operators.
 *
 * Layout rules:
 * - `SELECT`, `FROM`, `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`, `LIMIT`, `OFFSET`,
 *   `JOIN` variants, `ON`, `UNION`, `INSERT`, `VALUES`, `UPDATE`, `SET`, `DELETE FROM`,
 *   `RETURNING`, `WITH`, `CREATE`, `ALTER`, `DROP` start a new line (indented by current depth).
 * - `,` is followed by a single space; there is no space before `,`, after `(`, before `)`.
 * - A parenthesized group that contained a line break ends with `)` on its own indented line.
 * - `;` ends the current line. `--` comments stay at the end of the current line (or on their
 *   own line) and force a line break. Block comments are preserved verbatim.
 *
 * @example formatSql('select a,b from t where id=1')
 * // 'SELECT a, b\nFROM t\nWHERE id = 1'
 */
export function formatSql(sql: string, options: FormatSqlOptions = {}): SqlFormatResult {
  if (typeof sql !== 'string') return { ok: false, error: 'SQL input must be a string.' };
  const keywordCase = options.keywordCase ?? 'upper';
  if (keywordCase !== 'upper' && keywordCase !== 'lower') {
    return { ok: false, error: `Invalid keywordCase "${String(keywordCase)}" (expected "upper" or "lower").` };
  }
  const requestedIndent = options.indent ?? 2;
  const indentSize = Number.isFinite(requestedIndent) ? Math.min(8, Math.max(0, Math.floor(requestedIndent))) : 2;
  const indentUnit = ' '.repeat(indentSize);

  const tokenized = tokenizeSql(sql);
  if (!tokenized.ok) return tokenized;
  const tokens = tokenized.tokens;
  if (tokens.length === 0) return { ok: true, output: '' };

  const out: string[] = [];
  const parenMultiline: boolean[] = [];
  let depth = 0;
  let line = '';
  let lineIndent = '';
  let prev: EmittedToken | null = null;
  let prev2: EmittedToken | null = null;

  const flush = (): void => {
    if (line !== '') {
      out.push((lineIndent + line).replace(/[ \t]+$/, ''));
      line = '';
    }
  };
  const markParenMultiline = (): void => {
    if (parenMultiline.length > 0) parenMultiline[parenMultiline.length - 1] = true;
  };
  /** Record the most recent token on the current line (null resets spacing context). */
  const advancePrev = (info: EmittedToken | null): void => {
    prev2 = info === null ? null : prev;
    prev = info;
  };
  /** Finish the current line (if any) and start a fresh line at the current depth. */
  const breakLine = (): void => {
    flush();
    markParenMultiline();
    lineIndent = indentUnit.repeat(depth);
    prev = null;
    prev2 = null;
  };
  const applyCase = (text: string): string => (keywordCase === 'lower' ? text.toLowerCase() : text.toUpperCase());
  const tokenInfo = (kind: TokenKind, text: string, upper: string, keyword: boolean, unary = false): EmittedToken => ({
    kind,
    text,
    upper,
    keyword,
    unary,
  });

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];

    // ---- Line comments: append to the current line, then force a line break. ----
    if (token.kind === 'line_comment') {
      if (line === '') {
        lineIndent = indentUnit.repeat(depth);
        line = token.text;
      } else {
        line += ` ${token.text}`;
      }
      breakLine();
      continue;
    }

    // ---- Block comments: inline unless they span multiple lines. ----
    if (token.kind === 'block_comment') {
      const info = tokenInfo('block_comment', token.text, token.upper, false);
      if (line === '') {
        lineIndent = indentUnit.repeat(depth);
        line = token.text;
      } else {
        line += (needsSpaceBefore(prev, info, prev2) ? ' ' : '') + token.text;
      }
      if (token.text.includes('\n')) {
        flush();
        markParenMultiline();
        advancePrev(null);
      } else {
        advancePrev(info);
      }
      continue;
    }

    // ---- Semicolon: terminates the statement line. ----
    if (token.kind === 'punctuation' && token.text === ';') {
      if (line === '') {
        lineIndent = indentUnit.repeat(depth);
        line = ';';
      } else {
        line += ';';
      }
      breakLine();
      continue;
    }

    // ---- Opening parenthesis: inline, increases depth. ----
    if (token.kind === 'punctuation' && token.text === '(') {
      const info = tokenInfo('punctuation', '(', '(', false);
      if (line === '') {
        lineIndent = indentUnit.repeat(depth);
        line = '(';
      } else {
        line += (needsSpaceBefore(prev, info, prev2) ? ' ' : '') + '(';
      }
      parenMultiline.push(false);
      depth += 1;
      advancePrev(info);
      continue;
    }

    // ---- Closing parenthesis: its own line at the outer depth when the group was multi-line. ----
    if (token.kind === 'punctuation' && token.text === ')') {
      if (depth === 0) {
        return { ok: false, error: `Unbalanced parentheses: unexpected ")" at line ${token.line}.` };
      }
      const wasMultiline = parenMultiline.pop() === true;
      depth -= 1;
      const info = tokenInfo('punctuation', ')', ')', false);
      if (wasMultiline) {
        breakLine();
        lineIndent = indentUnit.repeat(depth);
        line = ')';
      } else if (line === '') {
        lineIndent = indentUnit.repeat(depth);
        line = ')';
      } else {
        line += ')';
      }
      advancePrev(info);
      continue;
    }

    // ---- Keywords that start a major clause. ----
    const rendered = token.keyword ? applyCase(token.text) : token.text;
    const unary =
      token.kind === 'operator' && (token.text === '-' || token.text === '+' || token.text === '~') && isUnaryPosition(prev);
    const info = tokenInfo(token.kind, rendered, token.upper, token.keyword, unary);

    if (token.keyword && isClauseStart(tokens, index)) {
      if (line !== '') breakLine();
      lineIndent = indentUnit.repeat(depth);
      line = rendered;
      advancePrev(info);
      continue;
    }

    // ---- Ordinary token. ----
    if (line === '') {
      lineIndent = indentUnit.repeat(depth);
      line = rendered;
    } else {
      line += (needsSpaceBefore(prev, info, prev2) ? ' ' : '') + rendered;
    }
    advancePrev(info);
  }

  if (depth !== 0) {
    return { ok: false, error: `Unbalanced parentheses: ${depth} unclosed "(" at end of input.` };
  }
  flush();
  return { ok: true, output: out.join('\n') };
}
