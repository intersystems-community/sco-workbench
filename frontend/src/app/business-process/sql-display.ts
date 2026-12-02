/**
 * Showing a decision's frozen SQL (design §10.3) and rebuilding the generation
 * request from stored logic for Regenerate / Edit SQL / Feedback. Pure.
 *
 * Stored SQL carries named markers (`:impacted_uid`, `:run_now`, `:node_n3`,
 * `:out_n2_name`, `:record_uid`) that the backend renders to positional `?`s;
 * the preview annotates each line with where its markers' values come from.
 */
import { nodeRef } from './node-name';
import type {
  ClauseSpec,
  DecisionQuery,
  GenerateRequestBody,
  NodeLogic,
  Quantifier,
  SetAggregate,
  SimpleQuery,
  SqlFlag,
} from '../services/process.models';

const MARKER_RE = /:(impacted_[A-Za-z0-9_]+|issue_[A-Za-z0-9_]+|run_now|node_n[0-9]+|out_n[0-9]+_[A-Za-z0-9_]+|record_uid)\b/g;

export function markerLabel(marker: string): string {
  if (marker === 'run_now') return 'reference time (the time of the run)';
  if (marker === 'record_uid') return 'each record of the earlier set';
  // The issue's impacted object (the record of the process's impacted object type).
  if (marker === 'impacted_uid') return "the impacted object's uid";
  let m = /^impacted_(.+)$/.exec(marker);
  if (m) return `the impacted object's ${m[1]}`;
  m = /^issue_(.+)$/.exec(marker);
  if (m) return `the issue's ${m[1]}`;
  m = /^node_(n[0-9]+)$/.exec(marker);
  if (m) return `${nodeRef(m[1])}'s result`;
  m = /^out_(n[0-9]+)_(.+)$/.exec(marker);
  if (m) return `${nodeRef(m[1])}'s output ${m[2]}`;
  return marker;
}

/** The marker a bound parameter's source came from: "issue.severity" → "issue_severity". */
export function markerOfSource(source: string): string {
  if (source === 'run.now') return 'run_now';
  if (source === 'record.uid') return 'record_uid';
  let m = /^(impacted|issue)\.(.+)$/.exec(source);
  if (m) return `${m[1]}_${m[2]}`;
  m = /^node:(n[0-9]+)$/.exec(source);
  if (m) return `node_${m[1]}`;
  m = /^output:(n[0-9]+)\.(.+)$/.exec(source);
  if (m) return `out_${m[1]}_${m[2]}`;
  return source.replace(/^:/, '');
}

export interface ParamRow {
  /** As the SQL shows it, without the colon: "issue_severity". */
  marker: string;
  /** What it is, in words: "the issue's severity". */
  meaning: string;
  value: string;
}

/**
 * The parameters of a run, named as the marked SQL names them — not "?1", "?2":
 * those are positions in the executed form, which the preview does not show. A
 * marker used twice (:impacted_uid in a row set and its outer query) is listed once.
 */
export function paramRows(params: readonly { source: string; value: string }[]): ParamRow[] {
  const seen = new Map<string, ParamRow>();
  for (const p of params) {
    const marker = markerOfSource(p.source);
    if (!seen.has(marker)) seen.set(marker, { marker, meaning: markerLabel(marker), value: p.value });
  }
  return [...seen.values()];
}

/** The parameters a query uses, in order of first use, once each, with their meaning. */
export function sqlMarkers(sql: string): { marker: string; meaning: string }[] {
  const seen = new Set<string>();
  for (const m of (sql ?? '').matchAll(MARKER_RE)) seen.add(m[1]!);
  return [...seen].map((marker) => ({ marker, meaning: markerLabel(marker) }));
}

export interface SqlBlock {
  title: string;
  sql: string;
}

function simpleBlocks(q: SimpleQuery, prefix = ''): SqlBlock[] {
  switch (q.shape) {
    case 'set':
      return [{ title: `${prefix}Row set`, sql: q.rowSet }, { title: `${prefix}Answer (derived)`, sql: q.answer }];
    case 'scalar':
      return [{ title: `${prefix}Answer`, sql: q.answer }];
    case 'template':
      return [{ title: `${prefix}Answer (template on ${q.field})`, sql: q.answer }];
    case 'composed':
      return [{ title: `${prefix}Per record of ${q.over}`, sql: q.perRecord }, { title: `${prefix}Answer (composed)`, sql: q.answer }];
  }
}

/** The SQL a node's logic runs, in reading order. */
export function sqlBlocks(q: DecisionQuery): SqlBlock[] {
  if (q.shape !== 'compound') return simpleBlocks(q);
  return q.clauses.flatMap((c, i) => simpleBlocks(c.query, `Clause ${i + 1} · `));
}

/**
 * The SQL the decision itself runs (what a business user checks): its answer
 * query, or each clause's for a compound If. The row set, per-record condition and
 * the rest stay in the technical details.
 */
export function answerBlocks(q: DecisionQuery, nodeId?: string): SqlBlock[] {
  if (q.shape !== 'compound') return [{ title: nodeId ? `SQL used by ${nodeRef(nodeId)}` : 'SQL used by this decision', sql: q.answer }];
  return q.clauses.map((c, i) => ({ title: `Clause ${i + 1} · ${c.text}`, sql: c.query.answer }));
}

/** The SQL an "Edit SQL" replaces, or null when the shape can't be edited as one query. */
export function editableSql(q: DecisionQuery): string | null {
  switch (q.shape) {
    case 'set':
      return q.rowSet;
    case 'scalar':
    case 'template':
      return q.answer;
    case 'composed':
      return q.perRecord;
    case 'compound':
      return null;
  }
}

export function aggregateLabel(a: SetAggregate): string {
  if (a.fn === 'exists') return 'EXISTS (row set)';
  if ('op' in a) return `COUNT ${a.op} ${a.value}`;
  const fn = a.fn.toUpperCase();
  return a.column ? `${fn}(${a.column})` : `${fn}(*)`;
}

export function quantifierLabel(q: Quantifier): string {
  return typeof q === 'string' ? q.toUpperCase() : `COUNT ${q.count.op} ${q.count.value}`;
}

const SOURCE_LABELS: Record<NodeLogic['source']['by'], string> = {
  template: 'template (no AI)',
  assistant: 'SCO AI Assistant',
  mock: 'mock generator',
  manual: 'edited by hand',
};

/** "set · EXISTS (row set) · mock generator" */
/** The shape in words ("set · EXISTS (row set)"); `withSource` adds who wrote it ("edited by hand"). */
export function shapeSummary(logic: NodeLogic, withSource = true): string {
  const q = logic.query;
  const parts: string[] = [q.shape];
  if (q.shape === 'set') parts.push(aggregateLabel(q.aggregate));
  if (q.shape === 'composed') parts.push(`${quantifierLabel(q.quantifier)} of ${q.over}`);
  if (q.shape === 'template') parts.push(`field ${q.field}`);
  if (q.shape === 'compound') parts.push(`${q.clauses.length} clauses, ${q.combine}`);
  if (withSource) parts.push(SOURCE_LABELS[logic.source.by] ?? logic.source.by);
  return parts.join(' · ');
}

function clauseSpec(text: string, q: SimpleQuery): ClauseSpec {
  return {
    text,
    question: text,
    shape: q.shape,
    ...(q.shape === 'set' ? { aggregate: q.aggregate, ...(q.orderBy ? { orderBy: q.orderBy } : {}) } : {}),
    ...(q.shape === 'template' ? { field: q.field } : {}),
    ...(q.shape === 'composed' ? { over: q.over, quantifier: q.quantifier } : {}),
  };
}

function queryFields(q: DecisionQuery): Partial<GenerateRequestBody> {
  switch (q.shape) {
    case 'set':
      return { aggregate: q.aggregate, ...(q.orderBy ? { orderBy: q.orderBy } : {}) };
    case 'template':
      return { field: q.field };
    case 'composed':
      return { over: q.over, quantifier: q.quantifier };
    case 'compound':
      return { clauses: q.clauses.map((c) => clauseSpec(c.text, c.query)), combine: q.combine };
    case 'scalar':
      return {};
  }
}

export interface RegenerateExtras {
  feedback?: string;
  manualSql?: string;
  record?: string;
  asOf?: string;
}

/**
 * The same generation request the logic came from, plus feedback or a manual
 * SQL. A manual edit of a template's answer is a scalar query (it is no longer
 * the template's).
 */
export function generateSpec(logic: NodeLogic, extras: RegenerateExtras = {}): GenerateRequestBody {
  const q = logic.query;
  const manual = extras.manualSql?.trim();
  const shape = manual && q.shape === 'template' ? 'scalar' : q.shape;
  const fields = manual && q.shape === 'template' ? {} : queryFields(q);
  return {
    question: logic.question,
    interpretation: logic.interpretation,
    ...(logic.label ? { label: logic.label } : {}),
    variableName: logic.variableName,
    shape,
    ...fields,
    ...(logic.refersTo?.length ? { refersTo: logic.refersTo } : {}),
    ...(logic.memoryRefs?.length ? { memoryRefs: logic.memoryRefs } : {}),
    ...(logic.entityRefs?.length ? { entityRefs: logic.entityRefs } : {}),
    ...(manual ? { manualSql: manual } : {}),
    ...(extras.feedback?.trim() ? { feedback: extras.feedback.trim() } : {}),
    ...(extras.record ? { record: extras.record } : {}),
    ...(extras.asOf ? { asOf: extras.asOf } : {}),
  };
}

/** Flags still waiting for the user's acceptance. */
export function pendingFlags(flags: readonly SqlFlag[] | undefined): string[] {
  return [...new Set((flags ?? []).filter((f) => !f.acceptedAt).map((f) => f.code))];
}
