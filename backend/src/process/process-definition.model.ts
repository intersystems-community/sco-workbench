/**
 * The no-code issue-analysis business process: what the canvas edits (the
 * definition), what design-time resolution freezes for each decision (the node
 * logic), and the run-time reference to where each bound SQL parameter comes
 * from. See docs/design/2026-10-07-no-code-business-process-design.md §8.1.
 *
 * SQL in NodeLogic is stored with NAMED MARKERS (`:impacted_uid`, `:run_now`,
 * `:node_n3`, `:out_n2_earliestOtherShipmentUid`, `:record_uid`) so derived and
 * composed queries can embed a frozen row set verbatim; the spec renderer turns
 * markers into positional `?` plus one ParamRef per `?` (sql/markers.ts).
 */
import { z } from 'zod';
import { decodeHtmlEntities } from '../util/html-entities.js';

/**
 * workflow: a person decides. The run sends an SCO workflow task and waits; the
 * node's branches are its options A, B, C… (docs/design/2026-11-02-workflow-node-design.md).
 */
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
  /**
   * A Switch's fallback branch: taken when no other branch matches. A setting, not
   * a label word, so a category may be called "Other". Saves always record it.
   */
  fallback?: boolean;
}

export interface ProcessBinding {
  /**
   * The issues' impacted-object type, e.g. "SupplyShipment". Required to deploy (a
   * draft may be saved without it); a change after a deploy re-resolves every decision.
   */
  impactedObjectType: string;
  /** The KPI whose issues this process analyses (informational; optional). */
  kpiName?: string;
}

export interface ProcessDefinition {
  /** Workbench case id: numeric, never reused. */
  id: string;
  /** GUID embedded in the generated class to prove ownership. */
  caseUid: string;
  /** Production item name == Issue.processName. ≤64, [A-Za-z0-9 _.-]. Immutable once deployed. */
  itemName: string;
  description?: string;
  binding: ProcessBinding;
  /** Production item PoolSize: max concurrent runs of this process. 1–16, default 2. */
  poolSize: number;
  /** Where non-template SQL comes from at design time. */
  sqlGenerator: SqlGeneratorKind;
  nodes: ProcessNode[];
  edges: ProcessEdge[];
  /** Node ids n1, n2, … are never reused, even after deletion. */
  nextNodeSeq: number;
  /** UI only. */
  layout?: Record<string, { x: number; y: number }>;
  /** Optimistic concurrency between browser tabs. */
  updatedAt: string;
}

/** Where a parameter's value comes from at run time. One per `?`, in order. */
export type ParamRef =
  | { from: 'impacted'; field: string }
  | { from: 'issue'; field: string }
  | { from: 'run'; field: 'now' }
  | { from: 'node'; nodeId: string }
  | { from: 'output'; nodeId: string; name: string };

/** One rendered, ready-to-run query: positional `?`s and their sources. */
export interface FrozenSql {
  sql: string;
  params: ParamRef[];
}

export type CompareOp = '>' | '>=' | '=' | '<=' | '<';

export interface OrderSpec {
  column: string;
  dir: 'asc' | 'desc';
}

/** How a set-shaped decision's answer is derived from its row set. */
export type SetAggregate =
  | { fn: 'exists' }
  | { fn: 'count'; op: CompareOp; value: number }
  | { fn: 'count' | 'sum' | 'min' | 'max' | 'avg'; column?: string; emptyAs?: 0 | 'undetermined' };

export type Quantifier = 'any' | 'all' | 'none' | { count: { op: CompareOp; value: number } };

/** A non-compound decision query. All SQL strings carry named markers. */
export type SimpleQuery =
  | {
      shape: 'set';
      /** The row set (AI-written, a fixture, or manual): one row per record, with its key. */
      rowSet: string;
      key: 'uid';
      aggregate: SetAggregate;
      /** Evidence and output ordering; the key is always appended as the tie-break. */
      orderBy?: OrderSpec[];
      /** Derived by the backend. */
      answer: string;
    }
  | { shape: 'scalar'; answer: string }
  | { shape: 'template'; field: string; answer: string }
  | {
      shape: 'composed';
      /** An ancestor whose query has a row set. */
      over: string;
      /** About one record (`:record_uid`), AI-written. */
      perRecord: string;
      quantifier: Quantifier;
      /** Composed by the backend. */
      answer: string;
    };

export interface CompoundClause {
  text: string;
  query: SimpleQuery;
  /** The clause's SQL in plain words (the SCO AI Assistant's sql_summary), when there is one. */
  summary?: string;
}

export type DecisionQuery =
  | SimpleQuery
  | {
      shape: 'compound';
      clauses: CompoundClause[];
      /** "ALL", "ANY", or an expression over 1-based clause numbers: "1 AND (2 OR NOT 3)". */
      combine: string;
    };

export interface NamedOutput {
  name: string;
  type: 'string' | 'number';
  /** Row-set column returned; defaults to the key. */
  column?: string;
  orderBy: OrderSpec[];
  /** Derived: TOP 1 over the row set. Named markers. */
  sql: string;
  /** Which record it picks, in plain words (the Workbench AI's, from the user's intent: "the most overdue shipment"). */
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

/** A design-time flag the user must accept before confirmation (e.g. a fixed date literal). */
export interface SqlFlag {
  code: 'FIXED_DATE' | 'SLOW' | 'VERY_SLOW' | 'NO_DATA';
  detail: string;
  /** Set when the user accepted it. */
  acceptedAt?: string;
}

export type LogicSource = 'template' | 'assistant' | 'mock' | 'manual';

export interface NodeLogic {
  nodeId: string;
  /** sha256 of what the interpretation depends on (staleness.ts). */
  logicHash: string;
  /** sha256 of the ancestors' confirmed logic, in path order. */
  pathHash: string;
  /** One-sentence restatement the user confirmed. */
  interpretation: string;
  /** The precise question the SQL answers. */
  question: string;
  /** Short title for traces and the BPL activity names; defaults to the node text. */
  label?: string;
  /** Result variable (lower camelCase). Chosen by the Workbench AI. */
  variableName: string;
  answerType: AnswerType;
  /** label type: every literal value the edges mention. */
  labels?: string[];
  /** label type: any non-empty value is acceptable (a default or not-equal edge exists). */
  anyLabel?: boolean;
  query: DecisionQuery;
  outputs?: NamedOutput[];
  /** Derived unless the user edited it (evidenceEdited); never used for branching. */
  evidence?: string;
  /** The evidence SQL was edited by hand (regenerating the node derives it again). */
  evidenceEdited?: boolean;
  /** The derived evidence SQL, kept while it is edited so Reset can restore it. */
  evidenceDerived?: string;
  /** The SQL in plain words (the SCO AI Assistant's sql_summary), when the generator gave one. */
  sqlSummary?: string;
  /**
   * How the answer is decided, in plain words for a business user: written by the
   * Workbench AI from the SCO AI Assistant's sql_summary and the decision SQL itself
   * (sco_set_decision_summary). Display only; regenerating the SQL drops it.
   */
  decisionSummary?: string;
  /** What the rows (evidence) query shows, in plain words (the Workbench AI's); dropped when the rows SQL changes. */
  rowsSummary?: string;
  /** The user edited the SQL used by this decision (its answer, or each clause's) by hand. */
  answersEdited?: boolean;
  /** The answers as generated, kept while they are edited so Reset can restore them. */
  answersDerived?: string[];
  refersTo?: string[];
  memoryRefs?: MemoryRef[];
  entityRefs?: EntityRef[];
  flags?: SqlFlag[];
  source: { by: LogicSource; generatedAt: string };
  preview?: NodePreview;
  confirmedAt: string;
}

/** Node logic of a whole process, keyed by node id. */
export type NodeLogicMap = Record<string, NodeLogic>;

// ── Limits (design §8.2) ──────────────────────────────────────────────

export const LIMITS = {
  leafText: 128,
  decisionText: 300,
  /** A workflow node: the task text, and each option's text. */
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

// ── Zod schemas (route and tool input) ────────────────────────────────

/**
 * Text the assistant wrote may arrive HTML-escaped ("&lt;1000" for <1000): a node's sentence and
 * a branch's label are stored as the characters themselves, so the label grammar reads them.
 */
const plainText = z.string().transform(decodeHtmlEntities);

export const processNodeSchema = z.object({
  id: z.string().regex(NODE_ID_PATTERN),
  kind: z.enum(['start', 'if', 'switch', 'workflow', 'leaf']),
  text: plainText,
});

export const processEdgeSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  label: plainText,
  order: z.number().int(),
  // Absent only from older clients: parseInput reads the old fallback words once, then records it.
  fallback: z.boolean().optional(),
});

/** What the canvas saves. Server-owned fields (id, caseUid, updatedAt) are not taken from it. */
export const definitionInputSchema = z.object({
  itemName: z.string().trim().min(1).max(LIMITS.itemName),
  description: z.string().max(512).optional(),
  binding: z.object({
    impactedObjectType: z.string().trim().max(64).default(''),
    kpiName: z.string().max(128).optional(),
  }),
  poolSize: z.number().int().min(LIMITS.poolSizeMin).max(LIMITS.poolSizeMax).default(LIMITS.poolSizeDefault),
  sqlGenerator: z.enum(['mock', 'assistant']).default('mock'),
  nodes: z.array(processNodeSchema).max(200),
  edges: z.array(processEdgeSchema).max(400),
  nextNodeSeq: z.number().int().min(1),
  layout: z.record(z.string(), z.object({ x: z.number(), y: z.number() })).optional(),
  /** The updatedAt the client last saw, for optimistic concurrency. */
  updatedAt: z.string().optional(),
});

export type DefinitionInput = z.infer<typeof definitionInputSchema>;
