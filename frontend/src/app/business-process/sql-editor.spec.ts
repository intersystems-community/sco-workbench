import { TestBed } from '@angular/core/testing';
import { SqlEditorComponent } from './sql-editor';
import { sampleParameters } from './sql-parameters.fixtures';

function mount(value: string, parameters: ReturnType<typeof sampleParameters> | null = null) {
  TestBed.configureTestingModule({ imports: [SqlEditorComponent] });
  const fixture = TestBed.createComponent(SqlEditorComponent);
  const seen: string[] = [];
  fixture.componentInstance.valueChange.subscribe((v) => seen.push(v));
  fixture.componentRef.setInput('value', value);
  fixture.componentRef.setInput('parameters', parameters);
  fixture.detectChanges();
  return { fixture, el: fixture.nativeElement as HTMLElement, seen };
}

describe('SqlEditorComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('starts laid out like the viewer, coloured, with its parameters listed under it', () => {
    const { el, seen } = mount('SELECT shippingCost AS answer FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid AND x < :run_now');
    const ta = el.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(ta.value).toBe('SELECT shippingCost AS answer\nFROM SC_Data.SupplyShipment\nWHERE uid = :impacted_uid\n  AND x < :run_now');
    expect(seen.at(-1)).toBe(ta.value); // the laid-out text is what is being edited
    expect(Array.from(el.querySelectorAll('.sqle__hl .t-keyword')).map((x) => x.textContent)).toContain('FROM');
    expect(Array.from(el.querySelectorAll('[data-testid="sql-params"] li')).map((x) => x.getAttribute('data-marker'))).toEqual(['impacted_uid', 'run_now']);
  });

  it('colours and lists parameters as the user types', () => {
    const { fixture, el, seen } = mount('SELECT 1 AS answer');
    const ta = el.querySelector<HTMLTextAreaElement>('textarea')!;
    ta.value = 'SELECT 1 AS answer WHERE :node_n4 > 3';
    ta.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(seen.at(-1)).toBe('SELECT 1 AS answer WHERE :node_n4 > 3');
    expect(el.querySelector('.sqle__hl .t-marker')!.textContent).toBe(':node_n4');
    expect(el.querySelector('[data-testid="sql-params"]')!.textContent).toContain(":node_4 — node 4's result");
  });

  describe('typing ":" offers the parameters the node may use', () => {
    function type(fixture: { detectChanges(): void }, ta: HTMLTextAreaElement, text: string) {
      ta.value = text;
      ta.setSelectionRange(text.length, text.length);
      ta.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    }
    const offered = (el: HTMLElement) => Array.from(el.querySelectorAll('[data-testid="sql-autocomplete"] li')).map((li) => li.getAttribute('data-marker'));
    const key = (ta: HTMLTextAreaElement, k: string) => {
      const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
      ta.dispatchEvent(e);
      return e;
    };

    it('those whose names start with what follows the ":" (not one not usable yet); Enter inserts the one picked', () => {
      const { fixture, el, seen } = mount('SELECT 1 AS answer', sampleParameters());
      const ta = el.querySelector<HTMLTextAreaElement>('textarea')!;
      type(fixture, ta, 'SELECT :');
      expect(offered(el)).toEqual(['impacted_uid', 'impacted_committedTimeOfArrival', 'run_now', 'issue_severity', 'node_n2']);
      expect(el.querySelector('[data-testid="sql-autocomplete"]')!.textContent).toContain(':node_2'); // as the page names nodes
      type(fixture, ta, 'SELECT :impacted_c');
      expect(offered(el)).toEqual(['impacted_committedTimeOfArrival']);
      expect(ta.getAttribute('aria-expanded')).toBe('true');
      expect(key(ta, 'Enter').defaultPrevented).toBe(true);
      fixture.detectChanges();
      expect(ta.value).toBe('SELECT :impacted_committedTimeOfArrival');
      expect(seen.at(-1)).toBe('SELECT :impacted_committedTimeOfArrival');
      expect(el.querySelector('[data-testid="sql-autocomplete"]')).toBeNull();
    });

    it('↓ moves, Tab inserts; an earlier node goes in as :node_2 and is saved as :node_n2', () => {
      const { fixture, el, seen } = mount('SELECT 1 AS answer', sampleParameters());
      const ta = el.querySelector<HTMLTextAreaElement>('textarea')!;
      type(fixture, ta, 'SELECT CASE WHEN :no');
      expect(offered(el)).toEqual(['node_n2']);
      key(ta, 'Tab');
      fixture.detectChanges();
      expect(ta.value).toBe('SELECT CASE WHEN :node_2');
      expect(seen.at(-1)).toBe('SELECT CASE WHEN :node_n2');
      type(fixture, ta, 'SELECT :i');
      key(ta, 'ArrowDown');
      fixture.detectChanges();
      expect(el.querySelector('.sqle__ac-item--on')!.getAttribute('data-marker')).toBe('impacted_committedTimeOfArrival');
    });

    it('Escape closes the list and goes no further (the window around stays open); a click inserts too', () => {
      const { fixture, el } = mount('SELECT 1 AS answer', sampleParameters());
      const ta = el.querySelector<HTMLTextAreaElement>('textarea')!;
      type(fixture, ta, 'SELECT :run');
      let reached = false;
      const onDoc = () => (reached = true);
      document.addEventListener('keydown', onDoc);
      key(ta, 'Escape');
      document.removeEventListener('keydown', onDoc);
      fixture.detectChanges();
      expect(reached).toBe(false);
      expect(el.querySelector('[data-testid="sql-autocomplete"]')).toBeNull();
      type(fixture, ta, 'SELECT :run');
      el.querySelector('[data-testid="sql-autocomplete"] li')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      fixture.detectChanges();
      expect(ta.value).toBe('SELECT :run_now');
    });

    it('not after a "::" cast, a word, or without the node\'s parameters', () => {
      const { fixture, el } = mount('SELECT 1 AS answer', sampleParameters());
      const ta = el.querySelector<HTMLTextAreaElement>('textarea')!;
      for (const t of ['SELECT x::', 'SELECT x::imp', 'SELECT a:imp']) {
        type(fixture, ta, t);
        expect(el.querySelector('[data-testid="sql-autocomplete"]'), t).toBeNull();
      }
      TestBed.resetTestingModule();
      const none = mount('SELECT 1 AS answer');
      const ta2 = none.el.querySelector<HTMLTextAreaElement>('textarea')!;
      type(none.fixture, ta2, 'SELECT :');
      expect(none.el.querySelector('[data-testid="sql-autocomplete"]')).toBeNull();
    });
  });
});
