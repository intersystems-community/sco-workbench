/**
 * Plain words for the queries the SQL preview runs ("SQL this preview runs") beyond
 * the decision SQL, whose words are the Summary under Decision details: what the
 * rows query shows, which record each named output picks. Written for THIS query
 * and its intent, never generic:
 *
 *   - an AI's own words win: the SCO AI Assistant's sql_summary (what a query
 *     finds), the Workbench Bot's (how the answer is decided, the rows, an output's
 *     record — from what the user said);
 *   - otherwise the Workbench says it from what it knows exactly: the list's own
 *     meaning, the order the user chose, the field returned, and which later
 *     decisions use the result.
 */
import type { NodeLogic, NodeLogicMap, OrderSpec } from '../services/process.models';
import { decodeHtmlEntities } from './html-entities';

export type SummarySource = 'SCO AI Assistant' | 'Workbench Bot' | 'Workbench';

export interface SqlSummaryLine {
  label: string;
  text: string;
  by: SummarySource;
}

const words = (t: string | undefined): string | null => (t ? decodeHtmlEntities(t).trim() || null : null);

/** What a list (row-set) decision finds, in the best words there are. */
function listMeaning(l: NodeLogic | undefined): string | null {
  if (!l) return null;
  // Without its full stop: it is set inside a sentence.
  return (words(l.sqlSummary) ?? words(l.interpretation) ?? words(l.question))?.replace(/[.\s]+$/, '') ?? null;
}

/** "the smallest committedTimeOfArrival (the earliest, for a date), then …". */
function orderWords(orderBy: readonly OrderSpec[] | undefined): string {
  if (!orderBy?.length) return 'in uid order';
  const [first, ...rest] = orderBy;
  const lead = first!.dir === 'asc' ? `the smallest ${first!.column} first (the earliest, for a date)` : `the largest ${first!.column} first (the latest, for a date)`;
  const then = rest.map((o) => `then by ${o.column} ${o.dir === 'asc' ? 'ascending' : 'descending'}`);
  return [lead, ...then].join(', ');
}

/** "the one with the smallest committedTimeOfArrival (the earliest, for a date)", then the next keys. */
function pickWords(orderBy: readonly OrderSpec[]): string {
  const [first, ...rest] = orderBy;
  if (!first) return 'the first one by uid';
  const lead = `the one with the ${first.dir === 'asc' ? 'smallest' : 'largest'} ${first.column} (the ${first.dir === 'asc' ? 'earliest' : 'latest'}, for a date)`;
  const then = rest.map((o) => `then the ${o.dir === 'asc' ? 'smallest' : 'largest'} ${o.column}`);
  return [lead, ...then].join(', ');
}

/** The decisions whose SQL uses this node's output. */
function usersOf(all: NodeLogicMap, nodeId: string, output: string): string[] {
  const marker = `:out_${nodeId}_${output}`;
  return Object.values(all)
    .filter((l) => l.nodeId !== nodeId && JSON.stringify([l.query, l.outputs ?? [], l.evidence ?? '']).includes(marker))
    .map((l) => l.nodeId)
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

/** The rows (evidence) query: which records it shows, and why they matter. */
export function rowsSqlSummary(l: NodeLogic, all: NodeLogicMap, boundType: string): SqlSummaryLine {
  const ai = words(l.rowsSummary);
  if (ai) return { label: 'What it shows', text: ai, by: 'Workbench Bot' };
  if (l.evidenceEdited) {
    return { label: 'What it shows', text: 'Your rows query, edited by hand: it changes which rows are shown with the answer, never the answer itself.', by: 'Workbench' };
  }
  const q = l.query;
  if (q.shape === 'set') {
    const meaning = listMeaning(l);
    return {
      label: 'What it shows',
      text: `Up to 10 records of this decision's list, ${orderWords(q.orderBy)}${meaning ? ` — ${meaning}` : ''}. They show why the answer is what it is; they never decide the branch.`,
      by: 'Workbench',
    };
  }
  if (q.shape === 'composed') {
    const over = listMeaning(all[q.over]);
    return {
      label: 'What it shows',
      text: `Up to 10 records of ${q.over}'s list${over ? ` (${over})` : ''}, each with whether "${words(l.question) ?? l.nodeId}" holds for it — the records the answer is decided over.`,
      by: 'Workbench',
    };
  }
  // A template's or a scalar's inputs view: the record (or the records an aggregate went over) and the values used.
  const what = q.shape === 'template' ? `this ${boundType || 'record'}, with the field it reads` : 'the records the answer is computed from (up to 10), with the values it uses';
  return { label: 'What it shows', text: `${what[0]!.toUpperCase()}${what.slice(1)}: they show why the answer is what it is.`, by: 'Workbench' };
}

/** A named output: which record of the list it picks, what it returns, and who uses it. */
export function outputSqlSummary(l: NodeLogic, outputName: string, all: NodeLogicMap): SqlSummaryLine | null {
  const o = (l.outputs ?? []).find((x) => x.name === outputName);
  if (!o) return null;
  const users = usersOf(all, l.nodeId, o.name);
  const usedBy = users.length ? ` Used by ${users.join(', ')}.` : '';
  const ai = words(o.summary);
  if (ai) return { label: 'Which record', text: `${ai}${usedBy}`, by: 'Workbench Bot' };
  const meaning = listMeaning(l);
  return {
    label: 'Which record',
    text:
      `One record of this decision's list${meaning ? ` (${meaning})` : ''}: ${pickWords(o.orderBy)}, ties broken by uid` +
      ` — it returns that record's ${o.column ?? 'uid'}.${usedBy}`,
    by: 'Workbench',
  };
}
