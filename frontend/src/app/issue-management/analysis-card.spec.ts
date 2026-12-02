import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { of, throwError, type Observable } from 'rxjs';
import type { AnalysisRow, LiveAnalysis, ProcessSummary } from '../services/analysis.models';
import { IssueService, type IssueDetail } from '../services/issue.service';
import { liveOf, sampleDefinition, step } from '../shared/run-trace/run-trace.fixtures';
import { AnalysisCardComponent } from './analysis-card';
import { POLL_FAST_MS, POLL_STOP_AFTER_MS } from '../shared/run-trace/analysis-poller';
import { issueOf, processOf } from './analysis.fixtures';

const ANALYSIS: AnalysisRow = {
  id: 12, runSequence: 3, processName: 'B', status: 'created', statusMessage: null,
  recommendation: null, supportingData: null, sessionId: null, createdAt: null,
};

function completedLive(over: Partial<LiveAnalysis> = {}): LiveAnalysis {
  return liveOf({
    stage: 'completed',
    terminal: true,
    headline: 'Completed · rev 4 · 3 steps',
    analysis: { ...ANALYSIS, status: 'completed', recommendation: 'Escalate to carrier', runSequence: 3 },
    steps: [step({ nodeId: 'n2', output: { value: 'yes' } }), step({ nodeId: 'n3', output: { value: 'Late' } }),
      step({ nodeId: 'n5', kind: 'leaf' })],
    ...over,
  });
}

interface Setup {
  issue?: IssueDetail;
  processes?: ProcessSummary[] | null;
  live?: (uid: string) => Observable<{ live: LiveAnalysis }>;
  close?: () => Observable<{ issue: IssueDetail }>;
}

function setup(opts: Setup = {}) {
  const service = {
    live: vi.fn(opts.live ?? (() => of({ live: completedLive() }))),
    runAnalysis: vi.fn(() => of({ analysis: ANALYSIS })),
    close: vi.fn(opts.close ?? (() => of({ issue: issueOf({ status: 'Closed', resolutionNote: 'ok' }) }))),
    get: vi.fn((uid: string) => of({ issue: issueOf({ uid, latestAnalysis: { status: 'completed' } }) })),
    revision: vi.fn(() => of({ revision: { rev: 4, caseId: '7', deployedAt: '', definition: sampleDefinition() } })),
    analysisProcesses: vi.fn(),
  };
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    imports: [AnalysisCardComponent],
    providers: [{ provide: IssueService, useValue: service }],
  });
  const fixture = TestBed.createComponent(AnalysisCardComponent);
  fixture.componentRef.setInput('issue', opts.issue ?? issueOf());
  fixture.componentRef.setInput('processes', opts.processes === undefined ? [processOf('A'), processOf('B')] : opts.processes);
  fixture.detectChanges();
  const refreshed = vi.fn();
  const closed = vi.fn();
  fixture.componentInstance.issueRefreshed.subscribe(refreshed);
  fixture.componentInstance.issueClosed.subscribe(closed);
  return { fixture, service, refreshed, closed, el: fixture.nativeElement as HTMLElement };
}

const button = (el: HTMLElement, cls: string) => el.querySelector<HTMLButtonElement>(`button.${cls}`);

describe('AnalysisCardComponent', () => {
  afterEach(() => vi.useRealTimers());

  it('no analysis: "No analysis yet" and Run analysis defaults to issue.processName', () => {
    const { el, service } = setup({ issue: issueOf({ processName: 'B' }) });
    expect(el.textContent).toContain('No analysis yet');
    expect(service.live).not.toHaveBeenCalled(); // nothing to poll yet
    expect(el.querySelector<HTMLSelectElement>('select.ac-select')!.value).toBe('B');
    expect(button(el, 'ac-close')).toBeNull(); // nothing to close on
    expect(el.textContent).not.toMatch(/IRIS/);
  });

  it('Run analysis posts the chosen process and starts polling the live endpoint', () => {
    vi.useFakeTimers();
    const live = vi.fn(() => of({ live: liveOf({ stage: 'queued', steps: [] }) }));
    const { el, service, fixture } = setup({ live });
    const select = el.querySelector<HTMLSelectElement>('select.ac-select')!;
    select.value = 'B';
    select.dispatchEvent(new Event('change'));

    button(el, 'ac-run')!.click();
    fixture.detectChanges();

    expect(service.runAnalysis).toHaveBeenCalledWith('g-1', 'B');
    expect(live).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(POLL_FAST_MS);
    expect(live).toHaveBeenCalledTimes(2);
    expect(service.get).not.toHaveBeenCalled(); // never GET the issue while running
    fixture.destroy();
  });

  it('a failed Run analysis shows the backend`s reason', () => {
    const { el, service, fixture } = setup();
    service.runAnalysis.mockReturnValueOnce(throwError(() => ({ error: { error: 'The production is not running.' } })));
    button(el, 'ac-run')!.click();
    fixture.detectChanges();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('The production is not running.');
    expect(button(el, 'ac-run')!.disabled).toBe(false);
  });

  it('while running: Close issue is disabled and there is no Run button', () => {
    vi.useFakeTimers();
    const { el, fixture } = setup({
      issue: issueOf({ latestAnalysis: { status: 'running custom bp' } }),
      live: () => of({ live: liveOf({ steps: [step({ nodeId: 'n2', status: 'running' })] }) }),
    });
    fixture.detectChanges();
    expect(el.querySelector('app-run-trace')).not.toBeNull();
    expect(button(el, 'ac-close')!.disabled).toBe(true);
    expect(button(el, 'ac-run')).toBeNull();
    fixture.componentInstance.openClose(); // even programmatically
    fixture.detectChanges();
    expect(el.querySelector('app-close-issue-dialog')).toBeNull();
    fixture.destroy();
  });

  it('completed: the recommendation, run # and rev, the tree of that revision, Close and Re-run', () => {
    const { el, service, fixture } = setup({ issue: issueOf({ latestAnalysis: { status: 'completed' } }) });
    fixture.detectChanges();
    expect(el.querySelector('.ac-reco')?.textContent?.trim()).toBe('Escalate to carrier');
    expect(el.querySelector('.ac-meta')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Run #3 · v4');
    expect(service.revision).toHaveBeenCalledWith('7', 4);
    expect(el.querySelector('app-run-trace-tree')).not.toBeNull();
    expect(button(el, 'ac-close')!.disabled).toBe(false);
    expect(button(el, 'ac-run')!.textContent?.trim()).toBe('Re-run analysis');
    // An analysis that was already finished doesn't re-read the issue.
    expect(service.get).not.toHaveBeenCalled();
  });

  it('a revision that cannot be loaded still shows the steps, just no tree', () => {
    const { el, service, fixture } = setup({ issue: issueOf({ latestAnalysis: { status: 'completed' } }) });
    service.revision.mockReturnValue(throwError(() => ({ status: 404 })));
    fixture.componentRef.setInput('issue', issueOf({ uid: 'g-2', latestAnalysis: { status: 'completed' } }));
    fixture.detectChanges();
    expect(el.querySelector('app-run-trace-tree')).toBeNull();
    expect(el.querySelectorAll('.rt-step').length).toBe(3);
  });

  it('failed: "Analysis failed: <statusMessage>", with Re-run and Close', () => {
    const { el, fixture } = setup({
      issue: issueOf({ latestAnalysis: { status: 'failed' } }),
      live: () => of({ live: liveOf({
        stage: 'failed', terminal: true,
        analysis: { ...ANALYSIS, status: 'failed', statusMessage: 'n2: query failed: Field X not found' },
      }) }),
    });
    fixture.detectChanges();
    expect(el.querySelector('.ac-failed')?.textContent).toContain('Analysis failed: n2: query failed: Field X not found');
    expect(button(el, 'ac-run')).not.toBeNull();
    expect(button(el, 'ac-close')!.disabled).toBe(false);
  });

  it('closed issue: read-only recommendation and "Closed: …", no actions, no polling', () => {
    const { el, service } = setup({
      issue: issueOf({
        status: 'Closed',
        resolutionNote: 'Accepted recommendation: Escalate to carrier',
        latestAnalysis: { status: 'completed', recommendation: 'Escalate to carrier' },
      }),
    });
    expect(el.querySelector('.ac-reco')?.textContent?.trim()).toBe('Escalate to carrier');
    expect(el.querySelector('.ac-closed')?.textContent).toContain('Closed: Accepted recommendation: Escalate to carrier');
    expect(el.querySelectorAll('button')).toHaveLength(0);
    expect(service.live).not.toHaveBeenCalled();
  });

  it('Close issue: prefilled comment, posts it, and emits the closed issue', () => {
    const { el, service, closed, fixture } = setup({ issue: issueOf({ latestAnalysis: { status: 'completed' } }) });
    fixture.detectChanges();
    button(el, 'ac-close')!.click();
    fixture.detectChanges();
    const textarea = el.querySelector<HTMLTextAreaElement>('app-close-issue-dialog textarea')!;
    expect(textarea.value).toBe('Accepted recommendation: Escalate to carrier');

    button(el, 'ci-submit')!.click();
    fixture.detectChanges();
    expect(service.close).toHaveBeenCalledWith('g-1', 'Accepted recommendation: Escalate to carrier');
    expect(closed).toHaveBeenCalledWith(expect.objectContaining({ status: 'Closed' }));
    expect(el.querySelector('app-close-issue-dialog')).toBeNull();
  });

  it('Close issue refused by SCO (400): the reason shows in the dialog, which stays open', () => {
    const { el, closed, fixture } = setup({
      issue: issueOf({ latestAnalysis: { status: 'completed' } }),
      close: () => throwError(() => ({ status: 400, error: { error: 'SCO did not close the issue: analysis is running.' } })),
    });
    fixture.detectChanges();
    button(el, 'ac-close')!.click();
    fixture.detectChanges();
    button(el, 'ci-submit')!.click();
    fixture.detectChanges();
    expect(el.querySelector('.ci-error')?.textContent).toContain('analysis is running');
    expect(el.querySelector('app-close-issue-dialog')).not.toBeNull();
    expect(closed).not.toHaveBeenCalled();
  });

  it('re-reads the issue exactly once when a run it watched finishes', () => {
    vi.useFakeTimers();
    let n = 0;
    const { service, refreshed, fixture } = setup({
      issue: issueOf({ latestAnalysis: { status: 'created' } }),
      live: () => of({ live: ++n < 3 ? liveOf({ stage: 'queued' }) : completedLive() }),
    });
    vi.advanceTimersByTime(10 * POLL_FAST_MS);
    expect(service.live).toHaveBeenCalledTimes(3);
    expect(service.get).toHaveBeenCalledTimes(1);
    expect(refreshed).toHaveBeenCalledTimes(1);
    fixture.destroy();
  });

  it('stops polling the old issue when another issue is shown', () => {
    vi.useFakeTimers();
    const { service, fixture } = setup({
      issue: issueOf({ uid: 'g-1', latestAnalysis: { status: 'running custom bp' } }),
      live: () => of({ live: liveOf() }),
    });
    vi.advanceTimersByTime(POLL_FAST_MS);
    expect(service.live.mock.calls.map((c) => c[0])).toEqual(['g-1', 'g-1']);

    fixture.componentRef.setInput('issue', issueOf({ uid: 'g-2' })); // never analysed
    fixture.detectChanges();
    vi.advanceTimersByTime(10 * POLL_FAST_MS);
    expect(service.live.mock.calls.map((c) => c[0])).toEqual(['g-1', 'g-1']);
    fixture.destroy();
  });

  it('stops polling when destroyed', () => {
    vi.useFakeTimers();
    const { service, fixture } = setup({
      issue: issueOf({ latestAnalysis: { status: 'running custom bp' } }),
      live: () => of({ live: liveOf() }),
    });
    fixture.destroy();
    vi.advanceTimersByTime(POLL_STOP_AFTER_MS);
    expect(service.live).toHaveBeenCalledTimes(1);
  });

  it('after 15 minutes says it is still running in SCO, and "Check again" resumes', () => {
    vi.useFakeTimers();
    const { el, service, fixture } = setup({
      issue: issueOf({ latestAnalysis: { status: 'running custom bp' } }),
      live: () => of({ live: liveOf() }),
    });
    vi.advanceTimersByTime(POLL_STOP_AFTER_MS);
    fixture.detectChanges();
    expect(el.textContent).toContain('Still running in SCO');
    const calls = service.live.mock.calls.length;

    el.querySelector<HTMLButtonElement>('button.ac-link')!.click();
    fixture.detectChanges();
    expect(service.live).toHaveBeenCalledTimes(calls + 1);
    expect(el.textContent).not.toContain('Still running in SCO');
    fixture.destroy();
  });

  it('a transient live-read failure is shown without stopping the run view', () => {
    vi.useFakeTimers();
    let n = 0;
    const { el, fixture } = setup({
      issue: issueOf({ latestAnalysis: { status: 'running custom bp' } }),
      live: () => (++n === 1 ? throwError(() => ({ error: { error: 'SCO is busy' } })) : of({ live: liveOf() })),
    });
    fixture.detectChanges();
    expect(el.textContent).toContain('SCO is busy');
    vi.advanceTimersByTime(POLL_FAST_MS);
    fixture.detectChanges();
    expect(el.textContent).not.toContain('SCO is busy');
    fixture.destroy();
  });
});
