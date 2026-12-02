import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { apiUrl } from '../core/api';
import type { ConfirmRequestBody, DefinitionInput, DeletePlan, DeleteResult, DeployPlan, PlanDependencies, DeployRequestBody, DeployResult, GenerateRequestBody, GenerateResult, ListFilter, LiveAnalysis, LogicPatchBody, ObjectTypeOption, PreviewRequestBody, PreviewResult, ProcessCase, ProcessSources, ProcessSummary, PropertyOption, RecordsPage, RevisionSnapshot, RevisionSummary, RunSummary, TestIssue, TestIssueRequestBody, TestIssueCreated, TestIssueStarted, ValidationReport, DecideResult, WorkflowUsers, NodeParameter } from './process.models';

/** Default page size of the preview's "Run on" record picker. */
export const RECORD_PAGE_SIZE = 20;
/** Default number of runs the Runs tab lists. */
export const RUNS_PAGE_SIZE = 50;

type ProcessResponse = { process: ProcessCase };

/**
 * The no-code Business Process API (`/api/processes`). Errors come back as the
 * backend envelope `{ error, code, ...details }`; callers read `err.error.error`.
 */
@Injectable({ providedIn: 'root' })
export class ProcessService {
  private readonly http = inject(HttpClient);

  /** Resolved per call — the API base is only set during app bootstrap. */
  private url(path = ''): string {
    return apiUrl(`/api/processes${path}`);
  }

  private caseUrl(id: string, path = ''): string {
    return this.url(`/${encodeURIComponent(id)}${path}`);
  }

  private nodeUrl(id: string, nodeId: string, path: string): string {
    return this.caseUrl(id, `/nodes/${encodeURIComponent(nodeId)}${path}`);
  }

  list(filter: ListFilter = {}): Observable<{ processes: ProcessSummary[] }> {
    let params = new HttpParams();
    if (filter.bindingType) params = params.set('bindingType', filter.bindingType);
    if (filter.deployed) params = params.set('deployed', '1');
    return this.http.get<{ processes: ProcessSummary[] }>(this.url(), { params });
  }

  create(definition: DefinitionInput): Observable<ProcessResponse> {
    return this.http.post<ProcessResponse>(this.url(), { definition });
  }

  /** Validate a canvas; `id` is the case it belongs to, so its own item name does not count as taken. */
  validate(definition: DefinitionInput, id?: string | null): Observable<{ validation: ValidationReport }> {
    return this.http.post<{ validation: ValidationReport }>(this.url('/validate'), { definition, ...(id ? { id } : {}) });
  }

  /** SCO's current local time ("YYYY-MM-DD HH:MM:SS"): the default As-of of a preview. */
  /** Who workflow tasks can go to: the workflow role's members, the Workbench's own SCO account first. */
  /** The parameters a node's SQL may use, with where each value comes from. */
  nodeParameters(id: string, nodeId: string): Observable<{ parameters: NodeParameter[] }> {
    return this.http.get<{ parameters: NodeParameter[] }>(this.nodeUrl(id, nodeId, '/parameters'));
  }

  workflowUsers(): Observable<WorkflowUsers> {
    return this.http.get<WorkflowUsers>(this.url('/meta/workflow-users'));
  }

  /** How many of the process's issues wait for a decision (a Workflow node): the Test tab's badge. */
  waitingDecisions(id: string): Observable<{ count: number }> {
    return this.http.get<{ count: number }>(this.caseUrl(id, '/waiting-decisions'));
  }

  /** SCO's current local time, and its offset from UTC in minutes (null when it could not be told). */
  scoNow(): Observable<{ now: string; offsetMinutes?: number | null }> {
    return this.http.get<{ now: string; offsetMinutes?: number | null }>(this.url('/meta/sco-now'));
  }

  objectTypes(): Observable<{ types: ObjectTypeOption[] }> {
    return this.http.get<{ types: ObjectTypeOption[] }>(this.url('/meta/object-types'));
  }

  properties(type: string): Observable<{ properties: PropertyOption[] }> {
    const params = new HttpParams().set('type', type);
    return this.http.get<{ properties: PropertyOption[] }>(this.url('/meta/properties'), { params });
  }

  records(type: string, search = '', limit = RECORD_PAGE_SIZE): Observable<RecordsPage> {
    const params = new HttpParams().set('type', type).set('search', search).set('limit', String(limit));
    return this.http.get<RecordsPage>(this.url('/meta/records'), { params });
  }

  get(id: string): Observable<ProcessResponse> {
    return this.http.get<ProcessResponse>(this.caseUrl(id));
  }

  update(id: string, definition: DefinitionInput): Observable<ProcessResponse> {
    return this.http.put<ProcessResponse>(this.caseUrl(id), { definition });
  }

  /** What a delete would do in SCO, and what uses the process there. */
  deletePlan(id: string): Observable<DeletePlan> {
    return this.http.get<DeletePlan>(this.caseUrl(id, '/delete-plan'));
  }

  /** `clearDependencies`: the user's answer when the delete plan lists KPIs or open issues. */
  delete(id: string, clearDependencies?: boolean): Observable<DeleteResult> {
    const params = clearDependencies === undefined ? undefined : new HttpParams().set('clearDependencies', String(clearDependencies));
    return this.http.delete<DeleteResult>(this.caseUrl(id), params ? { params } : {});
  }

  duplicate(id: string, itemName: string): Observable<ProcessResponse> {
    return this.http.post<ProcessResponse>(this.caseUrl(id, '/duplicate'), { itemName });
  }

  /** What renaming / retyping the deployed process (the draft's, or the proposed name or type) does to the KPIs and open issues using it. */
  dependencies(id: string, proposed: { itemName?: string; type?: string } = {}): Observable<{ dependencies: PlanDependencies | null }> {
    let params = new HttpParams();
    if (proposed.itemName !== undefined) params = params.set('itemName', proposed.itemName);
    if (proposed.type !== undefined) params = params.set('type', proposed.type);
    return this.http.get<{ dependencies: PlanDependencies | null }>(this.caseUrl(id, '/dependencies'), { params });
  }

  plan(id: string): Observable<{ plan: DeployPlan }> {
    return this.http.get<{ plan: DeployPlan }>(this.caseUrl(id, '/plan'));
  }

  deploy(id: string, body: DeployRequestBody): Observable<DeployResult> {
    return this.http.post<DeployResult>(this.caseUrl(id, '/deploy'), body);
  }

  runs(id: string, limit = RUNS_PAGE_SIZE): Observable<{ runs: RunSummary[] }> {
    const params = new HttpParams().set('limit', String(limit));
    return this.http.get<{ runs: RunSummary[] }>(this.caseUrl(id, '/runs'), { params });
  }

  run(id: string, analysisId: number): Observable<{ live: LiveAnalysis }> {
    return this.http.get<{ live: LiveAnalysis }>(this.caseUrl(id, `/runs/${encodeURIComponent(String(analysisId))}`));
  }

  /** The sample business process, under its own name or another one. */
  /** One of the intro's example decision trees, read-only (created the first time it is opened). */
  openExample(key: 'late-sales-order' | 'supplier-delay' | 'low-inventory'): Observable<ProcessResponse> {
    return this.http.post<ProcessResponse>(this.url(`/examples/${encodeURIComponent(key)}`), {});
  }

  createSample(itemName?: string): Observable<ProcessResponse> {
    return this.http.post<ProcessResponse>(this.url('/sample'), itemName ? { itemName } : {});
  }

  testIssues(id: string): Observable<{ issues: TestIssue[] }> {
    return this.http.get<{ issues: TestIssue[] }>(this.caseUrl(id, '/test-issues'));
  }

  createTestIssue(id: string, body: TestIssueRequestBody): Observable<TestIssueCreated> {
    return this.http.post<TestIssueCreated>(this.caseUrl(id, '/test-issues'), body);
  }

  rerunTestIssue(id: string, uid: string): Observable<TestIssueStarted> {
    return this.http.post<TestIssueStarted>(this.caseUrl(id, `/test-issues/${encodeURIComponent(uid)}/run`), {});
  }

  /** Choose an option on the workflow task a test run waits on (SCO's completeissueworkflow). */
  decideTestIssue(id: string, uid: string, option: string): Observable<DecideResult> {
    return this.http.post<DecideResult>(this.caseUrl(id, `/test-issues/${encodeURIComponent(uid)}/decide`), { option });
  }

  deleteTestIssue(id: string, uid: string): Observable<{ uid: string; deleted: boolean }> {
    return this.http.delete<{ uid: string; deleted: boolean }>(this.caseUrl(id, `/test-issues/${encodeURIComponent(uid)}`));
  }

  /** Load a deployed version into the editor (it becomes the draft; Update deploys it). */
  restoreVersion(id: string, rev: number, updatedAt?: string): Observable<ProcessResponse> {
    return this.http.post<ProcessResponse>(this.caseUrl(id, `/versions/${encodeURIComponent(String(rev))}/restore`), updatedAt ? { updatedAt } : {});
  }

  revisions(id: string): Observable<{ revisions: RevisionSummary[] }> {
    return this.http.get<{ revisions: RevisionSummary[] }>(this.caseUrl(id, '/revisions'));
  }

  revision(id: string, rev: number): Observable<{ revision: RevisionSnapshot }> {
    return this.http.get<{ revision: RevisionSnapshot }>(this.caseUrl(id, `/revisions/${encodeURIComponent(String(rev))}`));
  }

  sources(id: string): Observable<ProcessSources> {
    return this.http.get<ProcessSources>(this.caseUrl(id, '/sources'));
  }

  generate(id: string, nodeId: string, body: GenerateRequestBody): Observable<GenerateResult> {
    return this.http.post<GenerateResult>(this.nodeUrl(id, nodeId, '/generate'), body);
  }

  preview(id: string, nodeId: string, body: PreviewRequestBody): Observable<{ preview: PreviewResult }> {
    return this.http.post<{ preview: PreviewResult }>(this.nodeUrl(id, nodeId, '/preview'), body);
  }

  confirm(id: string, nodeId: string, body: ConfirmRequestBody): Observable<ProcessResponse> {
    return this.http.post<ProcessResponse>(this.nodeUrl(id, nodeId, '/confirm'), body);
  }

  patchLogic(id: string, nodeId: string, body: LogicPatchBody): Observable<ProcessResponse> {
    return this.http.patch<ProcessResponse>(this.nodeUrl(id, nodeId, '/logic'), body);
  }

  /** Edit a node's evidence SQL, or reset it to the derived one (`sql: null`). */
  setEvidence(id: string, nodeId: string, sql: string | null): Observable<ProcessResponse> {
    return this.http.put<ProcessResponse>(this.nodeUrl(id, nodeId, '/evidence'), { sql });
  }

  /** Edit (one SQL per answer / clause) or reset (null) the SQL used by a decision: the result is a draft to test. */
  setAnswers(id: string, nodeId: string, answers: string[] | null): Observable<ProcessResponse> {
    return this.http.put<ProcessResponse>(this.nodeUrl(id, nodeId, '/answers'), { answers });
  }

  deleteLogic(id: string, nodeId: string): Observable<ProcessResponse> {
    return this.http.delete<ProcessResponse>(this.nodeUrl(id, nodeId, '/logic'));
  }
}
