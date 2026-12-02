/**
 * The no-code issue-analysis business process, end to end against a live SCO
 * (design §18 "Integration" / "E2E"): create a case through the REST API,
 * generate + preview + confirm each decision's SQL (stage-1 fixture and template
 * SQL, no AI), plan and deploy it into the running production, run real
 * analyses through SCO's own queue and router, read the live trace, close the
 * issue, update, detect drift, and delete — leaving SCO as it was found.
 *
 * Self-provisioning: its own SupplyShipments (uid prefix WBTEST-<stamp>), its own
 * issues (created through SCO's issue API), its own production item. Requires the
 * SCO production running with "Queue Issue Analysis" and "Run Issue Analysis".
 * Live IRIS with SCO required; run via: npm run test:it
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { bootApp, jsonOf, type BootedApp } from './helpers/iris-app.js';
import { uniqueSuffix } from './helpers/provision.js';
import type { DeployPlan, DeployResult, GenerateResult, LiveAnalysis, ProcessCase, PreviewResult } from '../../src/process/api-models.js';
import { getProductionStatus, listConfigItems } from '../../src/iris/production-ops.js';
import { RUN_STEP_TABLE } from '../../src/process/system-classes.js';

const env = loadEnv();
const SCO = `http://${env.SCO_HOST}:${env.SCO_WEB_PORT}${env.SCO_WEB_PREFIX ? `/${env.SCO_WEB_PREFIX}` : ''}/api/${env.SCO_NAMESPACE}`;
const AUTH = 'Basic ' + Buffer.from(`${env.SCO_USER}:${env.SCO_PASSWORD}`).toString('base64');

const SUFFIX = uniqueSuffix();
const ITEM = `WorkbenchTest${SUFFIX}BP`;
const P = `WBTEST-${SUFFIX}`;
const S_VALUE = `${P}-S1`; // due today, cost 2500 → n6
const S_OTHER = `${P}-S2`; // due today, cost 500 (the "other shipment" for S1)
const S_NULL = `${P}-S3`; // due today, no shipping cost → Undetermined
const ISSUES: string[] = [];

const QUESTION_N2 = 'Besides this shipment, which inbound SupplyShipments are due to arrive today and have not arrived yet?';

function definition(over: Record<string, unknown> = {}) {
  return {
    itemName: ITEM,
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

async function sco(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${SCO}${path}`, { ...init, headers: { Authorization: AUTH, 'Content-Type': 'application/json', ...(init.headers ?? {}) } });
}

async function createIssue(uid: string, impactedId: string, type = 'SupplyShipment'): Promise<void> {
  const res = await sco('/scdata/v1/issues', {
    method: 'POST',
    body: JSON.stringify({ uid, description: 'Workbench business-process test', impactedObjectType: type, impactedObjectId: impactedId, triggerType: 'API', status: 'open', processName: ITEM }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  ISSUES.push(uid);
}

describe('business process lifecycle (live)', () => {
  let app: BootedApp;
  let id = '';
  const api = (path: string, init: RequestInit = {}) =>
    fetch(`${app.base}/api/processes${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) } });

  async function waitTerminal(issueUid: string, timeoutMs = 150_000): Promise<LiveAnalysis> {
    const t0 = Date.now();
    let last: LiveAnalysis | null = null;
    while (Date.now() - t0 < timeoutMs) {
      const res = await fetch(`${app.base}/api/issues/${encodeURIComponent(issueUid)}/analysis/live`);
      expect(res.status).toBe(200);
      last = (await jsonOf<{ live: LiveAnalysis }>(res)).live;
      if (last.terminal) return last;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`analysis of ${issueUid} did not finish: ${JSON.stringify(last?.analysis)}`);
  }

  async function runAnalysis(issueUid: string): Promise<LiveAnalysis> {
    const res = await fetch(`${app.base}/api/issues/${encodeURIComponent(issueUid)}/analysis`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ processName: ITEM }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return waitTerminal(issueUid);
  }

  beforeAll(async () => {
    app = bootApp();
    const status = getProductionStatus(app.iris.native);
    expect(status.running, 'the SCO production must be running').toBe(true);
    const items = listConfigItems(app.iris.native, status.productionName!);
    expect(items.find((i) => i.name === 'Run Issue Analysis')?.enabled).toBe(true);
    for (const [uid, cost] of [
      [S_VALUE, 2500],
      [S_OTHER, 500],
      [S_NULL, null],
    ] as const) {
      await app.iris.atelier.query(
        'INSERT INTO SC_Data.SupplyShipment (uid, supplierId, estimatedTimeOfArrival, shippingCost, status) VALUES (?, ?, CURRENT_TIMESTAMP, ?, ?)',
        [uid, `${P}-SUP`, cost, 'In Transit'],
      );
    }
  }, 120_000);

  afterAll(async () => {
    if (!app) return;
    try {
      if (id) {
        const c = app.db.prepare('SELECT state FROM process_cases WHERE id = ?').get(Number(id)) as { state?: string } | undefined;
        if (c?.state && c.state !== 'deleted') await api(`/${id}?clearDependencies=false`, { method: 'DELETE' }).catch(() => undefined);
      }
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
    } finally {
      await app.close();
    }
  }, 300_000);

  it('creates a draft and refuses to plan a deploy while decisions are unresolved', async () => {
    const res = await api('', { method: 'POST', body: JSON.stringify({ definition: definition() }) });
    expect(res.status, await res.clone().text()).toBe(201);
    const c = (await jsonOf<{ process: ProcessCase }>(res)).process;
    id = c.id;
    expect(c.state).toBe('draft');
    expect(c.validation.ok).toBe(true);
    expect(c.nodeStatus.n2?.status).toBe('unconfirmed');

    const dup = await api('', { method: 'POST', body: JSON.stringify({ definition: definition() }) });
    expect(dup.status).toBe(409);

    const plan = (await jsonOf<{ plan: DeployPlan }>(await api(`/${id}/plan`))).plan;
    expect(plan.mode).toBe('create');
    expect(plan.resolve.map((r) => r.nodeId)).toEqual(['n2', 'n3']);
    expect(plan.blockers.map((b) => b.code)).toContain('NEEDS_RESOLUTION');
  }, 60_000);

  it('generates, previews and confirms n2 (set + EXISTS) and n3 (template)', async () => {
    const g2 = await jsonOf<GenerateResult>(
      await api(`/${id}/nodes/n2/generate`, {
        method: 'POST',
        body: JSON.stringify({
          question: QUESTION_N2,
          shape: 'set',
          columns: ['estimatedTimeOfArrival', 'supplierId', 'carrierId'],
          aggregate: { fn: 'exists' },
          orderBy: [{ column: 'estimatedTimeOfArrival', dir: 'asc' }],
          variableName: 'moreShipmentsToday',
          label: 'More shipments coming today?',
          record: S_VALUE,
        }),
      }),
    );
    expect(g2.ok, g2.error).toBe(true);
    expect(g2.draft!.query.shape).toBe('set');
    expect(g2.preview!.value).toBe('yes');
    expect(g2.preview!.edge?.label).toBe('Yes');
    expect(g2.preview!.evidence!.rows.map((r) => r.uid)).toContain(S_OTHER);
    expect(g2.preview!.answer.params.map((p) => p.source)).toEqual(['run.now', 'impacted.uid']);

    // "As of" a day with nothing due → No.
    const nextYear = `${new Date().getFullYear() + 1}-01-15 10:00`;
    const asOf = (await jsonOf<{ preview: PreviewResult }>(await api(`/${id}/nodes/n2/preview`, { method: 'POST', body: JSON.stringify({ record: S_VALUE, asOf: nextYear, useDraft: true }) }))).preview;
    expect(asOf.value).toBe('no');
    expect(asOf.edge?.label).toBe('No');

    const c2 = await api(`/${id}/nodes/n2/confirm`, { method: 'POST', body: JSON.stringify({ interpretation: 'n2 checks for other inbound shipments due today' }) });
    expect(c2.status, await c2.clone().text()).toBe(200);

    const g3 = await jsonOf<GenerateResult>(
      await api(`/${id}/nodes/n3/generate`, { method: 'POST', body: JSON.stringify({ question: "What is this shipment's shippingCost?", shape: 'template', field: 'shippingCost', record: S_VALUE }) }),
    );
    expect(g3.ok, g3.error).toBe(true);
    expect(g3.preview!.value).toBe('2500');
    expect(g3.preview!.edge?.label).toBe('1000-5000');
    expect(g3.preview!.ancestors).toEqual([expect.objectContaining({ nodeId: 'n2', value: 'yes', leadsHere: true })]);

    const nullCost = (await jsonOf<{ preview: PreviewResult }>(await api(`/${id}/nodes/n3/preview`, { method: 'POST', body: JSON.stringify({ record: S_NULL, useDraft: true }) }))).preview;
    expect(nullCost.value).toBe('');
    expect(nullCost.outcome).toBe('undetermined');

    const c3 = await jsonOf<{ process: ProcessCase }>(await api(`/${id}/nodes/n3/confirm`, { method: 'POST', body: '{}' }));
    expect(c3.process.nodeStatus.n3?.status).toBe('confirmed');
    expect(c3.process.nodeLogic.n3!.variableName).toMatch(/^[a-z][A-Za-z0-9]*$/);
  }, 120_000);

  it('refuses SQL that is not read-only, and a leftover preview value', async () => {
    const del = await jsonOf<GenerateResult>(
      await api(`/${id}/nodes/n3/generate`, { method: 'POST', body: JSON.stringify({ question: 'x', shape: 'scalar', manualSql: 'DELETE FROM SC_Data.SupplyShipment', record: S_VALUE }) }),
    );
    expect(del.ok).toBe(false);
    expect(del.reason).toBe('not-select');
    const left = await jsonOf<GenerateResult>(
      await api(`/${id}/nodes/n3/generate`, {
        method: 'POST',
        body: JSON.stringify({ question: 'x', shape: 'scalar', manualSql: `SELECT shippingCost AS answer FROM SC_Data.SupplyShipment WHERE UPPER(uid) = UPPER('${S_VALUE.toLowerCase()}')`, record: S_VALUE }),
      }),
    );
    expect(left.ok).toBe(false);
    expect(left.reason).toBe('leftover-value');
    // The confirmed n3 is untouched by failed attempts (the draft is only replaced on success).
    const c = (await jsonOf<{ process: ProcessCase }>(await api(`/${id}`))).process;
    expect(c.nodeStatus.n3?.status).toBe('confirmed');
  }, 60_000);

  it('deploys v1 through the executor; a stale planHash is refused', async () => {
    const stale = await api(`/${id}/deploy`, { method: 'POST', body: JSON.stringify({ planHash: 'sha256:stale' }) });
    expect(stale.status).toBe(409);

    const plan = (await jsonOf<{ plan: DeployPlan }>(await api(`/${id}/plan`))).plan;
    expect(plan.blockers, JSON.stringify(plan.blockers)).toEqual([]);
    expect(plan.mode).toBe('create');
    expect(plan.actions.map((a) => a.op)).toEqual(expect.arrayContaining(['dryCompile', 'importCompile', 'addItem', 'enableItem', 'verify', 'recordRevision']));
    const res = await api(`/${id}/deploy`, { method: 'POST', body: JSON.stringify({ planHash: plan.planHash }) });
    const r = await jsonOf<DeployResult>(res);
    expect(r.ok, JSON.stringify(r.steps)).toBe(true);
    expect(r.rev).toBe(1);
    expect(r.state).toBe('deployed');

    const again = (await jsonOf<{ plan: DeployPlan }>(await api(`/${id}/plan`))).plan;
    expect(again.mode).toBe('noop');
    // The candidate class was deleted; the real one exists.
    const candidates = await app.iris.atelier.query("SELECT Name FROM %Dictionary.ClassDefinition WHERE Name %STARTSWITH ?", [`SC.Workbench.Process${id}.Candidate.`]);
    expect(candidates).toEqual([]);
  }, 240_000);

  it('runs a real analysis: the expected branch, a full trace, and the same result every time', async () => {
    const issue = `${P}-I1`;
    await createIssue(issue, S_VALUE);
    const live = await runAnalysis(issue);
    expect(live.stage).toBe('completed');
    expect(live.analysis!.recommendation).toBe('Route to alternate warehouse dock');
    expect(live.analysis!.supportingData).toContain('[n2');
    expect(live.steps.map((s) => s.nodeId)).toEqual(['load', 'n2', 'n3', 'n6', 'finalise']);
    expect(live.revision).toEqual({ caseId: id, rev: 1, itemName: ITEM });
    const n2 = live.steps.find((s) => s.nodeId === 'n2')!;
    expect((n2.output as { value: string }).value).toBe('yes');
    expect((n2.input as { params: { source: string; value: string }[] }).params[1]).toEqual({ source: 'impacted.uid', value: S_VALUE });
    const n3 = live.steps.find((s) => s.nodeId === 'n3')!;
    expect(String((n3.output as { value: unknown }).value)).toBe('2500');

    const second = await runAnalysis(issue);
    expect(second.analysis!.id).not.toBe(live.analysis!.id);
    expect(second.analysis!.recommendation).toBe(live.analysis!.recommendation);
    const values = (l: LiveAnalysis) => l.steps.filter((s) => s.kind === 'decision').map((s) => (s.output as { value: unknown }).value);
    expect(values(second)).toEqual(values(live));

    const runs = await jsonOf<{ runs: { analysisId: number; rev: number | null; outcomeNode: string | null }[] }>(await api(`/${id}/runs`));
    expect(runs.runs.slice(0, 2).map((r) => r.outcomeNode)).toEqual(['n6', 'n6']);
  }, 360_000);

  it('a NULL shipping cost ends as Undetermined, and the analysis is still completed', async () => {
    const issue = `${P}-I3`;
    await createIssue(issue, S_NULL);
    const live = await runAnalysis(issue);
    expect(live.stage).toBe('completed');
    expect(live.analysis!.recommendation).toBe('Undetermined: review manually');
    expect(live.steps.map((s) => s.nodeId)).toEqual(['load', 'n2', 'n3', 'undetermined:n3', 'finalise']);
  }, 200_000);

  it('closes an issue only with a valid comment, and confirms the close by re-reading it', async () => {
    const issue = `${P}-I1`;
    const close = (comment: unknown) =>
      fetch(`${app.base}/api/issues/${encodeURIComponent(issue)}/close`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ comment }) });
    expect((await close('')).status).toBe(400);
    expect((await close('x'.repeat(600))).status).toBe(400);
    const ok = await close('Accepted recommendation: Route to alternate warehouse dock');
    expect(ok.status, await ok.clone().text()).toBe(200);
    const body = await jsonOf<{ issue: { status: string; resolutionNote: string } }>(ok);
    expect(body.issue.status).toBe('Closed');
    expect(body.issue.resolutionNote).toBe('Accepted recommendation: Route to alternate warehouse dock');
    const again = await close('again');
    expect(again.status).toBe(400);
  }, 60_000);

  it('a leaf-text change needs no AI and deploys as v2; the next run uses it', async () => {
    const current = (await jsonOf<{ process: ProcessCase }>(await api(`/${id}`))).process;
    const def = { ...current.definition, nodes: current.definition.nodes.map((n) => (n.id === 'n6' ? { ...n, text: 'Route to dock B' } : n)) };
    const saved = await api(`/${id}`, { method: 'PUT', body: JSON.stringify({ definition: def }) });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect((await jsonOf<{ process: ProcessCase }>(saved)).process.state).toBe('modified');

    // A save from a copy older than the last save is refused (another tab), not applied over it.
    const stale = await api(`/${id}`, { method: 'PUT', body: JSON.stringify({ definition: { ...def, description: 'stale copy' } }) });
    expect(stale.status).toBe(409);

    const plan = (await jsonOf<{ plan: DeployPlan }>(await api(`/${id}/plan`))).plan;
    expect(plan.mode).toBe('update');
    expect(plan.resolve).toEqual([]);
    expect(plan.changes.map((c) => c.summary).join(' ')).toContain('Route to dock B');
    expect(plan.actions.map((a) => a.op)).toEqual(['dryCompile', 'disableItem', 'importCompile', 'enableItem', 'verify', 'recordRevision']);
    const r = await jsonOf<DeployResult>(await api(`/${id}/deploy`, { method: 'POST', body: JSON.stringify({ planHash: plan.planHash }) }));
    expect(r.ok, JSON.stringify(r.steps)).toBe(true);
    expect(r.rev).toBe(2);

    const issue = `${P}-I4`;
    await createIssue(issue, S_VALUE);
    const live = await runAnalysis(issue);
    expect(live.analysis!.recommendation).toBe('Route to dock B');
    expect(live.revision?.rev).toBe(2);
  }, 360_000);

  it('a change made directly in SCO is drift: a blocker until the user overrides it', async () => {
    const c = (await jsonOf<{ process: ProcessCase }>(await api(`/${id}`))).process;
    const source = await app.iris.atelier.readClass(c.className);
    const edited = source.replace('/// Generated by SCO Workbench', '/// Edited in Studio.\n/// Generated by SCO Workbench');
    const imp = await app.iris.atelier.importAndCompile(c.className, edited);
    expect(imp.ok, imp.errors.join('; ')).toBe(true);
    const plan = (await jsonOf<{ plan: DeployPlan }>(await api(`/${id}/plan`))).plan;
    expect(plan.blockers.map((b) => b.code)).toContain('DRIFT');
    const refused = await api(`/${id}/deploy`, { method: 'POST', body: JSON.stringify({ planHash: plan.planHash }) });
    expect(refused.status).toBe(400);
    const r = await jsonOf<DeployResult>(await api(`/${id}/deploy`, { method: 'POST', body: JSON.stringify({ planHash: plan.planHash, overrideDrift: true }) }));
    expect(r.ok, JSON.stringify(r.steps)).toBe(true);
    expect(r.steps[0]!.op).toBe('overrideDrift');
  }, 240_000);

  it('deletes the process: the item and every generated class leave SCO, the history stays', async () => {
    // Its own test issues use it; afterAll removes them, so the delete leaves them alone.
    const res = await api(`/${id}?clearDependencies=false`, { method: 'DELETE' });
    const r = await jsonOf<{ ok: boolean; steps: { op: string }[]; error?: string }>(res);
    expect(r.ok, r.error).toBe(true);
    expect(r.steps.map((s) => s.op)).toEqual(['disableItem', 'removeItem', 'deleteClasses']);
    const status = getProductionStatus(app.iris.native);
    expect(listConfigItems(app.iris.native, status.productionName!).some((i) => i.name === ITEM)).toBe(false);
    const left = await app.iris.atelier.query('SELECT Name FROM %Dictionary.ClassDefinition WHERE Name %STARTSWITH ?', [`SC.Workbench.Process${id}.`]);
    expect(left).toEqual([]);
    const revs = await jsonOf<{ revisions: unknown[] }>(await api(`/${id}/revisions`));
    expect(revs.revisions.length).toBeGreaterThanOrEqual(2);
    expect((await api(`/${id}/plan`)).status).toBe(404);
  }, 240_000);
});
