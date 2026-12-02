/**
 * Plan = compare what the Workbench wants deployed with what SCO actually has
 * (design §12.4, modelled on Terraform plan/apply). SCO is shared and changes
 * without the Workbench knowing, so every effect — drift, a name collision, a
 * paused item, running analyses, KPIs that route here — is shown BEFORE anything
 * changes, and the user approves an exact list. planHash makes "what you
 * approved is what runs": any change before Deploy gives a different hash.
 *
 * Planning only reads.
 */
import type { IrisServices } from '../iris/index.js';
import type { ProcessCaseRecord, RevisionRecord } from '../db/process-cases.js';
import type { DeployPlan, ObservedState, PlanAction, PlanIssue, PlanResolve } from './api-models.js';
import type { NodeLogicMap, ProcessDefinition } from './process-definition.model.js';
import { getProductionStatus, listConfigItems } from '../iris/production-ops.js';
import { NotFoundError, ValidationError } from '../iris/iris-error.js';
import { generateProcessClass, hasWorkflow, processClassNames, WORKFLOW_ITEM } from './process-generator.js';
import { logicQueries, validateDefinition } from './process-validator.js';
import { nodeStatuses, sha256 } from './staleness.js';
import { installedSystemVersion, ISSUE_CONTEXT_CLASS, itemJobCount, optionalSystemClassStates, SYSTEM_VERSION, type OptionalClassState } from './system-classes.js';
import { renderFrozen } from './sql/markers.js';
import type { SqlRunner } from './sql/runner.js';
import { ANALYSIS_TABLE, ISSUE_TABLE, defaultRecord } from './catalog.js';
import { isDecision } from './process-tree.js';
import { findDependencies } from './dependencies.js';

export const QUEUE_ITEM = 'Queue Issue Analysis';
export const ROUTER_ITEM = 'Run Issue Analysis';
/** How long the executor waits for a running analysis when it pauses the item. */
export const PAUSE_WAIT_SECONDS = 60;

/** In-flight analysis states (design §5.1). */
export const IN_FLIGHT = ['created', 'in progress', 'running custom bp'];

/** Class source without the Storage block IRIS adds on compile, trailing spaces or blank lines. */
export function normalizeClassSource(source: string): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^Storage \w+$/.test(lines[i]!.trim()) && lines[i + 1]?.trim() === '{') {
      let j = i + 2;
      while (j < lines.length && lines[j]!.trim() !== '}') j++;
      i = j;
      continue;
    }
    out.push(lines[i]!.replace(/\s+$/, ''));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function sourceSha(source: string): string {
  return sha256(normalizeClassSource(source));
}

/** The JSON object starting at `start` (a "{"), found with a string-aware brace scan. */
function jsonObjectAt(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** caseUid and rev from a class's XData WorkbenchSpec, or nulls. */
export function specIdentity(source: string): { caseUid: string | null; rev: number | null } {
  const text = source.replace(/\r\n?/g, '\n');
  const header = /XData WorkbenchSpec[^\n]*\n\{\n/.exec(text);
  if (!header) return { caseUid: null, rev: null };
  const open = text.indexOf('{', header.index + header[0].length);
  const body = open >= 0 ? jsonObjectAt(text, open) : null;
  if (!body) return { caseUid: null, rev: null };
  try {
    const spec = JSON.parse(body) as { caseUid?: unknown; rev?: unknown };
    return { caseUid: typeof spec.caseUid === 'string' ? spec.caseUid : null, rev: typeof spec.rev === 'number' ? spec.rev : null };
  } catch {
    return { caseUid: null, rev: null };
  }
}

export interface PlannerDeps {
  iris: IrisServices;
  runner: SqlRunner;
  /** Current sha of SCO AI memory documents by uid (stage 2); absent → memories are not re-checked. */
  memoryShas?: (uids: string[]) => Promise<Map<string, string>>;
  /** SCO AI credentials (stage 2), for the plan's observed facts. */
  aiCredentials?: () => Promise<ObservedState['aiCredentials']>;
  /** Item names of every deployed Workbench process — the ones a system-class upgrade pauses and recompiles. */
  deployedItems?: () => string[];
  /** The account workflow tasks go to, as IRIS spells it (or how to read it). */
  workflowUser?: string | (() => Promise<string>);
  /** Human decision (Workflow) nodes are available (WORKFLOW_ENABLED); default on. A node of that kind blocks the deploy while off. */
  workflowEnabled?: boolean;
}

interface Facts {
  classSource: string | null;
  item: { exists: boolean; enabled: boolean; className: string | null; poolSize: number | null };
  productionName: string | null;
  productionRunning: boolean;
  queueAndRouter: ObservedState['queueAndRouter'];
  jobs: number | null;
  systemVersion: number | null;
  analysesInFlight: number;
  openIssues: number;
  kpis: string[];
  brokenSql: Map<string, string>;
  missingEntities: string[];
  memoryShas?: Map<string, string>;
  aiCredentials: ObservedState['aiCredentials'];
  missingOptional: string[];
  outdatedOptional: OptionalClassState[];
  /** The bound table has at least one record (nodes confirmed without data then need a real preview). */
  boundHasRecords: boolean;
  /** Names of every item in the production. */
  productionItems: string[];
  workflow: NonNullable<ObservedState['workflow']>;
  /** Items running a class of this case under a name it no longer has (an old name a rename could not retire). */
  leftovers: { name: string; className: string }[];
  /** A rename: the item and class the new name would use, if SCO already has them. */
  renameTarget?: { item: { className: string | null } | null; classSource: string | null };
}

async function readClassOrNull(deps: PlannerDeps, className: string): Promise<string | null> {
  try {
    return await deps.iris.atelier.readClass(className);
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
    return null;
  }
}

/** The workflow item, the user tasks go to (and whether it is in the role), and runs waiting for a decision. */
async function readWorkflowFacts(
  deps: PlannerDeps,
  item: { enabled: boolean } | undefined,
  itemName: string,
  systemVersion: number | null,
): Promise<Facts['workflow']> {
  const { iris } = deps;
  const [waiting] = await iris.atelier.query<{ c: number }>(`SELECT COUNT(*) AS c FROM ${ANALYSIS_TABLE} WHERE processName = ? AND status = 'workflow'`, [itemName]);
  let user: string | null = null;
  let member = false;
  // TaskUser and the role exist only from system classes v4.
  if (systemVersion !== null && systemVersion >= 4) {
    try {
      user = String(iris.native.callValue(ISSUE_CONTEXT_CLASS, 'TaskUser')) || null;
      if (user) {
        const [m] = await iris.atelier.query<{ c: number }>('SELECT COUNT(*) AS c FROM EnsLib_Workflow.RoleMembership WHERE RoleName = ? AND UserName = ?', [WORKFLOW_ITEM, user]);
        member = Number(m?.c ?? 0) > 0;
      }
    } catch {
      user = null;
    }
  }
  return { item: !item ? 'missing' : item.enabled ? 'enabled' : 'disabled', user, member, waiting: Number(waiting?.c ?? 0) };
}

/**
 * What SCO has for the process as it is deployed — `itemName` and `className` are
 * the deployed version's, which a rename not yet deployed leaves unchanged — and,
 * for a rename, whether the new name is free.
 */
async function readFacts(
  deps: PlannerDeps,
  c: ProcessCaseRecord,
  deployed: { itemName: string; className: string },
  rename?: { itemName: string; className: string },
): Promise<Facts> {
  const { iris } = deps;
  const def = { ...c.definition, itemName: deployed.itemName };
  const classSource = await readClassOrNull(deps, deployed.className);
  const prod = await iris.native.withFreshConnection((n) => {
    const s = getProductionStatus(n);
    const items = s.productionName ? listConfigItems(n, s.productionName) : [];
    return { s, items };
  });
  const byName = new Map(prod.items.map((i) => [i.name, i]));
  const item = byName.get(def.itemName);
  let poolSize: number | null = null;
  if (item && prod.s.productionName) {
    const rows = await iris.atelier.query<{ PoolSize: number }>('SELECT PoolSize FROM Ens_Config.Item WHERE Production = ? AND Name = ?', [prod.s.productionName, def.itemName]);
    poolSize = rows[0] ? Number(rows[0].PoolSize) : null;
  }
  const q = byName.get(QUEUE_ITEM);
  const r = byName.get(ROUTER_ITEM);
  const queueAndRouter: ObservedState['queueAndRouter'] = !q || !r ? 'missing' : !q.enabled || !r.enabled ? 'disabled' : 'enabled';
  const systemVersion = await installedSystemVersion(iris.atelier);
  // Optional classes, each against its own version: missing ones are installed, outdated ones updated.
  const optional = systemVersion === null ? [] : await optionalSystemClassStates(iris.atelier).catch(() => []);
  const missingOptional = optional.filter((o) => o.state === 'missing').map((o) => o.name);
  const outdatedOptional = optional.filter((o) => o.state === 'outdated');
  let jobs: number | null = null;
  if (item && systemVersion !== null) {
    try {
      jobs = itemJobCount(iris.native, def.itemName);
    } catch {
      jobs = null;
    }
  }
  const [inFlight] = await iris.atelier.query<{ c: number }>(
    `SELECT COUNT(*) AS c FROM ${ANALYSIS_TABLE} WHERE processName = ? AND status IN ('created', 'in progress', 'running custom bp')`,
    [def.itemName],
  );
  const [open] = await iris.atelier.query<{ c: number }>(`SELECT COUNT(*) AS c FROM ${ISSUE_TABLE} WHERE processName = ? AND status <> 'closed'`, [def.itemName]);
  const workflow = await readWorkflowFacts(deps, byName.get(WORKFLOW_ITEM), def.itemName, systemVersion);
  let kpis: string[] = [];
  try {
    kpis = (await iris.kpi.list()).filter((k) => (k as { analysisService?: unknown }).analysisService === def.itemName).map((k) => k.name);
  } catch {
    kpis = [];
  }

  // Every frozen query must still prepare (a field renamed or removed since).
  const brokenSql = new Map<string, string>();
  if (systemVersion !== null) {
    for (const [nodeId, l] of Object.entries(c.logic)) {
      if (!def.nodes.some((n) => n.id === nodeId && isDecision(n))) continue;
      for (const qq of logicQueries(l)) {
        if (qq.allowRecord) continue;
        const err = await deps.runner.prepareError(renderFrozen(qq.sql).sql);
        if (err) {
          brokenSql.set(nodeId, `${qq.what}: ${err}`);
          break;
        }
      }
    }
  }

  // Stored values a node relies on still exist in their column.
  const missingEntities: string[] = [];
  for (const l of Object.values(c.logic)) {
    for (const e of l.entityRefs ?? []) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z][A-Za-z0-9]*$/.test(e.table) || !/^[A-Za-z][A-Za-z0-9]*$/.test(e.column)) continue;
      try {
        const rows = await iris.atelier.query(`SELECT TOP 1 1 AS x FROM ${e.table} WHERE ${e.column} = ?`, [e.value]);
        if (!rows.length) missingEntities.push(`${l.nodeId}: '${e.value}' is no longer in ${e.table}.${e.column}`);
      } catch {
        missingEntities.push(`${l.nodeId}: ${e.table}.${e.column} cannot be read`);
      }
    }
  }
  let boundHasRecords = true;
  try {
    boundHasRecords = (await defaultRecord(iris.atelier, def.binding.impactedObjectType)) !== null;
  } catch (err) {
    // An unknown bound type is reported by the tree checks; it is not "no data".
    if (!(err instanceof NotFoundError || err instanceof ValidationError)) throw err;
  }
  const memUids = [...new Set(Object.values(c.logic).flatMap((l) => (l.memoryRefs ?? []).map((m) => m.uid)))];
  const memoryShas = deps.memoryShas && memUids.length ? await deps.memoryShas(memUids).catch(() => undefined) : undefined;
  const aiCredentials = deps.aiCredentials ? await deps.aiCredentials().catch(() => 'unknown' as const) : 'unknown';

  return {
    classSource,
    item: { exists: !!item, enabled: !!item?.enabled, className: item?.className ?? null, poolSize },
    productionName: prod.s.productionName,
    productionRunning: prod.s.running,
    queueAndRouter,
    jobs,
    systemVersion,
    analysesInFlight: Number(inFlight?.c ?? 0),
    openIssues: Number(open?.c ?? 0),
    kpis,
    brokenSql,
    missingEntities,
    ...(memoryShas ? { memoryShas } : {}),
    aiCredentials,
    missingOptional,
    outdatedOptional,
    boundHasRecords,
    productionItems: prod.items.map((i) => i.name),
    workflow,
    leftovers: prod.items
      .filter((i) => i.className?.startsWith(`SC.Workbench.Process${c.id}.BP.`) && i.name !== deployed.itemName && i.name !== rename?.itemName)
      .map((i) => ({ name: i.name, className: i.className! })),
    ...(rename
      ? {
          renameTarget: {
            item: byName.has(rename.itemName) ? { className: byName.get(rename.itemName)!.className ?? null } : null,
            classSource: await readClassOrNull(deps, rename.className),
          },
        }
      : {}),
  };
}

/** How each kind of node is named in a count, in the canvas's order. */
const KIND_COUNT_NAMES: readonly [ProcessDefinition['nodes'][number]['kind'], string, string][] = [
  ['start', 'Start node', 'Start nodes'],
  ['if', 'If node', 'If nodes'],
  ['switch', 'Switch node', 'Switch nodes'],
  ['workflow', 'Workflow node', 'Workflow nodes'],
  ['leaf', 'Recommendation', 'Recommendations'],
];

/** "New process with 10 nodes: 1 Start node, 2 If nodes, 1 Switch node and 6 Recommendations." */
export function newProcessSummary(def: ProcessDefinition): string {
  const parts = KIND_COUNT_NAMES.flatMap(([kind, one, many]) => {
    const n = def.nodes.filter((x) => x.kind === kind).length;
    return n ? [`${n} ${n === 1 ? one : many}`] : [];
  });
  const total = def.nodes.length;
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? '');
  return `New process with ${total} node${total === 1 ? '' : 's'}${list ? `: ${list}` : ''}.`;
}

/** Human-readable differences between the draft and the deployed revision. */
export function describeChanges(def: ProcessDefinition, logic: NodeLogicMap, rev: RevisionRecord | null): { nodeId?: string; summary: string }[] {
  if (!rev) {
    return [{ summary: newProcessSummary(def) }];
  }
  const out: { nodeId?: string; summary: string }[] = [];
  if (rev.definition.itemName !== def.itemName) out.push({ summary: `Renamed: "${rev.definition.itemName}" → "${def.itemName}"` });
  const fromType = rev.definition.binding?.impactedObjectType ?? '';
  if (fromType !== def.binding.impactedObjectType) {
    out.push({ summary: `Impacted object type: ${fromType} → ${def.binding.impactedObjectType}` });
  }
  const before = new Map(rev.definition.nodes.map((n) => [n.id, n]));
  const after = new Map(def.nodes.map((n) => [n.id, n]));
  for (const [id, n] of after) {
    const b = before.get(id);
    if (!b) {
      out.push({ nodeId: id, summary: `${n.kind === 'leaf' ? 'Recommendation' : 'Decision'} added: "${n.text}"` });
      continue;
    }
    if (b.kind !== n.kind) out.push({ nodeId: id, summary: `Changed from ${b.kind} to ${n.kind}` });
    if (b.text !== n.text) {
      out.push({ nodeId: id, summary: n.kind === 'leaf' ? `Recommendation text: "${b.text}" → "${n.text}"` : `Wording changed: "${b.text}" → "${n.text}"` });
    }
    const lb = rev.logic[id];
    const la = logic[id];
    if (la && lb) {
      if (JSON.stringify(la.query) !== JSON.stringify(lb.query) || JSON.stringify(la.outputs ?? []) !== JSON.stringify(lb.outputs ?? [])) {
        out.push({ nodeId: id, summary: `SQL ${la.source.by === 'manual' ? 'edited' : 'regenerated'}${la.preview ? ` (previewed on ${la.preview.record}: ${la.preview.value || 'undetermined'} → ${la.preview.edge})` : ''}` });
      }
      if (la.variableName !== lb.variableName) out.push({ nodeId: id, summary: `Result variable renamed: ${lb.variableName} → ${la.variableName}` });
      if ((la.evidence ?? '') !== (lb.evidence ?? '') && JSON.stringify(la.query) === JSON.stringify(lb.query)) {
        out.push({ nodeId: id, summary: la.evidenceEdited ? 'Evidence SQL edited' : 'Evidence SQL reset to the derived one' });
      }
    }
  }
  for (const [id, n] of before) if (!after.has(id)) out.push({ nodeId: id, summary: `Removed: "${n.text}"` });
  const be = JSON.stringify([...rev.definition.edges].map((e) => [e.from, e.to, e.label.trim(), e.fallback === true]).sort());
  const ae = JSON.stringify([...def.edges].map((e) => [e.from, e.to, e.label.trim(), e.fallback === true]).sort());
  if (be !== ae && !out.some((c) => /added|Removed/.test(c.summary))) out.push({ summary: 'Branches or branch labels changed.' });
  if (rev.poolSize !== def.poolSize) out.push({ summary: `Pool size: ${rev.poolSize} → ${def.poolSize}` });
  return out;
}

/** Compute the deploy plan for a case. Reads SCO; changes nothing. */
export async function planDeploy(deps: PlannerDeps, c: ProcessCaseRecord, currentRevision: RevisionRecord | null): Promise<DeployPlan> {
  const def = c.definition;
  const names = processClassNames(c.id, def.itemName);
  // What SCO runs now: the deployed version's name and class (a rename changes them only when deployed).
  const deployedName = currentRevision?.definition.itemName ?? def.itemName;
  const deployedType = currentRevision?.definition.binding?.impactedObjectType ?? def.binding.impactedObjectType;
  const renaming = currentRevision !== null && deployedName !== def.itemName;
  const deployedNames = processClassNames(c.id, deployedName);
  const facts = await readFacts(deps, c, { itemName: deployedName, className: deployedNames.className }, renaming ? { itemName: def.itemName, className: names.className } : undefined);
  const dependencies = currentRevision
    ? await findDependencies(deps.iris, { itemName: deployedName, impactedObjectType: deployedType }, { itemName: def.itemName, impactedObjectType: def.binding.impactedObjectType })
    : null;
  const blockers: PlanIssue[] = [];
  const warnings: PlanIssue[] = [];

  // Tree and logic
  const report = validateDefinition(def, { workflowEnabled: deps.workflowEnabled ?? true });
  for (const i of report.issues.filter((x) => x.severity === 'error')) blockers.push({ code: 'INVALID_TREE', detail: i.message, ...(i.nodeId ? { nodeId: i.nodeId } : {}) });
  for (const i of report.issues.filter((x) => x.severity === 'warning')) warnings.push({ code: i.code, detail: i.message, ...(i.nodeId ? { nodeId: i.nodeId } : {}) });
  const statuses = nodeStatuses(def, c.logic, c.drafts, {
    brokenSql: facts.brokenSql,
    boundHasRecords: facts.boundHasRecords,
    ...(facts.memoryShas ? { memoryShas: facts.memoryShas } : {}),
  });
  // A tested node with new SQL waiting (edited by hand, or revised with AI) is resolved like a
  // Re-test: Update has the assistant test it with the user, then deploys it — as Create does.
  // Testing it in its Run SQL preview first is optional.
  const resolve: PlanResolve[] = Object.values(statuses)
    .filter((s) => s.status !== 'confirmed' || s.hasDraft)
    .sort((a, b) => Number(a.nodeId.slice(1)) - Number(b.nodeId.slice(1)))
    .map((s) =>
      s.status === 'confirmed'
        ? { nodeId: s.nodeId, reason: 're-preview' as const, detail: 'Its SQL was changed since it was tested.' }
        : { nodeId: s.nodeId, reason: s.status as PlanResolve['reason'], ...(s.reason ? { detail: s.reason } : {}) },
    );
  if (resolve.length) {
    blockers.push({ code: 'NEEDS_RESOLUTION', detail: `${resolve.length} node${resolve.length === 1 ? ' needs' : 's need'} resolving with the Workbench Bot before deploying: ${resolve.map((r) => r.nodeId).join(', ')}.` });
  }
  // Only these need new SQL from the SCO AI Assistant; the others are tested as they are.
  const needSql = resolve.filter((r) => r.reason === 're-resolve' || (r.reason === 'unconfirmed' && !statuses[r.nodeId]?.hasDraft));
  for (const [nodeId, err] of facts.brokenSql) blockers.push({ code: 'SQL_BROKEN', nodeId, detail: `${nodeId}'s frozen SQL no longer prepares in SCO (${err}).` });
  const untested = Object.values(statuses).filter((s) => s.noData && s.status === 'confirmed').map((s) => s.nodeId);
  if (untested.length) {
    warnings.push({
      code: 'NOT_PREVIEWED_ON_DATA',
      detail: `${untested.join(', ')} ${untested.length === 1 ? 'was' : 'were'} tested while ${def.binding.impactedObjectType} had no records: the SQL runs, but no answer was ever checked on a real record. Once there are records, test ${untested.length === 1 ? 'it' : 'them'} again before relying on the results.`,
    });
  }

  // SCO side
  if (!facts.productionRunning) blockers.push({ code: 'PRODUCTION_STOPPED', detail: 'The SCO production is not running, so no analysis could reach the process.' });
  const waiting = facts.workflow.waiting;
  if (facts.queueAndRouter !== 'enabled') {
    blockers.push({ code: 'ROUTER_UNAVAILABLE', detail: `"${QUEUE_ITEM}" and "${ROUTER_ITEM}" must be present and enabled in the production (they are ${facts.queueAndRouter}).` });
  }
  // Older system classes are not a dead end: the plan upgrades them first (an action
  // the user approves with the deploy), pausing and recompiling every deployed process.
  const upgradeFrom = facts.systemVersion !== null && facts.systemVersion < SYSTEM_VERSION ? facts.systemVersion : null;
  const upgradeAffects = upgradeFrom === null ? [] : upgradeAffected(deps, facts, deployedName);
  if (facts.systemVersion !== null && facts.systemVersion > SYSTEM_VERSION) {
    blockers.push({ code: 'SYSTEM_NEWER', detail: `SCO has newer SCO Workbench system classes (v${facts.systemVersion}) than this Workbench (v${SYSTEM_VERSION}); update the Workbench.` });
  }

  const spec = facts.classSource ? specIdentity(facts.classSource) : { caseUid: null, rev: null };
  const ownsClass = !facts.classSource || spec.caseUid === c.caseUid;
  if (facts.classSource && !ownsClass) {
    blockers.push({ code: 'OWNERSHIP', detail: `${deployedNames.className} in SCO belongs to another process (${spec.caseUid ?? 'not generated by the Workbench'}); it will not be overwritten.` });
  }
  const ownsItem = !facts.item.exists || facts.item.className === deployedNames.className;
  if (!ownsItem) {
    blockers.push({ code: 'COLLISION', detail: `The production already has an item "${deployedName}" (${facts.item.className}) that is not this process. Choose another name.` });
  }
  // A rename needs the new name free in SCO (an item or class of this process left by a failed attempt is reused).
  if (renaming && facts.renameTarget) {
    const t = facts.renameTarget;
    if (t.item && t.item.className !== names.className) {
      blockers.push({ code: 'COLLISION', detail: `The production already has an item "${def.itemName}" (${t.item.className}) that is not this process. Choose another name.` });
    }
    const owner = t.classSource ? specIdentity(t.classSource).caseUid : null;
    if (t.classSource && owner !== c.caseUid) {
      blockers.push({ code: 'OWNERSHIP', detail: `${names.className} in SCO belongs to another process (${owner ?? 'not generated by the Workbench'}); choose another name.` });
    }
  }

  const currentRev = currentRevision?.rev ?? null;
  const deployed = currentRevision !== null;
  let drift = false;
  if (deployed && facts.classSource && ownsClass && sourceSha(facts.classSource) !== currentRevision!.sourceSha) {
    drift = true;
    blockers.push({
      code: 'DRIFT',
      detail: `${deployedNames.className} was changed directly in SCO since v${currentRev} was deployed. Deploying ${renaming ? 'replaces' : 'overwrites'} that change.`,
      overridable: true,
    });
  }

  // Mode
  const nextRev = (currentRev ?? 0) + 1;
  const missing = !facts.classSource || !facts.item.exists;
  let mode: DeployPlan['mode'];
  let settingsOnly = false;
  let target: { sourceSha: string } | null = null;
  const canRender = !resolve.length && !report.issues.some((i) => i.severity === 'error');
  if (!deployed) mode = 'create';
  // A rename is always a new class and item: never a repair of the old ones, never a noop.
  else if (renaming) mode = 'update';
  else if (missing) mode = 'repair';
  else if (!canRender) mode = 'update';
  else {
    // Regenerate with the system-class version that revision was generated with: a
    // system-class upgrade alone does not change the process (the upgrade action does that).
    const same = generateProcessClass(def, c.logic, currentRev!, currentRevision!.systemVersion, names.className).bplSource;
    if (sourceSha(same) === currentRevision!.sourceSha && !drift) {
      settingsOnly = facts.item.poolSize !== def.poolSize;
      mode = settingsOnly ? 'update' : 'noop';
    } else mode = 'update';
  }
  const targetRev = mode === 'create' ? nextRev : mode === 'repair' || mode === 'noop' || settingsOnly ? currentRev! : nextRev;
  if (mode === 'repair') {
    target = { sourceSha: currentRevision!.sourceSha };
  } else if (canRender && mode !== 'noop') {
    target = { sourceSha: sourceSha(generateProcessClass(def, c.logic, targetRev, SYSTEM_VERSION, names.className).bplSource) };
  }

  // Recompiling under BPL instances parked on a workflow task is unsafe (design 2026-11-02 §5.1).
  if (deployed && waiting > 0 && mode === 'update') {
    blockers.push({
      code: 'WORKFLOW_WAITING',
      detail: `${waiting} analys${waiting === 1 ? 'is' : 'es'} of ${deployedName} ${waiting === 1 ? 'is' : 'are'} waiting for a decision. Decide ${waiting === 1 ? 'it' : 'them'} or run ${waiting === 1 ? 'it' : 'them'} again first (Test, or Issue Management).`,
    });
  }

  // Warnings
  if (facts.analysesInFlight > 0 && mode === 'update') {
    warnings.push({
      code: 'ANALYSES_RUNNING',
      detail: `${facts.analysesInFlight} analys${facts.analysesInFlight === 1 ? 'is' : 'es'} of ${def.itemName} ${facts.analysesInFlight === 1 ? 'is' : 'are'} queued or running. The item is paused during the update and waits up to ${PAUSE_WAIT_SECONDS} s; queued ones run on v${targetRev}.`,
    });
  }
  // With a dependency list, the KPIs and open issues are listed there instead.
  if (!dependencies) {
    for (const k of facts.kpis) warnings.push({ code: 'KPI_REFERENCES', detail: `KPI "${k}" sends its issues to ${def.itemName}.` });
    if (facts.openIssues > 0 && deployed && mode !== 'noop') {
      warnings.push({ code: 'OPEN_ISSUES', detail: `${facts.openIssues} open issue${facts.openIssues === 1 ? '' : 's'} use ${def.itemName} and keep their current recommendation; run their analysis again from Issue Management to use the new version.` });
    }
  }
  if (renaming) {
    warnings.push({
      code: 'RENAME',
      detail: `SCO runs this process as "${deployedName}". The deploy adds it as "${def.itemName}" (${names.className}), checks that it runs, then pauses "${deployedName}" (waiting up to ${PAUSE_WAIT_SECONDS} s for a running analysis), removes it from the production and deletes its class. Its past runs stay in Runs.`,
    });
  }
  if (deployed && deployedType !== def.binding.impactedObjectType) {
    warnings.push({
      code: 'TYPE_CHANGE',
      detail: `The impacted object type changes ${deployedType} → ${def.binding.impactedObjectType}: every decision is resolved again for the new type.`,
    });
  }
  if (dependencies && (dependencies.kpis.length || dependencies.issues.length)) {
    const n = dependencies.kpis.length;
    const m = dependencies.issues.reduce((a, g) => a + g.count, 0);
    const what = [...(n ? [`${n} KPI${n === 1 ? '' : 's'}`] : []), ...(m ? [`${m} open issue${m === 1 ? '' : 's'}`] : [])].join(' and ');
    warnings.push({ code: 'DEPENDENCIES', detail: `${what} depend${n + m === 1 ? 's' : ''} on "${deployedName}". Choose whether the deploy updates them (listed under Dependencies).` });
  }
  if (deployed && facts.item.exists && !facts.item.enabled) {
    warnings.push({ code: 'ITEM_DISABLED', detail: `${deployedName} is disabled in SCO (someone paused it); the ${renaming ? `renamed item "${def.itemName}" stays` : 'update keeps it'} disabled.` });
  }
  if (deployed && !renaming && facts.item.poolSize !== null && facts.item.poolSize !== def.poolSize) {
    warnings.push({ code: 'POOL_SIZE_DIFFERS', detail: `SCO runs ${def.itemName} with pool size ${facts.item.poolSize}; the deploy sets ${def.poolSize}.` });
  }
  for (const m of facts.missingEntities) warnings.push({ code: 'ENTITY_MISSING', detail: m });
  // New SQL comes from the SCO AI Assistant: without it the resolution cannot start. Nodes
  // that only need a test (their SQL is there) and a plan whose nodes are all tested do not need it.
  // Two different fixes: a missing package is installed first; an installed one needs credentials.
  const ai = facts.aiCredentials;
  if (def.sqlGenerator === 'assistant' && (ai === 'not-installed' || ai === 'not-configured')) {
    const code = ai === 'not-installed' ? 'AI_NOT_INSTALLED' : 'AI_NOT_CONFIGURED';
    const what = ai === 'not-installed' ? 'is not installed in SCO' : 'is not configured';
    if (needSql.length) {
      const fix =
        ai === 'not-installed'
          ? 'Install the SCO AI Assistant package in SCO (the SCO Community Edition already includes it), then set up its Azure OpenAI credentials.'
          : 'Set up its Azure OpenAI credentials in SCO first.';
      blockers.push({ code, detail: `The SCO AI Assistant ${what}, and it writes the SQL ${needSql.length === 1 ? 'this node needs' : `these ${needSql.length} nodes need`}. ${fix}` });
    } else {
      warnings.push({ code, detail: `The SCO AI Assistant ${what}, so new SQL cannot be generated with it (this deploy needs none, and deployed processes are unaffected).` });
    }
  }

  if (upgradeFrom !== null) {
    warnings.push({
      code: 'SYSTEM_UPGRADE',
      detail: upgradeAffects.length
        ? `Deploying first upgrades the SCO Workbench system classes v${upgradeFrom} → v${SYSTEM_VERSION}, which every deployed process runs on: ${upgradeAffects.join(', ')} ${upgradeAffects.length === 1 ? 'is' : 'are'} paused (each waits up to ${PAUSE_WAIT_SECONDS} s for a running analysis), recompiled on the new classes and resumed. If anything fails, the v${upgradeFrom} classes are put back.`
        : `Deploying first upgrades the SCO Workbench system classes v${upgradeFrom} → v${SYSTEM_VERSION}. No other process is deployed, so nothing else is paused.`,
    });
  }

  // Actions
  const actions: PlanAction[] = [];
  const cls = names.className;
  const item = def.itemName;
  const wasEnabled = facts.item.exists ? facts.item.enabled : true;
  if (upgradeFrom !== null) {
    actions.push({
      op: 'upgradeSystemClasses',
      from: upgradeFrom,
      to: SYSTEM_VERSION,
      processes: upgradeAffects,
      detail: `Upgrade the SCO Workbench system classes v${upgradeFrom} → v${SYSTEM_VERSION}${upgradeAffects.length ? `: pause ${upgradeAffects.join(', ')}, install the new classes, recompile ${upgradeAffects.length === 1 ? 'it' : 'them'} on them and resume` : ''}.`,
    });
  }
  if (facts.systemVersion === null) actions.push({ op: 'ensureSystemClasses', detail: 'Install the SCO Workbench system classes in SCO.' });
  else if (facts.missingOptional.length || facts.outdatedOptional.length) {
    // Only these classes are compiled: no process runs on them, so nothing is paused.
    const parts = [
      ...(facts.missingOptional.length ? [`install ${facts.missingOptional.join(', ')}`] : []),
      ...(facts.outdatedOptional.length ? [`update ${facts.outdatedOptional.map((o) => `${o.name} v${o.installed} → v${o.expected}`).join(', ')}`] : []),
    ];
    actions.push({
      op: 'ensureSystemClasses',
      classes: [...facts.missingOptional, ...facts.outdatedOptional.map((o) => o.name)],
      detail: `SCO Workbench support classes for the SCO AI Assistant and data integration: ${parts.join('; ')} (no process is paused).`,
    });
  }
  // Workflow nodes need the workflow item and the user tasks go to; idempotent, so only when missing.
  const wf = facts.workflow;
  const wfUser = typeof deps.workflowUser === 'function' ? await deps.workflowUser() : (deps.workflowUser ?? '');
  if (hasWorkflow(def) && wfUser && (wf.item !== 'enabled' || wf.user !== wfUser || !wf.member)) {
    const parts = [
      ...(wf.item === 'missing' ? [`add the production item "${WORKFLOW_ITEM}"`] : wf.item === 'disabled' ? [`enable "${WORKFLOW_ITEM}"`] : []),
      ...(wf.user !== wfUser || !wf.member ? [`add ${wfUser} (the account the Workbench connects as) to its role, so it gets the decisions too`] : []),
    ];
    actions.push({ op: 'ensureWorkflow', item: WORKFLOW_ITEM, user: wfUser, detail: `Human decisions: ${parts.join(', and ')}.` });
  }
  if (mode === 'create') {
    actions.push({ op: 'dryCompile', class: names.candidateClassName, detail: 'Test-compile the new process (no effect on anything running).' });
    actions.push({ op: 'importCompile', class: cls, rev: targetRev, detail: `Create the process class in SCO and compile it (v${targetRev}).` });
    actions.push({ op: 'addItem', item, class: cls, poolSize: def.poolSize, enabled: true, detail: `Add the production item "${item}" (pool size ${def.poolSize}).` });
    actions.push({ op: 'enableItem', item, detail: `Enable "${item}" so SCO can hand it analyses.` });
    actions.push({ op: 'verify', expect: { rev: targetRev, enabled: true, poolSize: def.poolSize }, detail: `Check that v${targetRev} is running.` });
    actions.push({ op: 'recordRevision', rev: targetRev, detail: `Record version v${targetRev}.` });
  } else if (mode === 'repair') {
    actions.push({ op: 'importCompile', class: cls, rev: targetRev, detail: `Re-create v${targetRev} in SCO exactly as it was deployed.` });
    if (!facts.item.exists) actions.push({ op: 'addItem', item, class: cls, poolSize: currentRevision!.poolSize, enabled: true, detail: `Re-add the production item "${item}".` });
    actions.push({ op: 'enableItem', item, detail: `Enable "${item}".` });
    actions.push({ op: 'verify', expect: { rev: targetRev, enabled: true, poolSize: currentRevision!.poolSize }, detail: `Check that v${targetRev} is running.` });
  } else if (mode === 'update' && settingsOnly) {
    actions.push({ op: 'disableItem', item, waitSeconds: PAUSE_WAIT_SECONDS, detail: `Pause "${item}"${facts.analysesInFlight ? ` — waits for ${facts.analysesInFlight} running analysis to finish (up to ${PAUSE_WAIT_SECONDS} s)` : ''}.` });
    actions.push({ op: 'updateItemSettings', item, poolSize: def.poolSize, detail: `Set pool size ${def.poolSize} (no recompile).` });
    if (wasEnabled) actions.push({ op: 'enableItem', item, detail: `Resume "${item}".` });
    actions.push({ op: 'verify', expect: { rev: targetRev, enabled: wasEnabled, poolSize: def.poolSize }, detail: 'Check the new setting is live.' });
    actions.push({ op: 'recordRevision', rev: targetRev, detail: `Record the setting on v${targetRev}.` });
  } else if (mode === 'update' && renaming) {
    // The new name runs before the old one goes, so analyses keep a process to run on.
    actions.push({ op: 'dryCompile', class: names.candidateClassName, detail: 'Test-compile the new version (no effect on the running process).' });
    actions.push({ op: 'importCompile', class: cls, rev: targetRev, detail: `Create the class ${cls} and compile it (v${targetRev}).` });
    actions.push({ op: 'addItem', item, class: cls, poolSize: def.poolSize, enabled: wasEnabled, detail: `Add the production item "${item}" (pool size ${def.poolSize}).` });
    if (wasEnabled) actions.push({ op: 'enableItem', item, detail: `Enable "${item}".` });
    actions.push({ op: 'verify', expect: { rev: targetRev, enabled: wasEnabled, poolSize: def.poolSize }, detail: `Check that v${targetRev} is running as "${item}".` });
    if (dependencies && (dependencies.kpis.length || dependencies.issues.length)) {
      actions.push({ op: 'updateDependencies', detail: `If you choose to: point the KPIs and open issues that use "${deployedName}" at "${item}" (listed under Dependencies).` });
    }
    actions.push({
      op: 'retireItem',
      item: deployedName,
      class: deployedNames.className,
      detail: `Take out "${deployedName}": pause it, remove it from the production and delete ${deployedNames.className}.`,
    });
    actions.push({ op: 'recordRevision', rev: targetRev, detail: `Record version v${targetRev} as "${item}".` });
  } else if (mode === 'update') {
    actions.push({ op: 'dryCompile', class: names.candidateClassName, detail: 'Test-compile the new version (no effect on the running process).' });
    actions.push({ op: 'disableItem', item, waitSeconds: PAUSE_WAIT_SECONDS, detail: `Pause "${item}"${facts.analysesInFlight ? ` — waits for ${facts.analysesInFlight} running analysis to finish (up to ${PAUSE_WAIT_SECONDS} s)` : ''}.` });
    actions.push({ op: 'importCompile', class: cls, rev: targetRev, detail: `Compile version v${targetRev}.` });
    if (facts.item.poolSize !== def.poolSize) actions.push({ op: 'updateItemSettings', item, poolSize: def.poolSize, detail: `Set pool size ${def.poolSize}.` });
    if (wasEnabled) actions.push({ op: 'enableItem', item, detail: `Resume "${item}".` });
    actions.push({ op: 'verify', expect: { rev: targetRev, enabled: wasEnabled, poolSize: def.poolSize }, detail: `Check that v${targetRev} is running.` });
    if (dependencies && (dependencies.kpis.length || dependencies.issues.length)) {
      actions.push({ op: 'updateDependencies', detail: `If you choose to: update the KPIs and open issues that no longer fit the new type (listed under Dependencies).` });
    }
    actions.push({ op: 'recordRevision', rev: targetRev, detail: `Record version v${targetRev}.` });
  }

  // An old name a rename could not take out: retire it now (the item still runs an old class of this case).
  if (deployed && mode !== 'create') {
    for (const l of facts.leftovers) {
      actions.push({ op: 'retireItem', item: l.name, class: l.className, detail: `Take out "${l.name}", left from an earlier rename: pause it, remove it and delete ${l.className}.` });
      warnings.push({ code: 'LEFTOVER_ITEM', detail: `"${l.name}" still runs ${l.className}, an old name of this process; the deploy takes it out.` });
    }
  }

  const observed: ObservedState = {
    classExists: !!facts.classSource,
    classSourceMatches: deployed && facts.classSource ? !drift : null,
    specCaseUid: spec.caseUid,
    specRev: spec.rev,
    item: { exists: facts.item.exists, enabled: facts.item.enabled, className: facts.item.className, poolSize: facts.item.poolSize, jobs: facts.jobs },
    production: { name: facts.productionName, running: facts.productionRunning },
    queueAndRouter: facts.queueAndRouter,
    systemClasses: { installed: facts.systemVersion, expected: SYSTEM_VERSION },
    analysesInFlight: facts.analysesInFlight,
    openIssues: facts.openIssues,
    kpis: facts.kpis,
    aiCredentials: facts.aiCredentials,
    ...(hasWorkflow(def) || facts.workflow.waiting ? { workflow: facts.workflow } : {}),
  };
  const changes = mode === 'noop' ? [] : describeChanges(def, c.logic, currentRevision);
  const planHash = `sha256:${sha256(
    JSON.stringify({ mode, targetRev, source: target?.sourceSha ?? null, actions, observed, resolve, dependencies, blockers: blockers.map((b) => b.code + (b.nodeId ?? '')), updatedAt: c.updatedAt }),
  )}`;
  return {
    caseId: c.id,
    mode,
    currentRev,
    targetRev,
    resolve,
    changes,
    blockers,
    warnings,
    actions,
    observed,
    settingsOnly,
    ...(dependencies ? { dependencies } : {}),
    planHash,
    computedAt: new Date().toISOString(),
  };
}

/** The deployed Workbench processes a system-class upgrade pauses and recompiles (this one included when deployed). */
function upgradeAffected(deps: PlannerDeps, facts: Facts, itemName: string): string[] {
  const deployed = new Set(deps.deployedItems?.() ?? []);
  const inProduction = new Set(facts.productionItems);
  return [...deployed].filter((name) => inProduction.has(name) || name === itemName).sort((a, b) => a.localeCompare(b));
}
