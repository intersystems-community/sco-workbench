import {
  addBranch,
  changeKind,
  childEdges,
  deleteSubtree,
  descendants,
  newDefinition,
  removeBranch,
  removedNodeIds,
  setEdgeFallback,
  setEdgeLabel,
  setNodeText,
  topDownOrder,
  type TreeEdit,
} from './tree-ops';
import type { DefinitionInput } from '../services/process.models';
import { sampleDefinition } from './testing';

/** The §3.3 EarlyArrivalBP tree. */
function sample(): DefinitionInput {
  return {
    itemName: 'EarlyArrivalBP',
    binding: { impactedObjectType: 'SupplyShipment' },
    poolSize: 2,
    sqlGenerator: 'mock',
    nodes: [
      { id: 'n1', kind: 'start', text: '' },
      { id: 'n2', kind: 'if', text: 'There are more shipments coming today' },
      { id: 'n3', kind: 'switch', text: 'The shipment value is' },
      { id: 'n4', kind: 'leaf', text: 'Receive the shipment as normal' },
      { id: 'n5', kind: 'leaf', text: 'Refuse delivery' },
      { id: 'n6', kind: 'leaf', text: 'Route to alternate warehouse dock' },
      { id: 'n7', kind: 'leaf', text: 'Halt competing deliveries' },
    ],
    edges: [
      { id: 'n1-n2', from: 'n1', to: 'n2', label: '', order: 0 },
      { id: 'n2-n3', from: 'n2', to: 'n3', label: 'Yes', order: 0 },
      { id: 'n2-n4', from: 'n2', to: 'n4', label: 'No', order: 1 },
      { id: 'n3-n5', from: 'n3', to: 'n5', label: '<1000', order: 0 },
      { id: 'n3-n6', from: 'n3', to: 'n6', label: '1000-5000', order: 1 },
      { id: 'n3-n7', from: 'n3', to: 'n7', label: '>5000', order: 2 },
    ],
    nextNodeSeq: 8,
    layout: { n5: { x: 1, y: 2 }, n2: { x: 3, y: 4 } },
  };
}

function tree(edit: TreeEdit): DefinitionInput {
  if (!edit.ok) throw new Error(`expected ok, got: ${edit.error}`);
  return edit.tree;
}

function error(edit: TreeEdit): string {
  if (edit.ok) throw new Error('expected a refusal');
  return edit.error;
}

function deepFreeze<T>(o: T): T {
  Object.freeze(o);
  for (const v of Object.values(o as object)) if (v && typeof v === 'object' && !Object.isFrozen(v)) deepFreeze(v);
  return o;
}

describe('tree-ops', () => {
  it('starts a new process with Start → an empty recommendation, ids n1 and n2', () => {
    const def = newDefinition();
    expect(def.nodes.map((n) => [n.id, n.kind])).toEqual([['n1', 'start'], ['n2', 'leaf']]);
    expect(def.edges).toEqual([{ id: 'n1-n2', from: 'n1', to: 'n2', label: '', order: 0 }]);
    expect(def.nextNodeSeq).toBe(3);
    expect(def.poolSize).toBe(2);
  });

  it('never mutates its input (every op works on a frozen tree)', () => {
    const frozen = deepFreeze(sample());
    expect(() => changeKind(frozen, 'n4', 'if')).not.toThrow();
    expect(() => deleteSubtree(frozen, 'n3')).not.toThrow();
    expect(() => addBranch(frozen, 'n3')).not.toThrow();
    expect(() => removeBranch(frozen, 'n3-n7')).not.toThrow();
    expect(() => setEdgeLabel(frozen, 'n3-n5', '<500')).not.toThrow();
    expect(() => setNodeText(frozen, 'n4', 'x')).not.toThrow();
    expect(frozen).toEqual(sample());
  });

  describe('deleteSubtree', () => {
    it('removes the node and everything below it, ending the branch in a fresh empty leaf', () => {
      const after = tree(deleteSubtree(sample(), 'n3'));
      expect(removedNodeIds(sample(), after).sort()).toEqual(['n3', 'n5', 'n6', 'n7']);
      const yes = childEdges(after, 'n2').find((e) => e.label === 'Yes')!;
      expect(yes.to).toBe('n8');
      expect(yes.id).toBe('n2-n8');
      expect(after.nodes.find((n) => n.id === 'n8')).toEqual({ id: 'n8', kind: 'leaf', text: '' });
      expect(after.nextNodeSeq).toBe(9);
      // The If still has exactly its Yes and No branch, in order.
      expect(childEdges(after, 'n2').map((e) => e.label)).toEqual(['Yes', 'No']);
    });

    it('never reuses an id: delete then add allocates past every id ever handed out', () => {
      const deleted = tree(deleteSubtree(sample(), 'n3')); // n3,n5,n6,n7 gone; n8 created
      const regrown = tree(changeKind(deleted, 'n8', 'switch')); // n9, n10
      const ids = regrown.nodes.map((n) => n.id);
      for (const gone of ['n3', 'n5', 'n6', 'n7']) expect(ids).not.toContain(gone);
      expect(ids).toEqual(expect.arrayContaining(['n8', 'n9', 'n10']));
      expect(regrown.nextNodeSeq).toBe(11);
    });

    it('does not hand out an existing id even when nextNodeSeq is stale', () => {
      const stale = { ...sample(), nextNodeSeq: 3 };
      const after = tree(deleteSubtree(stale, 'n4'));
      const created = after.nodes.map((n) => n.id).filter((id) => !stale.nodes.some((s) => s.id === id));
      expect(created).toEqual(['n8']);
      expect(new Set(after.nodes.map((n) => n.id)).size).toBe(after.nodes.length);
    });

    it('drops the layout entries of removed nodes only', () => {
      const after = tree(deleteSubtree(sample(), 'n3'));
      expect(after.layout).toEqual({ n2: { x: 3, y: 4 } });
    });

    it('refuses to delete Start or a node that does not exist', () => {
      expect(error(deleteSubtree(sample(), 'n1'))).toMatch(/Start/);
      expect(error(deleteSubtree(sample(), 'n99'))).toMatch(/n99/);
    });

    it('survives a cyclic (corrupt) definition without looping forever', () => {
      const cyclic = { ...sample(), edges: [...sample().edges, { id: 'n5-n3', from: 'n5', to: 'n3', label: 'x', order: 0 }] };
      expect(descendants(cyclic, 'n3')).toEqual(new Set(['n5', 'n6', 'n7']));
      expect(() => deleteSubtree(cyclic, 'n3')).not.toThrow();
    });
  });

  describe('switch branches', () => {
    it('adds an unlabelled branch at the end, with a new leaf', () => {
      const after = tree(addBranch(sample(), 'n3'));
      const branches = childEdges(after, 'n3');
      expect(branches.map((e) => e.label)).toEqual(['<1000', '1000-5000', '>5000', '']);
      expect(branches[3]).toMatchObject({ id: 'n3-n8', to: 'n8', order: 3 });
      expect(after.nextNodeSeq).toBe(9);
    });

    it('refuses to add a branch to an If, a leaf or Start (their branches are fixed)', () => {
      expect(error(addBranch(sample(), 'n2'))).toMatch(/Switch/);
      expect(error(addBranch(sample(), 'n4'))).toMatch(/Switch/);
      expect(error(addBranch(sample(), 'n1'))).toMatch(/Switch/);
    });

    it('removes a branch with its subtree', () => {
      const after = tree(removeBranch(sample(), 'n3-n7'));
      expect(childEdges(after, 'n3').map((e) => e.label)).toEqual(['<1000', '1000-5000']);
      expect(after.nodes.some((n) => n.id === 'n7')).toBe(false);
    });

    it('keeps at least two branches on a Switch', () => {
      const two = tree(removeBranch(sample(), 'n3-n7'));
      expect(error(removeBranch(two, 'n3-n6'))).toMatch(/at least two/);
    });

    it('refuses to remove an If branch or the Start edge', () => {
      expect(error(removeBranch(sample(), 'n2-n4'))).toMatch(/Switch/);
      expect(error(removeBranch(sample(), 'n1-n2'))).toMatch(/Switch/);
      expect(error(removeBranch(sample(), 'nope'))).toMatch(/does not exist/);
    });

    it('edits only Switch labels; If branches stay Yes / No', () => {
      const after = tree(setEdgeLabel(sample(), 'n3-n5', '< 500'));
      expect(after.edges.find((e) => e.id === 'n3-n5')!.label).toBe('< 500');
      expect(error(setEdgeLabel(sample(), 'n2-n3', 'Maybe'))).toMatch(/Switch/);
      expect(error(setEdgeLabel(sample(), 'n1-n2', 'x'))).toMatch(/Switch/);
    });
  });

  describe('changeKind', () => {
    it('leaf → If grows fixed Yes / No branches with empty leaves', () => {
      const after = tree(changeKind(sample(), 'n4', 'if'));
      expect(after.nodes.find((n) => n.id === 'n4')).toEqual({ id: 'n4', kind: 'if', text: 'Receive the shipment as normal' });
      expect(childEdges(after, 'n4').map((e) => [e.label, e.to])).toEqual([['Yes', 'n8'], ['No', 'n9']]);
    });

    it('leaf → Switch grows two unlabelled branches (labels must be typed)', () => {
      const after = tree(changeKind(sample(), 'n4', 'switch'));
      expect(childEdges(after, 'n4').map((e) => e.label)).toEqual(['', '']);
    });

    it('decision → leaf removes the whole subtree', () => {
      const after = tree(changeKind(sample(), 'n2', 'leaf'));
      expect(after.nodes.map((n) => n.id)).toEqual(['n1', 'n2']);
      expect(after.edges.map((e) => e.id)).toEqual(['n1-n2']);
    });

    it('If → Switch keeps the children and labels', () => {
      const after = tree(changeKind(sample(), 'n2', 'switch'));
      expect(childEdges(after, 'n2').map((e) => [e.label, e.to])).toEqual([['Yes', 'n3'], ['No', 'n4']]);
      expect(after.nodes).toHaveLength(sample().nodes.length);
    });

    it('Switch → If keeps the first two branches, relabels them Yes / No, drops the rest', () => {
      const after = tree(changeKind(sample(), 'n3', 'if'));
      expect(childEdges(after, 'n3').map((e) => [e.label, e.to, e.order])).toEqual([['Yes', 'n5', 0], ['No', 'n6', 1]]);
      expect(removedNodeIds(sample(), after)).toEqual(['n7']);
    });

    it('Switch → If with a single (invalid) branch adds the missing No', () => {
      const one = { ...sample(), edges: sample().edges.filter((e) => e.id !== 'n3-n6' && e.id !== 'n3-n7') };
      const after = tree(changeKind(one, 'n3', 'if'));
      expect(childEdges(after, 'n3').map((e) => e.label)).toEqual(['Yes', 'No']);
    });

    it('is a no-op for the same kind and refuses Start either way', () => {
      expect(tree(changeKind(sample(), 'n3', 'switch'))).toEqual(sample());
      expect(error(changeKind(sample(), 'n1', 'if'))).toMatch(/Start/);
      expect(error(changeKind(sample(), 'n4', 'start'))).toMatch(/Start/);
    });
  });

  it('sets node text but never on Start', () => {
    expect(tree(setNodeText(sample(), 'n5', 'Refuse')).nodes.find((n) => n.id === 'n5')!.text).toBe('Refuse');
    expect(error(setNodeText(sample(), 'n1', 'x'))).toMatch(/Start/);
  });

  it('orders nodes top-down from Start, unreachable ones last', () => {
    const orphan = { ...sample(), nodes: [{ id: 'n9', kind: 'leaf' as const, text: '' }, ...sample().nodes] };
    expect(topDownOrder(orphan)).toEqual(['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n9']);
  });

  it('setEdgeFallback: one fallback per Switch, never on an If; new branches record that they are not one', () => {
    const d = sampleDefinition();
    const once = setEdgeFallback(d, 'n3-n7', true);
    if (!once.ok) throw new Error(once.error);
    const twice = setEdgeFallback(once.tree, 'n3-n6', true);
    if (!twice.ok) throw new Error(twice.error);
    expect(twice.tree.edges.filter((e) => e.fallback).map((e) => e.id)).toEqual(['n3-n6']);
    expect(setEdgeFallback(d, 'n2-n3', true).ok).toBe(false);
    const added = addBranch(d, 'n3');
    if (!added.ok) throw new Error(added.error);
    expect(added.tree.edges.at(-1)!.fallback).toBe(false);
  });
});
