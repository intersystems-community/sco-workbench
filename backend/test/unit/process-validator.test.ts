import { describe, it, expect } from 'vitest';
import { decisionEdges, validateDefinition, validateLogic } from '../../src/process/process-validator.js';
import { withLegacyFallbacks } from '../../src/process/edge-labels.js';
import { buildTree, ancestorsOf, descendantsOf } from '../../src/process/process-tree.js';
import type { ProcessDefinition } from '../../src/process/process-definition.model.js';
import { earlyArrivalDefinition, earlyArrivalLogic, extendedDefinition, extendedLogic } from '../fixtures/early-arrival.js';

function codes(def: ProcessDefinition, opts = {}) {
  return validateDefinition(def, opts).issues.map((i) => i.code);
}

function withEdges(edges: ProcessDefinition['edges'], nodes?: ProcessDefinition['nodes']): ProcessDefinition {
  const base = earlyArrivalDefinition();
  return { ...base, edges, nodes: nodes ?? base.nodes };
}

describe('validateDefinition — the template tree', () => {
  it('is valid, with the answer types its edges imply', () => {
    const r = validateDefinition(earlyArrivalDefinition());
    expect(r.issues).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.answerTypes).toEqual({ n2: 'boolean', n3: 'number' });
    expect(r.edgeMeaning).toMatchObject({ e2: 'No', e3: 'Yes', e4: '< 1000', e5: '1000–5000', e6: '> 5000' });
  });

  it('the extended tree from §9.7 is valid too', () => {
    expect(validateDefinition(extendedDefinition()).issues).toEqual([]);
  });
});

describe('validateDefinition — structure (§8.2)', () => {
  const base = earlyArrivalDefinition();

  it('two Start nodes', () => {
    expect(codes({ ...base, nodes: [...base.nodes, { id: 'n7', kind: 'start', text: '' }] })).toContain('NODE_DUPLICATE');
    const two = { ...base, nextNodeSeq: 9, nodes: [...base.nodes, { id: 'n8', kind: 'start' as const, text: '' }] };
    expect(codes(two)).toContain('START_COUNT');
  });

  it('an orphan node', () => {
    const def = { ...base, nextNodeSeq: 9, nodes: [...base.nodes, { id: 'n8', kind: 'leaf' as const, text: 'Lost' }] };
    expect(codes(def)).toContain('UNREACHABLE');
  });

  it('a shared leaf and a cycle', () => {
    const shared = withEdges([...base.edges.filter((e) => e.id !== 'e6'), { id: 'e6', from: 'n3', to: 'n6', label: '>5000', order: 2 }]);
    expect(codes(shared)).toContain('SHARED_NODE');
    const cycle = withEdges([...base.edges.filter((e) => e.id !== 'e6'), { id: 'e6', from: 'n3', to: 'n2', label: '>5000', order: 2 }]);
    const c = codes(cycle);
    expect(c.some((x) => x === 'CYCLE' || x === 'SHARED_NODE')).toBe(true);
  });

  it('an If with one branch, or two Yes branches', () => {
    expect(codes(withEdges(base.edges.filter((e) => e.id !== 'e2')))).toContain('IF_BRANCHES');
    const twoYes = withEdges(base.edges.map((e) => (e.id === 'e2' ? { ...e, label: 'Yes' } : e)));
    expect(codes(twoYes)).toContain('IF_BRANCHES');
    const maybe = withEdges(base.edges.map((e) => (e.id === 'e2' ? { ...e, label: 'Maybe' } : e)));
    expect(codes(maybe)).toContain('EDGE_LABEL');
  });

  it('switch overlap is an error, a gap without default a warning', () => {
    const overlap = withEdges(base.edges.map((e) => (e.id === 'e4' ? { ...e, label: '<=1000' } : e)));
    expect(validateDefinition(overlap).issues.find((i) => i.code === 'SWITCH_OVERLAP')?.severity).toBe('error');
    const gap = withEdges(base.edges.map((e) => (e.id === 'e5' ? { ...e, label: '1001-5000' } : e)));
    const r = validateDefinition(gap);
    expect(r.ok).toBe(true);
    expect(r.issues.find((i) => i.code === 'SWITCH_GAP')?.severity).toBe('warning');
    const withDefault = withEdges(gap.edges.map((e) => (e.id === 'e6' ? { ...e, label: '', fallback: true } : e)));
    expect(codes(withDefault)).not.toContain('SWITCH_GAP');
  });

  it('a switch mixing numbers and categories, or with two defaults', () => {
    expect(codes(withEdges(base.edges.map((e) => (e.id === 'e6' ? { ...e, label: 'Late' } : e))))).toContain('SWITCH_MIXED');
    const twoDefaults = withEdges(base.edges.map((e) => (e.id === 'e5' || e.id === 'e6' ? { ...e, label: '', fallback: true } : e)));
    expect(codes(twoDefaults)).toContain('SWITCH_DEFAULTS');
  });

  it('a categorical switch derives labels; a value on two branches is an error', () => {
    const cat = withEdges(base.edges.map((e) => (e.id === 'e4' ? { ...e, label: 'Air' } : e.id === 'e5' ? { ...e, label: 'Ocean, Sea' } : e.id === 'e6' ? { ...e, label: '', fallback: true } : e)));
    const r = validateDefinition(cat);
    expect(r.answerTypes.n3).toBe('label');
    const d = decisionEdges(buildTree(cat), 'n3');
    expect(d.labels).toEqual(['Air', 'Ocean', 'Sea']);
    expect(d.anyLabel).toBe(true);
    const dup = withEdges(cat.edges.map((e) => (e.id === 'e6' ? { ...e, label: 'air', fallback: false } : e)));
    expect(codes(dup)).toContain('SWITCH_DUPLICATE');
  });

  it('the fallback is a setting: a category named "Other" stays a category; older processes read the old words once', () => {
    const other = withEdges(base.edges.map((e) => (e.id === 'e4' ? { ...e, label: 'Air' } : e.id === 'e5' ? { ...e, label: 'Ocean' } : e.id === 'e6' ? { ...e, label: 'Other', fallback: false } : e)));
    const d = decisionEdges(buildTree(other), 'n3');
    expect(d.labels).toEqual(['Air', 'Ocean', 'Other']);
    expect(d.hasDefault).toBe(false);
    // A definition stored before the setting existed (no `fallback` field): "otherwise" was the fallback.
    const legacy = withLegacyFallbacks({ ...other, edges: other.edges.map(({ fallback: _f, ...e }) => (e.id === 'e6' ? { ...e, label: 'otherwise' } : e)) });
    const edges = legacy.edges as ProcessDefinition['edges'];
    expect(edges.find((e) => e.id === 'e6')!.fallback).toBe(true);
    expect(edges.filter((e) => e.fallback).map((e) => e.id)).toEqual(['e6']);
  });

  it('a 129-character recommendation, an empty one, a two-line one', () => {
    const leaf = (text: string) => ({ ...base, nodes: base.nodes.map((n) => (n.id === 'n4' ? { ...n, text } : n)) });
    expect(codes(leaf('x'.repeat(128)))).not.toContain('LEAF_TOO_LONG');
    expect(codes(leaf('x'.repeat(129)))).toContain('LEAF_TOO_LONG');
    expect(codes(leaf('  '))).toContain('LEAF_EMPTY');
    expect(codes(leaf('a\nb'))).toContain('LEAF_MULTILINE');
  });

  it('process settings: name, binding, pool size, collision', () => {
    expect(codes({ ...base, itemName: 'Bad/Name' })).toContain('ITEM_NAME');
    expect(codes({ ...base, itemName: 'x'.repeat(65) })).toContain('ITEM_NAME');
    expect(codes({ ...base, binding: { impactedObjectType: 'SC_Data.X' } })).toContain('BINDING');
    expect(codes({ ...base, poolSize: 0 })).toContain('POOL_SIZE');
    expect(codes({ ...base, poolSize: 17 })).toContain('POOL_SIZE');
    expect(codes({ ...base, poolSize: 1.5 })).toContain('POOL_SIZE');
    expect(codes(base, { takenItemNames: new Set(['EarlyArrivalBP']) })).toContain('ITEM_NAME_TAKEN');
  });

  it('node ids must have been issued by the sequence', () => {
    expect(codes({ ...base, nextNodeSeq: 5 })).toContain('NODE_ID_SEQ');
  });

  it('depth and size limits', () => {
    const nodes: ProcessDefinition['nodes'] = [{ id: 'n1', kind: 'start', text: '' }];
    const edges: ProcessDefinition['edges'] = [];
    for (let i = 2; i <= 15; i++) {
      nodes.push({ id: `n${i}`, kind: i === 15 ? 'leaf' : 'switch', text: i === 15 ? 'end' : `d${i}` });
      edges.push({ id: `e${i}`, from: `n${i - 1}`, to: `n${i}`, label: i === 2 ? '' : '<1', order: 0 });
    }
    const deep: ProcessDefinition = { ...base, nodes, edges, nextNodeSeq: 16 };
    expect(codes(deep)).toContain('TOO_DEEP');
  });
});

describe('tree helpers', () => {
  it('ancestors and descendants', () => {
    const t = buildTree(extendedDefinition());
    expect(ancestorsOf(t, 'n3')).toEqual(['n1', 'n2', 'n8', 'n9']);
    expect(descendantsOf(t, 'n8').sort()).toEqual(['n10', 'n11', 'n12', 'n13', 'n3', 'n5', 'n6', 'n7', 'n9'].sort());
  });
});

describe('validateLogic (§8.2 rules 9–10, §9.5)', () => {
  const def = extendedDefinition();
  const all = extendedLogic();

  it('the extended example is consistent', () => {
    for (const l of Object.values(all)) expect(validateLogic(def, all, l)).toEqual([]);
  });

  it('a parameter from a sibling branch is rejected', () => {
    // n11 is on n8's No branch; n9 is on its Yes branch: n9's value is never available to n11.
    const bad = { ...all.n11!, query: { shape: 'scalar' as const, answer: 'SELECT CASE WHEN :node_n9 = 1 THEN 1 ELSE 0 END AS answer' } };
    expect(validateLogic(def, all, bad).map((i) => i.code)).toContain('NOT_ANCESTOR');
  });

  it('a descendant’s output is rejected', () => {
    const bad = { ...all.n8!, query: { shape: 'scalar' as const, answer: 'SELECT 1 AS answer FROM SC_Data.Carrier WHERE uid = :out_n9_x' } };
    expect(validateLogic(def, all, bad).map((i) => i.code)).toContain('NOT_ANCESTOR');
  });

  it('a missing output, a yes/no value as a parameter, and composing over a non-set', () => {
    const noOut = { ...all.n8!, query: { shape: 'scalar' as const, answer: 'SELECT 1 AS answer FROM SC_Data.Carrier WHERE uid = :out_n2_nope' } };
    expect(validateLogic(def, all, noOut).map((i) => i.code)).toContain('NO_OUTPUT');
    const boolParam = { ...all.n9!, query: { shape: 'scalar' as const, answer: 'SELECT CASE WHEN :node_n8 = 1 THEN 1 ELSE 0 END AS answer' } };
    expect(validateLogic(def, all, boolParam).map((i) => i.code)).toContain('PARAM_TYPE');
    const overScalar = { ...all.n9!, query: { ...(all.n9!.query as object), over: 'n8' } as never };
    expect(validateLogic(def, all, overScalar).map((i) => i.code)).toContain('COMPOSE_OVER_SET');
  });

  it('result variables: pattern, reserved, unique', () => {
    expect(validateLogic(def, all, { ...all.n3!, variableName: 'Shipment_value' }).map((i) => i.code)).toContain('VARIABLE_NAME');
    expect(validateLogic(def, all, { ...all.n3!, variableName: 'analysis' }).map((i) => i.code)).toContain('VARIABLE_RESERVED');
    expect(validateLogic(def, all, { ...all.n3!, variableName: 'request' }).map((i) => i.code)).toContain('VARIABLE_RESERVED');
    expect(validateLogic(def, all, { ...all.n3!, variableName: 'moreShipmentsToday' }).map((i) => i.code)).toContain('VARIABLE_DUPLICATE');
  });

  it('the answer type must fit the edges, and compound is If-only', () => {
    expect(validateLogic(def, all, { ...all.n3!, answerType: 'boolean' }).map((i) => i.code)).toContain('ANSWER_TYPE');
    expect(validateLogic(def, all, { ...all.n3!, query: all.n11!.query }).map((i) => i.code)).toContain('COMPOUND_IF');
  });

  it('a Yes/No decision whose SQL only reads a field is refused (stored logic then needs new SQL)', () => {
    const readsField = { ...all.n2!, query: { shape: 'template' as const, field: 'shippingCost', answer: 'SELECT shippingCost AS answer FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid' } };
    expect(validateLogic(def, all, readsField).map((i) => i.code)).toContain('TEMPLATE_YES_NO');
    // A Switch that reads the field is fine.
    expect(validateLogic(def, all, all.n3!).map((i) => i.code)).not.toContain('TEMPLATE_YES_NO');
  });

  it(':record_uid outside a per-record condition is rejected', () => {
    const bad = { ...all.n8!, query: { shape: 'scalar' as const, answer: 'SELECT 1 AS answer FROM SC_Data.Carrier WHERE uid = :record_uid' } };
    expect(validateLogic(def, all, bad).map((i) => i.code)).toContain('RECORD_MARKER');
  });

  it('a reference to an unconfirmed ancestor', () => {
    const { n2: _n2, ...rest } = all;
    expect(validateLogic(def, rest, all.n8!).map((i) => i.code)).toContain('ANCESTOR_UNCONFIRMED');
  });
});

describe('earlyArrivalLogic is consistent', () => {
  it('validates', () => {
    const def = earlyArrivalDefinition();
    const all = earlyArrivalLogic();
    for (const l of Object.values(all)) expect(validateLogic(def, all, l)).toEqual([]);
  });
});
