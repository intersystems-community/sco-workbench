/**
 * Runs tab (design §13.3): recent runs of this process with outcome, revision
 * and duration. View loads a run's live trace and the definition of the revision
 * that ran, and renders the shared run-trace viewer over that tree; View again
 * hides it. The list (and an unfinished run on view) refreshes on its own.
 */
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { RunTraceComponent } from '../../shared/run-trace/run-trace';
import { ProcessService } from '../../services/process.service';
import type { LiveAnalysis, ProcessDefinition, RunSummary } from '../../services/process.models';
import { errorMessage } from '../process-errors';
import { formatMs, formatTime } from '../process-state';
import { autoRefresh } from '../auto-refresh';
import { isClosed, issueStatusLabel } from './test-tab';

@Component({
  selector: 'app-runs-tab',
  standalone: true,
  imports: [RunTraceComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['../bp-common.css'],
  styles: `
    :host { display: block; padding: 16px 20px; overflow-y: auto; height: 100%; box-sizing: border-box; }
    .rt-head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
    .rt-title { font-size: 14px; font-weight: 600; margin: 0 auto 0 0; }
  `,
  template: `
    <div class="rt-head">
      <h3 class="rt-title">Recent runs</h3>
    </div>
    @if (error()) { <p class="bp-alert bp-alert--error" role="alert">{{ error() }}</p> }
    @if (loading() && !runs().length) {
      <p class="bp-hint" aria-live="polite">Loading runs…</p>
    } @else if (!runs().length && !error()) {
      <p class="bp-hint" data-testid="runs-empty">No runs yet. Once the process is deployed, run an analysis on an issue from Issue Management and it shows up here.</p>
    } @else if (runs().length) {
      <table class="bp-table bp-xtable" data-testid="runs-table">
        <thead>
          <tr><th scope="col">Started <span class="bp-muted">(SCO time)</span></th><th scope="col">Issue</th><th scope="col">Issue status</th><th scope="col">Version</th><th scope="col">Outcome</th><th scope="col">Duration</th><th scope="col">Analysis status</th></tr>
        </thead>
        <tbody>
          @for (r of runs(); track r.analysisId) {
            <!-- Click (or Enter / Space) opens the run under the row; again closes it. -->
            <tr class="bp-xrow" [class.bp-xrow--active]="r.analysisId === selectedId()" [attr.data-run]="r.analysisId"
              tabindex="0" [attr.aria-expanded]="r.analysisId === selectedId()" [attr.aria-label]="(r.analysisId === selectedId() ? 'Hide run ' : 'Show run ') + r.analysisId"
              (click)="toggle(r)" (keydown)="rowKey($event, r)">
              <td>{{ formatTime(r.startedAt) }}</td>
              <td class="bp-mono">{{ r.issueUid }}</td>
              <td data-testid="run-issue-status" [class.bp-xmuted]="isClosed(r)">{{ issueStatusLabel(r.issueStatus) }}</td>
              <td>{{ r.rev != null ? 'v' + r.rev : '—' }}</td>
              <td data-testid="run-outcome">{{ r.recommendation || '—' }}</td>
              <td>{{ formatMs(r.durationMs) }}</td>
              <td><span class="bp-badge" [class.bp-badge--ok]="r.status === 'completed'" [class.bp-badge--error]="r.status === 'failed'">{{ r.status }}</span></td>
            </tr>
            @if (r.analysisId === selectedId()) {
              <tr class="bp-xdetail" data-testid="run-trace-row">
                <td colspan="7">
                  <section class="rt-trace" data-testid="run-trace-panel" [attr.aria-label]="'Run ' + r.analysisId + ' of ' + r.issueUid">
                    @if (traceError()) { <p class="bp-alert bp-alert--error" role="alert">{{ traceError() }}</p> }
                    @if (traceLoading()) { <p class="bp-hint" aria-live="polite">Loading the run…</p> }
                    @if (live(); as l) {
                      @if (definitionMissing()) { <p class="bp-hint">The revision that ran is not available, so the steps are shown without its tree.</p> }
                      <app-run-trace [live]="l" [definition]="definition()" />
                    }
                  </section>
                </td>
              </tr>
            }
          }
        </tbody>
      </table>
    }

  `,
})
export class RunsTabComponent {
  private readonly api = inject(ProcessService);
  readonly caseId = input.required<string>();

  readonly runs = signal<RunSummary[]>([]);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly selectedId = signal<number | null>(null);
  readonly live = signal<LiveAnalysis | null>(null);
  readonly definition = signal<ProcessDefinition | null>(null);
  readonly traceLoading = signal(false);
  readonly traceError = signal<string | null>(null);
  readonly definitionMissing = computed(() => !!this.live() && !this.definition() && !this.traceLoading());

  readonly formatMs = formatMs;
  readonly issueStatusLabel = issueStatusLabel;
  readonly isClosed = (r: RunSummary) => isClosed({ status: r.issueStatus });
  readonly formatTime = formatTime;

  constructor() {
    effect(() => {
      this.caseId();
      void this.load();
    });
    // New runs, and the progress of a run on view, show up without a Refresh button.
    autoRefresh(inject(DestroyRef), () => Promise.all([this.load(true), this.refreshTrace()]));
  }

  /** `quiet`: a background refresh, which shows no loading state. */
  async load(quiet = false): Promise<void> {
    const id = this.caseId();
    if (!quiet) this.loading.set(true);
    try {
      const res = await firstValueFrom(this.api.runs(id));
      if (id !== this.caseId()) return;
      this.runs.set(res.runs);
      this.error.set(null);
    } catch (err) {
      this.error.set(errorMessage(err, 'Could not load the runs of this process.'));
    } finally {
      if (!quiet) this.loading.set(false);
    }
  }

  /** Enter / Space on the row toggles it, like a click. */
  rowKey(event: KeyboardEvent, run: RunSummary): void {
    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    this.toggle(run);
  }

  /** A click on the row: show its run under it; a click again hides it. */
  toggle(run: RunSummary): void {
    if (this.selectedId() === run.analysisId) this.close();
    else void this.open(run);
  }

  /** Hide the run on view (its row clicked again). */
  close(): void {
    this.selectedId.set(null);
    this.live.set(null);
    this.definition.set(null);
    this.traceError.set(null);
    this.traceLoading.set(false);
  }

  /** The run on view, while it is still going: read its trace again. */
  private async refreshTrace(): Promise<void> {
    const id = this.caseId();
    const analysisId = this.selectedId();
    const l = this.live();
    if (analysisId === null || !l || l.terminal) return;
    try {
      const res = await firstValueFrom(this.api.run(id, analysisId));
      if (this.selectedId() === analysisId && this.caseId() === id) this.live.set(res.live);
    } catch {
      // The next tick tries again; the trace shown stays as it was.
    }
  }

  async open(run: RunSummary): Promise<void> {
    const id = this.caseId();
    this.selectedId.set(run.analysisId);
    this.live.set(null);
    this.definition.set(null);
    this.traceError.set(null);
    this.traceLoading.set(true);
    const isCurrent = () => this.selectedId() === run.analysisId && this.caseId() === id;
    const [live, revision] = await Promise.allSettled([
      firstValueFrom(this.api.run(id, run.analysisId)),
      run.rev != null ? firstValueFrom(this.api.revision(id, run.rev)) : Promise.reject(null),
    ]);
    if (!isCurrent()) return;
    this.traceLoading.set(false);
    if (live.status === 'fulfilled') this.live.set(live.value.live);
    else this.traceError.set(errorMessage(live.reason, 'Could not load this run.'));
    if (revision.status === 'fulfilled') this.definition.set(revision.value.revision.definition);
  }
}
