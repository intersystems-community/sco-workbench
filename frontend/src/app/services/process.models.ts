/**
 * Wire shapes of the Business Process REST API (/api/processes), mirrored from
 * the backend — backend/src/process/process-definition.model.ts and
 * backend/src/process/api-models.ts are the source of truth. Names are kept
 * identical so a diff between the two files shows any drift.
 *
 * The run-time trace shapes (LiveAnalysis, RunStepDto, AnalysisRow,
 * AnalysisStage) live in analysis.models.ts, which the issue page shares.
 */
import type { DecideResult, LiveAnalysis, WorkflowTask } from './analysis.models';
import type {
  AnswerType,
  NodeLogic,
  NodeLogicMap,
  OrderSpec,
  ProcessDefinition,
  Quantifier,
  SetAggregate,
  SqlFlag,
  SqlGeneratorKind,
} from './process-definition.models';

export * from './process-definition.models';

// ── API (api-models.ts) ───────────────────────────────────────────────

/** missing: deployed, but SCO no longer has it (restarted, restored or edited by hand). */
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
  answerTypes: Record<string, AnswerType>;
  edgeMeaning: Record<string, string>;
}

export type NodeStatusKind = 'confirmed' | 'unconfirmed' | 're-resolve' | 're-test' | 're-preview' | 're-confirm';

export interface NodeStatus {
  nodeId: string;
  status: NodeStatusKind;
  reason?: string;
  hasDraft: boolean;
  /** Confirmed without data: its SQL was checked on stand-in values, never on a real record. */
  noData?: boolean;
}

export interface ProcessSummary {
  id: string;
  /** The draft's name. */
  itemName: string;
  /** The name SCO runs it under (the deployed version's); differs from itemName after a rename not yet deployed. Null: never deployed. */
  deployedItemName?: string | null;
  /** The deployed version's impacted object type; null: never deployed. */
  deployedBindingType?: string | null;
  description?: string;
  bindingType: string;
  state: ProcessState;
  currentRev: number | null;
  everDeployed: boolean;
  /** The shipped sample: read-only in the Workbench; duplicate it to make a version to change. */
  builtIn?: boolean;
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
  drafts: NodeLogicMap;
  nodeStatus: Record<string, NodeStatus>;
  validation: ValidationReport;
  className: string;
  /** Every deployed version, newest first (the version picker). */
  versions: VersionSummary[];
  /** The deployed version the draft is identical to (null: an edited draft, or never deployed). */
  draftVersion: number | null;
}

/** One deployed version of a process. */
export interface VersionSummary {
  rev: number;
  deployedAt: string;
  poolSize: number;
  /** The version SCO runs now. */
  current: boolean;
}

export interface PlanIssue {
  code: string;
  detail: string;
  nodeId?: string;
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
  | { op: 'ensureWorkflow'; item: string; user: string; detail: string }
  | { op: 'retireItem'; item: string; class: string; detail: string }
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
  workflow?: { item: 'enabled' | 'disabled' | 'missing'; user: string | null; member: boolean; waiting: number };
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
  settingsOnly: boolean;
  /** A rename or a type change, and what in SCO depends on the deployed name / type (backend dependencies.ts). */
  dependencies?: PlanDependencies;
  planHash: string;
  computedAt: string;
}

export interface PlanDependencyKpi {
  name: string;
  baseObject: string | null;
  /** rename: its analysis service becomes the new name; detach: it is cleared. */
  change: 'rename' | 'detach';
  detail: string;
}

export interface PlanDependencyIssues {
  change: 'rename' | 'detach';
  count: number;
  sample: string[];
  detail: string;
}

export interface PlanDependencies {
  from: { itemName: string; impactedObjectType: string };
  to: { itemName: string; impactedObjectType: string };
  summary: string;
  kpis: PlanDependencyKpi[];
  issues: PlanDependencyIssues[];
  /** What happens to them if they are left as they are. */
  ifLeft: string;
}

/** Are there KPIs or issues the user must decide about? */
export function hasDependencies(d: PlanDependencies | null | undefined): boolean {
  return !!d && (d.kpis.length > 0 || d.issues.length > 0);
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
  nodeErrors?: Record<string, string>;
  /** What was updated, when the user chose to update the dependencies. */
  dependencies?: { updated: string[]; errors: string[] };
  /** Deployed, but something after the check did not complete (a dependency, or taking out the old item). */
  warnings?: string[];
}

export interface DeleteResult {
  ok: boolean;
  caseId: string;
  steps: DeployStep[];
  warnings: PlanIssue[];
  error?: string;
  /** What was cleared in SCO, when the user chose to clear the KPIs and open issues. */
  dependencies?: { updated: string[]; errors: string[] };
}

/** What a delete would do, read from SCO before the user confirms (backend DeletePlan). */
export interface DeletePlan {
  /** The name SCO runs the process under; null when it was never deployed (nothing in SCO changes). */
  itemName: string | null;
  blockers: PlanIssue[];
  warnings: PlanIssue[];
  /** The KPIs and open issues that use it; the user chooses whether to clear them. */
  dependencies?: PlanDependencies;
}

export type GenerateShape = 'set' | 'scalar' | 'template' | 'composed' | 'compound';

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
  /** SQL the Workbench Bot wrote itself after the SCO AI Assistant failed (same form and checks as manualSql). */
  workbenchSql?: string;
}

export interface GenerateRequestBody {
  question: string;
  /** The SCO tables the question uses: their schema goes with the request (backend schema-context.ts). */
  tables?: string[];
  /** The exact columns the question uses (Table.column), as the Workbench Bot mapped them: checked, then named in the request. */
  fields?: string[];
  interpretation?: string;
  label?: string;
  variableName?: string;
  shape: GenerateShape;
  columns?: string[];
  aggregate?: SetAggregate;
  orderBy?: OrderSpec[];
  field?: string;
  over?: string;
  quantifier?: Quantifier;
  conditionColumn?: string;
  clauses?: ClauseSpec[];
  combine?: string;
  refersTo?: string[];
  manualSql?: string;
  /** SQL the Workbench Bot wrote itself after the SCO AI Assistant failed (same form and checks as manualSql). */
  workbenchSql?: string;
  record?: string;
  asOf?: string;
  exampleRecord?: string;
  feedback?: string;
  memoryRefs?: NodeLogic['memoryRefs'];
  entityRefs?: NodeLogic['entityRefs'];
}

export interface GenerationAttempt {
  by: 'assistant' | 'mock' | 'manual' | 'template' | 'derived';
  requestText?: string;
  sql?: string;
  summary?: string;
  error?: string;
  reason?: string;
}

export interface GenerateResult {
  ok: boolean;
  nodeId: string;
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
  sql: string;
  markedSql: string;
  params: BoundParam[];
  raw: unknown;
  ms: number;
  error?: string;
}

/** Where a preview's record and time came from (backend previewTarget); `note` says it in words. */
export interface PreviewTargetInfo {
  recordSource: 'chosen' | 'last-preview' | 'newest-issue' | 'first-record' | 'stand-in';
  issueUid?: string;
  testIssue?: boolean;
  asOfSource: 'sco-now' | 'chosen' | 'last-preview';
  note: string;
}

/** A preview on an empty bound table: the SQL was checked on stand-ins, but no answer can be shown. */
export interface PreviewNoData {
  boundType: string;
  standIns: { marker: string; value: string }[];
  note: string;
}

/** Where a real run on the preview record leaves the path to the node (backend preview.ts). */
export interface PreviewOffPath {
  nodeId: string;
  label: string;
  reason: 'branch' | 'undetermined' | 'nomatch' | 'unconfirmed';
  value: string;
  edgeLabel: string | null;
  to: string | null;
  recommendation: string | null;
  /** Decisions between that point and the node that a real run never works out. */
  skipped: string[];
}

export interface PreviewResult {
  nodeId: string;
  /** Ran with SQL edited in the preview, not the decision's own. */
  trial?: true;
  record: string;
  asOf: string;
  answerType: AnswerType;
  value: string;
  /** nodata: the bound table has no records, so the value is no answer (see noData). */
  outcome: 'edge' | 'undetermined' | 'nomatch' | 'nodata';
  edge: { edgeId: string; label: string; to: string } | null;
  answer: QueryRun;
  /** Every clause runs in a preview; `skippedAtRunTime`: a real run never asks it (earlier clauses decide). */
  clauses?: (QueryRun & { clause: number; text: string; value: '1' | '0' | ''; skippedAtRunTime?: true })[];
  evidence?: {
    columns: string[];
    rows: Record<string, unknown>[];
    total?: number;
    error?: string;
    /** The evidence SQL that ran (named markers), its parameters, and whether it was edited by hand. */
    markedSql?: string;
    params?: QueryRun['params'];
    edited?: boolean;
  };
  outputs?: Record<string, string>;
  /** The SQL each named output ran, with its parameters. */
  outputSql?: Record<string, { markedSql: string; params: QueryRun['params'] }>;
  /** Where the record and the As-of time came from. */
  target?: PreviewTargetInfo;
  ancestors: { nodeId: string; label: string; value: string; edgeLabel: string | null; edgeTo: string | null; confirmed: boolean; leadsHere: boolean }[];
  /** Set when a real run on this record would not reach the node: the preview then checks only its SQL. */
  offPath?: PreviewOffPath;
  pathNote?: string;
  /** Set when the bound table has no records: the SQL ran on stand-in values (backend stand-ins.ts). */
  noData?: PreviewNoData;
  flags: SqlFlag[];
  warnings: string[];
  ms: number;
}

export interface RecordOption {
  uid: string;
  label: string;
  fields: Record<string, unknown>;
}

/** A Test-tab playground issue with its latest analysis (backend test-issues.ts). */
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

export interface TestIssueRequestBody {
  record: string;
  severity: number;
  urgency: number;
  description?: string;
}

/** A test issue created (not run: Run starts its analysis). */
export interface TestIssueCreated {
  uid: string;
}

export interface TestIssueStarted {
  uid: string;
  started: boolean;
  error?: string;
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

// ── Route-specific bodies and responses (process-routes) ──────────────

export interface ObjectTypeOption {
  name: string;
  className: string;
  table: string;
}

export interface PropertyOption {
  name: string;
  type: string;
  isReference: boolean;
}

export interface RecordsPage {
  records: RecordOption[];
  defaultRecord: string | null;
}

export interface ProcessSources {
  className: string;
  specJson: string;
  bplSource: string;
}

export interface PreviewRequestBody {
  record?: string;
  asOf?: string;
  useDraft?: boolean;
  /** Trial SQL for the answer (one per clause of a compound If): run once, never stored. */
  answers?: string[];
  exampleRecord?: string;
}

export interface ConfirmRequestBody {
  variableName?: string;
  interpretation?: string;
  acceptFlags?: string[];
  /** Test: record this run (record and SCO time) as the decision's test. */
  testedOn?: { record?: string; asOf?: string };
}

export interface DeployRequestBody {
  planHash: string;
  overrideDrift?: boolean;
  /** Required when the plan lists dependencies: the user's answer. */
  updateDependencies?: boolean;
}

export interface LogicPatchBody {
  variableName?: string;
  label?: string;
}

export interface ListFilter {
  bindingType?: string;
  deployed?: boolean;
}

export type { DecideResult, LiveAnalysis, WorkflowTask };

/** GET /meta/workflow-users: the workflow role and who is in it (design 2026-11-02). */
export interface WorkflowUsers {
  role: string;
  roleExists: boolean;
  users: { name: string; fullName: string | null; current: boolean; member: boolean }[];
}

/** A parameter a node's SQL may use, and where its value comes from (GET …/nodes/:nodeId/parameters). */
export interface NodeParameter {
  /** The marker as stored, without its colon ("impacted_uid", "node_n4"). */
  marker: string;
  source: 'impacted' | 'issue' | 'run' | 'node' | 'output';
  /** Its type in plain words ("timestamp", "text", "yes / no (1 or 0)"). */
  type: string;
  /** The field's IRIS type, for an impacted or issue field. */
  irisType?: string;
  /** What it stands for ("the impacted SupplyShipment's committedTimeOfArrival"). */
  meaning: string;
  /** How a run sets its value. */
  how: string;
  /** The SQL that produces the value. */
  sql?: string;
  nodeId?: string;
  /** Not usable yet, and why. */
  unavailable?: string;
}
