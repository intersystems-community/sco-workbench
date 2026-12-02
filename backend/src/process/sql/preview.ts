/**
 * The SQL preview (design §10.3): run a decision's frozen SQL on a record, "as
 * of" a time, and show the value, the branch it takes and the rows behind it.
 * Earlier results it depends on are computed by running the ancestors' frozen
 * SQL on the same record — deterministically, with no AI. Nothing is written.
 *
 * What the user previews is what runs: the SQL goes through the context class's
 * own Execute (runner.ts) with the same parameter rules, and values are mapped by
 * value-mapping.ts, the mirror of the run-time MapValue.
 */
import type { NodeLogic, NodeLogicMap, ProcessDefinition, SimpleQuery } from '../process-definition.model.js';
import type { PreviewOffPath, PreviewResult, QueryRun } from '../api-models.js';
import { buildTree, decisionAncestorsOf, isWorkflow, workflowOptionsOf, type ProcessTree } from '../process-tree.js';
import { decisionEdges } from '../process-validator.js';
import { selectEdge } from '../edge-labels.js';
import { evalCombineAsync, mapValue, parseCombine, triOf, type Tri } from '../value-mapping.js';
import { bindMarkers, markersIn, parseMarker } from './markers.js';
import { derivedEvidence, deriveSetCount } from './derive.js';
import { SqlCheckError } from './statement.js';
import { ISSUE_TABLE } from '../catalog.js';
import { isStandInRecord, standInValue } from './stand-ins.js';
import type { SqlRunner } from './runner.js';
import type { BoundType } from '../catalog.js';
import { nodeLabel } from '../spec-renderer.js';

export interface PreviewContext {
  def: ProcessDefinition;
  /** Confirmed logic of the other nodes (ancestors are always taken from here). */
  logic: NodeLogicMap;
  runner: SqlRunner;
  bound: BoundType;
  /** Field names of the bound type, to validate :impacted_<field> markers. */
  fields: ReadonlySet<string>;
  /** Field names of SC.Data.Issue, to validate :issue_<field> markers. */
  issueFields: ReadonlySet<string>;
}

/** Marker values for one record at one time, filled lazily. */
export class MarkerValues {
  private readonly values = new Map<string, string>();
  private readonly misses: string[] = [];
  private readonly noted: string[] = [];
  private readonly stand: { marker: string; value: string }[] = [];
  /** The issue :issue_<field> markers read from (looked up once; null = the record has none). */
  private issueId: Promise<string | null> | null = null;
  /** The bound table is empty: `record` is a stand-in and every value is one too (stand-ins.ts). */
  readonly noData: boolean;

  constructor(
    private readonly ctx: PreviewContext,
    readonly record: string,
    readonly asOf: string,
  ) {
    this.values.set('impacted_uid', record);
    this.values.set('run_now', asOf);
    this.noData = isStandInRecord(record);
    if (this.noData) this.stand.push({ marker: 'impacted_uid', value: record });
  }

  /** Bind a stand-in to an earlier decision's value or output (no-data previews only). */
  standIn(marker: string, kind: 'number' | 'string'): string {
    const known = this.values.get(marker);
    if (known !== undefined) return known;
    const value = standInValue(marker, kind, this.stand.length);
    this.values.set(marker, value);
    this.stand.push({ marker, value });
    return value;
  }

  /** The stand-ins this preview bound, in the order they were made. */
  get standIns(): { marker: string; value: string }[] {
    return [...this.stand];
  }

  set(marker: string, value: string): void {
    this.values.set(marker, value);
  }

  get(marker: string): string | undefined {
    return this.values.get(marker);
  }

  get missing(): string[] {
    return [...this.misses];
  }

  /** Remarks about where preview values came from (e.g. which issue). */
  get notes(): string[] {
    return [...this.noted];
  }

  /** Everything a query needs, fetching impacted fields from the record. Unknown values bind as "". */
  async forQuery(sql: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const m of markersIn(sql)) {
      if (!this.values.has(m)) {
        const ref = parseMarker(m);
        if (this.noData && ref && ref !== 'record' && (ref.from === 'impacted' || ref.from === 'issue')) {
          // No record and no issue: their fields are empty (NULL), and that is no news to report.
          this.values.set(m, '');
        } else if (ref && ref !== 'record' && ref.from === 'impacted') {
          this.values.set(m, await this.fetchField(ref.field));
        } else if (ref && ref !== 'record' && ref.from === 'issue') {
          this.values.set(m, await this.fetchIssueField(m, ref.field));
        } else {
          if (!this.misses.includes(m)) this.misses.push(m);
          this.values.set(m, '');
        }
      }
      out[m] = this.values.get(m)!;
    }
    return out;
  }

  private async fetchField(field: string): Promise<string> {
    if (!this.ctx.fields.has(field)) throw new SqlCheckError(`${this.ctx.bound.type} has no field "${field}".`, 'bad-column');
    const r = await this.ctx.runner.run(`SELECT ${field} AS v FROM ${this.ctx.bound.table} WHERE uid = ?`, [this.record], 1);
    if (!r.ok) throw new SqlCheckError(r.error, 'query-failed');
    const v = r.rows[0]?.v;
    return v === null || v === undefined ? '' : String(v);
  }

  /**
   * A field of the issue a run would analyse: at run time that is the issue being
   * analysed; in a preview, the newest issue on the preview record. A record with
   * no issue binds "" and says so.
   */
  private async fetchIssueField(marker: string, field: string): Promise<string> {
    if (!this.ctx.issueFields.has(field)) throw new SqlCheckError(`The issue has no field "${field}".`, 'bad-column');
    const id = await this.previewIssueId();
    if (id === null) {
      if (!this.misses.includes(marker)) this.misses.push(marker);
      return '';
    }
    const r = await this.ctx.runner.run(`SELECT ${field} AS v FROM ${ISSUE_TABLE} WHERE ID = ?`, [id], 1);
    if (!r.ok) throw new SqlCheckError(r.error, 'query-failed');
    const v = r.rows[0]?.v;
    return v === null || v === undefined ? '' : String(v);
  }

  private previewIssueId(): Promise<string | null> {
    this.issueId ??= (async () => {
      const r = await this.ctx.runner.run(
        `SELECT TOP 1 ID AS id, uid FROM ${ISSUE_TABLE} WHERE impactedObjectType = ? AND impactedObjectId = ? ORDER BY ID DESC`,
        [this.ctx.bound.type, this.record],
        1,
      );
      if (!r.ok) throw new SqlCheckError(r.error, 'query-failed');
      const row = r.rows[0];
      if (!row) {
        this.noted.push(`${this.record} has no issue, so the issue fields bind as empty; preview a record that has one.`);
        return null;
      }
      this.noted.push(`Issue fields come from issue ${String(row.uid ?? row.id)}, the newest one on ${this.record}.`);
      return String(row.id);
    })();
    return this.issueId;
  }
}

/** Run one marker query for display and shape: positional SQL, bound params, the raw value. */
export async function runMarked(
  runner: SqlRunner,
  markedSql: string,
  values: MarkerValues,
  max = 1,
): Promise<QueryRun & { rows: Record<string, unknown>[]; columns: string[] }> {
  const bound = bindMarkers(markedSql, await values.forQuery(markedSql));
  const params = bound.names.map((m, i) => ({ source: describeMarker(m), value: bound.args[i]! }));
  const r = await runner.run(bound.sql, bound.args, max);
  if (!r.ok) return { sql: bound.sql, markedSql, params, raw: null, ms: r.ms, error: r.error, rows: [], columns: [] };
  const first = r.rows[0];
  const raw = first && r.columns.length ? first[r.columns[0]!] : null;
  return { sql: bound.sql, markedSql, params, raw: raw ?? null, ms: r.ms, rows: r.rows, columns: r.columns };
}

/** "impacted.uid", "run.now", "node:n3", "output:n2.earliestOtherShipmentUid" — as RunStep shows them. */
export function describeMarker(marker: string): string {
  const r = parseMarker(marker);
  if (r === null) return `:${marker}`;
  if (r === 'record') return 'record.uid';
  switch (r.from) {
    case 'run':
      return 'run.now';
    case 'impacted':
      return `impacted.${r.field}`;
    case 'issue':
      return `issue.${r.field}`;
    case 'node':
      return `node:${r.nodeId}`;
    case 'output':
      return `output:${r.nodeId}.${r.name}`;
  }
}

/** Throw unless a query returns at most one row with exactly one column (its name does not matter: the first column is read). */
export function checkShape(run: { rows: Record<string, unknown>[]; columns: string[]; error?: string }, what: string): void {
  if (run.error) throw new SqlCheckError(`The ${what} does not run: ${run.error}`, 'query-failed');
  if (run.columns.length !== 1) {
    throw new SqlCheckError(`The ${what} must return exactly one column; it returns ${run.columns.join(', ') || 'none'}.`, 'answer-shape');
  }
  if (run.rows.length > 1) throw new SqlCheckError(`The ${what} must return at most one row.`, 'answer-rows');
}

interface EvaluatedNode {
  value: string;
  answer: QueryRun;
  clauses?: (QueryRun & { clause: number; text: string; value: '1' | '0' | ''; skippedAtRunTime?: true })[];
}

/** Evaluate a decision's logic on the record: one query, or clauses combined by the rule. */
export async function evaluateLogic(ctx: PreviewContext, logic: NodeLogic, values: MarkerValues): Promise<EvaluatedNode> {
  const q = logic.query;
  if (q.shape !== 'compound') {
    const run = await runMarked(ctx.runner, q.answer, values);
    if (run.error) return { value: '', answer: run };
    return { value: mapValue(logic.answerType, run.raw as never, logic.labels ?? [], !!logic.anyLabel), answer: run };
  }
  const combine = parseCombine(q.combine, q.clauses.length);
  if (!combine.ok) throw new SqlCheckError(combine.error, 'combine');
  // Run EVERY clause: the preview checks each clause's SQL, even when the first ones
  // already decide the answer (with no data a short-circuit would hide the rest).
  const runs: NonNullable<EvaluatedNode['clauses']> = [];
  const tris = new Map<number, Tri>();
  let firstError: string | undefined;
  for (const [i, c] of q.clauses.entries()) {
    const n = i + 1;
    const run = await runMarked(ctx.runner, c.query.answer, values);
    if (run.error && !firstError) firstError = `clause ${n}: ${run.error}`;
    const t = run.error ? null : triOf(mapValue('boolean', run.raw as never));
    tris.set(n, t);
    runs.push({ ...run, clause: n, text: c.text, value: t === null ? '' : t === 1 ? '1' : '0' });
  }
  // Combine exactly as a run does (Kleene, short-circuit); note what a run would skip.
  const asked = new Set<number>();
  const tri = await evalCombineAsync(combine.expr, async (n) => {
    asked.add(n);
    return tris.get(n) ?? null;
  });
  const clauses = runs.map((c) => (asked.has(c.clause) ? c : { ...c, skippedAtRunTime: true as const }));
  const first = clauses[0];
  const summary: QueryRun = {
    sql: clauses.map((c) => c.sql).join('\n'),
    markedSql: clauses.map((c) => c.markedSql).join('\n'),
    params: clauses.flatMap((c) => c.params),
    raw: tri,
    ms: clauses.reduce((s, c) => s + c.ms, 0),
    ...(firstError ? { error: firstError } : first?.error ? { error: first.error } : {}),
  };
  return { value: tri === null ? '' : tri === 1 ? 'yes' : 'no', answer: summary, clauses };
}

/** Run a node's outputs and store them as :out_<id>_<name> values; `runs` collects the SQL that ran. */
async function runOutputs(
  ctx: PreviewContext,
  logic: NodeLogic,
  values: MarkerValues,
  runs?: Record<string, { markedSql: string; params: QueryRun['params'] }>,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const o of logic.outputs ?? []) {
    const run = await runMarked(ctx.runner, o.sql, values);
    const v = run.error || run.raw === null || run.raw === undefined ? '' : String(run.raw);
    out[o.name] = v;
    values.set(`out_${logic.nodeId}_${o.name}`, v);
    if (runs) runs[o.name] = { markedSql: run.markedSql, params: run.params };
  }
  return out;
}

export interface AncestorResult {
  nodeId: string;
  label: string;
  value: string;
  edgeLabel: string | null;
  /** The node the taken branch leads to. */
  edgeTo: string | null;
  /** false: the ancestor has no confirmed SQL, so it could not be evaluated. */
  confirmed: boolean;
  leadsHere: boolean;
}

/**
 * Evaluate every decision ancestor of `nodeId` on the record, in path order, so
 * :node_* and :out_* markers have the values a run would have.
 */
export async function evaluateAncestors(ctx: PreviewContext, nodeId: string, values: MarkerValues, tree: ProcessTree = buildTree(ctx.def)): Promise<AncestorResult[]> {
  const path = decisionAncestorsOf(tree, nodeId);
  if (values.noData) return standInAncestors(ctx, path, values, tree, nodeId);
  const results: AncestorResult[] = [];
  for (let i = 0; i < path.length; i++) {
    const id = path[i]!;
    const l = ctx.logic[id];
    const nextOnPath = path[i + 1] ?? nodeId;
    const intoNext = tree.incoming.get(nextOnPath);
    if (isWorkflow(tree.nodes.get(id))) {
      results.push(workflowAncestor(ctx, tree, id, nextOnPath, values));
      continue;
    }
    if (!l) {
      results.push({ nodeId: id, label: nodeLabel(ctx.def, undefined, id), value: '', edgeLabel: null, edgeTo: null, confirmed: false, leadsHere: false });
      continue;
    }
    const ev = await evaluateLogic(ctx, l, values);
    values.set(`node_${id}`, ev.value);
    await runOutputs(ctx, l, values);
    const edge = selectEdge(decisionEdges(tree, id).edges, ev.value);
    results.push({
      nodeId: id,
      label: nodeLabel(ctx.def, l, id),
      value: ev.value,
      edgeLabel: edge?.label ?? null,
      edgeTo: edge?.to ?? null,
      confirmed: true,
      leadsHere: !!edge && edge.id === intoNext?.id,
    });
  }
  return results;
}

/**
 * No records: running the ancestors would only give empty answers, so each
 * value and named output a later query can use gets a stand-in instead (yes/no
 * answers are never used as values). The path cannot be followed without data.
 */
function standInAncestors(ctx: PreviewContext, path: readonly string[], values: MarkerValues, tree: ProcessTree, nodeId: string): AncestorResult[] {
  return path.map((id, i) => {
    if (isWorkflow(tree.nodes.get(id))) return workflowAncestor(ctx, tree, id, path[i + 1] ?? nodeId, values);
    const l = ctx.logic[id];
    if (l) {
      if (l.answerType !== 'boolean') values.standIn(`node_${id}`, l.answerType === 'number' ? 'number' : 'string');
      for (const o of l.outputs ?? []) values.standIn(`out_${id}_${o.name}`, o.type);
    }
    const value = l && l.answerType !== 'boolean' ? (values.get(`node_${id}`) ?? '') : '';
    return { nodeId: id, label: nodeLabel(ctx.def, l, id), value, edgeLabel: null, edgeTo: null, confirmed: !!l, leadsHere: true };
  });
}

/**
 * A workflow above the node: no query to run, and on this path the person can only have
 * chosen the option whose branch leads here, so that key is its value.
 */
function workflowAncestor(ctx: PreviewContext, tree: ProcessTree, id: string, nextOnPath: string, values: MarkerValues): AncestorResult {
  const into = tree.incoming.get(nextOnPath);
  const option = workflowOptionsOf(tree, id).find((o) => o.edgeId === into?.id);
  const value = option?.key ?? '';
  values.set(`node_${id}`, value);
  return {
    nodeId: id,
    label: nodeLabel(ctx.def, undefined, id),
    value,
    edgeLabel: option ? `${option.key} · ${option.text}` : null,
    edgeTo: option?.to ?? null,
    confirmed: true,
    leadsHere: !!option,
  };
}

/** The set-shaped queries of a logic (for the evidence size). */
function rowSetOf(q: SimpleQuery, all: NodeLogicMap): string | null {
  if (q.shape === 'set') return q.rowSet;
  if (q.shape === 'composed') {
    const over = all[q.over]?.query;
    return over && over.shape === 'set' ? over.rowSet : null;
  }
  return null;
}

/** Preview one node's logic (draft or confirmed) on a record. */
export async function previewNode(
  ctx: PreviewContext,
  logic: NodeLogic,
  record: string,
  asOf: string,
): Promise<PreviewResult> {
  const started = Date.now();
  const tree = buildTree(ctx.def);
  const values = new MarkerValues(ctx, record, asOf);
  const ancestors = await evaluateAncestors(ctx, logic.nodeId, values, tree);
  const ev = await evaluateLogic(ctx, logic, values);
  const warnings: string[] = [];
  if (ev.answer.error) warnings.push(`The query failed: ${ev.answer.error}`);
  const outputRuns: Record<string, { markedSql: string; params: QueryRun['params'] }> = {};
  const outputs = await runOutputs(ctx, logic, values, outputRuns);

  let evidence: PreviewResult['evidence'];
  // Logic saved before templates and aggregate scalars got a rows SQL: derive it now (no AI).
  const evidenceSql = logic.evidence ?? derivedEvidence(logic, ctx.bound.table);
  if (evidenceSql) {
    const run = await runMarked(ctx.runner, evidenceSql, values, 10);
    const sql = { markedSql: run.markedSql, params: run.params, ...(logic.evidenceEdited ? { edited: true } : {}) };
    evidence = run.error ? { columns: [], rows: [], error: run.error, ...sql } : { columns: run.columns, rows: run.rows, ...sql };
    const q = logic.query;
    const rs = q.shape === 'compound' ? null : rowSetOf(q, { ...ctx.logic, [logic.nodeId]: logic });
    if (rs && !run.error) {
      const count = await runMarked(ctx.runner, deriveSetCount(rs), values);
      if (!count.error && count.raw !== null) evidence = { ...evidence, total: Number(count.raw) };
    }
  }

  const edges = decisionEdges(tree, logic.nodeId);
  // No data: the value is whatever an empty table gives (no rows → "no", NULL → empty),
  // so it is never presented as an answer and takes no branch.
  const edge = values.noData ? undefined : selectEdge(edges.edges, ev.value);
  const outcome: PreviewResult['outcome'] = values.noData ? 'nodata' : ev.value === '' ? 'undetermined' : edge ? 'edge' : 'nomatch';
  const offPath = values.noData ? undefined : offPathOf(ctx.def, ancestors);
  const pathNote = offPath ? describeOffPath(logic.nodeId, record, offPath) : undefined;
  const noData = values.noData
    ? { boundType: ctx.bound.type, standIns: values.standIns, note: describeNoData(logic.nodeId, ctx.bound.type, values.standIns, ev.value) }
    : undefined;
  warnings.push(...values.notes);
  if (values.missing.length) warnings.push(`No preview value for ${values.missing.map((m) => `:${m}`).join(', ')}; bound as empty.`);
  if (ev.answer.ms > 5000) warnings.push(`The query took ${ev.answer.ms} ms; over 5 s blocks confirmation because every analysis runs it.`);
  else if (ev.answer.ms > 1000) warnings.push(`The query took ${ev.answer.ms} ms; every analysis will run it.`);
  if (logic.query.shape === 'composed' && (logic.query.quantifier === 'all' || logic.query.quantifier === 'none') && evidence?.total === 0) {
    warnings.push(`${logic.query.over}'s set is empty on this record, so ${logic.query.quantifier.toUpperCase()} is undetermined.`);
  }

  return {
    nodeId: logic.nodeId,
    record,
    asOf,
    answerType: logic.answerType,
    value: ev.value,
    outcome,
    edge: edge ? { edgeId: edge.id, label: edge.label, to: edge.to } : null,
    answer: ev.answer,
    ...(ev.clauses ? { clauses: ev.clauses } : {}),
    ...(evidence ? { evidence } : {}),
    ...(Object.keys(outputs).length ? { outputs, outputSql: outputRuns } : {}),
    ancestors,
    ...(offPath ? { offPath, pathNote } : {}),
    ...(noData ? { noData } : {}),
    flags: logic.flags ?? [],
    warnings,
    ms: Date.now() - started,
  };
}

/** Where a real run on the record leaves the path to the node, or undefined when it reaches it. */
export function offPathOf(def: ProcessDefinition, ancestors: readonly AncestorResult[]): PreviewOffPath | undefined {
  const at = ancestors.findIndex((a) => !a.leadsHere);
  if (at < 0) return undefined;
  const a = ancestors[at]!;
  const reason: PreviewOffPath['reason'] = !a.confirmed ? 'unconfirmed' : a.value === '' ? 'undetermined' : a.edgeLabel === null ? 'nomatch' : 'branch';
  const to = a.edgeTo ? def.nodes.find((n) => n.id === a.edgeTo) : undefined;
  return {
    nodeId: a.nodeId,
    label: a.label,
    reason,
    value: a.value,
    edgeLabel: a.edgeLabel,
    to: a.edgeTo,
    recommendation: to?.kind === 'leaf' ? to.text : null,
    skipped: ancestors.slice(at + 1).map((s) => s.nodeId),
  };
}

/** The off-path notice in words (what the assistant reads; the editor builds the same from offPath). */
export function describeOffPath(nodeId: string, record: string, off: PreviewOffPath): string {
  const head = `This preview only checks ${nodeId}'s SQL.`;
  const tail = ` To test ${nodeId} as a real run would, preview a record whose path reaches it.`;
  if (off.reason === 'unconfirmed') {
    return `${head} ${off.nodeId} has no confirmed SQL yet, so it is unknown whether a real run on ${record} reaches ${nodeId}.${tail}`;
  }
  const why =
    off.reason === 'undetermined'
      ? `it stops at ${off.nodeId}, which is undetermined on this record`
      : off.reason === 'nomatch'
        ? `it stops at ${off.nodeId}, where no branch matches the value ${off.value}`
        : `it takes ${off.nodeId}'s "${off.edgeLabel}" branch to ${off.to}${off.recommendation ? `, which recommends "${off.recommendation}"` : ''}`;
  const skipped = off.skipped.length ? ` It never works out ${list(off.skipped)}; their values here were computed only for this check.` : '';
  return `${head} A real run on ${record} never reaches ${nodeId}: ${why}.${skipped}${tail}`;
}

function list(ids: readonly string[]): string {
  return ids.length <= 1 ? (ids[0] ?? '') : `${ids.slice(0, -1).join(', ')} or ${ids[ids.length - 1]}`;
}

/** The no-data notice in words (what the assistant reads; the editor builds its own from noData). */
export function describeNoData(nodeId: string, boundType: string, standIns: readonly { marker: string; value: string }[], value: string): string {
  const bound = standIns.map((x) => `${describeMarker(x.marker)} = ${x.value}`).join(', ');
  return (
    `Not previewed on data: ${boundType} has no records in SCO yet, so ${nodeId}'s SQL ran on stand-in values (${bound}). ` +
    `What was checked: the SQL prepares and runs in SCO, returns the right shape, and binds its parameters. ` +
    `What was not: whether it answers the question. With no records it gives ${value === '' ? 'no value' : value} for any question, so that is not a result. ` +
    `Saving ${nodeId} needs the user’s OK to keep it without a test on real data; test it on a real record once ${boundType} has records.`
  );
}
