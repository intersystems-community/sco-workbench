import { of, type Observable } from 'rxjs';
import { catchError, map, tap } from 'rxjs/operators';
import type { ProcessSummary } from '../services/analysis.models';
import type { IssueService } from '../services/issue.service';

/**
 * Which deployed Workbench processes can analyse issues about a given impacted
 * type, cached per type so paging through issues of one type asks once.
 *
 * A failed lookup (no such route on an older backend, SCO unreachable) resolves to
 * "none" and is NOT cached: the page then keeps its "What now?" tile, exactly as
 * before the feature existed, and the next issue asks again.
 */
export class AnalysisProcessLookup {
  private readonly cache = new Map<string, readonly ProcessSummary[]>();

  constructor(private readonly issues: IssueService) {}

  forType(type: string | null): Observable<readonly ProcessSummary[]> {
    if (!type) return of([]);
    const hit = this.cache.get(type);
    if (hit) return of(hit);
    return this.issues.analysisProcesses(type).pipe(
      map((res) => (Array.isArray(res?.processes) ? res.processes : [])),
      tap((list) => this.cache.set(type, list)),
      catchError(() => of([])),
    );
  }
}
