/**
 * Top-down auto-layout of a process tree with dagre. Pure: in goes the tree,
 * out come top-left node boxes, edge polylines and label anchor points in one
 * coordinate space; the canvas only renders them.
 */
import * as dagre from '@dagrejs/dagre';
import type { NodeKind, ProcessEdge, ProcessNode } from '../services/process.models';
import { branchChipLabel, workflowKeys } from '../services/process.models';
import { clipRoute } from '../shared/node-shape';

export interface Point {
  x: number;
  y: number;
}

export interface NodeBox extends Point {
  width: number;
  height: number;
}

export interface EdgeRoute {
  points: Point[];
  label: Point;
}

export interface TreeLayout {
  nodes: Record<string, NodeBox>;
  edges: Record<string, EdgeRoute>;
  width: number;
  height: number;
}

export const NODE_WIDTH = 220;
/** An If is drawn as a diamond, whose text area is about half its box: it gets a bigger box. */
export const NODE_WIDTHS: Record<NodeKind, number> = { start: NODE_WIDTH, if: 270, switch: 240, workflow: 240, leaf: NODE_WIDTH };
export const NODE_HEIGHT: Record<NodeKind, number> = { start: 56, if: 150, switch: 96, workflow: 96, leaf: 76 };
const MARGIN = 24;
const LABEL_HEIGHT = 22;
const LABEL_CHAR_WIDTH = 7;
const LABEL_PADDING = 20;
const LABEL_MIN_WIDTH = 36;

export function labelWidth(label: string): number {
  return Math.max(LABEL_MIN_WIDTH, label.length * LABEL_CHAR_WIDTH + LABEL_PADDING);
}

/** Lay out the tree. Edges whose ends are missing are skipped, not thrown on. */
export function layoutTree(nodes: readonly ProcessNode[], edges: readonly ProcessEdge[]): TreeLayout {
  if (!nodes.length) return { nodes: {}, edges: {}, width: 0, height: 0 };

  const g = new dagre.graphlib.Graph({ multigraph: true });
  g.setGraph({ rankdir: 'TB', nodesep: 36, ranksep: 64, edgesep: 16, marginx: MARGIN, marginy: MARGIN });
  g.setDefaultEdgeLabel(() => ({}));

  const ids = new Set(nodes.map((n) => n.id));
  const keys = workflowKeys(nodes, edges);
  for (const n of nodes) g.setNode(n.id, { width: NODE_WIDTHS[n.kind] ?? NODE_WIDTH, height: NODE_HEIGHT[n.kind] ?? NODE_HEIGHT.leaf });
  const routed = [...edges].sort((a, b) => a.order - b.order)
    .filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to);
  for (const e of routed) {
    g.setEdge(e.from, e.to, { width: labelWidth(branchChipLabel(e, keys.get(e.id))), height: LABEL_HEIGHT, labelpos: 'c' }, e.id);
  }

  dagre.layout(g, { constraints: siblingConstraints(routed) });

  const boxes: Record<string, NodeBox> = {};
  for (const n of nodes) {
    const c = g.node(n.id) as { x: number; y: number; width: number; height: number };
    boxes[n.id] = { x: c.x - c.width / 2, y: c.y - c.height / 2, width: c.width, height: c.height };
  }
  const kinds = new Map(nodes.map((n) => [n.id, n.kind]));
  const routes: Record<string, EdgeRoute> = {};
  for (const e of routed) {
    const d = g.edge({ v: e.from, w: e.to, name: e.id }) as { points?: Point[]; x?: number; y?: number } | undefined;
    const raw = d?.points?.map((p) => ({ x: p.x, y: p.y })) ?? straight(boxes[e.from]!, boxes[e.to]!);
    // Diamonds and hexagons: the arrow meets the outline, not the bounding box.
    const points = clipRoute(raw, { box: boxes[e.from]!, kind: kinds.get(e.from)! }, { box: boxes[e.to]!, kind: kinds.get(e.to)! });
    routes[e.id] = { points, label: { x: d?.x ?? midpoint(points).x, y: d?.y ?? midpoint(points).y } };
  }
  const graph = g.graph() as { width?: number; height?: number };
  return { nodes: boxes, edges: routes, width: graph.width ?? 0, height: graph.height ?? 0 };
}

/** Keep each node's children left-to-right in branch order (dagre would otherwise
 *  break ties between siblings arbitrarily). */
function siblingConstraints(edges: readonly ProcessEdge[]): { left: string; right: string }[] {
  const byParent = new Map<string, ProcessEdge[]>();
  for (const e of edges) byParent.set(e.from, [...(byParent.get(e.from) ?? []), e]);
  const out: { left: string; right: string }[] = [];
  for (const children of byParent.values()) {
    const sorted = [...children].sort((a, b) => a.order - b.order);
    for (let i = 1; i < sorted.length; i++) out.push({ left: sorted[i - 1]!.to, right: sorted[i]!.to });
  }
  return out;
}

function straight(from: NodeBox, to: NodeBox): Point[] {
  return [
    { x: from.x + from.width / 2, y: from.y + from.height },
    { x: to.x + to.width / 2, y: to.y },
  ];
}

function midpoint(points: Point[]): Point {
  if (!points.length) return { x: 0, y: 0 };
  return points[Math.floor(points.length / 2)]!;
}

/** An SVG path through the points: straight segments joined by smooth curves. */
export function edgePath(points: readonly Point[]): string {
  if (!points.length) return '';
  const [first, ...rest] = points;
  if (!rest.length) return `M${first!.x},${first!.y}`;
  if (rest.length === 1) return `M${first!.x},${first!.y} L${rest[0]!.x},${rest[0]!.y}`;
  let d = `M${first!.x},${first!.y}`;
  for (let i = 0; i < rest.length - 1; i++) {
    const c = rest[i]!;
    const next = rest[i + 1]!;
    d += ` Q${c.x},${c.y} ${(c.x + next.x) / 2},${(c.y + next.y) / 2}`;
  }
  const last = rest[rest.length - 1]!;
  return `${d} L${last.x},${last.y}`;
}

/** Scale and offset that fit a layout into a viewport (never zooming past 1). */
export function fitToView(layout: Pick<TreeLayout, 'width' | 'height'>, viewport: { width: number; height: number }): { scale: number; x: number; y: number } {
  if (layout.width <= 0 || layout.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return { scale: 1, x: 0, y: 0 };
  }
  const scale = Math.max(0.25, Math.min(1, viewport.width / layout.width, viewport.height / layout.height));
  return {
    scale,
    x: Math.max(0, (viewport.width - layout.width * scale) / 2),
    y: Math.max(0, (viewport.height - layout.height * scale) / 2),
  };
}
