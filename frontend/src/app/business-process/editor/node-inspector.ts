/**
 * Right-hand inspector: what the canvas selection is and what can be done to
 * it. Start → process settings; a node → its header — "Switch n2", for a
 * decision its status tag (its meaning shows on hover), and the structure
 * controls (kind, add branch, delete) on the same line — then sections split by a
 * light rule: the decision inspector (If / Switch) or the recommendation's text;
 * a branch → its label. Structural edits that would remove nodes ask first.
 */
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { ConfirmDialogComponent } from '../../shared/confirm-dialog';
import type { DefinitionInput, NodeKind } from '../../services/process.models';
import { LIMITS } from '../../services/process.models';
import { BUILT_IN_HINT, edgeIssues, nodeIssues, nodeStatusBadge } from '../process-state';
import {
  KIND_LABELS,
  addBranch,
  changeKind,
  deleteSubtree,
  findNode,
  kindOptions,
  optionKey,
  removeBranch,
  removedNodeIds,
  setEdgeFallback,
  setEdgeLabel,
  setNodeText,
  type TreeEdit,
} from '../tree-ops';
import { DecisionInspectorComponent } from './decision-inspector';
import { WorkflowInspectorComponent } from './workflow-inspector';
import { WORKFLOW_DOCS } from '../workflow-docs';
import { NodeNamePipe, WithNodeNamesPipe, nodeRef } from '../node-name';
import { ProcessEditorStore } from './process-editor.store';
import { ProcessSettingsComponent } from './process-settings';

interface PendingEdit {
  title: string;
  message: string;
  confirmLabel: string;
  op: (d: DefinitionInput) => TreeEdit;
  onCancel?: () => void;
}

@Component({
  selector: 'app-node-inspector',
  standalone: true,
  imports: [ConfirmDialogComponent, DecisionInspectorComponent, ProcessSettingsComponent, WorkflowInspectorComponent, NodeNamePipe, WithNodeNamesPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['../bp-common.css', './inspector.css'],
  template: `
    @if (!selection()) {
      <p class="bp-hint ni-empty">Select a node or a branch on the canvas to edit it.</p>
    } @else if (edge(); as e) {
      <div class="ni-head">
        <h3 class="ni-title" data-testid="edge-title">{{ optionOf(e.id) ? 'Option ' + optionOf(e.id) : 'Branch' }} <span class="bp-muted">{{ e.from | nodeName }} → {{ e.to | nodeName }}</span></h3>
        @if (fromKind() === 'switch' || fromKind() === 'workflow') {
          <button type="button" class="bp-icon-btn bp-icon-btn--danger" data-testid="remove-branch" [disabled]="ro()" (click)="askRemoveBranch(e.id)"
            data-tooltip-pos="below" [attr.data-tooltip]="ro() ? builtInHint : 'Remove this branch and everything below it'" aria-label="Remove branch"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg></button>
        }
        <button type="button" class="bp-icon-btn bp-icon-btn--sm ni-close" data-testid="inspector-close" (click)="close()"
          data-tooltip-pos="below" data-tooltip-align="end" data-tooltip="Close the details" aria-label="Close the details"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
      </div>
      @for (i of edgeProblems(); track i.code + i.message) {
        <p class="bp-alert" [class.bp-alert--error]="i.severity === 'error'" [class.bp-alert--warn]="i.severity === 'warning'">{{ i.message | withNodeNames }}</p>
      }
      @if (fromKind() === 'workflow') {
        <label class="bp-field">
          <span class="bp-label">Option {{ optionOf(e.id) }}</span>
          <input class="bp-input" data-testid="option-text" [value]="e.label" [disabled]="ro()" placeholder="e.g. Approve"
            (input)="apply(setLabelOp(e.id, $any($event.target).value))" />
          <span class="bp-hint">What the person sees on the task. The letter is its place in the list.</span>
        </label>
      } @else if (edgeEditable()) {
        <label class="ni-check">
          <input type="checkbox" data-testid="edge-fallback" [checked]="!!e.fallback" [disabled]="ro()" (change)="apply(setFallbackOp(e.id, $any($event.target).checked))" />
          <span><strong>Fallback branch</strong>&ngsp;<span class="bp-muted">— taken when the value matches no other branch</span></span>
        </label>
        @if (!e.fallback) {
          <div class="bp-field">
            <span class="ni-label-row">
              <label class="bp-label" for="ni-edge-label">Label</label>
              <span class="ni-tip" tabindex="0" aria-describedby="ni-label-help" data-testid="label-help">
                <svg class="ni-info" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
                <span class="ni-tip__text ni-tip__text--card ni-card" role="tooltip" id="ni-label-help" data-testid="label-help-text">
                  <span class="ni-card__title">Writing a branch label</span>
                  <span class="ni-card__sub">Numbers</span>
                  <ul class="ni-card__list">
                    <li>Compare: <code>&lt;1000</code>&ngsp;<code>&lt;=1000</code>&ngsp;<code>&gt;5000</code>&ngsp;<code>&gt;=5000</code> (also ≤ ≥)</li>
                    <li>Range, both ends included: <code>1000-5000</code>&ngsp;<code>1000 to 5000</code>&ngsp;<code>between 1000 and 5000</code></li>
                    <li>Exactly / not: <code>500</code>&ngsp;<code>=500</code>&ngsp;<code>!=500</code>&ngsp;<code>not 500</code></li>
                    <li>Several: <code>1, 2, 3</code> or <code>in 1, 2, 3</code></li>
                    <li>Written as <code>1000</code>&ngsp;<code>1,000</code>&ngsp;<code>$2,500</code>&ngsp;<code>1000.5</code>&ngsp;<code>-3</code>. A comma inside a number groups thousands.</li>
                  </ul>
                  <span class="ni-card__sub">Words</span>
                  <ul class="ni-card__list">
                    <li>The whole value must match. Case and outer spaces are ignored: <code>Late</code> matches LATE.</li>
                    <li>Several: <code>Late, Delayed</code> or <code>in Late, Delayed</code>. Not: <code>not Late</code></li>
                    <li>Any characters work: <code>Café &amp; Co / North-East</code></li>
                    <li>Use quotes when a value has a comma, starts with not, in, between, =, &lt;, &gt; or !, or is text that looks like a number: <code>"Smith, Inc"</code>&ngsp;<code>"not ready"</code>&ngsp;<code>"500"</code></li>
                    <li>A quote inside quotes is written "": <code>"say ""hi"""</code></li>
                  </ul>
                  <span class="ni-card__sub">Fallback</span>
                  <ul class="ni-card__list">
                    <li>Tick Fallback branch for "anything else". A label called Other is just a value.</li>
                    <li>A Switch's branches are all numbers or all words.</li>
                  </ul>
                </span>
              </span>
            </span>
            <input class="bp-input" id="ni-edge-label" data-testid="edge-label" [value]="e.label" [disabled]="ro()" placeholder="e.g. <1000, 1000-5000, Late, in Late, Delayed"
              (input)="apply(setLabelOp(e.id, $any($event.target).value))" />
          </div>
        }
      } @else {
        <p class="bp-hint">{{ fromKind() === 'if' ? 'An If always has a Yes and a No branch.' : 'The Start branch has no label.' }}</p>
      }
      @if (edgeMeaning()) { <p class="bp-hint">Means: <strong>{{ edgeMeaning() }}</strong></p> }
    } @else if (node(); as n) {
      <div class="ni-head">
        <h3 class="ni-title" data-testid="node-title">{{ n.id | nodeName }}</h3>
        @if (n.kind === 'workflow') {
          <span class="ni-tip" tabindex="0" aria-describedby="ni-workflow-help" data-testid="workflow-help">
            <svg class="ni-info" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
            <span class="ni-tip__text ni-tip__text--card ni-card" role="tooltip" id="ni-workflow-help" data-testid="workflow-help-text">
              <span class="ni-card__title">A person decides</span>
              <ul class="ni-card__list">
                <li>The analysis pauses and asks everyone in the associated <a [href]="docs.roles" target="_blank" rel="noopener">role</a> to decide.</li>
                <li>The first to choose decides; the run continues down that option's branch.</li>
                <li>Running the issue again, or closing it, cancels a waiting decision.</li>
              </ul>
              <span class="ni-card__foot">Powered by <a [href]="docs.workflow" target="_blank" rel="noopener">Workflow</a>.</span>
            </span>
          </span>
        }
        @if (status(); as s) {
          <span class="ni-tip" tabindex="0" [attr.aria-describedby]="'ni-status-' + n.id">
            <span class="bp-badge bp-badge--{{ s.tone }}" data-testid="node-status">{{ s.label }}</span>
            @if (s.title) { <span class="ni-tip__text" role="tooltip" [id]="'ni-status-' + n.id" data-testid="node-status-detail">{{ s.title }}</span> }
          </span>
        }
        @if (n.kind !== 'start') {
          <div class="ni-structure" role="group" aria-label="Structure" data-testid="node-structure">
            <select #kindSel class="bp-select ni-kind" data-testid="node-kind" aria-label="Node kind" [value]="n.kind" [disabled]="ro()" (change)="askKind(n.id, $any(kindSel.value), kindSel)">
              @for (k of kinds(); track k) { <option [value]="k" [selected]="k === n.kind">{{ kindLabel(k) }}</option> }
            </select>
            @if (n.kind === 'switch' || n.kind === 'workflow') {
              <button type="button" class="bp-icon-btn" data-testid="add-branch" [disabled]="ro()" (click)="apply(addBranchOp(n.id))"
                data-tooltip-pos="below" [attr.data-tooltip]="ro() ? builtInHint : n.kind === 'workflow' ? 'Add an option to this human decision' : 'Add a branch to this Switch'" aria-label="Add branch"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg></button>
            }
            @if (n.kind !== 'leaf') {
              <button type="button" class="bp-icon-btn bp-icon-btn--danger" data-testid="delete-subtree" [disabled]="ro()" (click)="askDelete(n.id)"
                data-tooltip-pos="below" [attr.data-tooltip]="ro() ? builtInHint : 'Delete this node and everything below it'" aria-label="Delete subtree"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
            } @else if (switchBranch(); as b) {
              <button type="button" class="bp-icon-btn bp-icon-btn--danger" data-testid="remove-branch" [disabled]="ro()" (click)="askRemoveBranch(b.id)"
                data-tooltip-pos="below" [attr.data-tooltip]="ro() ? builtInHint : 'Remove this branch of the Switch, with this recommendation'" aria-label="Remove this branch"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg></button>
            }
          </div>
        }
        <button type="button" class="bp-icon-btn bp-icon-btn--sm ni-close" data-testid="inspector-close" (click)="close()"
          data-tooltip-pos="below" data-tooltip-align="end" data-tooltip="Close the details" aria-label="Close the details"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
      </div>
      @for (i of nodeProblems(); track i.code + i.message) {
        <p class="bp-alert" [class.bp-alert--error]="i.severity === 'error'" [class.bp-alert--warn]="i.severity === 'warning'">{{ i.message | withNodeNames }}</p>
      }
      @if (n.kind === 'start') {
        <app-process-settings />
      } @else {
        @if (n.kind === 'leaf') {
          <section class="ni-sec" data-testid="section-recommendation" aria-label="Recommendation">
            <label class="bp-field">
              <span class="bp-label">Recommendation</span>
              <span class="bp-counted bp-counted--line">
                <input class="bp-input" data-testid="leaf-text" [value]="n.text" [disabled]="ro()" placeholder="e.g. Refuse delivery"
                  (input)="apply(setTextOp(n.id, $any($event.target).value))" />
                <span class="bp-counter" data-testid="leaf-counter" [class.bp-counter--over]="n.text.length > leafMax">{{ n.text.length }} / {{ leafMax }}</span>
              </span>
              <span class="bp-hint">One line, shown to the user as the analysis's recommendation.</span>
            </label>
          </section>
        } @else if (n.kind === 'workflow') {
          <app-workflow-inspector [nodeId]="n.id" (removeOption)="askRemoveBranch($event)" />
        } @else {
          <app-decision-inspector [nodeId]="n.id" />
        }
      }
    }
    @if (opError()) { <p class="bp-alert bp-alert--error" role="alert">{{ opError() }}</p> }
    @if (pending(); as p) {
      <app-confirm-dialog [title]="p.title" [message]="p.message" [confirmLabel]="p.confirmLabel" [danger]="true"
        (confirmed)="confirmPending()" (cancelled)="cancelPending()" />
    }
  `,
})
export class NodeInspectorComponent {
  private readonly store = inject(ProcessEditorStore);
  /** The shipped sample: structure and text are read-only. */
  readonly ro = this.store.readOnly;
  readonly builtInHint = BUILT_IN_HINT;
  readonly docs = WORKFLOW_DOCS;

  /** ✕: close the details (nothing selected: the canvas takes the width). */
  close(): void {
    this.store.select(null);
  }

  readonly kinds = computed<NodeKind[]>(() => {
    const n = this.node();
    return n ? kindOptions(n) : [];
  });
  readonly leafMax = LIMITS.leafText;
  readonly selection = this.store.selection;
  readonly opError = signal<string | null>(null);
  readonly pending = signal<PendingEdit | null>(null);

  readonly node = computed(() => {
    const sel = this.selection();
    return sel?.kind === 'node' ? findNode(this.store.draft(), sel.id) ?? null : null;
  });
  readonly edge = computed(() => {
    const sel = this.selection();
    return sel?.kind === 'edge' ? this.store.draft().edges.find((e) => e.id === sel.id) ?? null : null;
  });
  readonly fromKind = computed(() => {
    const e = this.edge();
    return e ? findNode(this.store.draft(), e.from)?.kind ?? null : null;
  });
  readonly edgeEditable = computed(() => this.fromKind() === 'switch');
  readonly edgeMeaning = computed(() => {
    const e = this.edge();
    return e ? this.store.validation()?.edgeMeaning[e.id] ?? '' : '';
  });
  readonly edgeProblems = computed(() => {
    const e = this.edge();
    if (!e) return [];
    const g = edgeIssues(this.store.validation(), e.id);
    return [...g.errors, ...g.warnings];
  });
  /** A decision's status tag; its meaning (or the reason it needs work) shows on hover. */
  readonly status = computed(() => {
    const n = this.node();
    return n && (n.kind === 'if' || n.kind === 'switch') ? nodeStatusBadge(this.store.caseData()?.nodeStatus[n.id]) : null;
  });
  readonly nodeProblems = computed(() => {
    const n = this.node();
    if (!n) return [];
    const g = nodeIssues(this.store.validation(), n.id);
    return [...g.errors, ...g.warnings];
  });
  /** The branch into this node, when it comes from a Switch (so it can be removed). */
  readonly switchBranch = computed(() => {
    const n = this.node();
    const d = this.store.draft();
    const e = n ? d.edges.find((x) => x.to === n.id) : undefined;
    const kind = e ? findNode(d, e.from)?.kind : undefined;
    return e && (kind === 'switch' || kind === 'workflow') ? e : null;
  });

  /** A Workflow option's key (A, B, …) when the edge is one. */
  optionOf(edgeId: string): string | null {
    const d = this.store.draft();
    const e = d.edges.find((x) => x.id === edgeId);
    if (!e || findNode(d, e.from)?.kind !== 'workflow') return null;
    const i = d.edges.filter((x) => x.from === e.from).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)).findIndex((x) => x.id === edgeId);
    return i < 0 ? null : optionKey(i);
  }

  kindLabel(kind: NodeKind): string {
    return KIND_LABELS[kind];
  }

  setTextOp(id: string, text: string) {
    return (d: DefinitionInput) => setNodeText(d, id, text);
  }
  setFallbackOp(id: string, fallback: boolean) {
    return (d: DefinitionInput) => setEdgeFallback(d, id, fallback);
  }
  setLabelOp(id: string, label: string) {
    return (d: DefinitionInput) => setEdgeLabel(d, id, label);
  }
  addBranchOp(id: string) {
    return (d: DefinitionInput) => addBranch(d, id);
  }

  apply(op: (d: DefinitionInput) => TreeEdit): void {
    this.opError.set(this.store.edit(op));
  }

  askKind(id: string, kind: NodeKind, select?: HTMLSelectElement): void {
    const op = (d: DefinitionInput) => changeKind(d, id, kind);
    const current = findNode(this.store.draft(), id)?.kind;
    const reset = () => {
      if (select && current) select.value = current;
    };
    this.confirmIfLossy(op, `Change ${nodeRef(id)} to ${KIND_LABELS[kind]}`, 'Change kind', false, reset);
  }

  askDelete(id: string): void {
    const op = (d: DefinitionInput) => deleteSubtree(d, id);
    this.confirmIfLossy(op, `Delete ${nodeRef(id)} and everything below it`, 'Delete', true);
  }

  askRemoveBranch(edgeId: string): void {
    const op = (d: DefinitionInput) => removeBranch(d, edgeId);
    this.confirmIfLossy(op, 'Remove branch', 'Remove');
  }

  private confirmIfLossy(
    op: (d: DefinitionInput) => TreeEdit,
    title: string,
    confirmLabel: string,
    always = false,
    onCancel?: () => void,
  ): void {
    const before = this.store.draft();
    const res = op(before);
    if (!res.ok) {
      this.opError.set(res.error);
      onCancel?.();
      return;
    }
    const removed = removedNodeIds(before, res.tree);
    if (!removed.length && !always) {
      this.apply(op);
      return;
    }
    const message = removed.length
      ? `This removes ${removed.length} node${removed.length === 1 ? '' : 's'} (${removed.map(nodeRef).join(', ')}) and any SQL confirmed for them. Node numbers are never reused.`
      : 'The recommendation is replaced by an empty one.';
    this.pending.set({ title, message, confirmLabel, op, onCancel });
  }

  cancelPending(): void {
    this.pending()?.onCancel?.();
    this.pending.set(null);
  }

  confirmPending(): void {
    const p = this.pending();
    this.pending.set(null);
    if (p) this.apply(p.op);
  }
}
