/**
 * Structural validation of a process definition (design §8.2) and of a node's
 * confirmed logic against the tree (§8.2 rules 9–10, §9.5 rules). The backend is
 * the source of truth; the canvas shows the same report as live badges.
 */
import type { AnswerType, NodeLogic, NodeLogicMap, ProcessDefinition, SimpleQuery } from './process-definition.model.js';
import { ITEM_NAME_PATTERN, LIMITS, NODE_ID_PATTERN, VARIABLE_NAME_PATTERN } from './process-definition.model.js';
import type { ValidationIssue, ValidationReport } from './api-models.js';
import {
  categoryValues,
  describePredicate,
  numericGap,
  numericOverlaps,
  parseEdgeLabel,
  predicateFamily,
  type LabelledEdge,
} from './edge-labels.js';
import { ancestorsOf, buildTree, decisionAncestorsOf, isDecision, isWorkflow, workflowOptionsOf, type ProcessTree } from './process-tree.js';
import { isReservedVariableName } from './context-members.js';
import { markersIn, parseMarker } from './sql/markers.js';
import { composeAnswer } from './sql/derive.js';
import { SqlCheckError } from './sql/statement.js';

/** How a decision node's edges are read: its answer type, labelled edges and categories. */
export interface DecisionEdges {
  answerType: AnswerType | null;
  edges: LabelledEdge[];
  /** label type: every literal value the edges mention. */
  labels: string[];
  /** label type: a default or not-equal edge exists, so any value is acceptable. */
  anyLabel: boolean;
  hasDefault: boolean;
  /** numeric switch without default: the first uncovered range, if any. */
  gap: string | null;
  problems: ValidationIssue[];
}

/** Parse a decision node's outgoing edges and derive its answer type (§8.3, §8.4). */
export function decisionEdges(tree: ProcessTree, nodeId: string): DecisionEdges {
  const node = tree.nodes.get(nodeId);
  const out = tree.outgoing.get(nodeId) ?? [];
  const problems: ValidationIssue[] = [];
  const edges: LabelledEdge[] = [];
  const kind = node?.kind === 'if' ? 'if' : 'switch';
  for (const e of out) {
    const parsed = parseEdgeLabel(e.label, kind, e.fallback === true);
    if (!parsed.ok) {
      problems.push({ severity: 'error', code: 'EDGE_LABEL', message: parsed.error, nodeId, edgeId: e.id });
      continue;
    }
    edges.push({ id: e.id, to: e.to, label: e.label, order: e.order, pred: parsed.pred });
  }
  if (node?.kind === 'if') {
    const yes = edges.filter((e) => e.pred.kind === 'yes').length;
    const no = edges.filter((e) => e.pred.kind === 'no').length;
    if (out.length !== 2 || yes !== 1 || no !== 1) {
      problems.push({ severity: 'error', code: 'IF_BRANCHES', message: 'An If needs exactly two branches: one Yes and one No.', nodeId });
    }
    return { answerType: 'boolean', edges, labels: [], anyLabel: false, hasDefault: false, gap: null, problems };
  }

  const families = new Set(edges.map((e) => predicateFamily(e.pred)).filter((f) => f !== 'default'));
  const defaults = edges.filter((e) => e.pred.kind === 'default');
  if (out.length < 2) problems.push({ severity: 'error', code: 'SWITCH_BRANCHES', message: 'A Switch needs at least two branches.', nodeId });
  if (defaults.length > 1) problems.push({ severity: 'error', code: 'SWITCH_DEFAULTS', message: 'A Switch can have only one fallback branch.', nodeId });
  if (families.size > 1) {
    problems.push({
      severity: 'error',
      code: 'SWITCH_MIXED',
      message: 'A Switch’s branches must be all numbers (<1000, 1000-5000, …) or all categories (Late, On time, …), not a mix.',
      nodeId,
    });
  }
  if (families.size === 0 && out.length > 0 && !problems.some((p) => p.code === 'EDGE_LABEL')) {
    problems.push({ severity: 'error', code: 'SWITCH_ONLY_DEFAULT', message: 'A Switch needs at least one branch that is not the fallback.', nodeId });
  }
  const family = families.size === 1 ? [...families][0] : null;
  const hasDefault = defaults.length > 0;
  let gap: string | null = null;
  let labels: string[] = [];
  let anyLabel = false;
  if (family === 'numeric') {
    for (const [a, b] of numericOverlaps(edges)) {
      problems.push({
        severity: 'error',
        code: 'SWITCH_OVERLAP',
        message: `Branches "${a.label}" and "${b.label}" overlap; a value can only take one branch.`,
        nodeId,
        edgeId: b.id,
      });
    }
    if (!hasDefault) {
      gap = numericGap(edges);
      if (gap) {
        problems.push({
          severity: 'warning',
          code: 'SWITCH_GAP',
          message: `No branch covers ${gap}; such a value ends as "No rule matched: review manually". Mark a branch as the fallback to handle it.`,
          nodeId,
        });
      }
    }
  }
  if (family === 'categorical') {
    const seen = new Map<string, string>();
    for (const e of edges) {
      for (const v of categoryValues(e.pred)) {
        const key = v.toUpperCase();
        if (seen.has(key) && e.pred.kind !== 'nes') {
          problems.push({ severity: 'error', code: 'SWITCH_DUPLICATE', message: `"${v}" appears on two branches.`, nodeId, edgeId: e.id });
        }
        seen.set(key, v);
      }
    }
    labels = [...new Set(edges.flatMap((e) => (e.pred.kind === 'nes' ? [] : categoryValues(e.pred))))];
    anyLabel = hasDefault || edges.some((e) => e.pred.kind === 'nes');
  }
  const answerType: AnswerType | null = family === 'numeric' ? 'number' : family === 'categorical' ? 'label' : null;
  return { answerType, edges, labels, anyLabel, hasDefault, gap, problems };
}

export interface ValidateOptions {
  /** Production item names owned by someone else (other cases, other teams). */
  takenItemNames?: ReadonlySet<string>;
  /** Human decision (Workflow) nodes are available (WORKFLOW_ENABLED); default on. */
  workflowEnabled?: boolean;
}

/** Structural rules §8.2 1–8 and 11. */
export function validateDefinition(def: ProcessDefinition, opts: ValidateOptions = {}): ValidationReport {
  const issues: ValidationIssue[] = [];
  const answerTypes: Record<string, AnswerType> = {};
  const edgeMeaning: Record<string, string> = {};
  const err = (code: string, message: string, at: { nodeId?: string; edgeId?: string } = {}) =>
    issues.push({ severity: 'error', code, message, ...at });

  // Human decision nodes, while the feature is off (SC-2864): never saved into a deploy.
  if (opts.workflowEnabled === false) {
    for (const n of def.nodes.filter((x) => x.kind === 'workflow')) {
      err('WORKFLOW_DISABLED', `Human decision nodes are not available in this Workbench: change ${n.id} to another kind.`, { nodeId: n.id });
    }
  }

  // Process settings
  if (!ITEM_NAME_PATTERN.test(def.itemName ?? '')) {
    err('ITEM_NAME', `The process name must be 1–${LIMITS.itemName} characters: letters, digits, spaces, "_", "." or "-".`);
  } else if (opts.takenItemNames?.has(def.itemName)) {
    err('ITEM_NAME_TAKEN', `A production item named "${def.itemName}" already exists and does not belong to this process.`);
  }
  // Required: SCO creates every issue with an impacted object (its data API refuses one without).
  const boundType = def.binding?.impactedObjectType ?? '';
  if (!boundType) {
    err('BINDING', 'Choose the impacted object type: the type of record the issues are about (for example SupplyShipment).');
  } else if (!/^[A-Za-z][A-Za-z0-9]*$/.test(boundType)) {
    err('BINDING', `"${boundType}" is not an SCO object type; choose one from the list.`);
  }
  if (!Number.isInteger(def.poolSize) || def.poolSize < LIMITS.poolSizeMin || def.poolSize > LIMITS.poolSizeMax) {
    err('POOL_SIZE', `Pool size must be a whole number from ${LIMITS.poolSizeMin} to ${LIMITS.poolSizeMax}.`);
  }

  // Ids
  const ids = new Set<string>();
  for (const n of def.nodes) {
    if (!NODE_ID_PATTERN.test(n.id)) err('NODE_ID', `"${n.id}" is not a valid node id.`, { nodeId: n.id });
    else if (Number(n.id.slice(1)) >= def.nextNodeSeq) err('NODE_ID_SEQ', `Node id ${n.id} was not issued by this process.`, { nodeId: n.id });
    if (ids.has(n.id)) err('NODE_DUPLICATE', `Two nodes have the id ${n.id}.`, { nodeId: n.id });
    ids.add(n.id);
  }
  const edgeIds = new Set<string>();
  for (const e of def.edges) {
    if (edgeIds.has(e.id)) err('EDGE_DUPLICATE', `Two branches have the id ${e.id}.`, { edgeId: e.id });
    edgeIds.add(e.id);
    if (!ids.has(e.from) || !ids.has(e.to)) err('EDGE_DANGLING', 'A branch points at a node that does not exist.', { edgeId: e.id });
    if (e.from === e.to) err('EDGE_SELF', 'A branch cannot lead back to its own node.', { edgeId: e.id });
  }

  if (def.nodes.length > LIMITS.nodes) err('TOO_MANY_NODES', `A process can have at most ${LIMITS.nodes} nodes.`);

  // Start + tree shape
  const starts = def.nodes.filter((n) => n.kind === 'start');
  if (starts.length !== 1) err('START_COUNT', 'A process needs exactly one Start node.');
  const tree = buildTree(def);
  const incomingCount = new Map<string, number>();
  for (const e of def.edges) incomingCount.set(e.to, (incomingCount.get(e.to) ?? 0) + 1);
  for (const n of def.nodes) {
    const inCount = incomingCount.get(n.id) ?? 0;
    const outCount = tree.outgoing.get(n.id)?.length ?? 0;
    if (n.kind === 'start') {
      if (inCount > 0) err('START_INCOMING', 'Nothing can lead into the Start node.', { nodeId: n.id });
      if (outCount !== 1) err('START_OUTGOING', 'The Start node needs exactly one next step.', { nodeId: n.id });
      continue;
    }
    if (inCount === 0) err('UNREACHABLE', 'This node is not connected to the tree.', { nodeId: n.id });
    if (inCount > 1) err('SHARED_NODE', 'A node can be reached by only one branch; copy the recommendation instead of sharing it.', { nodeId: n.id });
    if (n.kind === 'leaf') {
      const text = n.text ?? '';
      if (!text.trim()) err('LEAF_EMPTY', 'Write the recommendation.', { nodeId: n.id });
      if (text.length > LIMITS.leafText) err('LEAF_TOO_LONG', `A recommendation can be at most ${LIMITS.leafText} characters (it is ${text.length}).`, { nodeId: n.id });
      if (/[\r\n]/.test(text)) err('LEAF_MULTILINE', 'A recommendation must be a single line.', { nodeId: n.id });
      if (outCount > 0) err('LEAF_OUTGOING', 'A recommendation ends the process; it cannot have branches.', { nodeId: n.id });
    } else if (n.kind === 'workflow') {
      issues.push(...workflowProblems(tree, n.id, n.text ?? ''));
      // A later decision may use the chosen option: one of the keys A, B, …
      answerTypes[n.id] = 'label';
      for (const o of workflowOptionsOf(tree, n.id)) edgeMeaning[o.edgeId] = `the person chooses ${o.key}: ${o.text}`;
    } else {
      const text = n.text ?? '';
      if (!text.trim()) err('DECISION_EMPTY', 'Write the decision as a sentence.', { nodeId: n.id });
      if (text.length > LIMITS.decisionText) err('DECISION_TOO_LONG', `A decision can be at most ${LIMITS.decisionText} characters.`, { nodeId: n.id });
      const d = decisionEdges(tree, n.id);
      issues.push(...d.problems);
      if (d.answerType) answerTypes[n.id] = d.answerType;
      for (const e of d.edges) edgeMeaning[e.id] = describePredicate(e.pred);
    }
  }

  // Reachability, cycles and depth (walk from Start)
  const start = starts[0];
  if (start) {
    const depth = new Map<string, number>([[start.id, 0]]);
    const queue = [start.id];
    while (queue.length) {
      const id = queue.shift()!;
      for (const e of tree.outgoing.get(id) ?? []) {
        if (depth.has(e.to)) {
          err('CYCLE', 'The branches form a loop; a process must be a tree.', { edgeId: e.id });
          continue;
        }
        depth.set(e.to, depth.get(id)! + 1);
        queue.push(e.to);
      }
    }
    for (const n of def.nodes) {
      if (!depth.has(n.id) && n.kind !== 'start' && (incomingCount.get(n.id) ?? 0) > 0) {
        err('UNREACHABLE', 'This node cannot be reached from Start.', { nodeId: n.id });
      }
    }
    const maxDepth = Math.max(0, ...depth.values());
    if (maxDepth > LIMITS.depth) err('TOO_DEEP', `A process can be at most ${LIMITS.depth} steps deep.`);
  }

  const unique = dedupe(issues);
  return { ok: !unique.some((i) => i.severity === 'error'), issues: unique, answerTypes, edgeMeaning };
}

/** A workflow node's own rules (design 2026-11-02 §3): its text and its options. Several may follow one another on a path. */
function workflowProblems(tree: ProcessTree, nodeId: string, text: string): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const err = (code: string, message: string, edgeId?: string) => out.push({ severity: 'error', code, message, nodeId, ...(edgeId ? { edgeId } : {}) });
  if (!text.trim()) err('WORKFLOW_EMPTY', 'Write what the person decides.');
  if (text.length > LIMITS.workflowText) err('WORKFLOW_TOO_LONG', `A workflow task can be at most ${LIMITS.workflowText} characters.`);
  const options = workflowOptionsOf(tree, nodeId);
  if (options.length < LIMITS.workflowOptionsMin || options.length > LIMITS.workflowOptionsMax) {
    err('WORKFLOW_OPTIONS', `A workflow needs ${LIMITS.workflowOptionsMin} to ${LIMITS.workflowOptionsMax} options (it has ${options.length}).`);
  }
  const seen = new Set<string>();
  for (const o of options) {
    if (!o.text) err('WORKFLOW_OPTION_TEXT', `Write option ${o.key}.`, o.edgeId);
    else if (o.text.length > LIMITS.workflowOption) err('WORKFLOW_OPTION_TEXT', `Option ${o.key} can be at most ${LIMITS.workflowOption} characters.`, o.edgeId);
    else if (/[\r\n]/.test(o.text)) err('WORKFLOW_OPTION_TEXT', `Option ${o.key} must be a single line.`, o.edgeId);
    else if (seen.has(o.text.toUpperCase())) err('WORKFLOW_OPTION_TEXT', `Option ${o.key} repeats another option.`, o.edgeId);
    seen.add(o.text.toUpperCase());
  }
  for (const e of tree.outgoing.get(nodeId) ?? []) {
    if (e.fallback) err('WORKFLOW_NO_FALLBACK', 'A workflow has no fallback branch: every branch is an option the person can choose.', e.id);
  }
  return out;
}

function dedupe(issues: ValidationIssue[]): ValidationIssue[] {
  const seen = new Set<string>();
  return issues.filter((i) => {
    const k = `${i.code}|${i.nodeId ?? ''}|${i.edgeId ?? ''}|${i.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Every marker query a node's logic carries (answer, clauses, outputs, evidence). */
export function logicQueries(logic: NodeLogic): { what: string; sql: string; allowRecord?: boolean }[] {
  const out: { what: string; sql: string; allowRecord?: boolean }[] = [];
  const q = logic.query;
  if (q.shape === 'compound') {
    q.clauses.forEach((c, i) => {
      out.push({ what: `clause ${i + 1}`, sql: c.query.answer });
      if (c.query.shape === 'composed') out.push({ what: `clause ${i + 1} condition`, sql: c.query.perRecord, allowRecord: true });
    });
  } else {
    out.push({ what: 'answer', sql: q.answer });
    if (q.shape === 'composed') out.push({ what: 'per-record condition', sql: q.perRecord, allowRecord: true });
  }
  for (const o of logic.outputs ?? []) out.push({ what: `output ${o.name}`, sql: o.sql });
  if (logic.evidence) out.push({ what: 'evidence', sql: logic.evidence });
  return out;
}

/**
 * Check one node's logic against the tree and the other nodes' logic (§8.2
 * rules 9–10, §9.5): the answer type fits the node, labels equal the edges, the
 * variable name is valid and unique, and every node/output parameter and
 * composed set comes from an ANCESTOR whose logic provides it with a usable type.
 */
export function validateLogic(def: ProcessDefinition, all: NodeLogicMap, logic: NodeLogic): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const nodeId = logic.nodeId;
  const err = (code: string, message: string) => issues.push({ severity: 'error', code, message, nodeId });
  const tree = buildTree(def);
  const node = tree.nodes.get(nodeId);
  if (!node || !isDecision(node)) {
    err('LOGIC_NODE', `${nodeId} is not a decision node.`);
    return issues;
  }
  const edges = decisionEdges(tree, nodeId);
  if (edges.answerType && logic.answerType !== edges.answerType) {
    err('ANSWER_TYPE', `${nodeId}'s branches need a ${edges.answerType} answer, but its logic gives a ${logic.answerType}.`);
  }
  if (logic.query.shape === 'compound' && node.kind !== 'if') err('COMPOUND_IF', 'Only an If can combine several conditions.');
  // A template returns the field as it is: an If's value would never be yes or no (always Undetermined).
  if (logic.answerType === 'boolean' && logic.query.shape === 'template') {
    err('TEMPLATE_YES_NO', `${nodeId} is a Yes/No decision, but its SQL only reads ${logic.query.field}, which is never yes or no: it needs new SQL that compares it.`);
  }
  if (logic.answerType === 'label') {
    const want = [...edges.labels].map((l) => l.toUpperCase()).sort();
    const have = [...(logic.labels ?? [])].map((l) => l.toUpperCase()).sort();
    if (want.join('\u0000') !== have.join('\u0000')) err('LABELS', `${nodeId}'s labels must be exactly its branches' values: ${edges.labels.join(', ')}.`);
  }

  if (!VARIABLE_NAME_PATTERN.test(logic.variableName)) {
    err('VARIABLE_NAME', `"${logic.variableName}" is not a valid result variable: start with a lower-case letter, letters and digits only, at most 40.`);
  } else if (isReservedVariableName(logic.variableName)) {
    err('VARIABLE_RESERVED', `"${logic.variableName}" is a name the system already uses; pick another.`);
  } else {
    for (const other of Object.values(all)) {
      if (other.nodeId !== nodeId && other.variableName.toLowerCase() === logic.variableName.toLowerCase() && tree.nodes.has(other.nodeId)) {
        err('VARIABLE_DUPLICATE', `${other.nodeId} already uses the result variable "${logic.variableName}".`);
      }
    }
  }

  const ancestors = new Set(decisionAncestorsOf(tree, nodeId));
  const needAncestor = (ref: string, what: string): NodeLogic | null => {
    if (!ancestors.has(ref)) {
      err('NOT_ANCESTOR', `${what} uses ${ref}, which does not always run before ${nodeId} (it is not on the path to it).`);
      return null;
    }
    if (isWorkflow(tree.nodes.get(ref))) return workflowValueLogic(ref);
    const l = all[ref];
    if (!l) {
      err('ANCESTOR_UNCONFIRMED', `${what} uses ${ref}, which is not confirmed yet; confirm it first.`);
      return null;
    }
    return l;
  };

  for (const q of logicQueries(logic)) {
    for (const m of markersIn(q.sql)) {
      const ref = parseMarker(m);
      if (ref === null) {
        err('UNKNOWN_MARKER', `The ${q.what} uses an unknown parameter :${m}.`);
        continue;
      }
      if (ref === 'record') {
        if (!q.allowRecord) err('RECORD_MARKER', `The ${q.what} uses :record_uid, which only a per-record condition may use.`);
        continue;
      }
      if (ref.from === 'node') {
        const l = needAncestor(ref.nodeId, `The ${q.what}`);
        if (l && l.answerType === 'boolean') err('PARAM_TYPE', `${ref.nodeId} answers yes/no, which cannot be used as a value in SQL.`);
      }
      if (ref.from === 'output') {
        const l = needAncestor(ref.nodeId, `The ${q.what}`);
        if (l && !(l.outputs ?? []).some((o) => o.name === ref.name)) err('NO_OUTPUT', `${ref.nodeId} has no output named ${ref.name}.`);
      }
    }
  }
  const composed = (logic.query.shape === 'compound' ? logic.query.clauses.map((c) => c.query) : [logic.query]).filter(
    (q): q is Extract<SimpleQuery, { shape: 'composed' }> => q.shape === 'composed',
  );
  for (const q of composed) {
    const l = needAncestor(q.over, 'The composed condition');
    if (!l) continue;
    if (l.query.shape !== 'set') {
      err('COMPOSE_OVER_SET', `${q.over} has no row set to compose over (it is a ${l.query.shape} decision).`);
      continue;
    }
    // The answer embeds the ancestor's row set verbatim; once that is regenerated the
    // frozen answer would still run over the old one.
    let current: string | null = null;
    try {
      current = composeAnswer(l.query.rowSet, q.perRecord, q.quantifier);
    } catch (e) {
      if (!(e instanceof SqlCheckError)) throw e;
    }
    if (current !== q.answer) {
      err('COMPOSE_STALE', `${q.over}'s row set changed since this condition was composed over it; regenerate ${nodeId}'s SQL.`);
    }
  }
  for (const r of logic.refersTo ?? []) if (!ancestors.has(r)) err('NOT_ANCESTOR', `The question refers to ${r}, which is not on the path to ${nodeId}.`);
  return issues;
}

/**
 * What a workflow node gives the nodes below it, in the shape their checks read: a
 * label (the chosen key), no outputs, no row set. A workflow has no node logic.
 */
function workflowValueLogic(nodeId: string): NodeLogic {
  return {
    nodeId,
    question: '',
    answerType: 'label',
    variableName: '',
    query: { shape: 'scalar', answer: '' },
    source: { by: 'manual', generatedAt: '' },
    confirmedAt: '',
  } as NodeLogic;
}

/** The ancestor path of a node, for callers that only have the definition. */
export function pathOf(def: ProcessDefinition, nodeId: string): string[] {
  return ancestorsOf(buildTree(def), nodeId);
}
