/**
 * A tokenizer for the InterSystems IRIS SQL the design-time pipeline handles
 * (design §9.4). It is deliberately small: it only has to tell string literals,
 * quoted identifiers, numbers, identifiers, comments, named markers (`:name`)
 * and punctuation apart, so the checks and rewrites above it never mistake a
 * literal for code (a comment containing DELETE, a uid inside a string).
 */

export type TokenKind =
  | 'ws'
  | 'comment'
  | 'string'
  | 'qident'
  | 'number'
  | 'ident'
  | 'marker'
  | 'param'
  | 'punct';

export interface Token {
  kind: TokenKind;
  /** The token's source text, exactly as written. */
  text: string;
}

export class SqlSyntaxError extends Error {}

const PUNCT_MULTI = ['<>', '!=', '<=', '>=', '||', '::', '=*', '*='];

/** Split SQL into tokens. Throws SqlSyntaxError on an unterminated string or comment. */
export function tokenize(sql: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (/\s/.test(c)) {
      let j = i + 1;
      while (j < n && /\s/.test(sql[j]!)) j++;
      out.push({ kind: 'ws', text: sql.slice(i, j) });
      i = j;
      continue;
    }
    if (c === '-' && next === '-') {
      let j = i + 2;
      while (j < n && sql[j] !== '\n') j++;
      out.push({ kind: 'comment', text: sql.slice(i, j) });
      i = j;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) throw new SqlSyntaxError('A /* comment is never closed.');
      out.push({ kind: 'comment', text: sql.slice(i, end + 2) });
      i = end + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      for (;;) {
        if (j >= n) throw new SqlSyntaxError(c === "'" ? 'A string literal is never closed.' : 'A quoted name is never closed.');
        if (sql[j] === c) {
          if (sql[j + 1] === c) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      out.push({ kind: c === "'" ? 'string' : 'qident', text: sql.slice(i, j + 1) });
      i = j + 1;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && next !== undefined && /[0-9]/.test(next))) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(sql.slice(i))!;
      out.push({ kind: 'number', text: m[0] });
      i += m[0].length;
      continue;
    }
    if (c === ':' && next !== undefined && /[A-Za-z_]/.test(next)) {
      const m = /^:[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i))!;
      out.push({ kind: 'marker', text: m[0] });
      i += m[0].length;
      continue;
    }
    if (c === '?') {
      out.push({ kind: 'param', text: '?' });
      i++;
      continue;
    }
    if (/[A-Za-z_%$]/.test(c)) {
      const m = /^[A-Za-z_%$][A-Za-z0-9_$%@#]*/.exec(sql.slice(i))!;
      out.push({ kind: 'ident', text: m[0] });
      i += m[0].length;
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (PUNCT_MULTI.includes(two)) {
      out.push({ kind: 'punct', text: two });
      i += 2;
      continue;
    }
    out.push({ kind: 'punct', text: c });
    i++;
  }
  return out;
}

/** Tokens without whitespace and comments. */
export function significant(tokens: readonly Token[]): Token[] {
  return tokens.filter((t) => t.kind !== 'ws' && t.kind !== 'comment');
}

/**
 * Re-assemble tokens into one normalized line: comments dropped, each run of
 * whitespace/comments collapsed to a single space, literals untouched.
 */
export function render(tokens: readonly Token[]): string {
  let out = '';
  let pendingSpace = false;
  for (const t of tokens) {
    if (t.kind === 'ws' || t.kind === 'comment') {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace && out) out += ' ';
    pendingSpace = false;
    out += t.text;
  }
  return out;
}

/** Normalize SQL text: tokenize and render (drops comments, collapses whitespace). */
export function normalizeSql(sql: string): string {
  return render(tokenize(sql));
}

/** The value of a string-literal token ('it''s' → it's). */
export function stringValue(t: Token): string {
  return t.text.slice(1, -1).replace(/''/g, "'");
}

/** A string-literal token for a value. */
export function stringToken(value: string): Token {
  return { kind: 'string', text: `'${value.replace(/'/g, "''")}'` };
}

/** The name of a quoted or plain identifier token. */
export function identName(t: Token): string {
  return t.kind === 'qident' ? t.text.slice(1, -1).replace(/""/g, '"') : t.text;
}

export function isKeyword(t: Token | undefined, ...words: string[]): boolean {
  return !!t && t.kind === 'ident' && words.includes(t.text.toUpperCase());
}

export function isPunct(t: Token | undefined, ...chars: string[]): boolean {
  return !!t && t.kind === 'punct' && chars.includes(t.text);
}
