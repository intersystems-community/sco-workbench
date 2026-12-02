import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { TestTabComponent, analysisStatusLabel, levelLabel, statusTone } from './test-tab';
import { ProcessService } from '../../services/process.service';
import { IssueService } from '../../services/issue.service';
import type { ProcessState, TestIssue } from '../../services/process.models';
import { liveOf, sampleDefinition } from '../../shared/run-trace/run-trace.fixtures';
import { setWorkflowEnabled } from '../../core/features';
// These specs cover Human decision nodes: this install offers them (WORKFLOW_ENABLED=1) unless a test says not.
beforeEach(() => setWorkflowEnabled(true));
afterEach(() => setWorkflowEnabled(false));


const issue = (over: Partial<TestIssue> = {}): TestIssue => ({
  uid: 'WBTEST-7-A',
  record: 'SS-1',
  status: 'open',
  severity: 3,
  urgency: 2,
  description: null,
  createdAt: '2026-10-15T09:30:00Z',
  analysis: { id: 11, status: 'completed', recommendation: 'Expedite this shipment' },
  ...over,
});

async function mount(opts: { rev?: number | null; state?: ProcessState; dirty?: boolean; issues?: TestIssue[]; createFails?: boolean; runFails?: boolean; noRecords?: boolean; bindingType?: string; decideFails?: boolean } = {}) {
  let issues = opts.issues ?? [issue()];
  const api = {
    testIssues: vi.fn(() => of({ issues })),
    records: vi.fn(() =>
      of(
        opts.noRecords
          ? { records: [], defaultRecord: null }
          : { records: [{ uid: 'SS-1', label: 'SS-1 · Shipped', fields: {} }, { uid: 'SS-2', label: 'SS-2 · In transit · ACME', fields: {} }], defaultRecord: 'SS-1' },
      ),
    ),
    createTestIssue: vi.fn(() => {
      if (opts.createFails) return throwError(() => ({ status: 400, error: { error: 'There is no SupplyShipment with uid nope.', code: 'VALIDATION' } }));
      issues = [issue({ uid: 'WBTEST-7-B', analysis: null }), ...issues];
      return of({ uid: 'WBTEST-7-B' });
    }),
    decideTestIssue: vi.fn(() => (opts.decideFails ? throwError(() => ({ status: 409, error: { error: 'WBTEST-7-W is not waiting for a decision.', code: 'CONFLICT' } })) : of({ uid: 'WBTEST-7-W', nodeId: 'n3', option: 'B', text: 'Reject' }))),
    rerunTestIssue: vi.fn(() =>
      opts.runFails ? throwError(() => ({ status: 400, error: { error: 'The last analysis for the issue is still running.', code: 'VALIDATION' } })) : of({ uid: 'WBTEST-7-A', started: true }),
    ),
    deleteTestIssue: vi.fn(() => of({ uid: 'WBTEST-7-A', deleted: true })),
    revision: vi.fn(() => of({ revision: { definition: sampleDefinition() } })),
  };
  const issuesApi = { live: vi.fn(() => of({ live: liveOf({ issueUid: 'WBTEST-7-B', terminal: true, stage: 'completed', analysis: { ...liveOf().analysis!, status: 'completed', recommendation: 'Escalate to carrier' } }) })) };
  TestBed.configureTestingModule({
    imports: [TestTabComponent],
    providers: [
      { provide: ProcessService, useValue: api },
      { provide: IssueService, useValue: issuesApi },
    ],
  });
  const fixture = TestBed.createComponent(TestTabComponent);
  fixture.componentRef.setInput('caseId', '7');
  fixture.componentRef.setInput('bindingType', opts.bindingType ?? 'SupplyShipment');
  fixture.componentRef.setInput('currentRev', opts.rev === undefined ? 2 : opts.rev);
  fixture.componentRef.setInput('state', opts.state ?? 'deployed');
  fixture.componentRef.setInput('dirty', opts.dirty ?? false);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  // The handlers await several requests before the next render; let them all finish.
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      fixture.detectChanges();
      await new Promise((r) => setTimeout(r, 0));
      await fixture.whenStable();
    }
    fixture.detectChanges();
  };
  return { fixture, el, api, issuesApi, component: fixture.componentInstance, settle };
}

describe('TestTabComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('a process that was never deployed cannot be tested', async () => {
    const { el, api } = await mount({ rev: null, state: 'draft', issues: [] });
    expect(el.querySelector('[data-testid="test-not-deployed"]')!.textContent).toContain('Deploy this process to test it');
    expect((el.querySelector('[data-testid="test-create"]') as HTMLButtonElement).disabled).toBe(true);
    expect((el.querySelector('[data-testid="test-record"]') as HTMLInputElement).disabled).toBe(true);
    expect(api.createTestIssue).not.toHaveBeenCalled();
  });

  it('says which revision runs when the draft is unsaved or differs from it', async () => {
    const unsaved = await mount({ dirty: true });
    expect(unsaved.el.querySelector('[data-testid="test-not-running"]')!.textContent).toContain('SCO runs v2');
    TestBed.resetTestingModule();
    const modified = await mount({ state: 'modified' });
    expect(modified.el.querySelector('[data-testid="test-not-running"]')!.textContent).toContain('tests run v2');
    TestBed.resetTestingModule();
    const clean = await mount();
    expect(clean.el.querySelector('[data-testid="test-not-running"]')).toBeNull();
  });

  it('a deployed process SCO no longer has cannot be tested until it is deployed again', async () => {
    const { el, api } = await mount({ state: 'missing' });
    expect(el.querySelector('[data-testid="test-not-running"]')!.textContent).toContain('SCO no longer has v2');
    expect(el.querySelector('[data-testid="test-not-running"]')!.textContent).toContain('Update');
    expect((el.querySelector('[data-testid="test-create"]') as HTMLButtonElement).disabled).toBe(true);
    expect((el.querySelector('[data-testid="test-record"]') as HTMLInputElement).disabled).toBe(true);
    // Its test issues are still in SCO: listed, and they can be deleted, but not run.
    const run = el.querySelector('[data-run="WBTEST-7-A"]') as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    expect(api.createTestIssue).not.toHaveBeenCalled();
  });

  it('what a test does is behind an ⓘ next to "New test issue", as a card: not a paragraph on the page', async () => {
    const { el } = await mount({ issues: [] });
    const head = el.querySelector('.tt-new-head')!;
    expect(head.querySelector('.tt-title')!.textContent).toBe('New test issue');
    expect(head.querySelector('[data-testid="test-help"] .ni-info')).not.toBeNull();
    expect(el.textContent).not.toContain('run it from the list below');
    const card = el.querySelector('[data-testid="test-help-text"]')!;
    expect(card.getAttribute('role')).toBe('tooltip');
    expect(card.querySelector('.ni-card__title')!.textContent).toBe('Testing on a sample issue');
    const lines = Array.from(card.querySelectorAll('li')).map((li) => li.textContent!.trim());
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^Creates a real SCO issue on the \w+ you pick\.$/);
    expect(lines[1]).toMatch(/^It runs v\d+, the version running in SCO\.$/);
    expect(card.querySelector('.ni-card__foot')!.textContent).toContain('Test issues are named WBTEST-…');
  });

  it('not deployed: no ⓘ, the alert says what to do', async () => {
    const { el } = await mount({ rev: null, state: 'draft', issues: [] });
    expect(el.querySelector('[data-testid="test-help"]')).toBeNull();
  });

  it('lists its test issues with their analysis and recommendation', async () => {
    const { el } = await mount({ issues: [issue(), issue({ uid: 'WBTEST-7-C', severity: null, analysis: null })] });
    const rows = Array.from(el.querySelectorAll('[data-issue]'));
    expect(rows.map((r) => r.getAttribute('data-issue'))).toEqual(['WBTEST-7-A', 'WBTEST-7-C']);
    expect(rows[0]!.textContent).toContain('Medium'); // severity 3 on the KPI scale
    expect(rows[0]!.textContent).toContain('Expedite this shipment');
    expect(rows[1]!.textContent).toContain('not run');
    expect(rows[1]!.textContent).toContain('—');
  });

  it('creates an issue on the default record with the chosen severity, without running it; Run starts its analysis', async () => {
    const { el, api, issuesApi, settle } = await mount();
    expect((el.querySelector('[data-testid="test-record"]') as HTMLInputElement).value).toBe('SS-1');
    const sev = el.querySelector('[data-testid="test-severity"]') as HTMLSelectElement;
    sev.value = '4';
    sev.dispatchEvent(new Event('change'));
    (el.querySelector('[data-testid="test-create"]') as HTMLButtonElement).click();
    await settle();
    expect(api.createTestIssue).toHaveBeenCalledWith('7', { record: 'SS-1', severity: 4, urgency: 3 });
    // Created, listed (highlighted as new) and not run: no analysis is shown or read.
    const row = el.querySelector('[data-issue="WBTEST-7-B"]')!;
    expect(row.classList).toContain('bp-xrow--new');
    expect(row.textContent).toContain('not run');
    expect(api.rerunTestIssue).not.toHaveBeenCalled();
    expect(issuesApi.live).not.toHaveBeenCalled();
    expect(el.querySelector('[data-testid="test-trace"]')).toBeNull();

    (el.querySelector('button[data-run="WBTEST-7-B"]') as HTMLButtonElement).click();
    await settle();
    expect(api.rerunTestIssue).toHaveBeenCalledWith('7', 'WBTEST-7-B');
    expect(issuesApi.live).toHaveBeenCalledWith('WBTEST-7-B');
    expect(el.querySelector('[data-issue="WBTEST-7-B"]')!.classList).toContain('bp-xrow--active');
    expect(el.querySelector('[data-testid="test-outcome"]')!.textContent).toContain('Escalate to carrier');
    expect(el.querySelector('app-run-trace')).not.toBeNull();
    expect(api.revision).toHaveBeenCalledWith('7', 4);
  });

  it('"Create issue"; the record is picked from a list of the available records', async () => {
    const { el, api, fixture } = await mount();
    expect((el.querySelector('[data-testid="test-create"]') as HTMLButtonElement).textContent!.trim()).toBe('Create issue');
    expect(api.records).toHaveBeenCalledWith('SupplyShipment', '', 100);
    const input = el.querySelector('[data-testid="test-record"]') as HTMLInputElement;
    input.dispatchEvent(new Event('focus'));
    fixture.detectChanges();
    const options = Array.from(el.querySelectorAll('[data-testid="test-record-list"] [role="option"]'));
    expect(options.map((o) => o.getAttribute('data-uid'))).toEqual(['SS-1', 'SS-2']);
    expect(options[1]!.textContent!.trim()).toBe('SS-2');
    (options[1] as HTMLElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(input.value).toBe('SS-2');
    expect(el.querySelector('[data-testid="test-record-list"]')).toBeNull();
  });

  it('has no Refresh button: the list refreshes on its own', async () => {
    const { el } = await mount();
    expect(el.querySelector('[data-testid="test-refresh"]')).toBeNull();
    expect(Array.from(el.querySelectorAll('button')).map((b) => b.textContent!.trim())).not.toContain('Refresh');
  });

  it('a click on the row opens its analysis under it and a click again closes it; Run and Delete do not toggle it', async () => {
    const { el, settle, issuesApi } = await mount();
    const row = () => el.querySelector('[data-issue="WBTEST-7-A"]') as HTMLElement;
    // No View button any more: Run and Delete only, icons with hints.
    expect(el.querySelector('[data-view]')).toBeNull();
    expect(Array.from(row().querySelectorAll('.tt-actions button')).map((b) => b.getAttribute('data-tooltip'))).toEqual(['Run the analysis', 'Delete the issue from SCO']);
    expect(row().getAttribute('aria-expanded')).toBe('false');
    row().click();
    await settle();
    expect(issuesApi.live).toHaveBeenCalledWith('WBTEST-7-A');
    // The analysis is the row right under the issue's.
    expect(row().nextElementSibling!.getAttribute('data-testid')).toBe('test-trace-row');
    expect(row().getAttribute('aria-expanded')).toBe('true');
    expect(row().classList).toContain('bp-xrow--active');
    row().click();
    await settle();
    expect(el.querySelector('[data-testid="test-trace"]')).toBeNull();
    expect(row().getAttribute('aria-expanded')).toBe('false');
    // Delete asks first and does not open or close the row.
    (el.querySelector('[data-delete="WBTEST-7-A"]') as HTMLButtonElement).click();
    await settle();
    expect(el.querySelector('[data-testid="test-trace"]')).toBeNull();
  });

  it('the keyboard opens and closes a row too (Enter or Space on the row)', async () => {
    const { el, settle } = await mount();
    const row = el.querySelector('[data-issue="WBTEST-7-A"]') as HTMLElement;
    expect(row.getAttribute('tabindex')).toBe('0');
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    expect(el.querySelector('[data-testid="test-trace"]')).not.toBeNull();
    row.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    await settle();
    expect(el.querySelector('[data-testid="test-trace"]')).toBeNull();
    // Enter on a button in the row is that button's, not the row's.
    (el.querySelector('[data-delete="WBTEST-7-A"]') as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    expect(el.querySelector('[data-testid="test-trace"]')).toBeNull();
  });

  it('an issue never run says so when opened', async () => {
    const { el, settle, issuesApi } = await mount({ issues: [issue({ uid: 'WBTEST-7-N', analysis: null })] });
    issuesApi.live.mockReturnValue(of({ live: liveOf({ issueUid: 'WBTEST-7-N', analysis: null, stage: 'none', terminal: false }) }) as never);
    (el.querySelector('[data-issue="WBTEST-7-N"]') as HTMLElement).click();
    await settle();
    expect(el.querySelector('[data-testid="test-not-run"]')!.textContent).toContain('Not run yet');
    expect(el.querySelector('app-run-trace')).toBeNull();
  });

  it('a closed issue cannot be run: Run is greyed out and says why; the row says closed', async () => {
    const { el, api } = await mount({ issues: [issue({ uid: 'WBTEST-7-C', status: 'Closed' })] });
    const run = el.querySelector('[data-run="WBTEST-7-C"]') as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    expect(run.getAttribute('data-tooltip')).toBe('Closed: SCO never analyses a closed issue again. Create a new issue to test again.');
    // Its own column, not a badge by the uid; the analysis status is a separate column.
    const row = el.querySelector('[data-issue="WBTEST-7-C"]')!;
    expect(row.querySelector('[data-testid="test-issue-status"]')!.textContent).toBe('closed');
    expect(row.querySelector('td:first-child')!.textContent!.trim()).toBe('WBTEST-7-C');
    const heads = Array.from(el.querySelectorAll('[data-testid="test-issues"] th')).map((h) => h.textContent!.trim());
    expect(heads).toEqual(['Issue', 'Record', 'Severity', 'Created (SCO time)', 'Issue status', 'Analysis status', 'Recommendation', 'Actions']);
    // Its analysis still opens, and Delete still works on it.
    expect(row.getAttribute('tabindex')).toBe('0');
    expect((el.querySelector('[data-delete="WBTEST-7-C"]') as HTMLButtonElement).disabled).toBe(false);
    expect(api.rerunTestIssue).not.toHaveBeenCalled();
  });

  it('a Run that SCO refuses says why above the list, with the analysis panel closed', async () => {
    const { el, settle } = await mount({ runFails: true });
    expect(el.querySelector('[data-testid="test-trace"]')).toBeNull();
    (el.querySelector('[data-run="WBTEST-7-A"]') as HTMLButtonElement).click();
    await settle();
    expect(el.querySelector('[data-testid="test-run-error"]')!.textContent).toContain('The last analysis for the issue is still running.');
  });

  it('the row actions sit in the cell that shows them only on hover', async () => {
    const { el } = await mount();
    const cell = el.querySelector('[data-issue="WBTEST-7-A"] td:last-child') as HTMLElement;
    // A table cell (not flex), so the row's bottom border spans the whole table.
    expect(cell.classList).toContain('tt-actions-cell');
    expect(cell.classList).not.toContain('tt-actions');
    expect(cell.querySelector('.tt-actions')!.querySelectorAll('button')).toHaveLength(2);
  });

  it('shows why an issue could not be created', async () => {
    const { el, settle } = await mount({ createFails: true });
    (el.querySelector('[data-testid="test-create"]') as HTMLButtonElement).click();
    await settle();
    expect(el.querySelector('[data-testid="test-create-error"]')!.textContent).toContain('There is no SupplyShipment with uid nope.');
    expect(el.querySelector('[data-testid="test-trace"]')).toBeNull();
  });

  it('runs an issue and deletes one only after confirming', async () => {
    const { el, api, settle } = await mount();
    (el.querySelector('[aria-label="Run WBTEST-7-A"]') as HTMLButtonElement).click();
    await settle();
    expect(api.rerunTestIssue).toHaveBeenCalledWith('7', 'WBTEST-7-A');
    expect(el.querySelector('[data-testid="test-trace"]')).not.toBeNull();

    (el.querySelector('[aria-label="Delete WBTEST-7-A"]') as HTMLButtonElement).click();
    await settle();
    expect(api.deleteTestIssue).not.toHaveBeenCalled();
    const confirm = Array.from(el.querySelectorAll('.cd-btn')).find((b) => b.textContent?.trim() === 'Delete') as HTMLButtonElement;
    confirm.click();
    await settle();
    expect(api.deleteTestIssue).toHaveBeenCalledWith('7', 'WBTEST-7-A');
    expect(el.querySelector('[data-issue="WBTEST-7-A"]')).toBeNull();
    expect(el.querySelector('[data-testid="test-trace"]')).toBeNull();
  });

  it('an empty bound table: says there is nothing to test on', async () => {
    const { el, settle } = await mount({ issues: [], noRecords: true });
    await settle();
    expect(el.querySelector('[data-testid="test-no-records"]')!.textContent).toContain('There are no SupplyShipment records');
    expect((el.querySelector('[data-testid="test-create"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('labels and tones', () => {
    // The KPI scale: 1 is MOST critical — 1–2 High, 3 Medium, 4–5 Low.
    expect([1, 2, 3, 4, 5, null].map(levelLabel)).toEqual(['High', 'High', 'Medium', 'Low', 'Low', '—']);
    expect(['completed', 'failed', 'running custom bp', undefined].map(statusTone)).toEqual(['ok', 'error', 'info', 'neutral']);
  });

  it('a run waiting for a person reads "needs your decision", and its task can be decided from the row', async () => {
    const waiting = issue({ uid: 'WBTEST-7-W', analysis: { id: 12, status: 'workflow', recommendation: null } });
    const { el, api, issuesApi, settle, component } = await mount({ issues: [waiting] });
    expect(el.querySelector('[data-testid="needs-decision"]')!.textContent!.trim()).toBe('needs your decision');
    expect(component.waitingCount()).toBe(1);
    issuesApi.live.mockReturnValue(of({ live: liveOf({
      issueUid: 'WBTEST-7-W', stage: 'awaiting', terminal: false, headline: 'Waiting for your decision on n3 · Approve?',
      task: { nodeId: 'n3', text: 'Approve expediting?', options: [{ key: 'A', text: 'Approve' }, { key: 'B', text: 'Reject' }], role: 'SCO Workbench Admin', taskId: '23', since: null },
    }) }) as never);
    (el.querySelector('[data-issue="WBTEST-7-W"]') as HTMLElement).click();
    await settle();
    const card = el.querySelector('[data-testid="workflow-task"]')!;
    expect(card.textContent).toContain('Approve expediting?');
    (card.querySelector('[data-option="B"]') as HTMLButtonElement).click();
    await settle();
    expect(api.decideTestIssue).toHaveBeenCalledWith('7', 'WBTEST-7-W', 'B');
  });

  it('a refused choice is shown on the card', async () => {
    const waiting = issue({ uid: 'WBTEST-7-W', analysis: { id: 12, status: 'workflow', recommendation: null } });
    const { el, issuesApi, settle } = await mount({ issues: [waiting], decideFails: true });
    issuesApi.live.mockReturnValue(of({ live: liveOf({ stage: 'awaiting', terminal: false, task: { nodeId: 'n3', text: 'Approve?', options: [{ key: 'A', text: 'Yes' }, { key: 'B', text: 'No' }], role: 'SCO Workbench Admin', taskId: '1', since: null } }) }) as never);
    (el.querySelector('[data-issue="WBTEST-7-W"]') as HTMLElement).click();
    await settle();
    (el.querySelector('[data-option="A"]') as HTMLButtonElement).click();
    await settle();
    expect(el.querySelector('[data-testid="workflow-task-error"]')!.textContent).toContain('not waiting for a decision');
  });

  it('labels and tones: workflow is a warning to act on, terminated a cancellation', () => {
    expect(analysisStatusLabel('workflow')).toBe('needs your decision');
    expect(statusTone('workflow')).toBe('warn');
    expect(analysisStatusLabel('terminated')).toBe('cancelled');
    expect(analysisStatusLabel(undefined)).toBe('not run');
    expect(analysisStatusLabel('completed')).toBe('completed');
  });

  it('WORKFLOW_ENABLED off (the default): the ⓘ says nothing about deciding at a Human decision node', async () => {
    setWorkflowEnabled(false);
    const { el } = await mount({ issues: [] });
    const lines = Array.from(el.querySelectorAll('[data-testid="test-help-text"] li')).map((li) => li.textContent!.trim());
    expect(lines).toHaveLength(3);
    expect(lines.join(' ')).not.toContain('Human decision');
  });
});
