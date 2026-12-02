import type { DefinitionInput } from '../services/process.models';
import { branchChipLabel, workflowKeys } from '../services/process.models';
import { addBranch, changeKind, kindOptions, removeBranch, setEdgeFallback, setEdgeLabel, workflowOptions } from './tree-ops';
import { setWorkflowEnabled } from '../core/features';
// These specs cover Human decision nodes: this install offers them (WORKFLOW_ENABLED=1) unless a test says not.
beforeEach(() => setWorkflowEnabled(true));
afterEach(() => setWorkflowEnabled(false));


/** n2 (If) Yes → n3 workflow (A Approve → n5, B Reject → n6); n2 No → n4. */
function tree(): DefinitionInput {
  return {
    itemName: 'ApprovalBP',
    binding: { impactedObjectType: 'SupplyShipment' },
    poolSize: 2,
    sqlGenerator: 'mock',
    nextNodeSeq: 7,
    nodes: [
      { id: 'n1', kind: 'start', text: '' },
      { id: 'n2', kind: 'if', text: 'More shipments today' },
      { id: 'n3', kind: 'workflow', text: 'Approve expediting?' },
      { id: 'n4', kind: 'leaf', text: 'Receive' },
      { id: 'n5', kind: 'leaf', text: 'Book air freight' },
      { id: 'n6', kind: 'leaf', text: 'Wait' },
    ],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0, fallback: false },
      { id: 'e2', from: 'n2', to: 'n4', label: 'No', order: 0, fallback: false },
      { id: 'e3', from: 'n2', to: 'n3', label: 'Yes', order: 1, fallback: false },
      { id: 'e4', from: 'n3', to: 'n5', label: 'Approve', order: 0, fallback: false },
      { id: 'e5', from: 'n3', to: 'n6', label: 'Reject', order: 1, fallback: false },
    ],
  } as DefinitionInput;
}

const ok = (r: ReturnType<typeof addBranch>) => {
  if (!r.ok) throw new Error(r.error);
  return r.tree;
};

describe('Workflow options are its branches', () => {
  it('are lettered A, B, … by branch order', () => {
    expect(workflowOptions(tree(), 'n3').map((o) => [o.key, o.text])).toEqual([['A', 'Approve'], ['B', 'Reject']]);
    expect([...workflowKeys(tree().nodes, tree().edges)]).toEqual([['e4', 'A'], ['e5', 'B']]);
  });

  it('the canvas chip shows the key and the text', () => {
    expect(branchChipLabel({ label: 'Approve' }, 'A')).toBe('A · Approve');
    expect(branchChipLabel({ label: '  ' }, 'C')).toBe('C · option?');
    expect(branchChipLabel({ label: 'Late' }, undefined)).toBe('Late');
    expect(branchChipLabel({ label: 'x', fallback: true }, undefined)).toBe('Otherwise');
  });

  it('+ Add option adds an empty option with a new recommendation, up to six', () => {
    let t = ok(addBranch(tree(), 'n3'));
    expect(workflowOptions(t, 'n3').map((o) => o.key)).toEqual(['A', 'B', 'C']);
    expect(t.nodes.find((n) => n.id === workflowOptions(t, 'n3')[2]!.edge.to)?.kind).toBe('leaf');
    t = ok(addBranch(t, 'n3'));
    t = ok(addBranch(t, 'n3'));
    t = ok(addBranch(t, 'n3'));
    expect(workflowOptions(t, 'n3')).toHaveLength(6);
    const seventh = addBranch(t, 'n3');
    expect(seventh.ok).toBe(false);
    if (!seventh.ok) expect(seventh.error).toContain('at most 6 options');
  });

  it('removing an option takes its subtree and moves the later ones up a letter; two always stay', () => {
    const three = ok(addBranch(tree(), 'n3', 'Escalate'));
    const removed = ok(removeBranch(three, 'e4'));
    expect(workflowOptions(removed, 'n3').map((o) => [o.key, o.text])).toEqual([['A', 'Reject'], ['B', 'Escalate']]);
    expect(removed.nodes.some((n) => n.id === 'n5')).toBe(false);
    const last = removeBranch(removed, removed.edges.find((e) => e.label === 'Reject')!.id);
    expect(last.ok).toBe(false);
    if (!last.ok) expect(last.error).toBe('A Workflow needs at least two options.');
  });

  it('an option can be reworded, but never be a fallback', () => {
    expect(ok(setEdgeLabel(tree(), 'e5', 'Reject it')).edges.find((e) => e.id === 'e5')!.label).toBe('Reject it');
    expect(setEdgeFallback(tree(), 'e5', true).ok).toBe(false);
  });
});

describe('changing a node to or from Workflow', () => {
  it('a recommendation becomes a Workflow with two empty options', () => {
    const t = ok(changeKind(tree(), 'n4', 'workflow'));
    expect(t.nodes.find((n) => n.id === 'n4')!.kind).toBe('workflow');
    expect(workflowOptions(t, 'n4').map((o) => [o.key, o.text])).toEqual([['A', ''], ['B', '']]);
  });

  it('a Switch keeps its branches as options, without its fallback and beyond six', () => {
    const sw: DefinitionInput = {
      ...tree(),
      nodes: tree().nodes.map((n) => (n.id === 'n3' ? { ...n, kind: 'switch' as const } : n)),
      edges: tree().edges.map((e) => (e.id === 'e5' ? { ...e, fallback: true } : e)),
    };
    const t = ok(changeKind(sw, 'n3', 'workflow'));
    expect(t.edges.filter((e) => e.from === 'n3').every((e) => !e.fallback)).toBe(true);
    expect(workflowOptions(t, 'n3').map((o) => o.text)).toEqual(['Approve', 'Reject']);
  });

  it('a Workflow becomes a Switch keeping its branches, or a recommendation dropping them', () => {
    expect(ok(changeKind(tree(), 'n3', 'switch')).edges.filter((e) => e.from === 'n3').map((e) => e.label)).toEqual(['Approve', 'Reject']);
    const leaf = ok(changeKind(tree(), 'n3', 'leaf'));
    expect(leaf.nodes.some((n) => n.id === 'n5' || n.id === 'n6')).toBe(false);
  });

  it('Workflow is offered everywhere, also below another one: different people decide in turn', () => {
    const t = tree();
    for (const id of ['n2', 'n3', 'n4', 'n5', 'n6']) expect(kindOptions(t.nodes.find((n) => n.id === id)!), id).toContain('workflow');
    const second = ok(changeKind(t, 'n5', 'workflow'));
    expect(workflowOptions(second, 'n5').map((o) => o.key)).toEqual(['A', 'B']);
  });
});
