/**
 * The exact columns a decision's SQL should use, written into the SCO AI Assistant
 * request as one line ("Use these exact table and column names …").
 *
 * Why: the SCO AI Assistant's own schema context (SC_Core_AI_Vector.DDL, built by
 * ProcessDDLTask → IRISIndexer.vectorize_ddls) is pruned for data questions: an
 * empty table is listed with no columns ("Table is empty or not populated"), and a
 * populated one only with the columns that hold data. A decision is built before its
 * data exists, so the assistant would guess column names.
 *
 * Why in the question, and short: in SCO AI Assistant 1.0.1 a request passes through
 * a planner and the DataAccessAgent, which reword it before the SQL step. A Langfuse
 * trace (2026-10-29) showed RunAIAssistant's additionalContext cut down to its first
 * sentence and then dropped, while a short column list inside the request ("Include
 * the record's uid and these columns: …") reached the SQL step intact. So this line
 * names only what the SQL needs: the columns the Workbench AI mapped the question to
 * (`fields`, checked against INFORMATION_SCHEMA — the same source SCO's indexer
 * reads), and the foreign keys that join the tables involved.
 */
import type { SqlQuerier } from '../../iris/schema-ops.js';

/** At most this many tables, and this many characters on the line: the request stays short enough to survive. */
export const SCHEMA_MAX_TABLES = 10;
export const SCHEMA_MAX_CHARS = 1_200;
/** Real columns listed when a mapped field does not exist. */
const COLUMN_LIST_MAX = 60;

const IDENT = /^[A-Za-z][A-Za-z0-9_]*$/;

export interface SchemaContextRequest {
  /** Tables known to be used ("SC_Data.SupplyShipmentLine", or "SupplyShipmentLine" for SC_Data). */
  tables: readonly string[];
  /** Columns the Workbench AI mapped the question to ("SupplyShipmentLine.quantityShipped", or with the schema). */
  fields: readonly string[];
  /** The question text: any SC_Data table named in it is added. */
  text: string;
}

/** A mapped field that does not exist, with the columns its table does have. */
export interface UnknownField {
  field: string;
  table: string;
  /** The table's columns (empty: there is no such table). */
  columns: string[];
}

export interface SchemaContext {
  /** The line for the request ('' when there is nothing worth saying). */
  line: string;
  /** The tables looked at, in order, in SCO's spelling. */
  tables: string[];
  /** Mapped fields that SCO does not have: the request is not sent until they are fixed. */
  unknown: UnknownField[];
}

interface ColumnRow {
  TABLE_SCHEMA: string;
  TABLE_NAME: string;
  COLUMN_NAME: string;
  DATA_TYPE: string;
}

interface ForeignKeyRow {
  TABLE_SCHEMA: string;
  TABLE_NAME: string;
  COLUMN_NAME: string;
  REFERENCED_TABLE_SCHEMA: string;
  REFERENCED_TABLE_NAME: string;
  REFERENCED_COLUMN_NAME: string;
}

/** "SupplyShipmentLine" → "SC_Data.SupplyShipmentLine"; anything that is not a table name → null. */
export function qualifyTable(name: string): string | null {
  const parts = name.trim().split('.');
  if (parts.length === 2 && parts.every((p) => IDENT.test(p))) return `${parts[0]}.${parts[1]}`;
  return parts.length === 1 && IDENT.test(parts[0]!) ? `SC_Data.${parts[0]}` : null;
}

/** "SupplyShipmentLine.quantityShipped" → { table: "SC_Data.SupplyShipmentLine", column }; with the schema too; else null. */
export function qualifyField(name: string): { table: string; column: string } | null {
  const parts = name.trim().split('.');
  if (!parts.every((p) => IDENT.test(p))) return null;
  if (parts.length === 2) return { table: `SC_Data.${parts[0]}`, column: parts[1]! };
  if (parts.length === 3) return { table: `${parts[0]}.${parts[1]}`, column: parts[2]! };
  return null;
}

/** The SC_Data tables named as whole words in a text ("…the SupplyShipmentLine records…"). */
export function tablesNamedIn(text: string, known: readonly string[]): string[] {
  return known.filter((t) => new RegExp(`(^|[^A-Za-z0-9_])${t}([^A-Za-z0-9_]|$)`).test(text)).map((t) => `SC_Data.${t}`);
}

const same = (a: string, b: string) => a.toUpperCase() === b.toUpperCase();

/** Read the tables and columns a question uses and write the request's schema line. */
export async function buildSchemaContext(q: SqlQuerier, req: SchemaContextRequest): Promise<SchemaContext> {
  const known = (await q.query<{ TABLE_NAME: string }>(`SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = 'SC_Data'`)).map((r) =>
    String(r.TABLE_NAME),
  );
  const exact = new Map(known.map((k) => [k.toUpperCase(), k]));
  // "supplier" → SC_Data.Supplier: the spelling SCO has.
  const spell = (t: string): string => {
    const [schema, name] = t.split('.') as [string, string];
    return same(schema, 'SC_Data') && exact.has(name.toUpperCase()) ? `SC_Data.${exact.get(name.toUpperCase())}` : t;
  };
  const fields = req.fields.flatMap((f) => {
    const q2 = qualifyField(f);
    return q2 ? [{ given: f.trim(), table: spell(q2.table), column: q2.column }] : [{ given: f.trim(), table: '', column: '' }];
  });
  const wanted: string[] = [];
  const add = (t: string | null) => {
    if (!t) return;
    const s = spell(t);
    if (!wanted.some((w) => same(w, s))) wanted.push(s);
  };
  for (const t of req.tables) add(qualifyTable(t));
  for (const f of fields) if (f.table) add(f.table);
  for (const t of tablesNamedIn(req.text, known)) add(t);
  const tables = wanted.slice(0, SCHEMA_MAX_TABLES);
  if (!tables.length) return { line: '', tables: [], unknown: fields.filter((f) => !f.table).map((f) => ({ field: f.given, table: '', columns: [] })) };

  const bySchema = new Map<string, string[]>();
  for (const t of tables) {
    const [schema, name] = t.split('.') as [string, string];
    bySchema.set(schema, [...(bySchema.get(schema) ?? []), name]);
  }
  const columns: ColumnRow[] = [];
  const keys: ForeignKeyRow[] = [];
  for (const [schema, names] of bySchema) {
    const list = names.join(',');
    columns.push(
      ...(await q.query<ColumnRow>(
        `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME %INLIST $LISTFROMSTRING(?) ORDER BY TABLE_NAME, ORDINAL_POSITION`,
        [schema, list],
      )),
    );
    keys.push(
      ...(await q.query<ForeignKeyRow>(
        `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME %INLIST $LISTFROMSTRING(?) AND REFERENCED_TABLE_NAME IS NOT NULL`,
        [schema, list],
      )),
    );
  }
  return formatSchemaLine(tables, fields, columns, keys);
}

/** The line, and the mapped fields SCO does not have. */
export function formatSchemaLine(
  tables: readonly string[],
  fields: readonly { given: string; table: string; column: string }[],
  columns: readonly ColumnRow[],
  keys: readonly ForeignKeyRow[],
): SchemaContext {
  const inTable = (t: string) => (r: { TABLE_SCHEMA: string; TABLE_NAME: string }) => same(`${r.TABLE_SCHEMA}.${r.TABLE_NAME}`, t);
  const unknown: UnknownField[] = [];
  const parts: string[] = [];
  const seen = new Set<string>();
  const push = (part: string) => {
    if (!seen.has(part.toUpperCase())) (seen.add(part.toUpperCase()), parts.push(part));
  };
  const fkOf = (t: string, column: string) => keys.find((k) => inTable(t)(k) && same(k.COLUMN_NAME, column));
  const describe = (t: string, c: ColumnRow) => {
    const fk = fkOf(t, c.COLUMN_NAME);
    return `${c.TABLE_SCHEMA}.${c.TABLE_NAME}.${c.COLUMN_NAME} (${c.DATA_TYPE}${fk ? `, references ${fk.REFERENCED_TABLE_SCHEMA}.${fk.REFERENCED_TABLE_NAME}.${fk.REFERENCED_COLUMN_NAME}` : ''})`;
  };
  // The columns the Workbench AI mapped the question to, exactly as SCO spells them.
  for (const f of fields) {
    const own = f.table ? columns.filter(inTable(f.table)) : [];
    const col = own.find((c) => same(c.COLUMN_NAME, f.column));
    if (!col) {
      unknown.push({ field: f.given, table: f.table, columns: own.map((c) => c.COLUMN_NAME).slice(0, COLUMN_LIST_MAX) });
      continue;
    }
    push(describe(f.table, col));
  }
  // The foreign keys that join the tables involved, so joins use the real key columns.
  for (const t of tables) {
    for (const k of keys.filter(inTable(t))) {
      if (!tables.some((o) => same(o, `${k.REFERENCED_TABLE_SCHEMA}.${k.REFERENCED_TABLE_NAME}`))) continue;
      const col = columns.find((c) => inTable(t)(c) && same(c.COLUMN_NAME, k.COLUMN_NAME));
      if (col) push(describe(t, col));
    }
  }
  const described = tables.filter((t) => columns.some(inTable(t)));
  if (!parts.length) return { line: '', tables: described, unknown };
  const head = 'Use these exact table and column names (the tables may have no data yet): ';
  let line = head;
  for (const [i, part] of parts.entries()) {
    const next = `${i ? '; ' : ''}${part}`;
    if (line.length + next.length + 1 > SCHEMA_MAX_CHARS) break;
    line += next;
  }
  return { line: `${line}.`, tables: described, unknown };
}
