/**
 * Pure editing operations on a process decision tree (design §8.1–8.2).
 *
 * The canvas never wires edges freely: because the process is a tree, every
 * edit is "add a branch", "change this node's kind", "delete this subtree" or
 * "edit a text / label". Each operation returns a NEW definition (inputs are
 * never mutated) or a reason it can't be applied.
 *
 * Node ids `n1, n2, …` are allocated from `nextNodeSeq` and are never reused,
 * even after deletion, so stale NodeLogic can never attach to a new node.
 */
import { isWorkflowEnabled } from '../core/features';
import type { DefinitionInput, NodeKind, ProcessEdge, ProcessNode } from '../services/process.models';
import { LIMITS } from '../services/process.models';

export type TreeEdit = { ok: true; tree: DefinitionInput } | { ok: false; error: string };

export const YES_LABEL = 'Yes';
export const NO_LABEL = 'No';

const ok = (tree: DefinitionInput): TreeEdit => ({ ok: true, tree });
const fail = (error: string): TreeEdit => ({ ok: false, error });

/** A brand-new process: Start, plus one empty recommendation to grow from. */
export function newDefinition(): DefinitionInput {
  return {
    itemName: '',
    description: '',
    binding: { impactedObjectType: '' },
    poolSize: LIMITS.poolSizeDefault,
    sqlGenerator: 'assistant',
    nodes: [
      { id: 'n1', kind: 'start', text: '' },
      { id: 'n2', kind: 'leaf', text: '' },
    ],
    edges: [{ id: edgeId('n1', 'n2'), from: 'n1', to: 'n2', label: '', order: 0 }],
    nextNodeSeq: 3,
  };
}

export function edgeId(from: string, to: string): string {
  return `${from}-${to}`;
}

export function findNode(tree: DefinitionInput, id: string): ProcessNode | undefined {
  return tree.nodes.find((n) => n.id === id);
}

export function startNode(tree: DefinitionInput): ProcessNode | undefined {
  return tree.nodes.find((n) => n.kind === 'start');
}

/** Outgoing edges of a node, in branch order. */
export function childEdges(tree: DefinitionInput, nodeId: string): ProcessEdge[] {
  return tree.edges.filter((e) => e.from === nodeId).sort((a, b) => a.order - b.order);
}

export function parentEdge(tree: DefinitionInput, nodeId: string): ProcessEdge | undefined {
  return tree.edges.find((e) => e.to === nodeId);
}

/** Every node below `nodeId` (not including it). Cycle-safe. */
export function descendants(tree: DefinitionInput, nodeId: string): Set<string> {
  const seen = new Set<string>();
  const stack = childEdges(tree, nodeId).map((e) => e.to);
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id) || id === nodeId) continue;
    seen.add(id);
    stack.push(...childEdges(tree, id).map((e) => e.to));
  }
  return seen;
}

/** Node ids top-down (breadth-first from Start), then any unreachable ones. */
export function topDownOrder(tree: DefinitionInput): string[] {
  const start = startNode(tree);
  const order: string[] = [];
  const seen = new Set<string>();
  const queue = start ? [start.id] : [];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
    queue.push(...childEdges(tree, id).map((e) => e.to));
  }
  return [...order, ...tree.nodes.map((n) => n.id).filter((id) => !seen.has(id))];
}

/** Ids present before an edit and gone after it. */
export function removedNodeIds(before: DefinitionInput, after: DefinitionInput): string[] {
  const kept = new Set(after.nodes.map((n) => n.id));
  return before.nodes.map((n) => n.id).filter((id) => !kept.has(id));
}

/**
 * The next free sequence number. Normally `nextNodeSeq`, but never at or below
 * an id already in the tree, so a definition with a stale counter still can't
 * hand out an id twice.
 */
function nextSeq(tree: DefinitionInput): number {
  const highest = tree.nodes.reduce((max, n) => {
    const m = /^n(\d+)$/.exec(n.id);
    return m ? Math.max(max, Number(m[1])) : max;
  }, 0);
  return Math.max(tree.nextNodeSeq, highest + 1);
}

/** Append `count` empty leaves under `parentId` with the given labels. */
function withNewLeaves(tree: DefinitionInput, parentId: string, labels: string[]): DefinitionInput {
  let seq = nextSeq(tree);
  const firstOrder = childEdges(tree, parentId).reduce((max, e) => Math.max(max, e.order + 1), 0);
  const nodes: ProcessNode[] = [];
  const edges: ProcessEdge[] = [];
  labels.forEach((label, i) => {
    const id = `n${seq++}`;
    nodes.push({ id, kind: 'leaf', text: '' });
    // Every edge says whether it is the fallback (never inferred from its label).
    edges.push({ id: edgeId(parentId, id), from: parentId, to: id, label, order: firstOrder + i, fallback: false });
  });
  return { ...tree, nodes: [...tree.nodes, ...nodes], edges: [...tree.edges, ...edges], nextNodeSeq: seq };
}

/** Drop nodes (and every edge touching them, and their layout entries). */
function withoutNodes(tree: DefinitionInput, ids: Set<string>): DefinitionInput {
  if (!ids.size) return tree;
  const layout = tree.layout
    ? Object.fromEntries(Object.entries(tree.layout).filter(([id]) => !ids.has(id)))
    : undefined;
  return {
    ...tree,
    nodes: tree.nodes.filter((n) => !ids.has(n.id)),
    edges: tree.edges.filter((e) => !ids.has(e.from) && !ids.has(e.to)),
    ...(layout ? { layout } : {}),
  };
}

function withSubtreesRemoved(tree: DefinitionInput, rootIds: string[]): DefinitionInput {
  const ids = new Set<string>();
  for (const root of rootIds) {
    ids.add(root);
    descendants(tree, root).forEach((d) => ids.add(d));
  }
  return withoutNodes(tree, ids);
}

function mapNode(tree: DefinitionInput, id: string, fn: (n: ProcessNode) => ProcessNode): DefinitionInput {
  return { ...tree, nodes: tree.nodes.map((n) => (n.id === id ? fn(n) : n)) };
}

function mapEdge(tree: DefinitionInput, id: string, fn: (e: ProcessEdge) => ProcessEdge): DefinitionInput {
  return { ...tree, edges: tree.edges.map((e) => (e.id === id ? fn(e) : e)) };
}

export function setNodeText(tree: DefinitionInput, nodeId: string, text: string): TreeEdit {
  const node = findNode(tree, nodeId);
  if (!node) return fail(`Node ${nodeId} does not exist.`);
  if (node.kind === 'start') return fail('The Start node has no text.');
  return ok(mapNode(tree, nodeId, (n) => ({ ...n, text })));
}

/**
 * Rename a Switch branch, or reword a Workflow option. If branches are fixed to Yes/No,
 * and Start's edge has no label.
 */
export function setEdgeLabel(tree: DefinitionInput, id: string, label: string): TreeEdit {
  const edge = tree.edges.find((e) => e.id === id);
  if (!edge) return fail(`Branch ${id} does not exist.`);
  const from = findNode(tree, edge.from);
  if (from?.kind !== 'switch' && from?.kind !== 'workflow') return fail('Only a Switch branch or a Workflow option can be edited.');
  return ok(mapEdge(tree, id, (e) => ({ ...e, label })));
}

/** A Workflow option's key: its branch position, A, B, C… (the backend's workflowOptionKey). */
export function optionKey(index: number): string {
  return String.fromCharCode(65 + index);
}

/** A Workflow node's options in order, each with its key. */
export function workflowOptions(tree: DefinitionInput, nodeId: string): { key: string; text: string; edge: ProcessEdge }[] {
  return childEdges(tree, nodeId).map((edge, i) => ({ key: optionKey(i), text: edge.label, edge }));
}

/**
 * Make a Switch branch its fallback (taken when no other branch matches), or a
 * normal branch again. A Switch has at most one: making one the fallback makes
 * the others normal.
 */
export function setEdgeFallback(tree: DefinitionInput, id: string, fallback: boolean): TreeEdit {
  const edge = tree.edges.find((e) => e.id === id);
  if (!edge) return fail(`Branch ${id} does not exist.`);
  if (findNode(tree, edge.from)?.kind !== 'switch') return fail('Only a Switch has a fallback branch.');
  return ok({
    ...tree,
    edges: tree.edges.map((e) => (e.id === id ? { ...e, fallback } : fallback && e.from === edge.from && e.fallback ? { ...e, fallback: false } : e)),
  });
}

/** Add an empty recommendation on a new branch of a Switch, or a new option of a Workflow. */
export function addBranch(tree: DefinitionInput, switchId: string, label = ''): TreeEdit {
  const node = findNode(tree, switchId);
  if (!node) return fail(`Node ${switchId} does not exist.`);
  if (node.kind === 'workflow') {
    if (childEdges(tree, switchId).length >= LIMITS.workflowOptionsMax) return fail(`A Workflow can have at most ${LIMITS.workflowOptionsMax} options.`);
    return ok(withNewLeaves(tree, switchId, [label]));
  }
  if (node.kind !== 'switch') return fail('Branches can only be added to a Switch.');
  return ok(withNewLeaves(tree, switchId, [label]));
}

/**
 * Remove a Switch branch, or a Workflow option, and everything below it. Both keep at
 * least two. The options after a removed one move up a letter (keys are positions).
 */
export function removeBranch(tree: DefinitionInput, id: string): TreeEdit {
  const edge = tree.edges.find((e) => e.id === id);
  if (!edge) return fail(`Branch ${id} does not exist.`);
  const kind = findNode(tree, edge.from)?.kind;
  if (kind !== 'switch' && kind !== 'workflow') return fail('Only a Switch branch or a Workflow option can be removed.');
  if (childEdges(tree, edge.from).length <= 2) return fail(kind === 'workflow' ? 'A Workflow needs at least two options.' : 'A Switch needs at least two branches.');
  return ok(withSubtreesRemoved(tree, [edge.to]));
}

/**
 * Delete a node and its whole subtree. The branch that led to it stays (an If
 * always has Yes and No) and now ends in a fresh, empty recommendation.
 */
export function deleteSubtree(tree: DefinitionInput, nodeId: string): TreeEdit {
  const node = findNode(tree, nodeId);
  if (!node) return fail(`Node ${nodeId} does not exist.`);
  if (node.kind === 'start') return fail('The Start node cannot be deleted.');
  const incoming = parentEdge(tree, nodeId);
  const pruned = withSubtreesRemoved(tree, [nodeId]);
  if (!incoming) return ok(pruned);
  const seq = nextSeq(tree);
  const leafId = `n${seq}`;
  return ok({
    ...pruned,
    nodes: [...pruned.nodes, { id: leafId, kind: 'leaf', text: '' }],
    edges: [...pruned.edges, { ...incoming, id: edgeId(incoming.from, leafId), to: leafId }],
    nextNodeSeq: seq + 1,
  });
}

/**
 * Change a node's kind, keeping its id and text:
 *  - leaf → If: adds empty Yes / No recommendations; leaf → Switch: two unlabelled branches;
 *  - If ↔ Switch keeps the children (Switch → If keeps the first two, relabelled Yes / No);
 *  - If / Switch → leaf removes the whole subtree.
 */
export function changeKind(tree: DefinitionInput, nodeId: string, kind: NodeKind): TreeEdit {
  const node = findNode(tree, nodeId);
  if (!node) return fail(`Node ${nodeId} does not exist.`);
  if (node.kind === 'start') return fail('The Start node cannot change kind.');
  if (kind === 'start') return fail('A process has exactly one Start node.');
  if (node.kind === kind) return ok(tree);

  const retyped = mapNode(tree, nodeId, (n) => ({ ...n, kind }));
  const children = childEdges(tree, nodeId);
  if (kind === 'leaf') return ok(withSubtreesRemoved(retyped, children.map((e) => e.to)));
  if (node.kind === 'leaf') {
    return ok(withNewLeaves(retyped, nodeId, kind === 'if' ? [YES_LABEL, NO_LABEL] : ['', '']));
  }
  // A Workflow's branches are its options: no fallback, at most six.
  if (kind === 'workflow') {
    const pruned = withSubtreesRemoved(retyped, children.slice(LIMITS.workflowOptionsMax).map((e) => e.to));
    return ok({ ...pruned, edges: pruned.edges.map((e) => (e.from === nodeId ? { ...e, fallback: false } : e)) });
  }
  if (kind === 'switch') return ok(retyped);
  return ok(switchToIf(retyped, nodeId, children));
}

function switchToIf(tree: DefinitionInput, nodeId: string, children: ProcessEdge[]): DefinitionInput {
  const keep = children.slice(0, 2);
  const pruned = withSubtreesRemoved(tree, children.slice(2).map((e) => e.to));
  const labels = [YES_LABEL, NO_LABEL];
  const relabelled: DefinitionInput = {
    ...pruned,
    edges: pruned.edges.map((e) => {
      const i = keep.findIndex((k) => k.id === e.id);
      return i < 0 ? e : { ...e, label: labels[i]!, order: i, fallback: false };
    }),
  };
  return keep.length < 2 ? withNewLeaves(relabelled, nodeId, labels.slice(keep.length)) : relabelled;
}

/** The kinds a node may be changed to (Start is fixed). Workflows may follow one another on a path. */
export function kindOptions(node: ProcessNode): NodeKind[] {
  if (node.kind === 'start') return [];
  // Human decision only when this install offers it (WORKFLOW_ENABLED), or to keep a node that already is one.
  return isWorkflowEnabled() || node.kind === 'workflow' ? ['if', 'switch', 'workflow', 'leaf'] : ['if', 'switch', 'leaf'];
}

export const KIND_LABELS: Record<NodeKind, string> = {
  start: 'Start',
  if: 'If',
  switch: 'Switch',
  workflow: 'Human decision',
  leaf: 'Recommendation',
};
