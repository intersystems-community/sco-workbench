import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { CloseIssueDialogComponent } from './close-issue-dialog';

function render(initial: string, busy = false, error: string | null = null) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ imports: [CloseIssueDialogComponent] });
  const fixture = TestBed.createComponent(CloseIssueDialogComponent);
  fixture.componentRef.setInput('initialComment', initial);
  fixture.componentRef.setInput('busy', busy);
  fixture.componentRef.setInput('error', error);
  fixture.detectChanges();
  const submitted = vi.fn();
  const cancelled = vi.fn();
  fixture.componentInstance.submitted.subscribe(submitted);
  fixture.componentInstance.cancelled.subscribe(cancelled);
  return { fixture, submitted, cancelled, el: fixture.nativeElement as HTMLElement };
}

function type(fixture: ComponentFixture<CloseIssueDialogComponent>, text: string): void {
  const ta = (fixture.nativeElement as HTMLElement).querySelector('textarea')!;
  ta.value = text;
  ta.dispatchEvent(new Event('input'));
  fixture.detectChanges();
}

const submit = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('button.ci-submit')!;

describe('CloseIssueDialogComponent', () => {
  it('opens with the prefilled, editable comment and its character count', () => {
    const { el } = render('Accepted recommendation: Escalate');
    expect(el.querySelector('textarea')!.value).toBe('Accepted recommendation: Escalate');
    expect(el.querySelector('textarea')!.hasAttribute('maxlength')).toBe(false);
    expect(el.querySelector('.ci-counter')?.textContent?.replace(/\s+/g, '')).toBe('33/512');
    expect(submit(el).disabled).toBe(false);
  });

  it('cannot submit an empty or whitespace-only comment', () => {
    const { el, fixture, submitted } = render('Accepted recommendation: Escalate');
    type(fixture, '   ');
    expect(submit(el).disabled).toBe(true);
    expect(el.querySelector('.ci-error')?.textContent).toContain('Enter a comment');
    fixture.componentInstance.submit(); // and not by calling it directly either
    expect(submitted).not.toHaveBeenCalled();
  });

  it('a blank prefill disables submit without nagging before the user types', () => {
    const { el } = render('');
    expect(submit(el).disabled).toBe(true);
    expect(el.querySelector('.ci-error')?.textContent?.trim()).toBe('');
  });

  it('cannot submit 513 characters; 512 is fine', () => {
    const { el, fixture, submitted } = render('x');
    type(fixture, 'y'.repeat(513));
    expect(submit(el).disabled).toBe(true);
    expect(el.querySelector('.ci-counter--over')).not.toBeNull();
    expect(el.querySelector('.ci-error')?.textContent).toContain('513 characters');

    type(fixture, 'y'.repeat(512));
    expect(submit(el).disabled).toBe(false);
    submit(el).click();
    expect(submitted).toHaveBeenCalledWith('y'.repeat(512));
  });

  it('submits the trimmed comment', () => {
    const { el, fixture, submitted } = render('');
    type(fixture, '  Closing: carrier confirmed  ');
    submit(el).click();
    expect(submitted).toHaveBeenCalledWith('Closing: carrier confirmed');
  });

  it('while busy: no double submit, no cancel', () => {
    const { el, submitted, cancelled } = render('ok', true);
    expect(submit(el).disabled).toBe(true);
    expect(submit(el).textContent?.trim()).toBe('Closing…');
    (el.querySelector('.cd-backdrop') as HTMLElement).click();
    expect(cancelled).not.toHaveBeenCalled();
    expect(submitted).not.toHaveBeenCalled();
  });

  it('shows the backend`s refusal', () => {
    const { el } = render('ok', false, 'Issue g-1 is already closed.');
    expect(el.querySelector('.ci-error')?.textContent).toContain('already closed');
  });

  it('cancels from the backdrop', () => {
    const { el, cancelled } = render('ok');
    (el.querySelector('.cd-backdrop') as HTMLElement).click();
    expect(cancelled).toHaveBeenCalledTimes(1);
  });
});
