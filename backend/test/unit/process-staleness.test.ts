import { describe, it, expect } from 'vitest';
import { computeLogicHash, computePathHash, nodeStatuses } from '../../src/process/staleness.js';
import type { NodeLogicMap, ProcessDefinition } from '../../src/process/process-definition.model.js';
import { earlyArrivalDefinition, earlyArrivalLogic, extendedDefinition, extendedLogic } from '../fixtures/early-arrival.js';

/** Logic whose hashes match the definition, as a fresh confirmation would store them. */
function confirmed(def: ProcessDefinition, logic: NodeLogicMap): NodeLogicMap {
  const out: NodeLogicMap = {};
  for (const [k, l] of Object.entries(logic)) out[k] = { ...l, logicHash: computeLogicHash(def, k) };
  for (const [k, l] of Object.entries(out)) out[k] = { ...l, pathHash: computePathHash(def, out, k) };
  return out;
}

function edit(def: ProcessDefinition, f: (d: ProcessDefinition) => ProcessDefinition): ProcessDefinition {
  return f(structuredClone(def));
}

describe('the §12.3 invalidation matrix', () => {
  const def = earlyArrivalDefinition();
  const logic = confirmed(def, earlyArrivalLogic());

  it('freshly confirmed logic is confirmed', () => {
    const s = nodeStatuses(def, logic);
    expect(Object.values(s).map((x) => x.status)).toEqual(['confirmed', 'confirmed']);
  });

  it('a decision’s wording → that node re-resolves, its descendants re-test', () => {
    const d = edit(def, (x) => ({ ...x, nodes: x.nodes.map((n) => (n.id === 'n2' ? { ...n, text: 'Other shipments are due today' } : n)) }));
    const s = nodeStatuses(d, logic);
    expect(s.n2!.status).toBe('re-resolve');
    expect(s.n3!.status).toBe('re-test');
  });

  it('leaf text, numeric labels, a variable rename and the pool size need no AI', () => {
    const d = edit(def, (x) => ({
      ...x,
      poolSize: 4,
      nodes: x.nodes.map((n) => (n.id === 'n6' ? { ...n, text: 'Route to dock B' } : n)),
      edges: x.edges.map((e) => (e.id === 'e5' ? { ...e, label: '1000 to 6000' } : e.id === 'e6' ? { ...e, label: '>6000' } : e)),
    }));
    const renamed = { ...logic, n3: { ...logic.n3!, variableName: 'costOfShipment' } };
    expect(Object.values(nodeStatuses(d, renamed)).map((x) => x.status)).toEqual(['confirmed', 'confirmed']);
  });

  it('categorical labels changed → re-resolve (the request lists the labels)', () => {
    const cat = edit(def, (x) => ({ ...x, edges: x.edges.map((e) => (e.id === 'e4' ? { ...e, label: 'Air' } : e.id === 'e5' ? { ...e, label: 'Ocean' } : e.id === 'e6' ? { ...e, label: 'Road' } : e)) }));
    const catLogic = confirmed(cat, { ...earlyArrivalLogic(), n3: { ...earlyArrivalLogic().n3!, answerType: 'label', labels: ['Air', 'Ocean', 'Road'] } });
    expect(nodeStatuses(cat, catLogic).n3!.status).toBe('confirmed');
    const relabelled = edit(cat, (x) => ({ ...x, edges: x.edges.map((e) => (e.id === 'e6' ? { ...e, label: 'Rail' } : e)) }));
    expect(nodeStatuses(relabelled, catLogic).n3!.status).toBe('re-resolve');
  });

  it('the bound type changed → every decision re-resolves', () => {
    const d = { ...def, binding: { impactedObjectType: 'SalesShipment' } };
    expect(Object.values(nodeStatuses(d, logic)).every((x) => x.status === 're-resolve')).toBe(true);
  });

  it('an ancestor’s confirmed question changed → re-test', () => {
    const changed = { ...logic, n2: { ...logic.n2!, question: 'Which shipments are due tomorrow?' } };
    expect(nodeStatuses(def, changed).n3!.status).toBe('re-test');
  });

  it('memory: a changed or deleted document → re-confirm', () => {
    const withMem = { ...logic, n2: { ...logic.n2!, memoryRefs: [{ uid: 'm1', docSha: 'abc', excerpt: 'Inbound shipments are SupplyShipments' }] } };
    expect(nodeStatuses(def, withMem, {}, { memoryShas: new Map([['m1', 'abc']]) }).n2!.status).toBe('confirmed');
    expect(nodeStatuses(def, withMem, {}, { memoryShas: new Map([['m1', 'xyz']]) }).n2!.status).toBe('re-confirm');
    expect(nodeStatuses(def, withMem, {}, { memoryShas: new Map() }).n2!.status).toBe('re-confirm');
  });

  it('a Yes/No decision saved with SQL that only reads a field (always Undetermined) → re-resolve', () => {
    const broken = { ...logic, n2: { ...logic.n2!, query: { shape: 'template' as const, field: 'shippingCost', answer: 'SELECT shippingCost AS answer FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid' } } };
    const s = nodeStatuses(def, broken);
    expect(s.n2!.status).toBe('re-resolve');
    expect(s.n2!.reason).toContain('never yes or no');
  });

  it('frozen SQL that no longer prepares → re-resolve', () => {
    expect(nodeStatuses(def, logic, {}, { brokenSql: new Map([['n3', 'Field SHIPPINGCOST not found']]) }).n3).toMatchObject({ status: 're-resolve' });
  });

  it('no logic → unconfirmed; a draft is reported', () => {
    const { n3, ...rest } = logic;
    expect(nodeStatuses(def, rest, { n3: n3! }).n3).toMatchObject({ status: 'unconfirmed', hasDraft: true });
  });
});

describe('dependencies (§9.5)', () => {
  const def = extendedDefinition();
  const logic = confirmed(def, extendedLogic());

  it('a node that uses an ancestor whose SQL was regenerated later → re-preview', () => {
    expect(nodeStatuses(def, logic).n8!.status).toBe('confirmed');
    const regenerated = { ...logic, n2: { ...logic.n2!, confirmedAt: '2099-01-01T00:00:00.000Z' } };
    const s = nodeStatuses(def, regenerated);
    expect(s.n8!.status).toBe('re-preview');
    expect(s.n9!.status).toBe('re-preview');
    expect(s.n11!.status).toBe('confirmed'); // uses no n2 value
  });

  it('a composed node whose ancestor row set was regenerated → re-resolve, not just re-preview', () => {
    // n9's frozen answer embeds n2's row set verbatim; re-running it would still use the old one.
    const n2 = logic.n2!;
    if (n2.query.shape !== 'set') throw new Error('fixture: n2 is a set');
    const regenerated = {
      ...logic,
      n2: { ...n2, query: { ...n2.query, rowSet: n2.query.rowSet.replace('s.actualTimeOfArrival IS NULL', 's.deliveredDateTime IS NULL') }, confirmedAt: '2099-01-01T00:00:00.000Z' },
    };
    expect(regenerated.n2.query).not.toEqual(n2.query);
    const s = nodeStatuses(def, regenerated);
    expect(s.n9!.status).toBe('re-resolve');
    expect(s.n9!.reason).toMatch(/n2's row set changed/);
    expect(s.n8!.status).toBe('re-preview'); // uses n2's output, which is derived again at run time
  });

  it('moving a node under another branch invalidates its references', () => {
    // n8 (uses n2's output) moved to n2's No branch: n2 is still its ancestor → re-test only.
    const moved = edit(def, (x) => ({ ...x, edges: x.edges.map((e) => (e.id === 'e2' ? { ...e, to: 'n8' } : e.id === 'e3' ? { ...e, to: 'n4' } : e)) }));
    expect(nodeStatuses(moved, logic).n8!.status).toBe('confirmed');
    // n9 (composed over n2) moved under n11, where n2 is still an ancestor but n8 is not on the path any more.
    const n9Moved = edit(def, (x) => ({ ...x, edges: x.edges.map((e) => (e.id === 'e7' ? { ...e, to: 'n10' } : e.id === 'e9' ? { ...e, from: 'n11', to: 'n9' } : e.id === 'e11' ? { ...e, from: 'n9', to: 'n12' } : e)) }));
    expect(['re-test', 're-resolve']).toContain(nodeStatuses(n9Moved, logic).n9!.status);
  });
});

describe('confirmed without data (stand-ins)', () => {
  const def = earlyArrivalDefinition();
  const logic = confirmed(def, earlyArrivalLogic());
  const noData = { ...logic, n2: { ...logic.n2!, preview: { record: 'WBEXAMPLE-SupplyShipment', asOf: '2026-10-15 09:30:00', value: 'no', edge: 'nodata', ms: 1, at: 'x', noData: true } } };

  it('is confirmed and marked while the table is empty (or unknown)', () => {
    expect(nodeStatuses(def, noData).n2).toEqual(expect.objectContaining({ status: 'confirmed', noData: true }));
    expect(nodeStatuses(def, noData, {}, { boundHasRecords: false }).n2!.status).toBe('confirmed');
    expect(nodeStatuses(def, logic).n2!.noData).toBeUndefined();
  });

  it('asks for a real preview once the bound table has records', () => {
    const s = nodeStatuses(def, noData, {}, { boundHasRecords: true }).n2!;
    expect(s.status).toBe('re-preview');
    expect(s.reason).toBe('It was tested while SupplyShipment had no records; it has records now.');
    expect(nodeStatuses(def, logic, {}, { boundHasRecords: true }).n2!.status).toBe('confirmed');
  });
});
