/**
 * Test tab: a playground for the DEPLOYED process. Create an issue on a record
 * of the deployed type (severity and urgency included, since decisions may read
 * them), then Run it from the list and watch it with the shared run-trace viewer. The
 * issues are real SCO issues named WBTEST-<case>-…; this tab lists, runs and
 * deletes only its own. The list refreshes on its own (no Refresh button).
 */
import { isWorkflowEnabled } from '../../core/features';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { firstValueFrom, map } from 'rxjs';
import { ConfirmDialogComponent } from '../../shared/confirm-dialog';
import { RECORD_LIST_SIZE, RecordPickerComponent } from '../record-picker';
import { autoRefresh } from '../auto-refresh';
import { RunTraceComponent } from '../../shared/run-trace/run-trace';
import { WorkflowTaskCardComponent } from '../../shared/run-trace/workflow-task-card';
import { AnalysisPoller } from '../../shared/run-trace/analysis-poller';
import { ProcessService } from '../../services/process.service';
import { IssueService } from '../../services/issue.service';
import type { LiveAnalysis, ProcessDefinition, ProcessState, RecordOption, TestIssue } from '../../services/process.models';
import { errorMessage } from '../process-errors';
import { formatTime } from '../process-state';

const SEARCH_DEBOUNCE_MS = 250;

/**
 * Severity/urgency on the KPI scale, where 1 is the MOST critical ("2 — High",
 * "3 — Medium", "4 — Low"). One value per band Issue Management shows.
 */
export const LEVELS = [
  { value: 2, label: 'High' },
  { value: 3, label: 'Medium' },
  { value: 4, label: 'Low' },
] as const;
const DEFAULT_LEVEL = 3;

/** SCO never analyses a closed issue again (Close issue closes it). */
export function isClosed(issue: Pick<TestIssue, 'status'>): boolean {
  return (issue.status ?? '').trim().toLowerCase() === 'closed';
}

/** An SCO issue status as shown ("open", "closed", …; empty reads "—"). */
export function issueStatusLabel(status: string | null | undefined): string {
  return (status ?? '').trim().toLowerCase() || '—';
}

export const CLOSED_RUN_HINT = 'Closed: SCO never analyses a closed issue again. Create a new issue to test again.';

/** The band of a severity/urgency, as Issue Management shows it: 1–2 High, 3 Medium, 4–5 Low. */
export function levelLabel(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '—';
  return n <= 2 ? 'High' : n >= 4 ? 'Low' : 'Medium';
}

/** An analysis status as a badge tone; "workflow": a person must decide. */
export function statusTone(status: string | undefined): 'ok' | 'error' | 'info' | 'warn' | 'neutral' {
  if (!status) return 'neutral';
  if (status === 'completed') return 'ok';
  if (status === 'failed' || status === 'terminated') return 'error';
  if (status === 'workflow') return 'warn';
  return 'info';
}

/** An analysis status as shown: SCO's own words, except a workflow task waiting for the user. */
export function analysisStatusLabel(status: string | undefined): string {
  if (!status) return 'not run';
  if (status === 'workflow') return 'needs your decision';
  if (status === 'terminated') return 'cancelled';
  return status;
}

@Component({
  selector: 'app-test-tab',
  standalone: true,
  imports: [ConfirmDialogComponent, RunTraceComponent, RecordPickerComponent, WorkflowTaskCardComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './test-tab.html',
  // inspector.css: the ⓘ and its help card, as in the node details.
  styleUrls: ['../bp-common.css', './inspector.css', './test-tab.css'],
})
export class TestTabComponent {
  private readonly api = inject(ProcessService);
  private readonly issuesApi = inject(IssueService);

  readonly caseId = input.required<string>();
  /** The DEPLOYED version's impacted object type: that is what a test runs. */
  readonly bindingType = input.required<string>();
  /** The revision SCO runs; null when the process was never deployed. */
  readonly currentRev = input<number | null>(null);
  readonly state = input<ProcessState>('draft');
  /** Unsaved edits in the editor (they are not what a test runs). */
  readonly dirty = input(false);

  readonly levels = LEVELS;
  readonly levelLabel = levelLabel;
  readonly statusTone = statusTone;
  readonly analysisStatusLabel = analysisStatusLabel;
  /** Sending a choice on a workflow task, and why the last one failed. */
  readonly deciding = signal(false);
  readonly decideError = signal<string | null>(null);
  /** Test issues whose run waits for the user's decision (the tab label shows the count). */
  readonly waitingCount = computed(() => this.issues().filter((i) => i.analysis?.status === 'workflow').length);
  readonly waiting = output<number>();
  private readonly reportWaiting = effect(() => this.waiting.emit(this.waitingCount()));
  readonly formatTime = formatTime;
  /** Human decision nodes are offered here (WORKFLOW_ENABLED): the help mentions deciding in Test only then. */
  readonly workflowEnabled = isWorkflowEnabled();
  readonly isClosed = isClosed;
  readonly issueStatusLabel = issueStatusLabel;
  readonly closedRunHint = CLOSED_RUN_HINT;

  readonly deployed = computed(() => this.currentRev() !== null && this.state() !== 'deleted');
  /** SCO has the deployed version, so a test can run on it. */
  readonly inSco = computed(() => this.deployed() && this.state() !== 'missing');
  /** Why the draft on the canvas is not what runs. */
  readonly notRunning = computed(() => {
    if (!this.deployed()) return null;
    if (!this.inSco()) return `SCO no longer has v${this.currentRev()}, so tests cannot run. Update deploys it again.`;
    if (this.dirty()) return `Unsaved changes are not tested: SCO runs v${this.currentRev()}.`;
    if (this.state() === 'modified') return `The draft differs from what is deployed: tests run v${this.currentRev()}. Deploy to test your changes.`;
    if (this.state() === 'failed') return `The last deploy failed: tests run v${this.currentRev()}, which is still in SCO.`;
    return null;
  });

  readonly issues = signal<TestIssue[]>([]);
  readonly loading = signal(false);
  readonly listError = signal<string | null>(null);

  readonly records = signal<RecordOption[]>([]);
  readonly recordsLoading = signal(false);
  readonly pageSize = RECORD_LIST_SIZE;
  /** The bound table has no records at all: there is nothing to create a test issue on. */
  readonly noRecords = signal(false);
  readonly record = signal('');
  readonly severity = signal<number>(DEFAULT_LEVEL);
  readonly urgency = signal<number>(DEFAULT_LEVEL);
  readonly description = signal('');
  readonly creating = signal(false);
  readonly createError = signal<string | null>(null);
  /** The issue just created: it is highlighted in the list until it is run. */
  readonly createdUid = signal<string | null>(null);
  readonly canCreate = computed(() => this.inSco() && !this.creating() && !this.noRecords() && !!this.record().trim());

  readonly selectedUid = signal<string | null>(null);
  readonly live = signal<LiveAnalysis | null>(null);
  readonly definition = signal<ProcessDefinition | null>(null);
  readonly liveError = signal<string | null>(null);
  readonly timedOut = signal(false);
  readonly busyUid = signal<string | null>(null);
  /** Why Run did not start, shown above the list (the analysis panel may be closed). */
  readonly runError = signal<string | null>(null);
  readonly confirmDelete = signal<TestIssue | null>(null);

  private poller: AnalysisPoller | null = null;
  private definitionRev: number | null = null;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    const destroyRef = inject(DestroyRef);
    destroyRef.onDestroy(() => {
      this.poller?.stop();
      if (this.searchTimer) clearTimeout(this.searchTimer);
    });
    // New analyses, finished runs and other changes show up without a Refresh button.
    autoRefresh(destroyRef, () => this.loadIssues(this.caseId(), true));
    effect(() => {
      const id = this.caseId();
      const type = this.bindingType();
      untracked(() => {
        this.select(null);
        void this.loadIssues(id);
        void this.loadRecords(type, '', true);
      });
    });
  }

  /** `quiet`: a background refresh, which shows no loading state. */
  async loadIssues(id = this.caseId(), quiet = false): Promise<void> {
    if (!quiet) this.loading.set(true);
    try {
      const res = await firstValueFrom(this.api.testIssues(id));
      if (id !== this.caseId()) return;
      this.issues.set(res.issues);
      this.listError.set(null);
    } catch (err) {
      this.listError.set(errorMessage(err, 'Could not load the test issues.'));
    } finally {
      if (!quiet) this.loading.set(false);
    }
  }

  private async loadRecords(type: string, search: string, setDefault: boolean): Promise<void> {
    if (!type) return;
    this.recordsLoading.set(true);
    try {
      const page = await firstValueFrom(this.api.records(type, search, RECORD_LIST_SIZE));
      this.records.set(page.records);
      if (!search) this.noRecords.set(page.records.length === 0);
      if (setDefault && !this.record()) this.record.set(page.defaultRecord ?? page.records[0]?.uid ?? '');
    } catch (err) {
      this.createError.set(errorMessage(err, `Could not load ${type} records.`));
    } finally {
      this.recordsLoading.set(false);
    }
  }

  /** The picker's text changed (or it opened): search SCO for matching records. */
  onRecordSearch(text: string): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => void this.loadRecords(this.bindingType(), text, false), SEARCH_DEBOUNCE_MS);
  }

  async create(): Promise<void> {
    if (!this.canCreate()) return;
    const record = this.record().trim();
    this.creating.set(true);
    this.createError.set(null);
    try {
      const description = this.description().trim();
      const res = await firstValueFrom(
        this.api.createTestIssue(this.caseId(), {
          record,
          severity: this.severity(),
          urgency: this.urgency(),
          ...(description ? { description } : {}),
        }),
      );
      // Created, not run: Run in the list starts its analysis.
      await this.loadIssues();
      this.createdUid.set(res.uid);
    } catch (err) {
      this.createError.set(errorMessage(err, 'Could not create the test issue.'));
    } finally {
      this.creating.set(false);
    }
  }

  async rerun(issue: TestIssue): Promise<void> {
    if (isClosed(issue)) return;
    this.busyUid.set(issue.uid);
    this.createdUid.set(null);
    this.runError.set(null);
    try {
      await firstValueFrom(this.api.rerunTestIssue(this.caseId(), issue.uid));
      this.select(issue.uid);
      await this.loadIssues();
    } catch (err) {
      this.runError.set(errorMessage(err, `Could not run ${issue.uid}.`));
    } finally {
      this.busyUid.set(null);
    }
  }

  async remove(issue: TestIssue): Promise<void> {
    this.confirmDelete.set(null);
    this.busyUid.set(issue.uid);
    try {
      await firstValueFrom(this.api.deleteTestIssue(this.caseId(), issue.uid));
      if (this.selectedUid() === issue.uid) this.select(null);
      this.issues.update((list) => list.filter((i) => i.uid !== issue.uid));
    } catch (err) {
      this.listError.set(errorMessage(err, `Could not delete ${issue.uid}.`));
    } finally {
      this.busyUid.set(null);
    }
  }

  /** Choose an option on the task the issue's run waits on; the run then continues live. */
  async decide(issue: TestIssue, option: string): Promise<void> {
    this.deciding.set(true);
    this.decideError.set(null);
    try {
      await firstValueFrom(this.api.decideTestIssue(this.caseId(), issue.uid, option));
      // A fresh poll budget for the rest of the run.
      this.select(issue.uid);
      await this.loadIssues();
    } catch (err) {
      this.decideError.set(errorMessage(err, `Could not send your choice for ${issue.uid}.`));
    } finally {
      this.deciding.set(false);
    }
  }

  /** Enter / Space on the row itself (not on its Run or Delete button) toggles it, like a click. */
  rowKey(event: KeyboardEvent, uid: string): void {
    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    this.toggle(uid);
  }

  /** A click on the row: show its analysis under it; a click again hides it. */
  toggle(uid: string): void {
    this.select(this.selectedUid() === uid ? null : uid);
  }

  /** Show one issue's analysis, polling until it finishes (null clears the panel). */
  select(uid: string | null): void {
    this.poller?.stop();
    this.poller = null;
    if (uid !== this.selectedUid()) this.decideError.set(null);
    this.selectedUid.set(uid);
    this.live.set(null);
    this.liveError.set(null);
    this.timedOut.set(false);
    if (!uid) return;
    this.poller = new AnalysisPoller(
      () => this.issuesApi.live(uid).pipe(map((r) => r.live)),
      {
        onLive: (live) => {
          if (this.selectedUid() !== uid) return;
          this.live.set(live);
          this.liveError.set(null);
          void this.loadDefinition(live.revision?.rev ?? null);
        },
        onError: (err) => this.selectedUid() === uid && this.liveError.set(errorMessage(err, 'Could not read the analysis.')),
        onTerminal: () => void this.loadIssues(),
        onTimedOut: () => this.timedOut.set(true),
      },
    );
    this.poller.start();
  }

  /** The tree of the revision that ran, for the trace's mini tree (fetched once per revision). */
  private async loadDefinition(rev: number | null): Promise<void> {
    if (rev === null || rev === this.definitionRev) return;
    this.definitionRev = rev;
    try {
      const res = await firstValueFrom(this.api.revision(this.caseId(), rev));
      if (this.definitionRev === rev) this.definition.set(res.revision.definition);
    } catch {
      this.definition.set(null);
    }
  }
}

