/**
 * The business-process runtime the REST routes and the agent tools share: one
 * ProcessService (cases, design-time SQL), one DeployExecutor (plan/apply,
 * delete, upgrade — one at a time per SCO instance) and the SCO issue client.
 */
import { workflowEnabled } from '../config/features.js';
import { scoAccountName } from './workflow-users.js';
import type Database from 'better-sqlite3';
import type { Env } from '../config/env.js';
import type { IrisServices } from '../iris/index.js';
import { ScbiIssueClient } from '../iris/scbi-issue-client.js';
import { ProcessService } from './process-service.js';
import { DeployExecutor } from './deploy-executor.js';
import type { ProcessLookup } from '../iris/run-trace-ops.js';
import type { SqlGenerator } from './sql/generator-port.js';
import type { PlannerDeps } from './deploy-planner.js';

export interface ProcessRuntime {
  service: ProcessService;
  executor: DeployExecutor;
  scbi: ScbiIssueClient;
  /** Which live Workbench case owns a production item name. */
  lookup: ProcessLookup;
  /** The SCO account the Workbench connects as, spelled as IRIS spells it: a member of the workflow role (design 2026-11-02 §3). */
  workflowUser: () => Promise<string>;
}

export interface ProcessRuntimeOptions {
  /** Stage 2: the SCO AI Assistant generator. */
  assistantGenerator?: () => SqlGenerator;
  memoryShas?: PlannerDeps['memoryShas'];
  aiCredentials?: PlannerDeps['aiCredentials'];
}

export function createProcessRuntime(env: Env, iris: IrisServices, db: Database.Database, opts: ProcessRuntimeOptions = {}): ProcessRuntime {
  const workflowUser = scoAccountName(iris.atelier, env.SCO_USER);
  // Human decision nodes only with WORKFLOW_ENABLED=1 (SC-2864): off by default.
  const withWorkflow = workflowEnabled(env);
  const service = new ProcessService({ iris, db, workflowEnabled: withWorkflow, ...(opts.assistantGenerator ? { assistantGenerator: opts.assistantGenerator } : {}) });
  const scbi = new ScbiIssueClient({
    host: env.SCO_HOST,
    port: env.SCO_WEB_PORT,
    namespace: env.SCO_NAMESPACE,
    user: env.SCO_USER,
    password: env.SCO_PASSWORD,
    prefix: env.SCO_WEB_PREFIX,
    timeoutMs: env.SCO_HTTP_TIMEOUT_MS,
  });
  const executor = new DeployExecutor({
    iris,
    runner: service.runner,
    service,
    scbi,
    ...(opts.memoryShas ? { memoryShas: opts.memoryShas } : {}),
    ...(opts.aiCredentials ? { aiCredentials: opts.aiCredentials } : {}),
    // Workflow tasks go to the workflow role; the deploy makes this account a member (design 2026-11-02 §3),
    // under IRIS's spelling of it, so the tasks show in its Workflow Inbox.
    workflowUser,
    workflowEnabled: withWorkflow,
    // The names SCO runs them under (a rename counts once it is deployed).
    deployedItems: () =>
      service.repo
        .list()
        .filter((c) => c.everDeployed && c.currentRev !== null)
        .map((c) => service.deployedIdentity(c)?.itemName ?? c.definition.itemName),
  });
  // An analysis names the process it ran on, which may be an old name of a renamed one.
  const lookup: ProcessLookup = (processName) => {
    const c = service.repo.findByItemName(processName) ?? service.repo.list().find((x) => service.itemNamesOf(x).includes(processName)) ?? null;
    return c && c.everDeployed ? { caseId: c.id, itemName: c.definition.itemName } : null;
  };
  return { service, executor, scbi, lookup, workflowUser };
}
