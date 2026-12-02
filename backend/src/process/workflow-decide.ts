/**
 * A person's decision on a workflow task (design 2026-11-02 §5.3), taken through IRIS
 * Workflow itself: SC.Workbench.BP.Admin.Decide marks the analysis running again and then
 * completes the task (EnsLib.Workflow.Engine.CompleteTask), which resumes the run down the
 * chosen branch. Not SCO's completeissueworkflow: that records one decision per analysis,
 * waits 5 s and leaves the issue "workflow action triggered", so a process could not ask
 * a second person.
 */
import { z } from 'zod';
import type { ProcessLookup } from '../iris/run-trace-ops.js';
import { readLiveAnalysis } from '../iris/run-trace-ops.js';
import type { SqlQuerier } from '../iris/schema-ops.js';
import type { NativeClient } from '../iris/native-client.js';
import { ConflictError, ValidationError } from '../iris/iris-error.js';
import { runAdminChange } from './system-classes.js';

export const decideBodySchema = z.object({ option: z.string().trim().min(1).max(10) });

export interface DecideResult {
  uid: string;
  nodeId: string;
  option: string;
  text: string;
}

/** Takes the decision in SCO: "OK", or why it was refused. */
export type DecidePort = (analysisId: number, taskId: string, option: string) => Promise<string>;

/**
 * The real port: SC.Workbench.BP.Admin.Decide in the admin background job. Not called over
 * the Native SDK directly: that process is in a transaction, so the analysis's save and lock
 * would last until it ends (and a closed connection would roll the decision back).
 */
export function nativeDecide(native: NativeClient): DecidePort {
  return async (analysisId, taskId, option) => {
    const r = await runAdminChange(native, 'decide', `${analysisId}|${taskId}|${option}`, DECIDE_TIMEOUT_SECONDS);
    return r.ok ? 'OK' : r.text.replace(/^ERROR #5001: /, '');
  };
}

/** How long a decision may take in SCO (it only saves the analysis and completes the task). */
const DECIDE_TIMEOUT_SECONDS = 15;

/**
 * Choose `option` on the task the issue's latest run waits on. Refuses an issue whose
 * run is not waiting (decided, cancelled, never asked), a run not linked to its task yet,
 * and an option the task does not offer.
 */
export async function decideWorkflow(q: SqlQuerier, decide: DecidePort, lookup: ProcessLookup, uid: string, option: string): Promise<DecideResult> {
  const live = await readLiveAnalysis(q, uid, lookup);
  const task = live.task;
  if (live.stage !== 'awaiting' || !task || !live.analysis) {
    throw new ConflictError(`${uid} is not waiting for a decision${live.stage === 'completed' ? ' (its run has finished)' : ''}.`);
  }
  const key = option.trim().toUpperCase();
  const chosen = task.options.find((o) => o.key === key);
  if (!chosen) throw new ValidationError(`${task.nodeId} offers ${task.options.map((o) => o.key).join(', ')}, not "${option}".`);
  // The run links its task within a second of sending it.
  if (!task.taskId) throw new ConflictError(`${uid}'s task is not ready yet; try again in a moment.`);
  const res = await decide(live.analysis.id, task.taskId, key);
  if (res !== 'OK') throw new ConflictError(`SCO did not take the choice: ${res}`);
  return { uid, nodeId: task.nodeId, option: key, text: chosen.text };
}
