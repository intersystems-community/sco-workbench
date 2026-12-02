/**
 * Literal → parameter substitution and the one-clock rewrite (design §9.4 steps
 * 3–4). The SQL is written for ONE example — the preview record, at the moment
 * it ran — but the deployed BPL must work for every issue on every day, so the
 * record-specific literals become named markers and GETDATE() becomes :run_now.
 *
 * Rules:
 *  - a string value is replaced wherever it appears as a string literal;
 *  - a number is replaced only when it occurs EXACTLY ONCE as a number token
 *    (otherwise it is ambiguous — 2500 might also be a threshold);
 *  - afterwards no preview value may remain in any form: another case, inside a
 *    longer literal, split across `||` or CONCAT (UPPER('ss-1044'), 'SS-' || '1044',
 *    CONCAT('SS-', '1044')), or a long piece of it (LIKE 'SS-104%');
 *  - a fixed date literal is flagged for the user to accept or regenerate.
 */
import type { SqlFlag } from '../process-definition.model.js';
import { isKeyword, isPunct, significant, stringValue, tokenize, type Token } from './tokenizer.js';
import { SqlCheckError, tokensText } from './statement.js';
import { RUN_NOW_MARKER } from './markers.js';

/** A value written into the request from the preview, and the marker it becomes. */
export interface PreviewValue {
  marker: string;
  value: string;
  kind: 'string' | 'number';
}

export interface ParameterizeResult {
  /** The SQL with markers, normalized to one line. */
  sql: string;
  /** How many literals each marker replaced. */
  replaced: Record<string, number>;
  flags: SqlFlag[];
}

const marker = (name: string): Token => ({ kind: 'marker', text: `:${name}` });

/** GETDATE() & co. → :run_now; CURRENT_DATE → CAST(:run_now AS DATE). */
export function rewriteClock(tokens: Token[]): Token[] {
  const out: Token[] = [];
  const clock = (kind: 'ts' | 'date' | 'time'): Token[] =>
    kind === 'ts'
      ? [marker(RUN_NOW_MARKER)]
      : [
          { kind: 'ident', text: 'CAST' },
          { kind: 'punct', text: '(' },
          marker(RUN_NOW_MARKER),
          { kind: 'ident', text: 'AS' },
          { kind: 'ident', text: kind === 'date' ? 'DATE' : 'TIME' },
          { kind: 'punct', text: ')' },
        ];
  /** At tokens[i]: the clock function there, and how many tokens it spans. */
  const match = (i: number): { kind: 'ts' | 'date' | 'time'; len: number } | null => {
    const t = tokens[i];
    if (!t || t.kind !== 'ident') return null;
    const w = t.text.toUpperCase();
    const call = isPunct(tokens[i + 1], '(') && isPunct(tokens[i + 2], ')');
    const optCall = call ? 3 : 1;
    if (w === 'GETUTCDATE') {
      throw new SqlCheckError('The SQL uses GETUTCDATE(); use GETDATE() (the run uses SCO\'s local clock).', 'clock-utc');
    }
    if ((w === 'GETDATE' || w === 'NOW') && call) return { kind: 'ts', len: 3 };
    if (w === 'CURRENT_TIMESTAMP') {
      if (isPunct(tokens[i + 1], '(') && tokens[i + 2]?.kind === 'number' && isPunct(tokens[i + 3], ')')) return { kind: 'ts', len: 4 };
      return { kind: 'ts', len: optCall };
    }
    if (w === 'SYSDATE') return { kind: 'ts', len: optCall };
    if (w === 'CURRENT_DATE') return { kind: 'date', len: optCall };
    if (w === 'CURDATE' && call) return { kind: 'date', len: 3 };
    if (w === 'CURRENT_TIME') return { kind: 'time', len: optCall };
    if (w === 'CURTIME' && call) return { kind: 'time', len: 3 };
    return null;
  };
  for (let i = 0; i < tokens.length; i++) {
    // ODBC escape: { fn NOW() } → the clock without the braces.
    if (isPunct(tokens[i], '{') && isKeyword(tokens[i + 1], 'FN')) {
      const m = match(i + 2);
      if (m && isPunct(tokens[i + 2 + m.len], '}')) {
        out.push(...clock(m.kind));
        i += 2 + m.len;
        continue;
      }
    }
    const m = match(i);
    if (m) {
      out.push(...clock(m.kind));
      i += m.len - 1;
      continue;
    }
    out.push(tokens[i]!);
  }
  return out;
}

/** A literal that looks like a fixed calendar date. */
function fixedDates(tokens: Token[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'string' && /^\s*\d{4}-\d{2}-\d{2}/.test(stringValue(t))) out.push(stringValue(t));
    if (isPunct(t, '{') && isKeyword(tokens[i + 1], 'D', 'TS', 'T') && tokens[i + 2]?.kind === 'string') {
      out.push(stringValue(tokens[i + 2]!));
    }
  }
  return [...new Set(out)];
}

/**
 * Turn the example's literals into markers. Throws SqlCheckError (with a reason
 * the regeneration request can quote) when a number is ambiguous or a preview
 * value survives in another form.
 */
export function parameterize(sql: string, values: readonly PreviewValue[]): ParameterizeResult {
  let tokens: Token[];
  try {
    tokens = significant(tokenize(sql));
  } catch (err) {
    throw new SqlCheckError((err as Error).message, 'syntax');
  }
  tokens = rewriteClock(tokens);
  const replaced: Record<string, number> = {};

  // Strings first, so a number that is also part of a uid ('SS-1044') is not double-counted.
  for (const v of values.filter((x) => x.kind === 'string' && x.value !== '')) {
    let count = 0;
    tokens = tokens.map((t) => {
      if (t.kind === 'string' && stringValue(t) === v.value) {
        count++;
        return marker(v.marker);
      }
      return t;
    });
    replaced[v.marker] = (replaced[v.marker] ?? 0) + count;
  }

  for (const v of values.filter((x) => x.kind === 'number' && x.value !== '')) {
    const target = Number(v.value);
    if (!Number.isFinite(target)) continue;
    const abs = Math.abs(target);
    const hits: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      const isNum = t.kind === 'number' && Number(t.text) === abs;
      const isStr = t.kind === 'string' && stringValue(t).trim() !== '' && Number(stringValue(t)) === target;
      if (isStr) hits.push(i);
      else if (isNum) {
        const negated = isPunct(tokens[i - 1], '-') && !operandBefore(tokens, i - 1);
        if ((target < 0) === negated) hits.push(i);
      }
    }
    if (hits.length > 1) {
      throw new SqlCheckError(
        `The value ${v.value} appears ${hits.length} times, so it is unclear which one is the earlier result; write it only once.`,
        'ambiguous-number',
      );
    }
    if (hits.length === 1) {
      const i = hits[0]!;
      const negated = tokens[i]!.kind === 'number' && target < 0;
      tokens = [...tokens.slice(0, negated ? i - 1 : i), marker(v.marker), ...tokens.slice(i + 1)];
    }
    replaced[v.marker] = (replaced[v.marker] ?? 0) + hits.length;
  }

  for (const v of values.filter((x) => x.kind === 'string' && x.value.length >= 2)) {
    const leftover = findLeftover(tokens, v.value);
    if (leftover) {
      throw new SqlCheckError(
        `The SQL still contains the example value ${v.value} (${leftover}); write it exactly as given so it can become a parameter.`,
        'leftover-value',
      );
    }
  }

  const flags: SqlFlag[] = fixedDates(tokens).map((d) => ({
    code: 'FIXED_DATE',
    detail: `The query mentions the fixed date ${d}; did you mean today (GETDATE())?`,
  }));
  return { sql: tokensText(tokens), replaced, flags };
}

/** Is the token at index i the end of an operand (so a following "-" is binary minus)? */
function operandBefore(tokens: Token[], i: number): boolean {
  const p = tokens[i - 1];
  if (!p) return false;
  return p.kind === 'number' || p.kind === 'string' || p.kind === 'ident' || p.kind === 'qident' || p.kind === 'marker' || isPunct(p, ')');
}

/** A literal this long, and at least this share of the value, counts as a piece of it. */
const PIECE_MIN_LENGTH = 4;
const PIECE_MIN_SHARE = 0.6;

/** Describe where a preview value still appears, or null. */
function findLeftover(tokens: Token[], value: string): string | null {
  const needle = value.toUpperCase();
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'string' && stringValue(t).toUpperCase().includes(needle)) return `in the literal ${t.text}`;
    if (t.kind === 'number' && t.text === value) return `as the number ${t.text}`;
    if (t.kind === 'string' && isPiece(stringValue(t), needle)) return `as part of it in the literal ${t.text}`;
    if (t.kind === 'string' && isPunct(tokens[i + 1], '||')) {
      let joined = stringValue(t);
      let j = i;
      while (isPunct(tokens[j + 1], '||') && tokens[j + 2]?.kind === 'string') {
        joined += stringValue(tokens[j + 2]!);
        j += 2;
      }
      if (joined.toUpperCase().includes(needle)) return 'split across concatenated literals';
    }
    if (isKeyword(t, 'CONCAT') && isPunct(tokens[i + 1], '(')) {
      const joined = concatOfLiterals(tokens, i + 1);
      if (joined !== null && joined.toUpperCase().includes(needle)) return 'split across CONCAT(…) literals';
    }
  }
  return null;
}

/**
 * A literal that is a long piece of the value, LIKE wildcards aside: 'SS-104%' or
 * LEFT(uid, 6) = 'SS-104' would still only fit this one record.
 */
function isPiece(literal: string, needle: string): boolean {
  const core = literal.toUpperCase().replace(/[%_]/g, '');
  return core.length >= PIECE_MIN_LENGTH && core.length >= needle.length * PIECE_MIN_SHARE && needle.includes(core);
}

/** CONCAT('SS-', '1044') (also inside {fn …}) when every argument is a string literal; else null. */
function concatOfLiterals(tokens: Token[], open: number): string | null {
  let joined = '';
  let i = open + 1;
  for (;;) {
    const t = tokens[i];
    if (t?.kind !== 'string') return null;
    joined += stringValue(t);
    if (isPunct(tokens[i + 1], ')')) return joined;
    if (!isPunct(tokens[i + 1], ',')) return null;
    i += 2;
  }
}
