import { outputSqlSummary, rowsSqlSummary } from './sql-summaries';
import { sampleLogic } from './testing';
import type { NodeLogic, NodeLogicMap } from '../services/process.models';

const ROW_SET = 'SELECT o.uid, o.committedTimeOfArrival FROM SC_Data.SupplyShipment o WHERE o.uid <> :impacted_uid';
const n8 = (over: Partial<NodeLogic> = {}): NodeLogic =>
  sampleLogic({
    nodeId: 'n8',
    sqlSummary: "Lists the supplier's other undelivered shipments whose committed arrival has passed.",
    query: { shape: 'set', rowSet: ROW_SET, key: 'uid', aggregate: { fn: 'exists' }, orderBy: [{ column: 'committedTimeOfArrival', dir: 'asc' }], answer: 'SELECT 1 AS answer' },
    evidence: 'SELECT TOP 10 wbr.* FROM (…) wbr',
    outputs: [{ name: 'mostOverdueShipmentUid', type: 'string', orderBy: [{ column: 'committedTimeOfArrival', dir: 'asc' }], sql: 'SELECT TOP 1 wbr.uid AS "value" FROM (…) wbr' }],
    ...over,
  });
const n17 = sampleLogic({ nodeId: 'n17', query: { shape: 'scalar', answer: 'SELECT 1 AS answer FROM SC_Data.SupplyShipment WHERE uid = :out_n8_mostOverdueShipmentUid' } });
const all = (l: NodeLogic): NodeLogicMap => ({ n8: l, n17 });

describe('sql summaries (each query the preview runs, in plain words)', () => {
  it("an output: which record of the list, by which order, what it returns, and who uses it — from the list's own meaning", () => {
    const w = outputSqlSummary(n8(), 'mostOverdueShipmentUid', all(n8()))!;
    expect(w.by).toBe('Workbench');
    expect(w.text).toBe(
      "One record of this decision's list (Lists the supplier's other undelivered shipments whose committed arrival has passed): the one with the smallest committedTimeOfArrival (the earliest, for a date), ties broken by uid — it returns that record's uid. Used by n17.",
    );
  });

  it("the Workbench Bot's words for an output win, still saying who uses it", () => {
    const l = n8({ outputs: [{ ...n8().outputs![0]!, summary: 'The most overdue of these shipments: the one whose committed arrival passed first.' }] });
    expect(outputSqlSummary(l, 'mostOverdueShipmentUid', all(l))).toEqual({
      label: 'Which record',
      by: 'Workbench Bot',
      text: 'The most overdue of these shipments: the one whose committed arrival passed first. Used by n17.',
    });
  });

  it('the rows query of a list decision: which records, in which order, and that they never decide the branch', () => {
    const w = rowsSqlSummary(n8(), all(n8()), 'SupplyShipment');
    expect(w.text).toContain("Up to 10 records of this decision's list, the smallest committedTimeOfArrival first");
    expect(w.text).toContain("— Lists the supplier's other undelivered shipments");
    expect(w.text).toContain('they never decide the branch');
  });

  it('rows of a template show this record\'s field; a scalar\'s show the records it was computed from (an aggregate\'s are not this record)', () => {
    const t = sampleLogic({ query: { shape: 'template', field: 'quantity', answer: 'SELECT quantity AS answer FROM SC_Data.ProductInventory WHERE uid = :impacted_uid' } });
    expect(rowsSqlSummary(t, {}, 'ProductInventory').text).toBe('This ProductInventory, with the field it reads: they show why the answer is what it is.');
    const agg = sampleLogic({ query: { shape: 'scalar', answer: 'SELECT CASE WHEN COUNT(*) > 0 THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment' } });
    const w = rowsSqlSummary(agg, {}, 'ProductInventory').text;
    expect(w).toBe('The records the answer is computed from (up to 10), with the values it uses: they show why the answer is what it is.');
    expect(w).not.toContain('this ProductInventory');
  });

  it('rows of an "all/any of" decision name the earlier list and the condition; edited rows say so; the AI\'s words win', () => {
    const n10 = sampleLogic({
      nodeId: 'n10',
      question: 'Do all of those overdue shipments use the same carrier as this shipment?',
      query: { shape: 'composed', over: 'n8', perRecord: 'SELECT 1 AS answer', quantifier: 'all', answer: 'SELECT 1 AS answer' },
    });
    const w = rowsSqlSummary(n10, { n8: n8(), n10 }, 'SupplyShipment');
    expect(w.text).toContain("Up to 10 records of n8's list (Lists the supplier's other undelivered shipments");
    expect(w.text).toContain('each with whether "Do all of those overdue shipments use the same carrier as this shipment?" holds for it');
    expect(rowsSqlSummary({ ...n10, evidenceEdited: true }, {}, 'SupplyShipment').text).toContain('edited by hand');
    expect(rowsSqlSummary({ ...n10, evidenceEdited: true, rowsSummary: 'Each overdue shipment with its carrier.' }, {}, 'SupplyShipment')).toEqual(
      expect.objectContaining({ text: 'Each overdue shipment with its carrier.', by: 'Workbench Bot' }),
    );
  });
});
