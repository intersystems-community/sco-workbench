import { Injectable } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { apiUrl } from '../core/api';
import type { AnalysisRow, DecideResult, LiveAnalysis, ProcessSummary, RevisionSnapshot } from './analysis.models';

/** Severity and urgency are open integers in SCO; the page shows three bands. */
export type IssueBand = 'High' | 'Medium' | 'Low';

/** The nav dimensions the issue list can be sliced by. */
export type IssueCategoryGroup = 'kpi' | 'severity' | 'workqueue';

/** One row of the issue table. `null` means SCO holds no value for the field. */
export interface IssueRow {
  uid: string;
  description: string;
  kpi: string | null;
  severity: IssueBand | null;
  urgency: IssueBand | null;
  status: string;
  created: string | null;
  impactedObjectType: string | null;
  impactedObjectId: string | null;
}

/** An issue row plus the fields only the detail pane shows. */
export interface IssueDetail extends IssueRow {
  triggerType: string | null;
  issueData: string | null;
  resolutionNote: string | null;
  latestAnalysis: Record<string, unknown> | null;
  /** The process SCO runs for this issue (the KPI's analysis service), when the backend sends it. */
  processName?: string | null;
}

/** Nav badge counts. The dimensions overlap — only `total` sums the issues. */
export interface IssueCounts {
  total: number;
  byKpi: Record<string, number>;
  bySeverity: Record<IssueBand, number>;
  workQueue: number;
}

export interface IssueListPage {
  issues: IssueRow[];
  /** Issues matching the category, which may exceed the returned rows. */
  totalCount: number;
  truncated: boolean;
  cap: number;
}

/**
 * Reads the Issue Management data from our backend (`/api/issues`), which queries
 * SCO server-side. Filtering and counting are NOT done here: SCO's issue API is
 * paged and an instance holds tens of thousands of issues, so the browser never
 * sees the full set.
 */
@Injectable({ providedIn: 'root' })
export class IssueService {
  constructor(private http: HttpClient) {}

  /** Resolved per call — the API base is only set during app bootstrap. */
  private get baseURL(): string {
    return apiUrl('/api/issues');
  }

  /** Every nav badge, in one request. */
  counts(): Observable<{ counts: IssueCounts }> {
    return this.http.get<{ counts: IssueCounts }>(`${this.baseURL}/counts`);
  }

  /** The issues in one nav category, newest first. */
  list(group: IssueCategoryGroup, value: string): Observable<IssueListPage> {
    const params = new HttpParams().set('group', group).set('value', value);
    return this.http.get<IssueListPage>(this.baseURL, { params });
  }

  /** One issue, with its latest analysis when one has run. */
  get(uid: string): Observable<{ issue: IssueDetail }> {
    return this.http.get<{ issue: IssueDetail }>(this.issueUrl(uid));
  }

  /**
   * The latest analysis's live progress (stage, run steps, revision). Read with SQL
   * by the backend, so — unlike `get` — it is safe to poll while a run is going.
   */
  live(uid: string): Observable<{ live: LiveAnalysis }> {
    return this.http.get<{ live: LiveAnalysis }>(`${this.issueUrl(uid)}/analysis/live`);
  }

  /** Choose an option on the workflow task the issue's run waits on (a Workbench run). */
  decide(uid: string, option: string): Observable<DecideResult> {
    return this.http.post<DecideResult>(`${this.issueUrl(uid)}/analysis/decide`, { option });
  }

  /** Start (or re-run) an analysis. Omitting the process lets SCO use the issue's own. */
  runAnalysis(uid: string, processName?: string): Observable<{ analysis: AnalysisRow }> {
    const body = processName ? { processName } : {};
    return this.http.post<{ analysis: AnalysisRow }>(`${this.issueUrl(uid)}/analysis`, body);
  }

  /**
   * Close the issue. The comment becomes SCO's resolutionNote; the backend checks
   * its length and re-reads the issue, so a 400 carries a readable reason.
   */
  close(uid: string, comment: string): Observable<{ issue: IssueDetail }> {
    return this.http.post<{ issue: IssueDetail }>(`${this.issueUrl(uid)}/close`, { comment });
  }

  /**
   * Deployed Workbench processes that analyse issues about `bindingType` records,
   * each under the name SCO runs it as (a rename counts once it is deployed).
   */
  analysisProcesses(bindingType: string): Observable<{ processes: ProcessSummary[] }> {
    const params = new HttpParams().set('bindingType', bindingType).set('deployed', '1');
    return this.http
      .get<{ processes: (ProcessSummary & { deployedItemName?: string | null; deployedBindingType?: string | null })[] }>(apiUrl('/api/processes'), { params })
      .pipe(
        map((res) => ({
          ...res,
          processes: (res?.processes ?? []).map(({ deployedItemName, deployedBindingType, ...p }) => ({
            ...p,
            itemName: deployedItemName || p.itemName,
            bindingType: deployedBindingType ?? p.bindingType,
          })),
        })),
      );
  }

  /** The definition snapshot of the revision that ran, for the run trace's mini tree. */
  revision(caseId: string, rev: number): Observable<{ revision: RevisionSnapshot }> {
    const path = `/api/processes/${encodeURIComponent(caseId)}/revisions/${encodeURIComponent(String(rev))}`;
    return this.http.get<{ revision: RevisionSnapshot }>(apiUrl(path));
  }

  private issueUrl(uid: string): string {
    return `${this.baseURL}/${encodeURIComponent(uid)}`;
  }
}

/**
 * The backend's error envelope is `{ error, code }` (error-middleware.ts); fall back
 * to the transport message, then to `fallback`.
 */
export function apiErrorMessage(err: unknown, fallback: string): string {
  const e = err as { error?: { error?: unknown }; message?: unknown } | null;
  const fromBody = e?.error?.error;
  if (typeof fromBody === 'string' && fromBody.trim()) return fromBody;
  if (typeof e?.message === 'string' && e.message.trim()) return e.message;
  return fallback;
}
