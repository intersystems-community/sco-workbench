/**
 * Apply: the deterministic deploy executor (design §12.5). The agent never
 * sequences compile, register or enable calls itself; everything goes through
 * here, one deploy at a time per SCO instance, each step logged to deploy_log.
 *
 *   re-plan (planHash must still match) → ensure system classes → dry-compile a
 *   throwaway candidate (then delete it) → pause the item (update) → import +
 *   compile the real class (rollback: recompile r(N-1)) → add / update the item →
 *   enable (create, or if it was enabled) → verify → [update dependencies, when
 *   the user chose to] → record revision N.
 *
 * A rename adds the new class and item next to the old ones and verifies them
 * before touching the old item, then retires it (pause, remove, delete its
 * class). Until verify passes a failure removes what was added and the old item
 * runs on; after it, the new version is live, so updating dependencies and
 * retiring the old item are best effort — what failed is reported, and an old
 * item left behind is retired by the next plan.
 *
 * Why the dry-compile: a failed recompile does NOT keep the old version — verified
 * on SCO 1.7.3: after a failed compile the BPL's generated .Thread class is gone
 * and every analysis fails. Why pausing goes through SC.Workbench.BP.Admin: the
 * Native SDK cannot stop a running job (SC-2718), so it is done in a background
 * IRIS job.
 */
import { randomUUID } from 'node:crypto';
import type { IrisServices } from '../iris/index.js';
import type { ProcessCaseRecord, RevisionRecord } from '../db/process-cases.js';
import type { ProcessService } from './process-service.js';
import { builtInMessage } from './process-service.js';
import type { DeletePlan, DeleteResult, DeployPlan, DeployResult, DeployStep, PlanDependencies, PlanIssue } from './api-models.js';
import { ConflictError, ValidationError } from '../iris/iris-error.js';
import { addOrUpdateConfigItem, getProductionStatus, listConfigItems, removeConfigItem } from '../iris/production-ops.js';
import { generateProcessClass, processClassNames, CONTEXT_CLASS, LEGACY_WORKFLOW_ITEM, WORKFLOW_ITEM, WORKFLOW_ITEM_CLASS } from './process-generator.js';
import { planDeploy, sourceSha, specIdentity, PAUSE_WAIT_SECONDS, IN_FLIGHT, type PlannerDeps } from './deploy-planner.js';
import { ADMIN_CLASS, allSystemClasses, installOptionalSystemClasses, installSystemClasses, installedSystemVersion, runAdminChange, SYSTEM_VERSION } from './system-classes.js';
import { ANALYSIS_TABLE, ISSUE_TABLE } from './catalog.js';
import type { ScbiIssueClient } from '../iris/scbi-issue-client.js';
import { ensureRefreshTask } from '../ai-assistant/context-refresh.js';
import { log as backendLog } from '../util/log.js';
import { REFRESH_CLASS } from './system-classes-ai.js';
import { findDeleteDependencies, updateDependencies } from './dependencies.js';

/** Are there KPIs or issues the user must decide about? */
function hasDependencies(d: PlanDependencies | undefined | null): d is PlanDependencies {
  return !!d && (d.kpis.length > 0 || d.issues.length > 0);
}

/** One deploy at a time per SCO instance. */
let chain: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

export interface DeployOptions {
  overrideDrift?: boolean;
  /**
   * The user's answer when the plan lists dependencies (a rename or a type change):
   * true updates them, false leaves them. Required then; ignored otherwise.
   */
  updateDependencies?: boolean;
}

export interface ExecutorDeps extends PlannerDeps {
  service: ProcessService;
  scbi: ScbiIssueClient;
}

class StepFailure extends Error {
  constructor(
    message: string,
    readonly nodeErrors?: Record<string, string>,
  ) {
    super(message);
  }
}

/** Map compile errors back to node ids (BPL activity names start with the node id). */
export function mapCompileErrors(errors: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of errors) {
    const m = /\b(n[1-9][0-9]*) · /.exec(e);
    if (m && !out[m[1]!]) out[m[1]!] = e;
  }
  return out;
}

/**
 * Delete a class and everything generated with it (pattern "Name*": the BPL
 * compiler adds Name.Context, Name.Thread1… and NameMessagesReceived…), or a
 * package ("Pkg.*"), and verify nothing of it remains. Never a broader package:
 * another case's class could share it, and an item whose class vanished breaks
 * Ens.Director for the whole production.
 */
export async function deleteClasses(iris: IrisServices, pattern: string): Promise<{ ok: boolean; remaining: string[] }> {
  try {
    iris.native.callValue('%SYSTEM.OBJ', 'Delete', pattern, '-d');
  } catch {
    // %SYSTEM.OBJ.Delete reports an error status for the generated classes it already
    // removed with their parent (verified); the dictionary check below is authoritative.
  }
  const prefix = pattern.replace(/\*$/, '');
  const rows = await iris.atelier.query<{ Name: string }>('SELECT Name FROM %Dictionary.ClassDefinition WHERE Name %STARTSWITH ?', [prefix]);
  return { ok: rows.length === 0, remaining: rows.map((r) => r.Name) };
}

export class DeployExecutor {
  constructor(private readonly deps: ExecutorDeps) {}

  private get iris(): IrisServices {
    return this.deps.iris;
  }

  private get repo() {
    return this.deps.service.repo;
  }

  async plan(caseId: string): Promise<DeployPlan> {
    return (await this.planWithSnapshot(caseId)).plan;
  }

  /** The plan and the exact case record it hashed — what a deploy of that plan must use. */
  private async planWithSnapshot(caseId: string): Promise<{ plan: DeployPlan; c: ProcessCaseRecord }> {
    const c = this.deps.service.record(caseId);
    const rev = c.currentRev !== null ? this.repo.getRevision(caseId, c.currentRev) : null;
    return { plan: await planDeploy(this.deps, c, rev), c };
  }

  deploy(caseId: string, planHash: string, opts: DeployOptions = {}): Promise<DeployResult> {
    return exclusive(() => this.deployNow(caseId, planHash, opts));
  }

  /**
   * The workflow item tasks are sent to, enabled, and the user they are assigned to (a workflow
   * user in its role). Items are added disabled and enabled through the admin job, as process
   * items are: adding one enabled in a hot update can leave it not registered to run.
   */
  private async ensureWorkflow(item: string, user: string): Promise<string> {
    const prod = await this.productionName();
    const done: string[] = [];
    const existing = await this.iris.native.withFreshConnection((n) => listConfigItems(n, prod).find((i) => i.name === item));
    if (!existing) {
      const r = await this.iris.native.withFreshConnection((n) =>
        addOrUpdateConfigItem(n, null, { productionName: prod, className: WORKFLOW_ITEM_CLASS, name: item, enabled: false, poolSize: 1, settings: [{ name: 'AutoCreateRole', value: '1' }] }),
      );
      if (!r.ok) throw new StepFailure(`Could not add "${item}": ${r.message}`);
      done.push(`added "${item}"`);
    }
    if (!existing?.enabled) {
      const r = await runAdminChange(this.iris.native, 'enable', item, PAUSE_WAIT_SECONDS);
      if (!r.ok) throw new StepFailure(`Could not enable "${item}": ${r.text}`);
      done.push(`enabled "${item}"`);
    }
    const res = String(this.iris.native.callValue(ADMIN_CLASS, 'EnsureWorkflow', item, user));
    if (res !== 'OK') throw new StepFailure(`Could not add ${user} to the role human decisions go to: ${res}`);
    done.push(`tasks go to ${user}`);
    // IRIS Workflow matches names exactly: the same account under another spelling (an earlier
    // deploy used the login as typed) gets every task in an inbox nobody sees. Take it out.
    const members = await this.iris.atelier.query<{ u: string }>('SELECT %EXACT(UserName) AS u FROM EnsLib_Workflow.RoleMembership WHERE RoleName = ?', [item]);
    for (const ghost of members.map((m) => m.u).filter((u) => u !== user && u.toLowerCase() === user.toLowerCase())) {
      const st = this.iris.native.callValue('EnsLib.Workflow.RoleDefinition', 'RemoveUserFromRole', item, ghost);
      if (String(st) === '1') done.push(`removed "${ghost}" (the same account, spelled differently)`);
      else backendLog.warn('workflow', `could not remove "${ghost}" from the role "${item}": ${String(st)}`);
    }
    return `Human decisions: ${done.join(', ')}.`;
  }

  /**
   * Take a workflow item out once no deployed process sends tasks to it (best effort: the
   * delete or deploy has already succeeded). Read from the deployed versions' classes, so
   * the item's first name (LEGACY_WORKFLOW_ITEM) goes once every process was updated off
   * it. Its role and users stay; they are harmless.
   */
  private async retireUnusedWorkflow(item: string): Promise<DeployStep | null> {
    const target = `target='${item}'`;
    const stillUsed = this.repo.list().some((x) => {
      if (x.state === 'deleted' || x.currentRev === null) return false;
      return !!this.repo.getRevision(x.id, x.currentRev)?.bplSource.includes(target);
    });
    if (stillUsed) return null;
    const t0 = Date.now();
    try {
      const prod = await this.productionName();
      const found = await this.iris.native.withFreshConnection((n) => listConfigItems(n, prod).find((i) => i.name === item));
      if (!found) return null;
      if (found.enabled) await runAdminChange(this.iris.native, 'disable', item, PAUSE_WAIT_SECONDS);
      const r = await this.iris.native.withFreshConnection((n) => removeConfigItem(n, null, prod, item));
      if (!r.ok) throw new Error(r.message);
      await runAdminChange(this.iris.native, 'update', '', PAUSE_WAIT_SECONDS);
      return { op: 'retireWorkflow', status: 'ok', detail: `No deployed process sends human decisions to "${item}" any more: removed it.`, ms: Date.now() - t0 };
    } catch (err) {
      return { op: 'retireWorkflow', status: 'failed', detail: `"${item}" was left in the production: ${err instanceof Error ? err.message : String(err)}`, ms: Date.now() - t0 };
    }
  }

  /** The name SCO runs a case under: its deployed version's (the draft's when never deployed). */
  private deployedName(c: ProcessCaseRecord): string {
    return this.deps.service.runsAs(c).itemName;
  }

  private async deployNow(caseId: string, planHash: string, opts: DeployOptions): Promise<DeployResult> {
    // Deploy exactly the snapshot the plan hashed: the plan awaits SCO, and an edit
    // saved meanwhile must not slip into a deploy the user approved without it.
    const { plan, c } = await this.planWithSnapshot(caseId);
    if (plan.planHash !== planHash || this.deps.service.record(caseId).updatedAt !== c.updatedAt) {
      throw new ConflictError('SCO or the process changed since you saw the plan. Review the new plan.', { details: { plan } });
    }
    const blocking = plan.blockers.filter((b) => !(b.code === 'DRIFT' && opts.overrideDrift));
    if (blocking.length) {
      throw new ValidationError(`The plan has blockers: ${blocking.map((b) => b.detail).join(' ')}`, { details: { blockers: blocking } });
    }
    // KPIs and issues depend on the old name or type: the user decides, never the default.
    const pending = plan.dependencies && (plan.dependencies.kpis.length || plan.dependencies.issues.length);
    if (pending && opts.updateDependencies === undefined) {
      throw new ValidationError('Choose whether the deploy updates the KPIs and open issues listed under Dependencies (updateDependencies: true or false).', {
        details: { dependencies: plan.dependencies },
      });
    }
    // Nothing to deploy, unless the plan still upgrades the system classes.
    if (plan.mode === 'noop' && !plan.actions.length) {
      return { ok: true, caseId, mode: 'noop', rev: plan.currentRev, state: this.deps.service.stateOf(c), steps: [] };
    }

    const deployId = randomUUID();
    const steps: DeployStep[] = [];
    const log = (op: string, status: DeployStep['status'], detail: string, ms: number) => {
      steps.push({ op, status, detail, ms });
      this.repo.log({ caseId, deployId, op, status, detail, ms });
    };
    if (opts.overrideDrift && plan.blockers.some((b) => b.code === 'DRIFT')) log('overrideDrift', 'ok', 'The user chose to overwrite a change made directly in SCO.', 0);

    this.repo.setState(caseId, 'deploying');
    const def = c.definition;
    const names = processClassNames(caseId, def.itemName);
    const prevRev = c.currentRev !== null ? this.repo.getRevision(caseId, c.currentRev) : null;
    const target =
      plan.mode === 'repair'
        ? { bplSource: prevRev!.bplSource, specJson: prevRev!.specJson }
        : plan.settingsOnly
          ? { bplSource: prevRev!.bplSource, specJson: prevRev!.specJson }
          : generateProcessClass(def, c.logic, plan.targetRev, SYSTEM_VERSION, names.className);
    const wasEnabled = plan.observed.item.exists ? plan.observed.item.enabled : true;
    const renaming = !!prevRev && prevRev.definition.itemName !== def.itemName;
    let paused = false;
    let compiledNew = false;
    let settingsChanged = false;
    let addedNew = false;
    const notes: string[] = [];
    let dependencyResult: DeployResult['dependencies'];

    const step = async (op: string, fn: () => Promise<string>): Promise<void> => {
      const t0 = Date.now();
      try {
        const detail = await fn();
        log(op, 'ok', detail, Date.now() - t0);
      } catch (err) {
        log(op, 'failed', err instanceof Error ? err.message : String(err), Date.now() - t0);
        throw err;
      }
    };

    try {
      for (const action of plan.actions) {
        switch (action.op) {
          case 'ensureSystemClasses':
            await step(action.op, async () => {
              if (action.classes) {
                // Missing or outdated optional classes only — never the core classes processes run on.
                const o = await installOptionalSystemClasses(this.iris.atelier, action.classes);
                this.repo.saveSystemSources(SYSTEM_VERSION, allSystemClasses());
                // The context-refresh watcher (design §14.3) may be among them; best effort, as on a first install.
                const task = o.compiled.includes(REFRESH_CLASS) ? await ensureRefreshTask(this.iris.native) : { ok: true };
                // A background chore: a problem with it goes to the backend log, not the deploy result.
                if (!task.ok) backendLog.warn('ai-context', `the AI context refresh task was not set up: ${'error' in task && task.error ? task.error : 'unknown error'}`);
                return `Compiled ${o.compiled.length ? o.compiled.join(', ') : 'nothing'}.${o.warnings.length ? ` ${o.warnings.join(' ')}` : ''}`;
              }
              const r = await installSystemClasses(this.iris.atelier);
              if (!r.ok) throw new StepFailure(`Installing the system classes failed: ${r.error}`);
              this.repo.saveSystemSources(SYSTEM_VERSION, allSystemClasses());
              // The automatic SCO AI context refresh watcher (design §14.3); best effort, never fails a deploy.
              const task = await ensureRefreshTask(this.iris.native);
              if (!task.ok) backendLog.warn('ai-context', `the AI context refresh task was not set up: ${task.error ?? 'unknown error'}`);
              return `Installed ${r.compiled.length} system classes (v${SYSTEM_VERSION}).${r.warnings.length ? ` ${r.warnings.join(' ')}` : ''}`;
            });
            break;
          case 'dryCompile':
            await step(action.op, async () => {
              const candidate = generateProcessClass(def, c.logic, plan.targetRev, SYSTEM_VERSION, names.candidateClassName);
              try {
                const r = await this.iris.atelier.importAndCompile(names.candidateClassName, candidate.bplSource);
                if (!r.ok) throw new StepFailure(`The new version does not compile: ${r.errors.join('; ')}`, mapCompileErrors(r.errors));
                return 'The new version compiles.';
              } finally {
                await deleteClasses(this.iris, `${names.candidateClassName}*`);
              }
            });
            break;
          case 'disableItem':
            await step(action.op, async () => {
              const r = await runAdminChange(this.iris.native, 'disable', action.item, action.waitSeconds);
              if (!r.ok) {
                if (wasEnabled) await runAdminChange(this.iris.native, 'enable', action.item, PAUSE_WAIT_SECONDS).catch(() => undefined);
                throw new StepFailure(`Could not pause ${action.item} (an analysis may still be running; try again): ${r.text}`);
              }
              paused = true;
              return `Paused ${action.item} (${r.ms} ms).`;
            });
            break;
          case 'importCompile':
            await step(action.op, async () => {
              const r = await this.iris.atelier.importAndCompile(names.className, target.bplSource);
              if (!r.ok) throw new StepFailure(`Compiling v${action.rev} failed: ${r.errors.join('; ')}`, mapCompileErrors(r.errors));
              compiledNew = true;
              return `Compiled ${names.className} (v${action.rev}).`;
            });
            break;
          case 'addItem':
          case 'updateItemSettings':
            await step(action.op, async () => {
              const prod = await this.productionName();
              const r = await this.iris.native.withFreshConnection((n) =>
                addOrUpdateConfigItem(n, null, {
                  productionName: prod,
                  className: names.className,
                  name: def.itemName,
                  enabled: false,
                  poolSize: action.poolSize,
                }),
              );
              if (!r.ok) throw new StepFailure(r.message);
              if (action.op === 'addItem') {
                paused = true;
                addedNew = true;
              } else settingsChanged = true;
              return action.op === 'addItem' ? `Added ${def.itemName} (pool size ${action.poolSize}).` : `Pool size set to ${action.poolSize}.`;
            });
            break;
          case 'enableItem':
            await step(action.op, async () => {
              const r = await runAdminChange(this.iris.native, 'enable', action.item, PAUSE_WAIT_SECONDS);
              if (!r.ok) throw new StepFailure(`Could not enable ${action.item}: ${r.text}`);
              paused = false;
              return `Enabled ${action.item} (${r.ms} ms).`;
            });
            break;
          case 'ensureWorkflow':
            // Shared by every workflow process and harmless when unused, so a later failure leaves it.
            await step(action.op, () => this.ensureWorkflow(action.item, action.user));
            break;
          case 'verify':
            await step(action.op, () => this.verify(c, names.className, action.expect));
            break;
          case 'updateDependencies': {
            const t0 = Date.now();
            if (!opts.updateDependencies || !plan.dependencies) {
              log(action.op, 'skipped', 'You chose to leave the KPIs and open issues as they are.', 0);
              break;
            }
            const r = await updateDependencies(this.iris, this.deps.scbi, plan.dependencies);
            dependencyResult = r;
            log(action.op, r.errors.length ? 'failed' : 'ok', [...r.updated, ...r.errors.map((e) => `Not updated: ${e}`)].join('; ') || 'Nothing needed updating.', Date.now() - t0);
            if (r.errors.length) notes.push(`${r.errors.length} dependenc${r.errors.length === 1 ? 'y was' : 'ies were'} not updated: ${r.errors.slice(0, 5).join('; ')}`);
            break;
          }
          case 'retireItem': {
            const t0 = Date.now();
            const r = await this.retireItem(action.item, action.class);
            log(action.op, r.ok ? 'ok' : 'failed', r.detail, Date.now() - t0);
            if (!r.ok) notes.push(`${r.detail} The next Update retries it.`);
            break;
          }
          case 'recordRevision':
            await step(action.op, async () => {
              if (plan.settingsOnly && prevRev) {
                this.repo.updateRevisionPoolSize(caseId, prevRev.rev, def.poolSize);
                return `Recorded pool size ${def.poolSize} on v${prevRev.rev}.`;
              }
              this.repo.addRevision({
                caseId,
                rev: action.rev,
                definition: def,
                logic: c.logic,
                specJson: target.specJson,
                bplSource: target.bplSource,
                sourceSha: sourceSha(target.bplSource),
                systemVersion: SYSTEM_VERSION,
                poolSize: def.poolSize,
                sqlGenerator: def.sqlGenerator,
                deployedAt: new Date().toISOString(),
              });
              return `Recorded v${action.rev}.`;
            });
            break;
          case 'upgradeSystemClasses': {
            // Logged step by step (pause, install, recompile, resume) like any other action.
            const t0 = Date.now();
            const up = await this.runUpgrade(log);
            if (!up.ok) {
              log(action.op, 'failed', `The upgrade v${up.from ?? '?'} → v${up.to} failed and was undone: ${up.error ?? 'unknown error'}`, Date.now() - t0);
              throw new StepFailure(`Upgrading the SCO Workbench system classes failed (the previous ones are back in place): ${up.error ?? 'unknown error'}`);
            }
            log(action.op, 'ok', `Upgraded the SCO Workbench system classes v${up.from ?? '?'} → v${up.to}.`, Date.now() - t0);
            break;
          }
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const nodeErrors = err instanceof StepFailure ? err.nodeErrors : undefined;
      const rolledBack = renaming
        ? await this.rollbackRename(def.itemName, names, { compiledNew, addedNew }, log)
        : await this.rollback(caseId, prevRev, names.className, { compiledNew, paused, wasEnabled, settingsChanged }, log);
      const still = prevRev
        ? ` v${prevRev.rev} ${rolledBack ? `is still running${renaming ? ` as "${prevRev.definition.itemName}"` : ''}` : 'could not be restored — redeploy it'}.`
        : '';
      // Failed: the previous revision still runs, if there was one (design §12.1).
      this.repo.setState(caseId, 'failed', { lastError: `${message}${still}` });
      const after = this.deps.service.record(caseId);
      return {
        ok: false,
        caseId,
        mode: plan.mode,
        rev: c.currentRev,
        state: this.deps.service.stateOf(after),
        steps,
        error: `${message}${still}`,
        ...(nodeErrors && Object.keys(nodeErrors).length ? { nodeErrors } : {}),
      };
    }

    const rev = plan.settingsOnly ? plan.currentRev! : plan.targetRev;
    this.repo.setState(caseId, 'deployed', { currentRev: rev, lastError: notes.length ? notes.join(' ') : null, everDeployed: true });
    this.deps.service.markInSco(caseId);
    // The workflow item's first name, once this was the last process still sending tasks there.
    const legacy = await this.retireUnusedWorkflow(LEGACY_WORKFLOW_ITEM);
    if (legacy) {
      steps.push(legacy);
      this.repo.log({ caseId, deployId, ...legacy });
    }
    const result: DeployResult = {
      ok: true,
      caseId,
      mode: plan.mode,
      rev,
      state: this.deps.service.stateOf(this.deps.service.record(caseId)),
      steps,
      ...(dependencyResult ? { dependencies: dependencyResult } : {}),
      ...(notes.length ? { warnings: notes } : {}),
    };
    return result;
  }

  /**
   * Restore what ran before (design §12.5 step 6): a failed compile leaves no
   * runnable class. The item is paused first if a later step (verify) failed after
   * it was enabled — the class is never recompiled under running jobs — and a pool
   * size the deploy changed is set back.
   */
  private async rollback(
    caseId: string,
    prevRev: RevisionRecord | null,
    className: string,
    st: { compiledNew: boolean; paused: boolean; wasEnabled: boolean; settingsChanged: boolean },
    log: (op: string, status: DeployStep['status'], detail: string, ms: number) => void,
  ): Promise<boolean> {
    const t0 = Date.now();
    if (!prevRev) {
      // A first deploy that failed: SCO goes back to running nothing (design §12.1).
      try {
        const steps = await this.removeFromSco(this.deps.service.record(caseId), processClassNames(caseId, this.deps.service.record(caseId).definition.itemName));
        for (const st2 of steps) log('rollback', st2.status === 'ok' ? 'rolled-back' : st2.status, `${st2.op}: ${st2.detail}`, st2.ms);
        return steps.every((x) => x.status === 'ok');
      } catch (err) {
        log('rollback', 'failed', err instanceof Error ? err.message : String(err), Date.now() - t0);
        return false;
      }
    }
    const item = prevRev.definition.itemName;
    const recompile = st.compiledNew || st.paused;
    let paused = st.paused;
    let ok = true;
    // A wrong pool size still runs r(N-1); a class that failed to recompile must not be resumed.
    let runnable = true;
    try {
      if ((recompile || st.settingsChanged) && !paused) {
        const r = await runAdminChange(this.iris.native, 'disable', item, PAUSE_WAIT_SECONDS);
        log('rollback', r.ok ? 'rolled-back' : 'failed', r.ok ? `Paused ${item} to restore v${prevRev.rev}.` : `Could not pause ${item} to restore v${prevRev.rev}: ${r.text}`, r.ms);
        if (!r.ok) return false;
        paused = true;
      }
      if (recompile) {
        const r = await this.iris.atelier.importAndCompile(className, prevRev.bplSource);
        if (!r.ok) {
          ok = false;
          runnable = false;
          log('rollback', 'failed', `Recompiling v${prevRev.rev} failed: ${r.errors.join('; ')}`, Date.now() - t0);
        } else {
          log('rollback', 'rolled-back', `Recompiled v${prevRev.rev}.`, Date.now() - t0);
        }
      }
      if (st.settingsChanged) {
        const t1 = Date.now();
        const prod = await this.productionName();
        const r = await this.iris.native.withFreshConnection((n) =>
          addOrUpdateConfigItem(n, null, { productionName: prod, className, name: item, enabled: false, poolSize: prevRev.poolSize }),
        );
        if (!r.ok) ok = false;
        log('rollback', r.ok ? 'rolled-back' : 'failed', r.ok ? `Pool size set back to ${prevRev.poolSize}.` : `Could not set the pool size back to ${prevRev.poolSize}: ${r.message}`, Date.now() - t1);
      }
      if (paused && st.wasEnabled && runnable) {
        const r = await runAdminChange(this.iris.native, 'enable', item, PAUSE_WAIT_SECONDS);
        if (!r.ok) ok = false;
        log('rollback', r.ok ? 'rolled-back' : 'failed', r.ok ? 'Resumed the previous revision.' : `Could not resume: ${r.text}`, r.ms);
      }
    } catch (err) {
      ok = false;
      log('rollback', 'failed', err instanceof Error ? err.message : String(err), Date.now() - t0);
    }
    return ok;
  }

  /**
   * A rename that failed before its new item was verified: remove what was added
   * (the new item, the new class). The old item was never touched and runs on.
   */
  private async rollbackRename(
    newItem: string,
    names: ReturnType<typeof processClassNames>,
    st: { compiledNew: boolean; addedNew: boolean },
    log: (op: string, status: DeployStep['status'], detail: string, ms: number) => void,
  ): Promise<boolean> {
    const t0 = Date.now();
    let ok = true;
    try {
      if (st.addedNew) {
        const prod = await this.productionName();
        await runAdminChange(this.iris.native, 'disable', newItem, PAUSE_WAIT_SECONDS).catch(() => undefined);
        const r = await this.iris.native.withFreshConnection((n) => removeConfigItem(n, null, prod, newItem));
        if (!r.ok) ok = false;
        await runAdminChange(this.iris.native, 'update', '', PAUSE_WAIT_SECONDS).catch(() => undefined);
        log('rollback', r.ok ? 'rolled-back' : 'failed', r.ok ? `Removed the new item "${newItem}".` : `Could not remove "${newItem}": ${r.message}`, Date.now() - t0);
      }
      if (st.compiledNew || st.addedNew) {
        const d = await deleteClasses(this.iris, `${names.className}*`);
        if (!d.ok) ok = false;
        log('rollback', d.ok ? 'rolled-back' : 'failed', d.ok ? `Deleted ${names.className}.` : `Still in SCO: ${d.remaining.join(', ')}`, Date.now() - t0);
      }
    } catch (err) {
      ok = false;
      log('rollback', 'failed', err instanceof Error ? err.message : String(err), Date.now() - t0);
    }
    return ok;
  }

  /**
   * Take an item this case no longer runs under out of SCO (after a rename): pause
   * it, remove it, bring the production up to date and delete its class family.
   * Never throws; an item that now runs another class is left alone.
   */
  private async retireItem(item: string, className: string): Promise<{ ok: boolean; detail: string }> {
    try {
      const prod = await this.productionName();
      const found = (await this.iris.native.withFreshConnection((n) => listConfigItems(n, prod))).find((i) => i.name === item);
      const parts: string[] = [];
      if (found && found.className !== className) return { ok: true, detail: `"${item}" now runs ${found.className}, which is not this process; it is left alone.` };
      if (found) {
        if (found.enabled) {
          const r = await runAdminChange(this.iris.native, 'disable', item, PAUSE_WAIT_SECONDS);
          if (!r.ok && !/ErrConfigItemNotFound/.test(r.text)) return { ok: false, detail: `Could not pause "${item}" (an analysis may still be running): ${r.text}` };
          parts.push(`paused "${item}"`);
        }
        const rm = await this.iris.native.withFreshConnection((n) => removeConfigItem(n, null, prod, item));
        if (!rm.ok) return { ok: false, detail: `Paused "${item}" but could not remove it: ${rm.message}` };
        const u = await runAdminChange(this.iris.native, 'update', '', PAUSE_WAIT_SECONDS);
        parts.push(`removed it from the production${u.ok ? '' : ` (the production update is still pending: ${u.text})`}`);
      }
      const d = await deleteClasses(this.iris, `${className}*`);
      if (!d.ok) return { ok: false, detail: `${parts.length ? `${parts.join(', ')}; ` : ''}these classes are still in SCO: ${d.remaining.join(', ')}.` };
      parts.push(`deleted ${className}`);
      return { ok: true, detail: `${parts.join(', ').replace(/^./, (c) => c.toUpperCase())}.` };
    } catch (err) {
      return { ok: false, detail: `Could not take out "${item}": ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  private async productionName(): Promise<string> {
    const s = await this.iris.native.withFreshConnection((n) => getProductionStatus(n));
    if (!s.productionName || !s.running) throw new StepFailure('The SCO production is not running.');
    return s.productionName;
  }

  private async verify(c: ProcessCaseRecord, className: string, expect: { rev: number; enabled: boolean; poolSize: number }): Promise<string> {
    const prod = await this.productionName();
    const items = await this.iris.native.withFreshConnection((n) => listConfigItems(n, prod));
    const item = items.find((i) => i.name === c.definition.itemName);
    if (!item) throw new StepFailure(`${c.definition.itemName} is not in the production.`);
    if (item.className !== className) throw new StepFailure(`${c.definition.itemName} runs ${item.className}, not ${className}.`);
    if (item.enabled !== expect.enabled) throw new StepFailure(`${c.definition.itemName} is ${item.enabled ? 'enabled' : 'disabled'}; expected ${expect.enabled ? 'enabled' : 'disabled'}.`);
    const [row] = await this.iris.atelier.query<{ PoolSize: number }>('SELECT PoolSize FROM Ens_Config.Item WHERE Production = ? AND Name = ?', [prod, c.definition.itemName]);
    if (Number(row?.PoolSize) !== expect.poolSize) throw new StepFailure(`Pool size is ${row?.PoolSize}; expected ${expect.poolSize}.`);
    const source = await this.iris.atelier.readClass(className);
    const spec = specIdentity(source);
    if (spec.rev !== expect.rev || spec.caseUid !== c.caseUid) throw new StepFailure(`The compiled class is v${spec.rev} of ${spec.caseUid}; expected v${expect.rev} of this process.`);
    const [ctx] = await this.iris.atelier.query<{ Super: string }>('SELECT Super FROM %Dictionary.CompiledClass WHERE Name = ?', [`${className}.Context`]);
    if (!ctx || !String(ctx.Super).split(',').includes(CONTEXT_CLASS)) throw new StepFailure(`${className}.Context does not extend ${CONTEXT_CLASS}.`);
    return `v${expect.rev} runs as ${c.definition.itemName} (${expect.enabled ? 'enabled' : 'disabled'}, pool size ${expect.poolSize}).`;
  }

  // ── Delete (design §12.7) ───────────────────────────────────────

  /**
   * What a delete would do, read from SCO: nothing when the process is not in SCO;
   * otherwise refused while an analysis is queued or running, and the KPIs and open
   * issues that use its deployed name, which the user chooses whether to clear.
   */
  async deletePlan(caseId: string): Promise<DeletePlan> {
    const record = this.deps.service.record(caseId);
    // The shipped sample is never deleted (like SCO's built-in cubes): its copy can be.
    if (record.builtIn) {
      return { itemName: this.deps.service.runsAs(record).itemName, blockers: [{ code: 'BUILT_IN', detail: builtInMessage(record.definition.itemName) }], warnings: [] };
    }
    // What SCO has is the deployed version's name, not a rename still in the draft.
    const identity = this.deps.service.runsAs(record);
    const c = { ...record, definition: { ...record.definition, itemName: identity.itemName } };
    if (!c.everDeployed && !(await this.hasScoResidue(c, processClassNames(caseId, identity.itemName)))) {
      return { itemName: null, blockers: [], warnings: [] };
    }
    const blockers: PlanIssue[] = [];
    const [inFlight] = await this.iris.atelier.query<{ c: number }>(
      `SELECT COUNT(*) AS c FROM ${ANALYSIS_TABLE} WHERE processName = ? AND status IN (${IN_FLIGHT.map(() => '?').join(', ')})`,
      [identity.itemName, ...IN_FLIGHT],
    );
    const running = Number(inFlight?.c);
    if (running > 0) {
      blockers.push({ code: 'ANALYSES_RUNNING', detail: `${running} analys${running === 1 ? 'is' : 'es'} of ${identity.itemName} ${running === 1 ? 'is' : 'are'} queued or running; wait for ${running === 1 ? 'it' : 'them'} to finish.` });
    }
    // A BPL instance parked on a workflow task outlives its deleted class (design 2026-11-02 §9).
    const [waitingRow] = await this.iris.atelier.query<{ c: number }>(`SELECT COUNT(*) AS c FROM ${ANALYSIS_TABLE} WHERE processName = ? AND status = 'workflow'`, [identity.itemName]);
    const waiting = Number(waitingRow?.c ?? 0);
    if (waiting > 0) {
      blockers.push({
        code: 'WORKFLOW_WAITING',
        detail: `${waiting} analys${waiting === 1 ? 'is' : 'es'} of ${identity.itemName} ${waiting === 1 ? 'is' : 'are'} waiting for a decision. Decide ${waiting === 1 ? 'it' : 'them'} or run ${waiting === 1 ? 'it' : 'them'} again first (Test, or Issue Management).`,
      });
    }
    return { itemName: identity.itemName, blockers, warnings: [], dependencies: await findDeleteDependencies(this.iris, identity) };
  }

  /** `clearDependencies`: the user's answer when the plan lists KPIs or open issues (required then). */
  delete(caseId: string, opts: { clearDependencies?: boolean } = {}): Promise<DeleteResult> {
    this.deps.service.editable(caseId);
    return exclusive(() => this.deleteNow(caseId, opts));
  }

  /**
   * Take a case out of SCO: pause and remove its production item, bring the
   * production up to date, delete its class family. Refuses an item that runs
   * another class (not ours). Each step is returned; the first failure throws.
   */
  private async removeFromSco(c: ProcessCaseRecord, names: ReturnType<typeof processClassNames>): Promise<DeployStep[]> {
    const steps: DeployStep[] = [];
    const run = async (op: string, fn: () => Promise<string | null>) => {
      const t0 = Date.now();
      try {
        const d = await fn();
        if (d !== null) steps.push({ op, status: 'ok', detail: d, ms: Date.now() - t0 });
      } catch (err) {
        steps.push({ op, status: 'failed', detail: err instanceof Error ? err.message : String(err), ms: Date.now() - t0 });
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { steps });
      }
    };
    const status = await this.iris.native.withFreshConnection((n) => getProductionStatus(n));
    const items = status.productionName ? await this.iris.native.withFreshConnection((n) => listConfigItems(n, status.productionName!)) : [];
    const item = items.find((i) => i.name === c.definition.itemName);
    if (item && item.className !== names.className) throw new StepFailure(`The item ${c.definition.itemName} is not this process's (${item.className}); it is left alone.`);
    if (item?.enabled) {
      await run('disableItem', async () => {
        const r = await runAdminChange(this.iris.native, 'disable', c.definition.itemName, PAUSE_WAIT_SECONDS);
        // An item whose class is already gone cannot be "found" by Ens.Director; removing it is still right.
        if (!r.ok && !/ErrConfigItemNotFound/.test(r.text)) throw new StepFailure(`Could not pause ${c.definition.itemName}: ${r.text}`);
        return `Paused ${c.definition.itemName}.`;
      });
    }
    if (item) {
      await run('removeItem', async () => {
        const r = await this.iris.native.withFreshConnection((n) => removeConfigItem(n, null, status.productionName!, c.definition.itemName));
        if (!r.ok) throw new StepFailure(r.message);
        // The SDK cannot stop jobs (SC-2718); finish the reconcile in a background job.
        const u = await runAdminChange(this.iris.native, 'update', '', PAUSE_WAIT_SECONDS);
        return `Removed ${c.definition.itemName} from the production${u.ok ? '' : ` (the production update is still pending: ${u.text})`}.`;
      });
    }
    await run('deleteClasses', async () => {
      const real = await deleteClasses(this.iris, `${names.className}*`);
      const cand = await deleteClasses(this.iris, `${names.candidateClassName}*`);
      const remaining = [...real.remaining, ...cand.remaining];
      if (remaining.length) throw new StepFailure(`These classes are still in SCO: ${remaining.join(', ')}`);
      return `Deleted ${names.className} and its generated classes.`;
    });
    return steps;
  }

  /** Does SCO hold anything of this case (a class with its caseUid, or an item running its class)? */
  private async hasScoResidue(c: ProcessCaseRecord, names: ReturnType<typeof processClassNames>): Promise<boolean> {
    const classes = await this.iris.atelier.query<{ Name: string }>('SELECT Name FROM %Dictionary.ClassDefinition WHERE Name %STARTSWITH ?', [names.className]);
    if (classes.length) {
      try {
        if (specIdentity(await this.iris.atelier.readClass(names.className)).caseUid === c.caseUid) return true;
      } catch {
        return true;
      }
    }
    const status = await this.iris.native.withFreshConnection((n) => getProductionStatus(n));
    if (!status.productionName) return false;
    const items = await this.iris.native.withFreshConnection((n) => listConfigItems(n, status.productionName!));
    return items.some((i) => i.name === c.definition.itemName && i.className === names.className);
  }

  private async deleteNow(caseId: string, opts: { clearDependencies?: boolean }): Promise<DeleteResult> {
    const record = this.deps.service.record(caseId);
    // SCO runs the deployed version's name; a rename still in the draft has nothing in SCO.
    const c = { ...record, definition: { ...record.definition, itemName: this.deployedName(record) } };
    const names = processClassNames(caseId, c.definition.itemName);
    const plan = await this.deletePlan(caseId);
    if (plan.itemName === null) {
      this.repo.deleteDraft(caseId);
      return { ok: true, caseId, steps: [], warnings: [] };
    }
    const { blockers, warnings, dependencies } = plan;
    if (blockers.length) return { ok: false, caseId, steps: [], warnings, error: blockers.map((b) => b.detail).join(' ') };
    // KPIs and open issues use it: the user decides whether they are cleared, never the default.
    if (hasDependencies(dependencies) && opts.clearDependencies === undefined) {
      throw new ValidationError('Choose whether the delete also clears the KPIs and open issues that use this process (clearDependencies: true or false).', {
        details: { dependencies },
      });
    }
    const deployId = randomUUID();
    try {
      const steps = await this.removeFromSco(c, names);
      for (const st of steps) this.repo.log({ caseId, deployId, op: st.op, status: st.status, detail: st.detail, ms: st.ms });
      if (c.everDeployed) this.repo.setState(caseId, 'deleted', { lastError: null });
      else this.repo.deleteDraft(caseId);
      for (const item of [WORKFLOW_ITEM, LEGACY_WORKFLOW_ITEM]) {
        const retired = await this.retireUnusedWorkflow(item);
        if (retired) {
          steps.push(retired);
          this.repo.log({ caseId, deployId, ...retired });
        }
      }
      // Only once the process is out of SCO: a failed removal changes nothing else.
      let cleared: DeleteResult['dependencies'];
      if (opts.clearDependencies && dependencies && hasDependencies(dependencies)) {
        const t0 = Date.now();
        cleared = await updateDependencies(this.iris, this.deps.scbi, dependencies);
        const detail = [...cleared.updated, ...cleared.errors.map((e) => `Not cleared: ${e}`)].join('; ') || 'Nothing needed clearing.';
        const step: DeployStep = { op: 'clearDependencies', status: cleared.errors.length ? 'failed' : 'ok', detail, ms: Date.now() - t0 };
        steps.push(step);
        this.repo.log({ caseId, deployId, ...step });
      }
      return { ok: true, caseId, steps, warnings, ...(cleared ? { dependencies: cleared } : {}) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const steps = ((err as { steps?: DeployStep[] }).steps ?? []) as DeployStep[];
      for (const st of steps) this.repo.log({ caseId, deployId, op: st.op, status: st.status, detail: st.detail, ms: st.ms });
      this.repo.setState(caseId, c.state, { lastError: `Delete failed: ${msg}` });
      return { ok: false, caseId, steps, warnings, error: msg };
    }
  }

  // ── System-class upgrade (design §12.6) ────────────────────────

  upgradeSystemClasses(): Promise<{ ok: boolean; from: number | null; to: number; steps: DeployStep[]; error?: string }> {
    return exclusive(async () => {
      const steps: DeployStep[] = [];
      const deployId = randomUUID();
      const log = (op: string, status: DeployStep['status'], detail: string, ms: number) => {
        steps.push({ op, status, detail, ms });
        this.repo.log({ caseId: null, deployId, op, status, detail, ms });
      };
      return { ...(await this.runUpgrade(log)), steps };
    });
  }

  /**
   * The upgrade itself (callers hold the deploy lock): pause every enabled deployed
   * Workbench process, install the new system classes, recompile each process from
   * its deployed version, resume. On a failure the previous classes are put back,
   * the processes recompiled on them and resumed.
   */
  private async runUpgrade(
    log: (op: string, status: DeployStep['status'], detail: string, ms: number) => void,
  ): Promise<{ ok: boolean; from: number | null; to: number; error?: string }> {
    {
      const from = await installedSystemVersion(this.iris.atelier);
      const deployed = this.repo.list().filter((c) => c.currentRev !== null && c.everDeployed);
      const prod = await this.productionName();
      const items = await this.iris.native.withFreshConnection((n) => listConfigItems(n, prod));
      const enabled = new Set(items.filter((i) => i.enabled).map((i) => i.name));
      // Each process under the name SCO runs it as: its deployed version's.
      const ours = deployed
        .map((c) => ({ c, name: this.deployedName(c) }))
        .filter((o) => items.some((i) => i.name === o.name));
      const resume = async () => {
        for (const o of ours) if (enabled.has(o.name)) await runAdminChange(this.iris.native, 'enable', o.name, PAUSE_WAIT_SECONDS).catch(() => undefined);
      };
      try {
        for (const o of ours) {
          if (!enabled.has(o.name)) continue;
          const t0 = Date.now();
          const r = await runAdminChange(this.iris.native, 'disable', o.name, PAUSE_WAIT_SECONDS);
          log('disableItem', r.ok ? 'ok' : 'failed', `${o.name}: ${r.text}`, Date.now() - t0);
          if (!r.ok) throw new StepFailure(`Could not pause ${o.name}.`);
        }
        const t1 = Date.now();
        const inst = await installSystemClasses(this.iris.atelier);
        log('installSystemClasses', inst.ok ? 'ok' : 'failed', inst.ok ? `v${SYSTEM_VERSION}` : inst.error ?? '', Date.now() - t1);
        if (!inst.ok) throw new StepFailure(inst.error ?? 'install failed');
        for (const { c, name } of ours) {
          const rev = this.repo.getRevision(c.id, c.currentRev!);
          if (!rev) continue;
          const t2 = Date.now();
          const r = await this.iris.atelier.importAndCompile(processClassNames(c.id, name).className, rev.bplSource);
          log('recompile', r.ok ? 'ok' : 'failed', `${name} v${rev.rev}${r.ok ? '' : `: ${r.errors.join('; ')}`}`, Date.now() - t2);
          if (!r.ok) throw new StepFailure(`Recompiling ${name} failed.`);
        }
        this.repo.saveSystemSources(SYSTEM_VERSION, allSystemClasses());
        await resume();
        log('resume', 'ok', 'Resumed the processes that were enabled.', 0);
        return { ok: true, from, to: SYSTEM_VERSION };
      } catch (err) {
        const previous = from !== null ? this.repo.systemSources(from) : [];
        for (const s of previous) await this.iris.atelier.importAndCompile(s.name, s.source).catch(() => undefined);
        for (const { c, name } of ours) {
          const rev = this.repo.getRevision(c.id, c.currentRev!);
          if (rev) await this.iris.atelier.importAndCompile(processClassNames(c.id, name).className, rev.bplSource).catch(() => undefined);
        }
        await resume();
        log('rollback', 'rolled-back', previous.length ? `Restored the v${from} system classes.` : 'No stored previous sources to restore.', 0);
        return { ok: false, from, to: SYSTEM_VERSION, error: err instanceof Error ? err.message : String(err) };
      }
    }
  }
}
