import { withLegacyFallbacks } from '../process/edge-labels.js';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { NodeLogicMap, ProcessDefinition } from '../process/process-definition.model.js';
import { ConflictError, NotFoundError } from '../iris/iris-error.js';

/** The persisted lifecycle state; "modified" is derived (deployed + draft differs from the revision). */
export type StoredProcessState = 'draft' | 'deploying' | 'deployed' | 'failed' | 'deleted';

export interface ProcessCaseRecord {
  id: string;
  caseUid: string;
  itemName: string;
  state: StoredProcessState;
  definition: ProcessDefinition;
  logic: NodeLogicMap;
  drafts: NodeLogicMap;
  currentRev: number | null;
  everDeployed: boolean;
  /** The shipped sample: read-only; duplicate it to make a version to change. */
  builtIn: boolean;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface RevisionRecord {
  caseId: string;
  rev: number;
  definition: ProcessDefinition;
  logic: NodeLogicMap;
  specJson: string;
  bplSource: string;
  sourceSha: string;
  systemVersion: number;
  poolSize: number;
  sqlGenerator: string;
  deployedAt: string;
}

export interface DeployLogEntry {
  caseId: string | null;
  deployId: string;
  op: string;
  status: string;
  detail: string;
  ms: number;
  at?: string;
}

interface CaseRow {
  id: number;
  case_uid: string;
  item_name: string;
  state: string;
  definition_json: string;
  logic_json: string;
  drafts_json: string;
  current_rev: number | null;
  ever_deployed: number;
  built_in: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface RevisionRow {
  case_id: number;
  rev: number;
  definition_json: string;
  logic_json: string;
  spec_json: string;
  bpl_source: string;
  source_sha: string;
  system_version: number;
  pool_size: number;
  sql_generator: string;
  deployed_at: string;
}

/**
 * A strictly increasing timestamp: updatedAt is the optimistic-concurrency token
 * between browser tabs, so two writes in the same millisecond must not share it.
 */
function nextStamp(previous?: string): string {
  const now = Date.now();
  const prev = previous ? Date.parse(previous) : NaN;
  return new Date(Number.isFinite(prev) && prev >= now ? prev + 1 : now).toISOString();
}

const CASE_COLUMNS =
  'id, case_uid, item_name, state, definition_json, logic_json, drafts_json, current_rev, ever_deployed, built_in, last_error, created_at, updated_at, deleted_at';

/**
 * Repository for no-code business-process cases, their deployed revisions and the
 * deploy log (SQLite). A dumb store: validation, staleness and the lifecycle live
 * in src/process. Reads return fresh objects; writes never mutate their inputs.
 */
export class ProcessCaseRepository {
  constructor(private readonly db: Database.Database) {}

  // ── Cases ────────────────────────────────────────────────────────

  /** Create a draft case. The id and caseUid are assigned here and written into the definition. */
  create(definition: Omit<ProcessDefinition, 'id' | 'caseUid' | 'updatedAt'>, opts: { builtIn?: boolean } = {}): ProcessCaseRecord {
    const now = new Date().toISOString();
    const caseUid = randomUUID();
    const tx = this.db.transaction(() => {
      const info = this.db
        .prepare(
          `INSERT INTO process_cases (case_uid, item_name, state, definition_json, logic_json, drafts_json, built_in, created_at, updated_at)
           VALUES (?, ?, 'draft', '{}', '{}', '{}', ?, ?, ?)`,
        )
        .run(caseUid, definition.itemName, opts.builtIn ? 1 : 0, now, now);
      const id = String(info.lastInsertRowid);
      const full: ProcessDefinition = { ...definition, id, caseUid, updatedAt: now };
      this.db.prepare('UPDATE process_cases SET definition_json = ? WHERE id = ?').run(JSON.stringify(full), Number(id));
      return id;
    });
    return this.require(tx());
  }

  get(id: string): ProcessCaseRecord | null {
    if (!/^[0-9]+$/.test(id)) return null;
    const row = this.db.prepare(`SELECT ${CASE_COLUMNS} FROM process_cases WHERE id = ?`).get(Number(id)) as CaseRow | undefined;
    return row ? rowToCase(row) : null;
  }

  require(id: string): ProcessCaseRecord {
    const c = this.get(id);
    if (!c) throw new NotFoundError(`No business process with id ${id}.`);
    return c;
  }

  /** Cases, newest first; deleted ones only when asked. */
  list(opts: { includeDeleted?: boolean } = {}): ProcessCaseRecord[] {
    const rows = this.db
      .prepare(`SELECT ${CASE_COLUMNS} FROM process_cases ${opts.includeDeleted ? '' : "WHERE state <> 'deleted'"} ORDER BY id DESC`)
      .all() as CaseRow[];
    return rows.map(rowToCase);
  }

  /** The live (not deleted) case using a production item name, if any. */
  findByItemName(itemName: string): ProcessCaseRecord | null {
    const row = this.db
      .prepare(`SELECT ${CASE_COLUMNS} FROM process_cases WHERE item_name = ? AND state <> 'deleted' ORDER BY id DESC`)
      .get(itemName) as CaseRow | undefined;
    return row ? rowToCase(row) : null;
  }

  /**
   * Replace the definition. `expectedUpdatedAt`, when given, must match the stored
   * value (optimistic concurrency between browser tabs); otherwise 409.
   */
  saveDefinition(id: string, definition: ProcessDefinition, expectedUpdatedAt?: string): ProcessCaseRecord {
    const current = this.require(id);
    if (expectedUpdatedAt && expectedUpdatedAt !== current.updatedAt) {
      throw new ConflictError('This process was changed somewhere else (another tab?). Reload it before saving.', {
        details: { updatedAt: current.updatedAt },
      });
    }
    const now = nextStamp(current.updatedAt);
    const full: ProcessDefinition = { ...definition, id, caseUid: current.caseUid, updatedAt: now };
    this.db
      .prepare('UPDATE process_cases SET definition_json = ?, item_name = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(full), full.itemName, now, Number(id));
    return this.require(id);
  }

  setLogic(id: string, logic: NodeLogicMap, drafts?: NodeLogicMap): ProcessCaseRecord {
    const now = nextStamp(this.get(id)?.updatedAt);
    if (drafts) {
      this.db
        .prepare('UPDATE process_cases SET logic_json = ?, drafts_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(logic), JSON.stringify(drafts), now, Number(id));
    } else {
      this.db.prepare('UPDATE process_cases SET logic_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(logic), now, Number(id));
    }
    this.touchDefinition(id, now);
    return this.require(id);
  }

  setDrafts(id: string, drafts: NodeLogicMap): ProcessCaseRecord {
    this.db.prepare('UPDATE process_cases SET drafts_json = ? WHERE id = ?').run(JSON.stringify(drafts), Number(id));
    return this.require(id);
  }

  /** Lifecycle state, plus whatever the transition records. */
  setState(
    id: string,
    state: StoredProcessState,
    extra: { currentRev?: number | null; lastError?: string | null; everDeployed?: boolean } = {},
  ): ProcessCaseRecord {
    const sets = ['state = @state'];
    const params: Record<string, unknown> = { state, id: Number(id) };
    if (extra.currentRev !== undefined) {
      sets.push('current_rev = @currentRev');
      params.currentRev = extra.currentRev;
    }
    if (extra.lastError !== undefined) {
      sets.push('last_error = @lastError');
      params.lastError = extra.lastError;
    }
    if (extra.everDeployed !== undefined) {
      sets.push('ever_deployed = @everDeployed');
      params.everDeployed = extra.everDeployed ? 1 : 0;
    }
    if (state === 'deleted') {
      sets.push('deleted_at = @deletedAt');
      params.deletedAt = new Date().toISOString();
    }
    this.db.prepare(`UPDATE process_cases SET ${sets.join(', ')} WHERE id = @id`).run(params);
    return this.require(id);
  }

  /** Remove a case that never reached SCO (no revisions). */
  deleteDraft(id: string): boolean {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM deploy_log WHERE case_id = ?').run(Number(id));
      return this.db.prepare('DELETE FROM process_cases WHERE id = ? AND ever_deployed = 0').run(Number(id)).changes > 0;
    });
    return tx();
  }

  /** Bump the definition's updatedAt so a stale tab cannot overwrite a logic change. */
  private touchDefinition(id: string, now: string): void {
    const c = this.get(id);
    if (!c) return;
    const full = { ...c.definition, updatedAt: now };
    this.db.prepare('UPDATE process_cases SET definition_json = ? WHERE id = ?').run(JSON.stringify(full), Number(id));
  }

  // ── Revisions ────────────────────────────────────────────────────

  addRevision(r: RevisionRecord): void {
    this.db
      .prepare(
        `INSERT INTO process_revisions
           (case_id, rev, definition_json, logic_json, spec_json, bpl_source, source_sha, system_version, pool_size, sql_generator, deployed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        Number(r.caseId),
        r.rev,
        JSON.stringify(r.definition),
        JSON.stringify(r.logic),
        r.specJson,
        r.bplSource,
        r.sourceSha,
        r.systemVersion,
        r.poolSize,
        r.sqlGenerator,
        r.deployedAt,
      );
  }

  /** A settings-only update records the new pool size on the revision SCO already runs. */
  updateRevisionPoolSize(caseId: string, rev: number, poolSize: number): void {
    this.db.prepare('UPDATE process_revisions SET pool_size = ? WHERE case_id = ? AND rev = ?').run(poolSize, Number(caseId), rev);
  }

  getRevision(caseId: string, rev: number): RevisionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM process_revisions WHERE case_id = ? AND rev = ?')
      .get(Number(caseId), rev) as RevisionRow | undefined;
    return row ? rowToRevision(row) : null;
  }

  listRevisions(caseId: string): RevisionRecord[] {
    const rows = this.db.prepare('SELECT * FROM process_revisions WHERE case_id = ? ORDER BY rev DESC').all(Number(caseId)) as RevisionRow[];
    return rows.map(rowToRevision);
  }

  latestRevisionNumber(caseId: string): number {
    const row = this.db.prepare('SELECT MAX(rev) AS rev FROM process_revisions WHERE case_id = ?').get(Number(caseId)) as { rev: number | null };
    return row?.rev ?? 0;
  }

  // ── Deploy log ───────────────────────────────────────────────────

  log(e: DeployLogEntry): void {
    this.db
      .prepare('INSERT INTO deploy_log (case_id, deploy_id, op, status, detail, ms, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(e.caseId === null ? null : Number(e.caseId), e.deployId, e.op, e.status, e.detail, Math.round(e.ms), e.at ?? new Date().toISOString());
  }

  deployLog(caseId: string, limit = 200): DeployLogEntry[] {
    const rows = this.db
      .prepare('SELECT case_id, deploy_id, op, status, detail, ms, at FROM deploy_log WHERE case_id = ? ORDER BY id DESC LIMIT ?')
      .all(Number(caseId), limit) as Array<{ case_id: number | null; deploy_id: string; op: string; status: string; detail: string; ms: number; at: string }>;
    return rows.map((r) => ({
      caseId: r.case_id === null ? null : String(r.case_id),
      deployId: r.deploy_id,
      op: r.op,
      status: r.status,
      detail: r.detail,
      ms: r.ms,
      at: r.at,
    }));
  }

  // ── System-class sources (upgrade rollback) ───────────────────────

  saveSystemSources(version: number, classes: ReadonlyArray<{ name: string; source: string }>): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO system_class_sources (version, class_name, source, installed_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(version, class_name) DO UPDATE SET source = excluded.source, installed_at = excluded.installed_at`,
    );
    const tx = this.db.transaction(() => {
      for (const c of classes) stmt.run(version, c.name, c.source, now);
    });
    tx();
  }

  systemSources(version: number): Array<{ name: string; source: string }> {
    const rows = this.db.prepare('SELECT class_name, source FROM system_class_sources WHERE version = ? ORDER BY rowid').all(version) as Array<{
      class_name: string;
      source: string;
    }>;
    return rows.map((r) => ({ name: r.class_name, source: r.source }));
  }

  /** A one-time fact about this database (app_meta), or null. */
  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }
}

function parse<T>(json: string, fallback: T): T {
  try {
    const v = JSON.parse(json) as T;
    return v && typeof v === 'object' ? v : fallback;
  } catch {
    return fallback;
  }
}

function rowToCase(row: CaseRow): ProcessCaseRecord {
  return {
    id: String(row.id),
    caseUid: row.case_uid,
    itemName: row.item_name,
    state: (row.state as StoredProcessState) ?? 'draft',
    // Stored before the fallback branch was a setting: read its old label word once.
    definition: withLegacyFallbacks(parse<ProcessDefinition>(row.definition_json, {} as ProcessDefinition)),
    logic: parse<NodeLogicMap>(row.logic_json, {}),
    drafts: parse<NodeLogicMap>(row.drafts_json, {}),
    currentRev: row.current_rev,
    everDeployed: row.ever_deployed === 1,
    builtIn: row.built_in === 1,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function rowToRevision(row: RevisionRow): RevisionRecord {
  return {
    caseId: String(row.case_id),
    rev: row.rev,
    definition: withLegacyFallbacks(parse<ProcessDefinition>(row.definition_json, {} as ProcessDefinition)),
    logic: parse<NodeLogicMap>(row.logic_json, {}),
    specJson: row.spec_json,
    bplSource: row.bpl_source,
    sourceSha: row.source_sha,
    systemVersion: row.system_version,
    poolSize: row.pool_size,
    sqlGenerator: row.sql_generator,
    deployedAt: row.deployed_at,
  };
}
