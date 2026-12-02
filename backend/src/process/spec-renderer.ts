/**
 * `XData WorkbenchSpec` (design §11.5): a JSON document inside the generated BPL
 * class describing every node the BPL calls — the frozen SQL rendered to
 * positional `?` with one parameter source per `?`, the answer type, outputs,
 * evidence and leaf texts. Spec and BPL live in the same class, so one compile
 * always gives a matching pair.
 *
 * Output is byte-stable for the same input: keys are emitted in a fixed order,
 * and inside strings `{`, `}` and every non-ASCII character are written as
 * \uXXXX escapes so no user text or SQL can unbalance the UDL XData block.
 */
import type {
  FrozenSql,
  NodeLogic,
  NodeLogicMap,
  ProcessDefinition,
  SimpleQuery,
} from './process-definition.model.js';
import { parseCombine, type CombineExpr } from './value-mapping.js';
import { renderFrozen } from './sql/markers.js';
import { buildTree, isDecision, workflowOptionsOf } from './process-tree.js';

/** Bumped when the spec layout changes in a way the context class must know about. */
export const SPEC_FORMAT = 1;

export interface SpecNodeQuery {
  sql: string;
  params: FrozenSql['params'];
}

export type SpecNode =
  | { kind: 'leaf'; text: string }
  /** A workflow node: the task text and its options (key = branch position, A, B, …). */
  | { kind: 'workflow'; label: string; text: string; options: { key: string; text: string }[] }
  | {
      kind: 'if' | 'switch';
      label: string;
      variable: string;
      answerType: NodeLogic['answerType'];
      labels?: string[];
      anyLabel?: 1;
      question: string;
      shape: string;
      query?: SpecNodeQuery;
      clauses?: { text: string; shape: string; query: SpecNodeQuery }[];
      combine?: CombineExpr;
      outputs?: (SpecNodeQuery & { name: string; type: string })[];
      evidence?: SpecNodeQuery;
      source: { by: string; generatedAt: string };
    };

export interface WorkbenchSpec {
  caseUid: string;
  process: string;
  rev: number;
  bindingType: string;
  systemVersion: number;
  specFormat: number;
  nodes: Record<string, SpecNode>;
}

/** The label a decision is shown under in traces and BPL activity names. */
export function nodeLabel(def: ProcessDefinition, logic: NodeLogic | undefined, nodeId: string): string {
  const fromLogic = logic?.label?.trim();
  const text = def.nodes.find((n) => n.id === nodeId)?.text?.trim() ?? nodeId;
  const label = fromLogic || text;
  return label.length > 80 ? `${label.slice(0, 79)}…` : label;
}

function frozen(sql: string): SpecNodeQuery {
  const f = renderFrozen(sql);
  return { sql: f.sql, params: f.params };
}

function shapeOf(q: SimpleQuery): string {
  return q.shape;
}

/** Build the spec object. Throws when a node's logic is missing or a query does not render. */
export function buildSpec(
  def: ProcessDefinition,
  logic: NodeLogicMap,
  rev: number,
  systemVersion: number,
): WorkbenchSpec {
  const tree = buildTree(def);
  const nodes: Record<string, SpecNode> = {};
  const ordered = [...def.nodes].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  for (const n of ordered) {
    if (n.kind === 'leaf') {
      nodes[n.id] = { kind: 'leaf', text: n.text.trim() };
      continue;
    }
    if (n.kind === 'workflow' && tree.nodes.has(n.id)) {
      nodes[n.id] = { kind: 'workflow', label: nodeLabel(def, undefined, n.id), text: n.text.trim(), options: workflowOptionsOf(tree, n.id).map((o) => ({ key: o.key, text: o.text })) };
      continue;
    }
    if (!isDecision(n) || !tree.nodes.has(n.id)) continue;
    const l = logic[n.id];
    if (!l) throw new Error(`Decision ${n.id} has no confirmed logic.`);
    const q = l.query;
    const base = {
      kind: n.kind as 'if' | 'switch',
      label: nodeLabel(def, l, n.id),
      variable: l.variableName,
      answerType: l.answerType,
      ...(l.answerType === 'label' ? { labels: [...(l.labels ?? [])] } : {}),
      ...(l.answerType === 'label' && l.anyLabel ? { anyLabel: 1 as const } : {}),
      question: l.question,
      shape: q.shape,
    };
    const tail = {
      ...(l.outputs?.length
        ? { outputs: l.outputs.map((o) => ({ name: o.name, type: o.type, ...frozen(o.sql) })) }
        : {}),
      ...(l.evidence ? { evidence: frozen(l.evidence) } : {}),
      source: { by: l.source.by, generatedAt: l.source.generatedAt },
    };
    if (q.shape === 'compound') {
      const combine = parseCombine(q.combine, q.clauses.length);
      if (!combine.ok) throw new Error(`${n.id}: ${combine.error}`);
      nodes[n.id] = {
        ...base,
        clauses: q.clauses.map((c) => ({ text: c.text, shape: shapeOf(c.query), query: frozen(c.query.answer) })),
        combine: combine.expr,
        ...tail,
      };
    } else {
      nodes[n.id] = { ...base, query: frozen(q.answer), ...tail };
    }
  }
  return {
    caseUid: def.caseUid,
    process: def.itemName,
    rev,
    bindingType: def.binding.impactedObjectType,
    systemVersion,
    specFormat: SPEC_FORMAT,
    nodes,
  };
}

/** JSON with fixed key order (insertion order), 2-space indent, and UDL-safe strings. */
export function stringifySpec(value: unknown, indent = ''): string {
  const next = `${indent}  `;
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return safeString(value);
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    if (value.every((v) => typeof v !== 'object' || v === null)) return `[ ${value.map((v) => stringifySpec(v)).join(', ')} ]`;
    return `[\n${value.map((v) => `${next}${stringifySpec(v, next)}`).join(',\n')}\n${indent}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    if (!entries.length) return '{}';
    if (entries.every(([, v]) => v === null || typeof v !== 'object')) {
      const flat = `{ ${entries.map(([k, v]) => `${safeString(k)}: ${stringifySpec(v)}`).join(', ')} }`;
      if (flat.length <= 100) return flat;
    }
    return `{\n${entries.map(([k, v]) => `${next}${safeString(k)}: ${stringifySpec(v, next)}`).join(',\n')}\n${indent}}`;
  }
  throw new Error(`Cannot serialise ${typeof value} into the spec.`);
}

function safeString(s: string): string {
  return JSON.stringify(s).replace(/[{}\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function renderSpecJson(spec: WorkbenchSpec): string {
  return stringifySpec(spec);
}
