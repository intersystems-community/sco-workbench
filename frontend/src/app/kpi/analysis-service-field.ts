import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, model, signal } from '@angular/core';
import { toObservable, takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { of } from 'rxjs';
import { catchError, debounceTime, distinctUntilChanged, map, switchMap, tap } from 'rxjs/operators';
import type { ProcessSummary } from '../services/analysis.models';
import { IssueService } from '../services/issue.service';

/** Wait this long after the base object stops changing before asking for processes. */
export const PROCESS_LOOKUP_DEBOUNCE_MS = 250;
const OTHER = '__other__';

/**
 * The KPI's "Analysis Service" (SCO's analysisService: the business process that
 * analyses the KPI's issues). Offers the Workbench processes deployed for the KPI's
 * base object as a dropdown, and still takes any other name as free text — a
 * process built outside the Workbench is just as valid to SCO.
 *
 * Two-way bound: `[(value)]="form.analysisService"`.
 */
@Component({
  selector: 'app-analysis-service-field',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="asf">
      @if (mode() === 'list') {
        <select class="asf-input asf-select" [value]="value()" (change)="onSelect($event)"
                aria-label="Analysis service">
          <option value="" [selected]="!value()">— none —</option>
          @for (p of processes(); track p.id) {
            <option [value]="p.itemName" [selected]="p.itemName === value()">
              {{ p.itemName }}@if (p.currentRev !== null) { (v{{ p.currentRev }}) }
            </option>
          }
          <option value="${OTHER}">Other (type a name)…</option>
        </select>
      } @else {
        <div class="asf-row">
          <input class="asf-input" [value]="value()" (input)="onType($event)"
                 placeholder="BPL service for issue resolution (optional)" aria-label="Analysis service" />
          @if (processes().length) {
            <button type="button" class="asf-link" (click)="useList()">use list</button>
          }
        </div>
      }
      <span class="asf-hint">{{ hint() }}</span>
    </div>
  `,
  styles: [`
    .asf { display: flex; flex-direction: column; gap: 4px; }
    .asf-row { display: flex; align-items: center; gap: 8px; }
    .asf-row .asf-input { flex: 1; }
    .asf-input {
      box-sizing: border-box; width: 100%; padding: 6px 10px; font: inherit; font-size: 13px;
      color: #1d1d1f; background: #fff; border: 1px solid #d0d5dc; border-radius: 6px;
    }
    .asf-input:focus { outline: none; border-color: #0066cc; box-shadow: 0 0 0 3px rgba(0, 102, 204, 0.12); }
    .asf-link {
      padding: 2px 4px; font-size: 11px; color: #0066cc; white-space: nowrap;
      background: transparent; border: none; cursor: pointer;
    }
    .asf-link:hover { text-decoration: underline; }
    .asf-hint { font-size: 11px; line-height: 1.4; color: #aaa; }
  `],
})
export class AnalysisServiceFieldComponent {
  private readonly issues = inject(IssueService);

  /** The KPI's base object — the impacted type its issues are about. */
  readonly baseObject = input('');
  readonly value = model('');

  readonly processes = signal<readonly ProcessSummary[]>([]);
  readonly loading = signal(false);
  /** The user picked "Other…" and is typing a name. */
  private readonly typing = signal(false);

  readonly mode = computed<'list' | 'text'>(() => {
    const list = this.processes();
    if (!list.length || this.typing()) return 'text';
    const v = this.value().trim();
    return !v || list.some((p) => p.itemName === v) ? 'list' : 'text';
  });

  readonly hint = computed(() => {
    const type = this.baseObject().trim();
    if (!type) return 'Pick the base object to list the business processes built for it in SCO Workbench.';
    if (this.loading()) return `Looking for business processes for ${type}…`;
    const n = this.processes().length;
    if (!n) return `No SCO Workbench business process is deployed for ${type} yet; enter any process name.`;
    return `${n} SCO Workbench business process${n === 1 ? '' : 'es'} deployed for ${type}.`;
  });

  constructor() {
    toObservable(this.baseObject)
      .pipe(
        map((t) => (t ?? '').trim()),
        debounceTime(PROCESS_LOOKUP_DEBOUNCE_MS),
        distinctUntilChanged(),
        tap((t) => this.loading.set(!!t)),
        switchMap((t) =>
          t
            ? this.issues.analysisProcesses(t).pipe(
                map((res) => (Array.isArray(res?.processes) ? res.processes : [])),
                // No list is fine: the field falls back to free text.
                catchError(() => of([] as ProcessSummary[])),
              )
            : of([] as ProcessSummary[]),
        ),
        takeUntilDestroyed(inject(DestroyRef)),
      )
      .subscribe((list) => {
        this.processes.set(list);
        this.loading.set(false);
      });
  }

  onSelect(event: Event): void {
    const picked = (event.target as HTMLSelectElement).value;
    if (picked === OTHER) {
      this.typing.set(true);
      this.value.set('');
      return;
    }
    this.value.set(picked);
  }

  onType(event: Event): void {
    this.value.set((event.target as HTMLInputElement).value);
  }

  useList(): void {
    this.typing.set(false);
    this.value.set('');
  }
}
