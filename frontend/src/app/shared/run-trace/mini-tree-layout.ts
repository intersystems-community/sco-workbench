import * as dagre from '@dagrejs/dagre';
import type { NodeKind, ProcessDefinition } from '../../services/analysis.models';
import { edgeDisplayLabel } from '../../services/process-definition.models';
import { clipRoute, shapePoints } from '../node-shape';

/**
 * Lays a process definition out top-down with dagre for the read-only mini tree.
 * Pure: the same definition always gives the same geometry, so the component can
 * memoise it per revision and only restyle nodes as the run moves.
 */

export const MINI_NODE_WIDTH = 168;
export const MINI_NODE_HEIGHT = 46;
/** Per kind: a diamond's text area is about half its box, so an If gets a bigger one. */
export const MINI_NODE_SIZE: Record<NodeKind, { width: number; height: number }> = {
  start: { width: MINI_NODE_WIDTH, height: MINI_NODE_HEIGHT },
  leaf: { width: MINI_NODE_WIDTH, height: MINI_NODE_HEIGHT },
  switch: { width: 184, height: MINI_NODE_HEIGHT },
  workflow: { width: 184, height: MINI_NODE_HEIGHT },
  if: { width: 196, height: 78 },
};
/** Characters per line inside a diamond (narrower than a box at the same width). */
const DIAMOND_LINE_CHARS = 20;
const LABEL_WIDTH = 70;
const LABEL_HEIGHT = 16;
const LINE_CHARS = 26;
const MAX_LINES = 2;
const MAX_EDGE_CHARS = 14;

export interface MiniNode {
  readonly id: string;
  readonly kind: NodeKind;
  /** Full text, for the tooltip. */
  readonly text: string;
  /** Word-wrapped to fit the box (at most two lines, the last ellipsised). */
  readonly lines: readonly string[];
  /** Top-left corner and size (an If is a taller diamond, a Switch a hexagon). */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** SVG polygon of a diamond (If) or hexagon (Switch), in the node's own box; null for box nodes. */
  readonly shape: string | null;
}

export interface MiniEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly label: string;
  readonly shortLabel: string;
  /** SVG path data. */
  readonly d: string;
  readonly labelX: number;
  readonly labelY: number;
}

export interface MiniTreeLayout {
  readonly nodes: readonly MiniNode[];
  readonly edges: readonly MiniEdge[];
  readonly width: number;
  readonly height: number;
}

interface Point {
  x: number;
  y: number;
}

export function layoutMiniTree(definition: ProcessDefinition): MiniTreeLayout {
  const g = new dagre.graphlib.Graph();
  // marginy 22: room for the top node's name above it.
  g.setGraph({ rankdir: 'TB', nodesep: 24, ranksep: 50, marginx: 12, marginy: 22 });
  g.setDefaultEdgeLabel(() => ({}));

  const ids = new Set(definition.nodes.map((n) => n.id));
  for (const n of definition.nodes) {
    g.setNode(n.id, { ...MINI_NODE_SIZE[n.kind] });
  }
  const edges = [...definition.edges]
    .filter((e) => ids.has(e.from) && ids.has(e.to))
    .sort((a, b) => a.order - b.order);
  for (const e of edges) {
    g.setEdge(e.from, e.to, { width: LABEL_WIDTH, height: LABEL_HEIGHT, labelpos: 'c' });
  }

  // Keep each node's branches left-to-right in branch order, as the editor's canvas
  // draws them (dagre otherwise breaks ties between siblings arbitrarily).
  const byParent = new Map<string, typeof edges>();
  for (const e of edges) byParent.set(e.from, [...(byParent.get(e.from) ?? []), e]);
  const constraints: { left: string; right: string }[] = [];
  for (const children of byParent.values()) {
    for (let i = 1; i < children.length; i++) constraints.push({ left: children[i - 1]!.to, right: children[i]!.to });
  }
  dagre.layout(g, { constraints } as Parameters<typeof dagre.layout>[1]);

  const nodes = definition.nodes.map((n): MiniNode => {
    const p = g.node(n.id) as Point | undefined;
    const { width, height } = MINI_NODE_SIZE[n.kind];
    return {
      id: n.id,
      kind: n.kind,
      text: n.text,
      lines: wrapText(n.text || (n.kind === 'start' ? 'Start' : n.id), n.kind === 'if' ? DIAMOND_LINE_CHARS : LINE_CHARS, MAX_LINES),
      x: (p?.x ?? 0) - width / 2,
      y: (p?.y ?? 0) - height / 2,
      width,
      height,
      shape: shapePoints(n.kind, width, height),
    };
  });
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const miniEdges = edges.map((e): MiniEdge => {
    const info = g.edge(e.from, e.to) as { points?: Point[]; x?: number; y?: number } | undefined;
    const from = byId.get(e.from)!;
    const to = byId.get(e.to)!;
    // Diamonds and hexagons: the arrow meets the outline, not the bounding box.
    const points = clipRoute(info?.points ?? [], { box: from, kind: from.kind }, { box: to, kind: to.kind });
    const mid = points[Math.floor(points.length / 2)] ?? { x: 0, y: 0 };
    return {
      id: e.id,
      from: e.from,
      to: e.to,
      label: edgeDisplayLabel(e),
      shortLabel: shorten(edgeDisplayLabel(e), MAX_EDGE_CHARS),
      d: pathOf(points),
      labelX: info?.x ?? mid.x,
      labelY: info?.y ?? mid.y,
    };
  });

  const graph = g.graph() as { width?: number; height?: number };
  return {
    nodes,
    edges: miniEdges,
    width: Math.max(graph.width ?? 0, ...nodes.map((n) => n.width), MINI_NODE_WIDTH),
    height: Math.max(graph.height ?? 0, ...nodes.map((n) => n.height), MINI_NODE_HEIGHT),
  };
}

/** A smooth path through dagre's control points (quadratic segments between midpoints). */
export function pathOf(points: readonly Point[]): string {
  if (!points.length) return '';
  const [first, ...rest] = points;
  if (rest.length === 0) return `M${r(first.x)},${r(first.y)}`;
  if (rest.length === 1) return `M${r(first.x)},${r(first.y)} L${r(rest[0].x)},${r(rest[0].y)}`;
  const segments = rest.slice(0, -1).map((p, i) => {
    const next = rest[i + 1];
    return `Q${r(p.x)},${r(p.y)} ${r((p.x + next.x) / 2)},${r((p.y + next.y) / 2)}`;
  });
  const last = rest[rest.length - 1];
  return `M${r(first.x)},${r(first.y)} ${segments.join(' ')} L${r(last.x)},${r(last.y)}`;
}

/** Greedy word wrap into at most `maxLines` lines of `width` chars; overflow ends in "…". */
export function wrapText(text: string, width: number, maxLines: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (candidate.length <= width) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    line = word;
  }
  if (line) lines.push(line);
  const fitted = lines.map((l) => shorten(l, width));
  if (fitted.length <= maxLines) return fitted;
  const kept = fitted.slice(0, maxLines);
  const last = kept[maxLines - 1];
  const ellipsised = last.endsWith('…') ? last : `${last.slice(0, width - 1)}…`;
  return [...kept.slice(0, -1), ellipsised];
}

function shorten(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function r(n: number): number {
  return Math.round(n * 10) / 10;
}
