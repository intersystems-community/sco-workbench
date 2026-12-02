import { describe, it, expect, vi, afterEach } from 'vitest';
import { readLiveAnalysis, readRuns, stageOf } from '../../src/iris/run-trace-ops.js';
import { ScbiIssueClient } from '../../src/iris/scbi-issue-client.js';
import type { AnalysisRow, RunStepDto } from '../../src/process/api-models.js';
import type { SqlQuerier } from '../../src/iris/schema-ops.js';

const row = (status: string): AnalysisRow => ({
  id: 1, runSequence: 1, processName: 'P', status, statusMessage: null, recommendation: null, supportingData: null, sessionId: null, createdAt: null,
});
const step = (status: RunStepDto['status']): RunStepDto => ({
  id: '1', nodeId: 'n2', kind: 'decision', label: 'x', status, startedAt: '2026-10-15 09:30:00.000', endedAt: null, durationMs: null, input: null, output: null,
});

describe('stageOf (design §13.2)', () => {
  it.each([
    [null, [], 'none'],
    ['created', [], 'queued'],
    ['in progress', [], 'dispatching'],
    ['running custom bp', [], 'waiting'],
    ['running custom bp', [step('running')], 'running'],
    ['completed', [step('done')], 'completed'],
    ['failed', [], 'failed'],
    ['terminated', [], 'failed'],
  ] as const)('%s with %j → %s', (status, steps, stage) => {
    expect(stageOf(status === null ? null : row(status), [...steps])).toBe(stage);
  });

  it('a process built elsewhere writes no steps: once SCO hands it over it is running, not "waiting"', () => {
    expect(stageOf(row('running custom bp'), [], false)).toBe('running');
    expect(stageOf(row('running custom bp'), [], true)).toBe('waiting');
    // SCO's workflow and SAM statuses are runs in progress, not finished ones.
    for (const s of ['workflow', 'awaiting sam run', 'running sam']) expect(stageOf(row(s), [], false), s).toBe('running');
    expect(stageOf(row('completed'), [], false)).toBe('completed');
  });
});

function querier(responses: Array<[RegExp, unknown[]]>): SqlQuerier {
  return {
    query: async <Row>(sql: string) => {
      const hit = responses.find(([re]) => re.test(sql));
      if (!hit) throw new Error(`unexpected SQL: ${sql}`);
      return hit[1] as Row[];
    },
  };
}

describe('readLiveAnalysis', () => {
  it('reads the latest analysis and its steps, parsing JSON whether Atelier parsed it or not', async () => {
    const q = querier([
      [/FROM SC_Data\.Issue WHERE uid/, [{ ID: 7 }]],
      [/GETUTCDATE/, [{ n: '2026-10-15 09:30:00.050' }]],
      [/FROM SC_Core_Data_Internal\.IssueAnalysis WHERE issueId/, [{ ID: 3, runSequence: 2, processName: 'EarlyArrivalBP', status: 'running custom bp', statusMessage: 'Running n2', tSessionId: 0 }]],
      [/FROM SC_Workbench_BP\.RunStep/, [
        { ID: 10, nodeId: 'load', kind: 'system', label: 'Load', status: 'done', startedAt: '2026-10-15 09:30:00.000', endedAt: '2026-10-15 09:30:00.001', durationMs: 1, rev: 4, inputJson: { a: 1 }, outputJson: '{"b":2}' },
        { ID: 11, nodeId: 'n2', kind: 'decision', label: 'More?', status: 'running', startedAt: '2026-10-15 09:30:00.010', endedAt: '', durationMs: 0, rev: 4, inputJson: '', outputJson: '' },
      ]],
    ]);
    const live = await readLiveAnalysis(q, 'I-1', (name) => (name === 'EarlyArrivalBP' ? { caseId: '5', itemName: name } : null));
    expect(live.stage).toBe('running');
    expect(live.terminal).toBe(false);
    expect(live.headline).toBe('n2 · running query (40 ms)');
    expect(live.revision).toEqual({ caseId: '5', rev: 4, itemName: 'EarlyArrivalBP' });
    expect(live.builtByWorkbench).toBe(true);
    expect(live.analysis!.sessionId).toBeNull(); // Atelier's 0 for NULL
    expect(live.steps[0]!.input).toEqual({ a: 1 });
    expect(live.steps[0]!.output).toEqual({ b: 2 });
    expect(live.steps[1]!.durationMs).toBeNull();
  });

  it('an SCO without the system classes still reports the stage, with no steps', async () => {
    const q = querier([
      [/FROM SC_Data\.Issue WHERE uid/, [{ ID: 7 }]],
      [/GETUTCDATE/, [{ n: '2026-10-15 09:30:00' }]],
      [/IssueAnalysis WHERE issueId/, [{ ID: 3, status: 'completed', recommendation: 'Do it' }]],
    ]);
    const failing: SqlQuerier = {
      query: async <Row>(sql: string, p?: unknown[]) => {
        if (/RunStep/.test(sql)) throw new Error("SQLCODE: -30 Table 'SC_WORKBENCH_BP.RUNSTEP' not found");
        return q.query<Row>(sql, p);
      },
    };
    const live = await readLiveAnalysis(failing, 'I-1', () => null);
    expect(live.stage).toBe('completed');
    expect(live.headline).toBe('Completed: Do it');
    expect(live.steps).toEqual([]);
    expect(live.revision).toBeNull();
  });

  it('a process built elsewhere: running with a headline that names it, and flagged as not ours; workflow and SAM say what SCO is waiting on', async () => {
    const at = (status: string) =>
      querier([
        [/FROM SC_Data\.Issue WHERE uid/, [{ ID: 7 }]],
        [/GETUTCDATE/, [{ n: '2026-10-15 09:30:00' }]],
        [/IssueAnalysis WHERE issueId/, [{ ID: 3, processName: 'MyCustomBP', status }]],
        [/FROM SC_Workbench_BP\.RunStep/, []],
      ]);
    const running = await readLiveAnalysis(at('running custom bp'), 'I-1', () => null);
    expect(running.stage).toBe('running');
    expect(running.builtByWorkbench).toBe(false);
    expect(running.headline).toBe("Running MyCustomBP: it was not built in SCO Workbench, so its steps can't be shown");
    expect((await readLiveAnalysis(at('workflow'), 'I-1', () => null)).headline).toBe('Waiting for a workflow task in SCO: MyCustomBP asked a person to decide');
    expect((await readLiveAnalysis(at('running sam'), 'I-1', () => null)).headline).toBe('Running a SAM scenario analysis for MyCustomBP');
  });

  it('a run with steps is ours even when its case is gone', async () => {
    const q = querier([
      [/FROM SC_Data\.Issue WHERE uid/, [{ ID: 7 }]],
      [/GETUTCDATE/, [{ n: '2026-10-15 09:30:00' }]],
      [/IssueAnalysis WHERE issueId/, [{ ID: 3, processName: 'DeletedBP', status: 'completed' }]],
      [/FROM SC_Workbench_BP\.RunStep/, [{ ID: 10, nodeId: 'load', kind: 'system', label: 'Load', status: 'done', startedAt: '2026-10-15 09:30:00.000', endedAt: '2026-10-15 09:30:00.001', durationMs: 1, rev: 2, inputJson: '', outputJson: '' }]],
    ]);
    expect((await readLiveAnalysis(q, 'I-1', () => null)).builtByWorkbench).toBe(true);
  });

  it('an unknown issue is a 404', async () => {
    await expect(readLiveAnalysis(querier([[/SC_Data\.Issue/, []]]), 'nope', () => null)).rejects.toThrow(/No issue/);
  });

  it('readRuns summarises each run from its steps', async () => {
    const q = querier([
      [/TOP 50 a\.ID/, [{ ID: 3, uid: 'I-1', issueStatus: 'Closed', status: 'completed', recommendation: 'R' }]],
      [/GROUP BY analysisId/, [{ analysisId: 3, rev: 2, steps: 5, s: '2026-10-15 09:30:00.000', e: '2026-10-15 09:30:00.040' }]],
      [/kind IN \('leaf', 'outcome'\)/, [{ analysisId: 3, nodeId: 'n6' }]],
    ]);
    expect(await readRuns(q, 'P')).toEqual([
      { analysisId: 3, issueUid: 'I-1', issueStatus: 'Closed', rev: 2, status: 'completed', outcomeNode: 'n6', recommendation: 'R', startedAt: '2026-10-15 09:30:00.000', durationMs: 40, steps: 5 },
    ]);
  });
});

describe('ScbiIssueClient', () => {
  afterEach(() => vi.unstubAllGlobals());
  const client = new ScbiIssueClient({ host: 'h', port: 1, namespace: 'SC', user: 'u', password: 'p' });

  it('re-points an issue by writing it back whole: SCO\'s PUT replaces the issue and needs its uid', async () => {
    const issue = { ID: '7', recordCreatedTime: 't0', lastUpdatedTime: 't1', uid: 'I-1', description: 'd', impactedObjectType: 'SupplyShipment', impactedObjectId: 'SS-1', processName: 'OldBP', severity: 3, urgency: 1, status: 'open' };
    const calls: { method: string; body?: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      calls.push({ method: String(init.method), ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      return new Response(JSON.stringify(issue), { status: 200 });
    }));
    await client.setIssueProcess('I-1', 'NewBP');
    await client.setIssueProcess('I-1', null);
    const { ID: _i, recordCreatedTime: _c, lastUpdatedTime: _u, processName: _p, ...kept } = issue;
    expect(calls).toEqual([
      { method: 'GET' },
      { method: 'PUT', body: { ...kept, processName: 'NewBP' } },
      { method: 'GET' },
      { method: 'PUT', body: kept },
    ]);
  });

  it('never retries a POST, even on a 5xx', async () => {
    const fetchMock = vi.fn(async () => new Response('{"Status":"Error","Message":"boom"}', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(client.runIssueAnalysis('I-1', 'P')).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends the process name and the close comment', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      bodies.push({ url, body: JSON.parse(String(init.body)) });
      return new Response('{"status":"created"}', { status: 201 });
    }));
    await client.runIssueAnalysis('I/1', 'EarlyArrivalBP');
    await client.closeIssue('I-1', 'Accepted');
    expect(bodies).toEqual([
      { url: 'http://h:1/api/SC/scbi/v1/runissueanalysis/I%2F1', body: { processName: 'EarlyArrivalBP' } },
      { url: 'http://h:1/api/SC/scbi/v1/closeissue/I-1', body: { comment: 'Accepted' } },
    ]);
  });
});
