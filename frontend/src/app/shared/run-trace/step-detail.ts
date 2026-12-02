/**
 * Turns a RunStep's free-form `input` / `output` JSON into what a step drawer
 * shows. The run-time context class writes these (design §11.2 / §13.1):
 *   - decision input: the SQL (or each clause's) with its parameter names and values;
 *   - decision output: value, clause values, named outputs, ≤10 evidence rows, ms, SQL error;
 *   - system / leaf steps: a few scalars (issueUid, impactedUid, recommendation…).
 *
 * The shapes are read TOLERANTLY — the trace is stored as text in SCO and may come
 * from an older system-class version — so anything not recognised is still shown
 * as a key/value "extra" instead of being dropped.
 */

export interface ParamView {
  readonly name: string;
  readonly value: string;
}

export interface QueryView {
  readonly title: string | null;
  readonly sql: string;
  readonly params: readonly ParamView[];
}

export interface ClauseView {
  readonly label: string;
  readonly value: string;
  readonly ms: number | null;
  readonly error: string | null;
}

export interface EvidenceView {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly total: number | null;
  readonly error: string | null;
}

export interface StepDetail {
  readonly queries: readonly QueryView[];
  readonly value: string | null;
  /** The answer query's raw first column, before mapping ("1" behind "yes"). */
  readonly raw: string | null;
  readonly clauses: readonly ClauseView[];
  readonly outputs: readonly ParamView[];
  readonly evidence: EvidenceView | null;
  readonly error: string | null;
  readonly recommendation: string | null;
  readonly extras: readonly ParamView[];
}

type Json = Record<string, unknown>;

// assignee: recorded by system classes v4, though a workflow task goes to its whole role.
const INPUT_KEYS = new Set(['sql', 'markedSql', 'params', 'parameters', 'clauses', 'query', 'assignee']);
const OUTPUT_KEYS = new Set([
  'value', 'raw', 'rows', 'clauses', 'outputs', 'evidence', 'evidenceError', 'error', 'sqlError', 'ms',
  'recommendation',
]);
const MAX_EXTRA_LEN = 300;

/** Build the drawer view of one step from its raw input and output. */
export function describeStep(rawInput: unknown, rawOutput: unknown): StepDetail {
  const input = asObject(parseJson(rawInput));
  const output = asObject(parseJson(rawOutput));
  return {
    queries: readQueries(input),
    value: 'value' in output ? displayValue(output['value']) : null,
    raw: 'raw' in output ? scalarText(output['raw']) : null,
    clauses: readClauses(output['clauses']),
    outputs: readPairs(output['outputs']),
    evidence: readEvidence(output['evidence'], output['evidenceError']),
    error: firstText(output['error'], output['sqlError']),
    recommendation: firstText(output['recommendation']),
    extras: [...extrasOf(input, INPUT_KEYS), ...extrasOf(output, OUTPUT_KEYS)],
  };
}

/** A decision value as the user reads it: '' means the node was Undetermined. */
export function displayValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '(undetermined)';
  return scalarText(value);
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const text = raw.trim();
  if (!text.startsWith('{') && !text.startsWith('[')) return raw;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return raw;
  }
}

function asObject(value: unknown): Json {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Json;
  if (typeof value === 'string' && value.trim()) return { text: value };
  return {};
}

function readQueries(input: Json): QueryView[] {
  const own = queryOf(input, null);
  const clauses = Array.isArray(input['clauses']) ? input['clauses'] : [];
  const fromClauses = clauses
    .map((c, i) => queryOf(asObject(c), clauseTitle(asObject(c), i)))
    .filter((q): q is QueryView => q !== null);
  return own ? [own, ...fromClauses] : fromClauses;
}

function queryOf(obj: Json, title: string | null): QueryView | null {
  const sql = firstText(obj['markedSql'], obj['sql'], obj['query']);
  if (!sql) return null;
  return { title, sql, params: readParams(obj['params'] ?? obj['parameters']) };
}

function clauseTitle(c: Json, index: number): string {
  const n = typeof c['clause'] === 'number' ? c['clause'] : index + 1;
  const text = firstText(c['text']);
  return text ? `Clause ${n} · ${text}` : `Clause ${n}`;
}

/** Parameters arrive as [{source|name, value}], [value…] or {name: value}. */
function readParams(raw: unknown): ParamView[] {
  if (Array.isArray(raw)) {
    return raw.map((p, i) => {
      if (p && typeof p === 'object') {
        const o = p as Json;
        const name = firstText(o['source'], o['name'], o['param']) ?? `?${i + 1}`;
        return { name, value: scalarText(o['value']) };
      }
      return { name: `?${i + 1}`, value: scalarText(p) };
    });
  }
  return readPairs(raw);
}

function readPairs(raw: unknown): ParamView[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.entries(raw as Json).map(([name, value]) => ({ name, value: scalarText(value) }));
}

function readClauses(raw: unknown): ClauseView[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((c, i) => {
    const o = asObject(c);
    return {
      label: clauseTitle(o, i),
      value: clauseValue(o['value']),
      ms: typeof o['ms'] === 'number' ? o['ms'] : null,
      error: firstText(o['error']),
    };
  });
}

/** A clause is true/false/unknown; the run time records it as 1 / 0 / "". */
function clauseValue(value: unknown): string {
  if (value === 1 || value === '1' || value === true) return 'yes';
  if (value === 0 || value === '0' || value === false) return 'no';
  return displayValue(value);
}

/** Evidence is the row array itself (run time) or {columns, rows, total, error} (preview). */
function readEvidence(raw: unknown, separateError: unknown = null): EvidenceView | null {
  if ((raw === null || raw === undefined) && !firstText(separateError)) return null;
  const obj: Json = Array.isArray(raw) ? { rows: raw } : asObject(raw);
  const rawRows = Array.isArray(obj['rows']) ? (obj['rows'] as unknown[]) : [];
  const declared = Array.isArray(obj['columns']) ? (obj['columns'] as unknown[]).map(scalarText) : [];
  const columns = declared.length ? declared : columnsOf(rawRows);
  const rows = rawRows.map((r) => rowCells(r, columns));
  const total = typeof obj['total'] === 'number' ? obj['total'] : null;
  const error = firstText(obj['error'], separateError);
  if (!rows.length && !error && total === null) return null;
  return { columns, rows, total, error };
}

function columnsOf(rows: readonly unknown[]): string[] {
  const first = rows.find((r) => r && typeof r === 'object' && !Array.isArray(r));
  if (first) return Object.keys(first as Json);
  const width = rows.reduce<number>((w, r) => (Array.isArray(r) ? Math.max(w, r.length) : w), 0);
  return Array.from({ length: width }, (_, i) => `#${i + 1}`);
}

function rowCells(row: unknown, columns: readonly string[]): string[] {
  if (Array.isArray(row)) return columns.map((_, i) => scalarText(row[i]));
  const o = asObject(row);
  return columns.map((c) => scalarText(o[c]));
}

function extrasOf(obj: Json, consumed: ReadonlySet<string>): ParamView[] {
  return Object.entries(obj)
    .filter(([k, v]) => !consumed.has(k) && v !== undefined)
    .map(([name, value]) => ({ name, value: truncate(scalarText(value), MAX_EXTRA_LEN) }));
}

function firstText(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v;
  }
  return null;
}

function scalarText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
