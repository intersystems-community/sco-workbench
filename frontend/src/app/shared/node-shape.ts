/**
 * Outlines of decision-tree nodes, shared by the editor canvas and the run
 * trace's mini tree: an If is a diamond, a Switch a hexagon (pointed left and
 * right), a Workflow a slanted rhombus (a parallelogram leaning right), Start and
 * Recommendation stay rounded boxes. The layout still places
 * every node by its bounding box; edges are clipped to the outline so arrows
 * meet the diamond's or hexagon's border instead of its box.
 */
import type { NodeKind } from '../services/process.models';

export interface Point {
  x: number;
  y: number;
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Diamond, hexagon and rhombus nodes draw an SVG outline; the others are CSS boxes. */
export function isShaped(kind: NodeKind): boolean {
  return kind === 'if' || kind === 'switch' || kind === 'workflow';
}

/** How far a rhombus's top edge is shifted right of its bottom edge. */
export function rhombusSlant(width: number): number {
  return Math.min(26, Math.round(width * 0.12));
}

/** How far a hexagon's points stick out on each side. */
export function hexagonCut(width: number): number {
  return Math.min(22, Math.round(width * 0.12));
}

/** The outline as SVG polygon points in a width×height box, inset by half a stroke; null for box kinds. */
export function shapePoints(kind: NodeKind, width: number, height: number, inset = 1.5): string | null {
  const w = width - inset;
  const h = height - inset;
  const i = inset;
  if (kind === 'if') {
    return [`${width / 2},${i}`, `${w},${height / 2}`, `${width / 2},${h}`, `${i},${height / 2}`].join(' ');
  }
  if (kind === 'switch') {
    const c = hexagonCut(width);
    return [`${c},${i}`, `${w - c + i},${i}`, `${w},${height / 2}`, `${w - c + i},${h}`, `${c},${h}`, `${i},${height / 2}`].join(' ');
  }
  if (kind === 'workflow') {
    const c = rhombusSlant(width);
    return [`${c},${i}`, `${w},${i}`, `${w - c + i},${h}`, `${i},${h}`].join(' ');
  }
  return null;
}

/** Where a node's name label goes on the canvas, and how the label hangs from that point. */
export interface NameAnchor extends Point {
  /** 'above': the label's bottom-left corner is the point; 'tucked': its bottom-right corner. */
  hang: 'above' | 'tucked';
}

/** Gap between a name label and the node's border. */
const NAME_GAP = 2;

/**
 * A node's name sits just outside its top-left corner. A diamond has no corner there (its
 * box's corner is empty space), so its name is tucked against the middle of its upper-left
 * edge instead, just outside the border.
 */
export function nameAnchor(kind: NodeKind, box: Box): NameAnchor {
  if (kind === 'if') {
    // The edge runs from (0, h/2) to (w/2, 0); step out of it along its outward normal.
    const len = Math.hypot(box.width, box.height);
    return {
      x: box.x + box.width / 4 - (NAME_GAP * box.height) / len,
      y: box.y + box.height / 4 - (NAME_GAP * box.width) / len,
      hang: 'tucked',
    };
  }
  return { x: box.x, y: box.y - NAME_GAP, hang: 'above' };
}

/**
 * Where the ray from the box's centre towards `toward` leaves the node's outline
 * (diamond, hexagon or rhombus); null for box kinds, whose edges dagre already ends on the box.
 */
export function clipToOutline(box: Box, kind: NodeKind, toward: Point): Point | null {
  if (!isShaped(kind)) return null;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (dx === 0 && dy === 0) return null;
  const hw = box.width / 2;
  const hh = box.height / 2;
  let t: number;
  if (kind === 'workflow') {
    // |y| ≤ hh (flat top and bottom) and |x + (c/2)·y/hh| ≤ hw − c/2 (sides leaning right).
    const c = rhombusSlant(box.width);
    const flat = dy === 0 ? Number.POSITIVE_INFINITY : hh / Math.abs(dy);
    const lean = Math.abs(dx + ((c / 2) * dy) / hh);
    const side = lean === 0 ? Number.POSITIVE_INFINITY : (hw - c / 2) / lean;
    t = Math.min(flat, side);
  } else if (kind === 'if') {
    // |x|/hw + |y|/hh = 1
    t = 1 / (Math.abs(dx) / hw + Math.abs(dy) / hh);
  } else {
    // |y| ≤ hh and |x| ≤ hw − c·|y|/hh (flat top and bottom, pointed sides)
    const c = hexagonCut(box.width);
    const flat = dy === 0 ? Number.POSITIVE_INFINITY : hh / Math.abs(dy);
    const side = hw / (Math.abs(dx) + (c * Math.abs(dy)) / hh);
    t = Math.min(flat, side);
  }
  return { x: cx + t * dx, y: cy + t * dy };
}

/** An edge's route with its two ends moved onto the outlines of the nodes it joins. */
export function clipRoute(points: readonly Point[], from: { box: Box; kind: NodeKind }, to: { box: Box; kind: NodeKind }): Point[] {
  if (points.length < 2) return [...points];
  const out = [...points];
  const start = clipToOutline(from.box, from.kind, out[1]!);
  if (start) out[0] = start;
  const end = clipToOutline(to.box, to.kind, out[out.length - 2]!);
  if (end) out[out.length - 1] = end;
  return out;
}
