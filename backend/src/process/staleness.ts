/**
 * What a change on the canvas invalidates (design §12.3). Two hashes per node:
 *  - logicHash: what the interpretation depends on — the node's text and kind,
 *    the bound type, the edge kind and (for categorical switches) its labels;
 *  - pathHash: the ancestors' confirmed logic, in path order.
 * Leaf text, numeric/Yes-No labels, variable names and the pool size are not in
 * either hash, so changing them needs no AI — only a regenerate.
 */
import { createHash } from 'node:crypto';
import type { NodeLogic, NodeLogicMap, ProcessDefinition } from './process-definition.model.js';
import type { NodeStatus } from './api-models.js';
import { buildTree, decisionAncestorsOf, isDecision, workflowOptionsOf, type ProcessTree } from './process-tree.js';
import { decisionEdges, validateLogic } from './process-validator.js';
import { markersIn, parseMarker } from './sql/markers.js';
import { logicQueries } from './process-validator.js';

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function edgeKind(tree: ProcessTree, nodeId: string): { kind: string; labels: string[] } {
  const node = tree.nodes.get(nodeId);
  if (node?.kind === 'if') return { kind: 'yesno', labels: [] };
  // A workflow's value is the chosen key: rewording an option changes nothing below it.
  if (node?.kind === 'workflow') return { kind: 'workflow', labels: workflowOptionsOf(tree, nodeId).map((o) => o.key) };
  const d = decisionEdges(tree, nodeId);
  if (d.answerType === 'label') return { kind: 'categorical', labels: [...d.labels].map((l) => l.toUpperCase()).sort() };
  return { kind: d.answerType === 'number' ? 'numeric' : 'unknown', labels: [] };
}

export function computeLogicHash(def: ProcessDefinition, nodeId: string, tree = buildTree(def)): string {
  const node = tree.nodes.get(nodeId);
  const ek = edgeKind(tree, nodeId);
  return sha256(
    JSON.stringify({
      text: (node?.text ?? '').trim(),
      kind: node?.kind ?? '',
      binding: def.binding.impactedObjectType,
      edgeKind: ek.kind,
      labels: ek.labels,
    }),
  );
}

export function computePathHash(def: ProcessDefinition, logic: NodeLogicMap, nodeId: string, tree = buildTree(def)): string {
  const path = decisionAncestorsOf(tree, nodeId).map((id) => {
    const l = logic[id];
    return [id, computeLogicHash(def, id, tree), l?.question ?? '', l?.source.by ?? ''];
  });
  return sha256(JSON.stringify(path));
}

/** Ancestors a node's SQL actually uses: node values, outputs, composed sets. */
export function referencedAncestors(logic: NodeLogic): string[] {
  const refs = new Set<string>(logic.refersTo ?? []);
  for (const q of logicQueries(logic)) {
    for (const m of markersIn(q.sql)) {
      const r = parseMarker(m);
      if (r && r !== 'record' && (r.from === 'node' || r.from === 'output')) refs.add(r.nodeId);
    }
  }
  const qs = logic.query.shape === 'compound' ? logic.query.clauses.map((c) => c.query) : [logic.query];
  for (const q of qs) if (q.shape === 'composed') refs.add(q.over);
  return [...refs];
}

export interface StalenessInputs {
  /** Current sha of each memory document by uid; a missing uid means the memory was deleted. */
  memoryShas?: ReadonlyMap<string, string>;
  /** Nodes whose frozen SQL no longer prepares (from the plan). */
  brokenSql?: ReadonlyMap<string, string>;
  /** The bound table has records now (from the plan): nodes confirmed without data must be previewed. */
  boundHasRecords?: boolean;
}

/** The status of every decision node (§12.3 matrix). */
export function nodeStatuses(
  def: ProcessDefinition,
  logic: NodeLogicMap,
  drafts: NodeLogicMap = {},
  inputs: StalenessInputs = {},
): Record<string, NodeStatus> {
  const tree = buildTree(def);
  const out: Record<string, NodeStatus> = {};
  for (const node of def.nodes) {
    if (!isDecision(node)) continue;
    const id = node.id;
    const l = logic[id];
    const hasDraft = !!drafts[id];
    const status = (s: NodeStatus['status'], reason?: string): NodeStatus => ({ nodeId: id, status: s, ...(reason ? { reason } : {}), hasDraft });
    if (!l) {
      out[id] = status('unconfirmed');
      continue;
    }
    if (inputs.brokenSql?.has(id)) {
      out[id] = status('re-resolve', `Its SQL no longer runs in SCO (${inputs.brokenSql.get(id)}).`);
      continue;
    }
    if (l.logicHash !== computeLogicHash(def, id, tree)) {
      out[id] = status('re-resolve', 'Its wording, branches or impacted object type changed since it was tested.');
      continue;
    }
    const problems = validateLogic(def, logic, l).filter((p) => p.severity === 'error');
    if (problems.some((p) => ['NOT_ANCESTOR', 'NO_OUTPUT', 'COMPOSE_OVER_SET', 'COMPOSE_STALE', 'ANSWER_TYPE', 'TEMPLATE_YES_NO', 'LABELS', 'ANCESTOR_UNCONFIRMED'].includes(p.code))) {
      out[id] = status('re-resolve', problems[0]!.message);
      continue;
    }
    if (l.pathHash !== computePathHash(def, logic, id, tree)) {
      out[id] = status('re-test', 'A decision above it changed, or it moved.');
      continue;
    }
    const regenerated = referencedAncestors(l).filter((a) => logic[a] && logic[a]!.confirmedAt > l.confirmedAt);
    if (regenerated.length) {
      out[id] = status('re-preview', `${regenerated.join(', ')} got new SQL after it was tested.`);
      continue;
    }
    const changedMemory = (l.memoryRefs ?? []).find((m) => inputs.memoryShas && inputs.memoryShas.get(m.uid) !== m.docSha);
    if (changedMemory) {
      out[id] = status('re-confirm', `The SCO AI memory it relies on ("${changedMemory.excerpt.slice(0, 60)}") changed or was deleted.`);
      continue;
    }
    if (l.preview?.noData && inputs.boundHasRecords) {
      out[id] = {
        ...status('re-preview', `It was tested while ${def.binding.impactedObjectType} had no records; it has records now.`),
        noData: true,
      };
      continue;
    }
    out[id] = l.preview?.noData ? { ...status('confirmed'), noData: true } : status('confirmed');
  }
  return out;
}
