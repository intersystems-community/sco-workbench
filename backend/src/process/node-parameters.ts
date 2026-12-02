/**
 * The parameters a node's SQL can use, and where each value comes from (sql/markers.ts):
 *
 *   :impacted_<field>   a field of the issue's impacted record (read from the record when the run starts)
 *   :issue_<field>      a field of the issue
 *   :run_now            the run's clock
 *   :node_<id>          an earlier decision's answer (or the option a person chose)
 *   :out_<id>_<name>    an earlier decision's named output
 *
 * "Earlier" means on every path to the node (decisionAncestorsOf), exactly what the validator
 * accepts. For the editor: the parameter list explains each one, its SQL included, and the SQL
 * editor offers them as the user types ":".
 */
import type { NodeLogicMap, ProcessDefinition } from './process-definition.model.js';
import type { SqlQuerier } from '../iris/schema-ops.js';
import type { PropertyInfo } from '../iris/schema-ops.js';
import { buildTree, decisionAncestorsOf, isWorkflow, workflowOptionsOf } from './process-tree.js';
import { boundProperties, issueProperties, resolveBoundType, ISSUE_TABLE } from './catalog.js';

export type ParameterSource = 'impacted' | 'issue' | 'run' | 'node' | 'output';

export interface NodeParameter {
  /** The marker as stored, without its colon ("impacted_uid", "node_n4"). */
  marker: string;
  source: ParameterSource;
  /** Its type in plain words ("timestamp", "text", "yes / no", "link to SC.Data.Supplier"). */
  type: string;
  /** The field's IRIS type, for an impacted or issue field ("%Library.TimeStamp"). */
  irisType?: string;
  /** What it stands for ("the impacted SupplyShipment's committedTimeOfArrival"). */
  meaning: string;
  /** How a run sets its value, in a sentence. */
  how: string;
  /** The SQL that produces the value (an earlier node's answer or output; the equivalent read of a field). */
  sql?: string;
  /** The earlier node it comes from. */
  nodeId?: string;
  /** Usable now; else why not (an earlier decision not tested yet). */
  unavailable?: string;
}

/** An IRIS property type in plain words. */
export function friendlyType(p: PropertyInfo): string {
  if (p.isReference) return `link to ${p.type}`;
  const t = p.type.replace(/^%Library\./, '%').replace(/^%/, '').toLowerCase();
  if (['timestamp', 'posixtime', 'datetime'].includes(t)) return 'timestamp';
  if (t === 'date') return 'date';
  if (t === 'time') return 'time';
  if (t === 'boolean') return 'yes / no (1 or 0)';
  if (['integer', 'smallint', 'tinyint', 'bigint', 'counter'].includes(t)) return 'whole number';
  if (['numeric', 'decimal', 'double', 'float', 'currency'].includes(t)) return 'number';
  if (['string', 'varstring', 'name', 'char', 'text'].includes(t)) return 'text';
  return p.type;
}

const ANSWER_TYPES = { boolean: 'yes / no (1 or 0)', number: 'number', label: 'text (a branch value)' } as const;

/** Every parameter `nodeId`'s SQL may use, in the order the editor lists them. */
export async function nodeParameters(q: SqlQuerier, def: ProcessDefinition, logic: NodeLogicMap, nodeId: string): Promise<NodeParameter[]> {
  const type = def.binding.impactedObjectType;
  const [bound, impacted, issue] = await Promise.all([
    resolveBoundType(q, type).catch(() => null),
    boundProperties(q, type).catch(() => [] as PropertyInfo[]),
    issueProperties(q).catch(() => [] as PropertyInfo[]),
  ]);
  const out: NodeParameter[] = [];

  // The impacted record: its uid first, then its fields.
  out.push({
    marker: 'impacted_uid',
    source: 'impacted',
    type: 'text',
    meaning: `the impacted ${type}'s uid`,
    how: `The uid of the issue's impacted ${type}: the record this analysis is about.`,
  });
  for (const p of impacted.filter((x) => x.name !== 'uid')) {
    out.push({
      marker: `impacted_${p.name}`,
      source: 'impacted',
      type: friendlyType(p),
      irisType: p.type,
      meaning: `the impacted ${type}'s ${p.name}`,
      how: `Read from the issue's impacted ${type} when the run starts${p.isReference ? ' (its id, for a link)' : ''}.`,
      ...(bound ? { sql: `SELECT ${p.name} FROM ${bound.table} WHERE uid = :impacted_uid` } : {}),
    });
  }

  out.push({
    marker: 'run_now',
    source: 'run',
    type: 'timestamp',
    meaning: 'the reference time (the time of the run)',
    how: "SCO's time when the analysis runs; in Run SQL preview, the reference time you choose. Every query of one run sees the same time.",
  });

  for (const p of issue) {
    out.push({
      marker: `issue_${p.name}`,
      source: 'issue',
      type: friendlyType(p),
      irisType: p.type,
      meaning: `the issue's ${p.name}`,
      how: `Read from the issue being analysed when the run starts${p.isReference ? ' (its id, for a link)' : ''}.`,
      sql: `SELECT ${p.name} FROM ${ISSUE_TABLE} WHERE uid = <the issue's uid>`,
    });
  }

  // Earlier decisions on every path to the node: their answers and named outputs.
  const tree = buildTree(def);
  for (const a of decisionAncestorsOf(tree, nodeId)) {
    const node = tree.nodes.get(a);
    if (!node) continue;
    if (isWorkflow(node)) {
      const keys = workflowOptionsOf(tree, a).map((o) => o.key);
      out.push({
        marker: `node_${a}`,
        source: 'node',
        nodeId: a,
        type: 'text (an option key)',
        meaning: `${a}'s result: the option a person chose`,
        how: `The option key the person chose at ${a} (${keys.join(', ')}), once they decided.`,
      });
      continue;
    }
    const l = logic[a];
    const answerSql = l && l.query.shape !== 'compound' ? l.query.answer : undefined;
    out.push({
      marker: `node_${a}`,
      source: 'node',
      nodeId: a,
      type: l ? ANSWER_TYPES[l.answerType] : 'not known yet',
      meaning: `${a}'s result`,
      how: l
        ? `${a}'s answer, worked out earlier in the same run by ${l.query.shape === 'compound' ? 'its clauses combined' : 'its SQL'}.`
        : `${a}'s answer, once ${a} has tested SQL.`,
      ...(answerSql ? { sql: answerSql } : {}),
      ...(l ? {} : { unavailable: `${a} has no tested SQL yet: test it first.` }),
    });
    for (const o of l?.outputs ?? []) {
      out.push({
        marker: `out_${a}_${o.name}`,
        source: 'output',
        nodeId: a,
        type: o.type === 'number' ? 'number' : 'text',
        meaning: `${a}'s output ${o.name}`,
        how: `${o.summary ? `${o.summary}. ` : ''}Worked out earlier in the same run, from ${a}'s rows.`,
        sql: o.sql,
      });
    }
  }
  return out;
}
