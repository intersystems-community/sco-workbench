/**
 * A process with two Workflow nodes end to end on a live SCO (design 2026-11-02): deploy
 * it (the plan sets up the workflow item and its role), run it on a playground issue, see
 * the run wait for the manager, decide A through the Test tab's route (IRIS Workflow, via
 * SC.Workbench.BP.Admin.Decide), see it wait for finance, decide B, and check the run took
 * A then B and left the issue open. The hard cases: an option the task does not offer, a
 * foreign issue, a second decision on a decided task, Update and Delete while a run waits,
 * and a re-run that cancels the waiting task.
 *
 * Unique item name; self-cleaning (the delete takes the workflow item out with the last
 * workflow process). Live IRIS with SCO required; run via: npm run test:e2e
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootApp, jsonOf, type BootedApp } from '../integration/helpers/iris-app.js';
import { uniqueSuffix } from '../integration/helpers/provision.js';
import type { DeployPlan, DeployResult, LiveAnalysis, ProcessCase } from '../../src/process/api-models.js';
import { getProductionStatus, listConfigItems } from '../../src/iris/production-ops.js';
import { WORKFLOW_ITEM } from '../../src/process/process-generator.js';

const SUFFIX = uniqueSuffix();
const ITEM = `WorkflowE2E${SUFFIX}`;
/** Its own shipment: a clean SCO (CI) has none to borrow. */
const RECORD = `WBWFL-${SUFFIX}-S1`;

const definition = {
  itemName: ITEM,
  binding: { impactedObjectType: 'SupplyShipment' },
  poolSize: 2,
  sqlGenerator: 'mock',
  nextNodeSeq: 7,
  nodes: [
    { id: 'n1', kind: 'start', text: 'Issue on SupplyShipment' },
    { id: 'n2', kind: 'workflow', text: 'Approve expediting this shipment by air?' },
    { id: 'n3', kind: 'workflow', text: 'Finance: approve the extra cost?' },
    { id: 'n4', kind: 'leaf', text: 'Wait for the next truck' },
    { id: 'n5', kind: 'leaf', text: 'Book the air freight' },
    { id: 'n6', kind: 'leaf', text: 'Ship by truck' },
  ],
  edges: [
    { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0, fallback: false },
    { id: 'e2', from: 'n2', to: 'n3', label: 'Approve expedite', order: 0, fallback: false },
    { id: 'e3', from: 'n2', to: 'n4', label: 'Reject', order: 1, fallback: false },
    { id: 'e4', from: 'n3', to: 'n5', label: 'Approve', order: 0, fallback: false },
    { id: 'e5', from: 'n3', to: 'n6', label: 'Reject', order: 1, fallback: false },
  ],
};

describe('a Workflow node, deployed and decided from the playground (live)', () => {
  let app: BootedApp;
  let id = '';
  let record = '';
  const created: string[] = [];

  const api = (path: string, init: RequestInit = {}) =>
    fetch(`${app.base}/api/processes${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) } });
  const post = (path: string, body: unknown) => api(path, { method: 'POST', body: JSON.stringify(body) });
  const live = async (uid: string) => (await jsonOf<{ live: LiveAnalysis }>(await fetch(`${app.base}/api/issues/${encodeURIComponent(uid)}/analysis/live`))).live;
  const issueStatus = async (uid: string) => (await app.iris.atelier.query<{ s: string }>('SELECT status AS s FROM SC_Data.Issue WHERE uid = ?', [uid]))[0]?.s;
  /**
   * The issue's status once it reaches `want` (else its last one, for the assertion). The run
   * saves the analysis and then the issue (AskWaiting), so a run seen waiting can still show
   * the issue in its previous status for a moment.
   */
  async function issueStatusBecomes(uid: string, want: string, timeoutMs = 15_000): Promise<string | undefined> {
    const t0 = Date.now();
    let last = await issueStatus(uid);
    while (last !== want && Date.now() - t0 < timeoutMs) {
      await new Promise((r) => setTimeout(r, 500));
      last = await issueStatus(uid);
    }
    return last;
  }

  async function waitFor(uid: string, done: (l: LiveAnalysis) => boolean, what: string, timeoutMs = 180_000): Promise<LiveAnalysis> {
    const t0 = Date.now();
    let last: LiveAnalysis | null = null;
    while (Date.now() - t0 < timeoutMs) {
      last = await live(uid);
      if (done(last)) return last;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`${uid} never ${what}: ${last?.stage} ${last?.headline}`);
  }

  async function newIssueRunning(): Promise<string> {
    const r = await post(`/${id}/test-issues`, { record, severity: 2, urgency: 2 });
    expect(r.status, await r.clone().text()).toBe(201);
    const { uid } = await jsonOf<{ uid: string }>(r);
    created.push(uid);
    const run = await post(`/${id}/test-issues/${encodeURIComponent(uid)}/run`, {});
    expect(run.status, await run.clone().text()).toBe(200);
    return uid;
  }

  beforeAll(async () => {
    // Human decision nodes are off unless WORKFLOW_ENABLED=1 (SC-2864): this suite tests them.
    app = bootApp({ WORKFLOW_ENABLED: '1' });
    expect(getProductionStatus(app.iris.native).running, 'the SCO production must be running').toBe(true);
    await app.iris.atelier.query("INSERT INTO SC_Data.SupplyShipment (uid, status, committedTimeOfArrival) VALUES (?, 'Shipped', GETDATE())", [RECORD]);
    record = RECORD;
  }, 60_000);

  afterAll(async () => {
    if (!app) return;
    try {
      for (const uid of created) {
        await fetch(`${app.base}/api/issues/${encodeURIComponent(uid)}/close`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ comment: 'e2e cleanup' }) }).catch(() => undefined);
      }
      for (const uid of created) await api(`/${id}/test-issues/${encodeURIComponent(uid)}`, { method: 'DELETE' }).catch(() => undefined);
      if (id) await api(`/${id}`, { method: 'DELETE' }).catch(() => undefined);
      await app.iris.atelier.query('DELETE FROM SC_Data.SupplyShipment WHERE uid = ?', [RECORD]).catch(() => undefined);
    } finally {
      await app.close();
    }
  }, 300_000);

  it('the plan sets up the workflow item and its user; the deploy runs', async () => {
    const r = await post('', { definition });
    expect(r.status, await r.clone().text()).toBe(201);
    const c = (await jsonOf<{ process: ProcessCase }>(r)).process;
    id = c.id;
    expect(c.validation.ok, JSON.stringify(c.validation.issues)).toBe(true);
    expect(c.nodeStatus).toEqual({}); // a Workflow needs no SQL
    const plan = (await jsonOf<{ plan: DeployPlan }>(await api(`/${id}/plan`))).plan;
    expect(plan.blockers, JSON.stringify(plan.blockers)).toEqual([]);
    expect(plan.resolve).toEqual([]);
    const items = listConfigItems(app.iris.native, getProductionStatus(app.iris.native).productionName!);
    if (!items.some((i) => i.name === WORKFLOW_ITEM && i.enabled)) expect(plan.actions.map((a) => a.op)).toContain('ensureWorkflow');
    const result = await jsonOf<DeployResult>(await post(`/${id}/deploy`, { planHash: plan.planHash }));
    expect(result.ok, `${result.error} ${JSON.stringify(result.steps)}`).toBe(true);
    // A fresh connection: this one loaded the production before the deploy added the item (its cached copy lacks it).
    const prod = getProductionStatus(app.iris.native).productionName!;
    const after = await app.iris.native.withFreshConnection((n) => listConfigItems(n, prod));
    expect(after.find((i) => i.name === WORKFLOW_ITEM)?.enabled).toBe(true);
  }, 400_000);

  it('a run waits for the person, with the task and its options; the process counts it', async () => {
    const uid = await newIssueRunning();
    const l = await waitFor(uid, (x) => x.stage === 'awaiting' && x.analysis?.status === 'workflow', 'waited for a decision');
    expect(l.terminal).toBe(false);
    expect(l.headline).toContain('Waiting for your decision on n2');
    expect(l.task).toMatchObject({ nodeId: 'n2', text: 'Approve expediting this shipment by air?', options: [{ key: 'A', text: 'Approve expedite' }, { key: 'B', text: 'Reject' }] });
    expect(l.task!.taskId).toBeTruthy();
    expect(await issueStatusBecomes(uid, 'workflow')).toBe('workflow');
    const c = (await jsonOf<{ process: ProcessCase }>(await api(`/${id}`))).process;
    expect(c.waitingDecisions).toBe(1);
  }, 300_000);

  it('the hard cases: an option the task does not offer, a foreign issue, Update and Delete while it waits', async () => {
    const uid = created[0]!;
    const bad = await post(`/${id}/test-issues/${encodeURIComponent(uid)}/decide`, { option: 'C' });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('offers A, B');
    const foreign = await post(`/${id}/test-issues/${encodeURIComponent('ISSUE-NOT-OURS')}/decide`, { option: 'A' });
    expect(foreign.status).toBe(400);
    // Update: blocked while the run waits.
    const c = (await jsonOf<{ process: ProcessCase }>(await api(`/${id}`))).process;
    const edited = { ...c.definition, nodes: c.definition.nodes.map((n) => (n.id === 'n4' ? { ...n, text: 'Wait for tomorrow’s truck' } : n)) };
    expect((await api(`/${id}`, { method: 'PUT', body: JSON.stringify({ definition: edited }) })).status).toBe(200);
    const plan = (await jsonOf<{ plan: DeployPlan }>(await api(`/${id}/plan`))).plan;
    expect(plan.blockers.map((b) => b.code)).toContain('WORKFLOW_WAITING');
    // Delete: blocked too.
    const del = await jsonOf<{ blockers: { code: string }[] }>(await api(`/${id}/delete-plan`));
    expect(del.blockers.map((b) => b.code)).toContain('WORKFLOW_WAITING');
  }, 120_000);

  it('two people in turn: the manager chooses A, then finance chooses B; the issue ends open', async () => {
    const uid = created[0]!;
    // The manager's task, read before deciding: the run may reach finance's before a read after it.
    const waiting = (await live(uid)).task;
    expect(waiting?.nodeId).toBe('n2');
    const first = waiting!.taskId;
    const r = await post(`/${id}/test-issues/${encodeURIComponent(uid)}/decide`, { option: 'a' });
    expect(r.status, await r.clone().text()).toBe(200);
    expect(await jsonOf(r)).toMatchObject({ nodeId: 'n2', option: 'A', text: 'Approve expedite' });
    // The run goes on to finance's task, a new one.
    const second = await waitFor(uid, (x) => x.stage === 'awaiting' && x.task?.nodeId === 'n3', 'waited for finance', 60_000);
    expect(second.task!.taskId).not.toBe(first);
    expect(second.task!.options.map((o) => o.text)).toEqual(['Approve', 'Reject']);
    expect(await issueStatusBecomes(uid, 'workflow')).toBe('workflow');
    // Finance chooses B.
    const r2 = await post(`/${id}/test-issues/${encodeURIComponent(uid)}/decide`, { option: 'B' });
    expect(r2.status, await r2.clone().text()).toBe(200);
    const l = await waitFor(uid, (x) => x.terminal, 'finished');
    expect(l.stage, l.headline).toBe('completed');
    expect(l.analysis!.recommendation).toBe('Ship by truck');
    const wf = l.steps.filter((s) => s.kind === 'workflow');
    expect(wf.map((s) => [s.nodeId, s.status, (s.output as { value?: string }).value])).toEqual([['n2', 'done', 'A'], ['n3', 'done', 'B']]);
    expect((wf[0]!.output as { decidedBy?: string }).decidedBy?.toLowerCase()).toBeTruthy();
    expect(l.steps.map((s) => s.nodeId)).toContain('n6');
    expect(await issueStatus(uid)).toBe('open');
    // Deciding again: nothing waits any more.
    const again = await post(`/${id}/test-issues/${encodeURIComponent(uid)}/decide`, { option: 'A' });
    expect(again.status).toBe(409);
  }, 400_000);

  it('running the issue again while it waits cancels the task; that run ends without a recommendation', async () => {
    const uid = await newIssueRunning();
    const first = await waitFor(uid, (x) => x.stage === 'awaiting' && x.analysis?.status === 'workflow', 'waited for a decision');
    const run = await post(`/${id}/test-issues/${encodeURIComponent(uid)}/run`, {});
    expect(run.status, await run.clone().text()).toBe(200);
    // The re-run starts and waits on its own task; the first run was cancelled.
    await waitFor(uid, (x) => x.analysis?.id !== first.analysis!.id && x.stage === 'awaiting', 'waited again on the re-run', 240_000);
    const [old] = await app.iris.atelier.query<{ s: string; reco: string }>(
      'SELECT status AS s, recommendation AS reco FROM SC_Core_Data_Internal.IssueAnalysis WHERE ID = ?',
      [first.analysis!.id],
    );
    expect(old!.s).toBe('terminated');
    expect(old!.reco ?? '').toBe('');
  }, 400_000);
});
