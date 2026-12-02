/**
 * A small modal asking for a production item name (Duplicate as new process).
 * Validates the name locally with the backend's pattern; the backend still
 * checks uniqueness.
 */
import { ChangeDetectionStrategy, Component, computed, input, output, signal, effect } from '@angular/core';
import { ITEM_NAME_PATTERN } from '../services/process.models';

@Component({
  selector: 'app-name-dialog',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['./bp-common.css', './editor/plan-dialog.css'],
  host: { '(document:keydown.escape)': 'cancel()' },
  template: `
    <div class="pd-backdrop" (click)="cancel()">
      <div class="pd-modal nd-modal" role="dialog" aria-modal="true" aria-labelledby="nd-title" (click)="$event.stopPropagation()">
        <header class="pd-head"><h3 id="nd-title" class="pd-title">{{ title() }}</h3></header>
        <form class="pd-body" (submit)="$event.preventDefault(); submit()">
          <label class="bp-field">
            <span class="bp-label">Item name</span>
            <input class="bp-input" data-testid="name-input" maxlength="64" autofocus [value]="name()" (input)="name.set($any($event.target).value)" />
            @if (problem()) { <span class="bp-hint bp-hint--error">{{ problem() }}</span> }
            @else { <span class="bp-hint">{{ hint() }}</span> }
          </label>
          @if (error()) { <p class="bp-alert bp-alert--error" role="alert">{{ error() }}</p> }
        </form>
        <footer class="pd-foot">
          <button type="button" class="bp-btn" [disabled]="busy()" (click)="cancel()">Cancel</button>
          <button type="button" class="bp-btn bp-btn--primary" data-testid="name-submit" [disabled]="!!problem() || busy()" (click)="submit()">{{ confirmLabel() }}</button>
        </footer>
      </div>
    </div>
  `,
  styles: `.nd-modal { width: min(440px, 100%); }`,
})
export class NameDialogComponent {
  readonly title = input('Name');
  readonly hint = input('');
  readonly initial = input('');
  readonly confirmLabel = input('OK');
  readonly busy = input(false);
  readonly error = input<string | null>(null);

  readonly submitted = output<string>();
  readonly cancelled = output<void>();

  readonly name = signal('');
  readonly problem = computed(() => {
    const n = this.name().trim();
    if (!n) return 'An item name is required.';
    return ITEM_NAME_PATTERN.test(n) ? null : 'Use up to 64 letters, digits, spaces, _ . or -.';
  });

  constructor() {
    effect(() => this.name.set(this.initial()));
  }

  submit(): void {
    if (!this.problem() && !this.busy()) this.submitted.emit(this.name().trim());
  }

  cancel(): void {
    if (!this.busy()) this.cancelled.emit();
  }
}
