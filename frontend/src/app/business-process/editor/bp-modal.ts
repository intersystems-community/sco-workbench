/**
 * A window at the centre of the screen over the page, for what a node's details open
 * on request (what its SQL means; a test run of it). Escape, the ✕ or a click on the
 * backdrop closes it (Escape: only the topmost, when one window opens over another); focus
 * moves into it on open and back to what opened it on close.
 * The content is projected. Presentational.
 */
import { ChangeDetectionStrategy, Component, ElementRef, type AfterViewInit, type OnDestroy, inject, input, output, viewChild } from '@angular/core';

let nextId = 0;
/** Open windows, the topmost last: Escape closes only that one (a parameter's window over the Run SQL preview's). */
const open: BpModalComponent[] = [];

@Component({
  selector: 'app-bp-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['../bp-common.css', './plan-dialog.css'],
  host: { '(document:keydown.escape)': 'onEscape()' },
  template: `
    <div class="pd-backdrop" (click)="close()">
      <div class="pd-modal" [class.pd-modal--wide]="wide()" role="dialog" aria-modal="true" [attr.aria-labelledby]="titleId" [attr.data-testid]="testId()"
        (click)="$event.stopPropagation()">
        <header class="pd-head">
          <h3 class="pd-title" [id]="titleId" data-testid="modal-title">{{ heading() }}</h3>
          <button #closeBtn type="button" class="bp-icon-btn bp-icon-btn--sm" data-testid="modal-close" aria-label="Close" (click)="close()"
            ><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
        </header>
        <div class="pd-body pd-body--modal"><ng-content /></div>
      </div>
    </div>
  `,
})
export class BpModalComponent implements AfterViewInit, OnDestroy {
  readonly heading = input.required<string>();
  readonly testId = input('bp-modal');
  /** Room for wide content (a table of rows). */
  readonly wide = input(false);
  readonly closed = output<void>();

  readonly titleId = `bp-modal-title-${++nextId}`;
  private readonly closeBtn = viewChild<ElementRef<HTMLButtonElement>>('closeBtn');
  /** What had focus before the window opened: it gets it back on close. */
  private readonly opener = (inject(ElementRef).nativeElement as HTMLElement).ownerDocument.activeElement as HTMLElement | null;

  ngAfterViewInit(): void {
    open.push(this);
    this.closeBtn()?.nativeElement.focus();
  }

  ngOnDestroy(): void {
    const i = open.indexOf(this);
    if (i >= 0) open.splice(i, 1);
    if (this.opener?.isConnected) this.opener.focus();
  }

  /** Escape closes the topmost window only. */
  onEscape(): void {
    if (open[open.length - 1] === this) this.close();
  }

  close(): void {
    this.closed.emit();
  }
}
