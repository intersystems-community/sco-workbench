import { editableSql, generateSpec, markerLabel, paramRows, pendingFlags, shapeSummary, sqlBlocks, sqlMarkers } from './sql-display';
import { sampleLogic } from './testing';
import type { NodeLogic } from '../services/process.models';

describe('sqlMarkers', () => {
  it('lists the parameters a query uses, in order of first use, once each, with their meaning', () => {
    expect(sqlMarkers('SELECT 1 AS answer WHERE a = :impacted_uid AND b < :run_now OR c = :impacted_uid')).toEqual([
      { marker: 'impacted_uid', meaning: "the impacted object's uid" },
      { marker: 'run_now', meaning: 'reference time (the time of the run)' },
    ]);
  });

  it('does not mistake a time literal or a :: cast for a parameter, and handles empty SQL', () => {
    expect(sqlMarkers("SELECT '13:00' AS t, x::int, :node_n3 FROM t WHERE y = :out_n2_earliestOtherShipmentUid").map((m) => m.meaning)).toEqual([
      "node 3's result",
      "node 2's output earliestOtherShipmentUid",
    ]);
    expect(sqlMarkers('')).toEqual([]);
  });

  it('labels every marker family', () => {
    expect(markerLabel('impacted_supplierId')).toBe("the impacted object's supplierId");
    expect(markerLabel('issue_uid')).toBe("the issue's uid");
    expect(markerLabel('record_uid')).toBe('each record of the earlier set');
  });
});

describe('sqlBlocks / editableSql', () => {
  it('shows the row set and the derived answer of a set query; edits the row set', () => {
    const q = sampleLogic().query;
    expect(sqlBlocks(q).map((b) => b.title)).toEqual(['Row set', 'Answer (derived)']);
    expect(editableSql(q)).toContain('SC_Data.SupplyShipment');
  });

  it('numbers compound clauses and refuses a single-SQL edit for them', () => {
    const q: NodeLogic['query'] = {
      shape: 'compound',
      combine: 'ALL',
      clauses: [
        { text: 'late twice', query: { shape: 'scalar', answer: 'SELECT 1 AS answer' } },
        { text: 'cost', query: { shape: 'template', field: 'shippingCost', answer: 'SELECT shippingCost AS answer' } },
      ],
    };
    expect(sqlBlocks(q).map((b) => b.title)).toEqual(['Clause 1 · Answer', 'Clause 2 · Answer (template on shippingCost)']);
    expect(editableSql(q)).toBeNull();
  });
});

describe('generateSpec', () => {
  it('rebuilds the same request (shape, aggregate, order, variable) for Regenerate', () => {
    const spec = generateSpec(sampleLogic());
    expect(spec).toEqual({
      question: sampleLogic().question,
      interpretation: sampleLogic().interpretation,
      variableName: 'moreShipmentsToday',
      shape: 'set',
      aggregate: { fn: 'exists' },
      orderBy: [{ column: 'estimatedTimeOfArrival', dir: 'asc' }],
    });
  });

  it('adds trimmed feedback, and drops blank feedback', () => {
    expect(generateSpec(sampleLogic(), { feedback: '  only the same warehouse ' }).feedback).toBe('only the same warehouse');
    expect('feedback' in generateSpec(sampleLogic(), { feedback: '   ' })).toBe(false);
  });

  it('turns a manual edit of a template into a scalar query without the template field', () => {
    const tpl = sampleLogic({ query: { shape: 'template', field: 'shippingCost', answer: 'SELECT shippingCost AS answer' } });
    const spec = generateSpec(tpl, { manualSql: 'SELECT shippingCost * 2 AS answer FROM x WHERE uid = :impacted_uid' });
    expect(spec.shape).toBe('scalar');
    expect(spec.field).toBeUndefined();
    expect(spec.manualSql).toContain('shippingCost * 2');
  });

  it('carries refersTo, memory and entity refs through', () => {
    const logic = sampleLogic({
      refersTo: ['n2'],
      memoryRefs: [{ uid: 'm1', docSha: 's', excerpt: 'inbound means SupplyShipment' }],
      entityRefs: [{ term: 'Acme', table: 'SC_Data.Supplier', column: 'name', value: 'ACME Ltd' }],
    });
    const spec = generateSpec(logic, { record: 'SS-1', asOf: '2026-10-14T00:00:00Z' });
    expect(spec.refersTo).toEqual(['n2']);
    expect(spec.memoryRefs).toHaveLength(1);
    expect(spec.entityRefs).toHaveLength(1);
    expect(spec.record).toBe('SS-1');
    expect(spec.asOf).toBe('2026-10-14T00:00:00Z');
  });
});

describe('shapeSummary / pendingFlags', () => {
  it('summarises the shape and its source', () => {
    expect(shapeSummary(sampleLogic())).toBe('set · EXISTS (row set) · mock generator');
  });

  it('lists only unaccepted flags, once each', () => {
    expect(pendingFlags(undefined)).toEqual([]);
    expect(pendingFlags([
      { code: 'FIXED_DATE', detail: '' },
      { code: 'FIXED_DATE', detail: 'again' },
      { code: 'SLOW', detail: '', acceptedAt: 'x' },
    ])).toEqual(['FIXED_DATE']);
  });
});

describe('paramRows', () => {
  it('names each parameter by its marker and meaning, once, never by position', () => {
    expect(
      paramRows([
        { source: 'impacted.uid', value: 'SS-1' },
        { source: 'run.now', value: '2026-10-19 18:41:05' },
        { source: 'impacted.uid', value: 'SS-1' },
        { source: 'node:n4', value: '210' },
        { source: 'output:n8.mostOverdueShipmentUid', value: 'abc' },
        { source: 'issue.severity', value: '' },
      ]),
    ).toEqual([
      { marker: 'impacted_uid', meaning: "the impacted object's uid", value: 'SS-1' },
      { marker: 'run_now', meaning: 'reference time (the time of the run)', value: '2026-10-19 18:41:05' },
      { marker: 'node_n4', meaning: "node 4's result", value: '210' },
      { marker: 'out_n8_mostOverdueShipmentUid', meaning: "node 8's output mostOverdueShipmentUid", value: 'abc' },
      { marker: 'issue_severity', meaning: "the issue's severity", value: '' },
    ]);
  });
});
