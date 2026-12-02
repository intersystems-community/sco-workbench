/**
 * State of the one process open in the editor: the server's case, the user's
 * editable draft of its definition, live validation, the canvas selection and
 * the per-node design-time operations (generate / preview / confirm / rename).
 *
 * Provided per editor component. Every update replaces a signal's value with a
 * new object; nothing held here is mutated in place.
 */
import { BUILT_IN_HINT } from '../process-state';
import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, catchError, debounceTime, firstValueFrom, map, of, switchMap, tap } from 'rxjs';
import { ProcessService } from '../../services/process.service';
import type {
  NodeParameter,
  ConfirmRequestBody,
  DefinitionInput,
  GenerateRequestBody,
  GenerateResult,
  LogicPatchBody,
  PreviewRequestBody,
  PreviewResult,
  ProcessCase,
  ProcessDefinition,
  ValidationReport,
} from '../../services/process.models';
import { errorDetail, errorMessage, errorStatus } from '../process-errors';
import { findNode, newDefinition, type TreeEdit } from '../tree-ops';

export const VALIDATE_DEBOUNCE_MS = 300;

export type Selection = { kind: 'node'; id: string } | { kind: 'edge'; id: string };
export type OpResult<T> = { ok: true; value: T } | { ok: false; error: string };

export const CONFLICT_MESSAGE =
  'This process was changed in another tab or by the Workbench Bot. Reload to get the latest version; your unsaved edits here will be lost.';

/** The editable part of a server definition. */
export function toInput(def: ProcessDefinition): DefinitionInput {
  return {
    itemName: def.itemName,
    description: def.description ?? '',
    binding: { ...def.binding },
    poolSize: def.poolSize,
    sqlGenerator: def.sqlGenerator,
    nodes: def.nodes.map((n) => ({ ...n })),
    edges: def.edges.map((e) => ({ ...e })),
    nextNodeSeq: def.nextNodeSeq,
    ...(def.layout ? { layout: { ...def.layout } } : {}),
    updatedAt: def.updatedAt,
  };
}

function comparable(d: DefinitionInput): string {
  return JSON.stringify({
    itemName: d.itemName,
    description: d.description ?? '',
    impactedObjectType: d.binding.impactedObjectType,
    kpiName: d.binding.kpiName ?? '',
    poolSize: d.poolSize,
    sqlGenerator: d.sqlGenerator,
    nodes: d.nodes,
    edges: d.edges,
    nextNodeSeq: d.nextNodeSeq,
  });
}

/** Same content, ignoring layout and the concurrency stamp. */
export function sameDefinition(a: DefinitionInput, b: DefinitionInput): boolean {
  return comparable(a) === comparable(b);
}

@Injectable()
export class ProcessEditorStore {
  private readonly api = inject(ProcessService);

  readonly caseData = signal<ProcessCase | null>(null);
  readonly draft = signal<DefinitionInput>(newDefinition());
  /** The definition as last read from / saved to the server. */
  private readonly baseline = signal<DefinitionInput>(this.draft());

  readonly validation = signal<ValidationReport | null>(null);
  readonly validationError = signal<string | null>(null);
  readonly validating = signal(false);

  readonly selection = signal<Selection | null>(null);
  /** A link in the details asked the editor to open its Test tab (a counter, so each ask counts). */
  readonly testTabRequest = signal(0);
  /** The edge the last preview took, highlighted on the canvas. */
  readonly highlightEdge = signal<string | null>(null);
  readonly previews = signal<Record<string, PreviewResult>>({});

  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly error = signal<string | null>(null);
  readonly conflict = signal(false);

  readonly caseId = computed(() => this.caseData()?.id ?? null);

  /** The parameters each node's SQL may use, per saved version of the case and its tested SQL. */
  private readonly parameterCache = new Map<string, Promise<NodeParameter[] | null>>();

  /** The parameters `nodeId`'s SQL may use, with where each value comes from; null when they cannot be read. */
  nodeParameters(nodeId: string): Promise<NodeParameter[] | null> {
    const pc = this.caseData();
    if (!pc) return Promise.resolve(null);
    const tested = Object.values(pc.nodeLogic).map((l) => `${l.nodeId}@${l.confirmedAt}`).join(',');
    const key = `${pc.id}|${nodeId}|${pc.definition.updatedAt ?? ''}|${tested}`;
    let found = this.parameterCache.get(key);
    if (!found) {
      found = Promise.resolve()
        .then(() => firstValueFrom(this.api.nodeParameters(pc.id, nodeId)))
        .then(
          (r) => r.parameters,
          () => {
            this.parameterCache.delete(key); // asked again next time
            return null;
          },
        );
      this.parameterCache.set(key, found);
    }
    return found;
  }
  readonly isNew = computed(() => this.caseData() === null);
  readonly everDeployed = computed(() => this.caseData()?.everDeployed ?? false);
  /** The shipped sample: its design never changes (Duplicate makes a copy to change). */
  readonly readOnly = computed(() => !!this.caseData()?.builtIn);
  readonly dirty = computed(() => !sameDefinition(this.draft(), this.baseline()));

  private readonly validateRequests = new Subject<DefinitionInput>();

  constructor() {
    this.validateRequests
      .pipe(
        debounceTime(VALIDATE_DEBOUNCE_MS),
        tap(() => this.validating.set(true)),
        switchMap((def) =>
          this.api.validate(def, this.caseId()).pipe(
            map((res) => ({ ok: true as const, report: res.validation })),
            catchError((err: unknown) => of({ ok: false as const, error: errorMessage(err, 'Could not check the tree.') })),
          ),
        ),
        takeUntilDestroyed(inject(DestroyRef)),
      )
      .subscribe((res) => {
        this.validating.set(false);
        if (res.ok) {
          this.validation.set(res.report);
          this.validationError.set(null);
        } else {
          this.validationError.set(res.error);
        }
      });
  }

  // ── Lifecycle ───────────────────────────────────────────────────────

  startNew(): void {
    const def = newDefinition();
    this.caseData.set(null);
    this.baseline.set(def);
    this.draft.set(def);
    this.validation.set(null);
    this.resetTransient();
    this.selection.set({ kind: 'node', id: 'n1' });
  }

  async load(id: string): Promise<boolean> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const res = await firstValueFrom(this.api.get(id));
      this.applyCase(res.process, 'replace');
      this.resetTransient();
      return true;
    } catch (err) {
      this.error.set(errorMessage(err, 'Could not open the process.'));
      return false;
    } finally {
      this.loading.set(false);
    }
  }

  /** Re-read the case. `replace` drops local edits (after a conflict); `merge` keeps them. */
  async reload(mode: 'replace' | 'merge' = 'merge'): Promise<boolean> {
    const id = this.caseId();
    if (!id) return false;
    try {
      const res = await firstValueFrom(this.api.get(id));
      this.applyCase(res.process, mode);
      if (mode === 'replace') this.error.set(null);
      return true;
    } catch (err) {
      this.error.set(errorMessage(err, 'Could not reload the process.'));
      return false;
    }
  }

  /**
   * Take a case from the server. When merging while the user has edits, the
   * edits survive; the concurrency stamp only advances if the server's tree is
   * still the one those edits started from — otherwise the next save gets a 409
   * and the user is told, rather than silently overwriting the other change.
   */
  applyCase(pc: ProcessCase, mode: 'replace' | 'merge'): void {
    const next = toInput(pc.definition);
    const keepEdits = mode === 'merge' && this.dirty();
    const sameBase = sameDefinition(this.baseline(), next);
    this.caseData.set(pc);
    if (!keepEdits) {
      this.baseline.set(next);
      this.draft.set(next);
      this.validation.set(pc.validation);
      this.conflict.set(false);
    } else if (sameBase) {
      this.baseline.set(next);
      this.draft.set({ ...this.draft(), updatedAt: next.updatedAt });
    }
    this.dropStaleSelection();
  }

  private resetTransient(): void {
    this.selection.set(null);
    this.highlightEdge.set(null);
    this.previews.set({});
    this.error.set(null);
    this.conflict.set(false);
    this.validationError.set(null);
  }

  private dropStaleSelection(): void {
    const sel = this.selection();
    if (!sel) return;
    const d = this.draft();
    const exists = sel.kind === 'node' ? !!findNode(d, sel.id) : d.edges.some((e) => e.id === sel.id);
    if (!exists) this.selection.set(null);
  }

  // ── Editing ─────────────────────────────────────────────────────────

  /** Apply a tree edit. Returns the refusal message, or null when applied. */
  edit(op: (d: DefinitionInput) => TreeEdit): string | null {
    if (this.readOnly()) return BUILT_IN_HINT;
    const res = op(this.draft());
    if (!res.ok) return res.error;
    this.setDraft(res.tree);
    return null;
  }

  /** Patch process settings (item name, binding, pool size, generator, description). */
  patchSettings(patch: Partial<Pick<DefinitionInput, 'itemName' | 'description' | 'binding' | 'poolSize' | 'sqlGenerator'>>): void {
    if (this.readOnly()) return;
    this.setDraft({ ...this.draft(), ...patch });
  }

  private setDraft(next: DefinitionInput): void {
    this.draft.set(next);
    this.dropStaleSelection();
    this.highlightEdge.set(null);
    this.scheduleValidate();
  }

  /** Open the editor's Test tab (from a link in the node details). */
  showTest(): void {
    this.testTabRequest.update((n) => n + 1);
  }

  select(sel: Selection | null): void {
    const prev = this.selection();
    if (prev?.kind === sel?.kind && prev?.id === sel?.id) return;
    this.selection.set(sel);
    const preview = sel?.kind === 'node' ? this.previews()[sel.id] : undefined;
    this.highlightEdge.set(preview?.edge?.edgeId ?? null);
  }

  scheduleValidate(): void {
    this.validateRequests.next(this.draft());
  }

  // ── Save ────────────────────────────────────────────────────────────

  async save(): Promise<boolean> {
    const snapshot = this.draft();
    const pc = this.caseData();
    this.saving.set(true);
    this.error.set(null);
    try {
      const { updatedAt, ...body } = snapshot;
      const res = pc
        ? await firstValueFrom(this.api.update(pc.id, { ...body, updatedAt: updatedAt ?? pc.definition.updatedAt }))
        : await firstValueFrom(this.api.create(body));
      const next = toInput(res.process.definition);
      this.caseData.set(res.process);
      this.baseline.set(next);
      // Edits typed while the save was in flight are kept on top of the saved version.
      this.draft.set(this.draft() === snapshot ? next : { ...this.draft(), updatedAt: next.updatedAt });
      this.validation.set(res.process.validation);
      this.conflict.set(false);
      return true;
    } catch (err) {
      // A stale save carries the current updatedAt; another 409 (a name that is
      // already taken) is an ordinary error the user fixes here.
      if (errorStatus(err) === 409 && errorDetail<string>(err, 'updatedAt') !== null) {
        this.conflict.set(true);
        this.error.set(CONFLICT_MESSAGE);
      } else {
        this.error.set(errorMessage(err, 'Could not save the process.'));
      }
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  /** Throw away local edits. */
  discard(): void {
    this.draft.set(this.baseline());
    this.dropStaleSelection();
    this.validation.set(this.caseData()?.validation ?? null);
  }

  // ── Per-node design time ────────────────────────────────────────────

  private async run<T>(fallback: string, call: (id: string) => Promise<T>): Promise<OpResult<T>> {
    const id = this.caseId();
    if (!id) return { ok: false, error: 'Save the process first.' };
    try {
      return { ok: true, value: await call(id) };
    } catch (err) {
      if (errorStatus(err) === 409) this.conflict.set(true);
      return { ok: false, error: errorMessage(err, fallback) };
    }
  }

  private notePreview(nodeId: string, preview: PreviewResult | undefined): void {
    if (!preview) return;
    this.previews.set({ ...this.previews(), [nodeId]: preview });
    const sel = this.selection();
    if (sel?.kind === 'node' && sel.id === nodeId) this.highlightEdge.set(preview.edge?.edgeId ?? null);
  }

  async generate(nodeId: string, body: GenerateRequestBody): Promise<OpResult<GenerateResult>> {
    const res = await this.run('Could not generate the SQL.', (id) => firstValueFrom(this.api.generate(id, nodeId, body)));
    if (res.ok) {
      this.notePreview(nodeId, res.value.preview);
      await this.reload('merge');
    }
    return res;
  }

  async preview(nodeId: string, body: PreviewRequestBody): Promise<OpResult<PreviewResult>> {
    const res = await this.run('Could not run the preview.', (id) =>
      firstValueFrom(this.api.preview(id, nodeId, body)).then((r) => r.preview),
    );
    if (res.ok) this.notePreview(nodeId, res.value);
    return res;
  }

  async confirm(nodeId: string, body: ConfirmRequestBody): Promise<OpResult<ProcessCase>> {
    return this.applying('Could not confirm the node.', (id) => firstValueFrom(this.api.confirm(id, nodeId, body)));
  }

  async patchLogic(nodeId: string, body: LogicPatchBody): Promise<OpResult<ProcessCase>> {
    return this.applying('Could not rename the result variable.', (id) => firstValueFrom(this.api.patchLogic(id, nodeId, body)));
  }

  /** Switch the editor to a deployed version: it replaces the draft (unsaved edits included). */
  async restoreVersion(rev: number): Promise<OpResult<ProcessCase>> {
    const res = await this.run('Could not switch to that version.', (id) =>
      firstValueFrom(this.api.restoreVersion(id, rev, this.caseData()?.definition.updatedAt)),
    );
    if (!res.ok) return res;
    this.applyCase(res.value.process, 'replace');
    return { ok: true, value: res.value.process };
  }

  async setEvidence(nodeId: string, sql: string | null): Promise<OpResult<ProcessCase>> {
    return this.applying(sql === null ? 'Could not reset the evidence SQL.' : 'Could not save the evidence SQL.', (id) =>
      firstValueFrom(this.api.setEvidence(id, nodeId, sql)),
    );
  }

  async setAnswers(nodeId: string, answers: string[] | null): Promise<OpResult<ProcessCase>> {
    return this.applying(answers === null ? 'Could not reset the SQL.' : 'Could not save the SQL.', (id) => firstValueFrom(this.api.setAnswers(id, nodeId, answers)));
  }

  async deleteLogic(nodeId: string): Promise<OpResult<ProcessCase>> {
    return this.applying('Could not clear the node logic.', (id) => firstValueFrom(this.api.deleteLogic(id, nodeId)));
  }

  private async applying(fallback: string, call: (id: string) => Promise<{ process: ProcessCase }>): Promise<OpResult<ProcessCase>> {
    const res = await this.run(fallback, call);
    if (!res.ok) return res;
    this.applyCase(res.value.process, 'merge');
    return { ok: true, value: res.value.process };
  }
}
