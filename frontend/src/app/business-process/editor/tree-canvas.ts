/**
 * The decision-tree canvas: dagre-positioned HTML node cards over SVG edges,
 * with label chips, pan (drag the background), zoom (wheel / buttons) and
 * selection. It is presentational: it renders what it is given and emits
 * selections and inline label edits; it never edits the tree itself.
 */
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterNextRender,
  computed,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import type { DefinitionInput, NodeStatus, ProcessNode, ValidationReport } from '../../services/process.models';
import { LIMITS, branchChipLabel, workflowKeys } from '../../services/process.models';
import { nodeName, withNodeNames } from '../node-name';
import { edgeIssues, nodeIssues, nodeStatusBadge, type Badge } from '../process-state';
import { KIND_LABELS } from '../tree-ops';
import { edgePath, fitToView, labelWidth, layoutTree } from '../tree-layout';
import type { Selection } from './process-editor.store';
import { nameAnchor, shapePoints, type NameAnchor } from '../../shared/node-shape';

const MIN_SCALE = 0.25;
const MAX_SCALE = 2;
const ZOOM_STEP = 1.15;

export interface LabelEdit {
  edgeId: string;
  label: string;
}

interface NodeView {
  node: ProcessNode;
  x: number;
  y: number;
  width: number;
  height: number;
  kindLabel: string;
  /** SVG polygon of a diamond (If) or hexagon (Switch); null for box nodes. */
  shape: string | null;
  text: string;
  empty: boolean;
  status: Badge | null;
  errors: string[];
  warnings: string[];
  tip: string | null;
  selected: boolean;
  /** Where the node's name label goes, outside the node. */
  name: NameAnchor;
}

interface EdgeView {
  id: string;
  d: string;
  /** What the chip shows ("A · Approve" for a Workflow option). */
  label: string;
  /** What the input edits: the edge's own label (a Workflow option's text). */
  text: string;
  /** A Workflow option's key, else null. */
  option: string | null;
  meaning: string;
  chipX: number;
  chipY: number;
  chipWidth: number;
  showChip: boolean;
  editable: boolean;
  errors: string[];
  warnings: string[];
  tip: string | null;
  selected: boolean;
  highlighted: boolean;
}

@Component({
  selector: 'app-tree-canvas',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './tree-canvas.html',
  styleUrls: ['../bp-common.css', './tree-canvas.css'],
})
export class TreeCanvasComponent {
  readonly definition = input.required<DefinitionInput>();
  readonly validation = input<ValidationReport | null>(null);
  readonly nodeStatus = input<Record<string, NodeStatus>>({});
  readonly selection = input<Selection | null>(null);
  readonly highlightEdge = input<string | null>(null);
  readonly readonly = input(false);

  readonly selected = output<Selection | null>();
  readonly labelChanged = output<LabelEdit>();

  private readonly viewport = viewChild<ElementRef<HTMLElement>>('viewport');
  readonly view = signal({ scale: 1, x: 0, y: 0 });
  readonly transform = computed(() => {
    const v = this.view();
    return `translate(${v.x}px, ${v.y}px) scale(${v.scale})`;
  });
  readonly zoomPercent = computed(() => Math.round(this.view().scale * 100));

  readonly layout = computed(() => layoutTree(this.definition().nodes, this.definition().edges));

  readonly nodes = computed<NodeView[]>(() => {
    const l = this.layout();
    const report = this.validation();
    const statuses = this.nodeStatus();
    const sel = this.selection();
    return this.definition().nodes.map((node) => {
      const box = l.nodes[node.id]!;
      const issues = nodeIssues(report, node.id);
      const decision = node.kind === 'if' || node.kind === 'switch';
      return {
        node,
        ...box,
        kindLabel: KIND_LABELS[node.kind],
        shape: shapePoints(node.kind, box.width, box.height),
        text: node.kind === 'start' ? this.startText() : node.text,
        empty: node.kind !== 'start' && !node.text.trim(),
        status: decision ? nodeStatusBadge(statuses[node.id]) : null,
        errors: issues.errors.map((i) => withNodeNames(i.message)),
        warnings: issues.warnings.map((i) => withNodeNames(i.message)),
        tip: withNodeNames(issues.errors[0]?.message ?? issues.warnings[0]?.message ?? '') || null,
        selected: sel?.kind === 'node' && sel.id === node.id,
        name: nameAnchor(node.kind, box),
      };
    });
  });

  readonly edges = computed<EdgeView[]>(() => {
    const l = this.layout();
    const def = this.definition();
    const report = this.validation();
    const sel = this.selection();
    const kinds = new Map(def.nodes.map((n) => [n.id, n.kind]));
    const keys = workflowKeys(def.nodes, def.edges);
    return def.edges.flatMap((e) => {
      const route = l.edges[e.id];
      if (!route) return [];
      const fromKind = kinds.get(e.from);
      const issues = edgeIssues(report, e.id);
      const chip = branchChipLabel(e, keys.get(e.id));
      return [{
        id: e.id,
        d: edgePath(route.points),
        // The input edits the option's text; the chip shows its key too.
        label: chip,
        text: e.label,
        meaning: report?.edgeMeaning[e.id] ?? '',
        chipX: route.label.x,
        chipY: route.label.y,
        chipWidth: labelWidth(chip),
        showChip: fromKind !== 'start',
        // The fallback branch has no label to type: it is set in the branch's details.
        editable: (fromKind === 'switch' || fromKind === 'workflow') && !e.fallback && !this.readonly(),
        option: keys.get(e.id) ?? null,
        errors: issues.errors.map((i) => withNodeNames(i.message)),
        warnings: issues.warnings.map((i) => withNodeNames(i.message)),
        tip: withNodeNames(issues.errors[0]?.message ?? issues.warnings[0]?.message ?? (report?.edgeMeaning[e.id] || '')) || null,
        selected: sel?.kind === 'edge' && sel.id === e.id,
        highlighted: this.highlightEdge() === e.id,
      }];
    });
  });

  readonly leafLimit = LIMITS.leafText;
  private drag: { pointerId: number; x: number; y: number; moved: boolean } | null = null;

  constructor() {
    afterNextRender(() => this.fit());
  }

  private startText(): string {
    const type = this.definition().binding.impactedObjectType;
    return type ? `Issue on ${type}` : 'Choose the impacted object type';
  }

  // ── Selection and labels ────────────────────────────────────────────

  selectNode(id: string): void {
    this.selected.emit({ kind: 'node', id });
  }

  selectEdge(id: string, event?: Event): void {
    event?.stopPropagation();
    this.selected.emit({ kind: 'edge', id });
  }

  onLabelInput(edgeId: string, value: string): void {
    this.labelChanged.emit({ edgeId, label: value });
  }

  onLabelKey(event: KeyboardEvent): void {
    if (event.key === 'Enter' || event.key === 'Escape') (event.target as HTMLInputElement).blur();
  }

  // ── Pan and zoom ────────────────────────────────────────────────────

  onPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || (event.target as HTMLElement).closest('button, input')) return;
    this.drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  }

  onPointerMove(event: PointerEvent): void {
    const d = this.drag;
    if (!d || d.pointerId !== event.pointerId) return;
    const dx = event.clientX - d.x;
    const dy = event.clientY - d.y;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
    this.drag = { ...d, x: event.clientX, y: event.clientY, moved: true };
    const v = this.view();
    this.view.set({ ...v, x: v.x + dx, y: v.y + dy });
  }

  onPointerUp(event: PointerEvent): void {
    const d = this.drag;
    if (!d || d.pointerId !== event.pointerId) return;
    this.drag = null;
    // A click on the empty background (no drag) clears the selection.
    if (!d.moved) this.selected.emit(null);
  }

  onWheel(event: WheelEvent): void {
    event.preventDefault();
    const rect = this.viewport()?.nativeElement.getBoundingClientRect();
    const px = rect ? event.clientX - rect.left : 0;
    const py = rect ? event.clientY - rect.top : 0;
    this.zoomAt(event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP, px, py);
  }

  zoomIn(): void {
    this.zoomAtCentre(ZOOM_STEP);
  }

  zoomOut(): void {
    this.zoomAtCentre(1 / ZOOM_STEP);
  }

  /** Fit the whole tree in view (the toolbar's Auto-layout ends here too). */
  fit(): void {
    const el = this.viewport()?.nativeElement;
    const size = { width: el?.clientWidth ?? 0, height: el?.clientHeight ?? 0 };
    this.view.set(fitToView(this.layout(), size));
  }

  private zoomAtCentre(factor: number): void {
    const el = this.viewport()?.nativeElement;
    this.zoomAt(factor, (el?.clientWidth ?? 0) / 2, (el?.clientHeight ?? 0) / 2);
  }

  private zoomAt(factor: number, px: number, py: number): void {
    const v = this.view();
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.scale * factor));
    const k = scale / v.scale;
    this.view.set({ scale, x: px - (px - v.x) * k, y: py - (py - v.y) * k });
  }

  readonly nodeName = nodeName;

  nodeAria(n: NodeView): string {
    const text = n.empty ? 'empty' : n.text;
    const problems = n.errors.length ? `, ${n.errors.length} error${n.errors.length === 1 ? '' : 's'}` : '';
    return `${n.kindLabel} ${nodeName(n.node.id)}: ${text}${problems}`;
  }

  edgeAria(e: EdgeView): string {
    return `Branch ${e.label || '(no label)'}${e.meaning ? `, means ${e.meaning}` : ''}${e.errors.length ? ', has errors' : ''}`;
  }
}
