/**
 * The parameters a node's SQL may use (process/node-parameters.ts): the impacted record's
 * fields, the run's clock, the issue's fields, and the answers and outputs of the decisions
 * on every path to the node — each with its type, what it means, how a run sets it, and the
 * SQL behind it. What the editor's parameter list and ":" autocomplete show.
 */
import { describe, it, expect } from 'vitest';
import { friendlyType, nodeParameters } from '../../src/process/node-parameters.js';
import { sampleDefinitionInput, sampleLogic } from '../../src/process/sample-process.js';
import type { ProcessDefinition, NodeLogicMap } from '../../src/process/process-definition.model.js';
import type { SqlQuerier } from '../../src/iris/schema-ops.js';

const q: SqlQuerier = {
  query: (async (sql: string, params?: unknown[]) => {
    if (/CompiledClass WHERE Name = \?/.test(sql)) return [{ Name: 'SC.Data.SupplyShipment', SqlSchemaName: 'SC_Data', SqlTableName: 'SupplyShipment' }];
    if (/CompiledProperty/.test(sql)) {
      return params?.[0] === 'SC.Data.Issue'
        ? [{ Name: 'severity', Type: '%Library.Integer' }, { Name: 'status', Type: '%Library.String' }]
        : [
            { Name: 'uid', Type: '%Library.String' },
            { Name: 'committedTimeOfArrival', Type: '%Library.TimeStamp' },
            { Name: 'supplier', Type: 'SC.Data.Supplier' },
            { Name: '%Concurrency', Type: '%Library.String' },
          ];
    }
    return [];
  }) as SqlQuerier['query'],
};

const def = () => ({ ...sampleDefinitionInput(), id: '1', caseUid: 'c', updatedAt: '' }) as unknown as ProcessDefinition;

describe('the parameters a node can use', () => {
  it('lists the impacted record (uid first), the run clock and the issue, each with type, meaning, how and SQL', async () => {
    const d = def();
    const first = d.nodes.find((n) => n.kind === 'if' || n.kind === 'switch')!;
    const params = await nodeParameters(q, d, {}, first.id);
    expect(params.map((p) => p.marker)).toEqual(['impacted_uid', 'impacted_committedTimeOfArrival', 'impacted_supplier', 'run_now', 'issue_severity', 'issue_status']);
    const eta = params.find((p) => p.marker === 'impacted_committedTimeOfArrival')!;
    expect(eta).toMatchObject({
      source: 'impacted',
      type: 'timestamp',
      irisType: '%Library.TimeStamp',
      meaning: "the impacted SupplyShipment's committedTimeOfArrival",
      sql: 'SELECT committedTimeOfArrival FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid',
    });
    expect(params.find((p) => p.marker === 'impacted_supplier')!.type).toBe('link to SC.Data.Supplier');
    expect(params.find((p) => p.marker === 'run_now')!.how).toContain('reference time you choose');
    expect(params.find((p) => p.marker === 'issue_severity')!.type).toBe('whole number');
  });

  it("adds the answers and outputs of the decisions on every path to the node; one not tested yet is listed, but unavailable", async () => {
    const d = def();
    const logic = sampleLogic(d) as NodeLogicMap;
    // n17 sits under n2, n4 and n8; n8 has a named output.
    const params = await nodeParameters(q, d, logic, 'n17');
    const fromNodes = params.filter((p) => p.source === 'node' || p.source === 'output').map((p) => p.marker);
    expect(fromNodes).toEqual(expect.arrayContaining(['node_n2', 'node_n4', 'node_n8', 'out_n8_mostOverdueShipmentUid']));
    expect(fromNodes).not.toContain('node_n17');
    const n4 = params.find((p) => p.marker === 'node_n4')!;
    expect(n4).toMatchObject({ source: 'node', nodeId: 'n4', type: 'number', sql: (logic.n4!.query as { answer: string }).answer });
    const out = params.find((p) => p.marker === 'out_n8_mostOverdueShipmentUid')!;
    expect(out.sql).toBe(logic.n8!.outputs![0]!.sql);
    expect(out.how).toContain("from n8's rows");
    // Untested: listed, with why it cannot be used yet.
    const untested = await nodeParameters(q, d, {}, 'n17');
    expect(untested.find((p) => p.marker === 'node_n4')!.unavailable).toBe('n4 has no tested SQL yet: test it first.');
  });

  it('types in plain words', () => {
    expect(friendlyType({ name: 'x', type: '%Library.Boolean', isReference: false })).toBe('yes / no (1 or 0)');
    expect(friendlyType({ name: 'x', type: '%Library.Numeric', isReference: false })).toBe('number');
    expect(friendlyType({ name: 'x', type: '%Library.Date', isReference: false })).toBe('date');
    expect(friendlyType({ name: 'x', type: 'SC.Custom.Thing', isReference: false })).toBe('SC.Custom.Thing');
  });
});
