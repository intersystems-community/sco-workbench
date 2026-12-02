/**
 * What in SCO depends on a deployed process's name and type — and what renaming
 * it or changing its impacted object type does to that. Neither change is
 * blocked; the deploy plan lists these, and the user chooses whether the deploy
 * updates them:
 *
 *   KPIs    analysisService = the deployed name. A rename points it at the new
 *           name; a KPI whose base object the new type no longer takes is
 *           detached (its analysis service cleared), else its issues would fail.
 *   Issues  open issues whose processName is the deployed name (a snapshot SCO
 *           copies when it creates the issue). Same rule: renamed, or detached
 *           when the new type no longer takes them. Closed issues are history and
 *           stay as they are.
 *
 * Finding only reads. Updating goes through SCO's own APIs: the KPI API, and the
 * data API for issues — whose PUT replaces the whole issue, so each one is read,
 * its processName changed, and written back in full (verified on SCO 1.7.3).
 */
import type { IrisServices } from '../iris/index.js';
import type { ScbiIssueClient } from '../iris/scbi-issue-client.js';
import type { DependencyUpdateResult, PlanDependencies, PlanDependencyIssues, PlanDependencyKpi } from './api-models.js';
import { ISSUE_TABLE } from './catalog.js';

/** How many open issues one deploy updates at most (the plan says when there are more). */
export const ISSUE_UPDATE_LIMIT = 2000;
const SAMPLE = 5;

export interface ProcessIdentity {
  itemName: string;
  impactedObjectType: string;
}

/** Does a process of `type` take an issue (or a KPI's issues) about `objectType`? */
function takes(type: string, objectType: string | null | undefined): boolean {
  return objectType === type;
}

/**
 * The dependencies a change from `from` (what SCO runs) to `to` (the draft)
 * affects; null when neither the name nor the type changed.
 */
export async function findDependencies(iris: IrisServices, from: ProcessIdentity, to: ProcessIdentity): Promise<PlanDependencies | null> {
  const renamed = from.itemName !== to.itemName;
  const retyped = from.impactedObjectType !== to.impactedObjectType;
  if (!renamed && !retyped) return null;

  let kpiDefs: { name: string; baseObject?: string; analysisService?: string }[] = [];
  try {
    kpiDefs = await iris.kpi.list();
  } catch {
    kpiDefs = []; // KPI API unavailable: nothing to list (the plan's KPI warning is skipped the same way)
  }
  const kpis: PlanDependencyKpi[] = [];
  // Only a type change detaches: a rename alone carries every dependency over as it is.
  const dropped = (objectType: string | null) => retyped && !takes(to.impactedObjectType, objectType);
  for (const k of kpiDefs.filter((x) => x.analysisService === from.itemName)) {
    const baseObject = k.baseObject ?? null;
    if (dropped(baseObject)) {
      kpis.push({
        name: k.name,
        baseObject,
        change: 'detach',
        detail: `KPI "${k.name}" (on ${baseObject ?? 'no base object'}): its analysis service "${from.itemName}" is cleared, because ${to.itemName} will analyse ${to.impactedObjectType} issues and the issues it raises would fail.`,
      });
    } else if (renamed) {
      kpis.push({ name: k.name, baseObject, change: 'rename', detail: `KPI "${k.name}": its analysis service "${from.itemName}" → "${to.itemName}", so the issues it raises go to the renamed process.` });
    }
  }

  const rows = await iris.atelier.query<{ uid: string; impactedObjectType: string | null }>(
    `SELECT TOP ${ISSUE_UPDATE_LIMIT + 1} uid, impactedObjectType FROM ${ISSUE_TABLE} WHERE processName = ? AND status <> 'closed' ORDER BY ID`,
    [from.itemName],
  );
  const detach = rows.filter((r) => dropped(r.impactedObjectType || null));
  const rename = renamed ? rows.filter((r) => !dropped(r.impactedObjectType || null)) : [];
  const more = rows.length > ISSUE_UPDATE_LIMIT ? ` More than ${ISSUE_UPDATE_LIMIT} are open; the first ${ISSUE_UPDATE_LIMIT} are updated.` : '';
  const issues: PlanDependencyIssues[] = [];
  if (rename.length) {
    issues.push({
      change: 'rename',
      count: rename.length,
      sample: rename.slice(0, SAMPLE).map((r) => r.uid),
      detail: `${rename.length} open issue${rename.length === 1 ? '' : 's'}: process "${from.itemName}" → "${to.itemName}", so running ${rename.length === 1 ? 'its' : 'their'} analysis again uses the renamed process.${more}`,
    });
  }
  if (detach.length) {
    issues.push({
      change: 'detach',
      count: detach.length,
      sample: detach.slice(0, SAMPLE).map((r) => r.uid),
      detail: `${detach.length} open issue${detach.length === 1 ? '' : 's'} about another type than ${to.impactedObjectType}: process "${from.itemName}" is cleared, because ${to.itemName} will no longer analyse ${detach.length === 1 ? 'it' : 'them'}.${more}`,
    });
  }

  const parts = [
    ...(renamed ? [`renamed "${from.itemName}" → "${to.itemName}"`] : []),
    ...(retyped ? [`its impacted object type changes ${from.impactedObjectType} → ${to.impactedObjectType}`] : []),
  ];
  const summary = `The process is ${parts.join(' and ')}.`;
  const ifLeft = !kpis.length && !issues.length
    ? `Nothing in SCO uses "${from.itemName}"${retyped ? ` with another type than ${to.impactedObjectType}` : ''}.`
    : [
        ...(renamed ? [`"${from.itemName}" is removed from the production by this deploy: KPIs and issues left pointing to it fail when an analysis runs.`] : []),
        ...(retyped ? [`Issues about another type than ${to.impactedObjectType} that are left routed here fail the type check when analysed.`] : []),
        'Issue Management can still run any issue on the process you pick.',
      ].join(' ');
  return { from, to, summary, kpis, issues, ifLeft };
}

/**
 * What uses a process that is being deleted: the KPIs whose analysis service is
 * its deployed name and its open issues. Clearing them (if the user chooses) stops
 * the KPIs' new issues and the open issues from being sent to a process that no
 * longer exists, where their analysis would fail.
 */
export async function findDeleteDependencies(iris: IrisServices, deployed: ProcessIdentity): Promise<PlanDependencies> {
  let kpiDefs: { name: string; baseObject?: string; analysisService?: string }[] = [];
  try {
    kpiDefs = await iris.kpi.list();
  } catch {
    kpiDefs = []; // KPI API unavailable: nothing to list
  }
  const kpis: PlanDependencyKpi[] = kpiDefs
    .filter((k) => k.analysisService === deployed.itemName)
    .map((k) => ({
      name: k.name,
      baseObject: k.baseObject ?? null,
      change: 'detach',
      detail: `KPI "${k.name}": its analysis service "${deployed.itemName}" is cleared, so the issues it raises are no longer sent to a process that no longer exists.`,
    }));
  const rows = await iris.atelier.query<{ uid: string }>(
    `SELECT TOP ${ISSUE_UPDATE_LIMIT + 1} uid FROM ${ISSUE_TABLE} WHERE processName = ? AND status <> 'closed' ORDER BY ID`,
    [deployed.itemName],
  );
  const more = rows.length > ISSUE_UPDATE_LIMIT ? ` More than ${ISSUE_UPDATE_LIMIT} are open; the first ${ISSUE_UPDATE_LIMIT} are updated.` : '';
  const issues: PlanDependencyIssues[] = rows.length
    ? [
        {
          change: 'detach',
          count: Math.min(rows.length, ISSUE_UPDATE_LIMIT),
          sample: rows.slice(0, SAMPLE).map((r) => r.uid),
          detail: `${rows.length} open issue${rows.length === 1 ? '' : 's'}: process "${deployed.itemName}" is cleared, so running ${rows.length === 1 ? 'its' : 'their'} analysis again does not go to a process that no longer exists.${more}`,
        },
      ]
    : [];
  return {
    from: deployed,
    // Nothing takes their place: every dependency is detached.
    to: { itemName: '', impactedObjectType: deployed.impactedObjectType },
    summary: `"${deployed.itemName}" is removed from SCO.`,
    kpis,
    issues,
    ifLeft:
      kpis.length || issues.length
        ? `Left as they are, the KPIs keep sending new issues to "${deployed.itemName}" and the open issues keep pointing to it: their analysis fails once it is gone. Issue Management can still run them on another process.`
        : `Nothing in SCO uses "${deployed.itemName}".`,
  };
}

/**
 * Apply the dependency changes the user approved. Best effort, item by item: a
 * failed update is reported and the rest go on (the process itself is deployed).
 */
export async function updateDependencies(iris: IrisServices, scbi: ScbiIssueClient, deps: PlanDependencies): Promise<DependencyUpdateResult> {
  const updated: string[] = [];
  const errors: string[] = [];
  const { from, to } = deps;
  for (const k of deps.kpis) {
    try {
      const current = await iris.kpi.get(k.name);
      if (!current) throw new Error('it no longer exists');
      if (current.analysisService !== from.itemName) {
        updated.push(`KPI "${k.name}": left as it is (its analysis service is now "${current.analysisService ?? ''}")`);
        continue;
      }
      const { analysisService: _old, ...rest } = current;
      // The KPI API replaces the definition: send it back whole, with only the analysis service changed.
      await iris.kpi.update(k.name, k.change === 'rename' ? { ...rest, analysisService: to.itemName } : rest);
      updated.push(k.change === 'rename' ? `KPI "${k.name}": analysis service "${from.itemName}" → "${to.itemName}"` : `KPI "${k.name}": analysis service "${from.itemName}" cleared`);
    } catch (err) {
      errors.push(`KPI "${k.name}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const group of deps.issues) {
    // Re-read: the plan only carries a sample, and issues may have changed since.
    const rows = await iris.atelier.query<{ uid: string; impactedObjectType: string | null }>(
      `SELECT TOP ${ISSUE_UPDATE_LIMIT} uid, impactedObjectType FROM ${ISSUE_TABLE} WHERE processName = ? AND status <> 'closed' ORDER BY ID`,
      [from.itemName],
    );
    // A delete (no new name): every one is detached.
    const deleting = !to.itemName;
    const retyped = from.impactedObjectType !== to.impactedObjectType;
    const dropped = (t: string | null) => deleting || (retyped && !takes(to.impactedObjectType, t || null));
    const mine = rows.filter((r) => (group.change === 'detach' ? dropped(r.impactedObjectType) : !dropped(r.impactedObjectType)));
    let n = 0;
    for (const r of mine) {
      try {
        await scbi.setIssueProcess(r.uid, group.change === 'rename' ? to.itemName : null);
        n++;
      } catch (err) {
        if (errors.length < 50) errors.push(`Issue ${r.uid}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (n) updated.push(group.change === 'rename' ? `${n} open issue${n === 1 ? '' : 's'}: process "${from.itemName}" → "${to.itemName}"` : `${n} open issue${n === 1 ? '' : 's'}: process "${from.itemName}" cleared`);
  }
  return { updated, errors };
}
