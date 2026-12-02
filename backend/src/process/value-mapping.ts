/**
 * How a decision's raw SQL value becomes the node's value (design §8.4), and how a
 * compound node's clauses combine (§9.6). These mirror, line for line, the
 * run-time methods `MapValue`, `CanonicalNumber` and `EvalExpr` of
 * SC.Workbench.BP.IssueContext (system-classes.ts), so the preview shows exactly
 * the value a real run would compute.
 */
import type { AnswerType } from './process-definition.model.js';

/** A raw value as the run-time Execute returns it: SQL NULL and '' both arrive as "". */
export type RawValue = string | number | boolean | null | undefined;

/** ObjectScript $ISVALIDNUM for the values SQL can return. */
function isValidNum(raw: string): boolean {
  if (raw.trim() !== raw || raw === '') return false;
  return /^[+-]*(\d+\.?\d*|\.\d+)(E[+-]?\d+)?$/i.test(raw);
}

/** A number printed the way the run time prints it (0.5, not .5). */
export function canonicalNumber(raw: string | number): string {
  const n = Number(raw);
  return Object.is(n, -0) ? '0' : String(n);
}

function toText(raw: RawValue): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'boolean') return raw ? '1' : '0';
  return String(raw);
}

/**
 * Map a raw value by answer type. Returns "yes"/"no" (boolean), a canonical
 * number (number), the matching edge label (label), or "" for undetermined.
 */
export function mapValue(
  answerType: AnswerType,
  raw: RawValue,
  labels: readonly string[] = [],
  anyLabel = false,
): string {
  const text = toText(raw);
  if (answerType === 'boolean') {
    if (!isValidNum(text)) return '';
    const n = Number(text);
    return n === 1 ? 'yes' : n === 0 ? 'no' : '';
  }
  if (answerType === 'number') {
    return isValidNum(text) ? canonicalNumber(text) : '';
  }
  const v = text.trim();
  if (!v) return '';
  const hit = labels.find((l) => l.toUpperCase() === v.toUpperCase());
  if (hit !== undefined) return hit;
  return anyLabel ? v : '';
}

// ── Compound combination ───────────────────────────────────────────────

/** A clause number (1-based), or an operator over sub-expressions. */
export type CombineExpr = number | { op: 'and' | 'or'; args: CombineExpr[] } | { op: 'not'; arg: CombineExpr };

/** 1, 0 or null (undetermined). */
export type Tri = 1 | 0 | null;

export type CombineResult = { ok: true; expr: CombineExpr } | { ok: false; error: string };

/**
 * Parse a combinator: "ALL", "ANY", or an expression over clause numbers with
 * AND / OR / NOT and parentheses ("1 AND (2 OR NOT 3)"). Every clause number must
 * be between 1 and `clauseCount`.
 */
export function parseCombine(text: string, clauseCount: number): CombineResult {
  const src = (text ?? '').trim();
  if (clauseCount < 2) return { ok: false, error: 'A compound condition needs at least two clauses.' };
  const all = Array.from({ length: clauseCount }, (_, i) => i + 1);
  if (/^all$/i.test(src)) return { ok: true, expr: { op: 'and', args: all } };
  if (/^any$/i.test(src)) return { ok: true, expr: { op: 'or', args: all } };

  const tokens = src.match(/\d+|\(|\)|[A-Za-z]+|\S/g) ?? [];
  let pos = 0;
  const peek = (): string | undefined => tokens[pos];
  const fail = (msg: string): never => {
    throw new Error(msg);
  };
  const parseOr = (): CombineExpr => {
    const args = [parseAnd()];
    while (peek()?.toUpperCase() === 'OR') {
      pos++;
      args.push(parseAnd());
    }
    return args.length === 1 ? args[0]! : { op: 'or', args };
  };
  const parseAnd = (): CombineExpr => {
    const args = [parseUnary()];
    while (peek()?.toUpperCase() === 'AND') {
      pos++;
      args.push(parseUnary());
    }
    return args.length === 1 ? args[0]! : { op: 'and', args };
  };
  const parseUnary = (): CombineExpr => {
    if (peek()?.toUpperCase() === 'NOT') {
      pos++;
      return { op: 'not', arg: parseUnary() };
    }
    const t = peek();
    if (t === '(') {
      pos++;
      const inner = parseOr();
      if (peek() !== ')') fail('A "(" is not closed.');
      pos++;
      return inner;
    }
    if (t !== undefined && /^\d+$/.test(t)) {
      pos++;
      const n = Number(t);
      if (n < 1 || n > clauseCount) fail(`There is no clause ${n}; the clauses are 1 to ${clauseCount}.`);
      return n;
    }
    return fail(t === undefined ? 'The rule ends too early.' : `Unexpected "${t}" in the rule.`);
  };

  try {
    if (!tokens.length) return { ok: false, error: 'The combination rule is empty; use ALL, ANY or an expression like "1 AND (2 OR 3)".' };
    const expr = parseOr();
    if (pos !== tokens.length) fail(`Unexpected "${tokens[pos]}" in the rule.`);
    return { ok: true, expr };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/**
 * Kleene three-valued evaluation, left to right with short-circuit: AND stops at
 * the first 0, OR at the first 1. `clause` is called lazily and at most once per
 * clause number, in evaluation order — so a short-circuited clause never runs,
 * exactly as at run time.
 */
export function evalCombine(expr: CombineExpr, clause: (n: number) => Tri): Tri {
  const memo = new Map<number, Tri>();
  const value = (n: number): Tri => {
    if (!memo.has(n)) memo.set(n, clause(n));
    return memo.get(n)!;
  };
  const walk = (e: CombineExpr): Tri => {
    if (typeof e === 'number') return value(e);
    if (e.op === 'not') {
      const v = walk(e.arg);
      return v === null ? null : v === 1 ? 0 : 1;
    }
    let undetermined = false;
    for (const a of e.args) {
      const v = walk(a);
      if (e.op === 'and' && v === 0) return 0;
      if (e.op === 'or' && v === 1) return 1;
      if (v === null) undetermined = true;
    }
    if (undetermined) return null;
    return e.op === 'and' ? 1 : 0;
  };
  return walk(expr);
}

/** Async variant for the preview, which runs each clause's SQL on demand. */
export async function evalCombineAsync(expr: CombineExpr, clause: (n: number) => Promise<Tri>): Promise<Tri> {
  const memo = new Map<number, Tri>();
  const value = async (n: number): Promise<Tri> => {
    if (!memo.has(n)) memo.set(n, await clause(n));
    return memo.get(n)!;
  };
  const walk = async (e: CombineExpr): Promise<Tri> => {
    if (typeof e === 'number') return value(e);
    if (e.op === 'not') {
      const v = await walk(e.arg);
      return v === null ? null : v === 1 ? 0 : 1;
    }
    let undetermined = false;
    for (const a of e.args) {
      const v = await walk(a);
      if (e.op === 'and' && v === 0) return 0;
      if (e.op === 'or' && v === 1) return 1;
      if (v === null) undetermined = true;
    }
    if (undetermined) return null;
    return e.op === 'and' ? 1 : 0;
  };
  return walk(expr);
}

/** A clause's mapped value ("yes"/"no"/"") as a Tri. */
export function triOf(mapped: string): Tri {
  return mapped === 'yes' ? 1 : mapped === 'no' ? 0 : null;
}
