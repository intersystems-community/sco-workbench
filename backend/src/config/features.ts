/**
 * Features a Workbench install turns on through its env. Each one is off unless set
 * explicitly, so a customer's install never shows something SCO cannot fully back yet.
 */
import type { Env } from './env.js';

/**
 * Human decision (Workflow) nodes in business processes. Off by default — SCO supports one
 * decision per analysis today (SC-2864) — and on only with WORKFLOW_ENABLED=1. Internal.
 */
export function workflowEnabled(env: Pick<Env, 'WORKFLOW_ENABLED'>): boolean {
  return env.WORKFLOW_ENABLED?.trim() === '1';
}
