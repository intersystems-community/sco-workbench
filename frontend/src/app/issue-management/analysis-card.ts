import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import type { Subscription } from 'rxjs';
import { map } from 'rxjs/operators';
import type { LiveAnalysis, ProcessDefinition, ProcessSummary } from '../services/analysis.models';
import { IssueService, apiErrorMessage, type IssueDetail } from '../services/issue.service';
import { RunTraceComponent } from '../shared/run-trace/run-trace';
import { AnalysisPoller } from '../shared/run-trace/analysis-poller';
import { WorkflowTaskCardComponent } from '../shared/run-trace/workflow-task-card';
import { cardMode, closePrefill, defaultProcess, readLatestAnalysis, stageFromStatus, runOptions } from './analysis-state';
import { CloseIssueDialogComponent } from './close-issue-dialog';

/**
 * The issue page's analysis card (design §15.4): Run analysis, live progress while
 * SCO runs it, the recommendation and why once it completes, and Close issue.
 *
 * Polls only `GET /api/issues/:uid/analysis/live` (a lock-free SQL read) while a
 * run is in flight, and re-reads the issue itself once, when the run ends. Polling
 * stops when another issue is shown and when the card is destroyed.
 */
@Component({
  selector: 'app-analysis-card',
  standalone: true,
  imports: [NgTemplateOutlet, RunTraceComponent, CloseIssueDialogComponent, WorkflowTaskCardComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './analysis-card.html',
  styleUrl: './analysis-card.css',
})
export class AnalysisCardComponent {
  private readonly issues = inject(IssueService);

  readonly issue = input.required<IssueDetail>();
  /** Deployed Workbench processes for the issue's impacted type (null while loading). */
  readonly processes = input<readonly ProcessSummary[] | null>(null);

  /** The issue as re-read after a run finished. */
  readonly issueRefreshed = output<IssueDetail>();
  /** The issue as SCO returned it after a successful close. */
  readonly issueClosed = output<IssueDetail>();

  readonly live = signal<LiveAnalysis | null>(null);
  readonly liveError = signal<string | null>(null);
  readonly timedOut = signal(false);
  readonly definition = signal<ProcessDefinition | null>(null);
  readonly selectedProcess = signal('');
  readonly starting = signal(false);
  readonly actionError = signal<string | null>(null);
  readonly closeOpen = signal(false);
  readonly closing = signal(false);
  readonly closeError = signal<string | null>(null);
  /** Sending a choice on the workflow task the run waits on, and why the last one failed. */
  readonly deciding = signal(false);
  readonly decideError = signal<string | null>(null);

  private readonly uid = computed(() => this.issue().uid);
  private revisionKey: string | null = null;
  private revisionRequest: Subscription | null = null;
  /** Set once a non-terminal stage was seen, so only a run that FINISHES re-reads the issue. */
  private sawInFlight = false;

  private readonly poller = new AnalysisPoller(
    () => this.issues.live(this.uid()).pipe(map((res) => res.live)),
    {
      onLive: (live) => this.applyLive(live),
      onError: (err) => this.liveError.set(apiErrorMessage(err, 'Could not read the analysis progress.')),
      onTerminal: () => this.refreshIssue(),
      onTimedOut: () => this.timedOut.set(true),
    },
  );

  readonly latest = computed(() => readLatestAnalysis(this.issue()));
  readonly mode = computed(() => cardMode(this.issue(), this.live()));
  /** What Run analysis offers: the Workbench's processes, and the issue's own when it was built elsewhere. */
  readonly processList = computed(() => runOptions(this.issue(), this.processes() ?? []));

  readonly recommendation = computed(
    () => this.live()?.analysis?.recommendation ?? this.latest()?.recommendation ?? null,
  );
  readonly statusMessage = computed(
    () => this.live()?.analysis?.statusMessage ?? this.latest()?.statusMessage ?? null,
  );
  readonly runSequence = computed(
    () => this.live()?.analysis?.runSequence ?? this.latest()?.runSequence ?? null,
  );
  readonly rev = computed(() => this.live()?.revision?.rev ?? null);

  /** Until the live endpoint answers, a stand-in built from SCO's cached status. */
  readonly traceLive = computed<LiveAnalysis>(() => this.live() ?? this.placeholderLive());

  constructor() {
    // A different issue: drop everything about the previous one, then look again.
    effect(() => {
      this.uid();
      untracked(() => this.reset());
    });
    // Keep the Run analysis choice valid as the process list arrives.
    effect(() => {
      const list = this.processList();
      untracked(() => {
        if (!list.some((p) => p.itemName === this.selectedProcess())) {
          this.selectedProcess.set(defaultProcess(this.issue(), this.processes() ?? []));
        }
      });
    });
    inject(DestroyRef).onDestroy(() => this.dispose());
  }

  onProcessChange(event: Event): void {
    this.selectedProcess.set((event.target as HTMLSelectElement).value);
  }

  /** Run analysis / Re-run analysis. */
  run(): void {
    if (this.starting() || this.mode() === 'live' || this.mode() === 'closed') return;
    const uid = this.uid();
    this.starting.set(true);
    this.actionError.set(null);
    this.issues.runAnalysis(uid, this.selectedProcess() || undefined).subscribe({
      next: (res) => {
        if (uid !== this.uid()) return;
        this.starting.set(false);
        this.live.set({
          issueUid: uid,
          analysis: res.analysis,
          stage: 'queued',
          headline: 'Queued: SCO picks new analyses up within about 30 seconds.',
          terminal: false,
          steps: [],
          revision: null,
          serverNow: '',
        });
        this.startPolling();
      },
      error: (err: unknown) => {
        if (uid !== this.uid()) return;
        this.starting.set(false);
        this.actionError.set(apiErrorMessage(err, 'Could not start the analysis.'));
      },
    });
  }

  /** After the 15-minute cut-off: look again, with a fresh budget. */
  checkAgain(): void {
    this.startPolling();
  }

  closePrefill(): string {
    return closePrefill(this.recommendation());
  }

  openClose(): void {
    if (this.mode() !== 'completed' && this.mode() !== 'failed') return;
    this.closeError.set(null);
    this.closeOpen.set(true);
  }

  cancelClose(): void {
    if (!this.closing()) this.closeOpen.set(false);
  }

  confirmClose(comment: string): void {
    const uid = this.uid();
    this.closing.set(true);
    this.closeError.set(null);
    this.issues.close(uid, comment).subscribe({
      next: (res) => {
        this.closing.set(false);
        if (uid !== this.uid()) return;
        this.closeOpen.set(false);
        this.issueClosed.emit(res.issue);
      },
      error: (err: unknown) => {
        this.closing.set(false);
        if (uid !== this.uid()) return;
        this.closeError.set(apiErrorMessage(err, 'SCO could not close the issue.'));
      },
    });
  }

  /** Choose an option on the workflow task the run waits on; the run then continues live. */
  decide(option: string): void {
    const uid = this.uid();
    this.deciding.set(true);
    this.decideError.set(null);
    this.issues.decide(uid, option).subscribe({
      next: () => {
        this.deciding.set(false);
        if (uid !== this.uid()) return;
        // A fresh poll budget for the rest of the run.
        this.startPolling();
      },
      error: (err: unknown) => {
        this.deciding.set(false);
        if (uid !== this.uid()) return;
        this.decideError.set(apiErrorMessage(err, 'SCO could not take your choice.'));
      },
    });
  }

  private reset(): void {
    this.poller.stop();
    this.deciding.set(false);
    this.decideError.set(null);
    this.revisionRequest?.unsubscribe();
    this.revisionRequest = null;
    this.revisionKey = null;
    this.sawInFlight = false;
    this.live.set(null);
    this.liveError.set(null);
    this.timedOut.set(false);
    this.definition.set(null);
    this.actionError.set(null);
    this.closeOpen.set(false);
    this.closeError.set(null);
    this.starting.set(false);
    this.closing.set(false);
    this.selectedProcess.set(defaultProcess(this.issue(), this.processes() ?? []));
    // A closed issue is read-only, and an issue never analysed has nothing to show.
    if (this.mode() !== 'closed' && this.latest()) this.startPolling();
  }

  private startPolling(): void {
    this.timedOut.set(false);
    this.liveError.set(null);
    this.poller.start();
  }

  private applyLive(live: LiveAnalysis): void {
    this.liveError.set(null);
    if (!live.terminal) this.sawInFlight = true;
    this.live.set(live);
    this.loadRevision(live);
  }

  /** The definition of the revision that ran, once per (case, rev). */
  private loadRevision(live: LiveAnalysis): void {
    const r = live.revision;
    if (!r || r.rev === null || !r.caseId) return;
    const key = `${r.caseId}:${r.rev}`;
    if (key === this.revisionKey) return;
    this.revisionKey = key;
    this.definition.set(null);
    this.revisionRequest?.unsubscribe();
    this.revisionRequest = this.issues.revision(r.caseId, r.rev).subscribe({
      next: (res) => {
        if (this.revisionKey === key) this.definition.set(res.revision.definition);
      },
      // The trace still shows its stages and steps without the tree.
      error: () => {
        if (this.revisionKey === key) this.definition.set(null);
      },
    });
  }

  /** The one `GET /api/issues/:uid` of a run: when it has just finished. */
  private refreshIssue(): void {
    if (!this.sawInFlight) return;
    this.sawInFlight = false;
    const uid = this.uid();
    this.issues.get(uid).subscribe({
      next: (res) => {
        if (uid === this.uid()) this.issueRefreshed.emit(res.issue);
      },
      // The live read already shows the outcome; a failed re-read changes nothing on screen.
      error: () => undefined,
    });
  }

  private placeholderLive(): LiveAnalysis {
    const latest = this.latest();
    const stage = stageFromStatus(latest?.status ?? null);
    return {
      issueUid: this.uid(),
      analysis: null,
      stage,
      headline: latest?.statusMessage ?? '',
      terminal: stage === 'completed' || stage === 'failed',
      steps: [],
      revision: null,
      serverNow: '',
    };
  }

  private dispose(): void {
    this.poller.stop();
    this.revisionRequest?.unsubscribe();
  }
}
