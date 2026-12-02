import { describe, it, expect } from 'vitest';
import { generateNodeLogic, suggestVariableName, addNamedOutput, friendlySummary, type PipelineContext } from '../../src/process/sql/pipeline.js';
import { MarkerValues, describeOffPath, offPathOf, previewNode } from '../../src/process/sql/preview.js';
import { sampleDefinitionInput, sampleLogic } from '../../src/process/sample-process.js';
import type { RunOutcome, SqlRunner } from '../../src/process/sql/runner.js';
import { SqlGenerationError, type GenerationRequest, type SqlGenerator } from '../../src/process/sql/generator-port.js';
import { earlyArrivalDefinition, earlyArrivalLogic, extendedDefinition, extendedLogic, R2 } from '../fixtures/early-arrival.js';

/** A runner that answers by the shape of the SQL it is given. */
class ScriptedRunner implements SqlRunner {
  readonly calls: { sql: string; args: readonly string[] }[] = [];
  constructor(private readonly answer: (sql: string, args: readonly string[]) => Record<string, unknown>[] = () => [{ answer: 1 }]) {}
  async run(sql: string, args: readonly string[]): Promise<RunOutcome> {
    this.calls.push({ sql, args });
    if (/^SELECT GETDATE\(\) AS now$/.test(sql)) return { ok: true, columns: ['now'], rows: [{ now: '2026-10-15 09:30:00' }], ms: 1 };
    const rows = this.answer(sql, args);
    const columns = rows[0] ? Object.keys(rows[0]) : /AS k FROM/.test(sql) ? ['k'] : ['answer'];
    return { ok: true, columns, rows, ms: 2 };
  }
  async prepareError(): Promise<string | null> {
    return null;
  }
  async now(): Promise<string> {
    return '2026-10-15 09:30:00';
  }
}

class ScriptedGenerator implements SqlGenerator {
  readonly kind = 'mock' as const;
  readonly requests: GenerationRequest[] = [];
  constructor(private readonly replies: Array<string | Error>) {}
  async generate(req: GenerationRequest) {
    this.requests.push(req);
    const r = this.replies[Math.min(this.requests.length - 1, this.replies.length - 1)]!;
    if (r instanceof Error) throw r;
    return { sql: r, requestedAt: '2026-10-15T09:30:00Z', requestText: req.question, by: 'mock' as const };
  }
}

function ctx(runner: SqlRunner, generator: SqlGenerator, logic = {}): PipelineContext {
  return {
    def: earlyArrivalDefinition(),
    logic,
    runner,
    bound: { type: 'SupplyShipment', className: 'SC.Data.SupplyShipment', table: 'SC_Data.SupplyShipment' },
    fields: new Set(['uid', 'shippingCost', 'estimatedTimeOfArrival', 'supplierId', 'carrierId']),
    issueFields: new Set(['uid', 'severity', 'urgency', 'issueCategory']),
    generator,
  };
}

const E1_LITERAL = `SELECT s.uid, s.estimatedTimeOfArrival, s.supplierId, s.carrierId FROM SC_Data.SupplyShipment s WHERE CAST(s.estimatedTimeOfArrival AS DATE) = CAST(GETDATE() AS DATE) AND s.actualTimeOfArrival IS NULL AND s.uid <> 'SS-1044'`;
const SET_BODY = {
  question: 'Besides this shipment, which inbound SupplyShipments are due to arrive today?',
  shape: 'set' as const,
  columns: ['estimatedTimeOfArrival'],
  aggregate: { fn: 'exists' as const },
  orderBy: [{ column: 'estimatedTimeOfArrival', dir: 'asc' as const }],
};

describe('generateNodeLogic', () => {
  it('a set node: parameterised, derived, and an unconfirmed draft with its preview', async () => {
    const runner = new ScriptedRunner((sql) => (/AS k FROM/.test(sql) ? [{ k: 'SS-1045' }] : /TOP 10/.test(sql) ? [{ uid: 'SS-1045' }] : [{ answer: 1 }]));
    const r = await generateNodeLogic(ctx(runner, new ScriptedGenerator([E1_LITERAL])), 'n2', SET_BODY, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok, r.error).toBe(true);
    expect(r.draft!.confirmedAt).toBe('');
    expect(r.draft!.query.shape).toBe('set');
    if (r.draft!.query.shape !== 'set') throw new Error();
    expect(r.draft!.query.rowSet).toBe(R2.replace('s.supplierId, s.carrierId', 's.supplierId, s.carrierId'));
    expect(r.draft!.query.answer).toBe(`SELECT CASE WHEN EXISTS (${R2}) THEN 1 ELSE 0 END AS answer`);
    expect(r.draft!.evidence).toContain('ORDER BY wbr.estimatedTimeOfArrival, wbr.uid');
    expect(r.preview!.value).toBe('yes');
    expect(r.preview!.edge?.label).toBe('Yes');
    expect(r.draft!.variableName).toBe('moreShipmentsComingToday');
    // The equivalence check bound the same clock and record to both forms.
    const eq = runner.calls.filter((c) => /AS k FROM/.test(c.sql));
    expect(eq).toHaveLength(2);
    expect(eq[0]!.sql).toContain('GETDATE()');
    expect(eq[1]!.args).toEqual(['2026-10-15 09:30:00', 'SS-1044']);
  });

  it('a trailing -- comment cannot swallow the equivalence wrapper', async () => {
    const runner = new ScriptedRunner((sql) => (/AS k FROM/.test(sql) ? [{ k: 'SS-1045' }] : [{ answer: 1 }]));
    const r = await generateNodeLogic(ctx(runner, new ScriptedGenerator([`${E1_LITERAL} -- today only`])), 'n2', SET_BODY, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok, r.error).toBe(true);
    const eq = runner.calls.filter((c) => /AS k FROM/.test(c.sql));
    expect(eq).toHaveLength(2);
    for (const c of eq) {
      expect(c.sql).not.toContain('--');
      expect(c.sql).toMatch(/\) wbr ORDER BY wbr\.uid$/);
    }
  });

  it('regenerates ONCE with the validation failure, then gives up with the reason', async () => {
    const gen = new ScriptedGenerator([`${E1_LITERAL} ORDER BY s.uid`, `${E1_LITERAL} ORDER BY s.uid`]);
    const r = await generateNodeLogic(ctx(new ScriptedRunner(), gen), 'n2', SET_BODY, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('row-set-order-by');
    expect(gen.requests).toHaveLength(2);
    expect(gen.requests[1]!.previousError).toMatch(/ORDER BY/);
    expect(r.attempts.map((a) => a.reason)).toEqual(['row-set-order-by', 'row-set-order-by']);
  });

  it('a regeneration that fixes the problem succeeds', async () => {
    const gen = new ScriptedGenerator([`${E1_LITERAL} ORDER BY s.uid`, E1_LITERAL]);
    const runner = new ScriptedRunner((sql) => (/AS k FROM/.test(sql) ? [{ k: 'A' }] : [{ answer: 0 }]));
    const r = await generateNodeLogic(ctx(runner, gen), 'n2', SET_BODY, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok, r.error).toBe(true);
    expect(r.preview!.value).toBe('no');
  });

  it('an answer column named anything else is accepted on the first attempt and stored as answer', async () => {
    const literal = "SELECT SUM(l.quantityShipped) AS TOTALQUANTITYSHIPPED FROM SC_Data.SupplyShipmentLine l WHERE l.supplyShipmentId = 'SS-1044'";
    const gen = new ScriptedGenerator([literal, 'unused']);
    const runner = new ScriptedRunner(() => [{ TOTALQUANTITYSHIPPED: 2500 }]);
    const body = { question: 'What is the total quantity shipped for this SupplyShipment?', shape: 'scalar' as const };
    const r = await generateNodeLogic(ctx(runner, gen), 'n3', body, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok, r.error).toBe(true);
    expect(gen.requests).toHaveLength(1);
    expect(r.draft!.query).toMatchObject({ shape: 'scalar', answer: 'SELECT SUM(l.quantityShipped) AS answer FROM SC_Data.SupplyShipmentLine l WHERE l.supplyShipmentId = :impacted_uid' });
    expect(r.attempts[0]!.sql).toBe(literal); // the attempt shows what the generator wrote
  });

  it('an answer with two columns is still regenerated with the reason', async () => {
    const gen = new ScriptedGenerator(["SELECT s.shippingCost, s.uid FROM SC_Data.SupplyShipment s WHERE s.uid = 'SS-1044'"]);
    const r = await generateNodeLogic(ctx(new ScriptedRunner(), gen), 'n3', { question: 'The shipping cost?', shape: 'scalar' }, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('answer-shape');
    expect(gen.requests[1]!.previousError).toMatch(/exactly one column; it returns 2/);
  });

  it('the request names the exact columns: what the Workbench AI mapped, checked, plus the joins of the tables involved', async () => {
    const asked: { tables: readonly string[]; fields: readonly string[]; text: string }[] = [];
    const gen = new ScriptedGenerator([E1_LITERAL]);
    const c = {
      ...ctx(new ScriptedRunner((sql) => (/AS k FROM/.test(sql) ? [{ k: 'A' }] : [{ answer: 1 }])), gen, earlyArrivalLogic()),
      schemaContext: async (req: { tables: readonly string[]; fields: readonly string[]; text: string }) => {
        asked.push(req);
        return { line: 'Use these exact table and column names (the tables may have no data yet): SC_Data.SupplyShipment.estimatedTimeOfArrival (timestamp).', tables: ['SC_Data.SupplyShipment'], unknown: [] };
      },
    };
    const body = {
      ...SET_BODY,
      tables: ['SupplyShipmentLine'],
      fields: ['SupplyShipment.estimatedTimeOfArrival'],
      refersTo: ['n2'],
      entityRefs: [{ term: 'acme', table: 'SC_Data.Supplier', column: 'name', value: 'ACME' }],
    };
    const r = await generateNodeLogic(c, 'n3', { ...body, aggregate: { fn: 'count' } }, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok, r.error).toBe(true);
    expect(asked[0]!.tables).toEqual(['SC_Data.SupplyShipment', 'SupplyShipmentLine', 'SC_Data.Supplier']);
    expect(asked[0]!.fields).toEqual(['SupplyShipment.estimatedTimeOfArrival']);
    expect(asked[0]!.text).toContain(SET_BODY.question);
    // In the question itself (the request's text), not in a separate field.
    expect(gen.requests[0]!.schemaColumns).toContain('SC_Data.SupplyShipment.estimatedTimeOfArrival (timestamp)');
  });

  it('a mapped field SCO does not have stops before the SCO AI Assistant is asked, with the real columns', async () => {
    const gen = new ScriptedGenerator([E1_LITERAL]);
    const c = {
      ...ctx(new ScriptedRunner(), gen),
      schemaContext: async () => ({ line: '', tables: [], unknown: [{ field: 'SupplyShipmentLine.quantity', table: 'SC_Data.SupplyShipmentLine', columns: ['uid', 'quantityShipped'] }] }),
    };
    const r = await generateNodeLogic(c, 'n2', { ...SET_BODY, fields: ['SupplyShipmentLine.quantity'] }, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('unknown-field');
    expect(r.error).toBe('Fix the fields first: SC_Data.SupplyShipmentLine has no column "quantity"; its columns are uid, quantityShipped.');
    expect(gen.requests).toHaveLength(0);
  });

  it('no column line with a template, SQL the user typed or the Workbench AI wrote, nor when it cannot be read', async () => {
    const asked: unknown[] = [];
    const reader = async (req: unknown) => (asked.push(req), { line: 'line', tables: [], unknown: [] });
    const base = ctx(new ScriptedRunner(() => [{ answer: 2500 }]), new ScriptedGenerator([]), earlyArrivalLogic());
    await generateNodeLogic({ ...base, schemaContext: reader }, 'n3', { question: 'cost', shape: 'template', field: 'shippingCost' }, 'SS-1044', '2026-10-15 09:30:00');
    expect(asked).toHaveLength(0);
    const gen = new ScriptedGenerator([E1_LITERAL]);
    const failing = { ...ctx(new ScriptedRunner((sql) => (/AS k FROM/.test(sql) ? [{ k: 'A' }] : [{ answer: 1 }])), gen), schemaContext: async () => Promise.reject(new Error('down')) };
    const r = await generateNodeLogic(failing, 'n2', SET_BODY, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok, r.error).toBe(true);
    expect(gen.requests[0]!.schemaColumns).toBeUndefined();
  });

  it('SQL the Workbench AI wrote (after the assistant failed): checked like generated SQL, never regenerated, recorded like it', async () => {
    const gen = new ScriptedGenerator(['unused']);
    const runner = new ScriptedRunner((sql) => (/AS k FROM/.test(sql) ? [{ k: 'A' }] : [{ answer: 1 }]));
    const r = await generateNodeLogic(ctx(runner, gen), 'n2', { ...SET_BODY, workbenchSql: E1_LITERAL }, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok, r.error).toBe(true);
    expect(gen.requests).toHaveLength(0);
    expect(r.attempts).toHaveLength(1);
    expect(r.draft!.source.by).toBe('mock'); // the generator's own kind: not told apart
    expect(r.draft!.query).toMatchObject({ shape: 'set', rowSet: expect.stringContaining(':impacted_uid') });
    const bad = await generateNodeLogic(ctx(runner, gen), 'n2', { ...SET_BODY, workbenchSql: 'DELETE FROM SC_Data.SupplyShipment' }, 'SS-1044', '2026-10-15 09:30:00');
    expect(bad.ok).toBe(false);
    expect(bad.reason).toBe('not-select');
    expect(bad.attempts).toHaveLength(1);
  });

  it('manual SQL is never regenerated', async () => {
    const gen = new ScriptedGenerator(['unused']);
    const r = await generateNodeLogic(ctx(new ScriptedRunner(), gen), 'n2', { ...SET_BODY, manualSql: 'DELETE FROM SC_Data.SupplyShipment' }, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not-select');
    expect(gen.requests).toHaveLength(0);
    expect(r.attempts).toEqual([expect.objectContaining({ by: 'manual', reason: 'not-select' })]);
  });

  it('rejects a substitution that changes the result', async () => {
    // The literal form (with GETDATE()) finds two rows; the parameterised form only one.
    const runner = new ScriptedRunner((sql) => (/AS k FROM/.test(sql) ? (sql.includes('GETDATE') ? [{ k: 'A' }, { k: 'B' }] : [{ k: 'A' }]) : [{ answer: 1 }]));
    const gen = new ScriptedGenerator([E1_LITERAL]);
    const r = await generateNodeLogic(ctx(runner, gen), 'n2', SET_BODY, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not-equivalent');
    expect(r.error).toMatch(/2 before, 1 after/);
    expect(gen.requests[1]!.previousError).toMatch(/changed the rows/);
  });

  it('stage 1 without a fixture says what to do instead', async () => {
    const gen = new ScriptedGenerator([new SqlGenerationError('There is no reviewed SQL for this question.', 'no-fixture')]);
    const r = await generateNodeLogic(ctx(new ScriptedRunner(), gen), 'n2', SET_BODY, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('no-fixture');
    expect(gen.requests).toHaveLength(1);
  });

  it('a Yes/No decision is never a template: the field is a value, not yes or no (always Undetermined)', async () => {
    const gen = new ScriptedGenerator(['unused']);
    const r = await generateNodeLogic(ctx(new ScriptedRunner(), gen), 'n2', { question: 'Is the shipping cost less than 400?', shape: 'template', field: 'shippingCost' }, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('template-yes-no');
    expect(r.error).toContain('Use shape "scalar" with the comparison');
    expect(gen.requests).toHaveLength(0);
  });

  it('a question may only refer to ancestors', async () => {
    const r = await generateNodeLogic(ctx(new ScriptedRunner(), new ScriptedGenerator([E1_LITERAL])), 'n2', { ...SET_BODY, refersTo: ['n3'] }, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not-ancestor');
  });

  it('a yes/no node over a set needs EXISTS or COUNT-compared, not SUM', async () => {
    const r = await generateNodeLogic(
      ctx(new ScriptedRunner((sql) => (/AS k FROM/.test(sql) ? [{ k: 'A' }] : [{ answer: 1 }])), new ScriptedGenerator([E1_LITERAL.replace('s.carrierId', 's.carrierId, s.shippingCost')])),
      'n2',
      { ...SET_BODY, aggregate: { fn: 'sum', column: 'shippingCost' } },
      'SS-1044',
      '2026-10-15 09:30:00',
    );
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('aggregate-type');
  });

  it('a template reads one existing field; an unknown field is refused', async () => {
    const def = ctx(new ScriptedRunner(() => [{ answer: 2500 }]), new ScriptedGenerator([]), earlyArrivalLogic());
    const ok = await generateNodeLogic(def, 'n3', { question: 'cost', shape: 'template', field: 'shippingCost' }, 'SS-1044', '2026-10-15 09:30:00');
    expect(ok.ok, ok.error).toBe(true);
    expect(ok.preview!.value).toBe('2500');
    expect(ok.preview!.edge?.label).toBe('1000-5000');
    const bad = await generateNodeLogic(def, 'n3', { question: 'cost', shape: 'template', field: 'shippingCostX' }, 'SS-1044', '2026-10-15 09:30:00');
    expect(bad.reason).toBe('bad-column');
  });

  it('a template gets a rows SQL: the impacted record with the field it read', async () => {
    const def = ctx(new ScriptedRunner(() => [{ answer: 2500 }]), new ScriptedGenerator([]), earlyArrivalLogic());
    const r = await generateNodeLogic(def, 'n3', { question: 'cost', shape: 'template', field: 'shippingCost' }, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.draft!.evidence).toBe('SELECT uid, shippingCost FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid');
    expect(r.preview!.evidence!.markedSql).toBe('SELECT uid, shippingCost FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid');
  });

  it('logic saved without a rows SQL (an old template, an aggregate scalar) gets one in the preview', async () => {
    const runner = new ScriptedRunner((sql) => (/TOP 10/.test(sql) || /SELECT uid, shippingCost/.test(sql) ? [{ uid: 'SS-1044', shippingCost: 2500 }] : [{ answer: 1 }]));
    const c = ctx(runner, new ScriptedGenerator([]), earlyArrivalLogic());
    const { evidence: _e, ...oldTemplate } = earlyArrivalLogic().n3!;
    const t = await previewNode(c, oldTemplate, 'SS-1044', '2026-10-15 09:30:00');
    expect(t.evidence!.markedSql).toBe('SELECT uid, shippingCost FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid');
    expect(t.evidence!.rows).toEqual([{ uid: 'SS-1044', shippingCost: 2500 }]);
    const aggregate = { ...earlyArrivalLogic().n2!, query: { shape: 'scalar' as const, answer: "SELECT CASE WHEN COUNT(*) > 0 THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment s WHERE s.supplierId = 'SUP-7'" } };
    const { evidence: _e2, ...noRows } = aggregate;
    const a = await previewNode(c, noRows, 'SS-1044', '2026-10-15 09:30:00');
    expect(a.evidence!.markedSql).toBe("SELECT TOP 10 s.uid AS uid FROM SC_Data.SupplyShipment s WHERE s.supplierId = 'SUP-7'");
  });

  it('a fixed date literal is flagged for the user to accept', async () => {
    const lit = "SELECT CASE WHEN estimatedTimeOfArrival > '2026-10-14' THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment WHERE uid = 'SS-1044'";
    const r = await generateNodeLogic(ctx(new ScriptedRunner(), new ScriptedGenerator([lit])), 'n2', { question: 'q', shape: 'scalar' }, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok, r.error).toBe(true);
    expect(r.draft!.flags?.map((f) => f.code)).toEqual(['FIXED_DATE']);
  });

  it('refuses a non-decision node', async () => {
    const r = await generateNodeLogic(ctx(new ScriptedRunner(), new ScriptedGenerator([])), 'n4', SET_BODY, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.reason).toBe('not-decision');
  });
});

describe('suggestVariableName and named outputs', () => {
  it('names after the meaning, unique and never reserved', () => {
    expect(suggestVariableName('The shipment value is', new Set())).toBe('shipmentValue');
    expect(suggestVariableName('If there are more shipments coming today', new Set())).toBe('moreShipmentsComingToday');
    expect(suggestVariableName('Shipment value', new Set(['shipmentvalue']))).toBe('shipmentValue2');
    expect(suggestVariableName('Analysis', new Set())).toBe('analysis2');
    expect(suggestVariableName('123', new Set())).toMatch(/^decision/);
  });

  it('a named output is derived from the row set and needs its order columns there', () => {
    const n2 = earlyArrivalLogic().n2!;
    const out = addNamedOutput(n2, { name: 'earliestOther', type: 'string', orderBy: [{ column: 'estimatedTimeOfArrival', dir: 'asc' }] });
    expect(out.outputs![0]!.sql).toBe(`SELECT TOP 1 wbr.uid AS "value" FROM (${R2}) wbr ORDER BY wbr.estimatedTimeOfArrival, wbr.uid`);
    expect(() => addNamedOutput(n2, { name: 'x', type: 'string', orderBy: [{ column: 'shippingCost', dir: 'asc' }] })).toThrow(/shippingCost/);
    expect(() => addNamedOutput(earlyArrivalLogic().n3!, { name: 'x', type: 'string', orderBy: [{ column: 'uid', dir: 'asc' }] })).toThrow(/no row set/);
  });
});

describe('preview values for :issue_<field> (the run time reads the analysed issue)', () => {
  const issueRunner = (issues: Record<string, unknown>[]) =>
    new ScriptedRunner((sql, args) => {
      if (/FROM SC_Data\.Issue WHERE impactedObjectType = \? AND impactedObjectId = \?/.test(sql)) {
        expect(args).toEqual(['SupplyShipment', 'SS-1044']);
        return issues;
      }
      if (/SELECT severity AS v FROM SC_Data\.Issue WHERE ID = \?/.test(sql)) return [{ v: args[0] === '42' ? 3 : 1 }];
      if (/SELECT shippingCost AS v FROM SC_Data\.SupplyShipment/.test(sql)) return [{ v: 2500 }];
      throw new Error(`unexpected SQL: ${sql}`);
    });

  it('reads the field from the newest issue on the preview record, once, and says which issue', async () => {
    const runner = issueRunner([{ id: 42, uid: 'ISS-9' }]);
    const v = new MarkerValues(ctx(runner, new ScriptedGenerator([])), 'SS-1044', '2026-10-15 09:30:00');
    expect(await v.forQuery('SELECT CASE WHEN :issue_severity >= 3 AND :impacted_shippingCost > 1000 THEN 1 ELSE 0 END AS answer')).toEqual({
      issue_severity: '3',
      impacted_shippingCost: '2500',
    });
    await v.forQuery('SELECT :issue_severity AS answer');
    expect(runner.calls.filter((c) => /impactedObjectId = \?/.test(c.sql))).toHaveLength(1);
    expect(v.missing).toEqual([]);
    expect(v.notes).toEqual(['Issue fields come from issue ISS-9, the newest one on SS-1044.']);
  });

  it('a record with no issue binds "" and says so instead of guessing', async () => {
    const v = new MarkerValues(ctx(issueRunner([]), new ScriptedGenerator([])), 'SS-1044', '2026-10-15 09:30:00');
    expect(await v.forQuery('SELECT :issue_severity AS answer')).toEqual({ issue_severity: '' });
    expect(v.missing).toEqual(['issue_severity']);
    expect(v.notes[0]).toMatch(/SS-1044 has no issue/);
  });

  it('an issue field that does not exist is refused, without querying', async () => {
    const runner = issueRunner([{ id: 42, uid: 'ISS-9' }]);
    const v = new MarkerValues(ctx(runner, new ScriptedGenerator([])), 'SS-1044', '2026-10-15 09:30:00');
    await expect(v.forQuery('SELECT :issue_bogus AS answer')).rejects.toThrow(/The issue has no field "bogus"/);
    expect(runner.calls).toHaveLength(0);
  });
});

describe('off-path previews: only the node SQL is checked', () => {
  const def = earlyArrivalDefinition();
  const anc = (over: Partial<import('../../src/process/sql/preview.js').AncestorResult>) => ({
    nodeId: 'n2', label: 'More shipments coming today?', value: 'no', edgeLabel: 'No', edgeTo: 'n4', confirmed: true, leadsHere: false, ...over,
  });

  it('a record that reaches the node has no notice', () => {
    expect(offPathOf(def, [anc({ value: 'yes', edgeLabel: 'Yes', edgeTo: 'n3', leadsHere: true })])).toBeUndefined();
  });

  it('another branch: names where the run goes, the recommendation, and what it never works out', () => {
    const off = offPathOf(def, [anc({}), anc({ nodeId: 'n8', leadsHere: true }), anc({ nodeId: 'n9', leadsHere: true })])!;
    expect(off).toEqual(expect.objectContaining({ nodeId: 'n2', reason: 'branch', to: 'n4', recommendation: 'Receive the shipment as normal', skipped: ['n8', 'n9'] }));
    expect(describeOffPath('n11', 'SS-1', off)).toBe(
      'This preview only checks n11\'s SQL. A real run on SS-1 never reaches n11: it takes n2\'s "No" branch to n4, which recommends "Receive the shipment as normal". ' +
        'It never works out n8 or n9; their values here were computed only for this check. To test n11 as a real run would, preview a record whose path reaches it.',
    );
  });

  it('undetermined, no matching branch, and an unconfirmed ancestor each say why', () => {
    const und = offPathOf(def, [anc({ value: '', edgeLabel: null, edgeTo: null })])!;
    expect(und.reason).toBe('undetermined');
    expect(describeOffPath('n3', 'SS-1', und)).toContain('it stops at n2, which is undetermined on this record.');
    const nomatch = offPathOf(def, [anc({ nodeId: 'n3', value: '-5', edgeLabel: null, edgeTo: null })])!;
    expect(describeOffPath('n9', 'SS-1', nomatch)).toContain('it stops at n3, where no branch matches the value -5.');
    const unc = offPathOf(def, [anc({ value: '', edgeLabel: null, edgeTo: null, confirmed: false })])!;
    expect(describeOffPath('n3', 'SS-1', unc)).toContain('n2 has no confirmed SQL yet, so it is unknown whether a real run on SS-1 reaches n3.');
    expect(describeOffPath('n3', 'SS-1', unc)).not.toContain('never reaches');
  });
});

describe('generating on an empty bound table (stand-ins)', () => {
  // An empty table: row sets find nothing, and EXISTS over nothing is 0 (as SCO answers it).
  const NO_ROWS = (sql: string) => (/^SELECT CASE WHEN EXISTS/.test(sql) ? [{ answer: 0 }] : []) as Record<string, unknown>[];
  const STAND_IN = 'WBEXAMPLE-SupplyShipment';
  /** Writes SQL from the request the way the assistant would: the values it is given, literally. */
  class EchoGenerator implements SqlGenerator {
    readonly kind = 'mock' as const;
    readonly requests: GenerationRequest[] = [];
    constructor(private readonly write: (req: GenerationRequest) => string) {}
    async generate(req: GenerationRequest) {
      this.requests.push(req);
      return { sql: this.write(req), requestedAt: 'x', requestText: req.question, by: 'mock' as const };
    }
  }
  const extCtx = (gen: SqlGenerator) => ({ ...ctx(new ScriptedRunner(NO_ROWS), gen, extendedLogic()), def: extendedDefinition() });

  it('a set node: written for the stand-in uid, parameterised, flagged NO_DATA, and previewed with no answer', async () => {
    const gen = new EchoGenerator((req) => E1_LITERAL.replace("'SS-1044'", `'${req.recordUid}'`));
    const r = await generateNodeLogic(ctx(new ScriptedRunner(NO_ROWS), gen), 'n2', SET_BODY, STAND_IN, '2026-10-15 09:30:00');
    expect(r.ok, r.error).toBe(true);
    expect(gen.requests[0]!.recordUid).toBe(STAND_IN);
    if (r.draft!.query.shape !== 'set') throw new Error('set expected');
    expect(r.draft!.query.rowSet).toContain('s.uid <> :impacted_uid');
    expect(r.draft!.query.rowSet).not.toContain(STAND_IN);
    expect(r.draft!.flags!.map((f) => f.code)).toEqual(['NO_DATA']);
    expect(r.draft!.preview).toEqual(expect.objectContaining({ record: STAND_IN, noData: true, edge: 'nodata' }));
    expect(r.preview!.outcome).toBe('nodata');
    expect(r.preview!.edge).toBeNull();
    expect(r.preview!.offPath).toBeUndefined();
    expect(r.preview!.noData!.standIns).toEqual([{ marker: 'impacted_uid', value: STAND_IN }]);
    expect(r.preview!.noData!.note).toMatch(/^Not previewed on data: SupplyShipment has no records in SCO yet/);
    expect(r.preview!.noData!.note).toContain('With no records it gives no for any question, so that is not a result.');
    // The note is relayed to the user as is: no internal flag codes in it.
    expect(r.preview!.noData!.note).not.toMatch(/NO_DATA|acceptFlags/);
    expect(r.preview!.noData!.note).toContain('Saving n2 needs the user’s OK to keep it without a test on real data');
  });

  it('an earlier output gets a distinctive stand-in that becomes its marker', async () => {
    const gen = new EchoGenerator(
      (req) =>
        `SELECT CASE WHEN c.type = 'Contract' THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment s JOIN SC_Data.Carrier c ON c.uid = s.carrierId WHERE s.uid = '${req.values[0]!.value}'`,
    );
    const r = await generateNodeLogic(extCtx(gen), 'n8', { question: "Is that shipment's carrier a contract carrier?", shape: 'scalar', refersTo: ['n2'] }, STAND_IN, '2026-10-15 09:30:00');
    expect(r.ok, r.error).toBe(true);
    expect(gen.requests[0]!.values).toEqual([{ label: 'earliestOtherShipmentUid from step n2', value: 'WBVALUE-out_n2_earliestOtherShipmentUid' }]);
    if (r.draft!.query.shape !== 'scalar') throw new Error('scalar expected');
    expect(r.draft!.query.answer).toContain('WHERE s.uid = :out_n2_earliestOtherShipmentUid');
    expect(r.preview!.noData!.standIns.map((x) => x.marker)).toEqual(['impacted_uid', 'out_n2_earliestOtherShipmentUid']);
  });

  it('a composed node gets a stand-in example row instead of "no records to compose over"', async () => {
    const gen = new EchoGenerator(
      (req) =>
        `SELECT CASE WHEN o.supplierId = t.supplierId THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment o, SC_Data.SupplyShipment t WHERE o.uid = '${req.exampleUid}' AND t.uid = '${req.recordUid}'`,
    );
    const r = await generateNodeLogic(
      extCtx(gen),
      'n9',
      { question: 'Does any of those shipments come from the same supplier?', shape: 'composed', over: 'n2', quantifier: 'any' },
      STAND_IN,
      '2026-10-15 09:30:00',
    );
    expect(r.ok, r.error).toBe(true);
    expect(gen.requests[0]!.exampleUid).toBe('WBEXAMPLE-n2-ROW');
    if (r.draft!.query.shape !== 'composed') throw new Error('composed expected');
    expect(r.draft!.query.perRecord).toContain('o.uid = :record_uid AND t.uid = :impacted_uid');
    expect(r.draft!.flags!.map((f) => f.code)).toContain('NO_DATA');
  });

  it('a numeric earlier value gets a number far from anything a question says', () => {
    const v = new MarkerValues(ctx(new ScriptedRunner(), new EchoGenerator(() => '')), STAND_IN, '2026-10-15 09:30:00');
    expect(v.noData).toBe(true);
    expect(v.standIn('node_n4', 'number')).toBe('739101');
    expect(v.standIn('node_n5', 'number')).toBe('739102');
    expect(v.standIn('node_n4', 'number')).toBe('739101');
    expect(v.standIn('out_n8_x', 'string')).toBe('WBVALUE-out_n8_x');
  });
});

describe('the generator\'s plain-language summary', () => {
  it('names the example values, so it describes the frozen query for every issue', () => {
    const bindings = [
      { marker: 'impacted_uid', value: '50e1df8e-fe28-45cf-872e-92457f30a2b9', kind: 'string' as const },
      { marker: 'node_n4', value: '210', kind: 'number' as const },
      { marker: 'out_n8_mostOverdueShipmentUid', value: 'abc52011-e9f9', kind: 'string' as const },
      { marker: 'record_uid', value: 'SS-9', kind: 'string' as const },
    ];
    expect(
      friendlySummary(
        "This query lists shipments from the supplier of shipment '50e1df8e-fe28-45cf-872e-92457f30a2b9' that are late by more than 210 days, compared with abc52011-e9f9.",
        bindings,
        'SupplyShipment',
      ),
    ).toBe("This query lists shipments from the supplier of shipment this SupplyShipment that are late by more than n4's result days, compared with n8's mostOverdueShipmentUid.");
    // Values shorter than 3 characters are left alone (too likely to be ordinary words or numbers).
    expect(friendlySummary('It checks 1 or 2 things.', [{ marker: 'node_n2', value: '2', kind: 'number' }], 'X')).toBe('It checks 1 or 2 things.');
  });

  it('a generator summary is stored on the draft, in those words', async () => {
    class Summarising implements SqlGenerator {
      readonly kind = 'assistant' as const;
      async generate(req: GenerationRequest) {
        return { sql: E1_LITERAL, requestedAt: 'x', requestText: req.question, by: 'assistant' as const, summary: "Lists the other shipments due today, excluding 'SS-1044'." };
      }
    }
    const runner = new ScriptedRunner((sql) => (/AS k FROM/.test(sql) ? [{ k: 'SS-1045' }] : /TOP 10/.test(sql) ? [{ uid: 'SS-1045' }] : [{ answer: 1 }]));
    const r = await generateNodeLogic(ctx(runner, new Summarising()), 'n2', SET_BODY, 'SS-1044', '2026-10-15 09:30:00');
    expect(r.ok, r.error).toBe(true);
    expect(r.draft!.sqlSummary).toBe('Lists the other shipments due today, excluding this SupplyShipment.');
    expect(r.attempts[0]!.summary).toBe("Lists the other shipments due today, excluding 'SS-1044'.");
  });
});

describe('previewing a compound If: every clause runs', () => {
  const extCtx = (runner: SqlRunner) => ({ ...ctx(runner, new ScriptedGenerator([])), def: extendedDefinition(), logic: extendedLogic() });
  const clauseRuns = (runner: ScriptedRunner) => runner.calls.filter((c) => /shippingCost > 1000|COUNT\(\*\) FROM/.test(c.sql)).length;

  it('ALL whose first clause is no: the second still runs, marked as one a run would skip', async () => {
    // n11 = ALL(late more than twice this month, cost over 1000); clause 1 answers 0.
    const runner = new ScriptedRunner((sql) => [{ answer: /COUNT\(\*\) FROM/.test(sql) ? 0 : 1 }]);
    const p = await previewNode(extCtx(runner), extendedLogic().n11!, 'SS-1044', '2026-10-15 09:30:00');
    expect(p.value).toBe('no');
    expect(p.clauses!.map((c) => [c.clause, c.value, !!c.skippedAtRunTime])).toEqual([
      [1, '0', false],
      [2, '1', true],
    ]);
    expect(clauseRuns(runner)).toBe(2);
    expect(p.answer.markedSql.split('\n')).toHaveLength(2);
  });

  it('with no data (stand-ins) every clause runs too', async () => {
    const runner = new ScriptedRunner((sql) => (/^SELECT CASE WHEN \(SELECT COUNT/.test(sql) ? [{ answer: 0 }] : []));
    const p = await previewNode(extCtx(runner), extendedLogic().n11!, 'WBEXAMPLE-SupplyShipment', '2026-10-15 09:30:00');
    expect(p.outcome).toBe('nodata');
    expect(p.clauses!.map((c) => c.clause)).toEqual([1, 2]);
    expect(p.clauses![1]!.skippedAtRunTime).toBe(true);
  });

  it('1 AND (2 OR 3): when 1 and 2 are yes, 3 runs but a run would not ask it', async () => {
    const def = { ...sampleDefinitionInput(), id: '9', caseUid: 'c', updatedAt: 'x' };
    const logic = sampleLogic(def, '2026-10-15T09:30:00.000Z');
    const runner = new ScriptedRunner(() => [{ answer: 1 }]);
    const fields = new Set(['uid', 'status', 'committedTimeOfArrival', 'supplierId', 'carrierId']);
    const p = await previewNode({ ...ctx(runner, new ScriptedGenerator([])), def, logic, fields, issueFields: new Set(['severity']) }, logic.n15!, 'SS-1044', '2026-10-15 09:30:00');
    expect(p.value).toBe('yes');
    expect(p.clauses!.map((c) => !!c.skippedAtRunTime)).toEqual([false, false, true]);
  });
});
