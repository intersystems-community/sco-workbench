/**
 * The sample business process (sample-process.ts) end to end on a live SCO,
 * through the REST API and the Test tab's playground routes: create it, preview
 * every decision, deploy it, and run it on playground issues for records that
 * take different paths — a delivered shipment, shipments not yet due, slightly
 * and long overdue, and the same overdue shipment as a high- and a low-severity
 * issue (n15 reads :issue_severity). Each run must end at exactly the leaf that
 * walking the previews (same record, same issue) predicts. Then the hard cases:
 * a foreign issue cannot be re-run or deleted, a missing record is refused, and
 * deleting a test issue removes its analyses and run steps.
 *
 * The sample runs under a unique item name, so a sample deployed on the same SCO
 * by hand is never touched. Self-provisioning (a WBSMP-<stamp> supplier, carriers and shipments) and
 * self-cleaning. Live IRIS with SCO required; run via: npm run test:e2e
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootApp, jsonOf, type BootedApp } from '../integration/helpers/iris-app.js';
import { uniqueSuffix } from '../integration/helpers/provision.js';
import type { DeployPlan, DeployResult, LiveAnalysis, PreviewResult, ProcessCase, TestIssue } from '../../src/process/api-models.js';
import { getProductionStatus } from '../../src/iris/production-ops.js';
import { RUN_STEP_TABLE } from '../../src/process/system-classes.js';
import { sampleDefinitionInput } from '../../src/process/sample-process.js';
import { testIssuePrefix } from '../../src/process/test-issues.js';

const SUFFIX = uniqueSuffix();
const ITEM = `SampleE2E${SUFFIX}`;
const P = `WBSMP-${SUFFIX}`;
const NOT_DUE = `${P}-NOTDUE`; // committed tomorrow → n4 "<1" → n6
const LATE2 = `${P}-LATE2`; // committed 2 days ago → n4 "1-3" → n7
const DELIVERED = `${P}-DELIV`; // delivered → n2 → n3
// 10 days overdue → n4 ">3" → n8 (LATE2 and OTHER are also overdue) → n10 (OTHER has another carrier) → n15
// → severity 3, strategic supplier → n16; severity 1 → n17 (OTHER, 5 days, is not more overdue) → n19
const OVERDUE = `${P}-OVERDUE`;
const OTHER = `${P}-OTHER`;
const SUPPLIER = `${P}-SUP`;
const CARRIER = `${P}-CAR1`;
const CARRIER2 = `${P}-CAR2`;
const DEF = sampleDefinitionInput();
const LEAF_TEXT = new Map(DEF.nodes.filter((n) => n.kind === 'leaf').map((n) => [n.id, n.text]));

describe('the sample business process, deployed and tested from the playground (live)', () => {
  let app: BootedApp;
  let id = '';
  const created: string[] = [];

  const api = (path: string, init: RequestInit = {}) =>
    fetch(`${app.base}/api/processes${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) } });
  const post = (path: string, body: unknown) => api(path, { method: 'POST', body: JSON.stringify(body) });

  async function waitTerminal(uid: string, timeoutMs = 150_000): Promise<LiveAnalysis> {
    const t0 = Date.now();
    let last: LiveAnalysis | null = null;
    while (Date.now() - t0 < timeoutMs) {
      last = (await jsonOf<{ live: LiveAnalysis }>(await fetch(`${app.base}/api/issues/${encodeURIComponent(uid)}/analysis/live`))).live;
      if (last.terminal) return last;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`analysis of ${uid} did not finish: ${JSON.stringify(last?.analysis)}`);
  }

  /** Walk the tree with previews on a record: the leaf the previews say a run reaches. */
  async function predictedLeaf(record: string): Promise<{ leaf: string; warnings: string[] }> {
    const outgoing = (from: string) => DEF.edges.filter((e) => e.from === from);
    let at = outgoing('n1')[0]!.to;
    const warnings: string[] = [];
    for (let guard = 0; guard < 20 && !LEAF_TEXT.has(at); guard++) {
      const r = await post(`/${id}/nodes/${at}/preview`, { record });
      expect(r.status, await r.clone().text()).toBe(200);
      const preview = (await jsonOf<{ preview: PreviewResult }>(r)).preview;
      warnings.push(...preview.warnings);
      expect(preview.outcome, `${at} on ${record}: ${JSON.stringify(preview.answer)}`).toBe('edge');
      at = preview.edge!.to;
    }
    return { leaf: at, warnings };
  }

  async function runOn(record: string, severity: number): Promise<{ uid: string; live: LiveAnalysis }> {
    const r = await post(`/${id}/test-issues`, { record, severity, urgency: 2 });
    expect(r.status, await r.clone().text()).toBe(201);
    const out = await jsonOf<{ uid: string }>(r);
    created.push(out.uid);
    expect(out.uid.startsWith(testIssuePrefix(id))).toBe(true);
    // Create issue only creates it; Run starts its analysis.
    const run = await post(`/${id}/test-issues/${encodeURIComponent(out.uid)}/run`, {});
    expect(run.status, await run.clone().text()).toBe(200);
    return { uid: out.uid, live: await waitTerminal(out.uid) };
  }

  async function analysesOf(uid: string): Promise<number[]> {
    const rows = await app.iris.atelier.query<{ ID: number }>(
      'SELECT a.ID FROM SC_Core_Data_Internal.IssueAnalysis a JOIN SC_Data.Issue i ON i.ID = a.issueId WHERE i.uid = ?',
      [uid],
    );
    return rows.map((r) => Number(r.ID));
  }

  beforeAll(async () => {
    app = bootApp();
    expect(getProductionStatus(app.iris.native).running, 'the SCO production must be running').toBe(true);
    const q = app.iris.atelier;
    // Its own supplier, carriers and shipments: a clean SCO (CI) has no data to borrow.
    await q.query("INSERT INTO SC_Data.Supplier (uid, name, type) VALUES (?, ?, 'strategic')", [SUPPLIER, `${SUPPLIER} supplier`]);
    for (const uid of [CARRIER, CARRIER2]) await q.query("INSERT INTO SC_Data.Carrier (uid, name, type) VALUES (?, ?, 'Road')", [uid, `${uid} carrier`]);
    for (const [uid, days, carrier] of [
      [NOT_DUE, 1, CARRIER],
      [LATE2, -2, CARRIER],
      [OVERDUE, -10, CARRIER],
      [OTHER, -5, CARRIER2],
    ] as const) {
      await q.query(
        "INSERT INTO SC_Data.SupplyShipment (uid, supplierId, carrierId, status, committedTimeOfArrival) VALUES (?, ?, ?, 'Shipped', DATEADD('dd', ?, GETDATE()))",
        [uid, SUPPLIER, carrier, days],
      );
    }
    await q.query(
      "INSERT INTO SC_Data.SupplyShipment (uid, supplierId, carrierId, status, committedTimeOfArrival, deliveredDateTime) VALUES (?, ?, ?, 'Delivered', DATEADD('dd', -3, GETDATE()), DATEADD('dd', -4, GETDATE()))",
      [DELIVERED, SUPPLIER, CARRIER],
    );
  }, 60_000);

  afterAll(async () => {
    if (!app) return;
    try {
      for (const uid of created) await api(`/${id}/test-issues/${encodeURIComponent(uid)}`, { method: 'DELETE' }).catch(() => undefined);
      if (id) await api(`/${id}`, { method: 'DELETE' }).catch(() => undefined);
      for (const table of ['SupplyShipment', 'Carrier', 'Supplier']) {
        await app.iris.atelier.query(`DELETE FROM SC_Data.${table} WHERE uid %STARTSWITH ?`, [P]).catch(() => undefined);
      }
    } finally {
      await app.close();
    }
  }, 300_000);

  it('creates the sample fully confirmed, and deploys it as r1', async () => {
    const r = await post('/sample', { itemName: ITEM });
    expect(r.status, await r.clone().text()).toBe(201);
    const c = (await jsonOf<{ process: ProcessCase }>(r)).process;
    id = c.id;
    expect(Object.values(c.nodeStatus).every((s) => s.status === 'confirmed'), JSON.stringify(c.nodeStatus)).toBe(true);
    expect(c.validation.ok, JSON.stringify(c.validation.issues)).toBe(true);
    // Not deployed: the playground refuses until it is.
    const early = await post(`/${id}/test-issues`, { record: NOT_DUE });
    expect(early.status).toBe(400);
    expect(await early.text()).toMatch(/Deploy .* first/);

    const plan = (await jsonOf<{ plan: DeployPlan }>(await api(`/${id}/plan`))).plan;
    expect(plan.blockers, JSON.stringify(plan.blockers)).toEqual([]);
    expect(plan.mode).toBe('create');
    const result = await jsonOf<DeployResult>(await post(`/${id}/deploy`, { planHash: plan.planHash }));
    expect(result.ok, `${result.error} ${JSON.stringify(result.steps)}`).toBe(true);
    expect(result.rev).toBe(1);
  }, 300_000);

  it('a delivered shipment closes; not-due and slightly late shipments take n4\'s first two branches', async () => {
    for (const [record, leaf] of [
      [DELIVERED, 'n3'],
      [NOT_DUE, 'n6'],
      [LATE2, 'n7'],
    ] as const) {
      const { uid, live } = await runOn(record, 2);
      expect(live.stage, `${record}: ${live.headline}`).toBe('completed');
      expect(live.analysis!.recommendation).toBe(LEAF_TEXT.get(leaf));
      expect((await predictedLeaf(record)).leaf).toBe(leaf);
      expect(await analysesOf(uid)).toHaveLength(1); // creating the issue does not start a second run
    }
  }, 600_000);

  it('a long-overdue shipment: the run ends where the previews predict, for a high- and a low-severity issue', async () => {
    const overdue = OVERDUE;
    for (const [severity, leaf] of [
      [3, 'n16'],
      [1, 'n19'],
    ] as const) {
      const { live } = await runOn(overdue, severity);
      expect(live.stage, live.headline).toBe('completed');
      // Previewed after the issue exists, so :issue_severity reads this issue.
      const predicted = await predictedLeaf(overdue);
      expect(predicted.warnings.join(' ')).toMatch(/Issue fields come from issue WBTEST-/);
      expect(predicted.leaf, `severity ${severity}`).toBe(leaf);
      expect(live.analysis!.recommendation, `severity ${severity}`).toBe(LEAF_TEXT.get(predicted.leaf));
      const decided = live.steps.filter((s) => s.kind === 'decision').map((s) => s.nodeId);
      expect(decided.slice(0, 3)).toEqual(['n2', 'n4', 'n8']);
    }
  }, 600_000);

  it('lists, re-runs and deletes only its own test issues', async () => {
    const list = (await jsonOf<{ issues: TestIssue[] }>(await api(`/${id}/test-issues`))).issues;
    expect(list.map((i) => i.uid).sort()).toEqual([...created].sort());
    expect(list.every((i) => i.analysis?.status === 'completed')).toBe(true);
    expect(list.find((i) => i.uid === created[3])!.severity).toBe(3);

    const again = await post(`/${id}/test-issues/${encodeURIComponent(created[0]!)}/run`, {});
    expect(again.status, await again.clone().text()).toBe(200);
    expect((await waitTerminal(created[0]!)).stage).toBe('completed');
    expect(await analysesOf(created[0]!)).toHaveLength(2);

    expect((await post(`/${id}/test-issues/ISSUE-1009/run`, {})).status).toBe(400);
    expect((await api(`/${id}/test-issues/ISSUE-1009`, { method: 'DELETE' })).status).toBe(400);
    expect((await post(`/${id}/test-issues`, { record: `${P}-MISSING` })).status).toBe(400);

    const victim = created[0]!;
    const analyses = await analysesOf(victim);
    const del = await api(`/${id}/test-issues/${encodeURIComponent(victim)}`, { method: 'DELETE' });
    expect(del.status, await del.clone().text()).toBe(200);
    expect(await app.iris.atelier.query('SELECT ID FROM SC_Data.Issue WHERE uid = ?', [victim])).toEqual([]);
    expect(await analysesOf(victim)).toEqual([]);
    const steps = await app.iris.atelier.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${RUN_STEP_TABLE} WHERE analysisId %INLIST $LISTFROMSTRING(?)`, [analyses.join(',')]);
    expect(Number(steps[0]!.n)).toBe(0);
    created.splice(0, 1);
  }, 300_000);
});
