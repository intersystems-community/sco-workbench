/**
 * The user's go-ahead, asked by the tools themselves (process-approval.ts): a
 * decision's SQL is saved only when the user confirms it in plain words, and a
 * deploy or delete runs only when the user approves the plan. The assistant cannot
 * skip these by not asking.
 */
import { describe, it, expect, vi } from 'vitest';
import { openDatabase } from '../../src/db/sqlite.js';
import { ProcessService } from '../../src/process/process-service.js';
import { processTools } from '../../src/tools/process-tools.js';
import { sampleDefinitionInput, sampleLogic } from '../../src/process/sample-process.js';
import type { QuestionBroker, AskAnswers, AskQuestion } from '../../src/server/question.js';
import type { ProcessRuntime } from '../../src/process/runtime.js';
import type { DeployPlan } from '../../src/process/api-models.js';
import type { IrisServices } from '../../src/iris/index.js';
import type { SqlRunner } from '../../src/process/sql/runner.js';

const runner: SqlRunner = { run: async () => ({ ok: true, columns: ['answer'], rows: [{ answer: 1 }], ms: 1 }), prepareError: async () => null, now: async () => '2026-10-22 09:00:00' };

function questions(answer: AskAnswers | null) {
  const asked: AskQuestion[][] = [];
  const broker = { ask: vi.fn(async (qs: AskQuestion[]) => (asked.push(qs), answer)) } as unknown as QuestionBroker;
  return { broker, asked };
}

const plan = (over: Partial<DeployPlan> = {}): DeployPlan =>
  ({
    caseId: '1', mode: 'create', currentRev: null, targetRev: 1, resolve: [], changes: [{ summary: 'New process with 2 decisions' }],
    blockers: [], warnings: [{ code: 'KPI_REFERENCES', detail: 'KPI "Low stock" sends its issues here.' }],
    actions: [{ op: 'dryCompile', class: 'X', detail: 'Test-compile the new version' }, { op: 'addItem', item: 'LowInventory', class: 'X', poolSize: 2, enabled: true, detail: 'Add LowInventory (pool size 2)' }],
    observed: {} as DeployPlan['observed'], settingsOnly: false, planHash: 'sha256:abc', computedAt: '2026-10-22T09:00:00Z', ...over,
  }) as DeployPlan;

function setup(answer: AskAnswers | null, withBroker = true) {
  const service = new ProcessService({ iris: {} as IrisServices, db: openDatabase(':memory:'), runner });
  const c = service.create(sampleDefinitionInput());
  const logic = sampleLogic(service.record(c.id).definition);
  // n2 has new SQL waiting for its test: what the user is asked about.
  service.repo.setLogic(c.id, logic, { n2: { ...logic.n2!, confirmedAt: '', interpretation: 'n2 reads the shipment status.', decisionSummary: 'Yes when the shipment arrived by its committed arrival.' } });
  const confirm = vi.spyOn(service, 'confirm').mockImplementation(async () => service.get(c.id));
  const executor = {
    plan: vi.fn(async () => plan({ caseId: c.id })),
    deploy: vi.fn(async () => ({ ok: true, caseId: c.id, mode: 'create', rev: 1, state: 'deployed', steps: [] })),
    deletePlan: vi.fn(async () => ({ itemName: 'ExampleLateSupplyShipment', blockers: [], warnings: [] })),
    delete: vi.fn(async () => ({ ok: true, caseId: c.id, steps: [], warnings: [] })),
  };
  const q = questions(answer);
  const tools = processTools({ service, executor } as unknown as ProcessRuntime, withBroker ? q.broker : undefined);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await tools.find((t) => t.name === name)!.handler(args as never, undefined);
    return { isError: !!res.isError, body: JSON.parse((res.content[0] as { text: string }).text) };
  };
  return { id: c.id, service, confirm, executor, call, ...q };
}

const yes = (header: string, label: string): AskAnswers => ({ [header]: { selected: [label] } });

describe('sco_save_node_logic asks the user to confirm the decision', () => {
  it('asks one short question (the details are the assistant\'s chat message above) and saves on "Correct — save it"', async () => {
    const s = setup(yes('Check n2', 'Correct — save it'));
    const r = await s.call('sco_save_node_logic', { caseId: s.id, nodeId: 'n2' });
    expect(r.isError).toBe(false);
    expect(s.confirm).toHaveBeenCalledTimes(1);
    expect(s.asked).toEqual([[{ header: 'Check n2', question: 'Is n2 correct as described above?', options: [
      { label: 'Correct — save it', description: 'Every analysis runs this SQL.' },
      { label: 'Needs a change', description: 'Type what is wrong; the Workbench Bot revises it.' },
    ] }]]);
  });

  it('new SQL never run (edited by hand): the record the user saw it on is what confirm runs and records as its test', async () => {
    const s = setup(yes('Check n2', 'Correct — save it'));
    const d = s.service.record(s.id).drafts.n2!;
    s.service.repo.setDrafts(s.id, { n2: { ...d, preview: undefined, answersEdited: true } });
    expect((await s.call('sco_save_node_logic', { caseId: s.id, nodeId: 'n2', record: 'SS-1044' })).isError).toBe(false);
    expect(s.confirm).toHaveBeenLastCalledWith(s.id, 'n2', expect.objectContaining({ testedOn: { record: 'SS-1044' } }));
  });

  it('a draft already previewed keeps its own test record: the record passed is not used', async () => {
    const s = setup(yes('Check n2', 'Correct — save it'));
    const d = s.service.record(s.id).drafts.n2!;
    s.service.repo.setDrafts(s.id, { n2: { ...d, preview: { record: 'SS-7', asOf: '2026-10-22 09:00:00', value: '1', outcome: 'edge', ranAt: '2026-10-22T09:00:00Z' } as never } });
    await s.call('sco_save_node_logic', { caseId: s.id, nodeId: 'n2', record: 'SS-1044' });
    expect(s.confirm.mock.calls.at(-1)![2]).not.toHaveProperty('testedOn');
  });

  it('without a plain-words summary there is nothing for the user to judge: it asks for one, and neither asks nor saves', async () => {
    const s = setup(yes('Check n2', 'Correct — save it'));
    const d = s.service.record(s.id).drafts.n2!;
    const { decisionSummary: _s, ...bare } = d;
    s.service.repo.setDrafts(s.id, { n2: bare });
    const r = await s.call('sco_save_node_logic', { caseId: s.id, nodeId: 'n2' });
    expect(r.body.error).toMatch(/sco_set_decision_summary/);
    expect(s.asked).toHaveLength(0);
    expect(s.confirm).not.toHaveBeenCalled();
  });

  it('"Needs a change" with what is wrong: nothing is saved, and the feedback goes back to the assistant', async () => {
    const s = setup({ 'Check n2': { selected: ['Needs a change'], other: 'On time means shipped by the committed ship date' } });
    const r = await s.call('sco_save_node_logic', { caseId: s.id, nodeId: 'n2' });
    expect(r.isError).toBe(true);
    expect(r.body.error).toContain('On time means shipped by the committed ship date');
    expect(r.body).toEqual(expect.objectContaining({ confirmed: false, feedback: 'On time means shipped by the committed ship date' }));
    expect(s.confirm).not.toHaveBeenCalled();
  });

  it('a typed answer is feedback even when "Correct" is ticked; a cancelled question saves nothing', async () => {
    const typed = setup({ 'Check n2': { selected: ['Correct — save it'], other: 'but only delivered shipments' } });
    expect((await typed.call('sco_save_node_logic', { caseId: typed.id, nodeId: 'n2' })).isError).toBe(true);
    expect(typed.confirm).not.toHaveBeenCalled();
    const cancelled = setup(null);
    const r = await cancelled.call('sco_save_node_logic', { caseId: cancelled.id, nodeId: 'n2' });
    expect(r.body.error).toMatch(/did not confirm n2/);
    expect(cancelled.confirm).not.toHaveBeenCalled();
  });

  it('a summary passed to the save is stored before the user is asked', async () => {
    const s = setup(yes('Check n2', 'Correct — save it'));
    await s.call('sco_save_node_logic', { caseId: s.id, nodeId: 'n2', decisionSummary: 'Yes when it shipped by its committed ship date.' });
    expect(s.service.record(s.id).drafts.n2!.decisionSummary).toBe('Yes when it shipped by its committed ship date.');
    expect(s.asked).toHaveLength(1);
  });

  it('with nobody to ask (no chat), it saves as before', async () => {
    const s = setup(null, false);
    expect((await s.call('sco_save_node_logic', { caseId: s.id, nodeId: 'n2' })).isError).toBe(false);
    expect(s.confirm).toHaveBeenCalled();
  });
});

describe('sco_deploy_process asks the user to approve the plan', () => {
  it('asks one short question about the plan written above, and deploys on "Deploy"', async () => {
    const s = setup(yes('Deploy', 'Deploy'));
    const r = await s.call('sco_deploy_process', { caseId: s.id, planHash: 'sha256:abc' });
    expect(r.isError).toBe(false);
    expect(s.executor.deploy).toHaveBeenCalledWith(s.id, 'sha256:abc', expect.anything());
    const q = s.asked[0]![0]!;
    expect(q.question).toBe('Create ExampleLateSupplyShipment v1 in SCO, as planned above?');
    expect(q.options.map((o) => o.label)).toEqual(['Deploy', 'Cancel']);
  });

  it('Cancel: SCO is not touched', async () => {
    const s = setup(yes('Deploy', 'Cancel'));
    const r = await s.call('sco_deploy_process', { caseId: s.id, planHash: 'sha256:abc' });
    expect(r.isError).toBe(true);
    expect(r.body).toEqual(expect.objectContaining({ deployed: false }));
    expect(s.executor.deploy).not.toHaveBeenCalled();
  });

  it('a plan that changed since it was shown is not asked about: re-plan first', async () => {
    const s = setup(yes('Deploy', 'Deploy'));
    const r = await s.call('sco_deploy_process', { caseId: s.id, planHash: 'sha256:old' });
    expect(r.body.error).toMatch(/plan changed/);
    expect(s.asked).toHaveLength(0);
    expect(s.executor.deploy).not.toHaveBeenCalled();
  });
});

describe('sco_delete_process asks the user to approve the delete', () => {
  it('deletes on "Delete", not on "Cancel"', async () => {
    const ok = setup(yes('Delete', 'Delete'));
    expect((await ok.call('sco_delete_process', { caseId: ok.id })).isError).toBe(false);
    expect(ok.executor.delete).toHaveBeenCalled();
    expect(ok.asked[0]![0]!.question).toBe('Delete ExampleLateSupplyShipment, as described above?');
    const no = setup(yes('Delete', 'Cancel'));
    expect((await no.call('sco_delete_process', { caseId: no.id })).body).toEqual(expect.objectContaining({ deleted: false }));
    expect(no.executor.delete).not.toHaveBeenCalled();
  });

  it('a delete that cannot happen now says why without asking', async () => {
    const s = setup(yes('Delete', 'Delete'));
    s.executor.deletePlan.mockResolvedValueOnce({ itemName: 'X', blockers: [{ code: 'ANALYSES_RUNNING', detail: '1 analysis is running.' }], warnings: [] } as never);
    const r = await s.call('sco_delete_process', { caseId: s.id, clearDependencies: false });
    expect(r.body.error).toContain('1 analysis is running.');
    expect(s.asked).toHaveLength(0);
    expect(s.executor.delete).not.toHaveBeenCalled();
  });
});
