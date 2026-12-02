/**
 * Features the backend turns on for this install, from `/config.json`. Unlike `aiEnabled`
 * (ai-status.ts, fail-open), each is OFF unless the backend says `true`: a config that never
 * loads, or an older backend without the field, must not show a feature SCO cannot back yet.
 *
 * Mutable module state set once during bootstrap, like ./api.ts and ./ai-status.ts.
 */

/**
 * Human decision (Workflow) nodes in business processes: shown only with the backend's
 * WORKFLOW_ENABLED=1, until SCO supports several decisions per analysis (SC-2864).
 */
let workflowEnabled = false;

/** Apply the backend's `workflowEnabled`; anything but an explicit `true` leaves it off. */
export function setWorkflowEnabled(value: unknown): void {
  workflowEnabled = value === true;
}

/** Are Human decision nodes offered here? */
export function isWorkflowEnabled(): boolean {
  return workflowEnabled;
}
