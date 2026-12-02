import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { IssueManagementComponent } from './issue-management';
import { IssueService, type IssueCounts, type IssueDetail } from '../services/issue.service';
import { WorkbenchBridgeService } from '../core/workbench-bridge.service';
import type { ProcessSummary } from '../services/analysis.models';
import { liveOf } from '../shared/run-trace/run-trace.fixtures';
import { issueOf, processOf } from './analysis.fixtures';

/**
 * The analysis card inside the issue page: when it replaces the "What now?" tile,
 * and what the page does when the card closes an issue.
 */
const COUNTS: IssueCounts = { total: 2, byKpi: { EarlyArrival: 2 }, bySeverity: { High: 2, Medium: 0, Low: 0 }, workQueue: 0 };

function setup(opts: { issue?: IssueDetail; processes?: () => ReturnType<IssueService['analysisProcesses']> } = {}) {
  const issue = opts.issue ?? issueOf();
  const service = {
    counts: vi.fn(() => of({ counts: COUNTS })),
    list: vi.fn(() => of({ issues: [issue, { ...issue, uid: 'g-2' }], totalCount: 2, truncated: false, cap: 1000 })),
    get: vi.fn((uid: string) => of({ issue: { ...issue, uid } })),
    analysisProcesses: vi.fn(opts.processes ?? (() => of({ processes: [processOf('EarlyArrivalBP')] as ProcessSummary[] }))),
    live: vi.fn(() => of({ live: liveOf({ stage: 'completed', terminal: true, revision: null }) })),
    revision: vi.fn(),
    runAnalysis: vi.fn(),
    close: vi.fn(() => of({ issue: { ...issue, status: 'Closed', resolutionNote: 'Accepted recommendation: Escalate' } })),
  };
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    imports: [IssueManagementComponent],
    providers: [{ provide: IssueService, useValue: service }],
  });
  TestBed.inject(WorkbenchBridgeService).activeView.set('issue-management');
  const fixture = TestBed.createComponent(IssueManagementComponent);
  fixture.detectChanges();
  const component = fixture.componentInstance;
  component.selectCategory({ group: 'kpi', value: 'EarlyArrival', label: 'EarlyArrival' });
  component.selectIssue(issue);
  fixture.detectChanges();
  return { fixture, component, service, el: fixture.nativeElement as HTMLElement };
}

describe('IssueManagementComponent — analysis card', () => {
  it('replaces "What now?" with "No analysis yet" when a Workbench process exists for the type', () => {
    const { el, service } = setup();
    expect(service.analysisProcesses).toHaveBeenCalledWith('SupplyShipment');
    expect(el.querySelector('app-analysis-card')?.textContent).toContain('No analysis yet');
    expect(el.querySelector('.im-next-tile')).toBeNull();
  });

  it('keeps the existing tile when no Workbench process exists for the type', () => {
    const { el } = setup({ processes: () => of({ processes: [] }) });
    expect(el.querySelector('app-analysis-card')).toBeNull();
    expect(el.querySelector('.im-next-tile')).not.toBeNull();
  });

  it('keeps the existing tile when the process lookup fails (older backend)', () => {
    const { el } = setup({ processes: () => throwError(() => ({ status: 404 })) });
    expect(el.querySelector('app-analysis-card')).toBeNull();
    expect(el.querySelector('.im-next-tile')).not.toBeNull();
  });

  it('asks once per impacted type while paging through issues', () => {
    const { component, service } = setup();
    component.back();
    component.selectIssue(issueOf({ uid: 'g-2' }));
    expect(service.analysisProcesses).toHaveBeenCalledTimes(1);
  });

  it('an issue with no impacted type never queries processes', () => {
    const { service, el } = setup({ issue: issueOf({ impactedObjectType: null }) });
    expect(service.analysisProcesses).not.toHaveBeenCalled();
    expect(el.querySelector('.im-next-tile')).not.toBeNull();
  });

  it('after Close issue: shows the issue closed, updates its row and recounts the nav', () => {
    const { component, service, fixture, el } = setup({
      issue: issueOf({ latestAnalysis: { status: 'completed', recommendation: 'Escalate' } }),
    });
    fixture.detectChanges();
    el.querySelector<HTMLButtonElement>('button.ac-close')!.click();
    fixture.detectChanges();
    el.querySelector<HTMLButtonElement>('button.ci-submit')!.click();
    fixture.detectChanges();

    expect(service.close).toHaveBeenCalledWith('g-1', 'Accepted recommendation: Escalate');
    expect(component.selectedIssue()?.status).toBe('Closed');
    expect(component.issues().find((r) => r.uid === 'g-1')?.status).toBe('Closed');
    expect(component.issues().find((r) => r.uid === 'g-2')?.status).toBe('Open');
    expect(service.counts).toHaveBeenCalledTimes(2);
    // Read-only now; the note is in the card, not repeated under RESOLUTION.
    expect(el.querySelector('.ac-closed')?.textContent).toContain('Closed: Accepted recommendation: Escalate');
    expect(el.querySelector('button.ac-close')).toBeNull();
    expect(el.textContent?.match(/Accepted recommendation: Escalate/g)).toHaveLength(1);
  });
});
