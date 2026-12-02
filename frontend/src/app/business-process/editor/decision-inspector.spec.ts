import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { DecisionInspectorComponent } from './decision-inspector';
import { ProcessEditorStore } from './process-editor.store';
import { ProcessService } from '../../services/process.service';
import { sampleCase, sampleLogic } from '../testing';
import type { ProcessCase } from '../../services/process.models';

function mount(pc: ProcessCase) {
  const api = {
    records: vi.fn(() => of({ records: [], defaultRecord: null })),
    generate: vi.fn(),
    validate: vi.fn(() => of({ validation: pc.validation })),
    scoNow: vi.fn(() => of({ now: '2026-10-19 10:00:00' })),
  };
  TestBed.configureTestingModule({
    imports: [DecisionInspectorComponent],
    providers: [ProcessEditorStore, { provide: ProcessService, useValue: api }],
  });
  const store = TestBed.inject(ProcessEditorStore);
  store.applyCase(pc, 'replace');
  const fixture = TestBed.createComponent(DecisionInspectorComponent);
  fixture.componentRef.setInput('nodeId', 'n2');
  fixture.detectChanges();
  return { fixture, el: fixture.nativeElement as HTMLElement, api };
}

const resolved = () =>
  sampleCase({ nodeLogic: { n2: sampleLogic({ interpretation: 'Yes when another shipment arrives today.' }) }, nodeStatus: { n2: { nodeId: 'n2', status: 'confirmed', hasDraft: false } } });
const click = (el: HTMLElement, id: string) => el.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click();

describe('DecisionInspectorComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('before Create / Update: only the sentence — no logic, no preview, no result variable, no hints', () => {
    const { el } = mount(sampleCase());
    expect(el.querySelector('[data-testid="decision-text"]')).not.toBeNull();
    // The character counter sits inside the box, at its bottom right.
    expect(el.querySelector('.bp-counted > [data-testid="decision-text"] + .bp-counter')!.textContent).toMatch(/^\d+ \/ \d+$/);
    expect(el.querySelector('[data-testid="section-logic"]')).toBeNull();
    expect(el.querySelector('app-sql-preview')).toBeNull();
    expect(el.querySelector('[data-testid="variable-name"]')).toBeNull();
    expect(el.textContent).not.toContain('Answers yes / no');
    expect(el.textContent).not.toContain('Not resolved yet');
  });

  it('after Create / Update: the sentence, then the decision details (interpretation, result variable, SQL); no preview on the page', () => {
    const { el } = mount(resolved());
    expect(el.querySelector('[data-testid="interpretation"]')!.textContent).toContain('another shipment arrives today');
    expect(el.querySelector('[data-testid="variable-name"]')).toBeNull(); // no result variable field
    expect(el.textContent).not.toContain('Renaming only regenerates');
    expect(Array.from(el.querySelectorAll('.ni-sec')).map((x) => x.getAttribute('data-testid'))).toEqual(['section-decision', 'section-logic']);
    const decision = el.querySelector('[data-testid="section-decision"]')!;
    expect(decision.querySelector('.ni-sec-title')!.textContent!.trim()).toBe('If…');
    expect(decision.querySelector('.bp-label')).toBeNull();
    expect(el.querySelector('[data-testid="section-logic"] app-decision-logic')).not.toBeNull();
    // The preview and the summary open in windows, on request.
    expect(el.querySelector('app-sql-preview')).toBeNull();
    expect(el.querySelector('app-sql-about')).toBeNull();
    expect(el.querySelector('[role="dialog"]')).toBeNull();
  });

  it('the ⓘ on the SQL opens a window with its summary and the technical details; ✕ closes it', () => {
    const { el, fixture } = mount(resolved());
    click(el, 'sql-about');
    fixture.detectChanges();
    const win = el.querySelector<HTMLElement>('[data-testid="sql-about-window"]')!;
    expect(win.getAttribute('role')).toBe('dialog');
    expect(win.getAttribute('aria-modal')).toBe('true');
    expect(win.querySelector('[data-testid="modal-title"]')!.textContent).toBe('About the SQL used by node 2');
    expect(win.getAttribute('aria-labelledby')).toBe(win.querySelector('[data-testid="modal-title"]')!.id);
    expect(win.querySelector('[data-testid="summary"]')).not.toBeNull();
    expect(win.querySelector('[data-testid="technical-details"] [data-testid="question"]')!.textContent).toContain('inbound SupplyShipments');
    // Focus moves into the window.
    expect(document.activeElement).toBe(win.querySelector('[data-testid="modal-close"]'));
    click(el, 'modal-close');
    fixture.detectChanges();
    expect(el.querySelector('[role="dialog"]')).toBeNull();
  });

  it('▶ on the SQL opens the Run SQL preview in a wide window: the record, the reference time and Run straight away', () => {
    const { el, fixture } = mount(resolved());
    click(el, 'sql-run');
    fixture.detectChanges();
    const win = el.querySelector<HTMLElement>('[data-testid="run-preview-window"]')!;
    expect(win.querySelector('[data-testid="modal-title"]')!.textContent).toBe('Run SQL preview · Node 2');
    expect(win.classList).toContain('pd-modal--wide');
    expect(win.querySelector('app-sql-preview [data-testid="run-on"]')).not.toBeNull();
    expect(win.querySelector('[data-testid="run-preview"]')!.textContent!.trim()).toBe('Run');
    // No eye and no heading of its own: the window's title says what it is.
    expect(win.querySelector('[data-testid="open-test"]')).toBeNull();
    expect(win.querySelector('app-sql-preview .ni-sec-title')).toBeNull();
  });

  it('Escape or a click on the backdrop closes the window; another node closes it too', () => {
    const { el, fixture } = mount(resolved());
    click(el, 'sql-run');
    fixture.detectChanges();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(el.querySelector('[role="dialog"]')).toBeNull();
    click(el, 'sql-about');
    fixture.detectChanges();
    // A click inside the window keeps it open; one on the backdrop closes it.
    el.querySelector<HTMLElement>('[data-testid="summary"]')!.click();
    fixture.detectChanges();
    expect(el.querySelector('[role="dialog"]')).not.toBeNull();
    el.querySelector<HTMLElement>('.pd-backdrop')!.click();
    fixture.detectChanges();
    expect(el.querySelector('[role="dialog"]')).toBeNull();
    click(el, 'sql-about');
    fixture.detectChanges();
    fixture.componentRef.setInput('nodeId', 'n3');
    fixture.detectChanges();
    expect(el.querySelector('[role="dialog"]')).toBeNull();
  });
});
