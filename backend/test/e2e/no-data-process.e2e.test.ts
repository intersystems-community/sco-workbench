/**
 * Designing a business process while its bound table is EMPTY (stand-ins.ts), end
 * to end on a live SCO: decisions are generated and previewed on stand-in values
 * (`WBEXAMPLE-MfgOrder`, distinctive numbers for earlier values), the preview
 * reports `nodata` instead of an answer, confirming needs NO_DATA accepted, the
 * plan warns but deploys, and once a record exists the plan asks for real
 * previews, which a re-confirm then records — clearing the no-data mark.
 *
 * Needs an SCO whose SC_Data.MfgOrder table is empty (true of the sample data);
 * the suite checks that first and inserts only WBND-<stamp> rows, which it
 * deletes afterwards. Live IRIS with SCO required; run via: npm run test:e2e
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootApp, jsonOf, type BootedApp } from '../integration/helpers/iris-app.js';
import { uniqueSuffix } from '../integration/helpers/provision.js';
import type { DeployPlan, DeployResult, GenerateResult, ProcessCase } from '../../src/process/api-models.js';
import { getProductionStatus } from '../../src/iris/production-ops.js';

const SUFFIX = uniqueSuffix();
const ITEM = `NoDataE2E${SUFFIX}`;
const P = `WBND-${SUFFIX}`;
const STAND_IN = 'WBEXAMPLE-MfgOrder';

const TREE = {
  itemName: ITEM,
  binding: { impactedObjectType: 'MfgOrder' },
  poolSize: 1,
  sqlGenerator: 'mock',
  nextNodeSeq: 9,
  nodes: [
    { id: 'n1', kind: 'start', text: 'Issue on MfgOrder' },
    { id: 'n2', kind: 'if', text: 'Other unfinished orders exist for the same product' },
    { id: 'n3', kind: 'switch', text: 'The order quantity is' },
    { id: 'n4', kind: 'if', text: 'The quantity is over twice the planned batch of 100' },
    { id: 'n5', kind: 'leaf', text: 'Release the order as planned' },
    { id: 'n6', kind: 'leaf', text: 'Split the order into two batches' },
    { id: 'n7', kind: 'leaf', text: 'Schedule it after the other orders' },
    { id: 'n8', kind: 'leaf', text: 'Release the order in one batch' },
  ],
  edges: [
    { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0 },
    { id: 'e2', from: 'n2', to: 'n7', label: 'Yes', order: 0 },
    { id: 'e3', from: 'n2', to: 'n3', label: 'No', order: 1 },
    { id: 'e4', from: 'n3', to: 'n5', label: '<=200', order: 0 },
    { id: 'e5', from: 'n3', to: 'n4', label: '>200', order: 1 },
    { id: 'e6', from: 'n4', to: 'n6', label: 'Yes', order: 0 },
    { id: 'e7', from: 'n4', to: 'n8', label: 'No', order: 1 },
  ],
};

const OTHER_UNFINISHED =
  'SELECT o.uid, o.plannedEndDate FROM SC_Data.MfgOrder o JOIN SC_Data.MfgOrder t ON t.productId = o.productId WHERE t.uid = :impacted_uid AND o.uid <> :impacted_uid AND o.actualEndDate IS NULL';

describe('designing on an empty bound table: stand-in values, then real previews (live)', () => {
  let app: BootedApp;
  let id = '';

  const api = (path: string, init: RequestInit = {}) =>
    fetch(`${app.base}/api/processes${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) } });
  const post = (path: string, body: unknown) => api(path, { method: 'POST', body: JSON.stringify(body) });
  const generate = async (nodeId: string, body: unknown): Promise<GenerateResult> => {
    const r = await jsonOf<GenerateResult>(await post(`/${id}/nodes/${nodeId}/generate`, body));
    expect(r.ok, `${nodeId}: ${r.error} ${JSON.stringify(r.attempts)}`).toBe(true);
    return r;
  };
  const plan = async () => (await jsonOf<{ plan: DeployPlan }>(await api(`/${id}/plan`))).plan;

  beforeAll(async () => {
    app = bootApp();
    expect(getProductionStatus(app.iris.native).running, 'the SCO production must be running').toBe(true);
    const [n] = await app.iris.atelier.query<{ n: number }>('SELECT COUNT(*) AS n FROM SC_Data.MfgOrder');
    expect(Number(n!.n), 'this suite needs SC_Data.MfgOrder to be empty').toBe(0);
  }, 60_000);

  afterAll(async () => {
    if (!app) return;
    try {
      if (id) await api(`/${id}`, { method: 'DELETE' }).catch(() => undefined);
      await app.iris.atelier.query('DELETE FROM SC_Data.MfgOrder WHERE uid %STARTSWITH ?', [P]).catch(() => undefined);
    } finally {
      await app.close();
    }
  }, 300_000);

  it('generates on stand-ins: parameterised SQL, a NO_DATA flag, and no answer in the preview', async () => {
    const created = await post('', { definition: TREE });
    expect(created.status, await created.clone().text()).toBe(201);
    id = (await jsonOf<{ process: ProcessCase }>(created)).process.id;

    const r = await generate('n2', {
      question: 'Which other manufacturing orders for the same product as this one are not finished yet?',
      shape: 'set',
      columns: ['plannedEndDate'],
      aggregate: { fn: 'exists' },
      manualSql: OTHER_UNFINISHED,
    });
    expect(r.preview!.outcome).toBe('nodata');
    expect(r.preview!.edge).toBeNull();
    expect(r.preview!.record).toBe(STAND_IN);
    expect(r.preview!.noData!.standIns).toEqual([{ marker: 'impacted_uid', value: STAND_IN }]);
    expect(r.preview!.answer.params.map((p) => p.value)).toEqual([STAND_IN, STAND_IN]);
    expect(r.draft!.flags!.map((f) => f.code)).toContain('NO_DATA');
    expect(r.preview!.noData!.note).toMatch(/^Not previewed on data: MfgOrder has no records in SCO yet/);

    // Not without accepting NO_DATA.
    const refused = await post(`/${id}/nodes/n2/confirm`, {});
    expect(refused.status).toBe(400);
    expect(await refused.text()).toMatch(/has no records in SCO yet/);
    const ok = await post(`/${id}/nodes/n2/confirm`, { acceptFlags: ['NO_DATA'] });
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect((await jsonOf<{ process: ProcessCase }>(ok)).process.nodeStatus.n2).toEqual(expect.objectContaining({ status: 'confirmed', noData: true }));
  }, 120_000);

  it('a template and a node using an earlier value: the earlier value gets a distinctive stand-in', async () => {
    const t = await generate('n3', { question: 'What is the order quantity?', shape: 'template', field: 'quantity' });
    expect(t.preview!.outcome).toBe('nodata');
    expect((await post(`/${id}/nodes/n3/confirm`, { acceptFlags: ['NO_DATA'] })).status).toBe(200);

    const n4 = await generate('n4', {
      question: 'Is the order quantity (n3) more than twice the planned batch of 100?',
      shape: 'scalar',
      refersTo: ['n3'],
      manualSql: 'SELECT CASE WHEN :node_n3 > 200 THEN 1 ELSE 0 END AS answer',
    });
    const standIn = n4.preview!.noData!.standIns.find((s) => s.marker === 'node_n3')!;
    expect(standIn.value).toMatch(/^7391\d\d$/);
    expect(n4.preview!.answer.params).toEqual([{ source: 'node:n3', value: standIn.value }]);
    expect(n4.preview!.outcome).toBe('nodata');
    expect((await post(`/${id}/nodes/n4/confirm`, { acceptFlags: ['NO_DATA'] })).status).toBe(200);
  }, 120_000);

  it('the plan warns but does not block, and the process deploys', async () => {
    const p = await plan();
    expect(p.blockers, JSON.stringify(p.blockers)).toEqual([]);
    const w = p.warnings.find((x) => x.code === 'NOT_PREVIEWED_ON_DATA');
    expect(w?.detail).toBe(
      'n2, n3, n4 were tested while MfgOrder had no records: the SQL runs, but no answer was ever checked on a real record. Once there are records, test them again before relying on the results.',
    );
    const result = await jsonOf<DeployResult>(await post(`/${id}/deploy`, { planHash: p.planHash }));
    expect(result.ok, `${result.error} ${JSON.stringify(result.steps)}`).toBe(true);
  }, 300_000);

  it('once a record exists, the plan asks for real previews, and re-confirming records one', async () => {
    await app.iris.atelier.query("INSERT INTO SC_Data.MfgOrder (uid, productId, quantity, orderStatus) VALUES (?, ?, 250, 'Open')", [`${P}-A`, `${P}-PROD`]);
    const p = await plan();
    expect(p.resolve.map((r) => `${r.nodeId}:${r.reason}`)).toEqual(['n2:re-preview', 'n3:re-preview', 'n4:re-preview']);
    expect(p.resolve[0]!.detail).toContain('it has records now');

    // n2 on the real record: no other order for that product → no; the no-data mark is gone.
    const n2 = await post(`/${id}/nodes/n2/confirm`, {});
    expect(n2.status, await n2.clone().text()).toBe(200);
    const after = (await jsonOf<{ process: ProcessCase }>(n2)).process;
    expect(after.nodeStatus.n2).toEqual(expect.objectContaining({ status: 'confirmed' }));
    expect(after.nodeStatus.n2!.noData).toBeUndefined();
    expect(after.nodeLogic.n2!.preview).toEqual(expect.objectContaining({ record: `${P}-A`, value: 'no' }));
    expect((after.nodeLogic.n2!.flags ?? []).map((f) => f.code)).not.toContain('NO_DATA');

    // n3 and n4 on that record: 250, and 250 > 200 → yes.
    expect((await post(`/${id}/nodes/n3/confirm`, {})).status).toBe(200);
    const n4 = (await jsonOf<{ process: ProcessCase }>(await post(`/${id}/nodes/n4/confirm`, {}))).process;
    expect(n4.nodeLogic.n3!.preview!.value).toBe('250');
    expect(n4.nodeLogic.n4!.preview).toEqual(expect.objectContaining({ value: 'yes', edge: 'Yes' }));
    const resolved = await plan();
    expect(resolved.resolve).toEqual([]);
    expect(resolved.warnings.map((w) => w.code)).not.toContain('NOT_PREVIEWED_ON_DATA');
  }, 300_000);
});
