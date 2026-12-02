import { describeStep, displayValue } from './step-detail';
import { elapsedMs, formatDuration, parseServerTime } from './time-format';
import { pathOf, wrapText, layoutMiniTree } from './mini-tree-layout';
import { sampleDefinition } from './run-trace.fixtures';

describe('describeStep — tolerant reading of RunStep input/output', () => {
  it('reads a decision: SQL, named parameters, value, outputs, evidence', () => {
    const d = describeStep(
      {
        sql: 'SELECT COUNT(*) FROM SupplyShipment WHERE uid <> ? AND eta < ?',
        markedSql: 'SELECT COUNT(*) FROM SupplyShipment WHERE uid <> :impacted_uid AND eta < :run_now',
        params: [
          { source: 'impacted.uid', value: 'SS-2077' },
          { source: 'run.now', value: '2026-10-16 08:00:00' },
        ],
      },
      {
        value: 'yes',
        outputs: { earliestOtherShipmentUid: 'SS-2081' },
        evidence: { columns: ['uid', 'eta'], rows: [{ uid: 'SS-2081', eta: '2026-10-16' }], total: 3 },
        ms: 12,
      },
    );
    expect(d.queries).toHaveLength(1);
    expect(d.queries[0].sql).toContain(':impacted_uid'); // the marked SQL is the readable one
    expect(d.queries[0].params).toEqual([
      { name: 'impacted.uid', value: 'SS-2077' },
      { name: 'run.now', value: '2026-10-16 08:00:00' },
    ]);
    expect(d.value).toBe('yes');
    expect(d.outputs).toEqual([{ name: 'earliestOtherShipmentUid', value: 'SS-2081' }]);
    expect(d.evidence).toEqual({ columns: ['uid', 'eta'], rows: [['SS-2081', '2026-10-16']], total: 3, error: null });
    expect(d.extras).toEqual([]); // ms is consumed, not repeated as an extra
  });

  it('reads JSON text (as stored in SCO) the same as objects', () => {
    const d = describeStep('{"sql":"SELECT 1","params":["a",2]}', '{"value":0}');
    expect(d.queries[0].params).toEqual([{ name: '?1', value: 'a' }, { name: '?2', value: '2' }]);
    expect(d.value).toBe('0');
  });

  it('reads compound clauses from both input and output', () => {
    const d = describeStep(
      { clauses: [{ clause: 1, text: 'late', sql: 'SELECT 1', params: { p: 'x' } }, { text: 'big', sql: 'SELECT 2' }] },
      { value: 'no', clauses: [{ clause: 1, text: 'late', value: '1', ms: 3 }, { clause: 2, text: 'big', value: '' }] },
    );
    expect(d.queries.map((q) => q.title)).toEqual(['Clause 1 · late', 'Clause 2 · big']);
    expect(d.queries[0].params).toEqual([{ name: 'p', value: 'x' }]);
    expect(d.clauses.map((c) => c.value)).toEqual(['yes', '(undetermined)']);
    expect(d.clauses[0].ms).toBe(3);
  });

  it('surfaces the SQL error and an evidence error', () => {
    const d = describeStep({ sql: 'SELECT x' }, { sqlError: 'Field X not found', evidence: { error: 'timeout' } });
    expect(d.error).toBe('Field X not found');
    expect(d.evidence?.error).toBe('timeout');
    expect(d.value).toBeNull();
  });

  it('reads the run-time shape written by SC.Workbench.BP.IssueContext', () => {
    const d = describeStep(
      { clauses: [{ clause: 1, text: 'late', sql: 'SELECT 1', params: [{ source: 'impacted.uid', value: 'SS-1' }] }] },
      {
        value: 'no', raw: '', rows: 0,
        clauses: [{ clause: 1, text: 'late', raw: '0', rows: 1, value: 0 }],
        evidence: [{ uid: 'SS-2', eta: '2026-10-16' }],
      },
    );
    expect(d.raw).toBe('');
    expect(d.clauses[0].value).toBe('no');
    expect(d.evidence?.columns).toEqual(['uid', 'eta']);
    expect(d.extras).toEqual([]); // raw / rows are not repeated as extras

    const failed = describeStep(null, { value: 'yes', evidenceError: 'evidence: query failed: timeout' });
    expect(failed.evidence).toEqual({ columns: [], rows: [], total: null, error: 'evidence: query failed: timeout' });
  });

  it('derives evidence columns from array rows and record rows', () => {
    expect(describeStep(null, { evidence: [[1, 'a'], [2]] }).evidence?.columns).toEqual(['#1', '#2']);
    expect(describeStep(null, { evidence: [{ a: 1 }] }).evidence?.rows).toEqual([['1']]);
  });

  it('keeps unknown keys of system steps as extras, truncating long values', () => {
    const d = describeStep({ issueUid: 'g-1', blob: 'x'.repeat(500) }, { impactedUid: 'SS-1' });
    expect(d.extras.map((e) => e.name)).toEqual(['issueUid', 'blob', 'impactedUid']);
    expect(d.extras[1].value.length).toBe(300);
  });

  it('never throws on garbage', () => {
    for (const raw of [undefined, null, 42, '{not json', [], 'plain text']) {
      expect(() => describeStep(raw, raw)).not.toThrow();
    }
    expect(describeStep('plain text', null).extras).toEqual([{ name: 'text', value: 'plain text' }]);
  });

  it('shows an empty value as undetermined', () => {
    expect(displayValue('')).toBe('(undetermined)');
    expect(displayValue(null)).toBe('(undetermined)');
    expect(displayValue(false)).toBe('false');
  });
});

describe('time-format', () => {
  it('reads SCO %TimeStamp as UTC and ISO as given', () => {
    expect(parseServerTime('2026-10-16 08:00:00')).toBe(Date.UTC(2026, 9, 16, 8, 0, 0));
    expect(parseServerTime('2026-10-16T08:00:05.000Z')).toBe(Date.UTC(2026, 9, 16, 8, 0, 5));
    expect(parseServerTime('nonsense')).toBeNull();
    expect(parseServerTime(null)).toBeNull();
  });

  it('times a running step against the server clock, never negative', () => {
    expect(elapsedMs('2026-10-16 08:00:00', '2026-10-16T08:00:12Z')).toBe(12_000);
    expect(elapsedMs('2026-10-16 08:00:12', '2026-10-16T08:00:00Z')).toBe(0);
    expect(elapsedMs(null, '2026-10-16T08:00:00Z')).toBeNull();
  });

  it('formats durations', () => {
    expect(formatDuration(12)).toBe('12 ms');
    expect(formatDuration(1234)).toBe('1.2 s');
    expect(formatDuration(38_000)).toBe('38 s');
    expect(formatDuration(125_000)).toBe('2 min 5 s');
    expect(formatDuration(120_000)).toBe('2 min');
    expect(formatDuration(null)).toBe('—');
    expect(formatDuration(-5)).toBe('—');
    // Longer ones in the two largest units that fit, the smaller left out when 0.
    expect(formatDuration(3_600_000)).toBe('1 h');
    expect(formatDuration(2 * 3_600_000 + 5 * 60_000 + 30_000)).toBe('2 h 5 min');
    expect(formatDuration(86_400_000)).toBe('1 day');
    expect(formatDuration(86_400_000 + 3 * 3_600_000 + 59 * 60_000)).toBe('1 day 3 h');
    expect(formatDuration(3 * 86_400_000 + 20 * 60_000)).toBe('3 days');
  });
});

describe('mini tree layout', () => {
  it('places every node and edge, top-down', () => {
    const l = layoutMiniTree(sampleDefinition());
    expect(l.nodes).toHaveLength(6);
    expect(l.edges).toHaveLength(5);
    const y = (id: string) => l.nodes.find((n) => n.id === id)!.y;
    expect(y('n1')).toBeLessThan(y('n2'));
    expect(y('n2')).toBeLessThan(y('n3'));
    expect(l.edges.every((e) => e.d.startsWith('M'))).toBe(true);
  });

  it('drops edges to unknown nodes instead of letting dagre invent them', () => {
    const def = sampleDefinition();
    const l = layoutMiniTree({ ...def, edges: [...def.edges, { id: 'bad', from: 'n2', to: 'n42', label: '', order: 9 }] });
    expect(l.edges.some((e) => e.id === 'bad')).toBe(false);
    expect(l.nodes).toHaveLength(6);
  });

  it('wraps node text to two lines and ellipsises the rest', () => {
    expect(wrapText('More shipments coming today?', 26, 2)).toEqual(['More shipments coming', 'today?']);
    const long = wrapText('one two three four five six seven eight nine ten eleven twelve', 10, 2);
    expect(long).toHaveLength(2);
    expect(long[1].endsWith('…')).toBe(true);
    expect(wrapText('Supercalifragilisticexpialidocious', 10, 2)[0]).toHaveLength(10);
  });

  it('builds path data for 0, 1, 2 and many points', () => {
    expect(pathOf([])).toBe('');
    expect(pathOf([{ x: 1, y: 2 }])).toBe('M1,2');
    expect(pathOf([{ x: 0, y: 0 }, { x: 0, y: 10 }])).toBe('M0,0 L0,10');
    expect(pathOf([{ x: 0, y: 0 }, { x: 5, y: 5 }, { x: 10, y: 10 }])).toContain('Q');
  });
});
