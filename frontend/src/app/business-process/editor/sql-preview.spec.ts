import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { SqlPreviewComponent, asOfParam, toInputValue } from './sql-preview';
import { ProcessEditorStore } from './process-editor.store';
import { ProcessService } from '../../services/process.service';
import { sampleCase, sampleLogic, samplePreview } from '../testing';
import type { ProcessCase } from '../../services/process.models';
import { setNodeText } from '../tree-ops';

function apiMock(pc: ProcessCase) {
  return {
    records: vi.fn(() => of({ records: [{ uid: 'SS-1044', label: 'SS-1044', fields: {} }], defaultRecord: 'SS-1044' })),
    preview: vi.fn(() => of({ preview: samplePreview({ flags: [{ code: 'FIXED_DATE' as const, detail: "'2026-10-14' is a fixed date" }] }) })),
    confirm: vi.fn(() => of({ process: pc })),
    generate: vi.fn(() => of({ ok: true, nodeId: 'n2', attempts: [] })),
    get: vi.fn(() => of({ process: pc })),
    validate: vi.fn(() => of({ validation: pc.validation })),
    scoNow: vi.fn(() => of({ now: '2026-10-15 20:05:41' })),
  };
}

function mount(pc: ProcessCase) {
  const api = apiMock(pc);
  TestBed.configureTestingModule({
    imports: [SqlPreviewComponent],
    providers: [ProcessEditorStore, { provide: ProcessService, useValue: api }],
  });
  const store = TestBed.inject(ProcessEditorStore);
  store.applyCase(pc, 'replace');
  store.select({ kind: 'node', id: 'n2' });
  const fixture = TestBed.createComponent(SqlPreviewComponent);
  fixture.componentRef.setInput('nodeId', 'n2');
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  return { fixture, el, api, store };
}

const btn = (el: HTMLElement, id: string) => el.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
const q = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const draftWithFlag = () =>
  sampleCase({
    drafts: { n2: sampleLogic({ confirmedAt: '', flags: [{ code: 'FIXED_DATE', detail: "'2026-10-14' is a fixed date" }] }) },
    nodeStatus: { n2: { nodeId: 'n2', status: 'unconfirmed', hasDraft: true } },
  });

describe('SqlPreviewComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('in its window: the record, the reference time and Run at once (no eye, no heading of its own); Run executes', async () => {
    const { el, fixture, api } = mount(draftWithFlag());
    expect(btn(el, 'open-test')).toBeNull();
    expect(el.querySelector('.ni-sec-title')).toBeNull();
    expect(el.querySelector('section')!.getAttribute('aria-label')).toBe('Run SQL preview');
    expect(el.querySelector('[data-testid="run-on"]')).not.toBeNull();
    expect(btn(el, 'as-of-now')).not.toBeNull();
    expect(btn(el, 'run-preview')!.textContent!.trim()).toBe('Run');
    // Both sit at the window's right edge: their hints grow leftward, inside it (not cut off).
    expect(btn(el, 'as-of-now')!.getAttribute('data-tooltip-align')).toBe('end');
    expect(btn(el, 'as-of-custom')!.getAttribute('data-tooltip-align')).toBe('end');
    // A form: the two fields with their labels above — the record's names the impacted object type.
    const form = el.querySelector('.sp-form')!;
    expect(Array.from(form.querySelectorAll('.sp-form__field > .sp-form__label')).map((x) => x.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
      'Sample impacted SupplyShipment uid',
      'Reference time SCO time',
    ]);
    expect(el.querySelector('[data-testid="run-on"]')!.closest('app-record-picker')!.querySelector('input')!.getAttribute('aria-label')).toBe('Sample impacted SupplyShipment uid');
    // The footer: "SQL this preview runs" on the left (no note), Run on the right.
    const foot = form.querySelector('.sp-form__foot')!;
    const toggle = btn(el, 'preview-sql-toggle')!;
    expect(Array.from(foot.children).map((c) => c.getAttribute('data-testid'))).toEqual(['preview-sql-toggle', 'run-preview']);
    expect(el.textContent).not.toContain('Run marks this decision tested');
    expect(q(el, 'test-hint')).toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(q(el, 'preview-sql-count')!.textContent).toMatch(/^\d+ quer(y|ies)$/);
    expect(q(el, 'preview-sql')).toBeNull();
    const run = btn(el, 'run-preview')!;
    toggle.click();
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    // The queries open under the form: Run stays where it was, in the footer.
    const panel = q(el, 'preview-sql')!;
    expect(panel.id).toBe(toggle.getAttribute('aria-controls'));
    expect(form.contains(panel)).toBe(false);
    expect(form.nextElementSibling).toBe(panel);
    expect(btn(el, 'run-preview')).toBe(run);
    expect(foot.lastElementChild).toBe(run);
    expect(el.querySelectorAll('[data-testid="preview-sql"] .sp-sql').length).toBe(Number.parseInt(q(el, 'preview-sql-count')!.textContent!, 10));
    await runOnce(el, fixture);
    expect(api.preview).toHaveBeenCalled();
    // With a result, the inputs stay.
    expect(btn(el, 'run-preview')).not.toBeNull();
  });

  async function runOnce(el: HTMLElement, fixture: { whenStable(): Promise<unknown>; detectChanges(): void }) {
    await fixture.whenStable();
    btn(el, 'run-preview')!.click();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
  }

  it('the rows query comes with plain words; the decision SQL does not repeat the Summary under Decision details', async () => {
    const pc = draftWithFlag();
    const l = { ...pc.drafts['n2']!, sqlSummary: 'Lists the other shipments due today.', evidence: 'SELECT TOP 10 uid FROM SC_Data.SupplyShipment' };
    const { el, fixture } = mount({ ...pc, drafts: { n2: l } });
    btn(el, 'preview-sql-toggle')!.click();
    fixture.detectChanges();
    expect(el.querySelector('[data-answer="0"] [data-testid="preview-answer-sql"]')).not.toBeNull();
    expect(el.querySelector('[data-answer="0"]')!.textContent).not.toContain('Lists the other shipments due today.');
    expect(el.querySelector('[data-testid="rows-what"]')!.textContent).toContain('Up to 10 records of this decision');
  });

  it('the preview shows the decision SQL read-only (it is edited under Decision details) and the rows SQL editable', async () => {
    const { el, fixture } = mount(draftWithFlag());
    await runOnce(el, fixture);
    btn(el, 'preview-sql-toggle')!.click();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="preview-answer-sql"]')!.textContent).toContain('SELECT CASE WHEN EXISTS');
    expect(btn(el, 'answer-edit-0')).toBeNull();
    expect(el.querySelector('[data-testid="preview-sql"]')!.textContent).not.toContain('The decision SQL is edited under Decision details');
  });

  async function test(el: HTMLElement, fixture: { whenStable(): Promise<unknown>; detectChanges(): void }) {
    await fixture.whenStable();
    btn(el, 'run-preview')!.click();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
  }

  it('there is no Confirm button: Test runs the draft and marks it tested on the record and time it ran on', async () => {
    const pc = sampleCase({ drafts: { n2: sampleLogic({ confirmedAt: '' }) }, nodeStatus: { n2: { nodeId: 'n2', status: 'unconfirmed', hasDraft: true } } });
    const { el, fixture, api } = mount(pc);
    expect(btn(el, 'confirm-node')).toBeNull();
    expect(btn(el, 'run-preview')!.textContent!.trim()).toBe('Run');
    expect(btn(el, 'run-preview')!.getAttribute('data-tooltip')).toBe('Run it on this record at the reference time, and mark the decision tested');
    expect(el.querySelector('[data-testid="test-hint"]')).toBeNull();
    api.preview.mockReturnValue(of({ preview: samplePreview() }) as never);
    await test(el, fixture);
    const p = samplePreview();
    expect(api.confirm).toHaveBeenCalledWith('7', 'n2', { testedOn: { record: p.record, asOf: p.asOf } });
    // Said once each: the result (with a Tested badge), then where and when it ran.
    const result = el.querySelector('[data-testid="preview-result"]')!;
    expect(result.querySelector('[data-testid="tested-badge"]')!.textContent!.trim()).toBe('Tested');
    expect(result.textContent).not.toContain(p.record);
    expect(el.querySelector('[data-testid="preview-target"]')!.textContent).toContain(p.record);
    expect(el.querySelector('[data-testid="test-hint"]')).toBeNull();
  });

  it('a fixed date: no Flags section; the Test tells it with the result and accepts it', async () => {
    const { el, fixture, api } = mount(draftWithFlag());
    expect(Array.from(el.querySelectorAll('.bp-label')).map((x) => x.textContent)).not.toContain('Flags');
    expect(el.querySelector('input[type="checkbox"]')).toBeNull();
    await test(el, fixture);
    const note = el.querySelector('[data-flag="FIXED_DATE"]')!;
    expect(note.textContent).toContain("'2026-10-14' is a fixed date");
    expect(note.textContent).toContain('Every analysis would use that date, not the day it runs');
    expect(api.confirm).toHaveBeenCalledWith('7', 'n2', expect.objectContaining({ acceptFlags: ['FIXED_DATE'] }));
  });

  it('a query over 5 s is tested but never marked tested, and the result says why', async () => {
    const pc = sampleCase({
      drafts: { n2: sampleLogic({ confirmedAt: '', flags: [{ code: 'VERY_SLOW', detail: 'The query took 6200 ms; over 5 s blocks confirmation.' }] }) },
      nodeStatus: { n2: { nodeId: 'n2', status: 'unconfirmed', hasDraft: true } },
    });
    const { el, fixture, api } = mount(pc);
    api.preview.mockReturnValue(of({ preview: samplePreview() }) as never);
    await test(el, fixture);
    expect(el.querySelector('[data-flag="VERY_SLOW"]')!.textContent).toContain('It cannot be marked tested: simplify the question');
    expect(api.confirm).not.toHaveBeenCalled();
    expect(el.textContent).toContain('cannot be marked tested: simplify the question.');
  });

  it('a flag accepted earlier is not told again', async () => {
    const pc = sampleCase({
      drafts: { n2: sampleLogic({ confirmedAt: '', flags: [{ code: 'FIXED_DATE', detail: 'fixed', acceptedAt: '2026-10-14T00:00:00Z' }] }) },
      nodeStatus: { n2: { nodeId: 'n2', status: 'unconfirmed', hasDraft: true } },
    });
    const { el, fixture, api } = mount(pc);
    api.preview.mockReturnValue(of({ preview: samplePreview() }) as never);
    await test(el, fixture);
    expect(el.querySelector('[data-flag]')).toBeNull();
    expect(api.confirm).toHaveBeenCalledWith('7', 'n2', expect.not.objectContaining({ acceptFlags: expect.anything() }));
  });

  it('"Tested · no data": once there are records, Test records the real run in place of the stand-in one', async () => {
    const pc = sampleCase({
      nodeLogic: { n2: sampleLogic({ preview: { record: 'WBEXAMPLE-SupplyShipment', asOf: '2026-10-15 09:30:00', value: '', edge: 'undetermined', ms: 1, at: '2026-10-15T09:30:00Z', noData: true } }) },
      nodeStatus: { n2: { nodeId: 'n2', status: 'confirmed', hasDraft: false, noData: true } },
    });
    const { el, fixture, api } = mount(pc);
    expect(btn(el, 'run-preview')!.getAttribute('data-tooltip')).toBe('Run it on this record at the reference time, and mark the decision tested');
    api.preview.mockReturnValue(of({ preview: samplePreview() }) as never);
    await test(el, fixture);
    const p = samplePreview();
    expect(api.confirm).toHaveBeenCalledWith('7', 'n2', { testedOn: { record: p.record, asOf: p.asOf } });
  });

  it('a decision already tested: Test only runs it; one that needs testing again is re-tested', async () => {
    const tested = mount(sampleCase({ nodeLogic: { n2: sampleLogic() }, nodeStatus: { n2: { nodeId: 'n2', status: 'confirmed', hasDraft: false } } }));
    tested.api.preview.mockReturnValue(of({ preview: samplePreview() }) as never);
    expect(tested.el.querySelector('[data-testid="test-hint"]')).toBeNull();
    await test(tested.el, tested.fixture);
    expect(tested.api.preview).toHaveBeenCalled();
    expect(tested.api.confirm).not.toHaveBeenCalled();
    TestBed.resetTestingModule();
    const due = mount(sampleCase({ nodeLogic: { n2: sampleLogic() }, nodeStatus: { n2: { nodeId: 'n2', status: 're-test', hasDraft: false } } }));
    due.api.preview.mockReturnValue(of({ preview: samplePreview() }) as never);
    await test(due.el, due.fixture);
    // Run again on the record and time chosen; a different answer than last time is not an error (the data changes).
    const p = samplePreview();
    expect(due.api.confirm).toHaveBeenCalledWith('7', 'n2', { testedOn: { record: p.record, asOf: p.asOf } });
  });

  it('disables Test and editing the rows SQL while the tree has unsaved edits', () => {
    const { el, fixture, store } = mount((() => { const pc = draftWithFlag(); return { ...pc, drafts: { n2: { ...pc.drafts['n2']!, evidence: 'SELECT TOP 10 uid FROM SC_Data.SupplyShipment' } } }; })());
    store.edit((d) => setNodeText(d, 'n4', 'Receive it'));
    fixture.detectChanges();
    expect(btn(el, 'run-preview')!.disabled).toBe(true);
    btn(el, 'preview-sql-toggle')!.click();
    fixture.detectChanges();
    expect(btn(el, 'evidence-edit')!.disabled).toBe(true);
    expect(el.textContent).toContain('Save first');
  });

  it('runs the preview with the As-of time exactly as typed: SCO local time, no time-zone conversion', async () => {
    const { el, fixture, api, store } = mount(draftWithFlag());
    await fixture.whenStable();
    btn(el, 'as-of-custom')!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    const asOf = el.querySelector<HTMLInputElement>('[data-testid="as-of"]')!;
    asOf.value = '2026-10-14T16:00';
    asOf.dispatchEvent(new Event('input'));
    btn(el, 'run-preview')!.click();
    await fixture.whenStable();
    // "Run on" was left as filled in, so the backend picks the record (and says why); the reference time was picked.
    expect(api.preview).toHaveBeenCalledWith('7', 'n2', { asOf: '2026-10-14T16:00', useDraft: true });
    expect(store.highlightEdge()).toBe('n2-n3');
  });

  it('the reference time is "Now" by default: no fixed date is shown, and SCO\'s clock is used when the Test runs', async () => {
    const { el, fixture, api } = mount(draftWithFlag());
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.textContent).toMatch(/Reference time\s*SCO time/);
    expect(btn(el, 'as-of-now')!.getAttribute('aria-checked')).toBe('true');
    expect(btn(el, 'as-of-now')!.getAttribute('data-tooltip')).toContain("SCO's current time, read when it runs");
    expect(el.querySelector('[data-testid="as-of"]')).toBeNull();
    btn(el, 'run-preview')!.click();
    await fixture.whenStable();
    expect(api.preview).toHaveBeenLastCalledWith('7', 'n2', { useDraft: true });
  });

  it('"Pick a time" shows the date, starting from SCO\'s current time; "Now" hides it again and keeps the picked time for later', async () => {
    const { el, fixture, api } = mount(draftWithFlag());
    await fixture.whenStable();
    btn(el, 'as-of-custom')!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(btn(el, 'as-of-custom')!.getAttribute('aria-checked')).toBe('true');
    const asOf = () => el.querySelector<HTMLInputElement>('[data-testid="as-of"]');
    expect(asOf()!.value).toBe('2026-10-15T20:05');
    asOf()!.value = '2026-10-01T08:00';
    asOf()!.dispatchEvent(new Event('input'));
    btn(el, 'run-preview')!.click();
    await fixture.whenStable();
    expect(api.preview).toHaveBeenLastCalledWith('7', 'n2', { asOf: '2026-10-01T08:00', useDraft: true });

    btn(el, 'as-of-now')!.click();
    fixture.detectChanges();
    expect(asOf()).toBeNull();
    btn(el, 'run-preview')!.click();
    await fixture.whenStable();
    expect(api.preview).toHaveBeenLastCalledWith('7', 'n2', { useDraft: true });
    btn(el, 'as-of-custom')!.click();
    fixture.detectChanges();
    expect(asOf()!.value).toBe('2026-10-01T08:00');
  });

  it('a record whose real run never reaches the node: says only the SQL was checked, and what was not tested', async () => {
    const { el, fixture, api } = mount(draftWithFlag());
    api.preview.mockReturnValue(
      of({
        preview: samplePreview({
          offPath: { nodeId: 'n1x', label: 'Shipment status', reason: 'branch', value: 'Delivered', edgeLabel: 'Delivered', to: 'n3', recommendation: 'Close the issue.', skipped: ['n4', 'n8'] },
          ancestors: [{ nodeId: 'n1x', label: 'Shipment status', value: 'Delivered', edgeLabel: 'Delivered', edgeTo: 'n3', confirmed: true, leadsHere: false }],
        }),
      }) as never,
    );
    await fixture.whenStable();
    btn(el, 'run-preview')!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    const box = el.querySelector('[data-testid="off-path"]')!;
    expect(box.textContent).toContain('A real run on this record never reaches node 2.');
    expect(el.querySelector('[data-testid="off-path-detail"]')!.textContent).toContain('It stops at n1x and ends at node 3: "Close the issue".');
    expect(box.textContent).toContain('It never works out node 4 or node 8');
    expect(box.textContent).toContain("Only node 2's SQL was checked");
    // The other decisions on the path, named as such (not this node's earlier runs).
    expect(el.querySelector('[data-testid="ancestors-title"]')!.textContent).toBe('Decision values above node 2 on this record');
  });

  it('an empty bound table: no result line, what was checked and not, and stand-ins labelled', async () => {
    const pc = draftWithFlag();
    const withUid = { ...pc.drafts['n2']!, query: { ...pc.drafts['n2']!.query, answer: 'SELECT CASE WHEN EXISTS (SELECT 1 FROM SC_Data.SupplyShipment s WHERE s.uid <> :impacted_uid) THEN 1 ELSE 0 END AS answer' } };
    const { el, fixture, api } = mount({ ...pc, drafts: { n2: withUid as typeof pc.drafts['n2'] } });
    api.preview.mockReturnValue(
      of({
        preview: samplePreview({
          outcome: 'nodata',
          value: 'no',
          edge: null,
          answer: { ...samplePreview().answer, params: [{ source: 'impacted.uid', value: 'WBEXAMPLE-SupplyShipment' }] },
          noData: { boundType: 'SupplyShipment', standIns: [{ marker: 'impacted_uid', value: 'WBEXAMPLE-SupplyShipment' }], note: 'Not previewed on data' },
          flags: [{ code: 'NO_DATA', detail: 'SupplyShipment has no records in SCO yet' }],
        }),
      }) as never,
    );
    await fixture.whenStable();
    btn(el, 'run-preview')!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="preview-result"]')).toBeNull();
    expect(el.querySelector('[data-testid="no-data"]')!.textContent).toContain('Not previewed on data: SupplyShipment has no records');
    expect(el.querySelector('[data-testid="no-data-not-checked"]')!.textContent).toContain('it gives "no" for any question, so that is not a result');
    btn(el, 'preview-sql-toggle')!.click();
    fixture.detectChanges();
    expect(el.querySelector('[data-answer="0"] [data-testid="sql-params"]')!.textContent).toContain('stand-in');
    // NO_DATA is told by the no-data box itself, not again as a note; the Test accepts it.
    expect(el.querySelector('[data-flag="NO_DATA"]')).toBeNull();
    expect(api.confirm).toHaveBeenCalledWith('7', 'n2', expect.objectContaining({ acceptFlags: ['FIXED_DATE', 'NO_DATA'] }));
    expect(el.querySelector('[data-testid="no-data"] [data-testid="tested-badge"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="preview-target"]')).toBeNull();
  });

  it('a record the user types is sent; the backend says where the record and time came from', async () => {
    const { el, fixture, api } = mount(draftWithFlag());
    api.preview.mockReturnValue(
      of({
        preview: samplePreview({
          record: 'SS-2000',
          target: { recordSource: 'chosen', asOfSource: 'sco-now', note: "Ran on SupplyShipment SS-2000, the record you chose. Using 2026-10-19 14:05:00 as the reference time for this decision test: SCO's current time." },
        }),
      }) as never,
    );
    await fixture.whenStable();
    const runOn = el.querySelector<HTMLInputElement>('[data-testid="run-on"]')!;
    runOn.value = 'SS-2000';
    runOn.dispatchEvent(new Event('input'));
    btn(el, 'run-preview')!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.preview).toHaveBeenCalledWith('7', 'n2', { record: 'SS-2000', useDraft: true });
    expect(el.querySelector('[data-testid="preview-target"]')!.textContent).toContain('Ran on SupplyShipment SS-2000, the record you chose.');
  });

  it('the impacted object uid is picked from a scrollable list of the records, and that record is tested', async () => {
    const { el, fixture, api } = mount(draftWithFlag());
    api.records.mockReturnValue(of({ records: [{ uid: 'SS-1044', label: 'SS-1044', fields: {} }, { uid: 'SS-2001', label: 'SS-2001 · Delayed', fields: {} }], defaultRecord: 'SS-1044' }) as never);
    api.preview.mockReturnValue(of({ preview: samplePreview({ record: 'SS-2001' }) }) as never);
    await fixture.whenStable();
    (el.querySelector('[data-testid="run-on-toggle"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 300)); // the search is debounced
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.records).toHaveBeenLastCalledWith('SupplyShipment', '', 100);
    const option = el.querySelector<HTMLElement>('[data-testid="run-on-list"] [data-uid="SS-2001"]')!;
    expect(option.textContent!.trim()).toBe('SS-2001');
    option.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector<HTMLInputElement>('[data-testid="run-on"]')!.value).toBe('SS-2001');
    expect(el.querySelector('[data-testid="run-on-list"]')).toBeNull();
    btn(el, 'run-preview')!.click();
    await fixture.whenStable();
    expect(api.preview).toHaveBeenCalledWith('7', 'n2', { record: 'SS-2001', useDraft: true });
  });

  it('untouched, "Run on" shows the record the backend actually ran on', async () => {
    const { el, fixture, api } = mount(draftWithFlag());
    api.preview.mockReturnValue(
      of({
        preview: samplePreview({
          record: 'SS-9',
          target: { recordSource: 'newest-issue', issueUid: 'ISSUE-1008', testIssue: false, asOfSource: 'sco-now', note: 'Ran on SupplyShipment SS-9: the impacted record of issue ISSUE-1008, the newest SupplyShipment issue.' },
        }),
      }) as never,
    );
    await fixture.whenStable();
    btn(el, 'run-preview')!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.querySelector<HTMLInputElement>('[data-testid="run-on"]')!.value).toBe('SS-9');
    expect(el.querySelector('[data-testid="preview-target"]')!.textContent).toContain('the impacted record of issue ISSUE-1008');
  });

  it('shows the evidence SQL, edits it — Save only saves, the user runs it again — and resets it', async () => {
    const pc = draftWithFlag();
    const { el, fixture, api, store } = mount(pc);
    const evidenceSql = 'SELECT TOP 10 wbr.* FROM (SELECT uid FROM SC_Data.SupplyShipment WHERE uid <> :impacted_uid) wbr ORDER BY wbr.uid';
    api.preview.mockReturnValue(of({ preview: samplePreview({ evidence: { columns: ['uid'], rows: [{ uid: 'SS-1' }], markedSql: evidenceSql, params: [{ source: 'impacted.uid', value: 'SS-1044' }] } }) }) as never);
    const edited = { ...pc, drafts: { n2: { ...pc.drafts['n2']!, evidence: 'SELECT TOP 5 uid FROM SC_Data.SupplyShipment', evidenceEdited: true } } };
    (api as unknown as { setEvidence: unknown }).setEvidence = vi.fn((_id: string, _n: string, sql: string | null) => of({ process: sql === null ? pc : edited }));
    await fixture.whenStable();
    btn(el, 'run-preview')!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    // Collapsed by default: it is mostly the decision's own SQL.
    expect(el.querySelector('[data-testid="preview-sql"]')).toBeNull();
    btn(el, 'preview-sql-toggle')!.click();
    fixture.detectChanges();
    const shown = el.querySelector('[data-testid="evidence-sql"]')!.textContent!;
    expect(shown).toContain('ORDER BY wbr.uid');
    expect(shown).toContain("the impacted object's uid");
    expect(shown).toContain('they never decide the branch');

    // Its pencil sits near the window's left edge: the hint grows rightward, not past the edge.
    expect(btn(el, 'evidence-edit')!.getAttribute('data-tooltip-align')).toBe('start');
    btn(el, 'evidence-edit')!.click();
    fixture.detectChanges();
    expect(btn(el, 'evidence-save')!.textContent!.trim()).toBe('Save');
    // Save / Cancel stand clear of the parameter list above them, as under the node's SQL.
    expect(el.querySelector('[data-testid="evidence-actions"]')!.classList).toContain('sp-edit__actions');
    const ta = el.querySelector<HTMLTextAreaElement>('[data-testid="evidence-text"]')!;
    ta.value = 'SELECT TOP 5 uid FROM SC_Data.SupplyShipment';
    ta.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    btn(el, 'evidence-save')!.click();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
    const setEvidence = (api as unknown as { setEvidence: ReturnType<typeof vi.fn> }).setEvidence;
    expect(setEvidence).toHaveBeenCalledWith('7', 'n2', 'SELECT TOP 5 uid FROM SC_Data.SupplyShipment');
    expect(api.preview).toHaveBeenCalledTimes(1); // Save does not run it
    expect(store.caseData()!.drafts['n2']!.evidenceEdited).toBe(true);
    expect(el.querySelector('[data-testid="evidence-edited"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="evidence-saved"]')!.textContent).toContain('Run again to see the rows it finds');
    btn(el, 'evidence-reset')!.click();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    expect(setEvidence).toHaveBeenLastCalledWith('7', 'n2', null);
    fixture.detectChanges();
    expect(api.preview).toHaveBeenCalledTimes(1); // Reset does not run it either
    expect(el.querySelector('[data-testid="evidence-saved"]')).not.toBeNull();
    // Run: the note goes, the rows show.
    btn(el, 'run-preview')!.click();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
    expect(api.preview).toHaveBeenCalledTimes(2);
    expect(el.querySelector('[data-testid="evidence-saved"]')).toBeNull();
  });

  it('a compound If shows every clause that ran, with its own SQL and parameters, and which ones a run skips', async () => {
    const answers = [
      'SELECT CASE WHEN :issue_severity < 3 THEN 1 ELSE 0 END AS answer',
      "SELECT CASE WHEN su.type = 'strategic' THEN 1 ELSE 0 END AS answer FROM SC_Data.Supplier su WHERE su.uid = :impacted_uid",
      'SELECT CASE WHEN 1 = 1 THEN 1 ELSE 0 END AS answer',
    ];
    const clause = (n: number) => ({ text: `clause ${n}`, query: { shape: 'scalar' as const, answer: answers[n - 1]! } });
    const { el, fixture, api } = mount(
      sampleCase({
        drafts: { n2: sampleLogic({ confirmedAt: '', answerType: 'boolean', query: { shape: 'compound', clauses: [clause(1), clause(2), clause(3)], combine: '1 AND (2 OR 3)' } }) },
        nodeStatus: { n2: { nodeId: 'n2', status: 'unconfirmed', hasDraft: true } },
      }),
    );
    const run = (n: number, sql: string, params: { source: string; value: string }[], value: '1' | '0', skipped = false) => ({
      sql: sql.replace(/:\w+/g, '?'), markedSql: sql, params, raw: Number(value), ms: 1, clause: n, text: `clause ${n}`, value, ...(skipped ? { skippedAtRunTime: true as const } : {}),
    });
    api.preview.mockReturnValue(
      of({
        preview: samplePreview({
          value: 'no',
          clauses: [
            run(1, 'SELECT CASE WHEN :issue_severity < 3 THEN 1 ELSE 0 END AS answer', [{ source: 'issue.severity', value: '' }], '0'),
            run(2, "SELECT CASE WHEN su.type = 'strategic' THEN 1 ELSE 0 END AS answer FROM SC_Data.Supplier su WHERE su.uid = :impacted_uid", [{ source: 'impacted.uid', value: 'SS-1' }], '1', true),
            run(3, 'SELECT CASE WHEN 1 = 1 THEN 1 ELSE 0 END AS answer', [], '1', true),
          ],
        }),
      }) as never,
    );
    await fixture.whenStable();
    btn(el, 'run-preview')!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.querySelectorAll('[data-clause]')).toHaveLength(3);
    expect(el.querySelectorAll('[data-testid="clause-skipped"]')).toHaveLength(2);
    expect(el.querySelector('[data-clause="1"] [data-testid="clause-skipped"]')).toBeNull();
    // Each clause's SQL and parameters are under "SQL this preview runs", named as the SQL names them.
    btn(el, 'preview-sql-toggle')!.click();
    fixture.detectChanges();
    expect(el.querySelector('[data-answer="1"]')!.textContent).toContain('Clause 2 · clause 2');
    const params = (i: number) => el.querySelector(`[data-answer="${i}"] [data-testid="sql-params"]`)!.textContent!.replace(/\s+/g, ' ');
    expect(params(1)).toContain(":impacted_uid — the impacted object's uid = SS-1");
    expect(params(0)).toContain(":issue_severity — the issue's severity = (empty)");
    expect(el.textContent).not.toMatch(/\?1\b/);
  });

});

describe('As-of helpers', () => {
  it('shows SCO time in the input and sends it unchanged, only when the user chose it', () => {
    expect(toInputValue('2026-10-14 09:05:33')).toBe('2026-10-14T09:05');
    expect(toInputValue('garbage')).toBe('');
    expect(asOfParam('2026-10-14T09:05', true)).toBe('2026-10-14T09:05');
    expect(asOfParam('2026-10-14T09:05', false)).toBeUndefined();
    expect(asOfParam('', true)).toBeUndefined();
    expect(asOfParam('not a date', true)).toBeUndefined();
  });
});
