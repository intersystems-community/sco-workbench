/**
 * Structural checks on one SQL statement (design §9.4 steps 1–2): it must be a
 * single read-only SELECT over allowed schemas, and — for a row set — list one
 * row per record with its key and no ORDER BY / TOP. Everything here is a pure
 * function of the token stream; nothing talks to IRIS.
 */
import { identName, isKeyword, isPunct, significant, tokenize, type Token } from './tokenizer.js';

/** Schemas a decision's SQL may read. SC_Core_Data_Internal holds the issue tables. */
export const DEFAULT_ALLOWED_SCHEMAS: readonly string[] = ['SC_Data', 'SC_Core_Data_Internal'];

/** The derived-table alias the backend uses when it embeds a row set; reserved in input SQL. */
export const ROW_ALIAS = 'wbr';

/** Keywords that make a statement something other than a read. */
const FORBIDDEN = new Set([
  'INTO',
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'CALL',
  'EXEC',
  'EXECUTE',
  'LOCK',
  'UNLOCK',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'START',
  'USE',
  'LOAD',
  'BUILD',
  'PURGE',
  'TUNE',
  'FREEZE',
  'UNFREEZE',
  '%NOLOCK',
  '%NOCHECK',
  '%NOTRIGGER',
  '%NOINDEX',
]);

/** Words that end a FROM clause at the same nesting depth. */
const FROM_ENDERS = new Set([
  'WHERE',
  'GROUP',
  'HAVING',
  'ORDER',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'ON',
  'USING',
  'FETCH',
  'LIMIT',
  'FOR',
  'WITH',
]);

const JOIN_WORDS = new Set(['JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'CROSS', 'NATURAL']);


/** SQL words that are never column references (for the scalar inputs view). */
const NON_COLUMN_WORDS = new Set([
  'SELECT', 'DISTINCT', 'ALL', 'TOP', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'BETWEEN',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'AS', 'ON', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'OUTER', 'FULL', 'CROSS',
  'EXISTS', 'ANY', 'SOME', 'TRUE', 'FALSE', 'ASC', 'DESC', 'ORDER', 'BY', 'GROUP', 'HAVING', 'UNION', 'CAST',
  'CONVERT', 'DATE', 'TIME', 'TIMESTAMP', 'INTEGER', 'INT', 'VARCHAR', 'CHAR', 'NUMERIC', 'DECIMAL', 'DOUBLE',
  'FLOAT', 'BIT', 'BOOLEAN', 'DATETIME', 'SMALLINT', 'BIGINT', 'TINYINT', 'ESCAPE', 'INTERVAL',
  '%STARTSWITH', '%CONTAINS', '%MATCHES', '%PATTERN', '%EXACT', '%SQLUPPER', '%SQLSTRING', '%UPPER',
  'DD', 'MM', 'YY', 'YYYY', 'HH', 'MI', 'SS', 'DAY', 'MONTH', 'YEAR', 'HOUR', 'MINUTE', 'SECOND', 'WEEK', 'QUARTER',
]);

export class SqlCheckError extends Error {
  constructor(
    message: string,
    /** Machine-readable reason, shown to the skill as the regeneration hint. */
    readonly reason: string,
  ) {
    super(message);
  }
}

export interface TableRef {
  schema: string | null;
  table: string;
  alias: string | null;
}

/** A table reference and its token index (for CTE scoping). */
interface PlacedTableRef extends TableRef {
  at: number;
}

export interface SelectItem {
  /** The item's tokens (without the alias). */
  tokens: Token[];
  /** Output column name, or null for an unaliased expression; '*' for a star. */
  name: string | null;
}

export interface StatementShape {
  tokens: Token[];
  /** Index in `tokens` of the main (outer) SELECT keyword. */
  selectAt: number;
  cteNames: string[];
  items: SelectItem[];
  /** Index of the outer FROM, or -1 when there is none. */
  fromAt: number;
  /** Index of the first select item's first token, and the index just after the last item's (aliases included). */
  itemsAt: number;
  itemsEnd: number;
  hasTop: boolean;
  hasDistinct: boolean;
  hasOrderBy: boolean;
  hasGroupBy: boolean;
  hasUnion: boolean;
  tables: TableRef[];
}

/**
 * Check §9.4 step 1 and return the statement's outer shape. Throws SqlCheckError
 * for anything that is not one read-only SELECT over the allowed schemas.
 */
export function analyzeStatement(
  sql: string,
  allowedSchemas: readonly string[] = DEFAULT_ALLOWED_SCHEMAS,
  opts: { derived?: boolean } = {},
): StatementShape {
  let tokens: Token[];
  try {
    tokens = significant(tokenize(sql));
  } catch (err) {
    throw new SqlCheckError((err as Error).message, 'syntax');
  }
  if (!tokens.length) throw new SqlCheckError('The SQL is empty.', 'empty');
  if (!isKeyword(tokens[0], 'SELECT', 'WITH')) {
    throw new SqlCheckError('The SQL must be one SELECT statement (it may start with WITH).', 'not-select');
  }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (isPunct(t, ';')) throw new SqlCheckError('The SQL must be one statement: remove the ";".', 'multiple-statements');
    if (t.kind === 'ident' && FORBIDDEN.has(t.text.toUpperCase())) {
      throw new SqlCheckError(`The SQL must only read data, but it uses ${t.text.toUpperCase()}.`, 'not-read-only');
    }
    // Input SQL may not use the backend's own derived-table alias; derived SQL does, by design.
    if (!opts.derived && t.kind === 'ident' && t.text.toLowerCase() === ROW_ALIAS) {
      throw new SqlCheckError(`"${ROW_ALIAS}" is reserved for the SCO Workbench; use another alias.`, 'reserved-alias');
    }
    if (t.kind === 'param') {
      throw new SqlCheckError('Write values literally (or as :markers), not as "?".', 'positional-param');
    }
  }

  checkBalanced(tokens);
  const ctes = readCtes(tokens);
  const cteNames = ctes.map((c) => c.name);
  const selectAt = outerSelectIndex(tokens);
  checkCalls(tokens);
  const tables = collectTables(tokens);
  const allowed = new Set(allowedSchemas.map((s) => s.toUpperCase()));
  for (const t of tables) {
    if (t.schema === null) {
      // A CTE name only means the CTE after its own definition; elsewhere it would
      // be a real table in the default schema.
      if (!ctes.some((c) => c.name.toUpperCase() === t.table.toUpperCase() && c.end <= t.at)) {
        throw new SqlCheckError(
          `Table "${t.table}" has no schema; write it as SC_Data.${t.table}.`,
          'unqualified-table',
        );
      }
      continue;
    }
    if (!allowed.has(t.schema.toUpperCase())) {
      throw new SqlCheckError(
        `The SQL reads ${t.schema}.${t.table}, but only these schemas are allowed: ${allowedSchemas.join(', ')}.`,
        'schema-not-allowed',
      );
    }
  }

  const outer = outerClauses(tokens, selectAt);
  return { tokens, selectAt, cteNames, tables: tables.map(({ at: _at, ...t }) => t), ...outer };
}

/** Every "(" closes and nothing closes that was not opened; the same for "{". */
function checkBalanced(tokens: Token[]): void {
  let paren = 0;
  let brace = 0;
  for (const t of tokens) {
    if (isPunct(t, '(')) paren++;
    else if (isPunct(t, ')')) paren--;
    else if (isPunct(t, '{')) brace++;
    else if (isPunct(t, '}')) brace--;
    if (paren < 0 || brace < 0) throw new SqlCheckError('The SQL closes a parenthesis or brace it never opened.', 'unbalanced');
  }
  if (paren !== 0 || brace !== 0) throw new SqlCheckError('The SQL leaves a parenthesis or brace open.', 'unbalanced');
}

/** WITH a AS (...), b (x, y) AS (...) → each name and the token index after its definition. */
function readCtes(tokens: Token[]): { name: string; end: number }[] {
  if (!isKeyword(tokens[0], 'WITH')) return [];
  const out: { name: string; end: number }[] = [];
  let i = 1;
  if (isKeyword(tokens[i], 'RECURSIVE')) {
    throw new SqlCheckError('Recursive queries (WITH RECURSIVE) are not supported.', 'recursive-cte');
  }
  while (i < tokens.length) {
    const name = tokens[i];
    if (!name || (name.kind !== 'ident' && name.kind !== 'qident')) break;
    i++;
    if (isPunct(tokens[i], '(')) i = skipParens(tokens, i);
    if (!isKeyword(tokens[i], 'AS')) break;
    i++;
    if (!isPunct(tokens[i], '(')) break;
    i = skipParens(tokens, i);
    out.push({ name: identName(name), end: i });
    if (isPunct(tokens[i], ',')) {
      i++;
      continue;
    }
    break;
  }
  return out;
}

/** Index just after the matching ")" for the "(" at `open`. */
function skipParens(tokens: Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (isPunct(tokens[i], '(')) depth++;
    else if (isPunct(tokens[i], ')')) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  throw new SqlCheckError('A "(" is never closed.', 'syntax');
}

/** The first SELECT at depth 0 (after any CTE definitions). */
function outerSelectIndex(tokens: Token[]): number {
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (isPunct(tokens[i], '(')) depth++;
    else if (isPunct(tokens[i], ')')) depth--;
    else if (depth === 0 && isKeyword(tokens[i], 'SELECT')) return i;
  }
  throw new SqlCheckError('The SQL has no SELECT.', 'not-select');
}

/**
 * Functions a decision's SQL may call: IRIS's built-in scalar and aggregate
 * functions. Anything else followed by "(" is a stored function (SqlProc), which
 * IRIS resolves in the default schema and which could have side effects.
 */
const BUILTIN_FUNCTIONS = new Set([
  // aggregates
  'COUNT', 'SUM', 'MIN', 'MAX', 'AVG', 'LIST', '%DLIST', 'GROUP_CONCAT', 'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP', 'VARIANCE', 'VAR_POP', 'VAR_SAMP',
  // conditionals and conversion
  'CAST', 'CONVERT', 'COALESCE', 'NULLIF', 'IFNULL', 'ISNULL', 'NVL', 'DECODE', 'GREATEST', 'LEAST', 'ISNUMERIC', 'TO_CHAR', 'TO_DATE', 'TO_NUMBER', 'TO_TIMESTAMP',
  // strings
  'UPPER', 'LOWER', 'UCASE', 'LCASE', 'TRIM', 'LTRIM', 'RTRIM', 'SUBSTRING', 'SUBSTR', 'LEFT', 'RIGHT', 'LENGTH', 'LEN', 'CHAR_LENGTH', 'CHARACTER_LENGTH',
  'CONCAT', 'REPLACE', 'STUFF', 'REVERSE', 'REPEAT', 'REPLICATE', 'SPACE', 'LPAD', 'RPAD', 'INSTR', 'CHARINDEX', 'POSITION', 'LOCATE', 'ASCII', 'CHAR', 'STRING', 'XMLELEMENT',
  '%EXACT', '%SQLUPPER', '%SQLSTRING', '%UPPER', '%ALPHAUP', '%STRING', '%TRUNCATE', '%MVR', '%PLUS', '%MINUS', '%INTERNAL', '%EXTERNAL', '%ODBCIN', '%ODBCOUT', '%OBJECT', '%LIST',
  '$EXTRACT', '$PIECE', '$LENGTH', '$FIND', '$LIST', '$LISTGET', '$LISTLENGTH', '$LISTBUILD', '$LISTFROMSTRING', '$LISTTOSTRING', '$JUSTIFY', '$TRANSLATE', '%INLIST', '%FIND',
  // numbers
  'ABS', 'CEILING', 'CEIL', 'FLOOR', 'ROUND', 'TRUNCATE', 'MOD', 'POWER', 'SQRT', 'SQUARE', 'EXP', 'LOG', 'LOG10', 'SIGN', 'PI', 'RAND', 'DEGREES', 'RADIANS', 'SIN', 'COS', 'TAN', 'ASIN', 'ACOS', 'ATAN', 'ATAN2', 'COT',
  // dates and times
  'GETDATE', 'GETUTCDATE', 'NOW', 'SYSDATE', 'CURDATE', 'CURTIME', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'DATEADD', 'DATEDIFF', 'DATEPART', 'DATENAME', 'TIMESTAMPADD', 'TIMESTAMPDIFF',
  'YEAR', 'MONTH', 'DAY', 'DAYOFMONTH', 'DAYOFWEEK', 'DAYOFYEAR', 'DAYNAME', 'MONTHNAME', 'WEEK', 'QUARTER', 'HOUR', 'MINUTE', 'SECOND', 'LAST_DAY', 'ADD_MONTHS', 'TO_POSIXTIME', 'DATE', 'TIME', 'TIMESTAMP',
  // window helpers that do not reach other tables
  'ROW_NUMBER', 'RANK', 'DENSE_RANK',
]);

/** Function calls: qualified names are stored procedures; unqualified ones must be built-ins. */
function checkCalls(tokens: Token[]): void {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'ident' && t.text.startsWith('$$')) {
      throw new SqlCheckError(`The SQL calls the ObjectScript function ${t.text}, which is not allowed.`, 'procedure-call');
    }
    if (!isPunct(tokens[i + 1], '(') || t.kind !== 'ident' || isPunct(tokens[i - 1], '.')) continue;
    const w = t.text.toUpperCase();
    if (SPACED_BEFORE_PAREN.has(w) || BUILTIN_FUNCTIONS.has(w) || NON_FUNCTION_WORDS.has(w)) continue;
    throw new SqlCheckError(`The SQL calls ${t.text}(…), which is not a built-in SQL function (stored functions are not allowed).`, 'procedure-call');
  }
  for (let i = 2; i < tokens.length; i++) {
    if (!isPunct(tokens[i], '(')) continue;
    if (isPunct(tokens[i - 2], '.') && (tokens[i - 1]?.kind === 'ident' || tokens[i - 1]?.kind === 'qident')) {
      const name = tokens
        .slice(Math.max(0, i - 3), i)
        .map((t) => t.text)
        .join('');
      throw new SqlCheckError(`The SQL calls the stored procedure ${name}(…), which is not allowed.`, 'procedure-call');
    }
  }
}

/** Every table named in a FROM / JOIN clause, at any depth. */
function collectTables(tokens: Token[]): PlacedTableRef[] {
  const out: PlacedTableRef[] = [];
  // fromAtDepth[d] = true while the scanner is inside a FROM clause at depth d.
  const inFrom: boolean[] = [false];
  // A FROM is a table clause only in a group that a SELECT opened — not the FROM of
  // TRIM(LEADING 'x' FROM col) or SUBSTRING(x FROM 1).
  const sawSelect: boolean[] = [false];
  let depth = 0;
  let expectTable = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (isPunct(t, '(')) {
      // A "(" where a table belongs must open a subquery: IRIS also accepts
      // FROM (SC_Data.X) and FROM (a JOIN b), whose tables this scan would not see.
      if (expectTable && !isKeyword(tokens[i + 1], 'SELECT', 'WITH')) {
        throw new SqlCheckError('Write tables without parentheses (a "(" after FROM or JOIN must start a subquery).', 'parenthesized-table');
      }
      depth++;
      inFrom[depth] = false;
      sawSelect[depth] = false;
      expectTable = false;
      continue;
    }
    if (isPunct(t, ')')) {
      inFrom[depth] = false;
      depth--;
      expectTable = false;
      continue;
    }
    if (isKeyword(t, 'SELECT')) {
      sawSelect[depth] = true;
      inFrom[depth] = false;
      continue;
    }
    if (isKeyword(t, 'FROM') && sawSelect[depth]) {
      inFrom[depth] = true;
      expectTable = true;
      continue;
    }
    if (isKeyword(t, 'JOIN')) {
      inFrom[depth] = true;
      expectTable = true;
      continue;
    }
    if (!inFrom[depth]) continue;
    if (t.kind === 'ident' && FROM_ENDERS.has(t.text.toUpperCase())) {
      if (!isKeyword(t, 'ON') && !isKeyword(t, 'USING')) inFrom[depth] = false;
      expectTable = false;
      continue;
    }
    if (isPunct(t, ',')) {
      expectTable = true;
      continue;
    }
    if (expectTable && (t.kind === 'ident' || t.kind === 'qident') && !JOIN_WORDS.has(t.text.toUpperCase())) {
      const parts = [identName(t)];
      let j = i;
      while (isPunct(tokens[j + 1], '.') && (tokens[j + 2]?.kind === 'ident' || tokens[j + 2]?.kind === 'qident')) {
        parts.push(identName(tokens[j + 2]!));
        j += 2;
      }
      let alias: string | null = null;
      let k = j + 1;
      if (isKeyword(tokens[k], 'AS')) k++;
      const a = tokens[k];
      if (a && (a.kind === 'ident' || a.kind === 'qident') && !isClauseWord(a)) alias = identName(a);
      out.push({
        schema: parts.length > 1 ? parts.slice(0, -1).join('.') : null,
        table: parts[parts.length - 1]!,
        alias,
        at: i,
      });
      i = alias ? k : j;
      expectTable = false;
      continue;
    }
    if (t.kind === 'ident' && JOIN_WORDS.has(t.text.toUpperCase())) expectTable = false;
  }
  return out;
}

function isClauseWord(t: Token): boolean {
  if (t.kind !== 'ident') return false;
  const w = t.text.toUpperCase();
  return FROM_ENDERS.has(w) || JOIN_WORDS.has(w);
}

/** Select items and outer clauses of the main SELECT. */
function outerClauses(
  tokens: Token[],
  selectAt: number,
): Omit<StatementShape, 'tokens' | 'selectAt' | 'cteNames' | 'tables'> {
  let i = selectAt + 1;
  let hasDistinct = false;
  let hasTop = false;
  if (isKeyword(tokens[i], 'DISTINCT', 'ALL')) {
    hasDistinct = isKeyword(tokens[i], 'DISTINCT');
    i++;
  }
  if (isKeyword(tokens[i], 'TOP')) {
    hasTop = true;
    i++;
    if (isPunct(tokens[i], '(')) i = skipParens(tokens, i);
    else i++;
  }
  const items: SelectItem[] = [];
  const itemsAt = i;
  let depth = 0;
  let current: Token[] = [];
  let fromAt = -1;
  for (; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (isPunct(t, '(')) depth++;
    if (isPunct(t, ')')) depth--;
    if (depth === 0 && isKeyword(t, 'FROM')) {
      fromAt = i;
      break;
    }
    if (depth === 0 && isPunct(t, ',')) {
      items.push(selectItem(current));
      current = [];
      continue;
    }
    if (depth < 0) break;
    current.push(t);
  }
  if (current.length) items.push(selectItem(current));
  const itemsEnd = i;

  let hasOrderBy = false;
  let hasGroupBy = false;
  let hasUnion = false;
  depth = 0;
  for (let k = fromAt < 0 ? tokens.length : fromAt; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (isPunct(t, '(')) depth++;
    else if (isPunct(t, ')')) depth--;
    else if (depth === 0 && isKeyword(t, 'ORDER') && isKeyword(tokens[k + 1], 'BY')) hasOrderBy = true;
    else if (depth === 0 && isKeyword(t, 'GROUP') && isKeyword(tokens[k + 1], 'BY')) hasGroupBy = true;
    else if (depth === 0 && isKeyword(t, 'UNION', 'INTERSECT', 'EXCEPT')) hasUnion = true;
  }
  return { items, fromAt, itemsAt, itemsEnd, hasTop, hasDistinct, hasOrderBy, hasGroupBy, hasUnion };
}

function selectItem(tokens: Token[]): SelectItem {
  const n = tokens.length;
  const last = tokens[n - 1];
  if (n === 1 && isPunct(last, '*')) return { tokens, name: '*' };
  if (n >= 3 && isPunct(last, '*') && isPunct(tokens[n - 2], '.')) return { tokens, name: '*' };
  if (n >= 3 && isKeyword(tokens[n - 2], 'AS') && last && (last.kind === 'ident' || last.kind === 'qident')) {
    return { tokens: tokens.slice(0, n - 2), name: identName(last) };
  }
  // `CASE … END` ends with a keyword, not an implicit alias.
  if (last && (last.kind === 'ident' || last.kind === 'qident') && !(last.kind === 'ident' && isKeyword(last, 'END'))) {
    // a.b → b; a b (implicit alias) → b; a → a
    const prev = tokens[n - 2];
    if (n === 1 || isPunct(prev, '.')) return { tokens, name: identName(last) };
    if (prev && (prev.kind === 'ident' || prev.kind === 'qident' || isPunct(prev, ')') || prev.kind === 'number' || prev.kind === 'string')) {
      return { tokens: tokens.slice(0, n - 1), name: identName(last) };
    }
  }
  return { tokens, name: null };
}

/** The statement's output column names (case preserved), or null when it selects "*". */
export function outputColumns(shape: StatementShape): string[] | null {
  if (shape.items.some((it) => it.name === '*')) return null;
  return shape.items.map((it) => it.name ?? '');
}

/**
 * §9.4 step 2: a row set lists one row per record — the key column is selected,
 * every column the aggregate / outputs / ordering use is selected, and there is
 * no ORDER BY or TOP (IRIS rejects ORDER BY inside a derived table, and the outer
 * queries order deterministically anyway).
 */
export function checkRowSet(sql: string, requiredColumns: readonly string[], allowedSchemas?: readonly string[]): StatementShape {
  const shape = analyzeStatement(sql, allowedSchemas);
  if (shape.hasOrderBy) throw new SqlCheckError('A row set must not use ORDER BY.', 'row-set-order-by');
  if (shape.hasTop) throw new SqlCheckError('A row set must not use TOP.', 'row-set-top');
  const cols = outputColumns(shape);
  if (cols === null) return shape;
  if (cols.some((c) => !c)) {
    throw new SqlCheckError('Every column of a row set needs a name: add "AS name" to each expression.', 'row-set-unnamed-column');
  }
  const seen = new Set<string>();
  for (const c of cols) {
    const u = c.toUpperCase();
    if (seen.has(u)) throw new SqlCheckError(`The row set has two columns named "${c}"; alias one of them.`, 'row-set-duplicate-column');
    seen.add(u);
  }
  for (const need of ['uid', ...requiredColumns]) {
    if (!seen.has(need.toUpperCase())) {
      throw new SqlCheckError(`The row set must include the column "${need}".`, need === 'uid' ? 'row-set-no-key' : 'row-set-missing-column');
    }
  }
  return shape;
}

/**
 * The name stored answer queries give their one column. Only a convention: the run
 * time and the preview read the first column whatever it is called, so any name is
 * accepted and normalized to this one (`withAnswerAlias`).
 */
export const ANSWER_COLUMN = 'answer';

/** An answer query returns exactly one column (any name; not "*", which may be several). */
export function checkAnswerQuery(sql: string, allowedSchemas?: readonly string[], opts: { derived?: boolean } = {}): StatementShape {
  const shape = analyzeStatement(sql, allowedSchemas, opts);
  const cols = outputColumns(shape);
  if (cols === null || cols.length !== 1) {
    throw new SqlCheckError(
      `The query must return exactly one column${cols === null ? ', not "*"' : `; it returns ${cols.length}`}.`,
      'answer-shape',
    );
  }
  return shape;
}

/**
 * An answer query with its one column named `answer`: `SUM(q) AS total`, `SUM(q) total`
 * and an unaliased `SUM(q)` all become `SUM(q) AS answer`. Only the alias changes;
 * the rest of the text (layout, comments, literals) is kept exactly as written.
 */
export function withAnswerAlias(sql: string, opts: { derived?: boolean } = {}): string {
  const shape = checkAnswerQuery(sql, undefined, opts);
  const item = shape.items[0]!;
  if (item.name?.toLowerCase() === ANSWER_COLUMN) return sql;
  const all = tokenize(sql);
  // Where each significant token (the shape's indices) sits among all tokens.
  const at = all.flatMap((t, k) => (t.kind === 'ws' || t.kind === 'comment' ? [] : [k]));
  const exprLast = at[shape.itemsAt + item.tokens.length - 1]!;
  const aliasLast = at[shape.itemsEnd - 1]!;
  const text = (from: number, to: number) => all.slice(from, to).map((t) => t.text).join('');
  return `${text(0, exprLast + 1)} AS ${ANSWER_COLUMN}${text(aliasLast + 1, all.length)}`;
}

/**
 * The scalar "inputs view" evidence (design §9.2): the query's own FROM / JOIN /
 * WHERE with the select list replaced by each table's key and the columns the
 * answer expression uses. An aggregate over the whole result (COUNT, SUM, … with
 * no GROUP BY) works the same way: the view lists the records it went over — "the
 * shipments counted", each with the dates the count compared. Returns null when
 * it cannot be derived safely (GROUP BY or HAVING, a subquery in the select list,
 * a set operation, a WITH, or no FROM).
 */
export function scalarInputsView(sql: string): string | null {
  let shape: StatementShape;
  try {
    shape = analyzeStatement(sql);
  } catch {
    return null;
  }
  if (shape.cteNames.length || shape.fromAt < 0 || shape.hasGroupBy || shape.hasUnion || shape.items.length !== 1) return null;
  const expr = shape.items[0]!.tokens;
  if (expr.some((t) => isKeyword(t, 'SELECT'))) return null;
  // HAVING filters the aggregate, not the rows: the rows would not be what decided it.
  if (hasTopLevel(shape.tokens, shape.fromAt, 'HAVING')) return null;
  const tables = shape.tables;
  if (!tables.length) return null;
  const multi = tables.length > 1;
  const qualifiers = new Map<string, string>();
  for (const t of tables) qualifiers.set((t.alias ?? t.table).toUpperCase(), t.alias ?? t.table);

  const cols: string[] = [];
  const names = new Set<string>();
  const add = (expression: string, name: string): void => {
    if (names.has(name.toUpperCase())) return;
    names.add(name.toUpperCase());
    cols.push(expression === name ? expression : `${expression} AS ${name}`);
  };
  for (const t of tables) {
    const q = t.alias ?? (multi ? t.table : null);
    add(q ? `${q}.uid` : 'uid', multi ? `${q}_uid` : 'uid');
  }
  for (let i = 0; i < expr.length; i++) {
    const t = expr[i]!;
    if (t.kind !== 'ident' && t.kind !== 'qident') continue;
    if (isPunct(expr[i + 1], '(')) continue; // a function
    if (isPunct(expr[i - 1], '.')) continue; // handled with its qualifier
    if (isPunct(expr[i + 1], '.') && expr[i + 2] && (expr[i + 2]!.kind === 'ident' || expr[i + 2]!.kind === 'qident')) {
      const q = qualifiers.get(identName(t).toUpperCase());
      if (!q) continue;
      const col = identName(expr[i + 2]!);
      add(`${q}.${col}`, multi ? `${q}_${col}` : col);
      i += 2;
      continue;
    }
    if (t.kind === 'ident' && (NON_COLUMN_WORDS.has(t.text.toUpperCase()) || t.text.startsWith('%') || t.text.startsWith('$'))) continue;
    if (multi) return null; // an unqualified column in a join is ambiguous to us
    add(identName(t), identName(t));
  }
  const rest = shape.tokens.slice(shape.fromAt);
  return `SELECT TOP 10 ${cols.join(', ')} ${tokensText(rest)}`;
}

/** A keyword outside parentheses from token `from` on. */
function hasTopLevel(tokens: readonly Token[], from: number, word: string): boolean {
  let depth = 0;
  for (let k = from; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (isPunct(t, '(')) depth++;
    else if (isPunct(t, ')')) depth--;
    else if (depth === 0 && isKeyword(t, word)) return true;
  }
  return false;
}

/** Words that may precede "(" without being a function call (CAST(x AS INT) types, IN (…), …). */
const NON_FUNCTION_WORDS = new Set(['VARCHAR', 'CHAR', 'NUMERIC', 'DECIMAL', 'INTEGER', 'INT', 'TIMESTAMP', 'OVER', 'VALUES', 'TOP', 'FILTER', 'USING', 'PARTITION', 'NOT', 'ANY', 'SOME', 'ALL']);

/** Keywords followed by a space before "(" — everything else before "(" is a function name. */
const SPACED_BEFORE_PAREN = new Set([
  'FROM', 'JOIN', 'EXISTS', 'IN', 'AND', 'OR', 'NOT', 'ON', 'WHERE', 'WHEN', 'THEN', 'ELSE', 'AS', 'SELECT',
  'ALL', 'ANY', 'SOME', 'UNION', 'BY', 'HAVING', 'CASE', 'END', 'IS', 'LIKE', 'BETWEEN', 'WITH', 'DISTINCT',
]);

/** Tokens back to text with single spaces (they are already significant tokens). */
export function tokensText(tokens: readonly Token[]): string {
  let out = '';
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const prev = tokens[i - 1];
    const call = isPunct(t, '(') && prev?.kind === 'ident' && !SPACED_BEFORE_PAREN.has(prev.text.toUpperCase());
    const tight = isPunct(t, '.', ',', ')') || isPunct(prev, '.', '(') || call;
    out += i === 0 || tight ? t.text : ` ${t.text}`;
  }
  return out;
}
