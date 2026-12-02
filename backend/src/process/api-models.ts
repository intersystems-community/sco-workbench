/**
 * Wire shapes of the Business Process REST API (/api/processes, the issue
 * analysis routes under /api/issues, and /api/ai-assistant). The Angular client
 * mirrors these in frontend/src/app/services/process.models.ts — keep the two in
 * step.
 */
import type {
  AnswerType,
  DecisionQuery,
  NodeLogic,
  NodeLogicMap,
  OrderSpec,
  ProcessDefinition,
  Quantifier,
  SetAggregate,
  SqlFlag,
  SqlGeneratorKind,
} from './process-definition.model.js';

/** missing: deployed, but SCO no longer has its production item or class (restarted, restored, edited by hand). */
export type ProcessState = 'draft' | 'deploying' | 'deployed' | 'modified' | 'missing' | 'failed' | 'deleted';

export interface ValidationIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export interface ValidationReport {
  ok: boolean;
  issues: ValidationIssue[];
  /** Per decision node: the answer type its node and edge kinds imply. */
  answerTypes: Record<string, AnswerType>;
  /** Per edge: the parsed label in words ("< 1000", "in "Late", "Delayed"", "default"). */
  edgeMeaning: Record<string, string>;
}

/** What design-time resolution still has to do for a node (design §12.3). */
export type NodeStatusKind = 'confirmed' | 'unconfirmed' | 're-resolve' | 're-test' | 're-preview' | 're-confirm';

export interface NodeStatus {
  nodeId: string;
  status: NodeStatusKind;
  reason?: string;
  /** A generated-but-unconfirmed draft exists for the node. */
  hasDraft: boolean;
  /** Confirmed without data: its SQL was checked on stand-in values, never on a real record. */
  noData?: boolean;
}

export interface ProcessSummary {
  id: string;
  /** The draft's name. */
  itemName: string;
  /** The name SCO runs it under (the deployed version's); null when never deployed. Differs from itemName after a rename not yet deployed. */
  deployedItemName: string | null;
  /** The deployed version's impacted object type; null when never deployed. */
  deployedBindingType: string | null;
  description?: string;
  bindingType: string;
  state: ProcessState;
  currentRev: number | null;
  everDeployed: boolean;
  /** The shipped sample: read-only in the Workbench; duplicate it to make a version to change. */
  builtIn: boolean;
  poolSize: number;
  sqlGenerator: SqlGeneratorKind;
  decisionCount: number;
  unresolvedCount: number;
  lastError: string | null;
  updatedAt: string;
}

export interface ProcessCase extends ProcessSummary {
  caseUid: string;
  /** Runs of this process waiting for a person's decision on a workflow task (GET only). */
  waitingDecisions?: number;
  definition: ProcessDefinition;
  nodeLogic: NodeLogicMap;
  /** Generated, previewed, not yet confirmed. */
  drafts: NodeLogicMap;
  nodeStatus: Record<string, NodeStatus>;
  validation: ValidationReport;
  /** The production item's BPL class. */
  className: string;
  /** Every deployed version, newest first (the editor's version picker). */
  versions: VersionSummary[];
  /** The deployed version the draft is identical to (null: an edited draft, or never deployed). */
  draftVersion: number | null;
}

/** One deployed version of a process, as the version picker lists it. */
export interface VersionSummary {
  rev: number;
  deployedAt: string;
  poolSize: number;
  /** The version SCO runs now. */
  current: boolean;
}

// ── Plan / apply ───────────────────────────────────────────────────────

export interface PlanIssue {
  code: string;
  detail: string;
  nodeId?: string;
  /** A blocker the user may explicitly override (drift); the override is logged. */
  overridable?: boolean;
}

export type PlanAction =
  /** `classes`: only these optional classes; absent: the first install of every system class. */
  | { op: 'ensureSystemClasses'; classes?: string[]; detail: string }
  | { op: 'upgradeSystemClasses'; from: number | null; to: number; processes: string[]; detail: string }
  | { op: 'dryCompile'; class: string; detail: string }
  | { op: 'disableItem'; item: string; waitSeconds: number; detail: string }
  | { op: 'importCompile'; class: string; rev: number; detail: string }
  | { op: 'addItem'; item: string; class: string; poolSize: number; enabled: boolean; detail: string }
  | { op: 'updateItemSettings'; item: string; poolSize: number; detail: string }
  | { op: 'enableItem'; item: string; detail: string }
  /** Workflow nodes: the workflow item (added, enabled) and the user tasks go to (a member of its role). */
  | { op: 'ensureWorkflow'; item: string; user: string; detail: string }
  /** A rename: once the new item runs, take the old one out (pause, remove, delete its class). */
  | { op: 'retireItem'; item: string; class: string; detail: string }
  /** Only when the user chose to update the dependencies (DeployOptions.updateDependencies). */
  | { op: 'updateDependencies'; detail: string }
  | { op: 'verify'; expect: { rev: number; enabled: boolean; poolSize: number }; detail: string }
  | { op: 'recordRevision'; rev: number; detail: string };

export interface PlanResolve {
  nodeId: string;
  reason: 'unconfirmed' | 're-resolve' | 're-test' | 're-preview' | 're-confirm';
  detail?: string;
}

export interface ObservedState {
  classExists: boolean;
  classSourceMatches: boolean | null;
  specCaseUid: string | null;
  specRev: number | null;
  item: { exists: boolean; enabled: boolean; className: string | null; poolSize: number | null; jobs: number | null };
  production: { name: string | null; running: boolean };
  queueAndRouter: 'enabled' | 'missing' | 'disabled';
  systemClasses: { installed: number | null; expected: number };
  analysesInFlight: number;
  openIssues: number;
  kpis: string[];
  /** not-installed: the SCO AI Assistant package is not in SCO; not-configured: installed, no Azure OpenAI credentials. */
  aiCredentials: 'configured' | 'not-configured' | 'not-installed' | 'unknown';
  /** Workflow nodes (design 2026-11-02 §5.1): the workflow item, its user, and runs waiting for a decision. */
  workflow?: { item: 'enabled' | 'disabled' | 'missing'; user: string | null; member: boolean; waiting: number };
}

/** One KPI that sends its issues to the process, and what updating it means. */
export interface PlanDependencyKpi {
  name: string;
  baseObject: string | null;
  /** rename: its analysis service becomes the new name; detach: it is cleared (the new type no longer takes its issues). */
  change: 'rename' | 'detach';
  detail: string;
}

/** Open issues routed to the process (Issue.processName), grouped by what updating them means. */
export interface PlanDependencyIssues {
  change: 'rename' | 'detach';
  count: number;
  /** A few of their uids, for the plan. */
  sample: string[];
  detail: string;
}

/**
 * What in SCO depends on the deployed name or type that a rename or a type change
 * affects. The plan lists it; the user chooses whether the deploy updates it.
 */
export interface PlanDependencies {
  from: { itemName: string; impactedObjectType: string };
  to: { itemName: string; impactedObjectType: string };
  /** The change in words. */
  summary: string;
  kpis: PlanDependencyKpi[];
  issues: PlanDependencyIssues[];
  /** What happens to them if the user leaves them as they are. */
  ifLeft: string;
}

export interface DeployPlan {
  caseId: string;
  mode: 'create' | 'update' | 'repair' | 'noop';
  currentRev: number | null;
  targetRev: number;
  resolve: PlanResolve[];
  changes: { nodeId?: string; summary: string }[];
  blockers: PlanIssue[];
  warnings: PlanIssue[];
  actions: PlanAction[];
  observed: ObservedState;
  /** Only settings changed: no recompile, no AI. */
  settingsOnly: boolean;
  /** A rename or a type change, and what in SCO depends on the deployed name / type. */
  dependencies?: PlanDependencies;
  planHash: string;
  computedAt: string;
}

export interface DeployStep {
  op: string;
  status: 'ok' | 'failed' | 'skipped' | 'rolled-back';
  detail: string;
  ms: number;
}

export interface DeployResult {
  ok: boolean;
  caseId: string;
  mode: DeployPlan['mode'];
  rev: number | null;
  state: ProcessState;
  steps: DeployStep[];
  error?: string;
  /** Compile errors mapped back to node ids where possible. */
  nodeErrors?: Record<string, string>;
  /** Issues re-run after deploy, when asked for. */
  /** What the deploy updated in SCO, when the user chose to update the dependencies. */
  dependencies?: DependencyUpdateResult;
  /** Deployed, but something after verify did not complete (a dependency or retiring the old item). */
  warnings?: string[];
}

export interface DependencyUpdateResult {
  /** e.g. 'KPI "LateShipments": analysis service EarlyArrivalBP → LateArrivalBP'. */
  updated: string[];
  errors: string[];
}

export interface DeleteResult {
  ok: boolean;
  caseId: string;
  steps: DeployStep[];
  warnings: PlanIssue[];
  error?: string;
  /** What was cleared in SCO, when the user chose to clear the KPIs and open issues. */
  dependencies?: DependencyUpdateResult;
}

/** What a delete would do, read from SCO before the user confirms. */
export interface DeletePlan {
  /** The name SCO runs the process under; null when it was never deployed (nothing in SCO changes). */
  itemName: string | null;
  blockers: PlanIssue[];
  warnings: PlanIssue[];
  /** The KPIs and open issues that use it (when deployed); the user chooses whether to clear them. */
  dependencies?: PlanDependencies;
}

// ── Design-time generation and preview ─────────────────────────────────

export type GenerateShape = 'set' | 'scalar' | 'template' | 'composed' | 'compound';

/** One clause of a compound If, as the skill (or user) specifies it. */
export interface ClauseSpec {
  text: string;
  question: string;
  shape: Exclude<GenerateShape, 'compound'>;
  columns?: string[];
  aggregate?: SetAggregate;
  orderBy?: OrderSpec[];
  field?: string;
  over?: string;
  quantifier?: Quantifier;
  manualSql?: string;
  /** SQL the Workbench AI wrote itself after the SCO AI Assistant failed (same form and checks as manualSql). */
  workbenchSql?: string;
}

export interface GenerateRequestBody {
  /** The precise question (§10.1 step 6). */
  question: string;
  interpretation?: string;
  label?: string;
  /** Suggested result variable; kept if valid and unique. */
  variableName?: string;
  shape: GenerateShape;
  /** set: columns the row set must include (besides uid); the aggregate; evidence/output order. */
  columns?: string[];
  aggregate?: SetAggregate;
  orderBy?: OrderSpec[];
  /** template: the impacted record's field. */
  field?: string;
  /** composed: the ancestor with a row set, the quantifier, the evidence column name. */
  over?: string;
  quantifier?: Quantifier;
  conditionColumn?: string;
  /** compound: the clauses and the rule. */
  clauses?: ClauseSpec[];
  combine?: string;
  /** Ancestors whose values or outputs the question uses (validated as ancestors). */
  refersTo?: string[];
  /** Advanced: SQL written by the user (the row set, the answer, or the per-record condition). */
  manualSql?: string;
  /** SQL the Workbench AI wrote itself after the SCO AI Assistant failed (same form and checks as manualSql). */
  workbenchSql?: string;
  /** The preview record (uid) and as-of time; defaults: newest issue's record, now. */
  record?: string;
  asOf?: string;
  /** For a composed node: the example row of the ancestor's set. */
  exampleRecord?: string;
  feedback?: string;
  memoryRefs?: NodeLogic['memoryRefs'];
  entityRefs?: NodeLogic['entityRefs'];
  /** The SCO tables the question uses (SC_Data.X or X), as the Workbench AI mapped them: their schema goes with the request. */
  tables?: string[];
  /** The exact columns the question uses (Table.column), as the Workbench AI mapped them: checked, then named in the request. */
  fields?: string[];
}

export interface GenerationAttempt {
  by: 'assistant' | 'mock' | 'manual' | 'template' | 'derived';
  requestText?: string;
  sql?: string;
  /** The generator's plain-language account of its SQL (sql_summary). */
  summary?: string;
  error?: string;
  reason?: string;
}

export interface GenerateResult {
  ok: boolean;
  nodeId: string;
  /** The unconfirmed logic (confirmedAt = ''); also stored as the node's draft. */
  draft?: NodeLogic;
  preview?: PreviewResult;
  attempts: GenerationAttempt[];
  error?: string;
  reason?: string;
}

export interface BoundParam {
  source: string;
  value: string;
}

export interface QueryRun {
  /** The rendered SQL (positional ?), exactly as the run time executes it. */
  sql: string;
  /** The same query with named markers, for display. */
  markedSql: string;
  params: BoundParam[];
  raw: unknown;
  ms: number;
  error?: string;
}

/**
 * A preview on an empty bound table (stand-ins.ts): the SQL was checked — it
 * prepares, runs, returns the right shape and binds its parameters — on stand-in
 * values, but no answer can be shown, because there is no record to answer for.
 */
export interface PreviewNoData {
  boundType: string;
  /** Each stand-in the query was given, as the parameter list shows it. */
  standIns: { marker: string; value: string }[];
  /** The notice in words, for the assistant. */
  note: string;
}

/**
 * Where a real run on the preview record leaves the path to the previewed node.
 * The preview still evaluates every decision above the node, so its SQL can be
 * checked, but those values are not what a run on that record would work out.
 */
export interface PreviewOffPath {
  /** The decision where the run leaves the path. */
  nodeId: string;
  label: string;
  /** branch: it takes another branch · undetermined: it has no value · nomatch: no branch fits its value · unconfirmed: it has no SQL yet. */
  reason: 'branch' | 'undetermined' | 'nomatch' | 'unconfirmed';
  value: string;
  edgeLabel: string | null;
  /** Where that branch goes, and its recommendation when it is one. */
  to: string | null;
  recommendation: string | null;
  /** Decisions between that point and the node that a real run never works out. */
  skipped: string[];
}

/**
 * Where a preview's record and time came from, so the user can tell what the
 * value is about. `note` says it in words (the editor and the assistant show it).
 */
export interface PreviewTargetInfo {
  /** chosen: the user picked it · last-preview: the record this node was last previewed on ·
   *  newest-issue: the impacted record of the newest issue of the type · first-record: the
   *  first record by uid (no issue yet) · stand-in: the type has no records (stand-ins.ts). */
  recordSource: 'chosen' | 'last-preview' | 'newest-issue' | 'first-record' | 'stand-in';
  /** newest-issue: that issue, and whether it is a Test-tab issue (WBTEST-…). */
  issueUid?: string;
  testIssue?: boolean;
  /** sco-now: SCO's local time when the query ran · chosen: a reference time was picked · last-preview: the time this node was last previewed at. */
  asOfSource: 'sco-now' | 'chosen' | 'last-preview';
  note: string;
}

export interface PreviewResult {
  nodeId: string;
  /** Ran with SQL edited in the preview (a trial), not the decision's own. */
  trial?: true;
  record: string;
  asOf: string;
  answerType: AnswerType;
  /** The mapped value: "yes"/"no", a number, a label, or "" (undetermined). */
  value: string;
  /** nodata: the bound table has no records, so the value is no answer (see noData). */
  outcome: 'edge' | 'undetermined' | 'nomatch' | 'nodata';
  edge: { edgeId: string; label: string; to: string } | null;
  answer: QueryRun;
  /** Every clause runs in a preview; `skippedAtRunTime`: a run never asks it (earlier clauses decide). */
  clauses?: (QueryRun & { clause: number; text: string; value: '1' | '0' | ''; skippedAtRunTime?: true })[];
  /** Rows behind the answer (≤ 10), the set's size for set / composed shapes, and the SQL that ran. */
  evidence?: {
    columns: string[];
    rows: Record<string, unknown>[];
    total?: number;
    error?: string;
    markedSql?: string;
    params?: QueryRun['params'];
    /** The evidence SQL was edited by hand. */
    edited?: boolean;
  };
  outputs?: Record<string, string>;
  /** The SQL each named output ran, with its parameters. */
  outputSql?: Record<string, { markedSql: string; params: QueryRun['params'] }>;
  /** Ancestors on the path, evaluated on the same record (no AI). */
  ancestors: { nodeId: string; label: string; value: string; edgeLabel: string | null; edgeTo: string | null; confirmed: boolean; leadsHere: boolean }[];
  /** Set when a real run on this record would not reach the node (the preview then checks only its SQL). */
  offPath?: PreviewOffPath;
  /** offPath in words, for the assistant. */
  pathNote?: string;
  /** Set when the bound table has no records: the SQL ran on stand-in values. */
  noData?: PreviewNoData;
  /** Where the record and the As-of time came from (set by the service). */
  target?: PreviewTargetInfo;
  flags: SqlFlag[];
  warnings: string[];
  ms: number;
}

export interface RecordOption {
  uid: string;
  label: string;
  fields: Record<string, unknown>;
}

// ── Run time: live analysis and runs ───────────────────────────────────

/** awaiting: a workflow node waits for a person to choose (design 2026-11-02 §5.2). */
export type AnalysisStage = 'none' | 'queued' | 'dispatching' | 'waiting' | 'running' | 'awaiting' | 'completed' | 'failed';

export interface RunStepDto {
  id: string;
  nodeId: string;
  kind: 'system' | 'decision' | 'workflow' | 'leaf' | 'outcome' | 'error';
  label: string;
  status: 'running' | 'waiting' | 'done' | 'undetermined' | 'cancelled' | 'failed';
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  input: unknown;
  output: unknown;
}

export interface AnalysisRow {
  id: number;
  runSequence: number | null;
  processName: string | null;
  status: string;
  statusMessage: string | null;
  recommendation: string | null;
  supportingData: string | null;
  sessionId: number | null;
  createdAt: string | null;
}

export interface LiveAnalysis {
  issueUid: string;
  analysis: AnalysisRow | null;
  stage: AnalysisStage;
  /** One-line headline: "n2 · running query (12 ms)", "Completed", the error… */
  headline: string;
  terminal: boolean;
  steps: RunStepDto[];
  /** The Workbench process + revision that ran, when it was one of ours. */
  revision: { caseId: string; rev: number | null; itemName: string } | null;
  /**
   * A process built in SCO Workbench ran it (or no analysis yet): its steps and tree
   * can be shown. Otherwise only SCO's own status, message and supporting data exist.
   */
  builtByWorkbench: boolean;
  serverNow: string;
  /** The workflow task the run waits on (stage awaiting): what to decide, and the options. */
  task?: WorkflowTaskDto;
}

export interface WorkflowTaskDto {
  nodeId: string;
  /** What the person decides (the node's text). */
  text: string;
  options: { key: string; text: string }[];
  /** The workflow role the task went to: every member gets it in SCO's workflow inbox. */
  role: string;
  /** SCO's workflow task id, once the run linked it. */
  taskId: string | null;
  /** UTC, when the run started waiting. */
  since: string | null;
}

/** A Test-tab playground issue (test-issues.ts) with its latest analysis. */
export interface TestIssue {
  uid: string;
  record: string;
  /** The issue's SCO status: a closed issue is never analysed again. */
  status: string;
  severity: number | null;
  urgency: number | null;
  description: string | null;
  createdAt: string | null;
  analysis: { id: number; status: string; recommendation: string | null } | null;
}

export interface RunSummary {
  analysisId: number;
  issueUid: string;
  /** The issue's SCO status now (open, closed, …); `status` is the analysis's. */
  issueStatus: string;
  rev: number | null;
  status: string;
  outcomeNode: string | null;
  recommendation: string | null;
  startedAt: string | null;
  durationMs: number | null;
  steps: number;
}

export interface RevisionSummary {
  rev: number;
  deployedAt: string;
  sourceSha: string;
  systemVersion: number;
  poolSize: number;
  sqlGenerator: SqlGeneratorKind;
}

export interface RevisionSnapshot extends RevisionSummary {
  caseId: string;
  definition: ProcessDefinition;
  nodeLogic: NodeLogicMap;
  specJson: string;
  bplSource: string;
}

// ── SCO AI Assistant readiness (design §14.5) ──────────────────────────

export interface AiAssistantStatus {
  credentials: {
    /** The SCO AI Assistant package is in SCO (false: its tables do not exist). */
    installed: boolean;
    configured: boolean;
    enabled: boolean;
    vendor: string | null;
    modelName: string | null;
    llmDeployment: { name: string | null };
    embeddingDeployment: { name: string | null };
  };
  index: {
    ddl: { rows: number | null; lastFinished: string | null };
    ner: { rows: number | null; lastFinished: string | null };
    systemMemories: number | null;
  };
  refresh: {
    state: 'up-to-date' | 'pending' | 'running' | 'failed' | 'not-configured' | 'unknown';
    lastStarted: string | null;
    lastFinished: string | null;
    lastResult: string | null;
    pendingTriggers: string[];
    recent: { trigger: string; startedAt: string | null; finishedAt: string | null; result: string | null }[];
  };
  workbench: { systemClassesVersion: number | null; expectedVersion: number };
}

/** Re-exported for the route layer. */
export type { DecisionQuery };
