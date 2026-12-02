import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { SqlAboutComponent } from './sql-about';
import { ProcessEditorStore } from './process-editor.store';
import { ProcessService } from '../../services/process.service';
import { sampleCase, sampleLogic } from '../testing';
import type { ProcessCase } from '../../services/process.models';

function mount(pc: ProcessCase) {
  TestBed.configureTestingModule({
    imports: [SqlAboutComponent],
    providers: [ProcessEditorStore, { provide: ProcessService, useValue: { validate: vi.fn(() => of({ validation: pc.validation })) } }],
  });
  TestBed.inject(ProcessEditorStore).applyCase(pc, 'replace');
  const fixture = TestBed.createComponent(SqlAboutComponent);
  fixture.componentRef.setInput('nodeId', 'n2');
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

const q = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const draft = (over = {}) => sampleCase({ drafts: { n2: sampleLogic({ confirmedAt: '', ...over }) }, nodeStatus: { n2: { nodeId: 'n2', status: 'unconfirmed', hasDraft: true } } });

describe('SqlAboutComponent (the window of the ⓘ on a decision SQL)', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('the Summary first, then the technical details, each under its own heading', () => {
    const el = mount(draft());
    expect(Array.from(el.querySelectorAll('.pd-section__title')).map((x) => x.textContent)).toEqual(['Summary', 'More technical details']);
    expect(q(el, 'summary')!.getAttribute('aria-labelledby')).toBe('sa-summary');
  });

  it('Summary: the SQL in plain words, how the answer is decided, and the context it relies on', () => {
    const el = mount(
      draft({
        sqlSummary: 'Lists the other shipments due today, excluding this SupplyShipment.',
        query: { ...sampleLogic().query, answer: 'SELECT CASE WHEN EXISTS (SELECT 1 FROM SC_Data.SupplyShipment s WHERE s.uid <> :impacted_uid) THEN 1 ELSE 0 END AS answer' },
        memoryRefs: [{ uid: 'm1', excerpt: 'A strategic supplier is one with a contract', docSha: 'x' }],
        entityRefs: [{ term: 'acme', table: 'SC_Data.Supplier', column: 'name', value: 'ACME Industrial Ltd' }],
      }),
    );
    expect(q(el, 'plain-sql-summary')!.textContent).toContain('Lists the other shipments due today');
    expect(q(el, 'plain-decided')!.textContent).toContain('How the answer is decided');
    const context = q(el, 'plain-context')!.textContent!;
    // A space after each heading (Angular drops a whitespace-only gap between tags).
    expect(context).toMatch(/Context it relies on \S/);
    // No "(SCO AI Assistant)" source tag: just the words.
    expect(q(el, 'plain-sql-summary')!.textContent).toContain('What the SQL does Lists');
    expect(context).toContain('A strategic supplier is one with a contract');
    expect(context).toContain("SC_Data.Supplier.name = 'ACME Industrial Ltd'");
  });

  it('"How the answer is decided" is the Workbench Bot\'s explanation of the decision SQL when it wrote one', () => {
    const el = mount(draft({ decisionSummary: 'Yes when at least one other shipment from the same supplier is due today; otherwise No.' }));
    const decided = q(el, 'plain-decided')!.textContent!;
    expect(decided).not.toContain('(Workbench Bot)');
    expect(decided).toContain('Yes when at least one other shipment from the same supplier is due today');
    TestBed.resetTestingModule();
    expect(q(mount(draft()), 'plain-decided')!.textContent).toContain('How the answer is decided');
  });

  it('technical details: the question sent to the SCO AI Assistant, the shape and every query, read-only', () => {
    const el = mount(draft({ source: { by: 'manual', generatedAt: '2026-10-15T15:28:27Z' } }));
    const tech = q(el, 'technical-details')!;
    expect(tech.textContent).toContain('Helper question sent to SCO AI Assistant');
    expect(tech.querySelector('[data-testid="question"]')!.textContent).toContain('inbound SupplyShipments');
    expect(tech.querySelector('[data-testid="shape"]')!.textContent).not.toContain('edited by hand');
    expect(tech.textContent).toContain('Row set');
    expect(tech.textContent).toContain(":impacted_uid — the impacted object's uid");
    // Just for reading: no Edit SQL, no feedback, no buttons.
    expect(tech.querySelector('[data-testid="feedback"]')).toBeNull();
    expect(el.querySelector('button')).toBeNull();
  });
});
