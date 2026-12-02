/**
 * A decision's SQL in plain words, for a business user to check it against what
 * they meant: what the SQL does (the SCO AI Assistant's own sql_summary, when it
 * wrote the SQL), how the answer is decided (the Workbench Bot's explanation of the
 * decision SQL when it wrote one, else the Workbench's own wording, which follows
 * from the shape), and which inputs it uses.
 */
import type { CompareOp, NodeLogic, Quantifier, SetAggregate, SimpleQuery } from '../services/process.models';
import { markerLabel } from './sql-display';
import { decodeHtmlEntities } from './html-entities';

export interface PlainWords {
  /** The SCO AI Assistant's summary of the SQL it wrote, when there is one. */
  sqlSummary: string | null;
  /** How the value and the branch follow from the query. */
  decided: string;
  /** `decided` was written by the Workbench Bot for this decision (else it is the shape's fixed wording). */
  decidedByAi: boolean;
  /** Compound nodes: each clause, with its own summary when there is one. */
  clauses: { n: number; text: string; summary: string | null; decided: string }[];
  /** The inputs the SQL is bound to, in words. */
  uses: string[];
}

const OP_WORDS: Record<CompareOp, string> = { '>': 'more than', '>=': 'at least', '=': 'exactly', '<=': 'at most', '<': 'fewer than' };
const FN_WORDS: Record<string, string> = { sum: 'total', min: 'smallest', max: 'largest', avg: 'average', count: 'number' };

function aggregateWords(a: SetAggregate, yesNo: boolean): string {
  if (a.fn === 'exists') return 'Yes when the list of records has at least one record; otherwise No.';
  if ('op' in a) return `Yes when the list has ${OP_WORDS[a.op]} ${a.value} record${a.value === 1 ? '' : 's'}; otherwise No.`;
  const what = a.fn === 'count' && !a.column ? 'The number of records in the list' : `The ${FN_WORDS[a.fn] ?? a.fn} of ${a.column ?? 'the records'} over the list`;
  const empty = a.emptyAs === 0 ? ' (0 when the list is empty)' : a.fn === 'count' ? '' : ' (undetermined when the list is empty)';
  return `${what}${empty}${yesNo ? '' : ', compared with the branches'}.`;
}

function quantifierWords(q: Quantifier, over: string): string {
  if (q === 'any') return `Yes when at least one record in ${over}'s list meets the condition; otherwise No.`;
  if (q === 'all') return `Yes when every record in ${over}'s list meets the condition; No when one does not; undetermined when the list is empty.`;
  if (q === 'none') return `Yes when no record in ${over}'s list meets the condition; undetermined when the list is empty.`;
  return `Yes when ${OP_WORDS[q.count.op]} ${q.count.value} record${q.count.value === 1 ? '' : 's'} of ${over}'s list meet the condition; otherwise No.`;
}

function simpleWords(q: SimpleQuery, logic: NodeLogic, boundType: string): string {
  const yesNo = logic.answerType === 'boolean';
  switch (q.shape) {
    case 'set':
      return aggregateWords(q.aggregate, yesNo);
    case 'composed':
      return quantifierWords(q.quantifier, q.over);
    case 'template':
      return `The ${q.field} of this ${boundType}, compared with the branches.`;
    case 'scalar':
      return yesNo
        ? 'Yes when the query returns 1; No when it returns 0; undetermined when it returns nothing.'
        : logic.answerType === 'label'
          ? `The value the query returns for this ${boundType}${logic.labels?.length ? ` (one of ${logic.labels.join(', ')}${logic.anyLabel ? ', or another value for the default branch' : ''})` : ''}.`
          : `The number the query returns for this ${boundType}, compared with the branches.`;
  }
}

/** Every :marker in the node's queries, in words, once each. */
function usesOf(logic: NodeLogic): string[] {
  const sql =
    logic.query.shape === 'compound'
      ? logic.query.clauses.map((c) => `${c.query.answer} ${c.query.shape === 'composed' ? c.query.perRecord : ''}`).join(' ')
      : `${logic.query.answer} ${logic.query.shape === 'composed' ? logic.query.perRecord : ''}`;
  const seen = new Set<string>();
  for (const m of sql.matchAll(/:(impacted_[A-Za-z0-9_]+|issue_[A-Za-z0-9_]+|run_now|node_n[0-9]+|out_n[0-9]+_[A-Za-z0-9_]+|record_uid)\b/g)) seen.add(m[1]!);
  return [...seen].map(markerLabel);
}

/** Text from an AI, as text: an escaped "&lt;500" reads as "<500". */
const text = (t: string | undefined): string | null => (t ? decodeHtmlEntities(t) : null);

export function plainWords(logic: NodeLogic, boundType: string): PlainWords {
  const q = logic.query;
  if (q.shape === 'compound') {
    return {
      sqlSummary: text(logic.sqlSummary),
      decided: text(logic.decisionSummary) ?? `Combines the ${q.clauses.length} clauses below as ${q.combine}: Yes when that rule holds; undetermined when a clause it needs is.`,
      decidedByAi: !!logic.decisionSummary,
      clauses: q.clauses.map((c, i) => ({ n: i + 1, text: c.text, summary: text(c.summary), decided: simpleWords(c.query, { ...logic, answerType: 'boolean' }, boundType) })),
      uses: usesOf(logic),
    };
  }
  return {
    sqlSummary: text(logic.sqlSummary),
    decided: text(logic.decisionSummary) ?? simpleWords(q, logic, boundType),
    decidedByAi: !!logic.decisionSummary,
    clauses: [],
    uses: usesOf(logic),
  };
}
