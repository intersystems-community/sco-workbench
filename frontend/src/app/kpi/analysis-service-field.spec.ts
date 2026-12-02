import { Component, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { of, throwError, type Observable } from 'rxjs';
import type { ProcessSummary } from '../services/analysis.models';
import { IssueService } from '../services/issue.service';
import { AnalysisServiceFieldComponent, PROCESS_LOOKUP_DEBOUNCE_MS } from './analysis-service-field';

@Component({
  standalone: true,
  imports: [AnalysisServiceFieldComponent],
  template: `<app-analysis-service-field [baseObject]="baseObject()" [(value)]="value" />`,
})
class HostComponent {
  readonly baseObject = signal('SupplyShipment');
  value = '';
}

const proc = (itemName: string, currentRev: number | null = 2): ProcessSummary =>
  ({ id: itemName, itemName, bindingType: 'SupplyShipment', state: 'deployed', currentRev });

function mount(lookup: (type: string) => Observable<{ processes: ProcessSummary[] }>, value = '') {
  vi.useFakeTimers();
  const service = { analysisProcesses: vi.fn(lookup) };
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ imports: [HostComponent], providers: [{ provide: IssueService, useValue: service }] });
  const fixture = TestBed.createComponent(HostComponent);
  fixture.componentInstance.value = value;
  settle(fixture);
  return { fixture, service, el: fixture.nativeElement as HTMLElement, host: fixture.componentInstance };
}

function settle(fixture: ComponentFixture<HostComponent>): void {
  fixture.detectChanges();
  vi.advanceTimersByTime(PROCESS_LOOKUP_DEBOUNCE_MS);
  fixture.detectChanges();
}

const select = (el: HTMLElement) => el.querySelector<HTMLSelectElement>('select');
const input = (el: HTMLElement) => el.querySelector<HTMLInputElement>('input');

describe('AnalysisServiceFieldComponent (KPI analysisService)', () => {
  afterEach(() => vi.useRealTimers());

  it('lists the deployed Workbench processes for the base object', () => {
    const { el, service } = mount(() => of({ processes: [proc('EarlyArrivalBP'), proc('LateBP', null)] }));
    expect(service.analysisProcesses).toHaveBeenCalledWith('SupplyShipment');
    const options = [...select(el)!.options].map((o) => o.textContent?.replace(/\s+/g, ' ').trim());
    expect(options).toEqual(['— none —', 'EarlyArrivalBP (v2)', 'LateBP', 'Other (type a name)…']);
    expect(el.textContent).toContain('2 SCO Workbench business processes deployed for SupplyShipment');
  });

  it('picking a process writes it back to the form', () => {
    const { el, host } = mount(() => of({ processes: [proc('EarlyArrivalBP')] }));
    const s = select(el)!;
    s.value = 'EarlyArrivalBP';
    s.dispatchEvent(new Event('change'));
    expect(host.value).toBe('EarlyArrivalBP');
  });

  it('"Other…" switches to free text, and "use list" switches back', () => {
    const { el, host, fixture } = mount(() => of({ processes: [proc('EarlyArrivalBP')] }), 'EarlyArrivalBP');
    const s = select(el)!;
    s.value = '__other__';
    s.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(select(el)).toBeNull();
    expect(host.value).toBe('');

    const i = input(el)!;
    i.value = 'MyLegacyBP';
    i.dispatchEvent(new Event('input'));
    expect(host.value).toBe('MyLegacyBP');

    el.querySelector<HTMLButtonElement>('button')!.click();
    fixture.detectChanges();
    expect(select(el)).not.toBeNull();
    expect(host.value).toBe('');
  });

  it('a saved value that is not a Workbench process shows as free text, unchanged', () => {
    const { el, host } = mount(() => of({ processes: [proc('EarlyArrivalBP')] }), 'SomeOtherBP');
    expect(select(el)).toBeNull();
    expect(input(el)!.value).toBe('SomeOtherBP');
    expect(host.value).toBe('SomeOtherBP');
  });

  it('no processes deployed (or the lookup fails): plain free text with a hint, no "use list"', () => {
    const none = mount(() => of({ processes: [] }));
    expect(select(none.el)).toBeNull();
    expect(input(none.el)).not.toBeNull();
    expect(none.el.querySelector('button')).toBeNull();
    expect(none.el.textContent).toContain('No SCO Workbench business process is deployed for SupplyShipment');

    const failed = mount(() => throwError(() => ({ status: 500 })));
    expect(input(failed.el)).not.toBeNull();
  });

  it('no base object: no lookup at all', () => {
    vi.useFakeTimers();
    const service = { analysisProcesses: vi.fn() };
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ imports: [HostComponent], providers: [{ provide: IssueService, useValue: service }] });
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.baseObject.set('   ');
    settle(fixture);
    expect(service.analysisProcesses).not.toHaveBeenCalled();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Pick the base object');
  });

  it('debounces base-object typing into one lookup for the final value', () => {
    const { fixture, service, host } = mount(() => of({ processes: [] }));
    service.analysisProcesses.mockClear();
    for (const t of ['S', 'Sa', 'Sal', 'SalesOrder']) {
      host.baseObject.set(t);
      fixture.detectChanges();
      vi.advanceTimersByTime(PROCESS_LOOKUP_DEBOUNCE_MS / 5);
    }
    vi.advanceTimersByTime(PROCESS_LOOKUP_DEBOUNCE_MS);
    expect(service.analysisProcesses.mock.calls).toEqual([['SalesOrder']]);
  });
});
