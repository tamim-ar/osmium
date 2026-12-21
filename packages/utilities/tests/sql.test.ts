import { describe, expect, it } from 'vitest';
import { SQL_KEYWORDS, formatSql } from '../src';

/** Format SQL and assert success, returning the formatted text. */
function fmt(sql: string, options?: Parameters<typeof formatSql>[1]): string {
  const result = formatSql(sql, options);
  if (!result.ok) throw new Error(`Expected formatting to succeed, got: ${result.error}`);
  return result.output;
}

describe('formatSql: clauses and keywords', () => {
  it('formats a full SELECT statement with join, grouping and ordering', () => {
    const sql =
      "select u.id, u.name, count(o.id) as order_count from users u left join orders o on o.user_id = u.id and o.status = 'paid' where u.active = true group by u.id, u.name having count(o.id) > 0 order by order_count desc limit 10 offset 5;";
    expect(fmt(sql)).toBe(
      [
        'SELECT u.id, u.name, count(o.id) AS order_count',
        'FROM users u',
        'LEFT JOIN orders o',
        'ON o.user_id = u.id AND o.status = \'paid\'',
        'WHERE u.active = TRUE',
        'GROUP BY u.id, u.name',
        'HAVING count(o.id) > 0',
        'ORDER BY order_count DESC',
        'LIMIT 10',
        'OFFSET 5;',
      ].join('\n'),
    );
  });

  it('handles every JOIN variant without breaking the join phrase across lines', () => {
    const sql =
      'select * from a join b on a.id = b.a_id left outer join c on b.id = c.b_id inner join d using (id) right join e on e.x = a.x full outer join f on f.y = a.y cross join g';
    expect(fmt(sql)).toBe(
      [
        'SELECT *',
        'FROM a',
        'JOIN b',
        'ON a.id = b.a_id',
        'LEFT OUTER JOIN c',
        'ON b.id = c.b_id',
        'INNER JOIN d USING (id)',
        'RIGHT JOIN e',
        'ON e.x = a.x',
        'FULL OUTER JOIN f',
        'ON f.y = a.y',
        'CROSS JOIN g',
      ].join('\n'),
    );
  });

  it('formats INSERT, VALUES, UPDATE, DELETE and RETURNING statements', () => {
    expect(fmt("insert into users (id, name, active) values (1, 'Ada', true), (2, 'O''Brien', false) returning id;")).toBe(
      [
        'INSERT INTO users (id, name, active)',
        "VALUES (1, 'Ada', TRUE), (2, 'O''Brien', FALSE)",
        'RETURNING id;',
      ].join('\n'),
    );

    expect(fmt("update users set name = 'Grace', updated_at = now() where id = 1 returning *")).toBe(
      ['UPDATE users', "SET name = 'Grace', updated_at = now()", 'WHERE id = 1', 'RETURNING *'].join('\n'),
    );

    expect(fmt('delete from users where id = 1 returning id')).toBe(
      ['DELETE FROM users', 'WHERE id = 1', 'RETURNING id'].join('\n'),
    );

    expect(fmt('insert into users (id, name) select id, name from staging')).toBe(
      ['INSERT INTO users (id, name)', 'SELECT id, name', 'FROM staging'].join('\n'),
    );
  });

  it('formats upserts with ON CONFLICT and keeps ON DELETE / ON UPDATE inline', () => {
    expect(fmt('insert into t (a, b) values (1, 2) on conflict (id) do update set a = 1 returning id')).toBe(
      ['INSERT INTO t (a, b)', 'VALUES (1, 2)', 'ON conflict (id) do UPDATE', 'SET a = 1', 'RETURNING id'].join('\n'),
    );

    const ddl =
      'create table users (id integer primary key, name text not null, email text unique, foreign key (team_id) references teams (id) on delete cascade on update no action)';
    expect(fmt(ddl)).toBe(
      'CREATE TABLE users (id integer PRIMARY KEY, name text NOT NULL, email text UNIQUE, FOREIGN KEY (team_id) REFERENCES teams (id) ON DELETE cascade ON UPDATE no action)',
    );
  });

  it('formats WITH clauses, UNION ALL, ORDER BY and inline CASE expressions', () => {
    const sql =
      "with active as (select id from users where active = true) select id, case when score > 90 then 'A' else 'B' end as grade from active union all select id, 'C' from archived order by id asc";
    expect(fmt(sql)).toBe(
      [
        'WITH active AS (',
        '  SELECT id',
        '  FROM users',
        '  WHERE active = TRUE',
        ')',
        "SELECT id, CASE WHEN score > 90 THEN 'A' ELSE 'B' END AS grade",
        'FROM active',
        'UNION ALL',
        "SELECT id, 'C'",
        'FROM archived',
        'ORDER BY id ASC',
      ].join('\n'),
    );
  });

  it('keeps non-clause keywords inline (DISTINCT, IN, IS NULL, EXISTS, BETWEEN, LIKE, NOT)', () => {
    const sql =
      "select distinct name from users where id in (1, 2) and deleted_at is null and not exists (select 1 from bans) and age between 18 and 65 and name like 'A%'";
    expect(fmt(sql)).toBe(
      [
        'SELECT DISTINCT name',
        'FROM users',
        'WHERE id IN (1, 2) AND deleted_at IS NULL AND NOT EXISTS (',
        '  SELECT 1',
        '  FROM bans',
        ') AND age BETWEEN 18 AND 65 AND name LIKE \'A%\'',
      ].join('\n'),
    );
  });

  it('applies keywordCase and treats keywords case-insensitively on input', () => {
    expect(fmt('SELECT a FROM t LEFT JOIN u ON t.id = u.id WHERE x = 1', { keywordCase: 'lower' })).toBe(
      ['select a', 'from t', 'left join u', 'on t.id = u.id', 'where x = 1'].join('\n'),
    );
    expect(fmt('SeLeCt a FrOm t')).toBe('SELECT a\nFROM t');
  });

  it('exposes the recognized keyword set', () => {
    expect(SQL_KEYWORDS.has('SELECT')).toBe(true);
    expect(SQL_KEYWORDS.has('RETURNING')).toBe(true);
    expect(SQL_KEYWORDS.has('COUNT')).toBe(false);
  });
});

describe('formatSql: parentheses and indentation', () => {
  it('keeps single-line parenthesized groups inline and indents subqueries', () => {
    expect(fmt('select a from t where x in (select id from u where u.active = true)')).toBe(
      ['SELECT a', 'FROM t', 'WHERE x IN (', '  SELECT id', '  FROM u', '  WHERE u.active = TRUE', ')'].join('\n'),
    );
    expect(fmt('select * from (select id, name from users where active = true) as u where u.id > 10')).toBe(
      ['SELECT *', 'FROM (', '  SELECT id, name', '  FROM users', '  WHERE active = TRUE', ') AS u', 'WHERE u.id > 10'].join('\n'),
    );
  });

  it('handles nested subqueries and closes each multi-line group on its own line', () => {
    expect(fmt('select * from (select * from (select 1) as x) as y')).toBe(
      ['SELECT *', 'FROM (', '  SELECT *', '  FROM (', '    SELECT 1', '  ) AS x', ') AS y'].join('\n'),
    );
  });

  it('respects the indent option', () => {
    const sql = 'select a from t where x in (select id from u)';
    expect(fmt(sql, { indent: 4 })).toBe(
      ['SELECT a', 'FROM t', 'WHERE x IN (', '    SELECT id', '    FROM u', ')'].join('\n'),
    );
    expect(fmt('select * from (select 1) x', { indent: 0 })).toBe(['SELECT *', 'FROM (', 'SELECT 1', ') x'].join('\n'));
    // Out-of-range values are clamped; NaN falls back to 2.
    expect(fmt(sql, { indent: 100 })).toBe(
      ['SELECT a', 'FROM t', 'WHERE x IN (', '        SELECT id', '        FROM u', ')'].join('\n'),
    );
    expect(fmt(sql, { indent: Number.NaN })).toContain('\n  SELECT id');
  });

  it('keeps single-line parentheses inline with IN lists and function calls', () => {
    expect(fmt('select * from users where id in (1, 2, 3) and name like \'A%\'')).toBe(
      ["SELECT *", 'FROM users', "WHERE id IN (1, 2, 3) AND name LIKE 'A%'"].join('\n'),
    );
    expect(fmt('select left(name, 3), coalesce(nickname, name) from users')).toBe(
      ['SELECT LEFT(name, 3), coalesce(nickname, name)', 'FROM users'].join('\n'),
    );
  });

  it('dedents closing parentheses of multi-line groups that only contain a comment', () => {
    expect(fmt('select * from t where id in (1, -- first\n2)')).toBe(
      ['SELECT *', 'FROM t', 'WHERE id IN (1, -- first', '  2', ')'].join('\n'),
    );
  });
});

describe('formatSql: literals, identifiers, comments and whitespace', () => {
  it('preserves single-quoted strings with doubled quotes and treats their contents as opaque', () => {
    expect(fmt("select 'select from where' as txt, 'it''s -- fine' as note from t")).toBe(
      ["SELECT 'select from where' AS txt, 'it''s -- fine' AS note", 'FROM t'].join('\n'),
    );
  });

  it('preserves double-quoted and backtick-quoted identifiers', () => {
    expect(fmt('select "user""name", `order`, "from" from t')).toBe(
      ['SELECT "user""name", `order`, "from"', 'FROM t'].join('\n'),
    );
    expect(fmt('select "group", group_name from t order by group_name')).toBe(
      ['SELECT "group", group_name', 'FROM t', 'ORDER BY group_name'].join('\n'),
    );
  });

  it('preserves dollar-quoted strings and parameters', () => {
    expect(fmt('create function f() returns int as $$ select 1; $$ language sql;')).toBe(
      'CREATE function f() returns int AS $$ select 1; $$ language sql;',
    );
    expect(fmt('select $1, $tag$from$x$tag$ from t where id = $1 and flag = ?')).toBe(
      ['SELECT $1, $tag$from$x$tag$', 'FROM t', 'WHERE id = $1 AND flag = ?'].join('\n'),
    );
  });

  it('keeps line comments at the end of the current line and forces a newline', () => {
    const sql = "select 'select from where' as txt, \"user\"\"name\" from t -- get users\nwhere note = 'it''s /* not a comment */' /* inline */ and x = 1";
    expect(fmt(sql)).toBe(
      [
        'SELECT \'select from where\' AS txt, "user""name"',
        'FROM t -- get users',
        "WHERE note = 'it''s /* not a comment */' /* inline */ AND x = 1",
      ].join('\n'),
    );

    expect(fmt('-- header\nselect 1')).toBe('-- header\nSELECT 1');
    expect(fmt('select 1 -- trailing comment')).toBe('SELECT 1 -- trailing comment');
  });

  it('handles block comments inline, on their own line and across multiple lines', () => {
    expect(fmt('select /* leading */ a, b from t')).toBe(['SELECT /* leading */ a, b', 'FROM t'].join('\n'));
    expect(fmt('/* header */ select 1')).toBe('/* header */\nSELECT 1');
    expect(fmt('select /* line 1\nline 2 */ a from t')).toBe('SELECT /* line 1\nline 2 */\na\nFROM t');
  });

  it('formats casts, dots, star expansions, unary signs and numbers', () => {
    expect(fmt('select a.b::int, t.*, (a + b) * 2 as total from schema.tbl t')).toBe(
      ['SELECT a.b::int, t.*, (a + b) * 2 AS total', 'FROM schema.tbl t'].join('\n'),
    );
    expect(fmt('select -1, +2, a - b, -a, 2 * -3 from t where x = -4 and y = 1.5e3 and z = .5 and n != -1')).toBe(
      ['SELECT -1, +2, a - b, -a, 2 * -3', 'FROM t', 'WHERE x = -4 AND y = 1.5e3 AND z = .5 AND n != -1'].join('\n'),
    );
  });

  it('collapses whitespace outside literals and handles multiple statements', () => {
    expect(fmt('select\n\n   a,\t b\nfrom   t')).toBe('SELECT a, b\nFROM t');
    expect(fmt('select 1; select 2;')).toBe('SELECT 1;\nSELECT 2;');
    expect(fmt('select 1;select 2')).toBe('SELECT 1;\nSELECT 2');
  });

  it('returns an empty string for empty or whitespace-only input', () => {
    expect(formatSql('')).toEqual({ ok: true, output: '' });
    expect(formatSql('   \n\t  ')).toEqual({ ok: true, output: '' });
    expect(formatSql('-- only a comment')).toEqual({ ok: true, output: '-- only a comment' });
  });

  it('is idempotent for already formatted output', () => {
    const sql =
      "insert into users (id, name) values (1, 'Ada') on conflict (id) do update set name = 'Grace' where users.id = 1 returning id;";
    const once = fmt(sql);
    expect(fmt(once)).toBe(once);
  });
});

describe('formatSql: errors', () => {
  it('rejects unbalanced parentheses', () => {
    expect(formatSql('select (1')).toEqual({
      ok: false,
      error: 'Unbalanced parentheses: 1 unclosed "(" at end of input.',
    });
    expect(formatSql('select ((1)')).toEqual({
      ok: false,
      error: 'Unbalanced parentheses: 1 unclosed "(" at end of input.',
    });
    expect(formatSql('select 1)')).toEqual({
      ok: false,
      error: 'Unbalanced parentheses: unexpected ")" at line 1.',
    });
    const multiLine = formatSql('select 1\nfrom t\nwhere (a = 1))');
    expect(multiLine.ok).toBe(false);
    if (!multiLine.ok) expect(multiLine.error).toBe('Unbalanced parentheses: unexpected ")" at line 3.');
  });

  it('rejects unterminated strings and quoted identifiers', () => {
    expect(formatSql("select 'abc")).toEqual({
      ok: false,
      error: 'Unterminated string literal starting at line 1.',
    });
    expect(formatSql("select 1\nfrom t\nwhere x = 'oops")).toEqual({
      ok: false,
      error: 'Unterminated string literal starting at line 3.',
    });
    expect(formatSql("select 'it''s")).toEqual({
      ok: false,
      error: 'Unterminated string literal starting at line 1.',
    });
    expect(formatSql('select "col from t')).toEqual({
      ok: false,
      error: 'Unterminated quoted identifier starting at line 1.',
    });
    expect(formatSql('select `col from t')).toEqual({
      ok: false,
      error: 'Unterminated backtick-quoted identifier starting at line 1.',
    });
  });

  it('rejects unterminated comments and dollar-quoted strings', () => {
    expect(formatSql('select /* hi')).toEqual({
      ok: false,
      error: 'Unterminated block comment starting at line 1.',
    });
    expect(formatSql('select 1\n/* start\nnever ends')).toEqual({
      ok: false,
      error: 'Unterminated block comment starting at line 2.',
    });
    expect(formatSql('select $$abc')).toEqual({
      ok: false,
      error: 'Unterminated dollar-quoted string $$ starting at line 1.',
    });
    const tagged = formatSql('select $tag$abc');
    expect(tagged.ok).toBe(false);
    if (!tagged.ok) expect(tagged.error).toBe('Unterminated dollar-quoted string $tag$ starting at line 1.');
  });

  it('validates options and input type', () => {
    expect(formatSql(123 as unknown as string)).toEqual({ ok: false, error: 'SQL input must be a string.' });
    const badCase = formatSql('select 1', { keywordCase: 'title' as unknown as 'upper' });
    expect(badCase.ok).toBe(false);
    if (!badCase.ok) expect(badCase.error).toBe('Invalid keywordCase "title" (expected "upper" or "lower").');
  });
});
