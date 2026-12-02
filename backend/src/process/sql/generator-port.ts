/**
 * The port between the design-time pipeline and whatever WRITES a decision's
 * SQL (design §9.3, §9.10): the stage-1 mock generator (reviewed fixtures), or
 * the stage-2 SCO AI Assistant. Templates, derivation and manual SQL never go
 * through here — they are written by the backend or the user.
 *
 * A generator receives one self-contained, stateless request and returns ONE
 * SQL statement written for the preview record, with literals. The pipeline
 * (pipeline.ts) then validates, parameterises, proves equivalence, and derives.
 */
import type { AnswerType } from '../process-definition.model.js';

/** What to write: a row set, a one-value answer, or a condition about one record of a set. */
export type GenerationKind = 'rowSet' | 'scalar' | 'perRecord';

/** A value written into the request literally, so it can become a parameter afterwards. */
export interface RequestValue {
  /** How the request names it, e.g. "the number of days early (from step n15)". */
  label: string;
  value: string;
}

export interface GenerationRequest {
  kind: GenerationKind;
  /** The process this node belongs to and the node, for fixtures and logging. */
  processItemName: string;
  nodeId: string;
  /** The precise question (row set: "Records: …"; scalar / per-record: "Question: …"). */
  question: string;
  /** The bound object type, e.g. "SupplyShipment". */
  bindingType: string;
  /** The preview record's uid, written literally. */
  recordUid: string;
  /** perRecord only: the example row of the ancestor's set, written literally. */
  exampleUid?: string;
  /** rowSet only: the columns the row set must include besides uid. */
  columns?: string[];
  /** scalar / perRecord: the answer type, for the "Return exactly one row …" line. */
  answerType?: AnswerType;
  /** label answers: the allowed labels. */
  labels?: string[];
  /** Earlier results, outputs and record fields written into the question. */
  values: RequestValue[];
  /** Memory definitions to inline (already part of the question when the skill wrote it). */
  memoryNotes?: string[];
  /** The previous attempt's validation failure, for the one automatic regeneration. */
  previousError?: string;
  /** The user's feedback on the previous preview. */
  feedback?: string;
  /**
   * The exact columns to use (schema-context.ts), one line written into the request:
   * the SCO AI Assistant's own schema context leaves out empty tables' and empty
   * columns' names.
   */
  schemaColumns?: string;
}

/** One generated statement, written for the preview record. */
export interface GeneratedSql {
  sql: string;
  /** The generator's own result rows, when it ran the SQL (the assistant does). */
  rows?: Record<string, unknown>[];
  /** Total rows the generator saw (rows may be capped). */
  totalRows?: number;
  /** When the request was sent; :run_now is bound to this for the equivalence check. */
  requestedAt: string;
  /** The exact request text, kept for the trace and the preview. */
  requestText: string;
  /** The generator's plain-language account of the SQL (the SCO AI Assistant's sql_summary). */
  summary?: string;
  by: 'assistant' | 'mock';
}

export class SqlGenerationError extends Error {
  constructor(
    message: string,
    /** 'not-installed' | 'not-configured' | 'no-fixture' | 'timeout' | 'no-sql' | 'several-queries' | 'failed' */
    readonly reason: string,
  ) {
    super(message);
  }
}

export interface SqlGenerator {
  readonly kind: 'assistant' | 'mock';
  generate(req: GenerationRequest): Promise<GeneratedSql>;
}
