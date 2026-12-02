import { TestBed } from '@angular/core/testing';
import { StepDrawerComponent } from './step-drawer';
import { step } from './run-trace.fixtures';

/** Words next to each other in the drawer keep their space (Angular drops whitespace-only text between tags). */
describe('StepDrawerComponent spacing', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('"no (SQL returned 0)", "Value no", and a clause: "yes (12 ms)", and its error after a space', () => {
    const fixture = TestBed.createComponent(StepDrawerComponent);
    fixture.componentRef.setInput(
      'step',
      step({ nodeId: 'n2', output: { value: 'no', raw: '0', clauses: [{ text: 'Late', value: 1, ms: 12 }, { text: 'Big', value: '', error: 'n3 failed' }] } }),
    );
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('no (SQL returned 0)');
    expect(text).toMatch(/Value no\b/);
    expect(text).toMatch(/yes \(12 ms\)/);
    expect(text).toContain('Node 3 failed');
    expect(text).not.toMatch(/[A-Za-z0-9)—]Node 3 failed/);
    expect(text).not.toMatch(/no\(SQL|yes\(12/);
  });
});
