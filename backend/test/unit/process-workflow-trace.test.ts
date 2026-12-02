import { describe, it, expect, vi } from 'vitest';
import { readLiveAnalysis, stageOf, taskOf } from '../../src/iris/run-trace-ops.js';
import { decideWorkflow } from '../../src/process/workflow-decide.js';
import type { AnalysisRow, RunStepDto } from '../../src/process/api-models.js';
import type { SqlQuerier } from '../../src/iris/schema-ops.js';
import { ConflictError, ValidationError } from '../../src/iris/iris-error.js';

const row = (status: string): AnalysisRow => ({
  id: 1, runSequence: 1, processName: 'ApprovalBP', status, statusMessage: null, recommendation: null, supportingData: null, sessionId: 9, createdAt: null,
});
const wfStep = (status: RunStepDto['status'], output: unknown = { taskId: '23' }): RunStepDto => ({
  id: '5', nodeId: 'n3', kind: 'workflow', label: 'Approve expediting?', status, startedAt: '2026-11-02 20:14:14.495', endedAt: null, durationMs: null,
  input: { task: 'Approve expediting this shipment by air?', options: [{ key: 'A', text: 'Approve expedite' }, { key: 'B', text: 'Reject' }], assignee: 'superuser' },
  output,
});
const done: RunStepDto = { ...wfStep('done'), id: '1', nodeId: 'load', kind: 'system', label: 'Load' };

describe('a run waiting for a person', () => {
  it('is "awaiting" while the workflow step waits, linked or about to be', () => {
    expect(stageOf(row('workflow'), [done, wfStep('waiting')])).toBe('awaiting');
    // Sent, not linked yet (the run links it within a second).
    expect(stageOf(row('running custom bp'), [done, wfStep('running', {})])).toBe('awaiting');
  });

  it('is no longer awaiting once decided, cancelled or finished', () => {
    expect(stageOf(row('completed'), [done, wfStep('done')])).toBe('completed');
    expect(stageOf(row('terminated'), [done, wfStep('cancelled')])).toBe('failed');
    expect(stageOf(row('running custom bp'), [done, wfStep('done')])).toBe('running');
    // SCO's own workflow status for a process the Workbench did not build stays "running".
    expect(stageOf(row('workflow'), [], false)).toBe('running');
  });

  it('reads the task from what the run recorded', () => {
    expect(taskOf([done, wfStep('waiting')])).toEqual({
      nodeId: 'n3',
      text: 'Approve expediting this shipment by air?',
      options: [{ key: 'A', text: 'Approve expedite' }, { key: 'B', text: 'Reject' }],
      // The task went to the role, whoever a v4 run recorded as its user.
      role: 'SCO Workbench Admin',
      taskId: '23',
      since: '2026-11-02 20:14:14.495',
    });
    expect(taskOf([done, { ...wfStep('waiting'), input: 'garbage', output: null }])).toMatchObject({ text: 'Approve expediting?', options: [], taskId: null });
    expect(taskOf([done, wfStep('done')])).toBeUndefined();
  });
});

function sco(status: string, steps: RunStepDto[]): SqlQuerier {
  return {
    query: async <Row>(sql: string) => {
      if (/FROM SC_Data\.Issue WHERE uid/.test(sql)) return [{ ID: 7 }] as Row[];
      if (/GETUTCDATE/.test(sql)) return [{ n: '2026-11-02 20:15:00' }] as Row[];
      if (/IssueAnalysis WHERE issueId/.test(sql)) return [{ ID: 3, runSequence: 1, processName: 'ApprovalBP', status, tSessionId: 9 }] as Row[];
      if (/RunStep/.test(sql)) {
        return steps.map((s, i) => ({ ID: i + 1, nodeId: s.nodeId, kind: s.kind, label: s.label, status: s.status, startedAt: s.startedAt, endedAt: s.endedAt ?? '', durationMs: 0, rev: 1, inputJson: s.input, outputJson: s.output })) as Row[];
      }
      throw new Error(`unexpected SQL ${sql}`);
    },
  };
}
const lookup = (name: string) => (name === 'ApprovalBP' ? { caseId: '4', itemName: name } : null);

describe('the live trace of a waiting run', () => {
  it('says the person must decide, is not terminal, and carries the task', async () => {
    const live = await readLiveAnalysis(sco('workflow', [done, wfStep('waiting')]), 'WBTEST-4-X', lookup);
    expect(live.stage).toBe('awaiting');
    expect(live.terminal).toBe(false);
    expect(live.headline).toBe('Waiting for your decision on n3 · Approve expediting?');
    expect(live.task?.options.map((o) => o.key)).toEqual(['A', 'B']);
  });

  it('a cancelled task reads as cancelled, not as a failure of the process', async () => {
    const live = await readLiveAnalysis(sco('terminated', [done, wfStep('cancelled')]), 'WBTEST-4-X', lookup);
    expect(live.stage).toBe('failed');
    expect(live.headline).toBe('Cancelled: the decision on n3 was not taken (the issue was run again or closed)');
    expect(live.task).toBeUndefined();
  });
});

describe('deciding (through IRIS Workflow: Admin.Decide)', () => {
  const port = (answer = 'OK') => vi.fn(async (_a: number, _t: string, _o: string) => answer);

  it('passes the analysis, the task and the chosen key, upper-cased', async () => {
    const decide = port();
    const out = await decideWorkflow(sco('workflow', [done, wfStep('waiting')]), decide, lookup, 'WBTEST-4-X', ' b ');
    expect(decide).toHaveBeenCalledWith(3, '23', 'B');
    expect(out).toEqual({ uid: 'WBTEST-4-X', nodeId: 'n3', option: 'B', text: 'Reject' });
  });

  it('refuses an option the task does not offer, naming the ones it does', async () => {
    const decide = port();
    await expect(decideWorkflow(sco('workflow', [done, wfStep('waiting')]), decide, lookup, 'WBTEST-4-X', 'C')).rejects.toThrow(ValidationError);
    await expect(decideWorkflow(sco('workflow', [done, wfStep('waiting')]), decide, lookup, 'WBTEST-4-X', 'C')).rejects.toThrow('offers A, B, not "C"');
    expect(decide).not.toHaveBeenCalled();
  });

  it('refuses a run that is not waiting: finished, cancelled, or never asked', async () => {
    const decide = port();
    for (const [status, steps] of [
      ['completed', [done, wfStep('done')]],
      ['terminated', [done, wfStep('cancelled')]],
      ['running custom bp', [done]],
    ] as const) {
      await expect(decideWorkflow(sco(status, [...steps]), decide, lookup, 'WBTEST-4-X', 'A'), status).rejects.toThrow(ConflictError);
    }
    expect(decide).not.toHaveBeenCalled();
  });

  it('refuses a task the run has not linked yet', async () => {
    const decide = port();
    await expect(decideWorkflow(sco('running custom bp', [done, wfStep('running', {})]), decide, lookup, 'WBTEST-4-X', 'A')).rejects.toThrow('not ready yet');
    expect(decide).not.toHaveBeenCalled();
  });

  it('reports SCO’s refusal (a task already decided in the inbox, say) as a conflict', async () => {
    const decide = port('The workflow task 23 was already decided.');
    const err = await decideWorkflow(sco('workflow', [done, wfStep('waiting')]), decide, lookup, 'WBTEST-4-X', 'A').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(String((err as Error).message)).toContain('already decided');
  });
});

describe('deciding from the Test tab', () => {
  it('only on the Test tab’s own issues', async () => {
    const { decideTestIssue } = await import('../../src/process/test-issues.js');
    const rt = { service: { record: () => ({}) } } as never;
    await expect(decideTestIssue(rt, '4', 'WBTEST-5-ABC', { option: 'A' })).rejects.toThrow('is not a test issue of this process');
    await expect(decideTestIssue(rt, '4', 'ISSUE-1', { option: 'A' })).rejects.toThrow(ValidationError);
    await expect(decideTestIssue(rt, '4', 'WBTEST-4-ABC', {})).rejects.toThrow('Choose one of the task’s options');
  });
});
