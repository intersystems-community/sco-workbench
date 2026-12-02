import type { AnalysisStage, ProcessDefinition, RunStepDto } from '../../services/analysis.models';
import { describeStep } from './step-detail';

/**
 * Where a run went in its tree, derived from the RunSteps alone (design §13.1):
 * a tree gives every node a unique incoming edge, so the next visited node names
 * the edge that was taken — no edge id is recorded at run time.
 */
export interface TracePath {
  /** Definition node ids the run reached, the start node included. */
  readonly visited: ReadonlySet<string>;
  /** Edge ids on the path. */
  readonly takenEdges: ReadonlySet<string>;
  /** The node whose step is still running (only while the run is live). */
  readonly current: string | null;
  /** The node whose step was cut short by a failure. */
  readonly failed: string | null;
  /** Decision nodes that ended Undetermined or with no rule matching. */
  readonly undetermined: ReadonlySet<string>;
  /** Display value of each decision that finished ("yes", "3", "Late"). */
  readonly results: ReadonlyMap<string, string>;
  /** Who chose a human decision's option, by node ("SuperUser"), when SCO recorded it. */
  readonly deciders: ReadonlyMap<string, string>;
}

const EMPTY: TracePath = {
  visited: new Set(),
  takenEdges: new Set(),
  current: null,
  failed: null,
  undetermined: new Set(),
  results: new Map(),
  deciders: new Map(),
};

/** "undetermined:n2" / "nomatch:n2" → n2; anything else unchanged. */
export function stepNodeId(step: Pick<RunStepDto, 'nodeId'>): string {
  const i = step.nodeId.indexOf(':');
  return i >= 0 ? step.nodeId.slice(i + 1) : step.nodeId;
}

export function tracePath(
  definition: ProcessDefinition | null,
  steps: readonly RunStepDto[],
  terminal: boolean,
): TracePath {
  if (!definition || !steps.length) return EMPTY;
  const nodeIds = new Set(definition.nodes.map((n) => n.id));
  const onTree = steps.filter((s) => nodeIds.has(stepNodeId(s)));
  const pathNodes = dedupe(onTree.filter((s) => !isOutcomeMarker(s)).map(stepNodeId));
  const start = definition.nodes.find((n) => n.kind === 'start')?.id ?? null;
  const ordered = start && !pathNodes.includes(start) ? [start, ...pathNodes] : pathNodes;

  // A workflow step waiting for its person is where the run is, too.
  const running = [...onTree].reverse().find((s) => s.status === 'running' || s.status === 'waiting') ?? null;
  const failedStep = onTree.find((s) => s.status === 'failed') ?? null;

  return {
    visited: new Set(ordered),
    takenEdges: takenEdges(definition, ordered),
    current: !terminal && running ? stepNodeId(running) : null,
    failed: failedStep ? stepNodeId(failedStep) : terminal && running ? stepNodeId(running) : null,
    undetermined: new Set(
      onTree.filter((s) => isOutcomeMarker(s) || s.status === 'undetermined').map(stepNodeId),
    ),
    results: decisionResults(onTree),
    deciders: decisionMakers(onTree),
  };
}

/** Each visited node's unique incoming edge; with several, the one from the node before it. */
export function takenEdges(definition: ProcessDefinition, ordered: readonly string[]): Set<string> {
  const taken = new Set<string>();
  ordered.forEach((nodeId, i) => {
    const before = ordered.slice(0, i);
    const incoming = definition.edges.filter((e) => e.to === nodeId);
    const edge =
      incoming.length === 1
        ? incoming[0]
        : incoming.find((e) => e.from === ordered[i - 1]) ?? incoming.find((e) => before.includes(e.from));
    // Only an edge from a node the run actually passed through counts as taken.
    if (edge && before.includes(edge.from)) taken.add(edge.id);
  });
  return taken;
}

function decisionResults(steps: readonly RunStepDto[]): Map<string, string> {
  const results = new Map<string, string>();
  for (const s of steps) {
    if (s.kind === 'workflow') {
      const choice = workflowChoice(s);
      if (choice) results.set(stepNodeId(s), choice);
      continue;
    }
    if (s.kind !== 'decision' || s.status === 'running') continue;
    const value = describeStep(s.input, s.output).value;
    if (value !== null) results.set(stepNodeId(s), value);
  }
  return results;
}

/** Who chose each decided human decision's option (its step's decidedBy). */
function decisionMakers(steps: readonly RunStepDto[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of steps) {
    if (!workflowChoice(s)) continue;
    const by = (s.output as { decidedBy?: unknown }).decidedBy;
    if (typeof by === 'string' && by.trim()) out.set(stepNodeId(s), by.trim());
  }
  return out;
}

/** A decided workflow step's choice, "B · Reject"; null while it waits or once cancelled. */
export function workflowChoice(step: RunStepDto): string | null {
  if (step.kind !== 'workflow' || step.status !== 'done') return null;
  const out = (step.output && typeof step.output === 'object' ? step.output : {}) as { value?: unknown; option?: unknown };
  if (typeof out.value !== 'string' || !out.value) return null;
  return typeof out.option === 'string' && out.option ? `${out.value} · ${out.option}` : out.value;
}

/** An outcome step about a decision ("undetermined:n2") is not a visit of its own. */
function isOutcomeMarker(step: RunStepDto): boolean {
  return step.nodeId.includes(':');
}

function dedupe(ids: readonly string[]): string[] {
  return ids.filter((id, i) => ids.indexOf(id) === i);
}

// ── Stage stepper ──────────────────────────────────────────────────────

export type StageState = 'done' | 'current' | 'pending' | 'failed';

export interface StageView {
  readonly id: AnalysisStage;
  readonly label: string;
  readonly state: StageState;
}

const STAGES: readonly { id: AnalysisStage; label: string }[] = [
  { id: 'queued', label: 'Queued' },
  { id: 'dispatching', label: 'Dispatching' },
  { id: 'waiting', label: 'Waiting' },
  { id: 'running', label: 'Running' },
  { id: 'completed', label: 'Completed' },
];

/**
 * The stepper for `stage`: earlier stages done, this one current, later ones pending.
 * A run waiting for a person is running, shown as "Needs your decision".
 */
export function stageViews(stage: AnalysisStage): StageView[] {
  if (stage === 'awaiting') {
    return stageViews('running').map((s) => (s.id === 'running' ? { ...s, id: 'awaiting', label: 'Needs your decision' } : s));
  }
  if (stage === 'failed') {
    return [
      ...STAGES.slice(0, -1).map((s) => ({ ...s, state: 'done' as const })),
      { id: 'failed', label: 'Failed', state: 'failed' },
    ];
  }
  const at = STAGES.findIndex((s) => s.id === stage);
  return STAGES.map((s, i) => ({
    ...s,
    state: at < 0 ? 'pending' : i < at || stage === 'completed' ? 'done' : i === at ? 'current' : 'pending',
  }));
}
