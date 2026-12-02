/**
 * Lockstep (design §18): every edge predicate rendered to an ObjectScript
 * `<case>` condition (predicate-renderer.ts) must agree with the TypeScript
 * evaluation the SQL preview uses (edge-labels.ts evalPredicate), over a shared
 * table of values — including the left-to-right precedence trap and quotes in
 * constants. Each condition is evaluated inside IRIS against a context object
 * whose result variable holds the value, exactly as the generated BPL does.
 *
 * The undetermined value "" is excluded on purpose: every generated decision tests
 * it in its own first case, so no other case ever sees it.
 *
 * Self-cleaning (one throwaway class under Workbench.Test). Live IRIS required.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { createIrisServices, type IrisServices } from '../../src/iris/index.js';
import { parseEdgeLabel, evalPredicate } from '../../src/process/edge-labels.js';
import { renderCondition } from '../../src/process/predicate-renderer.js';
import { osStr } from '../../src/codegen/escape.js';

const CLS = 'Workbench.Test.PredicateLockstep';

const NUMERIC_LABELS = ['<1000', '<=1000', '>5000', '>=5000', '1000-5000', '=2500', '2500', '!=2500', 'in 1, 2, 3', '>-3', '-10 to -1', '$1,000-$5,000'];
const NUMERIC_VALUES = ['0', '1', '2', '3', '-3', '-5', '999.99', '1000', '1000.5', '2500', '4999', '5000', '5000.01', '10000', '0.5', '-0.5'];
const CATEGORY_LABELS = ['Late', 'not Late', 'Late, Delayed', 'in On time, Early', '<>Air', "O'Brien", 'Say "hi"'];
const CATEGORY_VALUES = ['Late', 'late', 'LATE', 'Delayed', 'On time', 'early', 'Air', 'Road', "o'brien", 'say "hi"', 'Latex'];

describe('predicate lockstep: rendered ObjectScript vs the preview’s evaluation (live)', () => {
  let iris: IrisServices;

  beforeAll(async () => {
    iris = createIrisServices(loadEnv());
    const src = `Class ${CLS} Extends %RegisteredObject
{

Property v As %String(MAXLEN = 256);

/// Evaluate one generated condition with context.v = value; returns 1 or 0.
ClassMethod Eval(condition As %String, value As %String) As %Integer
{
	set context = ..%New()
	set context.v = value
	set r = 0
	xecute ("(context, r) set r = "_condition, context, .r)
	quit ''r
}

}
`;
    const r = await iris.atelier.importAndCompile(CLS, src);
    expect(r.ok, r.errors.join('; ')).toBe(true);
  }, 60_000);

  afterAll(() => {
    try {
      iris?.native.callValue('%SYSTEM.OBJ', 'Delete', CLS, '-d');
    } finally {
      iris?.close();
    }
  });

  function check(labels: string[], values: string[]): string[] {
    const mismatches: string[] = [];
    for (const label of labels) {
      const p = parseEdgeLabel(label, 'switch');
      if (!p.ok) throw new Error(`${label}: ${p.error}`);
      const cond = renderCondition(p.pred, 'v');
      if (cond === null) continue;
      for (const v of values) {
        const os = Number(iris.native.callValue(CLS, 'Eval', cond, v)) === 1;
        const ts = evalPredicate(p.pred, v);
        if (os !== ts) mismatches.push(`${label} on ${osStr(v)}: ObjectScript ${os}, preview ${ts} (${cond})`);
      }
    }
    return mismatches;
  }

  it('numeric labels agree on every value', () => {
    expect(check(NUMERIC_LABELS, NUMERIC_VALUES)).toEqual([]);
  });

  it('category labels agree on every value (case-insensitive, quotes intact)', () => {
    expect(check(CATEGORY_LABELS, CATEGORY_VALUES)).toEqual([]);
  });

  it('If branches: yes is the only case; no is the default', () => {
    const yes = parseEdgeLabel('Yes', 'if');
    if (!yes.ok) throw new Error(yes.error);
    const cond = renderCondition(yes.pred, 'v')!;
    expect(Number(iris.native.callValue(CLS, 'Eval', cond, 'yes'))).toBe(1);
    expect(Number(iris.native.callValue(CLS, 'Eval', cond, 'no'))).toBe(0);
    expect(Number(iris.native.callValue(CLS, 'Eval', cond, 'YES'))).toBe(0);
  });
});
