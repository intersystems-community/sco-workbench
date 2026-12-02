/**
 * The design's worked example (§9.7) end to end on a live SCO: a tree with a node
 * of every shape — n2 set + EXISTS with a named output, n8 scalar using that
 * output, n9 composed ANY over n2's frozen row set, n3 template, n11 compound
 * ALL — resolved through the REST API with stage-1 fixture SQL (no AI), deployed,
 * and run on three issues that take three different paths. Then the hard cases
 * (design §18): a wrong record type fails cleanly, a dry-compile failure leaves
 * the running revision untouched, a real-compile failure rolls back, a frozen
 * query broken by the data model blocks the plan, a close while an analysis is
 * queued is refused readably, and an update while an analysis is queued runs it
 * on the new revision.
 *
 * Self-provisioning (shipments, carriers, issues with a WBE2E-<stamp> prefix) and
 * self-cleaning. Live IRIS with SCO required; run via: npm run test:e2e
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { bootApp, jsonOf, type BootedApp } from '../integration/helpers/iris-app.js';
import { uniqueSuffix } from '../integration/helpers/provision.js';
import type { DeployPlan, DeployResult, GenerateResult, LiveAnalysis, ProcessCase } from '../../src/process/api-models.js';
import { getProductionStatus, listConfigItems } from '../../src/iris/production-ops.js';
import { RUN_STEP_TABLE } from '../../src/process/system-classes.js';
import { sourceSha } from '../../src/process/deploy-planner.js';

const env = loadEnv();
const SCO = `http://${env.SCO_HOST}:${env.SCO_WEB_PORT}${env.SCO_WEB_PREFIX ? `/${env.SCO_WEB_PREFIX}` : ''}/api/${env.SCO_NAMESPACE}`;
const AUTH = 'Basic ' + Buffer.from(`${env.SCO_USER}:${env.SCO_PASSWORD}`).toString('base64');
const SUFFIX = uniqueSuffix();
const ITEM = `WorkbenchE2E${SUFFIX}BP`;
const P = `WBE2E-${SUFFIX}`;
const SUP1 = `${P}-SUP1`;
const SUP2 = `${P}-SUP2`;
const CONTRACT = `${P}-CA`;
const SPOT = `${P}-CB`;
// Due today, in ETA order: A is everyone's "earliest other shipment" except its own.
const A = `${P}-A`; // Contract carrier, SUP1, cost 3000 → n8 no (earliest other = B, Spot) → n11 both clauses yes → n12
const B = `${P}-B`; // Spot carrier, SUP2, cost 2500 → n8 yes (A) → n9 no (nobody else from SUP2) → n3 2500 → n6
const C = `${P}-C`; // Spot carrier, SUP1, cost 7000 → n8 yes (A) → n9 yes (A is SUP1) → n10
const ISSUES: string[] = [];

const TREE = {
  itemName: ITEM,
  binding: { impactedObjectType: 'SupplyShipment' },
  poolSize: 2,
  sqlGenerator: 'mock',
  nextNodeSeq: 14,
  nodes: [
    { id: 'n1', kind: 'start', text: 'Issue on SupplyShipment' },
    { id: 'n2', kind: 'if', text: 'There are more shipments coming today' },
    { id: 'n3', kind: 'switch', text: 'The shipment value is' },
    { id: 'n4', kind: 'leaf', text: 'Receive the shipment as normal' },
    { id: 'n5', kind: 'leaf', text: 'Refuse delivery' },
    { id: 'n6', kind: 'leaf', text: 'Route to alternate warehouse dock' },
    { id: 'n7', kind: 'leaf', text: 'Halt competing deliveries' },
    { id: 'n8', kind: 'if', text: "That shipment's carrier is a preferred carrier" },
    { id: 'n9', kind: 'if', text: 'Any of those shipments comes from the same supplier as this one' },
    { id: 'n10', kind: 'leaf', text: "Consolidate with the supplier's other shipment" },
    { id: 'n11', kind: 'if', text: 'The supplier was late more than twice this month and the shipping cost is over 1000' },
    { id: 'n12', kind: 'leaf', text: 'Refuse delivery and notify the supplier' },
    { id: 'n13', kind: 'leaf', text: 'Route to alternate warehouse dock' },
  ],
  edges: [
    { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0 },
    { id: 'e2', from: 'n2', to: 'n4', label: 'No', order: 0 },
    { id: 'e3', from: 'n2', to: 'n8', label: 'Yes', order: 1 },
    { id: 'e7', from: 'n8', to: 'n9', label: 'Yes', order: 0 },
    { id: 'e8', from: 'n8', to: 'n11', label: 'No', order: 1 },
    { id: 'e9', from: 'n9', to: 'n10', label: 'Yes', order: 0 },
    { id: 'e10', from: 'n9', to: 'n3', label: 'No', order: 1 },
    { id: 'e4', from: 'n3', to: 'n5', label: '<1000', order: 0 },
    { id: 'e5', from: 'n3', to: 'n6', label: '1000-5000', order: 1 },
    { id: 'e6', from: 'n3', to: 'n7', label: '>5000', order: 2 },
    { id: 'e11', from: 'n11', to: 'n12', label: 'Yes', order: 0 },
    { id: 'e12', from: 'n11', to: 'n13', label: 'No', order: 1 },
  ],
};

async function sco(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${SCO}${path}`, { ...init, headers: { Authorization: AUTH, 'Content-Type': 'application/json', ...(init.headers ?? {}) } });
}

describe('the §9.7 worked example, end to end (live)', () => {
  let app: BootedApp;
  let id = '';
  let className = '';
  const api = (path: string, init: RequestInit = {}) =>
    fetch(`${app.base}/api/processes${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) } });
  const post = (path: string, body: unknown) => api(path, { method: 'POST', body: JSON.stringify(body) });

  async function generate(nodeId: string, body: Record<string, unknown>): Promise<GenerateResult> {
    const r = await jsonOf<GenerateResult>(await post(`/${id}/nodes/${nodeId}/generate`, body));
    expect(r.ok, `${nodeId}: ${r.error} ${JSON.stringify(r.attempts)}`).toBe(true);
    const c = await post(`/${id}/nodes/${nodeId}/confirm`, {});
    expect(c.status, await c.clone().text()).toBe(200);
    return r;
  }

  async function createIssue(uid: string, impactedId: string, type = 'SupplyShipment'): Promise<void> {
    const res = await sco('/scdata/v1/issues', {
      method: 'POST',
      body: JSON.stringify({ uid, description: 'Workbench business-process e2e', impactedObjectType: type, impactedObjectId: impactedId, triggerType: 'API', status: 'open', processName: ITEM }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    ISSUES.push(uid);
  }

  async function startRun(uid: string): Promise<void> {
    const res = await fetch(`${app.base}/api/issues/${encodeURIComponent(uid)}/analysis`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ processName: ITEM }) });
    expect(res.status, await res.clone().text()).toBe(201);
  }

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

  async function deployPlan(): Promise<{ plan: DeployPlan; result: DeployResult }> {
    const plan = (await jsonOf<{ plan: DeployPlan }>(await api(`/${id}/plan`))).plan;
    expect(plan.blockers, JSON.stringify(plan.blockers)).toEqual([]);
    const result = await jsonOf<DeployResult>(await post(`/${id}/deploy`, { planHash: plan.planHash }));
    return { plan, result };
  }

  beforeAll(async () => {
    app = bootApp();
    const status = getProductionStatus(app.iris.native);
    expect(status.running, 'the SCO production must be running').toBe(true);
    const q = app.iris.atelier;
    for (const [uid, type] of [
      [CONTRACT, 'Contract'],
      [SPOT, 'Spot'],
    ]) {
      await q.query('INSERT INTO SC_Data.Carrier (uid, name, type) VALUES (?, ?, ?)', [uid, `${uid} carrier`, type]);
    }
    // Today, at fixed minutes so the ETA order is deterministic and never crosses midnight.
    const today = "CAST(CAST(CURRENT_DATE AS VARCHAR(10)) || ' 00:00:00' AS TIMESTAMP)";
    for (const [uid, carrier, supplier, cost, minute] of [
      [A, CONTRACT, SUP1, 3000, 1],
      [B, SPOT, SUP2, 2500, 2],
      [C, SPOT, SUP1, 7000, 3],
    ] as const) {
      await q.query(
        `INSERT INTO SC_Data.SupplyShipment (uid, carrierId, supplierId, shippingCost, status, estimatedTimeOfArrival) VALUES (?, ?, ?, ?, 'In Transit', DATEADD('mi', ?, ${today}))`,
        [uid, carrier, supplier, cost, minute],
      );
    }
    // Three late arrivals this month for SUP1 (they have arrived, so they are not "due today").
    for (const n of [1, 2, 3]) {
      await q.query(
        `INSERT INTO SC_Data.SupplyShipment (uid, supplierId, status, committedTimeOfArrival, actualTimeOfArrival) VALUES (?, ?, 'Delivered', ${today}, DATEADD('mi', ?, ${today}))`,
        [`${P}-L${n}`, SUP1, 10 + n],
      );
    }
  }, 120_000);

  afterAll(async () => {
    if (!app) return;
    try {
      if (id) await api(`/${id}`, { method: 'DELETE' }).catch(() => undefined);
      for (const uid of ISSUES) {
        const rows = await app.iris.atelier.query<{ ID: number }>('SELECT ID FROM SC_Data.Issue WHERE uid = ?', [uid]).catch(() => []);
        for (const r of rows) {
          const analyses = await app.iris.atelier.query<{ ID: number }>('SELECT ID FROM SC_Core_Data_Internal.IssueAnalysis WHERE issueId = ?', [r.ID]).catch(() => []);
          for (const a of analyses) await app.iris.atelier.query(`DELETE FROM ${RUN_STEP_TABLE} WHERE analysisId = ?`, [a.ID]).catch(() => undefined);
          await app.iris.atelier.query('DELETE FROM SC_Core_Data_Internal.IssueAnalysis WHERE issueId = ?', [r.ID]).catch(() => undefined);
        }
        await sco(`/scdata/v1/issues/${encodeURIComponent(uid)}`, { method: 'DELETE' }).catch(() => undefined);
      }
      await app.iris.atelier.query('DELETE FROM SC_Data.SupplyShipment WHERE uid %STARTSWITH ?', [P]).catch(() => undefined);
      await app.iris.atelier.query('DELETE FROM SC_Data.Carrier WHERE uid %STARTSWITH ?', [P]).catch(() => undefined);
    } finally {
      await app.close();
    }
  }, 300_000);

  it('resolves a node of every shape with no AI, each previewed on a record where it has a real answer', async () => {
    const created = await post('', { definition: TREE });
    expect(created.status, await created.clone().text()).toBe(201);
    id = (await jsonOf<{ process: ProcessCase }>(created)).process.id;

    const n2 = await generate('n2', {
      question: 'Besides this shipment, which inbound SupplyShipments are due to arrive today and have not arrived yet?',
      shape: 'set', columns: ['estimatedTimeOfArrival', 'supplierId', 'carrierId'], aggregate: { fn: 'exists' },
      orderBy: [{ column: 'estimatedTimeOfArrival', dir: 'asc' }], variableName: 'moreShipmentsToday', record: C,
    });
    expect(n2.preview!.evidence!.total).toBeGreaterThanOrEqual(2);
    const out = await post(`/${id}/nodes/n2/outputs`, { name: 'earliestOtherShipmentUid', orderBy: [{ column: 'estimatedTimeOfArrival', dir: 'asc' }] });
    expect(out.status, await out.clone().text()).toBe(200);

    const n8 = await generate('n8', {
      question: "Is the carrier of the SupplyShipment identified by earliestOtherShipmentUid (from step n2) a preferred carrier? (SCO memory: \"Preferred carriers are carriers whose type is 'Contract'.\")",
      shape: 'scalar', refersTo: ['n2'], variableName: 'carrierPreferred', record: C,
    });
    expect(n8.preview!.value).toBe('yes');
    expect(n8.draft!.query.shape === 'scalar' && n8.draft!.query.answer).toContain(':out_n2_earliestOtherShipmentUid');
    expect(n8.draft!.query.shape === 'scalar' && n8.draft!.query.answer).toContain("'Contract'");

    const n9 = await generate('n9', {
      question: "Is this record of step n2's set from the same supplier as this shipment?",
      shape: 'composed', over: 'n2', quantifier: 'any', conditionColumn: 'sameSupplier', variableName: 'sameSupplierShipment', record: C,
    });
    expect(n9.preview!.value).toBe('yes');
    expect(n9.preview!.evidence!.columns).toContain('sameSupplier');

    const n3 = await generate('n3', { question: "What is this shipment's shippingCost?", shape: 'template', field: 'shippingCost', record: B });
    expect(n3.preview!.value).toBe('2500');

    const n11 = await generate('n11', {
      question: 'Late more than twice this month and shipping cost over 1000',
      shape: 'compound', combine: 'ALL', variableName: 'lateAndCostly', record: A,
      clauses: [
        { text: 'The supplier was late more than twice this month', question: "Which SupplyShipments from this shipment's supplier arrived after their committedTimeOfArrival during the current calendar month? They were late.", shape: 'set', columns: ['committedTimeOfArrival', 'actualTimeOfArrival'], aggregate: { fn: 'count', op: '>', value: 2 } },
        { text: 'The shipping cost is over 1000', question: "Is this shipment's shipping cost over 1000?", shape: 'scalar' },
      ],
    });
    expect(n11.preview!.value).toBe('yes');
    expect(n11.preview!.clauses!.map((c) => c.value)).toEqual(['1', '1']);
  }, 300_000);

  it('deploys and runs three issues down three different paths, passing outputs and sets between nodes', async () => {
    const { result } = await deployPlan();
    expect(result.ok, JSON.stringify(result.steps)).toBe(true);
    className = (await jsonOf<{ process: ProcessCase }>(await api(`/${id}`))).process.className;

    for (const [key, ship] of [['IA', A], ['IB', B], ['IC', C]] as const) {
      await createIssue(`${P}-${key}`, ship);
      await startRun(`${P}-${key}`);
    }
    const [a, b, c] = await Promise.all([waitTerminal(`${P}-IA`), waitTerminal(`${P}-IB`), waitTerminal(`${P}-IC`)]);
    const path = (l: LiveAnalysis) => l.steps.map((s) => s.nodeId);
    expect(a.analysis!.recommendation).toBe('Refuse delivery and notify the supplier');
    expect(path(a)).toEqual(['load', 'n2', 'n8', 'n11', 'n12', 'finalise']);
    expect(b.analysis!.recommendation).toBe('Route to alternate warehouse dock');
    expect(path(b)).toEqual(['load', 'n2', 'n8', 'n9', 'n3', 'n6', 'finalise']);
    expect(c.analysis!.recommendation).toBe("Consolidate with the supplier's other shipment");
    expect(path(c)).toEqual(['load', 'n2', 'n8', 'n9', 'n10', 'finalise']);

    // n2's named output reached n8 as a bound parameter.
    const n2c = c.steps.find((s) => s.nodeId === 'n2')!.output as { outputs: Record<string, string> };
    expect(n2c.outputs.earliestOtherShipmentUid).toBe(A);
    const n8c = c.steps.find((s) => s.nodeId === 'n8')!.input as { params: { source: string; value: string }[] };
    expect(n8c.params).toEqual([{ source: 'output:n2.earliestOtherShipmentUid', value: A }]);
    // The compound node recorded both clauses.
    const n11a = a.steps.find((s) => s.nodeId === 'n11')!.output as { clauses: { clause: number; value: number }[] };
    expect(n11a.clauses.map((x) => x.value)).toEqual([1, 1]);
  }, 400_000);

  it('a record of the wrong type fails with the process’s own message, and the issue stays open', async () => {
    await createIssue(`${P}-IW`, CONTRACT, 'Carrier');
    await startRun(`${P}-IW`);
    const live = await waitTerminal(`${P}-IW`);
    expect(live.stage).toBe('failed');
    expect(live.analysis!.statusMessage).toBe(`This process analyses SupplyShipment issues; issue ${P}-IW is about 'Carrier'`);
    expect(live.steps.map((s) => [s.nodeId, s.status])).toEqual([
      ['load', 'failed'],
      ['error', 'failed'],
    ]);
    const [row] = await app.iris.atelier.query<{ status: string }>('SELECT %EXACT(status) AS status FROM SC_Data.Issue WHERE uid = ?', [`${P}-IW`]);
    expect(row!.status).toBe('open');
  }, 200_000);

  it('closing while an analysis is still queued is refused with a readable message', async () => {
    await startRun(`${P}-IB`);
    const res = await fetch(`${app.base}/api/issues/${encodeURIComponent(`${P}-IB`)}/close`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ comment: 'too early' }) });
    expect(res.status).toBe(400);
    expect((await jsonOf<{ error: string }>(res)).error).toMatch(/still queued or running/);
    await waitTerminal(`${P}-IB`);
  }, 200_000);

  it('a dry-compile failure leaves the running revision untouched', async () => {
    const before = sourceSha(await app.iris.atelier.readClass(className));
    const cur = (await jsonOf<{ process: ProcessCase }>(await api(`/${id}`))).process;
    await api(`/${id}`, { method: 'PUT', body: JSON.stringify({ definition: { ...cur.definition, nodes: cur.definition.nodes.map((n) => (n.id === 'n10' ? { ...n, text: 'Consolidate (v2)' } : n)) } }) });
    const real = app.iris.atelier.importAndCompile.bind(app.iris.atelier);
    app.iris.atelier.importAndCompile = async (cls: string, src: string) =>
      cls.includes('.Candidate.') ? { ok: false, errors: ['ERROR: injected compile failure'], warnings: [], console: [] } : real(cls, src);
    try {
      const plan = (await jsonOf<{ plan: DeployPlan }>(await api(`/${id}/plan`))).plan;
      const r = await jsonOf<DeployResult>(await post(`/${id}/deploy`, { planHash: plan.planHash }));
      expect(r.ok).toBe(false);
      expect(r.steps.map((s) => [s.op, s.status])).toEqual([['dryCompile', 'failed']]);
      expect(r.error).toContain('injected compile failure');
      expect(r.state).toBe('failed');
    } finally {
      app.iris.atelier.importAndCompile = real;
    }
    expect(sourceSha(await app.iris.atelier.readClass(className))).toBe(before);
    const items = listConfigItems(app.iris.native, getProductionStatus(app.iris.native).productionName!);
    expect(items.find((i) => i.name === ITEM)?.enabled).toBe(true);
    const candidates = await app.iris.atelier.query('SELECT Name FROM %Dictionary.ClassDefinition WHERE Name %STARTSWITH ?', [`SC.Workbench.Process${id}.Candidate.`]);
    expect(candidates).toEqual([]);
  }, 200_000);

  it('a real-compile failure rolls back: v1 is recompiled, resumed, and keeps answering', async () => {
    const before = sourceSha(await app.iris.atelier.readClass(className));
    const real = app.iris.atelier.importAndCompile.bind(app.iris.atelier);
    let failed = false;
    app.iris.atelier.importAndCompile = async (cls: string, src: string) => {
      if (cls === className && !failed && src.includes('Consolidate (v2)')) {
        failed = true;
        await real(cls, src.replace("set context.", 'set context.,'));
        return { ok: false, errors: ['ERROR: injected compile failure'], warnings: [], console: [] };
      }
      return real(cls, src);
    };
    try {
      const plan = (await jsonOf<{ plan: DeployPlan }>(await api(`/${id}/plan`))).plan;
      const r = await jsonOf<DeployResult>(await post(`/${id}/deploy`, { planHash: plan.planHash }));
      expect(r.ok).toBe(false);
      expect(r.error).toContain('v1 is still running');
      expect(r.steps.filter((s) => s.op === 'rollback').map((s) => s.status)).toEqual(['rolled-back', 'rolled-back']);
    } finally {
      app.iris.atelier.importAndCompile = real;
    }
    expect(sourceSha(await app.iris.atelier.readClass(className))).toBe(before);
    await startRun(`${P}-IC`);
    const live = await waitTerminal(`${P}-IC`);
    expect(live.analysis!.recommendation).toBe("Consolidate with the supplier's other shipment");
    expect(live.revision?.rev).toBe(1);
  }, 300_000);

  it('a frozen query that no longer prepares blocks the plan and sends the node back to resolution', async () => {
    const row = app.db.prepare('SELECT logic_json FROM process_cases WHERE id = ?').get(Number(id)) as { logic_json: string };
    const logic = JSON.parse(row.logic_json);
    const saved = JSON.stringify(logic);
    logic.n3.query.answer = 'SELECT shippingCostRenamed AS answer FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid';
    app.db.prepare('UPDATE process_cases SET logic_json = ? WHERE id = ?').run(JSON.stringify(logic), Number(id));
    try {
      const plan = (await jsonOf<{ plan: DeployPlan }>(await api(`/${id}/plan`))).plan;
      expect(plan.blockers.find((b) => b.code === 'SQL_BROKEN')?.nodeId).toBe('n3');
      expect(plan.resolve.find((r) => r.nodeId === 'n3')?.reason).toBe('re-resolve');
    } finally {
      app.db.prepare('UPDATE process_cases SET logic_json = ? WHERE id = ?').run(saved, Number(id));
    }
  }, 120_000);

  it('an update while an analysis is queued: the analysis waits, then runs on the new revision', async () => {
    await startRun(`${P}-IC`);
    const { result } = await deployPlan();
    expect(result.ok, JSON.stringify(result.steps)).toBe(true);
    expect(result.rev).toBe(2);
    const live = await waitTerminal(`${P}-IC`);
    expect(live.analysis!.recommendation).toBe('Consolidate (v2)');
    expect(live.revision?.rev).toBe(2);
  }, 300_000);
});
