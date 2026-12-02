/**
 * Named-entity lookup (design §10.2.2) and column values (§10.2.3): how the words
 * a user writes ("fedx", "the Boston warehouse") are spelled in SCO's data, and in
 * which table and column.
 *
 * 1. Semantic search through SC.Workbench.AI.EntitySearch (embedded Python): the
 *    same VECTOR_DOT_PRODUCT query as the SCO AI Assistant's ContextRetriever on
 *    SC_Core_AI_Vector.NER (k = 15, threshold 0.3), plus the score.
 * 2. Lexical fallback when embeddings are unavailable (no credentials, provider
 *    down, system class missing): exact and prefix matches on the indexed value,
 *    case-insensitive, plain SQL.
 * 3. Live check: each candidate must still exist in its source column (the index
 *    is refreshed asynchronously). The check also returns the value EXACTLY as
 *    stored: SCO's ReverseIndexTask indexes `SELECT DISTINCT col`, which IRIS
 *    folds to upper case under the default SQLUPPER collation (NER holds 'FEDEX'
 *    while the row holds 'FedEx' — verified on the local SCO).
 *
 * Identifiers never come from the caller unchecked: every table and column is
 * validated against INFORMATION_SCHEMA (schema SC_Data only) before it is put into
 * SQL text; values are always bound parameters.
 */
import type { NativeClient } from '../iris/native-client.js';
import type { SqlQuerier } from '../iris/schema-ops.js';
import { ValidationError } from '../iris/iris-error.js';
import { ENTITY_SEARCH_CLASS } from '../process/system-classes-ai.js';
import { classExists } from './context-refresh.js';

export const NER_K = 15;
export const NER_THRESHOLD = 0.3;
/** Candidates within this score of the best one count as "close" (an ambiguity). */
export const CLOSE_MARGIN = 0.1;
/** The only schema whose columns the lookups may read. */
export const DATA_SCHEMA = 'SC_Data';
export const COLUMN_VALUES_LIMIT = 50;
const MAX_TERMS = 10;
const IDENT = /^[A-Za-z][A-Za-z0-9_]*$/;

export interface EntityDeps {
  native: NativeClient;
  sql: SqlQuerier;
}

export interface EntityMatch {
  term: string;
  /** e.g. SC_Data.Supplier */
  table: string;
  column: string;
  /** The value exactly as stored in the column (use this in the precise question). */
  value: string;
  /** The value as the NER index holds it (SCO stores it upper-cased). */
  indexedValue: string;
  /** Semantic similarity (dot product), or null for a lexical match. */
  score: number | null;
  match: 'semantic' | 'exact' | 'prefix';
}

export type TermKind = 'clear' | 'same-column' | 'cross-column' | 'none';

export interface TermAnalysis {
  term: string;
  kind: TermKind;
  best: EntityMatch | null;
  /** The close candidates the user should choose between (just `best` when clear). */
  options: EntityMatch[];
  /** A ready question for ask_user_question when the term is ambiguous. */
  question?: string;
}

export interface EntitySearchResult {
  method: 'semantic' | 'lexical';
  /** Why the semantic search was not used. */
  fallbackReason?: string;
  results: EntityMatch[];
  terms: TermAnalysis[];
  /** Candidates dropped because their value is no longer in the column. */
  dropped: number;
}

export interface EntitySearchInput {
  terms: string[];
  table?: string;
  column?: string;
}

interface RawCandidate {
  term: string;
  table: string;
  column: string;
  value: string;
  score: number | null;
  match: EntityMatch['match'];
}

// ── catalog ─────────────────────────────────────────────────────────────

interface CatalogColumn {
  table: string;
  column: string;
  dataType: string;
}

/** Split "SC_Data.Supplier" / "Supplier" into schema + table, and check both are identifiers. */
export function parseTableName(input: string): { schema: string; table: string } {
  const raw = input.trim();
  const parts = raw.split('.');
  const [schema, table] = parts.length === 1 ? [DATA_SCHEMA, parts[0]!] : parts.length === 2 ? [parts[0]!, parts[1]!] : ['', ''];
  if (!IDENT.test(schema) || !IDENT.test(table)) {
    throw new ValidationError(`"${input}" is not a table name (expected e.g. SC_Data.Supplier).`);
  }
  if (schema.toLowerCase() !== DATA_SCHEMA.toLowerCase()) {
    throw new ValidationError(`Only ${DATA_SCHEMA} tables can be looked up; "${input}" is not one.`);
  }
  return { schema: DATA_SCHEMA, table };
}

/** Find a column in the SC_Data catalog (case-insensitive), with its real spelling. Null when absent. */
export async function findCatalogColumn(sql: SqlQuerier, table: string, column: string): Promise<CatalogColumn | null> {
  if (!IDENT.test(column)) throw new ValidationError(`"${column}" is not a column name.`);
  const { table: t } = parseTableName(table);
  const rows = await sql.query<{ TABLE_NAME?: unknown; COLUMN_NAME?: unknown; DATA_TYPE?: unknown }>(
    'SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND UPPER(TABLE_NAME) = ? AND UPPER(COLUMN_NAME) = ?',
    [DATA_SCHEMA, t.toUpperCase(), column.toUpperCase()],
  );
  const row = rows[0];
  if (!row?.TABLE_NAME || !row.COLUMN_NAME) return null;
  return { table: `${DATA_SCHEMA}.${String(row.TABLE_NAME)}`, column: String(row.COLUMN_NAME), dataType: String(row.DATA_TYPE ?? '') };
}

// ── column values ───────────────────────────────────────────────────────

export interface ColumnValuesInput {
  table: string;
  column: string;
  /** Optional prefix (SQL %STARTSWITH, case-insensitive under SCO's default collation). */
  search?: string;
}

export interface ColumnValuesResult {
  table: string;
  column: string;
  values: unknown[];
  /** True when the limit was reached (there may be more distinct values). */
  truncated: boolean;
}

/** The catalog-validated `SELECT DISTINCT TOP 50` of design §10.2.3. Exported for tests. */
export function columnValuesSql(col: CatalogColumn, withSearch: boolean): string {
  const { table } = parseTableName(col.table);
  if (!IDENT.test(col.column)) throw new ValidationError(`"${col.column}" is not a column name.`);
  return (
    `SELECT DISTINCT TOP ${COLUMN_VALUES_LIMIT} %EXACT(${col.column}) AS value FROM ${DATA_SCHEMA}.${table} ` +
    `WHERE ${col.column} IS NOT NULL${withSearch ? ` AND ${col.column} %STARTSWITH ?` : ''} ORDER BY value`
  );
}

/** Distinct values in use for a column the NER index doesn't cover, spelled as stored. */
export async function columnValues(sql: SqlQuerier, input: ColumnValuesInput): Promise<ColumnValuesResult> {
  const col = await findCatalogColumn(sql, input.table, input.column);
  if (!col) {
    throw new ValidationError(
      `${input.table}.${input.column} is not a column of the SCO data model (${DATA_SCHEMA}). Check the object and field with sco_get_data_object.`,
    );
  }
  const search = input.search?.trim() ?? '';
  const rows = await sql.query<{ value?: unknown }>(columnValuesSql(col, search !== ''), search ? [search] : []);
  const values = rows.map((r) => r.value).filter((v) => v !== null && v !== undefined && v !== '');
  return { table: col.table, column: col.column, values, truncated: rows.length >= COLUMN_VALUES_LIMIT };
}

// ── entity search ───────────────────────────────────────────────────────

function cleanTerms(terms: readonly string[]): string[] {
  const out = [...new Set(terms.map((t) => (typeof t === 'string' ? t.trim() : '')).filter(Boolean))];
  if (!out.length) throw new ValidationError('Give at least one term to look up.');
  if (out.length > MAX_TERMS) throw new ValidationError(`Look up at most ${MAX_TERMS} terms at a time.`);
  return out;
}

/** NER metadata arrives as a JSON string, or already parsed (Atelier auto-parses JSON-looking strings). */
export function parseNerMetadata(raw: unknown): { table: string; column: string } {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = {};
    }
  }
  const o = (obj && typeof obj === 'object' ? obj : {}) as Record<string, unknown>;
  return { table: String(o.table ?? ''), column: String(o.column ?? '') };
}

interface SemanticOutcome {
  ok: boolean;
  candidates: RawCandidate[];
  reason?: string;
}

/** Ask SC.Workbench.AI.EntitySearch. A failure that a lexical search can cover comes back as ok:false. */
export function semanticSearch(native: NativeClient, terms: string[], table: string, column: string): SemanticOutcome {
  if (!classExists(native, ENTITY_SEARCH_CLASS)) {
    return { ok: false, candidates: [], reason: 'The Workbench AI system classes are not installed in SCO.' };
  }
  const raw = String(native.callValue(ENTITY_SEARCH_CLASS, 'Search', JSON.stringify(terms), table, column, NER_K, NER_THRESHOLD, ''));
  let parsed: { ok?: unknown; results?: unknown; reason?: unknown; message?: unknown };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return { ok: false, candidates: [], reason: 'SCO answered the entity search with a non-JSON result.' };
  }
  if (parsed.ok !== true) {
    if (parsed.reason === 'bad-request') throw new ValidationError(String(parsed.message ?? 'Bad entity search request.'));
    return { ok: false, candidates: [], reason: String(parsed.message ?? parsed.reason ?? 'Entity search failed.') };
  }
  const results = Array.isArray(parsed.results) ? (parsed.results as Record<string, unknown>[]) : [];
  return {
    ok: true,
    candidates: results
      .map((r) => ({
        term: String(r.term ?? ''),
        table: String(r.table ?? ''),
        column: String(r.column ?? ''),
        value: String(r.value ?? ''),
        score: Number.isFinite(Number(r.score)) ? Number(r.score) : null,
        match: 'semantic' as const,
      }))
      .filter((c) => c.term && c.table && c.column && c.value && (c.score ?? 0) > NER_THRESHOLD),
  };
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** SQLCODE -30 on the NER table: SCO has never built its AI index on this instance. */
function isMissingNerTable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /SQLCODE:?\s*-30\b/.test(msg) && /NER/i.test(msg);
}

/** Exact and prefix matches on the indexed value, case-insensitive (no AI); none before SCO's first index. */
export async function lexicalSearch(sql: SqlQuerier, terms: string[], table: string, column: string): Promise<RawCandidate[]> {
  const out: RawCandidate[] = [];
  for (const term of terms) {
    const filters: string[] = [];
    const params: unknown[] = [`${escapeLike(term)}%`];
    for (const [key, value] of [['table', table], ['column', column]] as const) {
      if (!value) continue;
      filters.push(" AND metadata LIKE ? ESCAPE '\\'");
      // The same fragment SCO's _build_metadata_filter matches: Python's json.dumps
      // writes `"table": "SC_Data.Supplier"`, with a space after the colon.
      params.push(`%${escapeLike(`${JSON.stringify(key)}: ${JSON.stringify(value)}`)}%`);
    }
    let rows: { document?: unknown; metadata?: unknown }[];
    try {
      rows = await sql.query<{ document?: unknown; metadata?: unknown }>(
        `SELECT TOP ${NER_K * 4} document, metadata FROM SC_Core_AI_Vector.NER WHERE document LIKE ? ESCAPE '\\'${filters.join('')}`,
        params,
      );
    } catch (err) {
      // SCO creates the NER table the first time it indexes its AI context: until then nothing is indexed.
      if (isMissingNerTable(err)) return [];
      throw err;
    }
    const lower = term.toLowerCase();
    const matches = rows
      .map((r) => {
        const value = String(r.document ?? '');
        const meta = parseNerMetadata(r.metadata);
        const match: RawCandidate['match'] = value.toLowerCase() === lower ? 'exact' : 'prefix';
        return { term, table: meta.table, column: meta.column, value, score: null, match };
      })
      .filter((c) => c.value && c.table && c.column && c.value.toLowerCase().startsWith(lower))
      .sort((a, b) => Number(b.match === 'exact') - Number(a.match === 'exact') || a.value.length - b.value.length)
      .slice(0, NER_K);
    out.push(...matches);
  }
  return out;
}

/**
 * Keep the candidates whose value is still in its column, and attach the exact
 * stored spelling. One query per (table, column); identifiers are validated
 * against the catalog first, values are bound.
 */
export async function liveCheck(sql: SqlQuerier, candidates: RawCandidate[]): Promise<{ kept: EntityMatch[]; dropped: number }> {
  const groups = new Map<string, RawCandidate[]>();
  for (const c of candidates) {
    const key = `${c.table.toUpperCase()}|${c.column.toUpperCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const kept: EntityMatch[] = [];
  let dropped = 0;
  for (const group of groups.values()) {
    const first = group[0]!;
    let col: CatalogColumn | null = null;
    try {
      col = await findCatalogColumn(sql, first.table, first.column);
    } catch {
      col = null;
    }
    if (!col) {
      dropped += group.length;
      continue;
    }
    const values = [...new Set(group.map((c) => c.value))];
    const rows = await sql.query<{ v?: unknown }>(
      `SELECT DISTINCT %EXACT(${col.column}) AS v FROM ${col.table} WHERE ${col.column} IN (${values.map(() => '?').join(', ')})`,
      values,
    );
    const stored = new Map<string, string>();
    for (const r of rows) {
      const v = String(r.v ?? '');
      if (v && !stored.has(v.toUpperCase())) stored.set(v.toUpperCase(), v);
    }
    for (const c of group) {
      const exact = stored.get(c.value.toUpperCase());
      if (exact === undefined) {
        dropped += 1;
        continue;
      }
      kept.push({ term: c.term, table: col.table, column: col.column, value: exact, indexedValue: c.value, score: c.score, match: c.match });
    }
  }
  return { kept, dropped };
}

function compareMatches(a: EntityMatch, b: EntityMatch): number {
  const rank = (m: EntityMatch) => (m.match === 'exact' ? 2 : m.match === 'prefix' ? 1 : 0);
  return (b.score ?? -1) - (a.score ?? -1) || rank(b) - rank(a) || a.value.length - b.value.length || a.value.localeCompare(b.value);
}

/** Classify one term's matches: clear, several in the same column, several across columns, or none. Pure. */
export function analyseTerm(term: string, matches: readonly EntityMatch[]): TermAnalysis {
  const sorted = [...matches].sort(compareMatches);
  const best = sorted[0];
  if (!best) return { term, kind: 'none', best: null, options: [] };
  const close =
    best.score !== null
      ? sorted.filter((m) => m.score !== null && m.score >= best.score! - CLOSE_MARGIN)
      : sorted.filter((m) => m.match === best.match);
  // The same stored value reached twice (e.g. indexed under two spellings) is one option.
  const options = close.filter(
    (m, i) => close.findIndex((o) => o.table === m.table && o.column === m.column && o.value === m.value) === i,
  );
  if (options.length === 1) return { term, kind: 'clear', best, options };
  const sameColumn = options.every((m) => m.table === best.table && m.column === best.column);
  if (sameColumn) {
    return {
      term,
      kind: 'same-column',
      best,
      options,
      question: `Which ${best.table}.${best.column} do you mean by "${term}"? ${options.map((m) => `'${m.value}'`).join(', ')}`,
    };
  }
  return {
    term,
    kind: 'cross-column',
    best,
    options,
    question: `"${term}" matches values in several places: ${options.map((m) => `${m.table}.${m.column} = '${m.value}'`).join('; ')}. Which kind of thing do you mean?`,
  };
}

/** sco_search_entities: semantic search with a lexical fallback, then the live check. */
export async function searchEntities(deps: EntityDeps, input: EntitySearchInput): Promise<EntitySearchResult> {
  const terms = cleanTerms(input.terms);
  let table = '';
  if (input.table?.trim()) {
    const t = parseTableName(input.table);
    table = `${t.schema}.${t.table}`;
  }
  const column = input.column?.trim() ?? '';
  if (column && !IDENT.test(column)) throw new ValidationError(`"${column}" is not a column name.`);

  let method: EntitySearchResult['method'] = 'semantic';
  let fallbackReason: string | undefined;
  let candidates: RawCandidate[];
  let semantic: SemanticOutcome;
  try {
    semantic = semanticSearch(deps.native, terms, table, column);
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    semantic = { ok: false, candidates: [], reason: `SCO could not run the semantic search: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (semantic.ok) {
    candidates = semantic.candidates;
  } else {
    method = 'lexical';
    fallbackReason = semantic.reason;
    candidates = await lexicalSearch(deps.sql, terms, table, column);
  }
  const { kept, dropped } = await liveCheck(deps.sql, candidates);
  const results = [...kept].sort((a, b) => terms.indexOf(a.term) - terms.indexOf(b.term) || compareMatches(a, b));
  return {
    method,
    ...(fallbackReason ? { fallbackReason } : {}),
    results,
    terms: terms.map((t) => analyseTerm(t, kept.filter((m) => m.term === t))),
    dropped,
  };
}
