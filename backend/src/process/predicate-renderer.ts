/**
 * Edge predicates → ObjectScript `<case>` conditions (design §8.4 "Rendering").
 *
 * ObjectScript has NO operator precedence (strictly left to right), so every
 * binary operation is parenthesised. Numbers compare as `(+v)`, strings as
 * `$ZCONVERT(v,"U")`. Constants pass through `osStr` here and `xmlAttr` when the
 * BPL is emitted. `"" < 1000` is true in ObjectScript, so every decision starts
 * with an Undetermined case the caller emits before these.
 *
 * evalPredicate() in edge-labels.ts is the preview's mirror of these conditions;
 * an integration test evaluates both over a shared value table.
 */
import { osStr } from '../codegen/escape.js';
import type { EdgePredicate } from './edge-labels.js';

function num(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`Cannot render ${n} as an ObjectScript number.`);
  const s = String(n);
  if (/e/i.test(s)) throw new Error(`Cannot render ${n} as an ObjectScript number.`);
  return n < 0 ? `(${s})` : s;
}

function upper(v: string): string {
  return osStr(v.toUpperCase());
}

/** The undetermined guard every decision starts with. */
export function undeterminedCondition(variable: string): string {
  return `(context.${variable} = "")`;
}

/**
 * The condition for one predicate, or null for the predicates rendered as
 * `<default>` (the If's No branch and a switch's default branch).
 */
export function renderCondition(pred: EdgePredicate, variable: string): string | null {
  const v = `context.${variable}`;
  const n = `+${v}`;
  const s = `$ZCONVERT(${v},"U")`;
  switch (pred.kind) {
    case 'yes':
      return `(${v} = "yes")`;
    case 'no':
    case 'default':
      return null;
    case 'cmp':
      return `(${n} ${pred.op} ${num(pred.value)})`;
    case 'range':
      return `((${n} >= ${num(pred.min)}) && (${n} <= ${num(pred.max)}))`;
    case 'eq':
      return `(${n} = ${num(pred.value)})`;
    case 'ne':
      return `(${n} '= ${num(pred.value)})`;
    case 'inNum':
      return `(${pred.values.map((x) => `(${n} = ${num(x)})`).join(' || ')})`;
    case 'eqs':
      return `(${s} = ${upper(pred.value)})`;
    case 'nes':
      return `(${s} '= ${upper(pred.value)})`;
    case 'in':
      return `(${pred.values.map((x) => `(${s} = ${upper(x)})`).join(' || ')})`;
  }
}
