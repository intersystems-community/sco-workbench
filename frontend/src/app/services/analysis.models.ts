/**
 * Wire shapes of the issue-analysis routes (`/api/issues/:uid/analysis*`,
 * `/api/issues/:uid/close`), the process lookups the analysis card needs
 * (`/api/processes?bindingType=…&deployed=1`, `/api/processes/:id/revisions/:rev`)
 * and `/api/ai-assistant/status`.
 *
 * Mirrors backend/src/process/api-models.ts and process-definition.model.ts —
 * names are identical so the two can be diffed. Only the parts the issue page,
 * the run trace and the status bar read are mirrored ("lite" types); keep them in
 * step with the backend when it changes.
 */

// ── Process definition (what the mini tree draws) ─────────────────────

export type NodeKind = 'start' | 'if' | 'switch' | 'workflow' | 'leaf';
export type SqlGeneratorKind = 'mock' | 'assistant';

export interface ProcessNode {
  readonly id: string;
  readonly kind: NodeKind;
  readonly text: string;
}

export interface ProcessEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly label: string;
  readonly order: number;
}

export interface ProcessBinding {
  readonly impactedObjectType: string;
  readonly kpiName?: string;
}

export interface ProcessDefinition {
  readonly id: string;
  readonly caseUid: string;
  readonly itemName: string;
  readonly description?: string;
  readonly binding: ProcessBinding;
  readonly poolSize: number;
  readonly sqlGenerator: SqlGeneratorKind;
  readonly nodes: readonly ProcessNode[];
  readonly edges: readonly ProcessEdge[];
  readonly nextNodeSeq: number;
  readonly layout?: Readonly<Record<string, { x: number; y: number }>>;
  readonly updatedAt: string;
}

// ── Processes ─────────────────────────────────────────────────────────

/** missing: deployed, but SCO no longer has it (restarted, restored or edited by hand). */
export type ProcessState = 'draft' | 'deploying' | 'deployed' | 'modified' | 'missing' | 'failed' | 'deleted';

/** The list row of a Workbench process (ProcessSummary-lite). */
export interface ProcessSummary {
  readonly id: string;
  /** Production item name == Issue.processName. */
  readonly itemName: string;
  readonly description?: string;
  readonly bindingType: string;
  readonly state: ProcessState;
  readonly currentRev: number | null;
  readonly everDeployed?: boolean;
  readonly decisionCount?: number;
  readonly updatedAt?: string;
}

/** A deployed revision of a process (RevisionSnapshot-lite: no node logic / BPL). */
export interface RevisionSnapshot {
  readonly rev: number;
  readonly caseId: string;
  readonly deployedAt: string;
  readonly definition: ProcessDefinition;
}

// ── Run time: live analysis ───────────────────────────────────────────

export type AnalysisStage =
  | 'none'
  | 'queued'
  | 'dispatching'
  | 'waiting'
  | 'running'
  /** A workflow node waits for a person to choose (design 2026-11-02 §5.2). */
  | 'awaiting'
  | 'completed'
  | 'failed';

export type RunStepKind = 'system' | 'decision' | 'workflow' | 'leaf' | 'outcome' | 'error';
export type RunStepStatus = 'running' | 'waiting' | 'done' | 'undetermined' | 'cancelled' | 'failed';

export interface RunStepDto {
  readonly id: string;
  /** load | n2 | finalise | undetermined:n2 | nomatch:n2 | error */
  readonly nodeId: string;
  readonly kind: RunStepKind;
  readonly label: string;
  readonly status: RunStepStatus;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly durationMs: number | null;
  /** JSON: SQL text(s) and parameter names and values | request ids. */
  readonly input: unknown;
  /** JSON: value, clause values, outputs, ≤10 evidence rows, ms, SQL error | recommendation. */
  readonly output: unknown;
}

export interface AnalysisRow {
  readonly id: number;
  readonly runSequence: number | null;
  readonly processName: string | null;
  readonly status: string;
  readonly statusMessage: string | null;
  readonly recommendation: string | null;
  readonly supportingData: string | null;
  readonly sessionId: number | null;
  readonly createdAt: string | null;
}

export interface LiveAnalysis {
  readonly issueUid: string;
  readonly analysis: AnalysisRow | null;
  readonly stage: AnalysisStage;
  /** One-line headline: "n2 · running query (12 ms)", "Completed", the error… */
  readonly headline: string;
  readonly terminal: boolean;
  readonly steps: readonly RunStepDto[];
  /** The Workbench process + revision that ran, when it was one of ours. */
  readonly revision: { readonly caseId: string; readonly rev: number | null; readonly itemName: string } | null;
  /**
   * A process built in SCO Workbench ran it: its steps and tree can be shown. False:
   * a process built elsewhere, which leaves only SCO's own status, message and
   * supporting data. Absent from an older backend: guessed from the steps.
   */
  readonly builtByWorkbench?: boolean;
  readonly serverNow: string;
  /** The workflow task the run waits on (stage awaiting). */
  readonly task?: WorkflowTask;
}

/** A workflow task waiting for a person: what to decide, and the options (A, B, …). */
export interface WorkflowTask {
  readonly nodeId: string;
  readonly text: string;
  readonly options: readonly { readonly key: string; readonly text: string }[];
  /** The workflow role the task went to: every member gets it in SCO's workflow inbox. */
  readonly role: string;
  readonly taskId: string | null;
  /** UTC, when the run started waiting. */
  readonly since: string | null;
}

/** POST …/decide result. */
export interface DecideResult {
  readonly uid: string;
  readonly nodeId: string;
  readonly option: string;
  readonly text: string;
}

// ── SCO AI Assistant readiness (design §14.5) ──────────────────────────

export type AiRefreshState = 'up-to-date' | 'pending' | 'running' | 'failed' | 'not-configured' | 'unknown';

export interface AiRefreshLogEntry {
  readonly trigger: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly result: string | null;
}

export interface AiAssistantStatus {
  readonly credentials: {
    /** The SCO AI Assistant package is in SCO (false: its tables do not exist). */
    readonly installed: boolean;
    readonly configured: boolean;
    readonly enabled: boolean;
    readonly vendor: string | null;
    readonly modelName: string | null;
    readonly llmDeployment: { readonly name: string | null };
    readonly embeddingDeployment: { readonly name: string | null };
  };
  readonly index: {
    readonly ddl: { readonly rows: number | null; readonly lastFinished: string | null };
    readonly ner: { readonly rows: number | null; readonly lastFinished: string | null };
    readonly systemMemories: number | null;
  };
  readonly refresh: {
    readonly state: AiRefreshState;
    readonly lastStarted: string | null;
    readonly lastFinished: string | null;
    readonly lastResult: string | null;
    readonly pendingTriggers: readonly string[];
    readonly recent: readonly AiRefreshLogEntry[];
  };
  readonly workbench: { readonly systemClassesVersion: number | null; readonly expectedVersion: number };
}

/** SCO's own cap on Issue.resolutionNote, which the close comment becomes (design §5.3). */
export const CLOSE_COMMENT_MAX = 512;

/** Stages after which nothing more will happen to the analysis. */
export const TERMINAL_STAGES: readonly AnalysisStage[] = ['completed', 'failed'];
