import { describe, it, expect, vi } from 'vitest';
import { askDataQuestion, checkRanSql, columnNames, readDataAnswer, renderDataQuestion, CELL_MAX } from '../../src/ai-assistant/data-query.js';
import type { SqlQuerier } from '../../src/iris/schema-ops.js';

const configured: SqlQuerier = { query: async <R>() => [{ vendor: 'azure', enabled: 1 }] as R[] };
const notConfigured: SqlQuerier = { query: async <R>() => [] as R[] };

function envelope(outputs: unknown[], answer = 'There are 2.') {
  return JSON.stringify({ response: { assistant_answer: answer, details: [{ subquestion: 'q', tool_outputs: outputs }] }, spans: [] });
}
const output = (over: Record<string, unknown> = {}) => ({
  tool_name: 'query_data',
  question: 'How many shipments are late, by supplier?',
  sql: 'SELECT supplierId, COUNT(*) AS late FROM sc_data.supplyshipment WHERE status = \'Shipped\' GROUP BY supplierId;\n',
  sql_summary: 'Counts the shipped shipments for each supplier.',
  data: '[{"0":"SUP-0001","1":3},{"0":"SUP-0002","1":5}]',
  data_summary: 'SUP-0002 has the most late shipments (5).',
  total_num_of_rows: 2,
  returned_num_of_rows: 2,
  clarification: '',
  ...over,
});

describe('renderDataQuestion', () => {
  it('is the refined question plus the fixed read-only rules, on one line each', () => {
    expect(renderDataQuestion({ question: 'How many\nshipments are late?' }).split('\n')).toEqual([
      'How many shipments are late?',
      'Look it up in the Supply Chain Orchestrator data with one read-only SQL query, and run it.',
      'Use GETDATE() for the current date and time.',
      'Do not create, change or delete anything.',
    ]);
    expect(() => renderDataQuestion({ question: '   ' })).toThrow(/empty/);
  });
});

describe('readDataAnswer', () => {
  it('names the positional cells after the select list, and keeps both summaries', () => {
    const r = readDataAnswer(envelope([output()]));
    expect(r.answer).toBe('There are 2.');
    expect(r.clarification).toBeNull();
    expect(r.results).toHaveLength(1);
    const q = r.results[0]!;
    expect(q.sql).toBe("SELECT supplierId, COUNT(*) AS late FROM sc_data.supplyshipment WHERE status = 'Shipped' GROUP BY supplierId");
    expect(q.columns).toEqual(['supplierId', 'late']);
    expect(q.rows).toEqual([
      { supplierId: 'SUP-0001', late: 3 },
      { supplierId: 'SUP-0002', late: 5 },
    ]);
    expect(q.sqlSummary).toBe('Counts the shipped shipments for each supplier.');
    expect(q.dataSummary).toBe('SUP-0002 has the most late shipments (5).');
    expect(q.check).toEqual({ readOnly: true, schemasAllowed: true });
  });

  it('every query the assistant ran is returned; a failed one is not', () => {
    const r = readDataAnswer(envelope([output(), output({ sql: 'SELECT COUNT(*) AS n FROM sc_data.supplier', data: '[{"0":10}]' }), output({ data_summary: '' })]));
    expect(r.results.map((x) => x.columns)).toEqual([['supplierId', 'late'], ['n']]);
  });

  it('a clarification asked back is passed on', () => {
    const r = readDataAnswer(envelope([output({ sql: '', data_summary: '', clarification: 'Do you mean shipped or delivered late?' })], 'Could you clarify?'));
    expect(r.results).toEqual([]);
    expect(r.clarification).toBe('Do you mean shipped or delivered late?');
  });

  it('long cells are cut; a SELECT * keeps generic column names', () => {
    const long = 'x'.repeat(CELL_MAX + 50);
    const r = readDataAnswer(envelope([output({ sql: 'SELECT * FROM sc_data.supplier', data: JSON.stringify([{ 0: long, 1: 'b' }]) })]));
    expect(r.results[0]!.columns).toEqual(['column 1', 'column 2']);
    expect(String(r.results[0]!.rows[0]!['column 1'])).toHaveLength(CELL_MAX + 1);
  });

  it('CredsError and Error statuses become typed failures', () => {
    expect(() => readDataAnswer({ response: { Status: 'CredsError', Message: 'x' } })).toThrow(/isn't configured/);
    expect(() => readDataAnswer({ response: { Status: 'Error', Message: 'internal error' } })).toThrow(/internal error/);
    expect(() => readDataAnswer('not json')).toThrow(/not JSON/);
  });
});

describe('checkRanSql (the SQL already ran; this tells the user what it was)', () => {
  it.each([
    ['SELECT uid FROM sc_data.supplier', { readOnly: true, schemasAllowed: true }],
    ['SELECT Name FROM %Dictionary.ClassDefinition', { readOnly: true, schemasAllowed: false }],
    ['DELETE FROM sc_data.supplier', { readOnly: false, schemasAllowed: false }],
  ])('%s', (sql, want) => expect(checkRanSql(sql)).toEqual(expect.objectContaining(want)));

  it('columnNames falls back when the SQL cannot be read', () => {
    expect(columnNames('not sql at all', 2)).toEqual(['column 1', 'column 2']);
  });
});

describe('askDataQuestion', () => {
  it('without credentials: warns, and never calls the assistant', async () => {
    const ask = vi.fn(async () => envelope([output()]));
    const out = await askDataQuestion({ sql: notConfigured, ask }, { question: 'How many shipments are late?' });
    expect(out).toEqual({ configured: false, reason: 'not-configured', message: "The SCO AI Assistant isn't configured. Ask your SCO administrator to upload the Azure OpenAI credentials." });
    expect(ask).not.toHaveBeenCalled();
  });

  it('not installed: says to install the package first (not just the credentials), and never calls the assistant', async () => {
    const ask = vi.fn(async () => envelope([output()]));
    const notInstalled: SqlQuerier = {
      query: async () => {
        throw new Error("SCO query failed: ERROR #5540: SQLCODE: -30 Message: Table 'SC_CORE_AI_DATA.CREDENTIALS' not found");
      },
    };
    const out = await askDataQuestion({ sql: notInstalled, ask }, { question: 'How many shipments are late?' });
    expect(out).toEqual({
      configured: false,
      reason: 'not-installed',
      message: "The SCO AI Assistant isn't installed in SCO. Ask your SCO administrator to install the SCO AI Assistant package (the SCO Community Edition already includes it), then upload its Azure OpenAI credentials.",
    });
    expect(ask).not.toHaveBeenCalled();
  });

  it('with credentials: sends the rendered request and returns the results', async () => {
    const ask = vi.fn(async () => envelope([output()]));
    const out = await askDataQuestion({ sql: configured, ask }, { question: 'How many shipments are late, by supplier?' });
    expect(ask).toHaveBeenCalledWith(renderDataQuestion({ question: 'How many shipments are late, by supplier?' }));
    expect(out).toEqual(expect.objectContaining({ configured: true, ok: true }));
    if (!('ok' in out) || !out.ok) throw new Error('ok expected');
    expect(out.results[0]!.dataSummary).toContain('SUP-0002');
  });

  it('a clarification or no query is not ok, with the reason; CredsError at call time is "not configured"', async () => {
    const clar = await askDataQuestion({ sql: configured, ask: async () => envelope([output({ sql: '', data_summary: '', clarification: 'Which period?' })]) }, { question: 'Late shipments?' });
    expect(clar).toEqual(expect.objectContaining({ ok: false, reason: 'clarification', clarification: 'Which period?' }));
    const none = vi.fn(async () => envelope([]));
    expect(await askDataQuestion({ sql: configured, ask: none }, { question: 'Late shipments?' })).toEqual(expect.objectContaining({ ok: false, reason: 'no-query' }));
    expect(none).toHaveBeenCalledTimes(2); // retried once, then reported
    expect((none.mock.calls[1] as unknown as [string])[0]).toMatch(/Run the query; do not only describe it\.$/);
    const creds = await askDataQuestion({ sql: configured, ask: async () => JSON.stringify({ response: { Status: 'CredsError' } }) }, { question: 'Late shipments?' });
    expect(creds).toEqual(expect.objectContaining({ configured: false }));
  });

  it('an answer that only describes the SQL is asked once more; a clarification is not retried', async () => {
    const replies = [envelope([], 'SELECT supplierId, COUNT(*) …'), envelope([output()])];
    const ask = vi.fn(async () => replies.shift()!);
    const out = await askDataQuestion({ sql: configured, ask }, { question: 'Late shipments by supplier?' });
    expect(out).toEqual(expect.objectContaining({ ok: true }));
    expect(ask).toHaveBeenCalledTimes(2);
    const clar = vi.fn(async () => envelope([output({ sql: '', data_summary: '', clarification: 'Which period?' })]));
    await askDataQuestion({ sql: configured, ask: clar }, { question: 'Late shipments?' });
    expect(clar).toHaveBeenCalledTimes(1);
  });

  it('no rows: the columns still come from the select list', () => {
    const r = readDataAnswer(envelope([output({ data: '[]', total_num_of_rows: 0 })]));
    expect(r.results[0]!.columns).toEqual(['supplierId', 'late']);
    expect(r.results[0]!.rows).toEqual([]);
  });

  it('a timeout or failure is reported, not thrown', async () => {
    const { SqlGenerationError } = await import('../../src/process/sql/generator-port.js');
    const out = await askDataQuestion(
      { sql: configured, ask: async () => { throw new SqlGenerationError('The SCO AI Assistant did not answer within 180 s.', 'timeout'); } },
      { question: 'Late shipments?' },
    );
    expect(out).toEqual(expect.objectContaining({ configured: true, ok: false, reason: 'timeout' }));
  });
});
