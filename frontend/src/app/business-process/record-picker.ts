/**
 * A record of the bound type, picked from a list or typed: an input with a
 * scrollable list of the records' uids under it. Typing
 * filters the list (the parent searches SCO, `search`), the arrow keys move
 * through it, Enter picks, Escape closes. Any typed uid is kept as typed, so a
 * record beyond the listed page can still be used. Presentational.
 */
import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import type { RecordOption } from '../services/process.models';

/** Records a picker lists; typing searches SCO for others (the backend's cap). */
export const RECORD_LIST_SIZE = 100;

let nextId = 0;

@Component({
  selector: 'app-record-picker',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['./bp-common.css'],
  styles: `
    :host { display: block; position: relative; }
    .rp-box { display: flex; align-items: stretch; }
    /* --rp-height: a host can match the picker to the controls beside it. */
    .rp-box .bp-input { flex: 1; min-width: 0; height: var(--rp-height, auto); border-top-right-radius: 0; border-bottom-right-radius: 0; }
    .rp-toggle {
      display: inline-flex; align-items: center; justify-content: center; width: 30px; border: 1px solid var(--db-border);
      border-left: 0; border-radius: 0 6px 6px 0; background: var(--db-surface); color: var(--db-text-secondary); cursor: pointer;
    }
    .rp-toggle:disabled { cursor: default; opacity: 0.5; }
    .rp-toggle svg { width: 14px; height: 14px; }
    .rp-list {
      position: absolute; z-index: 20; left: 0; right: 0; top: calc(100% + 2px); margin: 0; padding: 4px 0; list-style: none;
      max-height: 240px; overflow-y: auto; background: var(--db-surface); border: 1px solid var(--db-border); border-radius: 6px;
      box-shadow: 0 6px 18px rgba(16, 24, 40, 0.12);
    }
    .rp-opt { display: flex; gap: 8px; align-items: baseline; padding: 5px 10px; cursor: pointer; font-size: 12.5px; }
    .rp-opt--active { background: #eef5fd; }
    .rp-opt--chosen .rp-uid { font-weight: 600; }
    .rp-uid { white-space: nowrap; }
    .rp-note { padding: 5px 10px; font-size: 12px; color: var(--db-text-secondary); }
  `,
  template: `
    <div class="rp-box">
      <input class="bp-input" role="combobox" autocomplete="off" [attr.data-testid]="testId()" [attr.aria-label]="label()"
        [attr.aria-expanded]="open()" [attr.aria-controls]="listId" [attr.aria-activedescendant]="activeId()"
        [placeholder]="placeholder()" [value]="value()" [disabled]="disabled()"
        (input)="onInput($any($event.target).value)" (focus)="open.set(true)" (click)="open.set(true)" (blur)="open.set(false)" (keydown)="onKey($event)" />
      <button type="button" class="rp-toggle" tabindex="-1" [disabled]="disabled()" [attr.data-testid]="testId() + '-toggle'"
        [attr.aria-label]="open() ? 'Hide the records' : 'Show the records'" (mousedown)="$event.preventDefault()" (click)="toggle($event)">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
      </button>
    </div>
    @if (open() && !disabled()) {
      <ul class="rp-list" role="listbox" [id]="listId" [attr.data-testid]="testId() + '-list'" (mousedown)="$event.preventDefault()">
        @for (r of records(); track r.uid; let i = $index) {
          <li class="rp-opt" role="option" [id]="listId + '-' + i" [attr.data-uid]="r.uid" [attr.aria-selected]="r.uid === value()"
            [class.rp-opt--active]="i === active()" [class.rp-opt--chosen]="r.uid === value()" (mouseenter)="active.set(i)" (click)="pick(r, $event)">
            <span class="rp-uid bp-mono">{{ r.uid }}</span>
          </li>
        } @empty {
          <li class="rp-note" role="presentation">{{ loading() ? 'Loading records…' : 'No matching records. A uid typed here is still used as it is.' }}</li>
        }
        @if (records().length >= pageSize()) {
          <li class="rp-note" role="presentation" data-testid="record-picker-more">Showing the first {{ pageSize() }}: type to search for others.</li>
        }
      </ul>
    }
  `,
})
export class RecordPickerComponent {
  readonly records = input<readonly RecordOption[]>([]);
  readonly value = input('');
  readonly placeholder = input('record uid');
  readonly disabled = input(false);
  readonly loading = input(false);
  /** How many records a page holds: a full page means there may be more. */
  readonly pageSize = input(RECORD_LIST_SIZE);
  readonly label = input('Record');
  readonly testId = input('record-picker');

  /** The uid, typed or picked. */
  readonly valueChange = output<string>();
  /** What to search for (typed text; '' for the first page). */
  readonly search = output<string>();

  readonly listId = `rp-${++nextId}`;
  readonly open = signal(false);
  readonly active = signal(-1);
  readonly activeId = computed(() => (this.open() && this.active() >= 0 ? `${this.listId}-${this.active()}` : null));

  onInput(text: string): void {
    this.valueChange.emit(text);
    this.search.emit(text.trim());
    this.active.set(-1);
    this.open.set(true);
  }

  toggle(event: Event): void {
    event.stopPropagation();
    const opening = !this.open();
    this.open.set(opening);
    // Opening from the button shows every record, not only those matching the uid already chosen.
    if (opening) this.search.emit('');
  }

  pick(r: RecordOption, event?: Event): void {
    // Inside a <label>, the click would be sent on to the input and reopen the list: cancel that.
    event?.preventDefault();
    this.valueChange.emit(r.uid);
    this.open.set(false);
    this.active.set(-1);
  }

  onKey(e: KeyboardEvent): void {
    const n = this.records().length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      this.open.set(true);
      if (!n) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      this.active.set((this.active() + step + n) % n);
      this.scrollActive();
    } else if (e.key === 'Enter' && this.open() && this.active() >= 0) {
      e.preventDefault();
      const r = this.records()[this.active()];
      if (r) this.pick(r);
    } else if (e.key === 'Escape' && this.open()) {
      e.preventDefault();
      this.open.set(false);
    }
  }

  private scrollActive(): void {
    queueMicrotask(() => document.getElementById(`${this.listId}-${this.active()}`)?.scrollIntoView?.({ block: 'nearest' }));
  }
}
