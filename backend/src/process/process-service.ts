/**
 * The business-process application service: what the REST routes and the agent
 * tools both call. It owns case CRUD (with the immutables of design §12.8),
 * design-time generation / preview / confirmation (§9–10, §15.2
 * sco_save_node_logic), and turns stored records into the API's ProcessCase.
 * Deploy, delete and the plan are in deploy-planner.ts / deploy-executor.ts.
 */
import { EXAMPLE_KEYS, EXAMPLE_PROCESSES, EXAMPLES_VERSION, exampleLogic, type ExampleKey } from './example-processes.js';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { IrisServices } from '../iris/index.js';
import { ProcessCaseRepository, type ProcessCaseRecord, type RevisionRecord } from '../db/process-cases.js';
import { ConflictError, NotFoundError, ReadOnlyError, ValidationError } from '../iris/iris-error.js';
import {
  definitionInputSchema,
  type DefinitionInput,
  type NodeLogic,
  type NodeLogicMap,
  type ProcessDefinition,
  type SqlFlag,
} from './process-definition.model.js';
import type { GenerateRequestBody, GenerateResult, PlanDependencies, PreviewResult, PreviewTargetInfo, ProcessCase, ProcessState, ProcessSummary, RecordOption } from './api-models.js';
import { logicQueries, validateDefinition, validateLogic } from './process-validator.js';
import { computeLogicHash, computePathHash, nodeStatuses, type StalenessInputs } from './staleness.js';
import { processClassNames } from './process-generator.js';
import { irisPresence, readPresence, type ScoPresencePort } from './sco-presence.js';
import { findDependencies, type ProcessIdentity } from './dependencies.js';
import { ANALYSIS_TABLE, boundProperties, defaultRecord, defaultRecordChoice, issueProperties, listRecords, resolveBoundType } from './catalog.js';
import { TEST_ISSUE_PREFIX } from './test-issues.js';
import { NativeSqlRunner, type SqlRunner } from './sql/runner.js';
import { MockSqlGenerator } from './sql/mock-generator.js';
import type { SqlGenerator } from './sql/generator-port.js';
import { addNamedOutput, generateNodeLogic, RUN_FLAG_CODES, runFlags, type PipelineContext } from './sql/pipeline.js';
import { buildSchemaContext } from './sql/schema-context.js';
import { previewNode } from './sql/preview.js';
import { analyzeStatement, SqlCheckError } from './sql/statement.js';
import { checkMarkers, markersIn, parseMarker, renderFrozen } from './sql/markers.js';
import { normalizeSql } from './sql/tokenizer.js';
import { allSystemClasses, installSystemClasses, installedSystemVersion, SYSTEM_VERSION } from './system-classes.js';
import { isDecision } from './process-tree.js';
import { LEGACY_SAMPLE_ITEM_NAME, SAMPLE_ITEM_NAME, sampleDefinitionInput, sampleLogic } from './sample-process.js';
import { isStandInRecord, standInRecord } from './sql/stand-ins.js';
import { withTrialAnswers } from './sql/trial.js';
import { withLegacyFallbacks } from './edge-labels.js';
import { decodeHtmlEntities } from '../util/html-entities.js';

const SAMPLE_SEEDED_KEY = 'sample_process_seeded';
/** The version of the examples a Workbench's never-deployed copies were last brought up to. */
const EXAMPLES_VERSION_KEY = 'example_processes_version';
/** Per example (example-processes.ts): added once, so one the user deletes does not come back on the next start. */
const exampleSeededKey = (key: ExampleKey) => `example_process_seeded:${key}`;

export interface ProcessServiceDeps {
  iris: IrisServices;
  db: Database.Database;
  /** Override the SQL runner (tests). */
  runner?: SqlRunner;
  /** Factory for the stage-2 SCO AI Assistant generator; absent → 'assistant' processes cannot generate. */
  assistantGenerator?: () => SqlGenerator;
  /** Override how SCO is asked whether it still has the deployed processes (tests). */
  presence?: ScoPresencePort;
  /** Human decision (Workflow) nodes are available (WORKFLOW_ENABLED); default on (tests). */
  workflowEnabled?: boolean;
}

/** Definition fields that do not change what is deployed. */
/** What a deployed version consists of. The id counter is not part of it (it only ever moves forward). */
function deployedShape(def: ProcessDefinition): unknown {
  const { layout: _l, updatedAt: _u, description: _d, nextNodeSeq: _n, ...rest } = def;
  return rest;
}

function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, val) =>
    val && typeof val === 'object' && !Array.isArray(val) ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => a.localeCompare(b))) : val,
  );
}

/** Logic fields that change the generated class (preview metadata does not). */
function deployedLogic(logic: NodeLogicMap): unknown {
  return Object.fromEntries(
    Object.entries(logic)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, l]) => {
        const { preview: _p, interpretation: _i, memoryRefs: _m, entityRefs: _e, confirmedAt: _c, logicHash: _h, pathHash: _ph, sqlSummary: _s, decisionSummary: _ds, rowsSummary: _rs, answersEdited: _ae, answersDerived: _ad, evidenceEdited: _ee, evidenceDerived: _ed, ...rest } = l;
        // Plain-language summaries are for people; they are not in the generated class.
        const query = rest.query.shape === 'compound' ? { ...rest.query, clauses: rest.query.clauses.map(({ summary: _cs, ...c }) => c) } : rest.query;
        const outputs = rest.outputs?.map(({ summary: _os, ...o }) => o);
        return [k, { ...rest, query, ...(outputs ? { outputs } : {}) }];
      }),
  );
}

export class ProcessService {
  readonly repo: ProcessCaseRepository;
  readonly runner: SqlRunner;
  /** Deployed processes SCO was last seen without (sco-presence.ts), by case id. */
  private notInSco = new Set<string>();

  /** Human decision (Workflow) nodes are available: the planner and the routes read it too. */
  get workflowEnabled(): boolean {
    return this.deps.workflowEnabled ?? true;
  }

  constructor(private readonly deps: ProcessServiceDeps) {
    this.repo = new ProcessCaseRepository(deps.db);
    this.runner =
      deps.runner ??
      new NativeSqlRunner(deps.iris.native, async () => {
        // Only a first install happens here. Replacing installed classes under
        // running processes is the deploy plan's upgrade (pause, recompile, resume).
        const installed = await installedSystemVersion(deps.iris.atelier);
        if (installed !== null) throw outdatedSystemClasses(installed);
        const r = await installSystemClasses(deps.iris.atelier);
        if (!r.ok) throw new Error(`Could not install the SCO Workbench system classes: ${r.error}`);
        this.repo.saveSystemSources(SYSTEM_VERSION, allSystemClasses());
      }, outdatedSystemClasses);
  }

  get iris(): IrisServices {
    return this.deps.iris;
  }

  // ── DTOs ─────────────────────────────────────────────────────────

  /**
   * The API state: "missing" when SCO was last seen without the deployed process,
   * "modified" when SCO runs rN but the draft differs from it.
   */
  stateOf(c: ProcessCaseRecord, rev?: RevisionRecord | null): ProcessState {
    if (c.state !== 'deployed' || c.currentRev === null) return c.state;
    if (this.notInSco.has(c.id)) return 'missing';
    const r = rev ?? this.repo.getRevision(c.id, c.currentRev);
    if (!r) return 'deployed';
    const same = canonical(deployedShape(c.definition)) === canonical(deployedShape(r.definition)) && canonical(deployedLogic(c.logic)) === canonical(deployedLogic(r.logic));
    return same ? 'deployed' : 'modified';
  }

  /**
   * Ask SCO whether it still has each deployed process (its production item and its
   * class), so stateOf can say "missing". When SCO cannot be read the last answer
   * stays: a process is never reported missing, or found again, on a failed read.
   */
  async checkInSco(): Promise<void> {
    const targets = this.repo
      .list()
      .filter((c) => c.state === 'deployed' && c.currentRev !== null)
      .flatMap((c) => {
        const d = this.deployedIdentity(c);
        return d ? [{ id: c.id, itemName: d.itemName, className: processClassNames(c.id, d.itemName).className }] : [];
      });
    let found: Map<string, boolean> | null;
    try {
      found = await readPresence(this.deps.presence ?? irisPresence(this.deps.iris), targets);
    } catch {
      // SCO unreachable: the pages that need SCO say so themselves; the list keeps its last answer.
      found = null;
    }
    if (!found) return;
    const ids = new Set(targets.map((t) => t.id));
    this.notInSco = new Set([...[...this.notInSco].filter((id) => ids.has(id) && found.get(id) !== true), ...[...found].filter(([, has]) => !has).map(([id]) => id)]);
  }

  /** Runs of this process (under any name it has had) waiting for a decision on a workflow task. */
  async waitingDecisions(id: string): Promise<number> {
    const names = this.itemNamesOf(this.repo.require(id));
    try {
      const [row] = await this.deps.iris.atelier.query<{ c: number }>(
        `SELECT COUNT(*) AS c FROM ${ANALYSIS_TABLE} WHERE status = 'workflow' AND processName %INLIST $LISTFROMSTRING(?)`,
        [names.join(',')],
      );
      return Number(row?.c ?? 0);
    } catch {
      // SCO unreachable: the count is a hint, the page says what failed elsewhere.
      return 0;
    }
  }

  /** A deploy just put the process in SCO. */
  markInSco(id: string): void {
    if (!this.notInSco.has(id)) return;
    this.notInSco = new Set([...this.notInSco].filter((x) => x !== id));
  }

  /**
   * The name and type SCO runs the process under: the deployed version's. They
   * differ from the draft's after a rename or a type change not yet deployed.
   */
  deployedIdentity(c: ProcessCaseRecord): ProcessIdentity | null {
    if (c.currentRev === null) return null;
    const r = this.repo.getRevision(c.id, c.currentRev);
    return r ? { itemName: r.definition.itemName, impactedObjectType: r.definition.binding?.impactedObjectType ?? '' } : null;
  }

  /** Every name the process has run under (its versions'), and the draft's: its runs carry these. */
  itemNamesOf(c: ProcessCaseRecord): string[] {
    return [...new Set([c.definition.itemName, ...this.repo.listRevisions(c.id).map((r) => r.definition.itemName)])];
  }

  /** What a deploy of the draft would change for the KPIs and open issues that use the deployed name or type. */
  async dependencies(id: string, proposed?: Partial<ProcessIdentity>): Promise<PlanDependencies | null> {
    const c = this.record(id);
    const from = this.deployedIdentity(c);
    if (!from) return null;
    return findDependencies(this.deps.iris, from, {
      itemName: proposed?.itemName ?? c.definition.itemName,
      impactedObjectType: proposed?.impactedObjectType ?? c.definition.binding.impactedObjectType,
    });
  }

  /** The deployed identity, or the draft's when there is no deployed version on record. */
  runsAs(c: ProcessCaseRecord): ProcessIdentity {
    return this.deployedIdentity(c) ?? { itemName: c.definition.itemName, impactedObjectType: c.definition.binding?.impactedObjectType ?? '' };
  }

  summary(c: ProcessCaseRecord): ProcessSummary {
    const decisions = c.definition.nodes?.filter(isDecision) ?? [];
    const statuses = nodeStatuses(c.definition, c.logic, c.drafts);
    const deployed = this.deployedIdentity(c);
    return {
      id: c.id,
      itemName: c.definition.itemName,
      deployedItemName: deployed?.itemName ?? null,
      deployedBindingType: deployed?.impactedObjectType ?? null,
      ...(c.definition.description ? { description: c.definition.description } : {}),
      bindingType: c.definition.binding?.impactedObjectType ?? '',
      state: this.stateOf(c),
      currentRev: c.currentRev,
      everDeployed: c.everDeployed,
      builtIn: c.builtIn,
      poolSize: c.definition.poolSize,
      sqlGenerator: c.definition.sqlGenerator,
      decisionCount: decisions.length,
      unresolvedCount: Object.values(statuses).filter((s) => s.status !== 'confirmed').length,
      lastError: c.lastError,
      updatedAt: c.updatedAt,
    };
  }

  toDto(c: ProcessCaseRecord, staleness: StalenessInputs = {}): ProcessCase {
    return {
      ...this.summary(c),
      caseUid: c.caseUid,
      definition: c.definition,
      nodeLogic: c.logic,
      drafts: c.drafts,
      nodeStatus: nodeStatuses(c.definition, c.logic, c.drafts, staleness),
      validation: validateDefinition(c.definition, { takenItemNames: this.takenNames(c.id), workflowEnabled: this.workflowEnabled }),
      // The class the production item runs: the deployed name's until a rename is deployed.
      className: processClassNames(c.id, this.deployedIdentity(c)?.itemName ?? c.definition.itemName).className,
      ...this.versionsOf(c),
    };
  }

  /** The deployed versions, and which one (if any) the draft is identical to. */
  private versionsOf(c: ProcessCaseRecord): Pick<ProcessCase, 'versions' | 'draftVersion'> {
    const revisions = this.repo.listRevisions(c.id);
    const shape = canonical(deployedShape(c.definition));
    const logic = canonical(deployedLogic(c.logic));
    const same = revisions
      .filter((r) => canonical(deployedShape(r.definition)) === shape && canonical(deployedLogic(r.logic)) === logic)
      .map((r) => r.rev);
    return {
      versions: [...revisions]
        .sort((a, b) => b.rev - a.rev)
        .map((r) => ({ rev: r.rev, deployedAt: r.deployedAt, poolSize: r.poolSize, current: r.rev === c.currentRev })),
      // Prefer the running version when several are identical.
      draftVersion: c.currentRev !== null && same.includes(c.currentRev) ? c.currentRev : same.length ? Math.max(...same) : null,
    };
  }

  /**
   * Load a deployed version into the editor: its tree and its confirmed SQL become
   * the draft (unconfirmed drafts are dropped). SCO keeps running its current
   * version until the next Update deploys this as a new one. Node ids are never
   * reused, so the id counter only moves forward.
   */
  restoreVersion(id: string, rev: number, expectedUpdatedAt?: string): ProcessCase {
    const c = this.editable(id);
    if (c.state === 'deploying') throw new ConflictError('A deploy is in progress; switch versions once it has finished.');
    const r = this.repo.getRevision(id, rev);
    if (!r) throw new NotFoundError(`${c.definition.itemName} has no version v${rev}.`);
    const definition: ProcessDefinition = {
      ...r.definition,
      itemName: c.definition.itemName,
      binding: c.definition.binding,
      nextNodeSeq: Math.max(c.definition.nextNodeSeq, r.definition.nextNodeSeq),
    };
    this.repo.saveDefinition(id, definition, expectedUpdatedAt);
    return this.toDto(this.repo.setLogic(id, r.logic, {}));
  }

  /** Item names used by OTHER live Workbench cases: their drafts' and the names SCO runs them under. */
  takenNames(exceptId?: string): Set<string> {
    const others = this.repo.list().filter((c) => c.id !== exceptId);
    return new Set(others.flatMap((c) => [c.definition.itemName, ...(this.deployedIdentity(c) ? [this.deployedIdentity(c)!.itemName] : [])]));
  }

  // ── CRUD ─────────────────────────────────────────────────────────

  /** bindingType: the processes for issues about that type; with `deployed`, the deployed version's type (what SCO runs). */
  list(filter: { bindingType?: string; deployed?: boolean } = {}): ProcessSummary[] {
    const fits = (type: string | undefined) => !filter.bindingType || type === filter.bindingType;
    const typeOf = (c: ProcessCaseRecord) => (filter.deployed ? this.deployedIdentity(c)?.impactedObjectType : c.definition.binding?.impactedObjectType);
    return this.repo
      .list()
      .filter((c) => fits(typeOf(c)))
      .filter((c) => !filter.deployed || (c.currentRev !== null && c.state !== 'deleted'))
      .map((c) => this.summary(c));
  }

  get(id: string): ProcessCase {
    return this.toDto(this.repo.require(id));
  }

  /**
   * A case whose design may change: the shipped sample is read-only (like SCO's
   * built-in cubes) — its copy, made with Duplicate, is the one to change. Testing,
   * deploying and running it stay allowed; they leave its design as it is.
   */
  editable(id: string): ProcessCaseRecord {
    const c = this.record(id);
    if (c.builtIn) throw new ReadOnlyError(builtInMessage(c.definition.itemName));
    return c;
  }

  record(id: string): ProcessCaseRecord {
    const c = this.repo.require(id);
    if (c.state === 'deleted') throw new NotFoundError(`Business process ${id} was deleted.`);
    return c;
  }

  parseInput(raw: unknown): DefinitionInput {
    const r = definitionInputSchema.safeParse(raw);
    if (!r.success) {
      const first = r.error.issues[0];
      throw new ValidationError(`Invalid process definition${first ? ` at ${first.path.join('.') || 'root'}: ${first.message}` : ''}.`, {
        details: { issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
      });
    }
    // Every saved edge says whether it is the fallback, so a category named "Other" is never taken for one
    // (a client that predates the setting is read the old way once).
    const migrated = withLegacyFallbacks(r.data);
    return { ...migrated, edges: migrated.edges.map((e) => ({ ...e, fallback: e.fallback === true })) };
  }

  /** `builtIn`: only the shipped sample (createSample). */
  create(raw: unknown, opts: { builtIn?: boolean } = {}): ProcessCase {
    const input = this.parseInput(raw);
    if (this.takenNames().has(input.itemName)) {
      throw new ConflictError(`Another business process is already named "${input.itemName}".`);
    }
    const { updatedAt: _u, ...rest } = input;
    const c = this.repo.create({ ...rest, ...withStart(rest) }, opts);
    return this.toDto(c);
  }

  /**
   * Create the sample business process (sample-process.ts) with every decision
   * confirmed, optionally under another production item name. Refused while a
   * live process already has the name.
   */
  createSample(itemName?: string): ProcessCase {
    const created = this.create({ ...sampleDefinitionInput(), ...(itemName ? { itemName } : {}) }, { builtIn: true });
    const c = this.record(created.id);
    return this.toDto(this.repo.setLogic(c.id, sampleLogic(c.definition)));
  }

  /**
   * One of the intro's example decision trees (example-processes.ts), as a read-only built-in:
   * the one already here under its name, else created (no SQL yet).
   */
  openExample(key: ExampleKey): ProcessCase {
    const def = EXAMPLE_PROCESSES[key]();
    const existing = this.repo.findByItemName(def.itemName);
    if (existing) return this.toDto(existing);
    const created = this.create(def, { builtIn: true });
    const c = this.record(created.id);
    return this.toDto(this.repo.setLogic(c.id, exampleLogic(key, c.definition)));
  }

  /**
   * On start: bring the shipped built-ins up to date. The sample takes its new name
   * (ExampleLateSupplyShipment) — only the Workbench's copy: SCO runs what it runs until the
   * next Update, which deploys the rename. An example never deployed gets the current tree
   * and tested SQL (EXAMPLES_VERSION); one that was deployed is left as it is.
   */
  refreshBuiltIns(): string[] {
    const changed: string[] = [];
    const legacy = this.repo.findByItemName(LEGACY_SAMPLE_ITEM_NAME);
    if (legacy?.builtIn && !this.takenNames(legacy.id).has(SAMPLE_ITEM_NAME)) {
      this.repo.saveDefinition(legacy.id, { ...legacy.definition, itemName: SAMPLE_ITEM_NAME });
      changed.push(`${LEGACY_SAMPLE_ITEM_NAME} → ${SAMPLE_ITEM_NAME}`);
    }
    if (this.repo.getMeta(EXAMPLES_VERSION_KEY) === String(EXAMPLES_VERSION)) return changed;
    for (const key of EXAMPLE_KEYS) {
      const want = EXAMPLE_PROCESSES[key]();
      const c = this.repo.findByItemName(want.itemName);
      if (!c?.builtIn || c.everDeployed) continue;
      const saved = this.repo.saveDefinition(c.id, { ...c.definition, ...this.parseInput(want), id: c.id, caseUid: c.caseUid, updatedAt: c.updatedAt });
      this.repo.setLogic(c.id, exampleLogic(key, saved.definition), {});
      changed.push(want.itemName);
    }
    this.repo.setMeta(EXAMPLES_VERSION_KEY, String(EXAMPLES_VERSION));
    return changed;
  }

  /**
   * Add the intro's examples to the list, once each (also on a Workbench that has run before):
   * one the user deletes stays deleted, though its intro link brings it back.
   */
  seedExamplesOnce(): ProcessCase[] {
    const added: ProcessCase[] = [];
    for (const key of EXAMPLE_KEYS) {
      if (this.repo.getMeta(exampleSeededKey(key)) !== null) continue;
      const name = EXAMPLE_PROCESSES[key]().itemName;
      if (!this.takenNames().has(name)) added.push(this.openExample(key));
      this.repo.setMeta(exampleSeededKey(key), new Date().toISOString());
    }
    return added;
  }

  /**
   * First start only: give a new Workbench the sample to explore. Recorded in
   * app_meta, so a user who deletes it does not get it back on the next start.
   */
  seedSampleOnce(): ProcessCase | null {
    if (this.repo.getMeta(SAMPLE_SEEDED_KEY) !== null) return null;
    const sample = this.takenNames().has(SAMPLE_ITEM_NAME) ? null : this.createSample();
    this.repo.setMeta(SAMPLE_SEEDED_KEY, new Date().toISOString());
    return sample;
  }

  /**
   * Save the canvas. The name and the impacted object type may change even once
   * deployed: nothing in SCO changes until the next deploy, whose plan lists the
   * KPIs and issues that depend on them and asks whether to update those
   * (dependencies.ts). A changed type sends every decision back to resolution.
   */
  update(id: string, raw: unknown): ProcessCase {
    const current = this.editable(id);
    const input = this.parseInput(raw);
    if (input.itemName !== current.definition.itemName && this.takenNames(id).has(input.itemName)) {
      throw new ConflictError(`Another business process is already named "${input.itemName}".`);
    }
    if (input.nextNodeSeq < current.definition.nextNodeSeq) {
      throw new ValidationError('Node ids are never reused: nextNodeSeq cannot go backwards.');
    }
    const { updatedAt, ...rest } = input;
    const def: ProcessDefinition = { ...current.definition, ...rest, id, caseUid: current.caseUid, updatedAt: current.updatedAt };
    const saved = this.repo.saveDefinition(id, def, updatedAt);
    // Logic and drafts of nodes that no longer exist are dropped.
    const ids = new Set(saved.definition.nodes.map((n) => n.id));
    const keep = (m: NodeLogicMap) => Object.fromEntries(Object.entries(m).filter(([k]) => ids.has(k)));
    const pruned = this.repo.setLogic(id, keep(saved.logic), keep(saved.drafts));
    return this.toDto(pruned);
  }

  duplicate(id: string, itemName: string): ProcessCase {
    const src = this.record(id);
    if (this.takenNames().has(itemName)) throw new ConflictError(`Another business process is already named "${itemName}".`);
    const { id: _i, caseUid: _c, updatedAt: _u, ...def } = src.definition;
    const created = this.repo.create({ ...def, itemName });
    // Confirmed logic carries over; its hashes depend only on text/kind/binding/edges, so it stays confirmed.
    const copied = this.repo.setLogic(created.id, src.logic, {});
    return this.toDto(copied);
  }

  /**
   * Validate a canvas that may still be incomplete (no name yet, no type): the
   * structural validator reports those as issues, so the live badges keep working
   * instead of the request failing.
   */
  validate(raw: unknown, exceptId?: string): ReturnType<typeof validateDefinition> {
    const relaxed = definitionInputSchema.extend({
      itemName: z.string().max(200),
      binding: z.object({ impactedObjectType: z.string().max(200), kpiName: z.string().max(128).optional() }),
      poolSize: z.number(),
    });
    const r = relaxed.safeParse(raw);
    if (!r.success) {
      return {
        ok: false,
        issues: r.error.issues.map((i) => ({ severity: 'error' as const, code: 'SCHEMA', message: `${i.path.join('.') || 'definition'}: ${i.message}` })),
        answerTypes: {},
        edgeMeaning: {},
      };
    }
    const def: ProcessDefinition = { ...r.data, id: exceptId ?? '0', caseUid: '', updatedAt: r.data.updatedAt ?? '' };
    return validateDefinition(def, { takenItemNames: this.takenNames(exceptId), workflowEnabled: this.workflowEnabled });
  }

  // ── Catalog ──────────────────────────────────────────────────────

  async objectTypes(): Promise<{ name: string; className: string; table: string }[]> {
    const rows = await this.deps.iris.atelier.query<{ Name: string; SqlTableName: string }>(
      "SELECT Name, SqlTableName FROM %Dictionary.CompiledClass WHERE Name %STARTSWITH 'SC.Data.' AND ClassType = 'persistent' AND Abstract = 0 ORDER BY Name",
    );
    return rows
      .map((r) => ({ name: r.Name.slice('SC.Data.'.length), className: r.Name, table: `SC_Data.${r.SqlTableName}` }))
      .filter((t) => /^[A-Za-z][A-Za-z0-9]*$/.test(t.name) && t.name !== 'Issue');
  }

  properties(type: string): ReturnType<typeof boundProperties> {
    return boundProperties(this.deps.iris.atelier, type);
  }

  async records(type: string, search: string, limit: number): Promise<{ records: RecordOption[]; defaultRecord: string | null }> {
    const q = this.deps.iris.atelier;
    const [records, def] = await Promise.all([listRecords(q, type, search, limit), defaultRecord(q, type)]);
    return { records, defaultRecord: def };
  }

  // ── Design time: generate, preview, confirm ──────────────────────

  /** SCO's current local time ("YYYY-MM-DD HH:MM:SS"), the default As-of of a preview. */
  scoNow(): Promise<string> {
    return this.runner.now();
  }

  generatorFor(def: ProcessDefinition): SqlGenerator {
    if (def.sqlGenerator === 'assistant') {
      if (!this.deps.assistantGenerator) {
        throw new ValidationError('SQL generation with the SCO AI Assistant is not available in this Workbench build; use stage-1 SQL (fixtures or Edit SQL).');
      }
      return this.deps.assistantGenerator();
    }
    return new MockSqlGenerator();
  }

  async pipelineContext(c: ProcessCaseRecord): Promise<PipelineContext> {
    const q = this.deps.iris.atelier;
    const bound = await resolveBoundType(q, c.definition.binding.impactedObjectType);
    const [props, issueProps] = await Promise.all([boundProperties(q, bound.type), issueProperties(q)]);
    const fields = new Set(props.map((p) => p.name));
    const issueFields = new Set(issueProps.map((p) => p.name));
    return {
      def: c.definition,
      logic: c.logic,
      runner: this.runner,
      bound,
      fields,
      issueFields,
      generator: this.generatorFor(c.definition),
      // Sent with every SCO AI Assistant request: its own schema context leaves out empty tables and columns.
      schemaContext: (req) => buildSchemaContext(q, req),
    };
  }

  /**
   * The preview record and time, and why (PreviewTargetInfo):
   *   record — the caller's (it must exist); else the record this node was last
   *   previewed on (`stored`, when still there); else the impacted record of the
   *   newest issue of the type; else the first record by uid; else — the table is
   *   empty — a stand-in (stand-ins.ts), so the SQL can still be written and checked;
   *   time — the caller's; else the stored one (re-confirming); else SCO's now.
   */
  async previewTarget(
    c: ProcessCaseRecord,
    record?: string,
    asOf?: string,
    stored?: { record?: string; asOf?: string },
  ): Promise<{ record: string; asOf: string; info: PreviewTargetInfo }> {
    const q = this.deps.iris.atelier;
    const type = c.definition.binding.impactedObjectType;
    const bound = await resolveBoundType(q, type);
    const exists = async (uid: string) => {
      const found = await q.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${bound.table} WHERE uid = ?`, [uid]);
      return Number(found[0]?.n) > 0;
    };
    const typed = record?.trim();
    const last = stored?.record?.trim();
    let r: string;
    let source: PreviewTargetInfo['recordSource'];
    let issueUid: string | undefined;
    if (typed && !isStandInRecord(typed)) {
      if (!(await exists(typed))) throw new ValidationError(`There is no ${type} with uid ${typed}; pick one from the list.`);
      r = typed;
      source = 'chosen';
    } else if (last && !isStandInRecord(last) && (await exists(last))) {
      r = last;
      source = 'last-preview';
    } else {
      const choice = await defaultRecordChoice(q, type);
      r = choice?.uid ?? standInRecord(type);
      source = choice?.source ?? 'stand-in';
      issueUid = choice?.issueUid;
    }
    const asOfSource: PreviewTargetInfo['asOfSource'] = asOf?.trim() ? 'chosen' : stored?.asOf?.trim() ? 'last-preview' : 'sco-now';
    const when = asOf?.trim() ? normalizeAsOf(asOf) : stored?.asOf?.trim() ? normalizeAsOf(stored.asOf) : await this.runner.now();
    const testIssue = issueUid ? issueUid.startsWith(`${TEST_ISSUE_PREFIX}-`) : undefined;
    const info: PreviewTargetInfo = {
      recordSource: source,
      ...(issueUid ? { issueUid, testIssue } : {}),
      asOfSource,
      note: describeTarget(type, r, source, when, asOfSource, issueUid, testIssue),
    };
    return { record: r, asOf: when, info };
  }

  async generate(id: string, nodeId: string, body: GenerateRequestBody): Promise<GenerateResult> {
    const c = this.record(id);
    const report = validateDefinition(c.definition, { workflowEnabled: this.workflowEnabled });
    const nodeProblems = report.issues.filter((i) => i.severity === 'error' && (i.nodeId === nodeId || !i.nodeId));
    if (nodeProblems.length) {
      return { ok: false, nodeId, attempts: [], error: `Fix the tree first: ${nodeProblems.map((p) => p.message).join(' ')}`, reason: 'invalid-tree' };
    }
    const previous = c.drafts[nodeId] ?? c.logic[nodeId];
    if (c.builtIn) throw new ReadOnlyError(builtInMessage(c.definition.itemName));
    const target = await this.previewTarget(c, body.record, body.asOf, { record: previous?.preview?.record });
    const ctx = await this.pipelineContext(c);
    const generated = await generateNodeLogic(ctx, nodeId, { ...body, interpretation: interpretationFor(body, previous) }, target.record, target.asOf);
    const result: GenerateResult = generated.preview ? { ...generated, preview: { ...generated.preview, target: target.info } } : generated;
    if (result.ok && result.draft) {
      // Generation can take minutes: merge into the drafts as they are NOW, so a
      // draft saved for another node meanwhile is not lost.
      const now = this.record(id);
      if (now.definition.nodes.some((n) => n.id === nodeId)) this.repo.setDrafts(id, { ...now.drafts, [nodeId]: result.draft });
    }
    return result;
  }

  /**
   * Preview a node's SQL. `answers`: try other SQL for the answer (one per clause
   * of a compound If) on the same record and time; nothing is stored, and the
   * result says it was a trial.
   */
  async preview(id: string, nodeId: string, opts: { record?: string; asOf?: string; useDraft?: boolean; answers?: string[] }): Promise<PreviewResult> {
    const c = this.record(id);
    const stored = opts.useDraft ? (c.drafts[nodeId] ?? c.logic[nodeId]) : (c.logic[nodeId] ?? c.drafts[nodeId]);
    if (!stored) throw new NotFoundError(`${nodeId} has no SQL yet; generate it first.`);
    const logic = opts.answers ? withTrialAnswers(stored, opts.answers) : stored;
    const target = await this.previewTarget(c, opts.record, opts.asOf, { record: stored.preview?.record });
    const ctx = await this.pipelineContext(c);
    return { ...(await previewNode(ctx, logic, target.record, target.asOf)), target: target.info, ...(opts.answers ? { trial: true as const } : {}) };
  }

  /**
   * Confirm a node's draft (sco_save_node_logic, design §15.2): the SQL is
   * re-validated, every `?` has a parameter, parameters come from ancestors with
   * usable types, the answer type fits the node, labels equal the edges, the
   * variable is valid and unique, a preview exists, and every flag is accepted.
   */
  async confirm(
    id: string,
    nodeId: string,
    opts: {
      variableName?: string;
      interpretation?: string;
      label?: string;
      acceptFlags?: string[];
      decisionSummary?: string;
      /** The editor's Test: record this run (on that record and time) as the node's preview, not the one from generation. */
      testedOn?: { record?: string; asOf?: string };
    } = {},
  ): Promise<ProcessCase> {
    const c = this.record(id);
    const stored = c.drafts[nodeId];
    // No draft: a tested node that needs testing again (Re-test). It is run again —
    // on the record and time given, else the one it was tested on at SCO's now — and
    // that run becomes its test. Its answer is NOT compared with the old one: the
    // data changes over time, so a different answer on the same record can be right;
    // the user judges the result the editor shows.
    // A draft never run (SQL edited by hand) is run the same way: on the record given, else its
    // default record, at SCO's now.
    const base = stored ?? this.retestable(c, nodeId);
    const testedOn = opts.testedOn ?? (stored?.preview ? undefined : {});
    const draft = testedOn ? await this.retest(c, base, testedOn) : base;
    if (!draft.preview) throw new ValidationError(`Preview ${nodeId} on a record before confirming it.`);
    const accept = new Set(opts.acceptFlags ?? []);
    const flags = (draft.flags ?? []).map((f) => (accept.has(f.code) && f.code !== 'VERY_SLOW' ? { ...f, acceptedAt: new Date().toISOString() } : f));
    const blocking = flags.filter((f) => ((f.code === 'FIXED_DATE' || f.code === 'NO_DATA') && !f.acceptedAt) || f.code === 'VERY_SLOW');
    if (blocking.length) {
      throw new ValidationError(`${nodeId} cannot be confirmed yet: ${blocking.map((f) => f.detail).join(' ')}`, { details: { flags: blocking } });
    }
    const now = new Date().toISOString();
    const logic: NodeLogic = {
      ...draft,
      ...(opts.variableName ? { variableName: opts.variableName } : {}),
      ...(opts.interpretation !== undefined ? { interpretation: opts.interpretation } : {}),
      ...(opts.label ? { label: opts.label } : {}),
      ...(opts.decisionSummary ? { decisionSummary: normalizeDecisionSummary(opts.decisionSummary) } : {}),
      ...(flags.length ? { flags } : {}),
      logicHash: computeLogicHash(c.definition, nodeId),
      pathHash: computePathHash(c.definition, c.logic, nodeId),
      confirmedAt: now,
    };
    assertSqlStillValid(logic);
    await this.assertFieldMarkers(c, logic);
    return this.commitNode(c, logic);
  }

  /**
   * Run a draft on the record and time the user tested it on and make that its
   * preview; the flags that depend on a run (timing, no data) are recomputed from it.
   */
  private async retest(c: ProcessCaseRecord, draft: NodeLogic, on: { record?: string; asOf?: string }): Promise<NodeLogic> {
    const target = await this.previewTarget(c, on.record, on.asOf, { record: draft.preview?.record });
    const ctx = await this.pipelineContext(c);
    const p = await previewNode(ctx, draft, target.record, target.asOf);
    if (p.answer.error) throw new ValidationError(`${draft.nodeId}'s SQL does not run on ${target.record}: ${p.answer.error}`);
    const kept = (draft.flags ?? []).filter((f) => !RUN_FLAG_CODES.has(f.code));
    const flags = [...kept, ...runFlags(draft.nodeId, ctx.bound.type, p.answer.ms, !!p.noData)];
    return {
      ...draft,
      flags,
      preview: {
        record: target.record,
        asOf: target.asOf,
        value: p.value,
        edge: p.edge?.label ?? p.outcome,
        ms: p.answer.ms,
        at: new Date().toISOString(),
        ...(p.noData ? { noData: true } : {}),
      },
    };
  }

  /**
   * Store one node's confirmed logic into the record as it is NOW (design-time
   * calls await SCO, so another request may have written meanwhile): only this
   * node's logic and draft change. If its wording, its branches or the decisions
   * above it changed in between, what was checked no longer holds: 409.
   */
  private commitNode(before: ProcessCaseRecord, logic: NodeLogic): ProcessCase {
    const nodeId = logic.nodeId;
    const now = this.record(before.id);
    const moved =
      !now.definition.nodes.some((n) => n.id === nodeId) ||
      computeLogicHash(now.definition, nodeId) !== logic.logicHash ||
      computePathHash(now.definition, now.logic, nodeId) !== logic.pathHash;
    if (moved) {
      throw new ConflictError(`The process changed while ${nodeId} was being confirmed; review ${nodeId} and confirm it again.`);
    }
    const all = { ...now.logic, [nodeId]: logic };
    const problems = validateLogic(now.definition, all, logic).filter((p) => p.severity === 'error');
    if (problems.length) throw new ValidationError(`${nodeId} cannot be confirmed: ${problems.map((p) => p.message).join(' ')}`, { details: { problems } });
    const { [nodeId]: _confirmed, ...drafts } = now.drafts;
    return this.toDto(this.repo.setLogic(before.id, all, drafts));
  }

  /** `:impacted_<field>` and `:issue_<field>` must name real properties — the run time reads them with $property. */
  private async assertFieldMarkers(c: ProcessCaseRecord, logic: NodeLogic): Promise<void> {
    const refs = logicQueries(logic)
      .flatMap((q) => markersIn(q.sql))
      .map(parseMarker)
      .filter((r): r is { from: 'impacted' | 'issue'; field: string } => r !== null && r !== 'record' && (r.from === 'impacted' || r.from === 'issue'));
    if (!refs.length) return;
    const q = this.deps.iris.atelier;
    const type = c.definition.binding.impactedObjectType;
    const [impacted, issue] = await Promise.all([
      refs.some((r) => r.from === 'impacted') ? boundProperties(q, type) : Promise.resolve([]),
      refs.some((r) => r.from === 'issue') ? issueProperties(q) : Promise.resolve([]),
    ]);
    const known = { impacted: new Set(impacted.map((p) => p.name)), issue: new Set(issue.map((p) => p.name)) };
    const unknown = refs.filter((r) => !known[r.from].has(r.field));
    if (unknown.length) {
      const names = [...new Set(unknown.map((r) => `:${r.from}_${r.field}`))];
      throw new ValidationError(
        `${logic.nodeId} uses ${names.join(', ')}, which ${names.length === 1 ? 'is not a field' : 'are not fields'} of ${unknown[0]!.from === 'issue' ? 'the issue' : `the ${type}`}.`,
      );
    }
  }

  /** The tested logic of a node that may be tested again: not one whose SQL no longer fits (Needs new SQL). */
  private retestable(c: ProcessCaseRecord, nodeId: string): NodeLogic {
    const l = c.logic[nodeId];
    if (!l) throw new NotFoundError(`${nodeId} has no SQL yet; generate and test it first.`);
    const status = nodeStatuses(c.definition, c.logic, c.drafts)[nodeId];
    if (status?.status === 're-resolve') {
      throw new ValidationError(`${nodeId} needs new SQL (${status.reason ?? 'its wording changed'}): work it out again with the Workbench Bot.`);
    }
    return l;
  }

  /**
   * Set (or, with null, reset) the evidence SQL of a node — its draft when it has
   * one, else its confirmed logic. Evidence never decides a branch, so the node
   * stays confirmed; but it runs in every analysis, so it is checked like any
   * frozen SQL: one read-only SELECT on the allowed schemas, only parameters the
   * node may use, real fields, and it must prepare in SCO.
   */
  async setEvidence(id: string, nodeId: string, sql: string | null): Promise<ProcessCase> {
    const c = this.editable(id);
    const inDraft = !!c.drafts[nodeId];
    const l = c.drafts[nodeId] ?? c.logic[nodeId];
    if (!l) throw new NotFoundError(`${nodeId} has no SQL yet; generate it first.`);
    let next: NodeLogic;
    if (sql === null) {
      if (!l.evidenceEdited) return this.toDto(c);
      // The rows summary described the edited rows query; the derived one is explained by the editor.
      const { evidenceEdited: _e, evidenceDerived, rowsSummary: _rs, ...rest } = l;
      next = { ...rest, ...(evidenceDerived ? { evidence: evidenceDerived } : {}) };
      if (!evidenceDerived) delete (next as Partial<NodeLogic>).evidence;
    } else {
      const text = normalizeSql(sql);
      if (!text) throw new ValidationError('The evidence SQL is empty; reset it to go back to the derived one.');
      const { rowsSummary: _rs, ...current } = l;
      next = { ...current, evidence: text, evidenceEdited: true, ...(l.evidenceEdited ? {} : l.evidence ? { evidenceDerived: l.evidence } : {}) };
      try {
        analyzeStatement(text, undefined, { derived: true });
        checkMarkers(text, false);
        renderFrozen(text);
      } catch (err) {
        if (err instanceof SqlCheckError) throw new ValidationError(`The evidence SQL: ${err.message}`);
        throw err;
      }
      // Only problems the edit introduces (a parameter from a node that is not above it, …).
      const before = new Set(validateLogic(c.definition, { ...c.logic, [nodeId]: l }, l).map((p) => p.message));
      const misfits = validateLogic(c.definition, { ...c.logic, [nodeId]: next }, next).filter((p) => p.severity === 'error' && !before.has(p.message));
      if (misfits.length) throw new ValidationError(misfits.map((p) => p.message).join(' '));
      await this.assertFieldMarkers(c, next);
      const prep = await this.runner.prepareError(renderFrozen(text).sql);
      if (prep) throw new ValidationError(`The evidence SQL does not prepare in SCO: ${prep}`);
    }
    const now = this.record(id);
    if (inDraft) return this.toDto(this.repo.setDrafts(id, { ...now.drafts, [nodeId]: next }));
    return this.toDto(this.repo.setLogic(id, { ...now.logic, [nodeId]: next }));
  }

  /** Rename a result variable or change a node's label — no AI, only a regenerate (§12.3). */
  patchLogic(id: string, nodeId: string, patch: { variableName?: string; label?: string }): ProcessCase {
    const c = this.editable(id);
    const l = c.logic[nodeId];
    if (!l) throw new NotFoundError(`${nodeId} has no confirmed logic.`);
    const change = { ...(patch.variableName ? { variableName: patch.variableName } : {}), ...(patch.label !== undefined ? { label: patch.label } : {}) };
    const next: NodeLogic = { ...l, ...change };
    const problems = validateLogic(c.definition, { ...c.logic, [nodeId]: next }, next).filter((p) => p.code.startsWith('VARIABLE'));
    if (problems.length) throw new ValidationError(problems.map((p) => p.message).join(' '));
    // A draft waiting for its test gets the same name, or the test would bring the old one back.
    const draft = c.drafts[nodeId];
    const drafts = draft ? { ...c.drafts, [nodeId]: { ...draft, ...change } } : c.drafts;
    return this.toDto(this.repo.setLogic(id, { ...c.logic, [nodeId]: next }, drafts));
  }

  /**
   * Store the plain-words "how the answer is decided" the Workbench AI wrote for a
   * node (sco_set_decision_summary): on its draft when it has one — what the user is
   * reviewing — else on its confirmed logic. Display only: nothing else changes.
   */
  setDecisionSummary(id: string, nodeId: string, text: string): ProcessCase {
    return this.setSummaries(id, nodeId, { decision: text });
  }

  /**
   * The plain-words summaries the Workbench AI wrote for a node's SQL (display only):
   * how its answer is decided, what its rows query shows, which record each named
   * output picks. On its draft when it has one, else its confirmed logic.
   */
  setSummaries(id: string, nodeId: string, s: { decision?: string; rows?: string; outputs?: Record<string, string> }): ProcessCase {
    const c = this.editable(id);
    const base = c.drafts[nodeId] ?? c.logic[nodeId];
    if (!base) throw new NotFoundError(`${nodeId} has no SQL yet; generate it first.`);
    const unknown = Object.keys(s.outputs ?? {}).filter((n) => !(base.outputs ?? []).some((o) => o.name === n));
    if (unknown.length) throw new ValidationError(`${nodeId} has no output named ${unknown.join(', ')}.`);
    const next: NodeLogic = {
      ...base,
      ...(s.decision !== undefined ? { decisionSummary: normalizeDecisionSummary(s.decision) } : {}),
      ...(s.rows !== undefined ? { rowsSummary: normalizeSummary(s.rows, DECISION_SUMMARY_MAX) } : {}),
      ...(s.outputs && base.outputs
        ? { outputs: base.outputs.map((o) => (s.outputs![o.name] !== undefined ? { ...o, summary: normalizeSummary(s.outputs![o.name]!, OUTPUT_SUMMARY_MAX) } : o)) }
        : {}),
    };
    if (c.drafts[nodeId]) return this.toDto(this.repo.setDrafts(id, { ...c.drafts, [nodeId]: next }));
    return this.toDto(this.repo.setLogic(id, { ...c.logic, [nodeId]: next }));
  }

  /**
   * Edit (answers) or reset (null) the SQL used by this decision — its answer, or one
   * per clause of a compound If. The edit is checked like stored SQL and becomes the
   * node's draft, so it must be tested again; the generated answers are kept for
   * Reset. Resetting back to what is already tested drops the draft.
   */
  setAnswers(id: string, nodeId: string, answers: string[] | null): ProcessCase {
    const c = this.editable(id);
    const base = c.drafts[nodeId] ?? c.logic[nodeId];
    if (!base) throw new NotFoundError(`${nodeId} has no SQL yet; generate it first.`);
    const derived = base.answersDerived ?? answersOf(base);
    const { answersEdited: _e, answersDerived: _d, decisionSummary: _s, ...rest } = base;
    if (answers === null) {
      const restored = withTrialAnswers({ ...rest, nodeId }, derived);
      const tested = c.logic[nodeId];
      const { [nodeId]: _draft, ...others } = c.drafts;
      if (tested && !tested.answersEdited && answersOf(tested).join('\u0000') === derived.join('\u0000')) {
        return this.toDto(this.repo.setDrafts(id, others));
      }
      return this.toDto(this.repo.setDrafts(id, { ...others, [nodeId]: { ...restored, confirmedAt: '', preview: undefined } }));
    }
    const edited = withTrialAnswers({ ...rest, nodeId }, answers.map((a) => a.trim()));
    const draft: NodeLogic = {
      ...edited,
      answersEdited: true,
      answersDerived: derived,
      source: { by: 'manual', generatedAt: new Date().toISOString() },
      confirmedAt: '',
      // A new SQL needs a new test (Test records it).
      preview: undefined,
    };
    return this.toDto(this.repo.setDrafts(id, { ...c.drafts, [nodeId]: draft }));
  }

  clearLogic(id: string, nodeId: string): ProcessCase {
    const c = this.editable(id);
    const { [nodeId]: _l, ...logic } = c.logic;
    const { [nodeId]: _d, ...drafts } = c.drafts;
    return this.toDto(this.repo.setLogic(id, logic, drafts));
  }

  /** Add a derived named output to a confirmed set node (design §9.5). */
  addOutput(
    id: string,
    nodeId: string,
    output: { name: string; type: 'string' | 'number'; orderBy: { column: string; dir: 'asc' | 'desc' }[]; column?: string; summary?: string },
  ): ProcessCase {
    const c = this.editable(id);
    const l = c.logic[nodeId];
    if (!l) throw new NotFoundError(`${nodeId} has no confirmed logic.`);
    try {
      const { summary, ...spec } = output;
      const next = addNamedOutput(l, { ...spec, ...(summary ? { summary: normalizeSummary(summary, OUTPUT_SUMMARY_MAX) } : {}) });
      return this.toDto(this.repo.setLogic(id, { ...c.logic, [nodeId]: next }));
    } catch (err) {
      if (err instanceof SqlCheckError) throw new ValidationError(err.message);
      throw err;
    }
  }

  revision(id: string, rev: number): RevisionRecord {
    const r = this.repo.getRevision(id, rev);
    if (!r) throw new NotFoundError(`Business process ${id} has no revision ${rev}.`);
    return r;
  }
}

/** Where a preview's record and time came from, in words. */
export function describeTarget(
  type: string,
  record: string,
  source: PreviewTargetInfo['recordSource'],
  asOf: string,
  asOfSource: PreviewTargetInfo['asOfSource'],
  issueUid?: string,
  testIssue?: boolean,
): string {
  const where =
    source === 'chosen'
      ? `Ran on ${type} ${record}, the record you chose.`
      : source === 'last-preview'
        ? `Ran on ${type} ${record}, the record this decision was last tested on.`
        : source === 'newest-issue'
          ? `Ran on ${type} ${record}: the impacted record of issue ${issueUid ?? '(unknown)'}${testIssue ? ' (a Test-tab issue)' : ''}, the newest ${type} issue.`
          : source === 'first-record'
            ? `Ran on ${type} ${record}: the first ${type} by uid, because there is no ${type} issue yet.`
            : `Ran on the stand-in ${record}: ${type} has no records in SCO yet.`;
  const why = asOfSource === 'chosen' ? 'the time you chose' : asOfSource === 'last-preview' ? 'the time it was last tested at' : "SCO's current time";
  const when = `Using ${asOf} as the reference time for this decision test: ${why}.`;
  return `${where} ${when}`;
}

/** The answer queries of a decision: one, or one per clause. */
function answersOf(l: NodeLogic): string[] {
  return l.query.shape === 'compound' ? l.query.clauses.map((c) => c.query.answer) : [l.query.answer];
}

export const DECISION_SUMMARY_MAX = 600;

export const OUTPUT_SUMMARY_MAX = 300;

/** One paragraph of plain text, at most DECISION_SUMMARY_MAX characters. */
export function normalizeDecisionSummary(text: string): string {
  return normalizeSummary(text, DECISION_SUMMARY_MAX);
}

/** One paragraph of plain text, at most `max` characters. */
export function normalizeSummary(text: string, max: number): string {
  // Shown as text: an HTML-escaped "&lt;500" would read literally.
  const one = decodeHtmlEntities(text).replace(/\s+/g, ' ').trim();
  if (!one) throw new ValidationError('The summary is empty.');
  if (one.length > max) throw new ValidationError(`Keep the summary to ${max} characters (it has ${one.length}).`);
  return one;
}

/** The installed system classes are older than this Workbench (or partly missing). */
function outdatedSystemClasses(installed: number | null): ValidationError {
  return new ValidationError(
    `This SCO has ${installed === null ? 'an incomplete set' : `version ${installed}`} of the SCO Workbench system classes, and this Workbench needs version ${SYSTEM_VERSION}. Open a business process's deploy plan and upgrade them first.`,
  );
}

/** Every query a confirmed logic carries must still pass §9.4 step 1 and render. */
function assertSqlStillValid(logic: NodeLogic): void {
  for (const q of logicQueries(logic)) {
    try {
      analyzeStatement(q.sql, undefined, { derived: true });
      checkMarkers(q.sql, q.allowRecord);
      if (!q.allowRecord) renderFrozen(q.sql);
    } catch (err) {
      if (err instanceof SqlCheckError) throw new ValidationError(`${logic.nodeId} ${q.what}: ${err.message}`);
      throw err;
    }
  }
}

/**
 * The interpretation a newly generated draft shows: the one given; else, for the
 * same question, the one it had; else the precise question itself — never empty.
 */
export function interpretationFor(body: Pick<GenerateRequestBody, 'question' | 'interpretation'>, previous: NodeLogic | undefined): string {
  const given = body.interpretation?.trim();
  if (given) return given;
  const kept = previous && previous.question.trim() === body.question.trim() ? previous.interpretation.trim() : '';
  return kept || body.question.trim();
}

/** Why the shipped sample refuses a change, and what to do instead. */
export function builtInMessage(itemName: string): string {
  return `${itemName} is a read-only built-in sample. Duplicate it to make your own version to change.`;
}

/** A new process always has its Start node. */
function withStart(def: Omit<DefinitionInput, 'updatedAt'>): Pick<ProcessDefinition, 'nodes' | 'nextNodeSeq'> {
  if (def.nodes.some((n) => n.kind === 'start')) return { nodes: def.nodes, nextNodeSeq: def.nextNodeSeq };
  const id = `n${def.nextNodeSeq}`;
  return { nodes: [{ id, kind: 'start', text: `Issue on ${def.binding.impactedObjectType}` }, ...def.nodes], nextNodeSeq: def.nextNodeSeq + 1 };
}

/**
 * "2026-10-15T09:30" / "2026-10-15 09:30:45" → "2026-10-15 09:30:00": a wall-clock
 * time in SCO's own time zone, exactly as the user typed it (it binds :run_now,
 * which a run sets from SCO's local clock). A time with a zone (Z, +02:00) is
 * refused: converting it would need SCO's offset, and guessing it shifted the
 * preview by hours.
 */
export function normalizeAsOf(raw: string): string {
  const text = raw.trim();
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text) && /[T ]\d{2}:\d{2}/.test(text)) {
    throw new ValidationError(`"${raw}" has a time zone; give the As-of time as SCO's local time (YYYY-MM-DD HH:MM), without one.`);
  }
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(text);
  if (!m) throw new ValidationError(`"${raw}" is not a date and time (use YYYY-MM-DD HH:MM).`);
  return `${m[1]} ${m[2]}:${m[3] ?? '00'}`;
}
