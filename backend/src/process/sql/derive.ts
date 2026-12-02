/**
 * Deterministic derivation (design §9.2, §9.5): everything that can be built
 * from validated parts is built here, with no AI — the answer of a set-shaped
 * decision, the evidence of every shape, named outputs, and the composition of a
 * per-record condition with an ancestor's frozen row set. The row set R is
 * embedded verbatim, so answer, evidence and outputs can never disagree.
 *
 * Every template here was prepared on SCO 1.7.3 (design §9.7, §9.11). The
 * derived-table alias is ROW_ALIAS, which input SQL may not use.
 */
import type { NodeLogic, OrderSpec, Quantifier, SetAggregate } from '../process-definition.model.js';
import { analyzeStatement, ROW_ALIAS, scalarInputsView, SqlCheckError, tokensText } from './statement.js';
import { replaceMarker, RECORD_MARKER } from './markers.js';

const R = ROW_ALIAS;
const IDENT = /^[A-Za-z][A-Za-z0-9_]*$/;

function col(name: string): string {
  if (!IDENT.test(name)) throw new SqlCheckError(`"${name}" is not a column name.`, 'bad-column');
  return `${R}.${name}`;
}

function orderClause(orderBy: readonly OrderSpec[] | undefined): string {
  const parts = (orderBy ?? [])
    .filter((o) => o.column.toLowerCase() !== 'uid')
    .map((o) => `${col(o.column)}${o.dir === 'desc' ? ' DESC' : ''}`);
  return [...parts, `${R}.uid`].join(', ');
}

function cmp(op: string): string {
  if (!['>', '>=', '=', '<=', '<'].includes(op)) throw new SqlCheckError(`"${op}" is not a comparison.`, 'bad-operator');
  return op;
}

function count(value: number): string {
  if (!Number.isInteger(value) || value < 0) throw new SqlCheckError(`${value} is not a whole number of records.`, 'bad-count');
  return String(value);
}

/** Does this aggregate answer a yes/no question (else it returns a number)? */
export function aggregateIsBoolean(agg: SetAggregate): boolean {
  return agg.fn === 'exists' || (agg.fn === 'count' && 'op' in agg);
}

/** Columns of the row set the aggregate reads. */
export function aggregateColumns(agg: SetAggregate): string[] {
  return 'column' in agg && agg.column ? [agg.column] : [];
}

/** The answer of a set-shaped decision. */
export function deriveSetAnswer(rowSet: string, agg: SetAggregate): string {
  if (agg.fn === 'exists') return `SELECT CASE WHEN EXISTS (${rowSet}) THEN 1 ELSE 0 END AS answer`;
  if (agg.fn === 'count' && 'op' in agg) {
    return `SELECT CASE WHEN (SELECT COUNT(*) FROM (${rowSet}) ${R}) ${cmp(agg.op)} ${count(agg.value)} THEN 1 ELSE 0 END AS answer`;
  }
  if (agg.fn === 'count') return `SELECT COUNT(*) AS answer FROM (${rowSet}) ${R}`;
  const column = 'column' in agg ? agg.column : undefined;
  if (!column) throw new SqlCheckError(`${agg.fn.toUpperCase()} needs a column of the row set.`, 'aggregate-column');
  const fn = agg.fn.toUpperCase();
  const emptyAsZero = 'emptyAs' in agg && agg.emptyAs === 0;
  const expr = emptyAsZero ? `COALESCE(${fn}(${col(column)}), 0)` : `${fn}(${col(column)})`;
  return `SELECT ${expr} AS answer FROM (${rowSet}) ${R}`;
}

/** The first 10 rows of the row set. */
export function deriveSetEvidence(rowSet: string, orderBy?: readonly OrderSpec[]): string {
  return `SELECT TOP 10 ${R}.* FROM (${rowSet}) ${R} ORDER BY ${orderClause(orderBy)}`;
}

/** A named output: one record of the set ("the earliest-arriving one"). */
export function deriveOutput(rowSet: string, orderBy: readonly OrderSpec[], column = 'uid'): string {
  return `SELECT TOP 1 ${col(column)} AS "value" FROM (${rowSet}) ${R} ORDER BY ${orderClause(orderBy)}`;
}

/** The row count of a set, for the preview only (never frozen). */
export function deriveSetCount(rowSet: string): string {
  return `SELECT COUNT(*) AS answer FROM (${rowSet}) ${R}`;
}

/** A single field of the impacted record, with no AI. */
export function templateAnswer(table: string, field: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_]*\.[A-Za-z][A-Za-z0-9_]*$/.test(table)) {
    throw new SqlCheckError(`"${table}" is not a table name.`, 'bad-table');
  }
  if (!IDENT.test(field)) throw new SqlCheckError(`"${field}" is not a field name.`, 'bad-column');
  return `SELECT ${field} AS answer FROM ${table} WHERE uid = :impacted_uid`;
}

/** A template's rows: the impacted record with the field it reads (design §9.2). */
export function templateEvidence(table: string, field: string): string {
  templateAnswer(table, field); // the same name checks
  return `SELECT uid, ${field} FROM ${table} WHERE uid = :impacted_uid`;
}

/**
 * The rows SQL a decision gets with no AI, for logic that has none stored (saved
 * before templates and aggregate scalars got one): a template's field, a scalar's
 * inputs view. Sets and composed decisions always store theirs; a compound has none.
 */
export function derivedEvidence(logic: Pick<NodeLogic, 'query'>, table: string): string | null {
  const q = logic.query;
  if (q.shape === 'template') return templateEvidence(table, q.field);
  if (q.shape === 'scalar') return scalarInputsView(q.answer);
  return null;
}

/**
 * A per-record condition as a correlated scalar subquery over the row set: its
 * one select item without the `AS answer` alias, and :record_uid → wbr.uid.
 */
export function correlate(perRecord: string): string {
  const shape = analyzeStatement(perRecord);
  if (shape.cteNames.length) throw new SqlCheckError('A per-record condition cannot use WITH.', 'per-record-with');
  if (shape.items.length !== 1) throw new SqlCheckError('A per-record condition returns exactly one column.', 'answer-shape');
  const head = shape.tokens.slice(0, shape.selectAt + 1);
  const rest = shape.fromAt >= 0 ? shape.tokens.slice(shape.fromAt) : [];
  const stripped = tokensText([...head, ...shape.items[0]!.tokens, ...rest]);
  return replaceMarker(stripped, RECORD_MARKER, `${R}.uid`);
}

/** Compose a quantified answer over an ancestor's row set (design §9.5). */
export function composeAnswer(rowSet: string, perRecord: string, quantifier: Quantifier): string {
  const p = `(${correlate(perRecord)})`;
  if (quantifier === 'any') {
    return `SELECT CASE WHEN EXISTS (SELECT 1 FROM (${rowSet}) ${R} WHERE ${p} = 1) THEN 1 ELSE 0 END AS answer`;
  }
  // ALL and NONE over an empty set are not silently true: NULL, i.e. Undetermined.
  if (quantifier === 'all') {
    return `SELECT CASE WHEN NOT EXISTS (${rowSet}) THEN NULL WHEN EXISTS (SELECT 1 FROM (${rowSet}) ${R} WHERE COALESCE(${p}, 0) <> 1) THEN 0 ELSE 1 END AS answer`;
  }
  if (quantifier === 'none') {
    return `SELECT CASE WHEN NOT EXISTS (${rowSet}) THEN NULL WHEN EXISTS (SELECT 1 FROM (${rowSet}) ${R} WHERE ${p} = 1) THEN 0 ELSE 1 END AS answer`;
  }
  const { op, value } = quantifier.count;
  return `SELECT CASE WHEN (SELECT COUNT(*) FROM (${rowSet}) ${R} WHERE ${p} = 1) ${cmp(op)} ${count(value)} THEN 1 ELSE 0 END AS answer`;
}

/** The ancestor's rows with the per-record condition's value as an extra column. */
export function composeEvidence(rowSet: string, perRecord: string, orderBy: readonly OrderSpec[] | undefined, column: string): string {
  if (!IDENT.test(column)) throw new SqlCheckError(`"${column}" is not a column name.`, 'bad-column');
  return `SELECT TOP 10 ${R}.*, (${correlate(perRecord)}) AS ${column} FROM (${rowSet}) ${R} ORDER BY ${orderClause(orderBy)}`;
}

/** Describe a quantifier in words. */
export function describeQuantifier(q: Quantifier): string {
  if (typeof q === 'string') return q.toUpperCase();
  return `COUNT ${q.count.op} ${q.count.value}`;
}
