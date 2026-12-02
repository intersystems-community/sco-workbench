/**
 * Stage-2 SQL generator: the SCO AI Assistant (design §9.3).
 *
 * One stateless request per call — an empty history and a throwaway session uid —
 * rendered from fixed templates (`renderAssistantRequest`), sent to
 * `SC.Core.AI.API.AssistantAPIImpl.RunAIAssistant` over a fresh Native connection.
 * Only the structured tool output is read, never the prose answer: the
 * `query_data` entries of `response.details[*].tool_outputs[*]`
 * (`extractAssistantSql`). Exactly one successful query is expected; when the
 * assistant split the request into several, it is retried once with "Use a single
 * query.". Any other failure except missing credentials is retried once too
 * (design §16) — the assistant is non-deterministic (A1): live, the same scalar
 * request once came back as prose without running a query, and next time ran it.
 *
 * Verified on the local SCO (isc_sc_ai 1.0.1, 2026-10-15):
 * - RunAIAssistant returns `{"response": {...}, "spans": [...]}`; a credentials
 *   problem is `{"response": {"Status": "CredsError", "Message": …}}`, any other
 *   failure `{"response": {"Status": "Error", …}}`.
 * - A query_data tool output is FLAT: `{tool_name: "query_data", question, data,
 *   data_summary, sql, sql_summary, clarification, total_num_of_rows,
 *   returned_num_of_rows}`. Its `error` field is dropped by SCO's
 *   DataQueryToolOutputProcessor, so a failed query shows as an empty `sql` (it
 *   never got past generation) or an empty `data_summary` (it failed to run).
 * - `data` is a JSON string of a pandas DataFrame built from row tuples, so its rows
 *   are POSITIONAL: `{"0": "CAR001", "1": "UPS"}` in select-list order, capped at 50.
 * - `sql` may end with `;` and newlines; the trailing `;` is stripped here.
 * - One real request took 314 s. The call therefore runs in a background IRIS job
 *   (SC.Workbench.AI.Generate) that is polled until the timeout, so a slow
 *   assistant never blocks the backend's event loop and can be cancelled. When that
 *   system class is not installed yet, the call falls back to a direct synchronous
 *   RunAIAssistant (which cannot be interrupted).
 */
import { randomUUID } from 'node:crypto';
import type { NativeClient } from '../../iris/native-client.js';
import { GENERATE_CLASS } from '../system-classes-ai.js';
import { classExists, isTruthyIris } from '../../ai-assistant/context-refresh.js';
import {
  SqlGenerationError,
  type GeneratedSql,
  type GenerationRequest,
  type SqlGenerator,
} from './generator-port.js';

export const ASSISTANT_CLASS = 'SC.Core.AI.API.AssistantAPIImpl';
export const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_MS = 1_000;
export const SINGLE_QUERY_LINE = 'Use a single query.';
export const RUN_QUERY_LINE = 'Run the query; do not only describe it.';
/** Failures retried once; not-configured never is. */
const RETRIED: ReadonlySet<string> = new Set(['several-queries', 'no-sql', 'failed', 'timeout']);
export const NOT_CONFIGURED_MESSAGE =
  "The SCO AI Assistant isn't configured. Ask your SCO administrator to upload the Azure OpenAI credentials.";
/** The package itself is missing: credentials alone would not help. */
export const NOT_INSTALLED_MESSAGE =
  "The SCO AI Assistant isn't installed in SCO. Ask your SCO administrator to install the SCO AI Assistant package (the SCO Community Edition already includes it), then upload its Azure OpenAI credentials.";

export const CLOSING_RULES = [
  'Use GETDATE() for the current date and time; never write a fixed date.',
  "Write the record's uid and the values given above literally, exactly as shown.",
  'Do not create, change or delete anything.',
] as const;

/** A SQL string literal, as the request shows a value ('O''Brien'). */
function sqlLiteral(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

/** One line of request text: no newlines can smuggle in extra rules. */
function oneLine(s: string): string {
  return s.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function returnLine(req: GenerationRequest): string {
  const lead = 'Return exactly one row with exactly one column named answer:';
  switch (req.answerType) {
    case 'number':
      return `${lead} the number.`;
    case 'label': {
      const labels = (req.labels ?? []).map((l) => sqlLiteral(oneLine(l)));
      if (!labels.length) throw new SqlGenerationError('A label answer needs its allowed labels.', 'failed');
      return `${lead} exactly one of: ${labels.join(', ')}.`;
    }
    case 'boolean':
    default:
      return `${lead} 1 if the answer is yes, otherwise 0.`;
  }
}

/**
 * Render the request text for one generation (design §9.3). Pure: the same
 * request always renders the same text. The three kinds share the closing rules;
 * only the precise question and the preview values change.
 */
export function renderAssistantRequest(req: GenerationRequest): string {
  const question = oneLine(req.question);
  if (!question) throw new SqlGenerationError('The precise question is empty.', 'failed');
  if (!req.recordUid.trim()) throw new SqlGenerationError('The preview record is missing.', 'failed');
  const lines: string[] = [];
  const record = `${oneLine(req.bindingType)} with uid ${sqlLiteral(req.recordUid)}`;

  if (req.kind === 'rowSet') {
    lines.push(
      'Write ONE read-only InterSystems IRIS SQL SELECT statement that lists the records described below, and run it.',
    );
    lines.push(`Records: ${question}`);
    lines.push(`The record this question is about: ${record}.`);
  } else {
    lines.push(
      'Write ONE read-only InterSystems IRIS SQL SELECT statement that answers the question below, and run it.',
    );
    lines.push(`Question: ${question}`);
    if (req.kind === 'perRecord') {
      if (!req.exampleUid?.trim()) throw new SqlGenerationError('A per-record condition needs its example record.', 'failed');
      lines.push(`The record this question is about: the record with uid ${sqlLiteral(req.exampleUid)}, one of the records found for the ${record}.`);
    } else {
      lines.push(`The record this question is about: ${record}.`);
    }
  }
  for (const note of req.memoryNotes ?? []) {
    const text = oneLine(note);
    if (text && !question.includes(text)) lines.push(`  (SCO memory: "${text}")`);
  }
  if (req.values.length) {
    lines.push('Values to use:');
    for (const v of req.values) lines.push(`- ${oneLine(v.label)}: ${sqlLiteral(v.value)}`);
  }
  // The exact columns (its own schema context omits empty tables' and columns' names): a short line, next to the others.
  if (req.schemaColumns?.trim()) lines.push(oneLine(req.schemaColumns));
  if (req.kind === 'rowSet') {
    const columns = (req.columns ?? []).map((c) => c.trim()).filter((c) => c && c.toLowerCase() !== 'uid');
    lines.push(
      columns.length
        ? `Return one row per record. Include the record's uid and these columns: ${columns.join(', ')}.`
        : "Return one row per record. Include the record's uid.",
    );
    lines.push('Do not use ORDER BY or TOP.');
  } else {
    lines.push(returnLine(req));
  }
  lines.push(...CLOSING_RULES);
  if (req.previousError?.trim()) lines.push(`The previous attempt was rejected: ${oneLine(req.previousError)} Fix that.`);
  if (req.feedback?.trim()) lines.push(`The user's feedback on the previous attempt: ${oneLine(req.feedback)}`);
  return lines.join('\n');
}

// ── response extraction ─────────────────────────────────────────────────

/** One query_data tool output, as SCO returns it. */
export interface QueryDataOutput {
  tool_name?: string;
  question?: string;
  data?: string;
  data_summary?: string;
  sql?: string;
  sql_summary?: string;
  clarification?: string;
  total_num_of_rows?: number;
  returned_num_of_rows?: number;
  /** Not sent by isc_sc_ai 1.0.1 (the transformer drops it); honoured if a later version does. */
  error?: string;
}

export interface ExtractedSql {
  sql: string;
  rows: Record<string, unknown>[];
  totalRows: number;
  /** The assistant's own plain-language account of the SQL (query_data's sql_summary). */
  summary?: string;
}

/** Strip trailing whitespace and one trailing `;` (SQLExecutor itself runs `sql.rstrip(";")`). */
export function cleanSql(sql: string): string {
  return sql.trim().replace(/;\s*$/, '').trim();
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

/** Every query_data output in a response, flat or in the `{query_data: {...}}` graph form. */
export function queryDataOutputs(response: Record<string, unknown>): QueryDataOutput[] {
  const details = Array.isArray(response.details) ? response.details : [];
  const out: QueryDataOutput[] = [];
  for (const d of details) {
    const detail = asObject(d);
    const outputs = Array.isArray(detail?.tool_outputs) ? (detail!.tool_outputs as unknown[]) : [];
    for (const o of outputs) {
      const obj = asObject(o);
      if (!obj) continue;
      if (obj.tool_name === 'query_data') out.push(obj as QueryDataOutput);
      else if (asObject(obj.query_data)) out.push({ tool_name: 'query_data', ...(asObject(obj.query_data) as QueryDataOutput) });
    }
  }
  return out;
}

function parseRows(data: unknown): Record<string, unknown>[] {
  if (typeof data !== 'string' || !data.trim()) return [];
  try {
    const parsed = JSON.parse(data) as unknown;
    return Array.isArray(parsed) ? parsed.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object') : [];
  } catch {
    return [];
  }
}

/** A query the assistant both wrote AND ran (see the module comment for why this is the test). */
export function isSuccessfulOutput(o: QueryDataOutput): boolean {
  return !!o.sql?.trim() && !!o.data_summary?.trim() && !o.error?.trim();
}

/** Same query modulo whitespace, case and a trailing `;`. */
function normalised(sql: string): string {
  return cleanSql(sql).replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Read the one generated statement out of a RunAIAssistant result: the whole
 * `{response, spans}` envelope, the bare response, or their JSON text. Throws a
 * SqlGenerationError: not-configured (CredsError), failed (Error status or junk),
 * no-sql (no successful query_data output), several-queries (more than one
 * distinct successful query).
 */
export function extractAssistantSql(raw: unknown): ExtractedSql {
  const top = asObject(raw);
  if (!top) throw new SqlGenerationError('The SCO AI Assistant answered something that is not JSON.', 'failed');
  const response = asObject(top.response) ?? top;
  const status = typeof response.Status === 'string' ? response.Status : '';
  if (status === 'CredsError') throw new SqlGenerationError(NOT_CONFIGURED_MESSAGE, 'not-configured');
  if (status) {
    const msg = typeof response.Message === 'string' && response.Message ? response.Message : 'The SCO AI Assistant failed.';
    throw new SqlGenerationError(msg, 'failed');
  }
  const outputs = queryDataOutputs(response);
  const ok = outputs.filter(isSuccessfulOutput);
  const distinct = ok.filter((o, i) => ok.findIndex((p) => normalised(p.sql!) === normalised(o.sql!)) === i);
  if (distinct.length === 0) {
    const tried = outputs.find((o) => o.sql?.trim());
    throw new SqlGenerationError(
      outputs.length === 0
        ? 'The SCO AI Assistant answered without running a data query.'
        : tried
          ? 'The SCO AI Assistant wrote SQL that did not run.'
          : 'The SCO AI Assistant could not write SQL for this question.',
      'no-sql',
    );
  }
  if (distinct.length > 1) {
    throw new SqlGenerationError(`The SCO AI Assistant split the question into ${distinct.length} queries.`, 'several-queries');
  }
  const only = distinct[0]!;
  const rows = parseRows(only.data);
  const total = Number(only.total_num_of_rows);
  const summary = only.sql_summary?.trim();
  return { sql: cleanSql(only.sql!), rows, totalRows: Number.isFinite(total) ? total : rows.length, ...(summary ? { summary } : {}) };
}

// ── the generator ───────────────────────────────────────────────────────

export interface AssistantGeneratorOptions {
  /** Per-call timeout (default 180 s). */
  timeoutMs?: number;
  /** Poll interval for the background job (default 1 s). */
  pollMs?: number;
  /** Clock, for tests. */
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

interface PollState {
  state?: string;
  chunks?: unknown;
  alive?: unknown;
}

export class AssistantSqlGenerator implements SqlGenerator {
  readonly kind = 'assistant' as const;
  private readonly timeoutMs: number;
  private readonly pollMs: number;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly native: NativeClient,
    options: AssistantGeneratorOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /**
   * One request, and ONE automatic retry when it fails (design §16): with "Use a
   * single query." when the assistant split it into several, with "Run the query."
   * when it only described SQL without running it, unchanged after a timeout or an
   * internal failure. Missing credentials are never retried.
   */
  async generate(req: GenerationRequest): Promise<GeneratedSql> {
    const first = renderAssistantRequest(req);
    try {
      return await this.once(first);
    } catch (err) {
      if (!(err instanceof SqlGenerationError) || !RETRIED.has(err.reason)) throw err;
      const hint = err.reason === 'several-queries' ? SINGLE_QUERY_LINE : err.reason === 'no-sql' ? RUN_QUERY_LINE : '';
      return this.once(hint ? `${first}\n${hint}` : first);
    }
  }

  /**
   * Send one request text and return RunAIAssistant's raw JSON, on a fresh Native
   * connection, through the background job when it is installed (timeout and
   * cancel included). Shared by decision SQL generation and the data-query tool.
   */
  async runRaw(requestText: string): Promise<string> {
    return this.native.withFreshConnection(async (client) => {
      if (!classExists(client, ASSISTANT_CLASS)) {
        throw new SqlGenerationError(NOT_INSTALLED_MESSAGE, 'not-installed');
      }
      return classExists(client, GENERATE_CLASS) ? this.viaJob(client, requestText) : this.direct(client, requestText);
    });
  }

  /** One request on a fresh Native connection (design §9.3, AJ1). */
  private async once(requestText: string): Promise<GeneratedSql> {
    const requestedAt = this.now().toISOString();
    const raw = await this.runRaw(requestText);
    const extracted = extractAssistantSql(raw);
    return {
      sql: extracted.sql,
      rows: extracted.rows,
      totalRows: extracted.totalRows,
      ...(extracted.summary ? { summary: extracted.summary } : {}),
      requestedAt,
      requestText,
      by: 'assistant',
    };
  }

  /** Background job + polling: the timeout is enforced and the job is cancelled when it passes. */
  private async viaJob(client: NativeClient, requestText: string): Promise<string> {
    const started = Date.now();
    const ticket = String(client.callValue(GENERATE_CLASS, 'Submit', requestText));
    let finished = false;
    try {
      for (;;) {
        const poll = JSON.parse(String(client.callValue(GENERATE_CLASS, 'Poll', ticket))) as PollState;
        if (poll.state === 'done' || poll.state === 'failed') {
          const chunks = Number(poll.chunks) || 0;
          const parts: string[] = [];
          for (let i = 1; i <= chunks; i++) parts.push(String(client.callValue(GENERATE_CLASS, 'Chunk', ticket, i)));
          finished = true;
          client.callVoid(GENERATE_CLASS, 'Forget', ticket);
          return parts.join('');
        }
        if (poll.state === 'unknown') {
          finished = true;
          throw new SqlGenerationError('The SCO AI Assistant request disappeared before it finished.', 'failed');
        }
        if (!isTruthyIris(poll.alive) && poll.state === 'running' && Date.now() - started > 5_000) {
          throw new SqlGenerationError('The SCO AI Assistant job stopped before it answered.', 'failed');
        }
        if (Date.now() - started >= this.timeoutMs) {
          throw new SqlGenerationError(
            `The SCO AI Assistant did not answer within ${Math.round(this.timeoutMs / 1000)} s.`,
            'timeout',
          );
        }
        await this.sleep(this.pollMs);
      }
    } finally {
      if (!finished) {
        try {
          client.callValue(GENERATE_CLASS, 'Cancel', ticket);
        } catch {
          // best-effort: the ticket expires with the next 50 requests anyway
        }
      }
    }
  }

  /** No background-job class yet: call RunAIAssistant directly (synchronous; the timeout is checked afterwards). */
  private direct(client: NativeClient, requestText: string): string {
    const started = Date.now();
    const uid = `wb-${randomUUID()}`;
    const username = String(client.callValue('%SYSTEM.Process', 'UserName'));
    const raw = String(
      client.callValue(
        ASSISTANT_CLASS,
        'RunAIAssistant',
        JSON.stringify({ question: requestText, sessionUid: uid, additionalContext: '' }),
        JSON.stringify({ uid, username, messages: [] }),
      ),
    );
    if (Date.now() - started > this.timeoutMs) {
      throw new SqlGenerationError(`The SCO AI Assistant did not answer within ${Math.round(this.timeoutMs / 1000)} s.`, 'timeout');
    }
    return raw;
  }
}
