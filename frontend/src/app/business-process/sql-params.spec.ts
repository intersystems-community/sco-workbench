import { TestBed } from '@angular/core/testing';
import { SqlParamsComponent } from './sql-params';
import { sampleParameters } from './sql-parameters.fixtures';

function mount(sql: string, parameters = sampleParameters() as ReturnType<typeof sampleParameters> | null) {
  TestBed.configureTestingModule({ imports: [SqlParamsComponent] });
  const fixture = TestBed.createComponent(SqlParamsComponent);
  fixture.componentRef.setInput('sql', sql);
  fixture.componentRef.setInput('parameters', parameters);
  fixture.detectChanges();
  return { fixture, el: fixture.nativeElement as HTMLElement };
}

const q = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe('SqlParamsComponent: the parameters a SQL uses, explained', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('each name opens a window: what it stands for, its type, how a run sets it, and the SQL behind it', () => {
    const { el, fixture } = mount("SELECT DATEDIFF('dd', :impacted_committedTimeOfArrival, :run_now) AS answer");
    expect(Array.from(el.querySelectorAll('[data-testid="sql-params"] li')).map((li) => li.getAttribute('data-marker'))).toEqual(['impacted_committedTimeOfArrival', 'run_now']);
    (q(el, 'param-impacted_committedTimeOfArrival') as HTMLButtonElement).click();
    fixture.detectChanges();
    const win = q(el, 'param-window')!;
    expect(win.querySelector('[data-testid="modal-title"]')!.textContent).toBe('Parameter :impacted_committedTimeOfArrival');
    expect(q(el, 'param-meaning')!.textContent).toBe("the impacted SupplyShipment's committedTimeOfArrival");
    expect(q(el, 'param-type')!.textContent!.replace(/\s+/g, ' ').trim()).toBe('timestamp (%Library.TimeStamp)');
    expect(q(el, 'param-how')!.textContent).toContain('Read from the issue');
    expect(q(el, 'param-sql')!.textContent).toContain('SELECT committedTimeOfArrival');
    expect(win.textContent).toContain('The same value, read with SQL');
  });

  it('an earlier node reads as the page names it, :node_2, with the SQL that works it out', () => {
    const { el, fixture } = mount('SELECT CASE WHEN :node_n2 = 1 THEN 1 ELSE 0 END AS answer');
    (q(el, 'param-node_n2') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(q(el, 'param-window')!.querySelector('[data-testid="modal-title"]')!.textContent).toBe('Parameter :node_2');
    expect(q(el, 'param-meaning')!.textContent).toBe("Node 2's result");
    expect(q(el, 'param-window')!.textContent).toContain('The SQL that works it out');
  });

  it('a name the node cannot use is flagged (a typo, or a node not on the path)', () => {
    const { el } = mount("SELECT DATEDIFF('dd', :impacted_committedTimeOfArriva, :run_now) AS answer");
    expect(q(el, 'param-unknown-impacted_committedTimeOfArriva')!.textContent).toBe('not a parameter this node can use');
    expect(q(el, 'param-unknown-run_now')).toBeNull();
    // Without the node's parameters (not known here), nothing is flagged.
    TestBed.resetTestingModule();
    const unknown = mount('SELECT :impacted_x AS answer', null);
    expect(unknown.el.querySelector('[data-testid^="param-unknown-"]')).toBeNull();
    expect(unknown.el.querySelector('button.sqlc-params__marker')).toBeNull();
  });

  it('the ⓘ next to "Parameters" opens a window listing every parameter the node may use, grouped', () => {
    const { el, fixture } = mount('SELECT 1 AS answer WHERE :run_now IS NOT NULL');
    const toggle = q(el, 'params-all-toggle') as HTMLButtonElement;
    expect(toggle.closest('.sqlc-params__title')!.textContent).toContain('Parameters');
    expect(toggle.querySelector('svg')).not.toBeNull();
    expect(toggle.textContent!.trim()).toBe('');
    expect(toggle.getAttribute('data-tooltip')).toBe('Show all available parameters (6)');
    expect(toggle.getAttribute('aria-label')).toBe('Show all available parameters (6)');
    expect(toggle.getAttribute('aria-haspopup')).toBe('dialog');
    expect(toggle.getAttribute('data-tooltip-pos')).toBe('right');
    expect(q(el, 'params-all')).toBeNull();
    toggle.click();
    fixture.detectChanges();
    const win = q(el, 'params-all-window')!;
    expect(win.getAttribute('role')).toBe('dialog');
    expect(win.querySelector('[data-testid="modal-title"]')!.textContent).toBe('Available parameters (6)');
    // In the window's body, which scrolls when the list is long.
    // In a scroll area of its own (shorter than the window), inside the window's body.
    expect(win.querySelector('.pd-body [data-testid="params-all-scroll"] [data-testid="params-all"]')).not.toBeNull();
    const all = win.querySelector('.pd-body [data-testid="params-all"]')!;
    // A table: Parameter, Stands for, Type; a header row per group.
    expect(all.tagName).toBe('TABLE');
    expect(Array.from(all.querySelectorAll('thead th')).map((th) => th.textContent)).toEqual(['Parameter', 'Stands for', 'Type']);
    expect(Array.from(all.querySelectorAll('.sqlc-ptable__group th')).map((g) => g.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
      'The impacted record (2)',
      'Earlier nodes on the path (2)',
      'The run (1)',
      'The issue (1)',
    ]);
    const eta = all.querySelector('tr[data-marker="impacted_committedTimeOfArrival"]')!;
    expect(Array.from(eta.querySelectorAll('td')).map((td) => td.textContent!.trim())).toEqual([
      ':impacted_committedTimeOfArrival',
      "the impacted SupplyShipment's committedTimeOfArrival",
      'timestamp',
    ]);
    expect(all.querySelector('tr[data-marker="node_n3"]')!.textContent).toContain('not yet');
    // A name opens its own window, on top of this one.
    (q(el, 'param-all-node_n3') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(q(el, 'param-unavailable')!.textContent).toBe('Node 3 has no tested SQL yet: test it first.');
    expect(q(el, 'params-all-window')).not.toBeNull();
    // Closing the list's window.
    (win.querySelector('[data-testid="modal-close"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(q(el, 'params-all-window')).toBeNull();
  });

  it('SQL that uses no parameter still has the ⓘ, to see what it could use', () => {
    const { el } = mount('SELECT 1 AS answer');
    expect(q(el, 'sql-params')).toBeNull();
    expect(q(el, 'params-all-toggle')).not.toBeNull();
  });
});
