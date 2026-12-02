/**
 * The SCO data model as the design-time pipeline sees it: the class and table
 * behind a bound object type, its fields, and the records a preview can run on.
 * Names come from %Dictionary (never from user text), so they are safe to put in
 * SQL as identifiers; values are always bound.
 */
import type { SqlQuerier } from '../iris/schema-ops.js';
import { listProperties, resolveClass, type PropertyInfo } from '../iris/schema-ops.js';
import { NotFoundError, ValidationError } from '../iris/iris-error.js';
import type { RecordOption } from './api-models.js';

export const ISSUE_TABLE = 'SC_Data.Issue';
/** The class of the run-time context's `issue` (SC.Core.BP.IssueContext). */
export const ISSUE_CLASS = 'SC.Data.Issue';
export const ANALYSIS_TABLE = 'SC_Core_Data_Internal.IssueAnalysis';

export interface BoundType {
  type: string;
  className: string;
  table: string;
}

/** The SCO data class of a bound type ("SupplyShipment" → SC.Data.SupplyShipment, SC_Data.SupplyShipment). */
export async function resolveBoundType(q: SqlQuerier, type: string): Promise<BoundType> {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(type)) throw new ValidationError(`"${type}" is not an SCO object type.`);
  const r = await resolveClass(q, `SC.Data.${type}`);
  if (!r.exists || !r.className || !r.sqlTableName) {
    throw new NotFoundError(`SCO has no data object "${type}".`);
  }
  return { type, className: r.className, table: r.sqlTableName };
}

export async function boundProperties(q: SqlQuerier, type: string): Promise<PropertyInfo[]> {
  const b = await resolveBoundType(q, type);
  return listProperties(q, b.className);
}

/** The fields an `:issue_<field>` parameter may read. */
export async function issueProperties(q: SqlQuerier): Promise<PropertyInfo[]> {
  return listProperties(q, ISSUE_CLASS);
}

/** Fields the record picker shows next to the uid, when the type has them. */
const LABEL_FIELDS = ['name', 'status', 'type', 'description', 'estimatedTimeOfArrival', 'orderDate'];

/**
 * The default preview record (design §9.3): the impacted record of the newest
 * issue of this type, else the first record by uid; null when there is none.
 */
export async function defaultRecord(q: SqlQuerier, type: string): Promise<string | null> {
  return (await defaultRecordChoice(q, type))?.uid ?? null;
}

/** The default preview record and why it was chosen; null when the type has no records. */
export interface DefaultRecordChoice {
  uid: string;
  source: 'newest-issue' | 'first-record';
  /** newest-issue: the issue whose impacted record it is. */
  issueUid?: string;
}

export async function defaultRecordChoice(q: SqlQuerier, type: string): Promise<DefaultRecordChoice | null> {
  const b = await resolveBoundType(q, type);
  const fromIssue = await q.query<{ id: string; issue: string }>(
    `SELECT TOP 1 i.impactedObjectId AS id, i.uid AS issue FROM ${ISSUE_TABLE} i JOIN ${b.table} r ON r.uid = i.impactedObjectId WHERE i.impactedObjectType = ? ORDER BY i.ID DESC`,
    [type],
  );
  if (fromIssue[0]?.id) return { uid: String(fromIssue[0].id), source: 'newest-issue', ...(fromIssue[0].issue ? { issueUid: String(fromIssue[0].issue) } : {}) };
  const first = await q.query<{ uid: string }>(`SELECT TOP 1 uid FROM ${b.table} ORDER BY uid`);
  return first[0]?.uid ? { uid: String(first[0].uid), source: 'first-record' } : null;
}

/** Records of the bound type for the "Run on" picker, optionally filtered by a uid prefix or label text. */
export async function listRecords(q: SqlQuerier, type: string, search = '', limit = 20): Promise<RecordOption[]> {
  const b = await resolveBoundType(q, type);
  const props = await listProperties(q, b.className);
  const names = new Set(props.map((p) => p.name));
  const shown = LABEL_FIELDS.filter((f) => names.has(f)).slice(0, 3);
  const top = Math.max(1, Math.min(100, Math.floor(limit)));
  const cols = ['uid', ...shown].join(', ');
  const s = search.trim();
  const rows = s
    ? await q.query<Record<string, unknown>>(
        `SELECT TOP ${top} ${cols} FROM ${b.table} WHERE uid %STARTSWITH ?${names.has('name') ? ' OR name %STARTSWITH ?' : ''} ORDER BY uid`,
        names.has('name') ? [s, s] : [s],
      )
    : await q.query<Record<string, unknown>>(`SELECT TOP ${top} ${cols} FROM ${b.table} ORDER BY uid`);
  return rows.map((r) => {
    const fields: Record<string, unknown> = {};
    for (const f of shown) fields[f] = r[f];
    const extra = shown.map((f) => r[f]).filter((v) => v !== '' && v !== null && v !== undefined);
    return { uid: String(r.uid), label: [String(r.uid), ...extra.map(String)].join(' · '), fields };
  });
}
