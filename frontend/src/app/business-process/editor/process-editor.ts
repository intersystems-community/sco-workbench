/**
 * The editor for one process: toolbar (Save · Create/Update · Duplicate ·
 * Delete; the tree is checked automatically after every edit), the Design tab (canvas + inspector), the
 * Test tab (playground issues run by the deployed revision), the Runs tab, the
 * plan dialog, and the hand-off to the assistant when nodes still need
 * resolving. Reloads the case when the assistant reports on it.
 */
import { WithNodeNamesPipe } from '../node-name';
import { POLL_AWAITING_MS } from '../../shared/run-trace/analysis-poller';
import { ChangeDetectionStrategy, Component, HostListener, OnInit, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize, firstValueFrom } from 'rxjs';
import { WorkbenchBridgeService } from '../../core/workbench-bridge.service';
import { ToastService } from '../../core/toast.service';
import { ConfirmDialogComponent } from '../../shared/confirm-dialog';
import { DeleteDialogComponent } from './delete-dialog';
import { ProcessService } from '../../services/process.service';
import type { DeletePlan } from '../../services/process.models';
import { NameDialogComponent } from '../name-dialog';
import { errorMessage } from '../process-errors';
import { buildProcessPrompt, processPromptDisplayText } from '../process-prompt';
import { caseSnapshot } from '../process-snapshot';
import { BUILT_IN_HINT, stateBadge, formatTime } from '../process-state';
import { setEdgeLabel } from '../tree-ops';
import { DeployFlow, type DeployOptions } from './deploy-flow';
import { NodeInspectorComponent } from './node-inspector';
import { PlanDialogComponent } from './plan-dialog';
import { ProcessEditorStore, type Selection } from './process-editor.store';
import { RunsTabComponent } from './runs-tab';
import { TestTabComponent } from './test-tab';
import { TreeCanvasComponent, type LabelEdit } from './tree-canvas';
import { INSPECTOR_KEY_STEP, INSPECTOR_MIN_WIDTH, clampInspectorWidth, defaultInspectorWidth, loadInspectorWidth, saveInspectorWidth } from './inspector-resize';

export type EditorTab = 'design' | 'test' | 'runs';

@Component({
  selector: 'app-process-editor',
  standalone: true,
  imports: [ConfirmDialogComponent, DeleteDialogComponent, NameDialogComponent, NodeInspectorComponent, PlanDialogComponent, RunsTabComponent, TestTabComponent, TreeCanvasComponent, WithNodeNamesPipe],
  providers: [ProcessEditorStore, DeployFlow],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './process-editor.html',
  styleUrls: ['../bp-common.css', './process-editor.css'],
})
export class ProcessEditorComponent implements OnInit {
  readonly store = inject(ProcessEditorStore);
  readonly builtInHint = BUILT_IN_HINT;
  readonly flow = inject(DeployFlow);
  private readonly api = inject(ProcessService);
  private readonly bridge = inject(WorkbenchBridgeService);
  private readonly toast = inject(ToastService);

  /** The case to open, or null for a new process. */
  readonly caseId = input<string | null>(null);
  readonly closed = output<void>();
  /** Something the list shows changed (saved, deployed, deleted). */
  readonly changed = output<void>();
  /** Open another case (a duplicate). */
  readonly openCase = output<string>();

  private readonly canvas = viewChild(TreeCanvasComponent);
  readonly tab = signal<EditorTab>('design');
  /** A "Test" link in the node details opens the Test tab. */
  private readonly openTestOnRequest = effect(() => {
    if (this.store.testTabRequest() > 0 && !untracked(() => this.store.isNew())) untracked(() => this.tab.set('test'));
  });

  // ── Node details column: drag to resize (inspector-resize.ts) ─────────
  readonly minInspectorWidth = INSPECTOR_MIN_WIDTH;
  readonly inspectorWidth = signal(loadInspectorWidth(typeof window === 'undefined' ? 1440 : window.innerWidth));
  private resizeStartX = 0;
  private resizeStartWidth = 0;
  private resizing = false;
  readonly confirmDelete = signal(false);
  readonly deleteBusy = signal(false);
  readonly deleteError = signal<string | null>(null);
  /** The delete dialog: what SCO would lose, read before the user confirms. */
  readonly deletePlan = signal<DeletePlan | null>(null);
  readonly deletePlanLoading = signal(false);
  readonly deleteDialogError = signal<string | null>(null);
  readonly duplicateOpen = signal(false);
  readonly duplicateBusy = signal(false);
  readonly duplicateError = signal<string | null>(null);
  /** A pending navigation waiting on the unsaved-changes dialog. */
  readonly leavePending = signal<(() => void) | null>(null);
  readonly loaded = signal(false);

  readonly caseData = this.store.caseData;
  readonly draft = this.store.draft;
  readonly badge = computed(() => {
    const pc = this.caseData();
    return pc ? stateBadge(pc) : null;
  });
  readonly title = computed(() => this.draft().itemName.trim() || (this.store.isNew() ? 'New process' : 'Untitled process'));

  // ── Version picker ──────────────────────────────────────────────────
  readonly versions = computed(() => this.caseData()?.versions ?? []);
  /** The version the draft is identical to; null for an edited draft. */
  readonly draftVersion = computed(() => (this.store.dirty() ? null : (this.caseData()?.draftVersion ?? null)));
  readonly versionPending = signal<{ rev: number; message: string } | null>(null);
  readonly formatTime = formatTime;
  /** The Test tab's count, on hover: the issues whose analysis waits for a decision ("1 issue needs your decision"). */
  waitingHint(n: number): string {
    return `${n} issue${n === 1 ? ' needs' : 's need'} your decision`;
  }

  /** A version was picked: confirm before it replaces the draft (the select shows the current one until then). */
  pickVersion(event: Event): void {
    const select = event.target as HTMLSelectElement;
    const rev = Number(select.value);
    select.value = String(this.draftVersion() ?? 'draft');
    if (!Number.isInteger(rev) || rev === this.draftVersion()) return;
    const running = this.versions().find((v) => v.current)?.rev ?? null;
    const next = Math.max(0, ...this.versions().map((v) => v.rev)) + 1;
    const lost = this.store.dirty()
      ? ' Your unsaved changes are discarded.'
      : this.draftVersion() === null
        ? ' Your edits since the last deploy are replaced.'
        : '';
    const sco =
      running === rev
        ? ` SCO already runs v${rev}.`
        : ` SCO keeps running ${running !== null ? `v${running}` : 'its current version'} until you click Update, which deploys this as v${next}.`;
    this.versionPending.set({ rev, message: `Load v${rev} into the editor? Its tree and confirmed SQL become the draft.${lost}${sco}` });
  }

  async switchVersion(rev: number): Promise<void> {
    this.versionPending.set(null);
    if (this.store.dirty()) this.store.discard();
    const res = await this.store.restoreVersion(rev);
    if (!res.ok) this.toast.error(res.error);
    else this.toast.success(`Showing v${rev}. Click Update to deploy it.`);
  }
  /** Duplicate (the toolbar, or the built-in sample's note): ask for the new name. */
  openDuplicate(): void {
    this.duplicateError.set(null);
    this.duplicateOpen.set(true);
  }

  /** A built-in with no tested SQL: one of the intro's example trees (its banner says how to try it). */
  readonly exampleWithoutSql = computed(() => this.store.readOnly() && Object.keys(this.caseData()?.nodeLogic ?? {}).length === 0);
  readonly deployLabel = computed(() => (this.store.everDeployed() ? 'Update' : 'Create'));
  /** The Create / Update button's hint: what it does in SCO. */
  readonly deployHint = computed(() =>
    this.store.everDeployed() ? 'Update: review the plan, then deploy the changes to SCO' : 'Create: review the plan, then deploy the process to SCO',
  );
  readonly errorCount = computed(() => this.store.validation()?.issues.filter((i) => i.severity === 'error').length ?? 0);
  readonly warningCount = computed(() => this.store.validation()?.issues.filter((i) => i.severity === 'warning').length ?? 0);
  readonly nodeTexts = computed(() => Object.fromEntries(this.draft().nodes.map((n) => [n.id, n.text])));
  readonly deploying = computed(() => this.caseData()?.state === 'deploying');
  /**
   * How many issues wait for a decision, as last seen: from the Test tab's own list while it is
   * open, else polled (waitingPoll); before either, the loaded case's. On any tab, up to date.
   */
  readonly liveWaiting = signal<number | null>(null);
  readonly waitingDecisions = computed(() => this.liveWaiting() ?? this.caseData()?.waitingDecisions ?? 0);
  /** A deployed process whose runs can wait for a person: it has a Workflow node, or issues already wait. */
  private readonly canWait = computed(
    () => this.store.everDeployed() && (this.draft().nodes.some((n) => n.kind === 'workflow') || (this.caseData()?.waitingDecisions ?? 0) > 0),
  );
  /** Off the Test tab, the count is polled as often as a waiting run is (the Test tab refreshes its own). */
  private readonly waitingPoll = effect((onCleanup) => {
    const id = this.store.caseId();
    if (!id || this.tab() === 'test' || !this.canWait()) return;
    let inFlight = false;
    const timer = setInterval(() => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      this.api
        .waitingDecisions(id)
        .pipe(finalize(() => (inFlight = false)))
        .subscribe({ next: ({ count }) => this.liveWaiting.set(count), error: () => undefined });
    }, POLL_AWAITING_MS);
    onCleanup(() => clearInterval(timer));
  });
  /** Another process: forget the last count. */
  private readonly resetWaiting = effect(() => {
    this.store.caseId();
    untracked(() => this.liveWaiting.set(null));
  });

  constructor() {
    this.bridge.statusReports$.pipe(takeUntilDestroyed()).subscribe((report) => {
      if (report.id !== this.store.caseId()) return;
      void this.store.reload('merge').then(() => this.changed.emit());
      if (!report.detail) return;
      if (report.ok) this.toast.success(report.detail);
      else this.toast.error(report.detail);
    });
  }

  async ngOnInit(): Promise<void> {
    const id = this.caseId();
    if (id) await this.store.load(id);
    else this.store.startNew();
    this.loaded.set(true);
    this.store.scheduleValidate();
  }

  // ── Canvas ──────────────────────────────────────────────────────────

  onSelect(sel: Selection | null): void {
    this.store.select(sel);
  }

  onLabel(edit: LabelEdit): void {
    this.store.edit((d) => setEdgeLabel(d, edit.edgeId, edit.label));
  }

  // ── Toolbar ─────────────────────────────────────────────────────────

  async save(): Promise<boolean> {
    const wasNew = this.store.isNew();
    const ok = await this.store.save();
    if (ok) {
      this.toast.success(wasNew ? 'Process created as a draft.' : 'Process saved.');
      this.changed.emit();
    }
    return ok;
  }

  async reloadAfterConflict(): Promise<void> {
    await this.store.reload('replace');
  }

  async startDeploy(): Promise<void> {
    const ok = await this.flow.start();
    if (!ok && !this.flow.open() && this.store.error()) this.toast.error(this.store.error()!);
    this.changed.emit();
  }

  async deploy(opts: DeployOptions): Promise<void> {
    const ok = await this.flow.deploy(opts);
    if (ok) this.toast.success(`Deployed ${this.draft().itemName} v${this.flow.result()?.rev ?? ''}.`);
    this.changed.emit();
  }

  resolveWithAssistant(): void {
    const pc = this.caseData();
    const plan = this.flow.plan();
    if (!pc || !plan) return;
    this.bridge.runAgentPrompt(buildProcessPrompt(pc, plan), processPromptDisplayText(pc, plan), true);
    this.flow.close();
  }

  async duplicate(itemName: string): Promise<void> {
    const id = this.store.caseId();
    if (!id) return;
    this.duplicateBusy.set(true);
    this.duplicateError.set(null);
    try {
      const res = await firstValueFrom(this.api.duplicate(id, itemName));
      this.duplicateOpen.set(false);
      this.toast.success(`Duplicated as ${res.process.itemName}.`);
      this.changed.emit();
      this.openCase.emit(res.process.id);
    } catch (err) {
      this.duplicateError.set(errorMessage(err, 'Could not duplicate the process.'));
    } finally {
      this.duplicateBusy.set(false);
    }
  }

  /** Open the delete dialog and read from SCO what the delete would do (a new, unsaved process has nothing to read). */
  async openDelete(): Promise<void> {
    const id = this.store.caseId();
    this.deleteDialogError.set(null);
    this.deletePlan.set(id ? null : { itemName: null, blockers: [], warnings: [] });
    this.confirmDelete.set(true);
    if (!id) return;
    this.deletePlanLoading.set(true);
    try {
      this.deletePlan.set(await firstValueFrom(this.api.deletePlan(id)));
    } catch (err) {
      this.deleteDialogError.set(errorMessage(err, 'Could not read what the delete would do in SCO.'));
    } finally {
      this.deletePlanLoading.set(false);
    }
  }

  async remove(answer: { clearDependencies?: boolean }): Promise<void> {
    const id = this.store.caseId();
    if (!id) {
      this.confirmDelete.set(false);
      this.closed.emit();
      return;
    }
    this.deleteBusy.set(true);
    this.deleteError.set(null);
    this.deleteDialogError.set(null);
    try {
      const res = await firstValueFrom(this.api.delete(id, answer.clearDependencies));
      if (res.ok) {
        this.confirmDelete.set(false);
        const cleared = res.dependencies?.updated.length ? ` Cleared: ${res.dependencies.updated.join('; ')}.` : '';
        this.toast.success(`Deleted ${this.deletePlan()?.itemName ?? this.draft().itemName}.${cleared}`);
        if (res.dependencies?.errors.length) this.toast.error(`Not cleared: ${res.dependencies.errors.slice(0, 3).join('; ')}`);
        this.changed.emit();
        this.closed.emit();
      } else {
        this.deleteDialogError.set(res.error ?? 'The process could not be deleted from SCO.');
      }
    } catch (err) {
      this.deleteDialogError.set(errorMessage(err, 'Could not delete the process.'));
    } finally {
      this.deleteBusy.set(false);
    }
  }

  // ── Leaving with unsaved edits ──────────────────────────────────────

  startInspectorResize(event: PointerEvent): void {
    this.resizing = true;
    this.resizeStartX = event.clientX;
    this.resizeStartWidth = this.inspectorWidth();
    (event.target as HTMLElement).setPointerCapture?.(event.pointerId);
    (event.target as HTMLElement).classList.add('pe-resize--active');
    event.preventDefault();
  }

  onInspectorResize(event: PointerEvent): void {
    if (!this.resizing) return;
    // Dragging left (smaller clientX) widens the right-hand column.
    this.inspectorWidth.set(clampInspectorWidth(this.resizeStartWidth + this.resizeStartX - event.clientX, window.innerWidth));
  }

  endInspectorResize(event: PointerEvent): void {
    if (!this.resizing) return;
    this.resizing = false;
    (event.target as HTMLElement).releasePointerCapture?.(event.pointerId);
    (event.target as HTMLElement).classList.remove('pe-resize--active');
    saveInspectorWidth(this.inspectorWidth());
  }

  onInspectorResizeKey(event: KeyboardEvent): void {
    const step = event.key === 'ArrowLeft' ? INSPECTOR_KEY_STEP : event.key === 'ArrowRight' ? -INSPECTOR_KEY_STEP : 0;
    if (!step) return;
    event.preventDefault();
    this.inspectorWidth.set(clampInspectorWidth(this.inspectorWidth() + step, window.innerWidth));
    saveInspectorWidth(this.inspectorWidth());
  }

  resetInspectorWidth(): void {
    this.inspectorWidth.set(defaultInspectorWidth(window.innerWidth));
    saveInspectorWidth(this.inspectorWidth());
  }

  /** Keep the column inside its window-relative bounds when the window shrinks. */
  @HostListener('window:resize')
  onWindowResize(): void {
    this.inspectorWidth.set(clampInspectorWidth(this.inspectorWidth(), window.innerWidth));
  }

  /** Run `proceed` now, or after the user resolves unsaved edits. Returns true when it ran now. */
  requestLeave(proceed: () => void): boolean {
    if (!this.store.dirty()) {
      proceed();
      return true;
    }
    this.leavePending.set(proceed);
    return false;
  }

  async saveAndLeave(): Promise<void> {
    const proceed = this.leavePending();
    if (await this.save()) {
      this.leavePending.set(null);
      proceed?.();
    } else {
      this.leavePending.set(null);
    }
  }

  leaveWithoutSaving(): void {
    const proceed = this.leavePending();
    this.leavePending.set(null);
    this.store.discard();
    proceed?.();
  }

  // ── Guided assistant ────────────────────────────────────────────────

  snapshot(): Record<string, unknown> {
    const sel = this.store.selection();
    return caseSnapshot({
      pc: this.caseData(),
      draft: this.draft(),
      dirty: this.store.dirty(),
      validation: this.store.validation(),
      selectedNodeId: sel?.kind === 'node' ? sel.id : null,
      tab: this.tab(),
    });
  }
}
