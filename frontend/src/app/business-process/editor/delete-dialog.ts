/**
 * Delete a process: what it does, read from SCO before the user confirms (the
 * backend's delete plan). A process never deployed is only removed from the
 * Workbench. A deployed one is taken out of SCO under the name SCO runs it as; it
 * cannot be deleted while an analysis is queued or running; and the KPIs and open
 * issues that use it are listed, with the user choosing whether to clear them —
 * like the dependencies of a rename. Presentational.
 */
import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { hasDependencies, type DeletePlan } from '../../services/process.models';

@Component({
  selector: 'app-delete-dialog',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['../bp-common.css', './plan-dialog.css'],
  host: { '(document:keydown.escape)': 'onEscape()' },
  template: `
    <div class="pd-backdrop" (click)="onEscape()">
      <div class="pd-modal" role="dialog" aria-modal="true" aria-labelledby="dd-title" (click)="$event.stopPropagation()">
        <header class="pd-head">
          <h3 id="dd-title" class="pd-title" data-testid="delete-title">Delete {{ name() }}</h3>
        </header>
        <div class="pd-body">
          @if (loading()) { <p class="bp-hint" aria-live="polite">Checking what uses it in SCO…</p> }
          @if (error()) { <p class="bp-alert bp-alert--error" role="alert" data-testid="delete-error">{{ error() }}</p> }

          @if (plan(); as p) {
            @if (p.itemName === null) {
              <p data-testid="delete-draft">It was never deployed, so nothing changes in SCO: it is only removed from the Workbench.</p>
            } @else {
              <section class="pd-section">
                <h4 class="pd-section__title">What happens in SCO</h4>
                <ul class="pd-list" data-testid="delete-steps">
                  <li>“{{ p.itemName }}” is paused and removed from the production, and its class is deleted.</li>
                  <li>Its versions and run history stay in the Workbench; past runs stay in SCO.</li>
                </ul>
              </section>

              @if (p.blockers.length) {
                <section class="pd-section" data-testid="delete-blockers">
                  <h4 class="pd-section__title">It cannot be deleted now</h4>
                  <ul class="pd-list pd-list--plain">
                    @for (b of p.blockers; track b.code) { <li class="pd-blocker"><span aria-hidden="true">⛔</span> {{ b.detail }}</li> }
                  </ul>
                </section>
              }

              @if (p.dependencies; as d) {
                <section class="pd-section" data-testid="delete-dependencies">
                  <h4 class="pd-section__title">What uses it</h4>
                  @if (askDependencies()) {
                    <p class="bp-hint">These use “{{ p.itemName }}” in SCO. If you choose to, the delete clears them:</p>
                    <ul class="pd-list" data-testid="delete-dependency-list">
                      @for (k of d.kpis; track k.name) { <li>{{ k.detail }}</li> }
                      @for (g of d.issues; track g.change) {
                        <li>{{ g.detail }} <span class="bp-muted bp-mono">{{ g.sample.join(', ') }}{{ g.count > g.sample.length ? ', …' : '' }}</span></li>
                      }
                    </ul>
                    <fieldset class="pd-choice" data-testid="delete-choice" [disabled]="busy()">
                      <legend class="bp-label">Should the Workbench clear them?</legend>
                      <label class="pd-check">
                        <input type="radio" name="dd-deps" data-testid="delete-clear" [checked]="choice() === 'clear'" (change)="choice.set('clear')" /> Yes, clear all of them
                      </label>
                      <label class="pd-check">
                        <input type="radio" name="dd-deps" data-testid="delete-leave" [checked]="choice() === 'leave'" (change)="choice.set('leave')" /> No, leave them as they are
                      </label>
                      @if (choice() === 'leave') { <p class="bp-hint bp-hint--warn" data-testid="delete-if-left">{{ d.ifLeft }}</p> }
                      @if (choice() === null) { <p class="bp-hint">Choose one to delete.</p> }
                    </fieldset>
                  } @else {
                    <p class="bp-hint" data-testid="delete-nothing-uses">{{ d.ifLeft }}</p>
                  }
                </section>
              }
            }
          }
        </div>
        <footer class="pd-foot">
          <button type="button" class="bp-btn" data-testid="delete-cancel" [disabled]="busy()" (click)="cancelled.emit()">Cancel</button>
          <button type="button" class="bp-btn bp-btn--danger" data-testid="delete-confirm" [disabled]="!canDelete()" (click)="onConfirm()">
            {{ busy() ? 'Deleting…' : 'Delete' }}
          </button>
        </footer>
      </div>
    </div>
  `,
})
export class DeleteDialogComponent {
  /** The name to show (SCO's, once the plan says it). */
  readonly itemName = input('');
  /** Null while it loads (or when it could not be read). */
  readonly plan = input<DeletePlan | null>(null);
  readonly loading = input(false);
  readonly busy = input(false);
  readonly error = input<string | null>(null);

  /** With the user's answer about the dependencies (undefined when there is nothing to decide). */
  readonly confirmed = output<{ clearDependencies?: boolean }>();
  readonly cancelled = output<void>();

  readonly choice = signal<'clear' | 'leave' | null>(null);

  readonly name = computed(() => this.plan()?.itemName ?? this.itemName() ?? 'this process');
  readonly askDependencies = computed(() => hasDependencies(this.plan()?.dependencies));
  readonly canDelete = computed(() => {
    const p = this.plan();
    if (!p || this.busy() || this.loading() || p.blockers.length) return false;
    return !this.askDependencies() || this.choice() !== null;
  });

  onConfirm(): void {
    if (!this.canDelete()) return;
    this.confirmed.emit(this.askDependencies() ? { clearDependencies: this.choice() === 'clear' } : {});
  }

  onEscape(): void {
    if (!this.busy()) this.cancelled.emit();
  }
}
