import { TestBed } from '@angular/core/testing';
import { RecordPickerComponent } from './record-picker';
import type { RecordOption } from '../services/process.models';

const rec = (uid: string, extra = ''): RecordOption => ({ uid, label: extra ? `${uid} · ${extra}` : uid, fields: {} });

function mount(records: RecordOption[], value = '') {
  TestBed.configureTestingModule({ imports: [RecordPickerComponent] });
  const fixture = TestBed.createComponent(RecordPickerComponent);
  fixture.componentRef.setInput('records', records);
  fixture.componentRef.setInput('value', value);
  fixture.componentRef.setInput('pageSize', 3);
  const picked: string[] = [];
  const searched: string[] = [];
  fixture.componentInstance.valueChange.subscribe((v) => {
    picked.push(v);
    fixture.componentRef.setInput('value', v);
  });
  fixture.componentInstance.search.subscribe((s) => searched.push(s));
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const input = el.querySelector('input')!;
  const list = () => el.querySelector('[role="listbox"]');
  const key = (k: string) => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
    fixture.detectChanges();
  };
  return { fixture, el, input, list, key, picked, searched };
}

describe('RecordPickerComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('lists the records\' uids when focused, nothing else', () => {
    const { input, list, fixture } = mount([rec('SS-1', 'Shipped'), rec('SS-2')], 'SS-1');
    expect(list()).toBeNull();
    input.dispatchEvent(new Event('focus'));
    fixture.detectChanges();
    const options = Array.from(list()!.querySelectorAll('[role="option"]'));
    expect(options.map((o) => o.querySelector('.rp-uid')!.textContent)).toEqual(['SS-1', 'SS-2']);
    expect(options.map((o) => o.textContent!.trim())).toEqual(['SS-1', 'SS-2']);
    expect(options[0]!.getAttribute('aria-selected')).toBe('true');
  });

  it('a click on a record picks it and closes the list, even inside a <label>', () => {
    const { input, list, picked, fixture } = mount([rec('SS-1'), rec('SS-2')]);
    const label = document.createElement('label');
    fixture.nativeElement.parentNode.appendChild(label);
    label.appendChild(fixture.nativeElement);
    input.dispatchEvent(new Event('focus'));
    fixture.detectChanges();
    (list()!.querySelectorAll('[role="option"]')[1] as HTMLElement).click();
    fixture.detectChanges();
    expect(picked).toEqual(['SS-2']);
    expect(list()).toBeNull();
    label.remove();
  });

  it('the arrow keys move, Enter picks, Escape closes', () => {
    const { key, list, picked, input } = mount([rec('SS-1'), rec('SS-2'), rec('SS-3')]);
    key('ArrowDown');
    key('ArrowDown');
    expect(input.getAttribute('aria-activedescendant')).toMatch(/-1$/);
    key('Enter');
    expect(picked).toEqual(['SS-2']);
    expect(list()).toBeNull();
    key('ArrowUp');
    expect(list()).not.toBeNull();
    key('Escape');
    expect(list()).toBeNull();
  });

  it('typing keeps the text as the value and asks for a search; a full page says there are more', () => {
    const { input, picked, searched, list, fixture, el } = mount([rec('SS-1'), rec('SS-2'), rec('SS-3')]);
    input.value = 'SS-9 ';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(picked).toEqual(['SS-9 ']);
    expect(searched).toEqual(['SS-9']);
    expect(list()).not.toBeNull();
    expect(el.querySelector('[data-testid="record-picker-more"]')!.textContent).toContain('Showing the first 3');
  });

  it('the toggle opens the whole list, and nothing matching says so', () => {
    const { el, searched, list, fixture } = mount([]);
    (el.querySelector('[data-testid="record-picker-toggle"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(searched).toEqual(['']);
    expect(list()!.textContent).toContain('No matching records');
  });
});
