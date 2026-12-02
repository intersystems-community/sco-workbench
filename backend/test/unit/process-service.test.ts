import { describe, it, expect, beforeEach } from 'vitest';
import { openDatabase } from '../../src/db/sqlite.js';
import { ProcessService, interpretationFor, normalizeAsOf } from '../../src/process/process-service.js';
import type { IrisServices } from '../../src/iris/index.js';
import type { RunOutcome, SqlRunner } from '../../src/process/sql/runner.js';
import { ConflictError, NotFoundError, ValidationError } from '../../src/iris/iris-error.js';
import { earlyArrivalLogic } from '../fixtures/early-arrival.js';
import type { NodeLogic } from '../../src/process/process-definition.model.js';

const runner: SqlRunner = {
  async run(sql: string): Promise<RunOutcome> {
    if (/GETDATE/.test(sql)) return { ok: true, columns: ['now'], rows: [{ now: '2026-10-15 09:30:00' }], ms: 1 };
    return { ok: true, columns: ['answer'], rows: [{ answer: 1 }], ms: 1 };
  },
  async prepareError() {
    return null;
  },
  async now() {
    return '2026-10-15 09:30:00';
  },
};

function fakeIris(): IrisServices {
  return {
    atelier: {
      query: async (sql: string) => {
        if (/CompiledClass WHERE Name = \?/.test(sql)) return [{ Name: 'SC.Data.SupplyShipment', SqlSchemaName: 'SC_Data', SqlTableName: 'SupplyShipment' }];
        if (/CompiledProperty/.test(sql)) return [{ Name: 'uid', Type: '%String' }, { Name: 'shippingCost', Type: '%Numeric' }];
        if (/impactedObjectId AS id/.test(sql)) return [{ id: 'SS-1' }];
        if (/COUNT\(\*\) AS n FROM SC_Data\.SupplyShipment WHERE uid = \?/.test(sql)) return [{ n: 1 }];
        return [];
      },
    },
  } as unknown as IrisServices;
}

function input(over: Record<string, unknown> = {}) {
  return {
    itemName: 'EarlyArrivalBP',
    binding: { impactedObjectType: 'SupplyShipment' },
    poolSize: 2,
    sqlGenerator: 'mock',
    nextNodeSeq: 8,
    nodes: [
      { id: 'n1', kind: 'start', text: 'Issue on SupplyShipment' },
      { id: 'n2', kind: 'if', text: 'There are more shipments coming today' },
      { id: 'n3', kind: 'switch', text: 'The shipment value is' },
      { id: 'n4', kind: 'leaf', text: 'Receive the shipment as normal' },
      { id: 'n5', kind: 'leaf', text: 'Refuse delivery' },
      { id: 'n6', kind: 'leaf', text: 'Route to alternate warehouse dock' },
      { id: 'n7', kind: 'leaf', text: 'Halt competing deliveries' },
    ],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0 },
      { id: 'e2', from: 'n2', to: 'n4', label: 'No', order: 0 },
      { id: 'e3', from: 'n2', to: 'n3', label: 'Yes', order: 1 },
      { id: 'e4', from: 'n3', to: 'n5', label: '<1000', order: 0 },
      { id: 'e5', from: 'n3', to: 'n6', label: '1000-5000', order: 1 },
      { id: 'e6', from: 'n3', to: 'n7', label: '>5000', order: 2 },
    ],
    ...over,
  };
}

describe('ProcessService', () => {
  let svc: ProcessService;
  beforeEach(() => {
    svc = new ProcessService({ iris: fakeIris(), db: openDatabase(':memory:'), runner });
  });

  it('creates drafts with never-reused numeric ids, and refuses a duplicate name', () => {
    const a = svc.create({ ...input(), itemName: 'A' });
    const b = svc.create({ ...input(), itemName: 'B' });
    expect(Number(b.id)).toBe(Number(a.id) + 1);
    expect(a.state).toBe('draft');
    expect(a.caseUid).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.className).toBe(`SC.Workbench.Process${a.id}.BP.AProcess`);
    expect(() => svc.create({ ...input(), itemName: 'A' })).toThrow(ConflictError);
    svc.repo.deleteDraft(b.id);
    const c = svc.create({ ...input(), itemName: 'C' });
    expect(Number(c.id)).toBe(Number(b.id) + 1);
  });

  it('adds the Start node when the canvas sent none', () => {
    const c = svc.create({ ...input(), nodes: [{ id: 'n1', kind: 'leaf', text: 'x' }], edges: [], nextNodeSeq: 2 });
    expect(c.definition.nodes[0]).toMatchObject({ id: 'n2', kind: 'start' });
    expect(c.definition.nextNodeSeq).toBe(3);
  });

  it('rejects malformed input with the path of the problem', () => {
    expect(() => svc.create({ ...input(), poolSize: 99 })).toThrow(/poolSize/);
    expect(() => svc.create({ ...input(), nodes: [{ id: 'x1', kind: 'leaf', text: '' }] })).toThrow(/nodes\.0\.id/);
  });

  it('optimistic concurrency: a stale updatedAt is a 409', () => {
    const c = svc.create(input());
    const saved = svc.update(c.id, { ...input({ description: 'v2' }), updatedAt: c.updatedAt });
    expect(saved.definition.description).toBe('v2');
    expect(() => svc.update(c.id, { ...input({ description: 'v3' }), updatedAt: c.updatedAt })).toThrow(ConflictError);
  });

  it('node ids are never reused: nextNodeSeq cannot go backwards', () => {
    const c = svc.create(input());
    expect(() => svc.update(c.id, input({ nextNodeSeq: 5 }))).toThrow(/never reused/);
  });

  it('a deployed process can be renamed and change its type; SCO keeps running the deployed name until the next deploy', () => {
    const c = svc.create(input());
    const rec = svc.record(c.id);
    svc.repo.addRevision({
      caseId: c.id, rev: 1, definition: rec.definition, logic: {}, specJson: '{}', bplSource: '', sourceSha: 'x', systemVersion: 4, poolSize: 2, sqlGenerator: 'mock', deployedAt: '2026-10-20T10:00:00Z',
    });
    svc.repo.setState(c.id, 'deployed', { everDeployed: true, currentRev: 1 });
    const renamed = svc.update(c.id, input({ itemName: 'Renamed', binding: { impactedObjectType: 'SalesOrder' } }));
    expect(renamed.itemName).toBe('Renamed');
    expect(renamed.deployedItemName).toBe(rec.definition.itemName);
    expect(renamed.bindingType).toBe('SalesOrder');
    expect(renamed.deployedBindingType).toBe('SupplyShipment');
    // Every decision goes back to resolution for the new type.
    expect(Object.values(renamed.nodeStatus).every((s) => s.status !== 'confirmed')).toBe(true);
    // The old name stays taken while SCO runs it: another process cannot have it.
    expect(() => svc.update(svc.create(input({ itemName: 'Other' })).id, input({ itemName: rec.definition.itemName }))).toThrow(ConflictError);
  });

  it('logic of a deleted node is dropped on save', () => {
    const c = svc.create(input());
    svc.repo.setLogic(c.id, earlyArrivalLogic());
    const nodes = input().nodes.filter((n) => n.id !== 'n3' && !['n5', 'n6', 'n7'].includes(n.id));
    const edges = input().edges.filter((e) => e.from !== 'n3').map((e) => (e.id === 'e3' ? { ...e, to: 'n4' } : e)).filter((e) => e.id !== 'e2');
    const saved = svc.update(c.id, input({ nodes, edges }));
    expect(Object.keys(saved.nodeLogic)).toEqual(['n2']);
  });

  it('validate reports an incomplete canvas instead of failing', () => {
    const v = svc.validate({ ...input(), itemName: '', binding: { impactedObjectType: 'Not a type!' } });
    expect(v.ok).toBe(false);
    expect(v.issues.map((i) => i.code)).toEqual(expect.arrayContaining(['ITEM_NAME', 'BINDING']));
    // Required: SCO creates every issue with an impacted object.
    expect(svc.validate({ ...input(), binding: { impactedObjectType: '' } }).issues.find((i) => i.code === 'BINDING')!.message).toContain('Choose the impacted object type');
    expect(svc.validate({ nodes: 'nope' }).issues[0]!.code).toBe('SCHEMA');
  });

  it('stores the Workbench AI\'s "how the answer is decided" on the draft under review, else the confirmed logic', () => {
    const c = svc.create(input());
    expect(() => svc.setDecisionSummary(c.id, 'n2', 'x')).toThrow(NotFoundError);
    svc.repo.setLogic(c.id, earlyArrivalLogic());
    svc.setDecisionSummary(c.id, 'n2', '  Yes when another shipment\n arrives today. ');
    expect(svc.record(c.id).logic['n2']!.decisionSummary).toBe('Yes when another shipment arrives today.');
    svc.repo.setDrafts(c.id, { n2: { ...earlyArrivalLogic().n2!, confirmedAt: '' } });
    svc.setDecisionSummary(c.id, 'n2', 'Draft summary.');
    expect(svc.record(c.id).drafts['n2']!.decisionSummary).toBe('Draft summary.');
    expect(svc.record(c.id).logic['n2']!.decisionSummary).toBe('Yes when another shipment arrives today.');
    expect(() => svc.setDecisionSummary(c.id, 'n2', '   ')).toThrow(ValidationError);
    expect(() => svc.setDecisionSummary(c.id, 'n2', 'x'.repeat(601))).toThrow(/600 characters/);
  });

  it('stores the Workbench AI\'s summaries of the rows query and of each named output; an edited rows SQL drops the old one', async () => {
    const c = svc.create(input());
    const logic = earlyArrivalLogic();
    svc.repo.setLogic(c.id, logic);
    const withOutput = svc.addOutput(c.id, 'n2', { name: 'earliestOther', type: 'string', orderBy: [{ column: 'estimatedTimeOfArrival', dir: 'asc' }], summary: 'The other shipment due &lt;soonest&gt; today.' });
    expect(withOutput.nodeLogic.n2!.outputs![0]!.summary).toBe('The other shipment due <soonest> today.');
    const set = svc.setSummaries(c.id, 'n2', { rows: 'The other shipments due today, soonest first.', outputs: { earliestOther: 'The one due first.' } });
    expect(set.nodeLogic.n2!.rowsSummary).toBe('The other shipments due today, soonest first.');
    expect(set.nodeLogic.n2!.outputs![0]!.summary).toBe('The one due first.');
    expect(() => svc.setSummaries(c.id, 'n2', { outputs: { nope: 'x' } })).toThrow(/no output named nope/);
    // Re-adding the same output keeps its summary; the deployed comparison ignores summaries.
    expect(svc.addOutput(c.id, 'n2', { name: 'earliestOther', type: 'string', orderBy: [{ column: 'estimatedTimeOfArrival', dir: 'asc' }] }).nodeLogic.n2!.outputs![0]!.summary).toBe('The one due first.');
    const edited = await svc.setEvidence(c.id, 'n2', 'SELECT TOP 5 uid FROM SC_Data.SupplyShipment WHERE uid <> :impacted_uid');
    expect(edited.nodeLogic.n2!.rowsSummary).toBeUndefined();
  });

  it('the SQL used by a decision can be edited by hand (a draft to test again) and reset to the generated one', () => {
    const c = svc.create(input());
    expect(() => svc.setAnswers(c.id, 'n3', ['SELECT 1 AS answer'])).toThrow(NotFoundError);
    const tested = { ...earlyArrivalLogic().n3!, decisionSummary: 'The shipment value, compared with the branches.' };
    svc.repo.setLogic(c.id, { ...earlyArrivalLogic(), n3: tested });
    const original = tested.query.shape === 'compound' ? '' : tested.query.answer;
    const mine = 'SELECT shippingCost * 2 AS answer FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid';
    const before = svc.get(c.id).nodeStatus.n3!.status;

    const edited = svc.setAnswers(c.id, 'n3', [mine]);
    const draft = edited.drafts.n3!;
    expect(draft.query).toEqual(expect.objectContaining({ answer: mine }));
    expect(draft).toEqual(expect.objectContaining({ answersEdited: true, answersDerived: [original], confirmedAt: '' }));
    expect(draft.source.by).toBe('manual');
    expect(draft.preview).toBeUndefined(); // it has to be tested again
    expect(draft.decisionSummary).toBeUndefined(); // it explained the other SQL
    expect(edited.nodeStatus.n3!.hasDraft).toBe(true);
    // The tested logic is untouched until the edit is tested.
    expect(edited.nodeLogic.n3!.query).toEqual(tested.query);

    // Editing again keeps the generated SQL to reset to; Reset back to the tested SQL drops the draft.
    expect(svc.setAnswers(c.id, 'n3', ['SELECT 1 AS answer']).drafts.n3!.answersDerived).toEqual([original]);
    const reset = svc.setAnswers(c.id, 'n3', null);
    expect(reset.drafts.n3).toBeUndefined();
    expect(reset.nodeStatus.n3!.status).toBe(before);

    // Checked like stored SQL: one read-only SELECT, known parameters, one per clause.
    expect(() => svc.setAnswers(c.id, 'n3', ['DELETE FROM SC_Data.SupplyShipment'])).toThrow(ValidationError);
    expect(() => svc.setAnswers(c.id, 'n3', ['SELECT 1 AS answer WHERE :nope = 1'])).toThrow(/Unknown parameter/);
    expect(() => svc.setAnswers(c.id, 'n3', ['SELECT 1 AS answer', 'SELECT 2 AS answer'])).toThrow(/one SQL statement/);
  });

  describe('confirm (sco_save_node_logic)', () => {
    const draft = (over: Partial<NodeLogic> = {}): NodeLogic => ({
      ...earlyArrivalLogic().n3!,
      confirmedAt: '',
      preview: { record: 'SS-1', asOf: '2026-10-15 09:30:00', value: '2500', edge: '1000-5000', ms: 2, at: '2026-10-15T09:30:00Z' },
      ...over,
    });

    it('needs SQL; a draft never run (edited by hand) is run on confirm, and that run is its test', async () => {
      const c = svc.create(input());
      await expect(svc.confirm(c.id, 'n3')).rejects.toThrow(NotFoundError);
      svc.repo.setDrafts(c.id, { n3: draft({ preview: undefined }) });
      // Never confirmed without a run behind it: the run happens here, and is recorded.
      const ok = await svc.confirm(c.id, 'n3');
      expect(ok.nodeStatus.n3!.status).toBe('confirmed');
      expect(ok.nodeLogic.n3!.preview).toBeTruthy();
      expect(ok.nodeLogic.n3!.preview!.record).toBeTruthy();
      expect(ok.drafts.n3).toBeUndefined();
    });

    it('a fixed date must be accepted; a very slow query can never be', async () => {
      const c = svc.create(input());
      svc.repo.setDrafts(c.id, { n3: draft({ flags: [{ code: 'FIXED_DATE', detail: 'The query mentions 2026-10-14' }] }) });
      await expect(svc.confirm(c.id, 'n3')).rejects.toThrow(ValidationError);
      const ok = await svc.confirm(c.id, 'n3', { acceptFlags: ['FIXED_DATE'] });
      expect(ok.nodeStatus.n3!.status).toBe('confirmed');
      expect(ok.nodeLogic.n3!.flags![0]!.acceptedAt).toBeTruthy();
      expect(ok.drafts.n3).toBeUndefined();

      svc.repo.setDrafts(c.id, { n3: draft({ flags: [{ code: 'VERY_SLOW', detail: '6000 ms' }] }) });
      await expect(svc.confirm(c.id, 'n3', { acceptFlags: ['VERY_SLOW'] })).rejects.toThrow(/6000 ms/);
    });

    it('Test records the run it tested — record, time and value — instead of the preview from generation', async () => {
      const c = svc.create(input());
      svc.repo.setDrafts(c.id, { n3: draft({ flags: [{ code: 'SLOW', detail: 'The query took 1800 ms; every analysis will run it.' }] }) });
      const ok = await svc.confirm(c.id, 'n3', { testedOn: { record: 'SS-7', asOf: '2026-10-20T08:15' } });
      const tested = ok.nodeLogic.n3!;
      expect(tested.preview).toEqual(expect.objectContaining({ record: 'SS-7', asOf: '2026-10-20 08:15:00', value: '1' }));
      // Timing is recomputed from this run (1 ms here): the old SLOW flag is gone.
      expect((tested.flags ?? []).map((f) => f.code)).not.toContain('SLOW');
      expect(ok.nodeStatus.n3!.status).toBe('confirmed');
    });

    it('a node tested with no data, tested again on a real record: "no data" and its NO_DATA flag are gone', async () => {
      const c = svc.create(input());
      svc.repo.setDrafts(c.id, { n3: draft({ preview: { record: 'WBEXAMPLE-SupplyShipment', asOf: '2026-10-15 09:30:00', value: '', edge: 'undetermined', ms: 1, at: '2026-10-15T09:30:00Z', noData: true }, flags: [{ code: 'NO_DATA', detail: 'no records yet' }] }) });
      const noData = await svc.confirm(c.id, 'n3', { acceptFlags: ['NO_DATA'] });
      expect(noData.nodeStatus.n3).toEqual(expect.objectContaining({ status: 'confirmed', noData: true }));
      // Records now exist: Test on one records that run.
      const real = await svc.confirm(c.id, 'n3', { testedOn: { record: 'SS-1' } });
      expect(real.nodeLogic.n3!.preview).toEqual(expect.objectContaining({ record: 'SS-1', value: '1' }));
      expect(real.nodeLogic.n3!.preview!.noData).toBeUndefined();
      expect((real.nodeLogic.n3!.flags ?? []).map((f) => f.code)).not.toContain('NO_DATA');
      expect(real.nodeStatus.n3).toEqual(expect.objectContaining({ status: 'confirmed' }));
      expect(real.nodeStatus.n3!.noData).toBeFalsy();
    });

    it('re-validates the variable name and the SQL', async () => {
      const c = svc.create(input());
      svc.repo.setDrafts(c.id, { n3: draft() });
      await expect(svc.confirm(c.id, 'n3', { variableName: 'context' })).rejects.toThrow(/system already uses/);
      svc.repo.setDrafts(c.id, { n3: draft({ query: { shape: 'scalar', answer: 'DELETE FROM SC_Data.SupplyShipment' } }) });
      await expect(svc.confirm(c.id, 'n3')).rejects.toThrow(/read data|SELECT/);
    });

    it(':issue_ and :impacted_ parameters must name real fields', async () => {
      const c = svc.create(input());
      const scalar = (answer: string) => draft({ query: { shape: 'scalar', answer } });
      svc.repo.setDrafts(c.id, { n3: scalar('SELECT :impacted_shippingCost AS answer') });
      await expect(svc.confirm(c.id, 'n3')).resolves.toBeTruthy();
      svc.repo.setDrafts(c.id, { n3: scalar('SELECT :impacted_shippingcost AS answer') }); // $property is case-sensitive
      await expect(svc.confirm(c.id, 'n3')).rejects.toThrow(/:impacted_shippingcost, which is not a field of the SupplyShipment/);
      svc.repo.setDrafts(c.id, { n3: scalar('SELECT CASE WHEN :issue_bogus = :issue_uid THEN 1 ELSE 2 END AS answer') });
      await expect(svc.confirm(c.id, 'n3')).rejects.toThrow(/:issue_bogus, which is not a field of the issue/);
    });

    it('a concurrent change: other nodes’ writes are kept; a change to this node is a 409', async () => {
      let during: (() => void) | null = null;
      const iris = fakeIris();
      const query = iris.atelier.query.bind(iris.atelier);
      (iris.atelier as { query: unknown }).query = async (sql: string, p?: unknown[]) => {
        if (/CompiledProperty/.test(sql) && during) {
          const f = during;
          during = null;
          f();
        }
        return query(sql, p);
      };
      const s2 = new ProcessService({ iris, db: openDatabase(':memory:'), runner });
      const c = s2.create(input());
      const n2Draft: NodeLogic = { ...earlyArrivalLogic().n2!, confirmedAt: '', preview: { record: 'SS-1', asOf: '2026-10-15 09:30:00', value: 'yes', edge: 'Yes', ms: 1, at: 'x' } };
      const marked = (over: Partial<NodeLogic> = {}) => draft({ query: { shape: 'scalar', answer: 'SELECT :impacted_shippingCost AS answer' }, ...over });

      // Another node's draft saved while n3 is being confirmed survives.
      s2.repo.setDrafts(c.id, { n3: marked() });
      during = () => s2.repo.setDrafts(c.id, { ...s2.record(c.id).drafts, n2: n2Draft });
      const ok = await s2.confirm(c.id, 'n3');
      expect(ok.nodeLogic.n3).toBeTruthy();
      expect(Object.keys(s2.record(c.id).drafts)).toEqual(['n2']);

      // n3's own wording changed meanwhile: the confirmation no longer holds.
      s2.repo.setDrafts(c.id, { ...s2.record(c.id).drafts, n3: marked() });
      during = () => s2.update(c.id, input({ nodes: input().nodes.map((n) => (n.id === 'n3' ? { ...n, text: 'The shipment cost is' } : n)) }));
      await expect(s2.confirm(c.id, 'n3')).rejects.toThrow(ConflictError);
    });

    it('without a draft (Re-test): runs again and records that run, even when the answer differs — the data changes over time', async () => {
      const c = svc.create(input());
      svc.repo.setDrafts(c.id, { n2: { ...earlyArrivalLogic().n2!, confirmedAt: '', preview: { record: 'SS-1', asOf: '2026-10-15 09:30:00', value: 'yes', edge: 'Yes', ms: 1, at: 'x' } } });
      await svc.confirm(c.id, 'n2');
      const stored = svc.record(c.id).logic.n2!;
      // The answer it was tested with was "no"; the data now gives "yes": that is not an error.
      svc.repo.setLogic(c.id, { ...svc.record(c.id).logic, n2: { ...stored, preview: { ...stored.preview!, value: 'no' } } });
      const again = await svc.confirm(c.id, 'n2', { testedOn: { record: 'SS-1', asOf: '2026-10-21T09:00' } });
      expect(again.nodeStatus.n2!.status).toBe('confirmed');
      expect(again.nodeLogic.n2!.preview).toEqual(expect.objectContaining({ record: 'SS-1', asOf: '2026-10-21 09:00:00', value: 'yes' }));
      // With no record or time given, it runs on the record it was tested on, at SCO's now.
      const plain = await svc.confirm(c.id, 'n2');
      expect(plain.nodeLogic.n2!.preview).toEqual(expect.objectContaining({ record: 'SS-1', asOf: '2026-10-15 09:30:00' }));
    });
  });

  describe('where the preview record and time come from', () => {
    it('the newest issue (and whether it is a Test-tab issue), the user’s choice, or the last preview', async () => {
      const iris = (issue: string | null): IrisServices =>
        ({
          atelier: {
            query: async (sql: string) => {
              if (/CompiledClass WHERE Name = \?/.test(sql)) return [{ Name: 'SC.Data.SupplyShipment', SqlSchemaName: 'SC_Data', SqlTableName: 'SupplyShipment' }];
              if (/impactedObjectId AS id, i\.uid AS issue/.test(sql)) return issue ? [{ id: 'SS-1', issue }] : [];
              if (/SELECT TOP 1 uid FROM SC_Data\.SupplyShipment ORDER BY uid/.test(sql)) return [{ uid: 'SS-0' }];
              if (/COUNT\(\*\) AS n FROM SC_Data\.SupplyShipment WHERE uid = \?/.test(sql)) return [{ n: 1 }];
              return [];
            },
          },
        }) as unknown as IrisServices;
      const at = async (issue: string | null, ...args: Parameters<ProcessService['previewTarget']> extends [unknown, ...infer R] ? R : never) => {
        const s2 = new ProcessService({ iris: iris(issue), db: openDatabase(':memory:'), runner });
        const c = s2.create(input());
        return (await s2.previewTarget(s2.record(c.id), ...args)).info;
      };
      expect((await at('ISSUE-1008')).note).toBe(
        "Ran on SupplyShipment SS-1: the impacted record of issue ISSUE-1008, the newest SupplyShipment issue. Using 2026-10-15 09:30:00 as the reference time for this decision test: SCO's current time.",
      );
      expect(await at('WBTEST-4-ABC')).toEqual(expect.objectContaining({ recordSource: 'newest-issue', issueUid: 'WBTEST-4-ABC', testIssue: true }));
      expect((await at('WBTEST-4-ABC')).note).toContain('issue WBTEST-4-ABC (a Test-tab issue)');
      expect((await at(null)).note).toBe("Ran on SupplyShipment SS-0: the first SupplyShipment by uid, because there is no SupplyShipment issue yet. Using 2026-10-15 09:30:00 as the reference time for this decision test: SCO's current time.");
      expect((await at('ISSUE-1', 'SS-7', '2026-10-01T08:00')).note).toBe('Ran on SupplyShipment SS-7, the record you chose. Using 2026-10-01 08:00:00 as the reference time for this decision test: the time you chose.');
      expect((await at('ISSUE-1', undefined, undefined, { record: 'SS-9' })).recordSource).toBe('last-preview');
      // A stand-in stored from a no-data preview is never reused as "the last preview".
      expect((await at('ISSUE-1', undefined, undefined, { record: 'WBEXAMPLE-SupplyShipment' })).recordSource).toBe('newest-issue');
      expect((await at('ISSUE-1', undefined, undefined, { record: 'SS-9', asOf: '2026-10-02 07:00:00' })).note).toContain('Using 2026-10-02 07:00:00 as the reference time for this decision test: the time it was last tested at.');
    });
  });

  describe('an empty bound table (stand-ins)', () => {
    const emptyIris = (): IrisServices =>
      ({
        atelier: {
          query: async (sql: string) => {
            if (/CompiledClass WHERE Name = \?/.test(sql)) return [{ Name: 'SC.Data.SupplyShipment', SqlSchemaName: 'SC_Data', SqlTableName: 'SupplyShipment' }];
            if (/CompiledProperty/.test(sql)) return [{ Name: 'uid', Type: '%String' }];
            return []; // no issue, no record
          },
        },
      }) as unknown as IrisServices;

    it('previews on a stand-in record instead of refusing, and a typed uid must exist', async () => {
      const empty = new ProcessService({ iris: emptyIris(), db: openDatabase(':memory:'), runner });
      const c = empty.create(input());
      expect(await empty.previewTarget(empty.record(c.id))).toEqual({
        record: 'WBEXAMPLE-SupplyShipment',
        asOf: '2026-10-15 09:30:00',
        info: {
          recordSource: 'stand-in',
          asOfSource: 'sco-now',
          note: "Ran on the stand-in WBEXAMPLE-SupplyShipment: SupplyShipment has no records in SCO yet. Using 2026-10-15 09:30:00 as the reference time for this decision test: SCO's current time.",
        },
      });
      await expect(empty.previewTarget(empty.record(c.id), 'SS-404')).rejects.toThrow(/There is no SupplyShipment with uid SS-404/);
      // A stand-in typed back (e.g. a stored preview) is never looked up as a real record.
      expect((await empty.previewTarget(empty.record(c.id), 'WBEXAMPLE-SupplyShipment')).record).toBe('WBEXAMPLE-SupplyShipment');
    });

    it('a NO_DATA draft cannot be confirmed until the flag is accepted', async () => {
      const c = svc.create(input());
      const flagged: NodeLogic = {
        ...earlyArrivalLogic().n3!,
        confirmedAt: '',
        flags: [{ code: 'NO_DATA', detail: 'SupplyShipment has no records in SCO yet' }],
        preview: { record: 'WBEXAMPLE-SupplyShipment', asOf: '2026-10-15 09:30:00', value: '', edge: 'nodata', ms: 1, at: 'x', noData: true },
      };
      svc.repo.setDrafts(c.id, { n3: flagged });
      await expect(svc.confirm(c.id, 'n3')).rejects.toThrow(/has no records in SCO yet/);
      const ok = await svc.confirm(c.id, 'n3', { acceptFlags: ['NO_DATA'] });
      expect(ok.nodeStatus.n3).toEqual(expect.objectContaining({ status: 'confirmed', noData: true }));
    });

    it('once records exist, re-confirming previews on a real record and drops the no-data mark', async () => {
      const c = svc.create(input());
      svc.repo.setDrafts(c.id, {
        n2: {
          ...earlyArrivalLogic().n2!,
          confirmedAt: '',
          flags: [{ code: 'NO_DATA', detail: 'no records' }],
          preview: { record: 'WBEXAMPLE-SupplyShipment', asOf: '2026-10-15 09:30:00', value: 'no', edge: 'nodata', ms: 1, at: 'x', noData: true },
        },
      });
      await svc.confirm(c.id, 'n2', { acceptFlags: ['NO_DATA'] });
      // The fake SCO has a record (SS-1) and the answer query says 1 → yes, unlike the stored "no".
      const again = await svc.confirm(c.id, 'n2');
      const stored = svc.record(again.id).logic.n2!;
      expect(stored.preview).toEqual(expect.objectContaining({ record: 'SS-1', value: 'yes' }));
      expect(stored.preview!.noData).toBeUndefined();
      expect((stored.flags ?? []).map((f) => f.code)).not.toContain('NO_DATA');
      expect(again.nodeStatus.n2).toEqual(expect.objectContaining({ status: 'confirmed' }));
      expect(again.nodeStatus.n2!.noData).toBeUndefined();
    });
  });

  it('a deployed case whose draft differs from its revision is "modified"', () => {
    const c = svc.create(input());
    const rec = svc.record(c.id);
    svc.repo.addRevision({
      caseId: c.id, rev: 1, definition: rec.definition, logic: rec.logic, specJson: '{}', bplSource: '', sourceSha: 'x',
      systemVersion: 1, poolSize: 2, sqlGenerator: 'mock', deployedAt: 'now',
    });
    svc.repo.setState(c.id, 'deployed', { currentRev: 1, everDeployed: true });
    expect(svc.get(c.id).state).toBe('deployed');
    svc.update(c.id, input({ description: 'only the description' }));
    expect(svc.get(c.id).state).toBe('deployed');
    svc.update(c.id, input({ nodes: input().nodes.map((n) => (n.id === 'n6' ? { ...n, text: 'Route to dock B' } : n)) }));
    expect(svc.get(c.id).state).toBe('modified');
  });

  it('takes the preview’s As-of time as SCO local wall-clock time, never converting it', () => {
    expect(normalizeAsOf('2026-10-15T09:30')).toBe('2026-10-15 09:30:00');
    expect(normalizeAsOf(' 2026-10-15 09:30:45 ')).toBe('2026-10-15 09:30:45');
    expect(normalizeAsOf('2026-10-15T09:30:45.123')).toBe('2026-10-15 09:30:45');
    expect(() => normalizeAsOf('tomorrow')).toThrow(ValidationError);
    expect(() => normalizeAsOf('2026-10-15 09:30 and more')).toThrow(/not a date and time/);
    // A browser's UTC instant is refused: 16:00 local typed as 20:00Z must not bind 20:00.
    expect(() => normalizeAsOf('2026-10-15T20:00:00.000Z')).toThrow(/has a time zone/);
    expect(() => normalizeAsOf('2026-10-15T16:00:00-04:00')).toThrow(/has a time zone/);
    expect(() => normalizeAsOf('2026-10-15T16:00+0200')).toThrow(/has a time zone/);
  });
});

describe('a regenerated decision keeps its words', () => {
  const prev = { ...earlyArrivalLogic().n2!, interpretation: 'n2 checks for other inbound shipments due today', question: 'Which other shipments are due today?' };

  it('the interpretation given wins; else the previous one for the same question; else the question — never empty', () => {
    expect(interpretationFor({ question: 'Which other shipments are due today?', interpretation: ' New words ' }, prev)).toBe('New words');
    expect(interpretationFor({ question: 'Which other shipments are due today? ' }, prev)).toBe('n2 checks for other inbound shipments due today');
    expect(interpretationFor({ question: 'What is the total quantity shipped?', interpretation: '  ' }, prev)).toBe('What is the total quantity shipped?');
    expect(interpretationFor({ question: 'What is the total quantity shipped?' }, undefined)).toBe('What is the total quantity shipped?');
  });

  it('renaming a tested decision’s variable renames the draft waiting for its test too', () => {
    const svc = new ProcessService({ iris: fakeIris(), db: openDatabase(':memory:'), runner });
    const c = svc.create(input());
    svc.repo.setLogic(c.id, earlyArrivalLogic(), { n3: { ...earlyArrivalLogic().n3!, confirmedAt: '' } });
    const after = svc.patchLogic(c.id, 'n3', { variableName: 'totalQuantity' });
    expect(after.nodeLogic.n3!.variableName).toBe('totalQuantity');
    expect(after.drafts.n3!.variableName).toBe('totalQuantity');
    expect(after.drafts.n3!.confirmedAt).toBe(''); // still a draft to test
  });
});

describe('editing the evidence SQL', () => {
  let svc: ProcessService;
  let prepared: string[];
  beforeEach(() => {
    prepared = [];
    const r: SqlRunner = {
      ...runner,
      async prepareError(sql: string) {
        prepared.push(sql);
        return /nosuchcolumn/i.test(sql) ? "Field 'NOSUCHCOLUMN' not found" : null;
      },
    };
    svc = new ProcessService({ iris: fakeIris(), db: openDatabase(':memory:'), runner: r });
  });

  const withN2 = () => {
    const c = svc.create(input());
    svc.repo.setLogic(c.id, earlyArrivalLogic());
    return c.id;
  };

  it('replaces the evidence of the confirmed logic, keeps the derived one for Reset, and stays confirmed', async () => {
    const id = withN2();
    const derived = svc.record(id).logic.n2!.evidence!;
    const statusBefore = svc.get(id).nodeStatus.n2!.status;
    const edited = 'SELECT TOP 10 s.uid, s.status FROM SC_Data.SupplyShipment s WHERE s.supplierId = (SELECT supplierId FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid)';
    const c = await svc.setEvidence(id, 'n2', edited);
    expect(c.nodeLogic.n2!.evidence).toBe(edited);
    expect(c.nodeLogic.n2!.evidenceEdited).toBe(true);
    expect(c.nodeLogic.n2!.evidenceDerived).toBe(derived);
    expect(c.nodeStatus.n2!.status).toBe(statusBefore); // evidence never decides a branch
    expect(prepared.at(-1)).toContain('uid = ?');
    // A second edit keeps the original derived SQL; Reset restores it.
    await svc.setEvidence(id, 'n2', 'SELECT TOP 5 uid FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid');
    const reset = await svc.setEvidence(id, 'n2', null);
    expect(reset.nodeLogic.n2!.evidence).toBe(derived);
    expect(reset.nodeLogic.n2!.evidenceEdited).toBeUndefined();
    expect(reset.nodeLogic.n2!.evidenceDerived).toBeUndefined();
  });

  it.each([
    ['DELETE FROM SC_Data.SupplyShipment', /evidence SQL/],
    ['SELECT uid FROM Ens.MessageHeader', /evidence SQL/],
    ['SELECT uid FROM SC_Data.SupplyShipment WHERE uid = :node_n3', /not on the path|does not always run before/],
    ['SELECT uid FROM SC_Data.SupplyShipment WHERE uid = :record_uid', /record/],
    ['SELECT uid FROM SC_Data.SupplyShipment WHERE uid = :impacted_bogus', /not a field/],
    ['SELECT nosuchcolumn FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid', /does not prepare in SCO/],
    ['   ', /empty/],
  ])('refuses %j', async (sql, why) => {
    const id = withN2();
    const before = svc.record(id).logic.n2!.evidence;
    await expect(svc.setEvidence(id, 'n2', sql)).rejects.toThrow(why);
    expect(svc.record(id).logic.n2!.evidence).toBe(before);
  });

  it('a draft is edited in place, and a node with no SQL is a 404', async () => {
    const c = svc.create(input());
    await expect(svc.setEvidence(c.id, 'n2', 'SELECT 1 AS x')).rejects.toThrow(NotFoundError);
    svc.repo.setDrafts(c.id, { n2: { ...earlyArrivalLogic().n2!, confirmedAt: '' } });
    const out = await svc.setEvidence(c.id, 'n2', 'SELECT TOP 3 uid FROM SC_Data.SupplyShipment WHERE uid <> :impacted_uid');
    expect(out.drafts.n2!.evidenceEdited).toBe(true);
    expect(out.nodeLogic.n2).toBeUndefined();
  });
});

describe('versions: listing and switching the editor to one', () => {
  let svc: ProcessService;
  beforeEach(() => {
    svc = new ProcessService({ iris: fakeIris(), db: openDatabase(':memory:'), runner });
  });

  /** v1 = the base tree; v2 = n6's text changed and a node added. */
  const deployTwo = () => {
    const c = svc.create(input());
    const v1 = svc.record(c.id);
    const rev = (n: number, def: typeof v1.definition) =>
      svc.repo.addRevision({ caseId: c.id, rev: n, definition: def, logic: v1.logic, specJson: '{}', bplSource: '', sourceSha: 'x', systemVersion: 2, poolSize: 2, sqlGenerator: 'mock', deployedAt: `2026-10-1${n}T10:00:00Z` });
    rev(1, v1.definition);
    const v2 = svc.update(c.id, input({ nextNodeSeq: 9, nodes: [...input().nodes.map((n) => (n.id === 'n6' ? { ...n, text: 'Route to dock B' } : n))] }));
    rev(2, svc.record(v2.id).definition);
    svc.repo.setState(c.id, 'deployed', { currentRev: 2, everDeployed: true });
    return c.id;
  };

  it('lists every version newest first, marks the running one, and says which one the draft is', () => {
    const id = deployTwo();
    const c = svc.get(id);
    expect(c.versions.map((v) => [v.rev, v.current])).toEqual([[2, true], [1, false]]);
    expect(c.draftVersion).toBe(2);
    const v2nodes = svc.record(id).definition.nodes;
    svc.update(id, input({ nextNodeSeq: 10, nodes: v2nodes, description: 'only a description' }));
    expect(svc.get(id).draftVersion).toBe(2); // neither a description nor the id counter is part of a version
    svc.update(id, input({ nextNodeSeq: 10, nodes: v2nodes.map((n) => (n.id === 'n7' ? { ...n, text: 'Something else' } : n)) }));
    expect(svc.get(id).draftVersion).toBeNull();
  });

  it('switching to v1 makes it the draft (modified: SCO still runs v2) without ever reusing node ids', () => {
    const id = deployTwo();
    svc.repo.setDrafts(id, { n2: { ...earlyArrivalLogic().n2!, confirmedAt: '' } });
    const c = svc.restoreVersion(id, 1);
    expect(c.definition.nodes.find((n) => n.id === 'n6')!.text).toBe('Route to alternate warehouse dock');
    expect(c.definition.nextNodeSeq).toBe(9); // v1 had 8; the counter never goes back
    expect(c.drafts).toEqual({});
    expect(c.draftVersion).toBe(1);
    expect(c.state).toBe('modified');
    expect(c.currentRev).toBe(2);
    expect(svc.restoreVersion(id, 2).state).toBe('deployed');
  });

  it('refuses an unknown version, a stale editor and a deploy in progress', () => {
    const id = deployTwo();
    expect(() => svc.restoreVersion(id, 7)).toThrow(/has no version v7/);
    expect(() => svc.restoreVersion(id, 1, '2000-01-01T00:00:00.000Z')).toThrow(ConflictError);
    svc.repo.setState(id, 'deploying');
    expect(() => svc.restoreVersion(id, 1)).toThrow(/deploy is in progress/);
  });
});
