import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { RunsTabComponent } from './runs-tab';
import { ProcessService } from '../../services/process.service';
import type { RunSummary } from '../../services/process.models';
import { liveOf, sampleDefinition } from '../../shared/run-trace/run-trace.fixtures';

const run = (over: Partial<RunSummary> = {}): RunSummary => ({
  analysisId: 11,
  issueUid: 'ISSUE-1',
  issueStatus: 'open',
  rev: 2,
  status: 'completed',
  outcomeNode: 'n6',
  recommendation: 'Route to alternate warehouse dock',
  startedAt: '2026-10-21T09:30:00Z',
  durationMs: 40,
  steps: 4,
  ...over,
});

async function mount() {
  const api = {
    runs: vi.fn(() => of({ runs: [run(), run({ analysisId: 12, issueUid: 'ISSUE-2', issueStatus: 'Closed', durationMs: 2 * 3_600_000 + 5 * 60_000 })] })),
    run: vi.fn(() => of({ live: liveOf({ terminal: true }) })),
    revision: vi.fn(() => of({ revision: { definition: sampleDefinition() } })),
  };
  TestBed.configureTestingModule({ imports: [RunsTabComponent], providers: [{ provide: ProcessService, useValue: api }] });
  const fixture = TestBed.createComponent(RunsTabComponent);
  fixture.componentRef.setInput('caseId', '7');
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      fixture.detectChanges();
      await new Promise((r) => setTimeout(r, 0));
      await fixture.whenStable();
    }
    fixture.detectChanges();
  };
  return { fixture, el: fixture.nativeElement as HTMLElement, api, settle };
}

describe('RunsTabComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('lists the runs, with no Refresh button (it refreshes on its own)', async () => {
    const { el } = await mount();
    expect(el.querySelectorAll('[data-testid="runs-table"] tbody tr')).toHaveLength(2);
    expect(el.querySelector('[data-testid="runs-refresh"]')).toBeNull();
    // The issue's status and the analysis's, each in its own column.
    const heads = Array.from(el.querySelectorAll('[data-testid="runs-table"] th')).map((h) => h.textContent!.trim());
    expect(heads).toEqual(['Started (SCO time)', 'Issue', 'Issue status', 'Version', 'Outcome', 'Duration', 'Analysis status']);
    expect(Array.from(el.querySelectorAll('[data-testid="run-issue-status"]')).map((c) => c.textContent)).toEqual(['open', 'closed']);
    // Durations in the units that fit: a run that waited two hours for a decision reads so, not in seconds.
    const durations = Array.from(el.querySelectorAll('[data-testid="runs-table"] tbody tr')).map((r) => r.querySelectorAll('td')[heads.indexOf('Duration')]!.textContent!.trim());
    expect(durations).toEqual(['40 ms', '2 h 5 min']);
    // The outcome is the recommendation itself: no node id in front of it.
    expect(Array.from(el.querySelectorAll('[data-testid="run-outcome"]')).map((c) => c.textContent!.trim())).toEqual(['Route to alternate warehouse dock', 'Route to alternate warehouse dock']);
    expect(Array.from(el.querySelectorAll('button')).map((b) => b.textContent!.trim())).not.toContain('Refresh');
  });

  it('a click on the row opens its run under it, a click again closes it; another row opens that one', async () => {
    const { el, api, settle } = await mount();
    const row = (id: number) => el.querySelector(`[data-run="${id}"]`) as HTMLElement;
    expect(el.querySelector('[data-runs-view], .bp-icon-btn')).toBeNull(); // no View button
    expect(row(11).tagName).toBe('TR');
    row(11).click();
    await settle();
    expect(api.run).toHaveBeenCalledWith('7', 11);
    expect(row(11).nextElementSibling!.getAttribute('data-testid')).toBe('run-trace-row');
    expect(el.querySelector('app-run-trace')).not.toBeNull();
    expect(row(11).getAttribute('aria-expanded')).toBe('true');
    row(11).click();
    await settle();
    expect(el.querySelector('[data-testid="run-trace-row"]')).toBeNull();
    expect(row(11).getAttribute('aria-expanded')).toBe('false');
    row(12).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    expect(api.run).toHaveBeenLastCalledWith('7', 12);
    expect(row(12).nextElementSibling!.getAttribute('data-testid')).toBe('run-trace-row');
  });
});
