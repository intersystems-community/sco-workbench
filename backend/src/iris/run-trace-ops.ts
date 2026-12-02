/**
 * Live analysis status and run traces (design §13.2), read with plain SQL so the
 * Workbench never takes the exclusive lock SCO's GET /scdata/v1/issues/{uid}
 * takes on every read (and never runs its completion detector — J12).
 *
 * Atelier SQL quirks handled here: a NULL number arrives as 0, and a string that
 * looks like JSON arrives already parsed.
 */
import type { SqlQuerier } from './schema-ops.js';
import { NotFoundError } from './iris-error.js';
import type { AnalysisRow, AnalysisStage, LiveAnalysis, RunStepDto, RunSummary, WorkflowTaskDto } from '../process/api-models.js';
import { RUN_STEP_TABLE } from '../process/system-classes.js';
import { WORKFLOW_ITEM } from '../process/process-generator.js';
import { ANALYSIS_TABLE, ISSUE_TABLE } from '../process/catalog.js';

/** Which Workbench case owns a production item name (null for other processes). */
export type ProcessLookup = (processName: string) => { caseId: string; itemName: string } | null;

function json(v: unknown): unknown {
  if (typeof v !== 'string') return v ?? null;
  if (!v) return null;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

function str(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  return String(v);
}

function isMissingTable(err: unknown): boolean {
  return /SQLCODE: -30|not found/i.test(err instanceof Error ? err.message : String(err));
}

interface StepRow {
  ID: number;
  nodeId: string;
  kind: string;
  label: string;
  status: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  rev: number;
  inputJson: unknown;
  outputJson: unknown;
}

async function readSteps(q: SqlQuerier, analysisId: number): Promise<{ steps: RunStepDto[]; rev: number | null }> {
  let rows: StepRow[];
  try {
    rows = await q.query<StepRow>(
      `SELECT ID, nodeId, kind, label, status, startedAt, endedAt, durationMs, rev, inputJson, outputJson FROM ${RUN_STEP_TABLE} WHERE analysisId = ? ORDER BY ID`,
      [analysisId],
    );
  } catch (err) {
    if (isMissingTable(err)) return { steps: [], rev: null };
    throw err;
  }
  const steps: RunStepDto[] = rows.map((r) => ({
    id: String(r.ID),
    nodeId: String(r.nodeId ?? ''),
    kind: (r.kind || 'system') as RunStepDto['kind'],
    label: String(r.label ?? ''),
    status: (r.status || 'running') as RunStepDto['status'],
    startedAt: str(r.startedAt),
    endedAt: str(r.endedAt),
    durationMs: r.status === 'running' || !str(r.endedAt) ? null : Number(r.durationMs ?? 0),
    input: json(r.inputJson),
    output: json(r.outputJson),
  }));
  const rev = rows.length && Number(rows[0]!.rev) > 0 ? Number(rows[0]!.rev) : null;
  return { steps, rev };
}

/** The stage shown for an analysis (design §13.2 table). */
/**
 * The stage of an analysis. `workbench`: a process the Workbench built ran it, so
 * its RunSteps show when it really starts (before the first one, its jobs are busy
 * or it is paused). Any other process writes no RunSteps: once SCO hands it the
 * analysis it is running, and only SCO's own status says more — a workflow task
 * waiting for a person, a SAM scenario analysis (sc-framework IssueAnalysis STATUS*).
 */
export function stageOf(analysis: AnalysisRow | null, steps: RunStepDto[], workbench = true): AnalysisStage {
  if (!analysis) return 'none';
  // A Workbench workflow node waiting for its person (linked or about to be).
  if ((analysis.status === 'workflow' || analysis.status === 'running custom bp') && openWorkflowStep(steps)) return 'awaiting';
  switch (analysis.status) {
    case 'created':
      return 'queued';
    case 'in progress':
      return 'dispatching';
    case 'completed':
      return 'completed';
    case 'failed':
    case 'terminated':
      return 'failed';
    case 'workflow':
    case 'awaiting sam run':
    case 'running sam':
      return 'running';
    default:
      // 'running custom bp', or a status this SCO release does not have yet.
      return steps.length || !workbench ? 'running' : 'waiting';
  }
}

/** The workflow step a run waits on: sent, and not yet decided or cancelled. */
function openWorkflowStep(steps: RunStepDto[]): RunStepDto | undefined {
  return [...steps].reverse().find((s) => s.kind === 'workflow' && (s.status === 'waiting' || s.status === 'running'));
}

/** The task of the open workflow step, from what the run recorded (AskBegin input, AskWaiting output). */
export function taskOf(steps: RunStepDto[]): WorkflowTaskDto | undefined {
  const s = openWorkflowStep(steps);
  if (!s) return undefined;
  const input = (s.input && typeof s.input === 'object' ? s.input : {}) as { task?: unknown; options?: unknown };
  const output = (s.output && typeof s.output === 'object' ? s.output : {}) as { taskId?: unknown };
  const options = Array.isArray(input.options)
    ? input.options.flatMap((o) => (o && typeof o === 'object' && typeof (o as { key?: unknown }).key === 'string' ? [{ key: String((o as { key: string }).key), text: String((o as { text?: unknown }).text ?? '') }] : []))
    : [];
  return {
    nodeId: s.nodeId,
    text: typeof input.task === 'string' ? input.task : s.label,
    options,
    role: WORKFLOW_ITEM,
    taskId: str(output.taskId),
    since: s.startedAt,
  };
}

function headlineOf(stage: AnalysisStage, analysis: AnalysisRow | null, steps: RunStepDto[], serverNow: string, workbench = true): string {
  const name = analysis?.processName ?? 'the process';
  if (stage === 'awaiting') {
    const s = openWorkflowStep(steps)!;
    return `Waiting for your decision on ${s.nodeId} · ${s.label}`;
  }
  if (stage === 'failed' && analysis?.status === 'terminated') {
    const c = steps.find((s) => s.kind === 'workflow' && s.status === 'cancelled');
    if (c) return `Cancelled: the decision on ${c.nodeId} was not taken (the issue was run again or closed)`;
  }
  if (stage === 'running' && analysis?.status === 'workflow') return `Waiting for a workflow task in SCO: ${name} asked a person to decide`;
  if (stage === 'running' && (analysis?.status === 'awaiting sam run' || analysis?.status === 'running sam')) {
    return `${analysis.status === 'running sam' ? 'Running' : 'Waiting to run'} a SAM scenario analysis for ${name}`;
  }
  if (stage === 'running' && !workbench) return `Running ${name}: it was not built in SCO Workbench, so its steps can't be shown`;
  switch (stage) {
    case 'none':
      return 'No analysis yet';
    case 'queued':
      return 'Queued: SCO picks up new analyses every 30 seconds';
    case 'dispatching':
      return 'Dispatching: SCO is handing the analysis to the process';
    case 'waiting':
      return 'Waiting for the process (its jobs are busy, or it is paused for an update)';
    case 'running': {
      const cur = [...steps].reverse().find((s) => s.status === 'running') ?? steps[steps.length - 1];
      if (!cur) return 'Running';
      const elapsed = cur.startedAt ? Math.max(0, Date.parse(`${serverNow.replace(' ', 'T')}Z`) - Date.parse(`${cur.startedAt.replace(' ', 'T')}Z`)) : null;
      return `${cur.nodeId} · ${cur.kind === 'decision' ? 'running query' : cur.label}${elapsed !== null && Number.isFinite(elapsed) ? ` (${elapsed} ms)` : ''}`;
    }
    case 'completed':
      return analysis?.recommendation ? `Completed: ${analysis.recommendation}` : 'Completed';
    case 'failed':
      return `Failed: ${analysis?.statusMessage || 'see the steps'}`;
  }
}

/** Latest analysis of an issue, its RunSteps and the derived stage. */
export async function readLiveAnalysis(q: SqlQuerier, issueUid: string, lookup: ProcessLookup): Promise<LiveAnalysis> {
  const [issue] = await q.query<{ ID: number }>(`SELECT ID FROM ${ISSUE_TABLE} WHERE uid = ?`, [issueUid]);
  if (!issue) throw new NotFoundError(`No issue with uid "${issueUid}" was found.`);
  const [now] = await q.query<{ n: string }>('SELECT GETUTCDATE() AS n');
  const serverNow = String(now?.n ?? new Date().toISOString().replace('T', ' ').slice(0, 19));
  const [a] = await q.query<Record<string, unknown>>(
    `SELECT TOP 1 ID, runSequence, %EXACT(processName) AS processName, %EXACT(status) AS status, statusMessage, recommendation, supportingData, tSessionId, recordCreatedTime
     FROM ${ANALYSIS_TABLE} WHERE issueId = ? ORDER BY runSequence DESC, ID DESC`,
    [issue.ID],
  );
  const analysis: AnalysisRow | null = a
    ? {
        id: Number(a.ID),
        runSequence: a.runSequence === undefined ? null : Number(a.runSequence),
        processName: str(a.processName),
        status: String(a.status ?? ''),
        statusMessage: str(a.statusMessage),
        recommendation: str(a.recommendation),
        supportingData: str(a.supportingData),
        sessionId: Number(a.tSessionId) > 0 ? Number(a.tSessionId) : null,
        createdAt: str(a.recordCreatedTime),
      }
    : null;
  const { steps, rev } = analysis ? await readSteps(q, analysis.id) : { steps: [], rev: null };
  const owner = analysis?.processName ? lookup(analysis.processName) : null;
  // A run with steps is ours even when its case is gone (deleted): the steps say so.
  const workbench = !!owner || steps.length > 0;
  const stage = stageOf(analysis, steps, workbench);
  return {
    issueUid,
    analysis,
    stage,
    headline: headlineOf(stage, analysis, steps, serverNow, workbench),
    terminal: stage === 'completed' || stage === 'failed',
    steps,
    revision: owner ? { caseId: owner.caseId, rev, itemName: owner.itemName } : null,
    builtByWorkbench: !analysis || workbench,
    serverNow,
    ...(stage === 'awaiting' ? { task: taskOf(steps) } : {}),
  };
}

/** One analysis by id (for a process's Runs tab). */
export async function readAnalysisTrace(q: SqlQuerier, analysisId: number, lookup: ProcessLookup): Promise<LiveAnalysis> {
  const [row] = await q.query<{ uid: string }>(`SELECT i.uid FROM ${ANALYSIS_TABLE} a JOIN ${ISSUE_TABLE} i ON i.ID = a.issueId WHERE a.ID = ?`, [analysisId]);
  if (!row) throw new NotFoundError(`No analysis ${analysisId}.`);
  const live = await readLiveAnalysis(q, row.uid, lookup);
  if (live.analysis?.id === analysisId) return live;
  // An older run of the issue: read that one specifically.
  const [a] = await q.query<Record<string, unknown>>(
    `SELECT ID, runSequence, %EXACT(processName) AS processName, %EXACT(status) AS status, statusMessage, recommendation, supportingData, tSessionId, recordCreatedTime FROM ${ANALYSIS_TABLE} WHERE ID = ?`,
    [analysisId],
  );
  const analysis: AnalysisRow = {
    id: analysisId,
    runSequence: Number(a?.runSequence ?? 0) || null,
    processName: str(a?.processName),
    status: String(a?.status ?? ''),
    statusMessage: str(a?.statusMessage),
    recommendation: str(a?.recommendation),
    supportingData: str(a?.supportingData),
    sessionId: Number(a?.tSessionId) > 0 ? Number(a?.tSessionId) : null,
    createdAt: str(a?.recordCreatedTime),
  };
  const { steps, rev } = await readSteps(q, analysisId);
  const owner = analysis.processName ? lookup(analysis.processName) : null;
  const workbench = !!owner || steps.length > 0;
  const stage = stageOf(analysis, steps, workbench);
  return {
    issueUid: row.uid,
    analysis,
    stage,
    headline: headlineOf(stage, analysis, steps, live.serverNow, workbench),
    terminal: stage === 'completed' || stage === 'failed',
    steps,
    revision: owner ? { caseId: owner.caseId, rev, itemName: owner.itemName } : null,
    builtByWorkbench: workbench,
    serverNow: live.serverNow,
  };
}

/** Recent runs of a process (design §13.2 GET /api/processes/:id/runs). */
/** Recent runs of a process; `processName` may list every name it has had (a renamed process keeps its runs). */
export async function readRuns(q: SqlQuerier, processName: string | readonly string[], limit = 50): Promise<RunSummary[]> {
  const top = Math.max(1, Math.min(500, Math.floor(limit)));
  const names = typeof processName === 'string' ? [processName] : [...processName];
  if (!names.length) return [];
  const rows = await q.query<{ ID: number; uid: string; issueStatus: string; status: string; recommendation: string }>(
    `SELECT TOP ${top} a.ID, i.uid, %EXACT(i.status) AS issueStatus, %EXACT(a.status) AS status, a.recommendation FROM ${ANALYSIS_TABLE} a JOIN ${ISSUE_TABLE} i ON i.ID = a.issueId WHERE a.processName IN (${names.map(() => '?').join(', ')}) ORDER BY a.ID DESC`,
    names,
  );
  if (!rows.length) return [];
  const ids = rows.map((r) => Number(r.ID));
  let agg: Array<{ analysisId: number; rev: number; steps: number; s: string; e: string }> = [];
  let outcomes: Array<{ analysisId: number; nodeId: string }> = [];
  try {
    const marks = ids.map(() => '?').join(', ');
    agg = await q.query(
      `SELECT analysisId, MIN(rev) AS rev, COUNT(*) AS steps, MIN(startedAt) AS s, MAX(endedAt) AS e FROM ${RUN_STEP_TABLE} WHERE analysisId IN (${marks}) GROUP BY analysisId`,
      ids,
    );
    outcomes = await q.query(`SELECT analysisId, nodeId FROM ${RUN_STEP_TABLE} WHERE analysisId IN (${marks}) AND kind IN ('leaf', 'outcome')`, ids);
  } catch (err) {
    if (!isMissingTable(err)) throw err;
  }
  const byId = new Map(agg.map((r) => [Number(r.analysisId), r]));
  const outcomeById = new Map(outcomes.map((r) => [Number(r.analysisId), String(r.nodeId)]));
  return rows.map((r) => {
    const g = byId.get(Number(r.ID));
    const ms = g?.s && g?.e ? Date.parse(`${String(g.e).replace(' ', 'T')}Z`) - Date.parse(`${String(g.s).replace(' ', 'T')}Z`) : NaN;
    return {
      analysisId: Number(r.ID),
      issueUid: String(r.uid),
      issueStatus: String(r.issueStatus ?? ''),
      rev: g && Number(g.rev) > 0 ? Number(g.rev) : null,
      status: String(r.status ?? ''),
      outcomeNode: outcomeById.get(Number(r.ID)) ?? null,
      recommendation: str(r.recommendation),
      startedAt: str(g?.s),
      durationMs: Number.isFinite(ms) && ms >= 0 ? ms : null,
      steps: Number(g?.steps ?? 0),
    };
  });
}
