/**
 * Read-only tree navigation over a ProcessDefinition. The definition is a tree
 * (one Start, one incoming edge per other node), so "ancestors" are exactly the
 * nodes that always run before a node on its path.
 */
import type { ProcessDefinition, ProcessEdge, ProcessNode } from './process-definition.model.js';

export interface ProcessTree {
  nodes: ReadonlyMap<string, ProcessNode>;
  /** The single incoming edge of each non-start node (the first, if the tree is invalid). */
  incoming: ReadonlyMap<string, ProcessEdge>;
  /** Outgoing edges per node, in `order`. */
  outgoing: ReadonlyMap<string, ProcessEdge[]>;
  start: ProcessNode | null;
}

export function buildTree(def: Pick<ProcessDefinition, 'nodes' | 'edges'>): ProcessTree {
  const nodes = new Map(def.nodes.map((n) => [n.id, n]));
  const incoming = new Map<string, ProcessEdge>();
  const outgoing = new Map<string, ProcessEdge[]>();
  for (const e of def.edges) {
    if (!incoming.has(e.to)) incoming.set(e.to, e);
    outgoing.set(e.from, [...(outgoing.get(e.from) ?? []), e]);
  }
  for (const [k, list] of outgoing) outgoing.set(k, [...list].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)));
  const start = def.nodes.find((n) => n.kind === 'start') ?? null;
  return { nodes, incoming, outgoing, start };
}

/** Ancestor node ids of `nodeId`, from the Start node down to its parent. */
export function ancestorsOf(tree: ProcessTree, nodeId: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>([nodeId]);
  let cur = tree.incoming.get(nodeId);
  while (cur && !seen.has(cur.from)) {
    out.unshift(cur.from);
    seen.add(cur.from);
    cur = tree.incoming.get(cur.from);
  }
  return out;
}

/**
 * The ancestors whose value a node may use, in path order: decisions, and workflow
 * nodes (their value is the chosen option's key). No Start.
 */
export function decisionAncestorsOf(tree: ProcessTree, nodeId: string): string[] {
  return ancestorsOf(tree, nodeId).filter((id) => isValueSource(tree.nodes.get(id)));
}

export function isAncestor(tree: ProcessTree, ancestorId: string, nodeId: string): boolean {
  return ancestorsOf(tree, nodeId).includes(ancestorId);
}

/** Every node below `nodeId` (not including it). */
export function descendantsOf(tree: ProcessTree, nodeId: string): string[] {
  const out: string[] = [];
  const stack = [...(tree.outgoing.get(nodeId) ?? [])].map((e) => e.to);
  const seen = new Set<string>([nodeId]);
  while (stack.length) {
    const id = stack.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    stack.push(...(tree.outgoing.get(id) ?? []).map((e) => e.to));
  }
  return out;
}

/** The edge from a node's parent into it — the branch that leads here. */
export function edgeInto(tree: ProcessTree, nodeId: string): ProcessEdge | undefined {
  return tree.incoming.get(nodeId);
}

/** A node answered by frozen SQL (it has node logic). */
export function isDecision(node: ProcessNode | undefined): boolean {
  return node?.kind === 'if' || node?.kind === 'switch';
}

export function isWorkflow(node: ProcessNode | undefined): boolean {
  return node?.kind === 'workflow';
}

/** A node whose result later nodes may use: a decision's value, or a workflow's chosen option. */
export function isValueSource(node: ProcessNode | undefined): boolean {
  return isDecision(node) || isWorkflow(node);
}

/** A workflow option: its key (A, B, …, by branch order), its text, and the branch it takes. */
export interface WorkflowOption {
  key: string;
  text: string;
  edgeId: string;
  to: string;
}

/** The option key of the branch at position `index` (0 → "A"). */
export function workflowOptionKey(index: number): string {
  return String.fromCharCode(65 + index);
}

/** A workflow node's options, in branch order. */
export function workflowOptionsOf(tree: ProcessTree, nodeId: string): WorkflowOption[] {
  return (tree.outgoing.get(nodeId) ?? []).map((e, i) => ({ key: workflowOptionKey(i), text: e.label.trim(), edgeId: e.id, to: e.to }));
}
