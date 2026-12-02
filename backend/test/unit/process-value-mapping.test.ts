import { describe, it, expect } from 'vitest';
import { canonicalNumber, evalCombine, mapValue, parseCombine, type CombineExpr, type Tri } from '../../src/process/value-mapping.js';

describe('mapValue (mirror of IssueContext.MapValue)', () => {
  it.each<[unknown, string]>([
    [1, 'yes'],
    ['1', 'yes'],
    ['1.0', 'yes'],
    [0, 'no'],
    ['0', 'no'],
    [2, ''],
    [null, ''],
    ['', ''],
    [undefined, ''],
    ['yes', ''],
    [' 1', ''],
    [true, 'yes'],
  ])('boolean %j → %j', (raw, mapped) => expect(mapValue('boolean', raw as never)).toBe(mapped));

  it.each<[unknown, string]>([
    [2500, '2500'],
    ['2500.00', '2500'],
    ['.5', '0.5'],
    [0.5, '0.5'],
    ['-0.25', '-0.25'],
    ['-0', '0'],
    ['', ''],
    [null, ''],
    ['n/a', ''],
    ['1e3', '1000'],
  ])('number %j → %j', (raw, mapped) => expect(mapValue('number', raw as never)).toBe(mapped));

  it('labels match case-insensitively and return the label as written', () => {
    expect(mapValue('label', 'AIR', ['Air', 'Ocean', 'Road'])).toBe('Air');
    expect(mapValue('label', '  ocean ', ['Air', 'Ocean'])).toBe('Ocean');
  });

  it('an unknown label is undetermined unless any label is acceptable', () => {
    expect(mapValue('label', 'Rail', ['Air', 'Ocean'])).toBe('');
    expect(mapValue('label', 'Rail', ['Air', 'Ocean'], true)).toBe('Rail');
    expect(mapValue('label', '', ['Air'], true)).toBe('');
    expect(mapValue('label', null, ['Air'], true)).toBe('');
  });

  it('canonical numbers print like JavaScript', () => {
    expect(canonicalNumber('007')).toBe('7');
    expect(canonicalNumber('1000.500')).toBe('1000.5');
  });
});

describe('parseCombine', () => {
  it('ALL and ANY cover every clause', () => {
    expect(parseCombine('ALL', 3)).toEqual({ ok: true, expr: { op: 'and', args: [1, 2, 3] } });
    expect(parseCombine('any', 2)).toEqual({ ok: true, expr: { op: 'or', args: [1, 2] } });
  });

  it('parses precedence: AND binds tighter than OR, NOT tighter than both', () => {
    expect(parseCombine('1 OR 2 AND 3', 3)).toEqual({ ok: true, expr: { op: 'or', args: [1, { op: 'and', args: [2, 3] }] } });
    expect(parseCombine('1 AND (2 OR NOT 3)', 3)).toEqual({
      ok: true,
      expr: { op: 'and', args: [1, { op: 'or', args: [2, { op: 'not', arg: 3 }] }] },
    });
  });

  it.each([
    ['', 2, 'empty'],
    ['1 AND 4', 3, 'no clause 4'],
    ['1 AND (2', 2, 'not closed'],
    ['1 AND', 2, 'ends too early'],
    ['1 XOR 2', 2, 'Unexpected'],
    ['1 2', 2, 'Unexpected'],
    ['ALL', 1, 'at least two'],
  ])('rejects %j', (text, n, msg) => {
    const r = parseCombine(text, n);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.toLowerCase()).toContain(msg.toLowerCase());
  });
});

describe('evalCombine (Kleene, short-circuit)', () => {
  function run(expr: CombineExpr, values: Record<number, Tri>) {
    const calls: number[] = [];
    const result = evalCombine(expr, (n) => {
      calls.push(n);
      return values[n] ?? null;
    });
    return { result, calls };
  }
  const ALL = { op: 'and' as const, args: [1, 2] };
  const ANY = { op: 'or' as const, args: [1, 2] };

  it('ALL stops at the first 0', () => {
    expect(run(ALL, { 1: 0, 2: 1 })).toEqual({ result: 0, calls: [1] });
    expect(run(ALL, { 1: 1, 2: 1 })).toEqual({ result: 1, calls: [1, 2] });
  });

  it('ANY stops at the first 1', () => {
    expect(run(ANY, { 1: 1, 2: 0 })).toEqual({ result: 1, calls: [1] });
    expect(run(ANY, { 1: 0, 2: 0 })).toEqual({ result: 0, calls: [1, 2] });
  });

  it('an undetermined deciding clause makes the node undetermined', () => {
    expect(run(ALL, { 1: 1, 2: null }).result).toBeNull();
    expect(run(ANY, { 1: 0, 2: null }).result).toBeNull();
  });

  it('an undetermined clause that does not decide does not matter', () => {
    expect(run(ALL, { 1: null, 2: 0 }).result).toBe(0);
    expect(run(ANY, { 1: null, 2: 1 }).result).toBe(1);
  });

  it('NOT of undetermined stays undetermined; each clause runs at most once', () => {
    const r = parseCombine('1 AND (NOT 1 OR 2)', 2);
    if (!r.ok) throw new Error(r.error);
    expect(run(r.expr, { 1: 1, 2: 1 })).toEqual({ result: 1, calls: [1, 2] });
    expect(run({ op: 'not', arg: 1 }, { 1: null }).result).toBeNull();
  });
});
