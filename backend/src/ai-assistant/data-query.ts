/**
 * Ask the SCO AI Assistant a question about the data (the data-query skill):
 * its query_data tool writes read-only SQL, runs it in SCO and summarises the
 * result. This is the same call decision SQL generation makes
 * (AssistantSqlGenerator.runRaw), but for an open question: every query the
 * assistant ran is returned (not just one), and a clarification it asks back is
 * passed on instead of being treated as a failure.
 *
 * The credentials are checked first: without them the assistant cannot answer,
 * and the user must be told so rather than wait for a timeout.
 */
import type { SqlQuerier } from '../iris/schema-ops.js';
import { aiCredentialsState } from './ai-readiness-ops.js';
import {
  NOT_CONFIGURED_MESSAGE,
  NOT_INSTALLED_MESSAGE,
  RUN_QUERY_LINE,
  cleanSql,
  isSuccessfulOutput,
  queryDataOutputs,
  type QueryDataOutput,
} from '../process/sql/assistant-generator.js';
import { SqlGenerationError } from '../process/sql/generator-port.js';
import { analyzeStatement, outputColumns, SqlCheckError, DEFAULT_ALLOWED_SCHEMAS } from '../process/sql/statement.js';

/** Cell text longer than this is cut, so a wide result does not flood the conversation. */
export const CELL_MAX = 200;

export interface DataQueryRequest {
  /** The refined question, naming objects, fields and stored values. */
  question: string;
}

export interface DataQueryResult {
  /** The query, as the assistant restated it for its data tool. */
  question: string;
  sql: string;
  /** The assistant's plain-language account of the SQL. */
  sqlSummary: string | null;
  /** The assistant's plain-language account of the result (the answer). */
  dataSummary: string | null;
  columns: string[];
  /** At most 50 rows (SCO's cap), cells cut at CELL_MAX characters. */
  rows: Record<string, unknown>[];
  totalRows: number;
  /** The Workbench's own check of the SQL the assistant ran. */
  check: { readOnly: boolean; schemasAllowed: boolean; note?: string };
}

export type DataQueryOutcome =
  /** The SCO AI Assistant cannot run: not installed in SCO, or installed without credentials. */
  | { configured: false; reason: 'not-installed' | 'not-configured'; message: string }
  | {
      configured: true;
      ok: true;
      results: DataQueryResult[];
      /** The assistant's prose answer (shown only as context; the rows are the data). */
      answer: string | null;
      /** A question the assistant asked back, when it did not run a query. */
      clarification: string | null;
      requestText: string;
    }
  | { configured: true; ok: false; reason: string; message: string; clarification: string | null; requestText: string };

/**
 * The request text: the user's refined question first, as a question to look up
 * (asked to "write a SELECT", the assistant tends to answer with SQL in prose and
 * run nothing — seen live), then the fixed read-only rules.
 */
export function renderDataQuestion(req: DataQueryRequest): string {
  const question = req.question.replace(/\s*[\r\n]+\s*/g, ' ').trim();
  if (!question) throw new SqlGenerationError('The question is empty.', 'failed');
  return [
    question,
    'Look it up in the Supply Chain Orchestrator data with one read-only SQL query, and run it.',
    'Use GETDATE() for the current date and time.',
    'Do not create, change or delete anything.',
  ].join('\n');
}

function asObject(v: unknown): Record<string, unknown> | null {
  if (typeof v === 'string') {
    try {
      return asObject(JSON.parse(v));
    } catch {
      return null;
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function cut(v: unknown): unknown {
  return typeof v === 'string' && v.length > CELL_MAX ? `${v.slice(0, CELL_MAX)}…` : v;
}

/** The select-list names of the SQL, else "column 1", "column 2", … for the positional cells. */
export function columnNames(sql: string, width: number): string[] {
  let names: string[] | null = null;
  try {
    names = outputColumns(analyzeStatement(sql, DEFAULT_ALLOWED_SCHEMAS));
  } catch {
    names = null;
  }
  return Array.from({ length: width }, (_, i) => (names?.[i]?.trim() ? names[i]! : `column ${i + 1}`));
}

/** Is the SQL one read-only SELECT on the data-model schemas? (It already ran; this tells the user.) */
export function checkRanSql(sql: string): DataQueryResult['check'] {
  try {
    analyzeStatement(sql, DEFAULT_ALLOWED_SCHEMAS);
    return { readOnly: true, schemasAllowed: true };
  } catch (err) {
    if (!(err instanceof SqlCheckError)) throw err;
    // A table outside the data model is still a read; anything else is not a plain SELECT.
    const outsideModel = err.reason === 'schema-not-allowed' || err.reason === 'unqualified-table';
    return { readOnly: outsideModel, schemasAllowed: false, note: err.message };
  }
}

function toResult(o: QueryDataOutput): DataQueryResult {
  const sql = cleanSql(o.sql ?? '');
  let positional: Record<string, unknown>[] = [];
  try {
    const parsed = typeof o.data === 'string' && o.data.trim() ? (JSON.parse(o.data) as unknown) : [];
    positional = Array.isArray(parsed) ? parsed.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object') : [];
  } catch {
    positional = [];
  }
  // Name the columns from the select list even when no row came back.
  let selected = 0;
  try {
    selected = outputColumns(analyzeStatement(sql, DEFAULT_ALLOWED_SCHEMAS))?.length ?? 0;
  } catch {
    selected = 0;
  }
  const width = positional.reduce((w, r) => Math.max(w, Object.keys(r).length), selected);
  const columns = columnNames(sql, width);
  // pandas row objects are keyed "0", "1", … in select-list order.
  const rows = positional.map((r) => Object.fromEntries(columns.map((c, i) => [c, cut(r[String(i)] ?? null)])));
  const total = Number(o.total_num_of_rows);
  return {
    question: o.question?.trim() ?? '',
    sql,
    sqlSummary: o.sql_summary?.trim() || null,
    dataSummary: o.data_summary?.trim() || null,
    columns,
    rows,
    totalRows: Number.isFinite(total) ? total : rows.length,
    check: checkRanSql(sql),
  };
}

/** Read every successful query, the prose answer and any clarification out of a RunAIAssistant result. */
export function readDataAnswer(raw: unknown): { results: DataQueryResult[]; answer: string | null; clarification: string | null } {
  const top = asObject(raw);
  if (!top) throw new SqlGenerationError('The SCO AI Assistant answered something that is not JSON.', 'failed');
  const response = asObject(top.response) ?? top;
  const status = typeof response.Status === 'string' ? response.Status : '';
  if (status === 'CredsError') throw new SqlGenerationError(NOT_CONFIGURED_MESSAGE, 'not-configured');
  if (status) throw new SqlGenerationError(typeof response.Message === 'string' && response.Message ? response.Message : 'The SCO AI Assistant failed.', 'failed');
  const outputs = queryDataOutputs(response);
  const clarification = outputs.map((o) => o.clarification?.trim()).find((c) => !!c) ?? null;
  const answer = typeof response.assistant_answer === 'string' && response.assistant_answer.trim() ? response.assistant_answer.trim() : null;
  return { results: outputs.filter(isSuccessfulOutput).map(toResult), answer, clarification };
}

/** What the tool needs: the credentials check, and one raw assistant request. */
export interface DataQueryDeps {
  sql: SqlQuerier;
  ask: (requestText: string) => Promise<string>;
}

export async function askDataQuestion(deps: DataQueryDeps, req: DataQueryRequest): Promise<DataQueryOutcome> {
  const state = await aiCredentialsState(deps.sql);
  if (state === 'not-installed') return { configured: false, reason: 'not-installed', message: NOT_INSTALLED_MESSAGE };
  if (state === 'not-configured') return { configured: false, reason: 'not-configured', message: NOT_CONFIGURED_MESSAGE };
  const first = renderDataQuestion(req);
  let requestText = first;
  try {
    let { results, answer, clarification } = readDataAnswer(await deps.ask(requestText));
    // It sometimes only describes the SQL. Ask once more, as decision generation does;
    // a question asked back goes to the user instead.
    if (!results.length && !clarification) {
      requestText = `${first}\n${RUN_QUERY_LINE}`;
      ({ results, answer, clarification } = readDataAnswer(await deps.ask(requestText)));
    }
    if (!results.length) {
      return {
        configured: true,
        ok: false,
        reason: clarification ? 'clarification' : 'no-query',
        message: clarification
          ? 'The SCO AI Assistant asked a question back instead of running a query.'
          : 'The SCO AI Assistant answered without running a data query.',
        clarification,
        requestText,
      };
    }
    return { configured: true, ok: true, results, answer, clarification, requestText };
  } catch (err) {
    if (err instanceof SqlGenerationError) {
      if (err.reason === 'not-installed' || err.reason === 'not-configured') return { configured: false, reason: err.reason, message: err.message };
      return { configured: true, ok: false, reason: err.reason, message: err.message, clarification: null, requestText };
    }
    throw err;
  }
}
