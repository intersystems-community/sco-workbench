import { edgePath, fitToView, labelWidth, layoutTree, NODE_HEIGHT, NODE_WIDTH } from './tree-layout';
import type { ProcessEdge, ProcessNode } from '../services/process.models';

const NODES: ProcessNode[] = [
  { id: 'n1', kind: 'start', text: '' },
  { id: 'n2', kind: 'if', text: 'More shipments today?' },
  { id: 'n3', kind: 'switch', text: 'Value is' },
  { id: 'n4', kind: 'leaf', text: 'Receive' },
  { id: 'n5', kind: 'leaf', text: 'Refuse' },
  { id: 'n6', kind: 'leaf', text: 'Route' },
  { id: 'n7', kind: 'leaf', text: 'Halt' },
];
const EDGES: ProcessEdge[] = [
  { id: 'n1-n2', from: 'n1', to: 'n2', label: '', order: 0 },
  { id: 'n2-n3', from: 'n2', to: 'n3', label: 'Yes', order: 0 },
  { id: 'n2-n4', from: 'n2', to: 'n4', label: 'No', order: 1 },
  { id: 'n3-n5', from: 'n3', to: 'n5', label: '<1000', order: 0 },
  { id: 'n3-n6', from: 'n3', to: 'n6', label: '1000-5000', order: 1 },
  { id: 'n3-n7', from: 'n3', to: 'n7', label: '>5000', order: 2 },
];

describe('layoutTree', () => {
  it('returns an empty layout for no nodes', () => {
    expect(layoutTree([], [])).toEqual({ nodes: {}, edges: {}, width: 0, height: 0 });
  });

  it('lays out a single node inside the margins', () => {
    const l = layoutTree([NODES[0]!], []);
    expect(l.nodes['n1']).toMatchObject({ width: NODE_WIDTH, height: NODE_HEIGHT.start });
    expect(l.nodes['n1']!.x).toBeGreaterThanOrEqual(0);
    expect(l.width).toBeGreaterThanOrEqual(NODE_WIDTH);
  });

  it('places every child below its parent and routes every edge', () => {
    const l = layoutTree(NODES, EDGES);
    for (const e of EDGES) {
      const from = l.nodes[e.from]!;
      const to = l.nodes[e.to]!;
      expect(to.y).toBeGreaterThan(from.y + from.height - 1);
      expect(l.edges[e.id]!.points.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('keeps siblings left-to-right in branch order', () => {
    const l = layoutTree(NODES, EDGES);
    expect(l.nodes['n5']!.x).toBeLessThan(l.nodes['n6']!.x);
    expect(l.nodes['n6']!.x).toBeLessThan(l.nodes['n7']!.x);
    expect(l.nodes['n3']!.x).toBeLessThan(l.nodes['n4']!.x);
  });

  it('follows `order`, not array position, when edges arrive shuffled', () => {
    const wide: ProcessNode[] = [
      ...NODES,
      { id: 'n8', kind: 'leaf', text: 'Extra' },
      { id: 'n9', kind: 'leaf', text: 'Default' },
    ];
    const shuffled: ProcessEdge[] = [
      ...EDGES.filter((e) => e.from !== 'n3'),
      { id: 'n3-n9', from: 'n3', to: 'n9', label: 'default', order: 9 },
      { id: 'n3-n7', from: 'n3', to: 'n7', label: '>5000', order: 2 },
      { id: 'n3-n8', from: 'n3', to: 'n8', label: '=0', order: 0 },
      { id: 'n3-n6', from: 'n3', to: 'n6', label: '1000-5000', order: 1 },
      { id: 'n3-n5', from: 'n3', to: 'n5', label: '<1000', order: -1 },
    ].reverse();
    const l = layoutTree(wide, shuffled);
    const xs = ['n5', 'n8', 'n6', 'n7', 'n9'].map((id) => l.nodes[id]!.x);
    expect([...xs].sort((a, b) => a - b)).toEqual(xs);
  });

  it('never overlaps two nodes', () => {
    const l = layoutTree(NODES, EDGES);
    const boxes = Object.values(l.nodes);
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]!;
        const b = boxes[j]!;
        const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
        expect(apart).toBe(true);
      }
    }
  });

  it('skips an edge that points at a missing node or at itself instead of throwing', () => {
    const bad: ProcessEdge[] = [
      ...EDGES,
      { id: 'ghost', from: 'n2', to: 'n99', label: 'x', order: 5 },
      { id: 'loop', from: 'n4', to: 'n4', label: 'x', order: 0 },
    ];
    const l = layoutTree(NODES, bad);
    expect(l.edges['ghost']).toBeUndefined();
    expect(l.edges['loop']).toBeUndefined();
    expect(Object.keys(l.nodes)).toHaveLength(NODES.length);
  });

  it('lays out a stale node with no edges at all (disconnected) without failing', () => {
    const l = layoutTree([...NODES, { id: 'n9', kind: 'leaf', text: '' }], EDGES);
    expect(l.nodes['n9']).toBeDefined();
  });

  it('gives every edge label a point between its two nodes', () => {
    const l = layoutTree(NODES, EDGES);
    const label = l.edges['n2-n3']!.label;
    expect(label.y).toBeGreaterThan(l.nodes['n2']!.y);
    expect(label.y).toBeLessThan(l.nodes['n3']!.y + l.nodes['n3']!.height);
  });
});

describe('edgePath', () => {
  it('handles empty, one, two and many points', () => {
    expect(edgePath([])).toBe('');
    expect(edgePath([{ x: 1, y: 2 }])).toBe('M1,2');
    expect(edgePath([{ x: 0, y: 0 }, { x: 10, y: 10 }])).toBe('M0,0 L10,10');
    const curved = edgePath([{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 30 }]);
    expect(curved.startsWith('M0,0 Q10,10 15,20')).toBe(true);
    expect(curved.endsWith('L20,30')).toBe(true);
  });
});

describe('fitToView', () => {
  it('falls back to identity for a zero-sized layout or viewport (jsdom, hidden tab)', () => {
    expect(fitToView({ width: 0, height: 0 }, { width: 800, height: 600 })).toEqual({ scale: 1, x: 0, y: 0 });
    expect(fitToView({ width: 500, height: 500 }, { width: 0, height: 0 })).toEqual({ scale: 1, x: 0, y: 0 });
  });

  it('never zooms in past 1 and centres a small tree', () => {
    expect(fitToView({ width: 200, height: 100 }, { width: 800, height: 600 })).toEqual({ scale: 1, x: 300, y: 250 });
  });

  it('shrinks a large tree to fit, but not below 0.25', () => {
    expect(fitToView({ width: 1600, height: 600 }, { width: 800, height: 600 }).scale).toBe(0.5);
    expect(fitToView({ width: 100000, height: 600 }, { width: 800, height: 600 }).scale).toBe(0.25);
  });
});

describe('labelWidth', () => {
  it('has a floor for empty labels so the chip stays clickable', () => {
    expect(labelWidth('')).toBe(36);
    expect(labelWidth('1000-5000')).toBeGreaterThan(labelWidth('<1'));
  });
});
