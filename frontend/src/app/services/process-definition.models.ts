/**
 * The process definition and node logic, mirrored from
 * backend/src/process/process-definition.model.ts (the source of truth; names
 * kept identical). Re-exported by process.models.ts — import from there.
 */

// ── Definition (process-definition.model.ts) ──────────────────────────

/** workflow: a person decides; its branches are the options A, B, … (design 2026-11-02). */
export type NodeKind = 'start' | 'if' | 'switch' | 'workflow' | 'leaf';
export type AnswerType = 'boolean' | 'number' | 'label';
export type SqlGeneratorKind = 'mock' | 'assistant';

export interface ProcessNode {
  id: string;
  kind: NodeKind;
  text: string;
}

export interface ProcessEdge {
  id: string;
  from: string;
  to: string;
  label: string;
  order: number;
  /** A Switch's fallback branch: taken when no other branch matches (a setting, not a label word). */
  fallback?: boolean;
}

/** What a branch shows on the canvas: its label, or "Otherwise" for the fallback branch. */
export function edgeDisplayLabel(e: Pick<ProcessEdge, 'label' | 'fallback'>): string {
  return e.fallback ? 'Otherwise' : e.label;
}

/**
 * The option key of every Workflow branch, by edge id: its position under the node, A, B, …
 * (ordered as the backend's buildTree orders them: by order, then id).
 */
export function workflowKeys(nodes: readonly Pick<ProcessNode, 'id' | 'kind'>[], edges: readonly ProcessEdge[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of nodes) {
    if (n.kind !== 'workflow') continue;
    edges
      .filter((e) => e.from === n.id)
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      .forEach((e, i) => out.set(e.id, String.fromCharCode(65 + i)));
  }
  return out;
}

/** A branch's chip text: "Otherwise" for a fallback, "A · Approve" for a Workflow option. */
export function branchChipLabel(e: Pick<ProcessEdge, 'label' | 'fallback'>, workflowKey: string | undefined): string {
  return workflowKey ? `${workflowKey} · ${e.label.trim() || 'option?'}` : edgeDisplayLabel(e);
}

export interface ProcessBinding {
  impactedObjectType: string;
  kpiName?: string;
}

export interface ProcessDefinition {
  id: string;
  caseUid: string;
  itemName: string;
  description?: string;
  binding: ProcessBinding;
  poolSize: number;
  sqlGenerator: SqlGeneratorKind;
  nodes: ProcessNode[];
  edges: ProcessEdge[];
  nextNodeSeq: number;
  layout?: Record<string, { x: number; y: number }>;
  updatedAt: string;
}

/** What the canvas saves (definitionInputSchema). Server-owned fields are not sent. */
export interface DefinitionInput {
  itemName: string;
  description?: string;
  binding: ProcessBinding;
  poolSize: number;
  sqlGenerator: SqlGeneratorKind;
  nodes: ProcessNode[];
  edges: ProcessEdge[];
  nextNodeSeq: number;
  layout?: Record<string, { x: number; y: number }>;
  /** The updatedAt the client last saw, for optimistic concurrency. */
  updatedAt?: string;
}

export type ParamRef =
  | { from: 'impacted'; field: string }
  | { from: 'issue'; field: string }
  | { from: 'run'; field: 'now' }
  | { from: 'node'; nodeId: string }
  | { from: 'output'; nodeId: string; name: string };

export interface FrozenSql {
  sql: string;
  params: ParamRef[];
}

export type CompareOp = '>' | '>=' | '=' | '<=' | '<';

export interface OrderSpec {
  column: string;
  dir: 'asc' | 'desc';
}

export type SetAggregate =
  | { fn: 'exists' }
  | { fn: 'count'; op: CompareOp; value: number }
  | { fn: 'count' | 'sum' | 'min' | 'max' | 'avg'; column?: string; emptyAs?: 0 | 'undetermined' };

export type Quantifier = 'any' | 'all' | 'none' | { count: { op: CompareOp; value: number } };

export type SimpleQuery =
  | { shape: 'set'; rowSet: string; key: 'uid'; aggregate: SetAggregate; orderBy?: OrderSpec[]; answer: string }
  | { shape: 'scalar'; answer: string }
  | { shape: 'template'; field: string; answer: string }
  | { shape: 'composed'; over: string; perRecord: string; quantifier: Quantifier; answer: string };

export interface CompoundClause {
  text: string;
  query: SimpleQuery;
  /** The clause's SQL in plain words (the SCO AI Assistant's sql_summary). */
  summary?: string;
}

export type DecisionQuery = SimpleQuery | { shape: 'compound'; clauses: CompoundClause[]; combine: string };

export interface NamedOutput {
  name: string;
  type: 'string' | 'number';
  column?: string;
  orderBy: OrderSpec[];
  sql: string;
  /** Which record it picks, in plain words (the Workbench Bot's). */
  summary?: string;
}

export interface MemoryRef {
  uid: string;
  docSha: string;
  excerpt: string;
}

export interface EntityRef {
  term: string;
  table: string;
  column: string;
  value: string;
  score?: number;
}

export interface NodePreview {
  record: string;
  asOf: string;
  value: string;
  edge: string;
  ms: number;
  at: string;
  /** The bound table had no records: the SQL ran on stand-in values, so the value means nothing. */
  noData?: boolean;
}

export interface SqlFlag {
  code: 'FIXED_DATE' | 'SLOW' | 'VERY_SLOW' | 'NO_DATA';
  detail: string;
  acceptedAt?: string;
}

export type LogicSource = 'template' | 'assistant' | 'mock' | 'manual';

export interface NodeLogic {
  nodeId: string;
  logicHash: string;
  pathHash: string;
  interpretation: string;
  question: string;
  label?: string;
  variableName: string;
  answerType: AnswerType;
  labels?: string[];
  anyLabel?: boolean;
  query: DecisionQuery;
  outputs?: NamedOutput[];
  evidence?: string;
  /** The evidence SQL was edited by hand. */
  evidenceEdited?: boolean;
  /** What the rows query shows, in plain words (the Workbench Bot's). */
  rowsSummary?: string;
  /** The derived evidence SQL, kept while it is edited (Reset restores it). */
  evidenceDerived?: string;
  /** The SQL in plain words (the SCO AI Assistant's sql_summary). */
  sqlSummary?: string;
  /** How the answer is decided, in plain words for a business user (written by the Workbench Bot). */
  decisionSummary?: string;
  /** The user edited the SQL used by this decision by hand. */
  answersEdited?: boolean;
  /** The SQL as generated, kept while it is edited so Reset can restore it. */
  answersDerived?: string[];
  refersTo?: string[];
  memoryRefs?: MemoryRef[];
  entityRefs?: EntityRef[];
  flags?: SqlFlag[];
  source: { by: LogicSource; generatedAt: string };
  preview?: NodePreview;
  confirmedAt: string;
}

export type NodeLogicMap = Record<string, NodeLogic>;

/** Limits (design §8.2), mirrored from the backend. */
export const LIMITS = {
  leafText: 128,
  decisionText: 300,
  workflowText: 300,
  workflowOption: 80,
  workflowOptionsMin: 2,
  workflowOptionsMax: 6,
  depth: 12,
  nodes: 40,
  itemName: 64,
  poolSizeMin: 1,
  poolSizeMax: 16,
  poolSizeDefault: 2,
  closeComment: 512,
} as const;

export const ITEM_NAME_PATTERN = /^[A-Za-z0-9 _.-]{1,64}$/;
export const VARIABLE_NAME_PATTERN = /^[a-z][A-Za-z0-9]{0,39}$/;
export const NODE_ID_PATTERN = /^n[1-9][0-9]*$/;
