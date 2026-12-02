import { describe, it, expect } from 'vitest';
import {
  evalPredicate,
  numericGap,
  numericOverlaps,
  parseEdgeLabel,
  parseNumber,
  predicateFamily,
  selectEdge,
  type EdgePredicate,
  type LabelledEdge,
} from '../../src/process/edge-labels.js';

function pred(label: string, kind: 'if' | 'switch' = 'switch'): EdgePredicate {
  const r = parseEdgeLabel(label, kind);
  if (!r.ok) throw new Error(r.error);
  return r.pred;
}

function edges(...labels: string[]): LabelledEdge[] {
  return labels.map((label, i) => ({ id: `e${i}`, to: `n${i + 10}`, label, order: i, pred: pred(label) }));
}

describe('parseNumber', () => {
  it.each([
    ['1000', 1000],
    ['1,000', 1000],
    ['$2,500', 2500],
    ['1000.5', 1000.5],
    ['-3', -3],
    ['.5', 0.5],
    ['1,000,000', 1000000],
  ])('%s → %s', (raw, n) => expect(parseNumber(raw)).toBe(n));

  it.each(['', 'abc', '1,00', '12,3456', '1.2.3', '$', '--3'])('rejects %j', (raw) => expect(parseNumber(raw)).toBeNull());
});

describe('parseEdgeLabel — If nodes', () => {
  it.each(['Yes', 'y', 'TRUE', '  yes  '])('%j is the Yes branch', (l) => expect(pred(l, 'if')).toEqual({ kind: 'yes' }));
  it.each(['No', 'N', 'false'])('%j is the No branch', (l) => expect(pred(l, 'if')).toEqual({ kind: 'no' }));
  it.each(['Maybe', '', 'yes please', 'default'])('%j is not an If branch', (l) => {
    expect(parseEdgeLabel(l, 'if').ok).toBe(false);
  });
});

describe('parseEdgeLabel — switches', () => {
  it.each<[string, EdgePredicate]>([
    ['<1000', { kind: 'cmp', op: '<', value: 1000 }],
    ['<= 1,000', { kind: 'cmp', op: '<=', value: 1000 }],
    ['≤5', { kind: 'cmp', op: '<=', value: 5 }],
    ['>5000', { kind: 'cmp', op: '>', value: 5000 }],
    ['≥5000', { kind: 'cmp', op: '>=', value: 5000 }],
    ['1000-5000', { kind: 'range', min: 1000, max: 5000 }],
    ['1,000-5,000', { kind: 'range', min: 1000, max: 5000 }],
    ['$1,000 - $5,000', { kind: 'range', min: 1000, max: 5000 }],
    ['-3-5', { kind: 'range', min: -3, max: 5 }],
    ['10 to 20', { kind: 'range', min: 10, max: 20 }],
    ['between 1 and 2', { kind: 'range', min: 1, max: 2 }],
    ['=5', { kind: 'eq', value: 5 }],
    ['5', { kind: 'eq', value: 5 }],
    ['-3', { kind: 'eq', value: -3 }],
    ['!=5', { kind: 'ne', value: 5 }],
    ['<>Late', { kind: 'nes', value: 'Late' }],
    ['not Late', { kind: 'nes', value: 'Late' }],
    ['Late', { kind: 'eqs', value: 'Late' }],
    ["'On time'", { kind: 'eqs', value: 'On time' }],
    ['Late, Delayed', { kind: 'in', values: ['Late', 'Delayed'] }],
    ['in Late, Delayed', { kind: 'in', values: ['Late', 'Delayed'] }],
    ['in 1, 2, 3', { kind: 'inNum', values: [1, 2, 3] }],
    ['Route to dock', { kind: 'eqs', value: 'Route to dock' }],
    // The fallback is a setting, not a word: these are ordinary values now.
    ['default', { kind: 'eqs', value: 'default' }],
    ['Otherwise', { kind: 'eqs', value: 'Otherwise' }],
    ['Other', { kind: 'eqs', value: 'Other' }],
    ['yes', { kind: 'eqs', value: 'yes' }],
    // Quoted: always text, exactly as written.
    ['"Smith, Inc", ACME', { kind: 'in', values: ['Smith, Inc', 'ACME'] }],
    ['in "a, b", c', { kind: 'in', values: ['a, b', 'c'] }],
    ['"not ready"', { kind: 'eqs', value: 'not ready' }],
    ['"in stock"', { kind: 'eqs', value: 'in stock' }],
    ['"between 1 and 2"', { kind: 'eqs', value: 'between 1 and 2' }],
    ['"500"', { kind: 'eqs', value: '500' }],
    ['"1,000", "2,000"', { kind: 'in', values: ['1,000', '2,000'] }],
    ["'O''Brien'", { kind: 'eqs', value: "O'Brien" }],
    ['"say ""hi"""', { kind: 'eqs', value: 'say "hi"' }],
    ['"  spaced  "', { kind: 'eqs', value: '  spaced  ' }],
    ['not "in stock"', { kind: 'nes', value: 'in stock' }],
    ['= "1,000"', { kind: 'eqs', value: '1,000' }],
    ['Café & Co / North-East', { kind: 'eqs', value: 'Café & Co / North-East' }],
  ])('%j', (label, expected) => expect(pred(label)).toEqual(expected));

  it('the fallback branch needs no label; its label is ignored', () => {
    expect(parseEdgeLabel('', 'switch', true)).toEqual({ ok: true, pred: { kind: 'default' } });
    expect(parseEdgeLabel('Other', 'switch', true)).toEqual({ ok: true, pred: { kind: 'default' } });
    // An If has no fallback: Yes / No only.
    expect(parseEdgeLabel('Maybe', 'if', true).ok).toBe(false);
  });

  it.each([
    ['', 'no label'],
    ['<abc', 'not a number'],
    ['5000-1000', 'runs backwards'],
    ['between 5 and 1', 'runs backwards'],
    ['!=', 'names no value'],
    ['<>', 'names no value'],
    ['"abc', 'never closed'],
    ['"a" "b"', 'comma'],
    ['= "a", "b"', 'several values'],
  ])('rejects %j', (label, msg) => {
    const r = parseEdgeLabel(label, 'switch');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.toLowerCase()).toContain(msg.split(' ')[0]!.toLowerCase());
  });

  it('classifies families so a mixed switch can be rejected', () => {
    expect(predicateFamily(pred('<5'))).toBe('numeric');
    expect(predicateFamily(pred('in 1, 2'))).toBe('numeric');
    expect(predicateFamily(pred('Late'))).toBe('categorical');
    const fb = parseEdgeLabel('', 'switch', true);
    expect(fb.ok && predicateFamily(fb.pred)).toBe('default');
    expect(predicateFamily(pred('yes', 'if'))).toBe('yesno');
  });
});

describe('evalPredicate', () => {
  it('compares numbers numerically, not as text', () => {
    expect(evalPredicate(pred('<1000'), '999.99')).toBe(true);
    expect(evalPredicate(pred('<1000'), '1000')).toBe(false);
    expect(evalPredicate(pred('1000-5000'), '1000')).toBe(true);
    expect(evalPredicate(pred('1000-5000'), '5000')).toBe(true);
    expect(evalPredicate(pred('1000-5000'), '5000.01')).toBe(false);
    expect(evalPredicate(pred('>5000'), '10000')).toBe(true);
  });

  it('never matches the undetermined value, even for "not" or default', () => {
    for (const l of ['<1000', '>-1', 'not Late', '!=5', 'Late']) expect(evalPredicate(pred(l), '')).toBe(false);
    expect(evalPredicate({ kind: 'default' }, '')).toBe(false);
  });

  it('a numeric predicate never matches a non-number', () => {
    expect(evalPredicate(pred('<1000'), 'abc')).toBe(false);
    expect(evalPredicate(pred('!=5'), 'abc')).toBe(false);
  });

  it('compares strings case-insensitively', () => {
    expect(evalPredicate(pred('Late'), 'LATE')).toBe(true);
    expect(evalPredicate(pred('Late, Delayed'), 'delayed')).toBe(true);
    expect(evalPredicate(pred('not Late'), 'late')).toBe(false);
    expect(evalPredicate(pred('not Late'), 'On time')).toBe(true);
  });
});

describe('selectEdge', () => {
  it('takes the first matching edge, then the fallback, else none', () => {
    const e = [...edges('<1000', '1000-5000'), { id: 'e9', to: 'n19', label: '', order: 9, pred: { kind: 'default' } } as LabelledEdge];
    expect(selectEdge(e, '500')?.label).toBe('<1000');
    expect(selectEdge(e, '2500')?.label).toBe('1000-5000');
    expect(selectEdge(e, '9000')?.id).toBe('e9');
    expect(selectEdge(edges('<1000'), '9000')).toBeNull();
    expect(selectEdge(e, '')).toBeNull();
  });
});

describe('numeric overlaps and gaps', () => {
  it('the template tree covers every number with no overlap', () => {
    const e = edges('<1000', '1000-5000', '>5000');
    expect(numericOverlaps(e)).toEqual([]);
    expect(numericGap(e)).toBeNull();
  });

  it('detects an overlap at a shared boundary', () => {
    const e = edges('<=1000', '1000-5000');
    expect(numericOverlaps(e).map(([a, b]) => [a.label, b.label])).toEqual([['<=1000', '1000-5000']]);
  });

  it('touching open/closed boundaries do not overlap', () => {
    expect(numericOverlaps(edges('<1000', '>=1000'))).toEqual([]);
  });

  it('describes gaps', () => {
    expect(numericGap(edges('<1000', '>1000'))).toBe('the value 1000');
    expect(numericGap(edges('<1000', '1001-5000', '>5000'))).toBe('values between 1000 and 1001');
    expect(numericGap(edges('1000-5000'))).toBe('values below 1000');
    expect(numericGap(edges('<1000'))).toBe('values from 1000');
    expect(numericGap(edges('<=1000'))).toBe('values above 1000');
    expect(numericGap(edges('!=5'))).toBe('the value 5');
  });

  it('a not-equal plus the equal value covers everything', () => {
    expect(numericGap(edges('!=5', '5'))).toBeNull();
  });
});
