/**
 * The Test tab's playground (Business Process editor): create an issue on a
 * record of the deployed version's type, run the DEPLOYED process on it, re-run,
 * and delete. Everything uses the name and type SCO runs the process under.
 *
 * Playground issues are real SCO issues, so they are recognisable and scoped:
 * their uid starts with `WBTEST-<caseId>-`, and every route checks that prefix,
 * so the Test tab can never re-run or delete an issue it did not create. The
 * live trace is read with GET /api/issues/:uid/analysis/live like any other.
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { ProcessRuntime } from './runtime.js';
import type { ProcessCaseRecord } from '../db/process-cases.js';
import { NotFoundError, ValidationError } from '../iris/iris-error.js';
import { ANALYSIS_TABLE, ISSUE_TABLE, resolveBoundType } from './catalog.js';
import { RUN_STEP_TABLE } from './system-classes.js';
import type { TestIssue } from './api-models.js';
import { decideBodySchema, decideWorkflow, nativeDecide, type DecideResult } from './workflow-decide.js';

export const TEST_ISSUE_PREFIX = 'WBTEST';
const LIST_LIMIT = 50;

export const testIssueBodySchema = z.object({
  record: z.string().trim().min(1).max(256),
  // The KPI scale: 1 is the most critical, 5 the least. Defaults to 3 — Medium.
  severity: z.number().int().min(1).max(5).default(3),
  urgency: z.number().int().min(1).max(5).default(3),
  description: z.string().trim().max(200).optional(),
});
export type TestIssueBody = z.infer<typeof testIssueBodySchema>;

export function testIssuePrefix(caseId: string): string {
  return `${TEST_ISSUE_PREFIX}-${caseId}-`;
}

/** A uid SCO has never seen: the case prefix, the time and a random tail. */
function newTestIssueUid(caseId: string): string {
  return `${testIssuePrefix(caseId)}${Date.now().toString(36).toUpperCase()}${randomBytes(2).toString('hex').toUpperCase()}`;
}

/** Only issues this case's Test tab created. */
function requireOwnIssue(caseId: string, uid: string): void {
  if (!uid.startsWith(testIssuePrefix(caseId))) {
    throw new ValidationError(`${uid} is not a test issue of this process; the Test tab only runs and deletes issues it created.`);
  }
}

/** The deployed revision is what a test runs; a draft has nothing in SCO yet. */
function requireDeployed(c: ProcessCaseRecord): void {
  if (c.state === 'deleted') throw new NotFoundError(`Business process ${c.id} was deleted.`);
  if (c.currentRev === null) {
    throw new ValidationError(`Deploy ${c.definition.itemName} first: a test runs the revision deployed in SCO, and none is deployed yet.`);
  }
}

interface IssueRow {
  ID: number;
  uid: string;
  impactedObjectId: string;
  status: string;
  severity: number | null;
  urgency: number | null;
  description: string | null;
  recordCreatedTime: string | null;
}

interface AnalysisRow {
  ID: number;
  issueId: number;
  status: string;
  recommendation: string | null;
}

/** SCO's closed status (Close issue sets it; status values are compared case-insensitively). */
export function isClosedStatus(status: string | null | undefined): boolean {
  return (status ?? '').trim().toLowerCase() === 'closed';
}

/** This case's playground issues, newest first, each with its latest analysis. */
export async function listTestIssues(rt: ProcessRuntime, caseId: string): Promise<TestIssue[]> {
  rt.service.record(caseId);
  const q = rt.service.iris.atelier;
  const issues = await q.query<IssueRow>(
    `SELECT TOP ${LIST_LIMIT} ID, uid, impactedObjectId, %EXACT(status) AS status, severity, urgency, description, recordCreatedTime FROM ${ISSUE_TABLE} WHERE uid %STARTSWITH ? ORDER BY ID DESC`,
    [testIssuePrefix(caseId)],
  );
  if (!issues.length) return [];
  const analyses = await q.query<AnalysisRow>(
    `SELECT ID, issueId, status, recommendation FROM ${ANALYSIS_TABLE} WHERE issueId %INLIST $LISTFROMSTRING(?) ORDER BY ID DESC`,
    [issues.map((i) => i.ID).join(',')],
  );
  const latest = new Map<number, AnalysisRow>();
  for (const a of analyses) if (!latest.has(Number(a.issueId))) latest.set(Number(a.issueId), a);
  return issues.map((i) => {
    const a = latest.get(Number(i.ID));
    return {
      uid: i.uid,
      record: i.impactedObjectId,
      status: i.status || 'open',
      // Atelier renders a NULL number as 0; SCO severities and urgencies start at 1.
      severity: i.severity ? Number(i.severity) : null,
      urgency: i.urgency ? Number(i.urgency) : null,
      description: i.description || null,
      createdAt: i.recordCreatedTime || null,
      analysis: a ? { id: Number(a.ID), status: a.status, recommendation: a.recommendation || null } : null,
    };
  });
}

/** Create a playground issue on a record and run the deployed process on it. */
/**
 * Create a playground issue for the deployed process. It is not run here: Run
 * (rerunTestIssue) starts its analysis, naming the process in the request.
 *
 * The issue is created WITHOUT a processName on purpose. SCO's SC_MasterTask runs
 * AnalyzeAllNewIssues every minute, and that task starts a first analysis for every
 * open issue that has a processName and no analysis yet (sc-framework 1.7.3,
 * SC/Core/Tasks/AnalyzeAllNewIssues.cls). Without one the issue waits for Run; the
 * run endpoint takes the process from its body (IssueApiImpl.getProcessName), and
 * the router runs the analysis row's processName (RunIssueAnalysisJob).
 */
export async function createTestIssue(rt: ProcessRuntime, caseId: string, raw: unknown): Promise<{ uid: string }> {
  const parsed = testIssueBodySchema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  }
  const body = parsed.data;
  const c = rt.service.record(caseId);
  requireDeployed(c);
  // What SCO runs: the deployed version's name and type (a rename or type change counts once deployed).
  const deployed = rt.service.runsAs(c);
  const type = deployed.impactedObjectType;
  const record = body.record;
  const bound = await resolveBoundType(rt.service.iris.atelier, type);
  const found = await rt.service.iris.atelier.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${bound.table} WHERE uid = ?`, [record]);
  if (!Number(found[0]?.n)) throw new ValidationError(`There is no ${type} with uid ${record}.`);

  const uid = newTestIssueUid(caseId);
  const itemName = deployed.itemName;
  await rt.scbi.createIssue({
    uid,
    description: body.description || `Test of ${itemName} on ${type} ${record}`,
    impactedObjectType: type,
    impactedObjectId: record,
    triggerType: 'API',
    status: 'open',
    severity: body.severity,
    urgency: body.urgency,
  });
  return { uid };
}

/**
 * Run the deployed process on one of this case's playground issues. A closed issue
 * (closed with Close issue) is refused here with the reason: SCO answers a bare
 * 400 for it (IssueApiImpl.RunIssueAnalysis), and never analyses it again.
 */
export async function rerunTestIssue(rt: ProcessRuntime, caseId: string, uid: string): Promise<{ uid: string; started: true }> {
  requireOwnIssue(caseId, uid);
  const c = rt.service.record(caseId);
  requireDeployed(c);
  const [issue] = await rt.service.iris.atelier.query<{ status: string }>(`SELECT %EXACT(status) AS status FROM ${ISSUE_TABLE} WHERE uid = ?`, [uid]);
  if (!issue) throw new NotFoundError(`Test issue ${uid} does not exist (any more).`);
  if (isClosedStatus(issue.status)) throw new ValidationError(`${uid} is closed: SCO never analyses a closed issue again. Create a new test issue to test again.`);
  await rt.scbi.runIssueAnalysis(uid, rt.service.runsAs(c).itemName);
  return { uid, started: true };
}

/** Delete a playground issue with its analyses and their run steps. */
export async function deleteTestIssue(rt: ProcessRuntime, caseId: string, uid: string): Promise<{ uid: string; deleted: true }> {
  requireOwnIssue(caseId, uid);
  rt.service.record(caseId);
  const q = rt.service.iris.atelier;
  const issues = await q.query<{ ID: number }>(`SELECT ID FROM ${ISSUE_TABLE} WHERE uid = ?`, [uid]);
  if (!issues.length) throw new NotFoundError(`Test issue ${uid} does not exist (any more).`);
  for (const i of issues) {
    const analyses = await q.query<{ ID: number }>(`SELECT ID FROM ${ANALYSIS_TABLE} WHERE issueId = ?`, [i.ID]);
    for (const a of analyses) await deleteRunSteps(rt, a.ID);
    await q.query(`DELETE FROM ${ANALYSIS_TABLE} WHERE issueId = ?`, [i.ID]);
  }
  await rt.scbi.deleteIssue(uid);
  return { uid, deleted: true };
}

/** RunStep rows exist only once the system classes are installed. */
async function deleteRunSteps(rt: ProcessRuntime, analysisId: number): Promise<void> {
  try {
    await rt.service.iris.atelier.query(`DELETE FROM ${RUN_STEP_TABLE} WHERE analysisId = ?`, [analysisId]);
  } catch (err) {
    if (!/not found|SQLCODE: -30/i.test(err instanceof Error ? err.message : String(err))) throw err;
  }
}

/** Choose an option on the workflow task a test issue's run waits on (design 2026-11-02 §5.3). */
export async function decideTestIssue(rt: ProcessRuntime, caseId: string, uid: string, body: unknown): Promise<DecideResult> {
  requireOwnIssue(caseId, uid);
  rt.service.record(caseId);
  const parsed = decideBodySchema.safeParse(body ?? {});
  if (!parsed.success) throw new ValidationError('Choose one of the task’s options (option: "A", "B", …).');
  return decideWorkflow(rt.service.iris.atelier, nativeDecide(rt.service.iris.native), rt.lookup, uid, parsed.data.option);
}
