/**
 * Formatting and highlighting of the SQL the editor shows. The SQL is SCO (IRIS)
 * SQL with the Workbench's named markers (:impacted_uid, :run_now, :node_n3…),
 * which generic formatters mangle: `%EXACT(x)` / `%STARTSWITH` read as a modulo
 * and `:marker` as a cast. This tokenizer knows both.
 *
 * Formatting only ever changes whitespace between tokens — strings, quoted names
 * and comments are kept exactly — so what is shown is what runs. Clauses start a
 * line, AND / OR at clause level start an indented one, and a subquery is indented
 * inside its parentheses.
 */

export type SqlTokenKind = 'keyword' | 'function' | 'string' | 'ident' | 'number' | 'marker' | 'comment' | 'operator' | 'punct' | 'space' | 'word';

export interface SqlToken {
  kind: SqlTokenKind;
  text: string;
}

const KEYWORDS = new Set([
  'SELECT', 'DISTINCT', 'TOP', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'BETWEEN', 'CASE', 'WHEN',
  'THEN', 'ELSE', 'END', 'AS', 'ON', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'OUTER', 'FULL', 'CROSS', 'EXISTS', 'GROUP', 'BY',
  'ORDER', 'HAVING', 'UNION', 'ALL', 'ANY', 'SOME', 'ASC', 'DESC', 'CAST', 'CONVERT', 'INTERVAL', 'TRUE', 'FALSE', 'WITH',
  'ESCAPE', 'DATE', 'TIMESTAMP', 'INTEGER', 'INT', 'VARCHAR', 'NUMERIC', 'DECIMAL', 'DOUBLE', 'BIT', 'BOOLEAN',
]);

/** Ordered: the first that matches at the cursor wins. */
const PATTERNS: [SqlTokenKind, RegExp][] = [
  ['space', /\s+/y],
  ['comment', /--[^\n]*/y],
  ['comment', /\/\*[\s\S]*?(?:\*\/|$)/y],
  ['string', /'(?:[^']|'')*'?/y],
  ['ident', /"(?:[^"]|"")*"?/y],
  ['marker', /:[A-Za-z_][A-Za-z0-9_]*/y],
  ['number', /\d+(?:\.\d+)?/y],
  ['word', /%?[A-Za-z_][A-Za-z0-9_]*/y],
  ['operator', /<>|!=|<=|>=|\|\||[=<>+\-*/%]/y],
  ['punct', /[(),;.]/y],
];

/** Every token of the SQL, whitespace included; words become keywords or functions. */
export function tokenizeSql(sql: string): SqlToken[] {
  const raw: SqlToken[] = [];
  let i = 0;
  while (i < sql.length) {
    let matched = false;
    for (const [kind, re] of PATTERNS) {
      re.lastIndex = i;
      const m = re.exec(sql);
      if (m && m[0].length) {
        raw.push({ kind, text: m[0] });
        i += m[0].length;
        matched = true;
        break;
      }
    }
    if (!matched) {
      raw.push({ kind: 'punct', text: sql[i]! });
      i++;
    }
  }
  return raw.map((t, k) => (t.kind === 'word' ? { kind: wordKind(t.text, nextSignificant(raw, k)), text: t.text } : t));
}

function nextSignificant(tokens: readonly SqlToken[], k: number): SqlToken | undefined {
  for (let j = k + 1; j < tokens.length; j++) if (tokens[j]!.kind !== 'space') return tokens[j];
  return undefined;
}

function wordKind(word: string, next: SqlToken | undefined): SqlTokenKind {
  const upper = word.toUpperCase();
  const call = next?.text === '(';
  if (word.startsWith('%')) return call ? 'function' : 'keyword';
  // LEFT(x, 2), CAST(x AS DATE): calls, though the words are also keywords.
  if (KEYWORDS.has(upper) && !(call && CALLABLE_KEYWORDS.has(upper))) return 'keyword';
  return call ? 'function' : 'word';
}

const CALLABLE_KEYWORDS = new Set(['LEFT', 'RIGHT', 'CAST', 'CONVERT']);

const INDENT = '  ';
/** Keywords that start a clause on its own line (JOIN variants are joined with their qualifiers). */
const CLAUSES = new Set(['SELECT', 'FROM', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'UNION']);
const JOIN_QUALIFIERS = new Set(['LEFT', 'RIGHT', 'INNER', 'FULL', 'CROSS', 'OUTER']);
/** A select list with more columns than this puts one per line. */
const INLINE_COLUMNS = 3;

const upper = (t: SqlToken | undefined) => (t && t.kind === 'keyword' ? t.text.toUpperCase() : '');

/** The SQL laid out for reading; only whitespace changes. */
export function formatSql(sql: string): string {
  const tokens = tokenizeSql(sql).filter((t) => t.kind !== 'space');
  if (!tokens.length) return '';
  const columns = selectListSizes(tokens);
  const lines: string[] = [];
  let line = '';
  /** One entry per open parenthesis: a subquery indents, an expression does not. */
  const parens: ('sub' | 'expr')[] = [];
  let depth = 0;
  let clause = '';
  let betweenOpen = false;
  let breakColumns = false;

  const newLine = (indent: number) => {
    if (line.trim()) lines.push(line.replace(/\s+$/, ''));
    line = INDENT.repeat(Math.max(0, indent));
  };
  const atClauseLevel = () => !parens.length || parens[parens.length - 1] === 'sub';

  tokens.forEach((t, k) => {
    const prev = tokens[k - 1];
    const word = upper(t);
    const startOfSub = prev?.text === '(' && parens[parens.length - 1] === 'sub';

    if (atClauseLevel() && word && (CLAUSES.has(word) || word === 'JOIN' || JOIN_QUALIFIERS.has(word))) {
      const joinWord = word === 'JOIN' || JOIN_QUALIFIERS.has(word);
      // A qualified join breaks once, before its first word (LEFT OUTER JOIN).
      const continuesJoin = joinWord && JOIN_QUALIFIERS.has(upper(prev));
      if (!startOfSub && k > 0 && !continuesJoin && !(word === 'ALL' && upper(prev) === 'UNION')) newLine(depth);
      if (CLAUSES.has(word)) clause = word;
      if (word === 'SELECT') breakColumns = (columns.get(k) ?? 0) > INLINE_COLUMNS;
    } else if (atClauseLevel() && (word === 'AND' || word === 'OR') && !(word === 'AND' && betweenOpen)) {
      newLine(depth + 1);
    }
    if (word === 'BETWEEN') betweenOpen = true;
    else if (word === 'AND' && betweenOpen) betweenOpen = false;

    // Spacing between this token and the previous one.
    const glue =
      !prev ||
      line.endsWith(' ') ||
      /^\s*$/.test(line) ||
      t.text === ',' ||
      t.text === ')' ||
      t.text === '.' ||
      prev.text === '.' ||
      prev.text === '(' ||
      t.text === ';' ||
      (t.text === '(' && (prev.kind === 'function' || prev.kind === 'word'));
    line += (glue ? '' : ' ') + t.text;

    if (word === 'SELECT' && breakColumns) {
      newLine(depth + 1);
    } else if (t.text === '(') {
      const sub = upper(tokens[k + 1]) === 'SELECT';
      parens.push(sub ? 'sub' : 'expr');
      if (sub) {
        depth++;
        newLine(depth);
      }
    } else if (t.text === ')') {
      const kind = parens.pop();
      if (kind === 'sub') {
        depth--;
        // Put the closing parenthesis on its own line, back at the outer level.
        line = line.slice(0, -1).replace(/\s+$/, '');
        newLine(depth);
        line += ')';
        clause = '';
      }
    } else if (t.text === ',' && atClauseLevel() && clause === 'SELECT' && breakColumns) {
      newLine(depth + 1);
    } else if (t.kind === 'comment' && t.text.startsWith('--')) {
      newLine(depth);
    }
  });
  newLine(0);
  return lines.join('\n');
}

/** For each SELECT token: how many columns its list has (top-level commas + 1). */
function selectListSizes(tokens: readonly SqlToken[]): Map<number, number> {
  const out = new Map<number, number>();
  const open: { at: number; depth: number; commas: number }[] = [];
  let depth = 0;
  tokens.forEach((t, k) => {
    const word = upper(t);
    if (t.text === '(') depth++;
    else if (t.text === ')') depth--;
    const top = open[open.length - 1];
    if (word === 'SELECT') open.push({ at: k, depth, commas: 0 });
    else if (top && depth === top.depth && t.text === ',') top.commas++;
    else if (top && (depth < top.depth || (depth === top.depth && word === 'FROM'))) {
      out.set(top.at, top.commas + 1);
      open.pop();
    }
  });
  for (const o of open) out.set(o.at, o.commas + 1);
  return out;
}
