import { plainWords } from './plain-words';
import { sampleLogic } from './testing';
import type { NodeLogic, SimpleQuery } from '../services/process.models';

const logic = (query: NodeLogic['query'], over: Partial<NodeLogic> = {}): NodeLogic => sampleLogic({ query, ...over });
const set = (aggregate: Extract<SimpleQuery, { shape: 'set' }>['aggregate']): SimpleQuery => ({
  shape: 'set', rowSet: 'SELECT s.uid FROM SC_Data.SupplyShipment s WHERE s.uid <> :impacted_uid', key: 'uid', aggregate, answer: 'SELECT 1 AS answer WHERE :run_now IS NOT NULL',
});

describe('plainWords', () => {
  it('says how the answer is decided for each set aggregate', () => {
    expect(plainWords(logic(set({ fn: 'exists' })), 'SupplyShipment').decided).toBe('Yes when the list of records has at least one record; otherwise No.');
    expect(plainWords(logic(set({ fn: 'count', op: '>', value: 2 })), 'X').decided).toBe('Yes when the list has more than 2 records; otherwise No.');
    expect(plainWords(logic(set({ fn: 'sum', column: 'quantity', emptyAs: 0 }), { answerType: 'number' }), 'X').decided).toBe(
      'The total of quantity over the list (0 when the list is empty), compared with the branches.',
    );
    expect(plainWords(logic(set({ fn: 'max', column: 'cost' }), { answerType: 'number' }), 'X').decided).toContain('undetermined when the list is empty');
  });

  it('composed quantifiers, templates and scalars in words', () => {
    const composed = (quantifier: Extract<SimpleQuery, { shape: 'composed' }>['quantifier']) =>
      plainWords(logic({ shape: 'composed', over: 'n8', perRecord: 'SELECT 1 AS answer WHERE :record_uid = :impacted_uid', quantifier, answer: 'SELECT 1 AS answer' }), 'X').decided;
    expect(composed('all')).toBe("Yes when every record in n8's list meets the condition; No when one does not; undetermined when the list is empty.");
    expect(composed('any')).toContain('at least one record');
    expect(composed({ count: { op: '>=', value: 3 } })).toContain('at least 3 records');
    expect(plainWords(logic({ shape: 'template', field: 'status', answer: 'SELECT status AS answer' }, { answerType: 'label' }), 'SupplyShipment').decided).toBe(
      'The status of this SupplyShipment, compared with the branches.',
    );
    expect(plainWords(logic({ shape: 'scalar', answer: 'SELECT 1 AS answer' }), 'X').decided).toContain('Yes when the query returns 1');
  });

  it('a compound node lists its clauses with their own summaries; the inputs are named', () => {
    const pw = plainWords(
      logic({
        shape: 'compound',
        combine: '1 AND (2 OR 3)',
        clauses: [
          { text: 'The issue is high severity', query: { shape: 'scalar', answer: 'SELECT CASE WHEN :issue_severity >= 3 THEN 1 ELSE 0 END AS answer' }, summary: 'Checks the severity.' },
          { text: 'The supplier is strategic', query: { shape: 'scalar', answer: 'SELECT 1 AS answer WHERE :impacted_uid IS NOT NULL' } },
          { text: 'More than 2 open orders', query: set({ fn: 'count', op: '>', value: 2 }) },
        ],
      }),
      'SupplyShipment',
    );
    expect(pw.decided).toBe('Combines the 3 clauses below as 1 AND (2 OR 3): Yes when that rule holds; undetermined when a clause it needs is.');
    expect(pw.clauses.map((c) => c.summary)).toEqual(['Checks the severity.', null, null]);
    expect(pw.clauses[2]!.decided).toContain('more than 2 records');
    expect(pw.uses).toEqual(["the issue's severity", "the impacted object's uid", 'reference time (the time of the run)']);
  });

  it('shows the SCO AI Assistant summary when there is one', () => {
    expect(plainWords(logic(set({ fn: 'exists' }), { sqlSummary: 'Lists the other shipments.' }), 'X').sqlSummary).toBe('Lists the other shipments.');
    expect(plainWords(logic(set({ fn: 'exists' })), 'X').sqlSummary).toBeNull();
  });

  it('shows AI text as text: escaped comparison signs read as < and >', () => {
    const pw = plainWords(
      sampleLogic({ sqlSummary: 'Sums the quantity (&gt;= 1 line).', decisionSummary: 'Compares the total with the branches (&lt;500, 500–1000, &gt;1000).' }),
      'SalesOrder',
    );
    expect(pw.sqlSummary).toBe('Sums the quantity (>= 1 line).');
    expect(pw.decided).toBe('Compares the total with the branches (<500, 500–1000, >1000).');
  });
});
