import { SAMPLE_ITEM_NAME, SAMPLE_KEY, type BuiltInKey } from './process-intro.content';
import { scoOffsetMinutes } from './sco-time';
import { NoOrphansDirective } from '../shared/no-orphans';
import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, inject, signal, viewChild } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { WorkbenchBridgeService, type GuidedFormController, type SetFieldResult } from '../core/workbench-bridge.service';
import { ProcessService } from '../services/process.service';
import type { ProcessSummary } from '../services/process.models';
import { ProcessEditorComponent } from './editor/process-editor';
import { applyGuidedField } from './guided-fields';
import { errorMessage } from './process-errors';
import { ProcessIntroComponent } from './process-intro';
import { listSnapshot } from './process-snapshot';
import { stateBadge, type Badge } from './process-state';

/** Case ids are numeric; anything else in a `?item=` token is rejected unread. */
const CASE_ID_PATTERN = /^[0-9]{1,12}$/;

/** What is on screen: the list, or one case (`id: null` = a new, unsaved one). */
interface OpenCase {
  key: number;
  id: string | null;
}

/**
 * Business Processes — the no-code issue-analysis processes (design §15.4), laid
 * out like the Cube and KPI pages: a collapsible list of every process on the
 * left; on the right the decision-tree editor of the open one, or the intro
 * while none is open.
 */
@Component({
  selector: 'app-business-process',
  standalone: true,
  imports: [ProcessEditorComponent, ProcessIntroComponent, NoOrphansDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './business-process.html',
  styleUrls: ['./bp-common.css', './business-process.css'],
})
export class BusinessProcessComponent implements OnInit, OnDestroy {
  private readonly api = inject(ProcessService);
  private readonly bridge = inject(WorkbenchBridgeService);

  readonly processes = signal<ProcessSummary[]>([]);
  readonly loading = signal(false);
  readonly listError = signal<string | null>(null);
  readonly open = signal<OpenCase | null>(null);
  /** Single-element list so the editor is re-created per case (`track key`). */
  readonly openList = computed(() => {
    const o = this.open();
    return o ? [o] : [];
  });

  readonly listCollapsed = signal(false);
  readonly addingSample = signal(false);
  readonly sampleError = signal<string | null>(null);

  private readonly editor = viewChild(ProcessEditorComponent);
  /** The highlighted row: the open case — a new one once its first save gave it an id. */
  readonly activeId = computed(() => this.editor()?.store.caseId() ?? this.open()?.id ?? null);
  private nextKey = 1;
  private listLoad: Promise<void> = Promise.resolve();

  private readonly guidedController: GuidedFormController = {
    feature: 'business-process',
    openNewForm: () => this.whenFree(() => this.openNew()),
    setField: (path, value) => this.setField(path, value),
    // Show the user the node or branch the assistant is talking about: select it on the canvas.
    highlight: (target) => this.highlight(target),
    snapshot: () => this.editor()?.snapshot() ?? listSnapshot(this.processes(), this.loading(), this.listError()),
    whenListReady: () => this.listLoad,
    openEntity: (name) => this.openByName(name),
    // A new process gets its id on first save; read it from the editor so the URL follows.
    currentItem: () => this.editor()?.store.caseId() ?? this.open()?.id ?? null,
    restoreItem: (token) => this.restore(token),
    hasUnsavedEdits: () => this.editor()?.store.dirty() ?? false,
    resolveUnsaved: (d) => this.resolveUnsaved(d),
    canLeave: (proceed) => {
      const ed = this.editor();
      if (!ed?.store.dirty()) return true;
      ed.requestLeave(proceed);
      return false;
    },
  };

  ngOnInit(): void {
    this.bridge.register(this.guidedController);
    this.listLoad = this.loadList();
    void this.loadScoClock();
  }

  /** SCO's offset from UTC, so every time on the page reads in SCO time (sco-time.ts). */
  private async loadScoClock(): Promise<void> {
    try {
      const { offsetMinutes } = await firstValueFrom(this.api.scoNow());
      if (typeof offsetMinutes === 'number') scoOffsetMinutes.set(offsetMinutes);
    } catch {
      // SCO unreachable: the Workbench's times stay in this browser's time.
    }
  }

  ngOnDestroy(): void {
    this.bridge.unregister(this.guidedController);
  }

  async loadList(): Promise<void> {
    this.loading.set(true);
    this.listError.set(null);
    try {
      const res = await firstValueFrom(this.api.list());
      this.processes.set(res.processes);
    } catch (err) {
      this.listError.set(errorMessage(err, 'Could not load the business processes.'));
    } finally {
      this.loading.set(false);
    }
  }

  refreshList(): void {
    this.listLoad = this.loadList();
  }

  toggleList(): void {
    this.listCollapsed.update((c) => !c);
  }

  badge(p: ProcessSummary): Badge {
    return stateBadge(p);
  }

  /** "+" in the list header: a new process, once the open one's unsaved edits are resolved. */
  attemptNew(): void {
    this.whenFree(() => this.openNew());
  }

  /** A list row: open that process (the open one's unsaved edits are resolved first). */
  attemptOpen(id: string): void {
    if (this.activeId() === id) return;
    this.whenFree(() => this.openCase(id));
  }

  /** Empty list: add the sample process (created on first start; this brings it back) and open it. */
  async addSample(): Promise<void> {
    this.addingSample.set(true);
    this.sampleError.set(null);
    try {
      const res = await firstValueFrom(this.api.createSample());
      await (this.listLoad = this.loadList());
      this.openCase(res.process.id);
    } catch (err) {
      this.sampleError.set(errorMessage(err, 'Could not add the sample process.'));
    } finally {
      this.addingSample.set(false);
    }
  }

  /** The intro example being opened. */
  readonly openingExample = signal<BuiltInKey | null>(null);

  /**
   * An intro example's read-only business process: created the first time, then opened.
   * The sample is opened from the list when it is there (every Workbench starts with it),
   * and added back when it was deleted.
   */
  async openExample(key: BuiltInKey): Promise<void> {
    this.openingExample.set(key);
    this.sampleError.set(null);
    try {
      const id = key === SAMPLE_KEY ? await this.sampleId() : (await firstValueFrom(this.api.openExample(key))).process.id;
      await (this.listLoad = this.loadList());
      this.openCase(id);
    } catch (err) {
      this.sampleError.set(errorMessage(err, 'Could not open the example.'));
    } finally {
      this.openingExample.set(null);
    }
  }

  /** The sample's id: the one in the list, else a newly added one. */
  private async sampleId(): Promise<string> {
    await this.listLoad;
    const listed = this.processes().find((p) => p.itemName === SAMPLE_ITEM_NAME);
    return listed ? listed.id : (await firstValueFrom(this.api.createSample())).process.id;
  }

  openNew(): void {
    this.open.set({ key: this.nextKey++, id: null });
  }

  openCase(id: string): void {
    this.open.set({ key: this.nextKey++, id });
  }

  closeEditor(): void {
    this.open.set(null);
    this.refreshList();
  }

  /** Run a navigation now, or after the open editor's unsaved edits are resolved. */
  private whenFree(go: () => void): void {
    const ed = this.editor();
    if (ed) ed.requestLeave(go);
    else go();
  }

  private highlight(target: string): void {
    const ed = this.editor();
    if (!ed) return;
    const t = (target ?? '').trim();
    const node = /^(?:nodes\.)?(n[1-9][0-9]*)(?:\..*)?$/.exec(t);
    const edge = /^edges\.([^.]+)(?:\..*)?$/.exec(t);
    const d = ed.store.draft();
    if (node && d.nodes.some((n) => n.id === node[1])) ed.store.select({ kind: 'node', id: node[1]! });
    else if (edge && d.edges.some((e) => e.id === edge[1])) ed.store.select({ kind: 'edge', id: edge[1]! });
  }

  private setField(path: string, value: unknown): SetFieldResult {
    const ed = this.editor();
    if (!ed) return { applied: false, detail: 'Open a process (or start a new one) before setting its fields.' };
    return applyGuidedField(ed.store, path, value);
  }

  private async openByName(name: string): Promise<SetFieldResult> {
    const wanted = (name ?? '').trim().toLowerCase();
    if (!wanted) return { applied: false, detail: 'A process item name is required.' };
    await this.listLoad;
    const hit = this.processes().find((p) => p.itemName.toLowerCase() === wanted);
    if (!hit) return { applied: false, detail: `No business process is named "${name.trim()}".` };
    if (this.editor()?.store.dirty()) {
      return { applied: false, detail: 'The open process has unsaved changes. Save or discard them first.' };
    }
    this.openCase(hit.id);
    return { applied: true, detail: `Opened ${hit.itemName}.` };
  }

  private async restore(token: string): Promise<boolean> {
    const id = token.trim();
    if (!CASE_ID_PATTERN.test(id)) return false;
    try {
      await firstValueFrom(this.api.get(id));
    } catch {
      return false;
    }
    this.openCase(id);
    return true;
  }

  private async resolveUnsaved(disposition: 'save' | 'discard'): Promise<SetFieldResult> {
    const ed = this.editor();
    if (!ed?.store.dirty()) return { applied: true };
    if (disposition === 'discard') {
      ed.store.discard();
      return { applied: true };
    }
    const ok = await ed.save();
    return ok ? { applied: true } : { applied: false, detail: ed.store.error() ?? 'The process could not be saved.' };
  }
}
