import { TestBed } from '@angular/core/testing';
import { DeleteDialogComponent } from './delete-dialog';
import type { DeletePlan } from '../../services/process.models';

function mount(plan: DeletePlan | null) {
  TestBed.configureTestingModule({ imports: [DeleteDialogComponent] });
  const fixture = TestBed.createComponent(DeleteDialogComponent);
  fixture.componentRef.setInput('itemName', 'DraftName');
  fixture.componentRef.setInput('plan', plan);
  fixture.detectChanges();
  const answers: { clearDependencies?: boolean }[] = [];
  fixture.componentInstance.confirmed.subscribe((a) => answers.push(a));
  return { fixture, el: fixture.nativeElement as HTMLElement, answers };
}

const q = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const deps = (kpis = 1): DeletePlan['dependencies'] => ({
  from: { itemName: 'EarlyArrivalBP', impactedObjectType: 'SupplyShipment' },
  to: { itemName: '', impactedObjectType: 'SupplyShipment' },
  summary: '',
  kpis: kpis ? [{ name: 'LateShipments', baseObject: 'SupplyShipment', change: 'detach', detail: 'KPI "LateShipments": cleared' }] : [],
  issues: [],
  ifLeft: kpis ? 'Left as they are, their analysis fails once it is gone.' : 'Nothing in SCO uses "EarlyArrivalBP".',
});

describe('DeleteDialogComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('a process never deployed: nothing changes in SCO, deletes without a question', () => {
    const { el, answers } = mount({ itemName: null, blockers: [], warnings: [] });
    expect(q(el, 'delete-draft')!.textContent).toContain('nothing changes in SCO');
    (q(el, 'delete-confirm') as HTMLButtonElement).click();
    expect(answers).toEqual([{}]);
  });

  it('a deployed process nothing uses: says what happens in SCO, under the name SCO runs it as, and asks nothing', () => {
    const { el, answers } = mount({ itemName: 'EarlyArrivalBP', blockers: [], warnings: [], dependencies: deps(0) });
    expect(q(el, 'delete-title')!.textContent).toContain('Delete EarlyArrivalBP');
    expect(q(el, 'delete-steps')!.textContent).toContain('is paused and removed from the production');
    expect(q(el, 'delete-nothing-uses')!.textContent).toContain('Nothing in SCO uses');
    (q(el, 'delete-confirm') as HTMLButtonElement).click();
    expect(answers).toEqual([{}]);
  });

  it('leaving the KPIs and open issues says what happens to them, and sends the answer', () => {
    const { el, fixture, answers } = mount({ itemName: 'EarlyArrivalBP', blockers: [], warnings: [], dependencies: deps() });
    const leave = q(el, 'delete-leave') as HTMLInputElement;
    leave.checked = true;
    leave.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(q(el, 'delete-if-left')!.textContent).toContain('their analysis fails once it is gone');
    (q(el, 'delete-confirm') as HTMLButtonElement).click();
    expect(answers).toEqual([{ clearDependencies: false }]);
  });

  it('while the plan loads, Delete waits', () => {
    const { el } = mount(null);
    expect((q(el, 'delete-confirm') as HTMLButtonElement).disabled).toBe(true);
  });
});
