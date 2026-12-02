import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import type { LiveAnalysis, ProcessDefinition, RunStepDto } from '../../services/analysis.models';
import { MiniTreeComponent } from './mini-tree';
import { layoutMiniTree } from './mini-tree-layout';
import { StepDrawerComponent } from './step-drawer';
import { displayValue, describeStep } from './step-detail';
import { elapsedMs, formatDuration } from './time-format';
import { stageViews, stepNodeId, tracePath, workflowChoice } from './trace-path';
import { NodeNamePipe, WithNodeNamesPipe } from '../../business-process/node-name';

/**
 * The run viewer shared by the Issue Management analysis card and the Business
 * Process page's Runs tab (design §13.3): a stage stepper, a read-only mini tree
 * of the revision that ran, and a step timeline whose rows open into drawers.
 *
 * Inputs only — the host fetches (and polls) the LiveAnalysis and the revision's
 * definition. With `definition` null (an analysis run by a non-Workbench BP, or
 * while the revision is loading) only the stages and any steps are shown.
 */
@Component({
  selector: 'app-run-trace',
  standalone: true,
  imports: [MiniTreeComponent, StepDrawerComponent, NodeNamePipe, WithNodeNamesPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './run-trace.html',
  styleUrl: './run-trace.css',
})
export class RunTraceComponent {
  readonly live = input.required<LiveAnalysis>();
  readonly definition = input<ProcessDefinition | null>(null);

  /** Step ids whose drawer is open. Replaced, never mutated. */
  private readonly expanded = signal<ReadonlySet<string>>(new Set());

  readonly stages = computed(() => stageViews(this.live().stage));

  readonly layout = computed(() => {
    const def = this.definition();
    return def && def.nodes.length ? layoutMiniTree(def) : null;
  });

  readonly path = computed(() => tracePath(this.definition(), this.live().steps, this.live().terminal));

  /** The running step (or the workflow step waiting for its person), while the run is live. */
  readonly runningStep = computed<RunStepDto | null>(() => {
    const live = this.live();
    if (live.terminal) return null;
    return [...live.steps].reverse().find((s) => s.status === 'running' || s.status === 'waiting') ?? null;
  });

  /** "12 s" for the running step, timed against the server's clock. */
  readonly runningElapsed = computed(() => {
    const step = this.runningStep();
    if (!step) return null;
    const ms = elapsedMs(step.startedAt, this.live().serverNow);
    return ms === null ? null : formatDuration(ms);
  });

  /** Decision node id → the answer on the edge the run took out of it. */
  private readonly answers = computed(() => {
    const def = this.definition();
    const taken = this.path().takenEdges;
    const map = new Map<string, string>();
    for (const e of def?.edges ?? []) {
      if (taken.has(e.id)) map.set(e.from, e.label);
    }
    return map;
  });

  /** Built in SCO Workbench (steps and tree to show); an older backend does not say, so guess from what there is. */
  readonly isWorkbenchRun = computed(() => this.live().builtByWorkbench ?? (this.live().steps.length > 0 || this.definition() !== null));

  isExpanded(step: RunStepDto): boolean {
    return this.expanded().has(step.id);
  }

  toggle(step: RunStepDto): void {
    const next = new Set(this.expanded());
    if (next.has(step.id)) next.delete(step.id);
    else next.add(step.id);
    this.expanded.set(next);
  }

  /** The decision's value, or null for a step that has none (yet). */
  valueOf(step: RunStepDto): string | null {
    if (step.kind === 'workflow') return workflowChoice(step);
    if (step.kind !== 'decision' || step.status === 'running') return null;
    const value = describeStep(step.input, step.output).value;
    return value ?? (step.status === 'undetermined' ? displayValue('') : null);
  }

  answerOf(step: RunStepDto): string | null {
    return step.kind === 'decision' ? this.answers().get(stepNodeId(step)) ?? null : null;
  }

  durationOf(step: RunStepDto): string {
    if (step === this.runningStep()) return this.runningElapsed() ?? 'running…';
    return formatDuration(step.durationMs);
  }

  statusLabel(step: RunStepDto): string {
    if (step.status === 'running') return this.live().terminal ? 'stopped' : 'running';
    if (step.status === 'waiting') return this.live().terminal ? 'stopped' : 'waiting for a decision';
    if (step.kind === 'workflow' && step.status === 'done') return 'decided';
    return step.status;
  }

  /** A running step of a finished run was cut short by the failure. */
  statusClass(step: RunStepDto): string {
    if ((step.status === 'running' || step.status === 'waiting') && this.live().terminal) return 'failed';
    return step.status;
  }
}
