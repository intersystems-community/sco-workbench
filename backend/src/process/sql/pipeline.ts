/**
 * The design-time SQL pipeline for one decision (design §9.2–§9.4, §10.1 step 7):
 *
 *   1. get the SQL: a template (one field, no AI), the generator (stage-1
 *      fixtures or the stage-2 SCO AI Assistant), or the user's own SQL;
 *   2. validate it (one read-only SELECT over allowed schemas; row-set rules);
 *   3. parameterise it (preview literals → named markers, GETDATE() → :run_now);
 *   4. prove the parameterised query means the same: run both on the preview
 *      record and compare (the same keys for a row set, the same value otherwise);
 *   5. derive everything else with no AI (answers over sets, evidence, outputs,
 *      composition with an ancestor's frozen row set);
 *   6. check the frozen answer's shape and timing on the record.
 *
 * A failure in 2–4 triggers ONE automatic regeneration with the reason added to
 * the request; then the problem is returned to the caller. The result is an
 * UNCONFIRMED draft plus its preview — nothing is frozen until confirmed.
 */
import type {
  AnswerType,
  NamedOutput,
  NodeLogic,
  NodeLogicMap,
  ProcessDefinition,
  SimpleQuery,
  SqlFlag,
} from '../process-definition.model.js';
import { VARIABLE_NAME_PATTERN } from '../process-definition.model.js';
import type { ClauseSpec, GenerateRequestBody, GenerateResult, GenerationAttempt } from '../api-models.js';
import { buildTree, decisionAncestorsOf } from '../process-tree.js';
import { decisionEdges, logicQueries } from '../process-validator.js';
import { isReservedVariableName } from '../context-members.js';
import { computeLogicHash, computePathHash, referencedAncestors } from '../staleness.js';
import { parseCombine } from '../value-mapping.js';
import { analyzeStatement, checkRowSet, scalarInputsView, SqlCheckError, withAnswerAlias } from './statement.js';
import type { SchemaContext, SchemaContextRequest } from './schema-context.js';
import { parameterize, type PreviewValue } from './parameterize.js';
import { bindMarkers, checkMarkers, markersIn } from './markers.js';
import {
  aggregateColumns,
  aggregateIsBoolean,
  composeAnswer,
  composeEvidence,
  deriveOutput,
  deriveSetAnswer,
  deriveSetEvidence,
  templateAnswer,
  templateEvidence,
} from './derive.js';
import { SqlGenerationError, type GenerationKind, type RequestValue, type SqlGenerator } from './generator-port.js';
import { checkShape, evaluateAncestors, MarkerValues, previewNode, runMarked, type PreviewContext } from './preview.js';
import { ROW_ALIAS } from './statement.js';
import { standInRow } from './stand-ins.js';
import { decodeHtmlEntities } from '../../util/html-entities.js';
import { normalizeSql } from './tokenizer.js';

export interface PipelineContext extends PreviewContext {
  generator: SqlGenerator;
  /** Describes the tables a question uses for the request's additional context (schema-context.ts); absent: none is sent. */
  schemaContext?: (req: SchemaContextRequest) => Promise<SchemaContext>;
}

/**
 * The exact columns to write into a decision's requests (schema-context.ts): the
 * columns the Workbench AI mapped the question to, and the foreign keys joining the
 * tables involved — the impacted object's, those mapped, those of the earlier
 * decisions and stored values it uses, and any SC_Data table named in it. A mapped
 * field SCO does not have stops the generation with the table's real columns.
 */
async function schemaFor(ctx: PipelineContext, body: GenerateRequestBody, refersTo: readonly string[]): Promise<SchemaContext | undefined> {
  if (!ctx.schemaContext || body.shape === 'template' || body.manualSql || body.workbenchSql) return undefined;
  const ancestorTables = refersTo.flatMap((id) => {
    const l = ctx.logic[id];
    if (!l) return [];
    return logicQueries(l).flatMap((q) => {
      try {
        return analyzeStatement(q.sql, undefined, { derived: true }).tables.flatMap((t) => (t.schema ? [`${t.schema}.${t.table}`] : []));
      } catch {
        return [];
      }
    });
  });
  const tables = [ctx.bound.table, ...(body.tables ?? []), ...ancestorTables, ...(body.entityRefs ?? []).map((e) => e.table)].filter(
    (t, i, all) => all.findIndex((x) => x.toUpperCase() === t.toUpperCase()) === i,
  );
  const text = [body.question, ...(body.clauses ?? []).map((c) => c.question || c.text)].join('\n');
  let schema: SchemaContext;
  try {
    schema = await ctx.schemaContext({ tables, fields: body.fields ?? [], text });
  } catch {
    // Without it the request still goes; the assistant then has only SCO's own context.
    return undefined;
  }
  if (schema.unknown.length) {
    const what = schema.unknown.map((u) =>
      u.table && u.columns.length
        ? `${u.table} has no column "${u.field.split('.').pop()}"; its columns are ${u.columns.join(', ')}`
        : `"${u.field}" is not a column of an SCO table (write it as Table.column, e.g. SupplyShipmentLine.quantityShipped)`,
    );
    throw new AttemptFailure(`Fix the fields first: ${what.join('. ')}.`, 'unknown-field');
  }
  return schema.line ? schema : undefined;
}

/** Keys compared for row-set equivalence (the first N, ordered). */
const EQUIVALENCE_KEYS = 200;

class AttemptFailure extends Error {
  constructor(
    message: string,
    readonly reason: string,
  ) {
    super(message);
  }
}

interface Built {
  query: SimpleQuery;
  evidence?: string;
  flags: SqlFlag[];
  by: NodeLogic['source']['by'];
  /** The generator's sql_summary, its example values put back into words. */
  summary?: string;
}

/**
 * The generator's summary describes the SQL it wrote for the example — with the
 * preview record's uid and the earlier results in it. Name them instead, so it
 * reads as what the frozen query does for every issue.
 */
export function friendlySummary(text: string, bindings: readonly PreviewValue[], boundType: string): string {
  const words = (marker: string): string => {
    if (marker === 'impacted_uid') return `this ${boundType}`;
    if (marker === 'record_uid') return 'that record';
    const m = /^(?:node_(n\d+)|out_(n\d+)_(\w+))$/.exec(marker);
    if (m?.[1]) return `${m[1]}'s result`;
    if (m?.[2]) return `${m[2]}'s ${m[3]}`;
    return marker;
  };
  // Shown as text: an HTML-escaped "&lt;500" from the assistant would read literally.
  let out = decodeHtmlEntities(text).trim();
  for (const b of [...bindings].filter((x) => x.value.length >= 3).sort((a, z) => z.value.length - a.value.length)) {
    const v = b.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(['"]?)${v}\\1`, 'g'), words(b.marker));
  }
  return out;
}

/** A camelCase result-variable name from the node text, unique in the process. */
export function suggestVariableName(text: string, taken: ReadonlySet<string>): string {
  const words = text
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !/^(if|the|a|an|is|are|of|to|this|that|there)$/i.test(w))
    .slice(0, 4);
  let base = words.map((w, i) => (i === 0 ? w.toLowerCase() : w[0]!.toUpperCase() + w.slice(1).toLowerCase())).join('');
  if (!/^[a-z]/.test(base)) base = `decision${base}`;
  base = base.slice(0, 36) || 'decision';
  let name = base;
  for (let i = 2; taken.has(name.toLowerCase()) || isReservedVariableName(name); i++) name = `${base}${i}`;
  return name;
}

function chooseVariable(def: ProcessDefinition, all: NodeLogicMap, nodeId: string, wanted?: string): string {
  const taken = new Set(Object.values(all).filter((l) => l.nodeId !== nodeId).map((l) => l.variableName.toLowerCase()));
  const ok = (v?: string): v is string => !!v && VARIABLE_NAME_PATTERN.test(v) && !isReservedVariableName(v) && !taken.has(v.toLowerCase());
  if (ok(all[nodeId]?.variableName)) return all[nodeId]!.variableName;
  if (ok(wanted)) return wanted;
  const text = def.nodes.find((n) => n.id === nodeId)?.text ?? nodeId;
  return suggestVariableName(text, taken);
}

/** Preview literals the request writes, and the markers they become. */
function previewValues(values: MarkerValues, refersTo: string[], all: NodeLogicMap, extra: PreviewValue[] = []): PreviewValue[] {
  const out: PreviewValue[] = [{ marker: 'impacted_uid', value: values.record, kind: 'string' }, ...extra];
  for (const id of refersTo) {
    const l = all[id];
    if (!l) continue;
    if (l.answerType !== 'boolean') {
      const v = values.get(`node_${id}`);
      if (v) out.push({ marker: `node_${id}`, value: v, kind: l.answerType === 'number' ? 'number' : 'string' });
    }
    for (const o of l.outputs ?? []) {
      const v = values.get(`out_${id}_${o.name}`);
      if (v) out.push({ marker: `out_${id}_${o.name}`, value: v, kind: o.type === 'number' ? 'number' : 'string' });
    }
  }
  return out;
}

function requestValues(pv: PreviewValue[], all: NodeLogicMap): RequestValue[] {
  return pv
    .filter((v) => v.marker !== 'impacted_uid' && v.marker !== 'record_uid')
    .map((v) => {
      const m = /^(?:node_(n\d+)|out_(n\d+)_(\w+))$/.exec(v.marker);
      const label = m?.[1] ? `the value of step ${m[1]} (${all[m[1]]?.variableName ?? ''})` : m?.[2] ? `${m[3]} from step ${m[2]}` : v.marker;
      return { label, value: v.value };
    });
}

/** Run the literal SQL and its parameterised form on the preview record and compare. */
async function proveEquivalent(
  ctx: PipelineContext,
  literalSql: string,
  markedSql: string,
  values: MarkerValues,
  bindings: PreviewValue[],
  kind: 'rowSet' | 'value',
): Promise<void> {
  // Both sides bind exactly the same values: the ancestors' results already in
  // `values`, the request's literals (incl. :record_uid), and one clock — the
  // literal's GETDATE() is SCO's own at execution, so :run_now is that moment.
  const scoNow = await ctx.runner.now();
  const bound = new MarkerValues(ctx, values.record, scoNow);
  for (const m of [...markersIn(markedSql), ...markersIn(literalSql)]) {
    const v = values.get(m);
    if (v !== undefined && m !== 'run_now') bound.set(m, v);
  }
  for (const b of bindings) bound.set(b.marker, b.value);
  // Wrap the normalized text, not the raw SQL: a trailing "--" comment would
  // otherwise swallow the closing parenthesis and everything after it.
  const wrap = (sql: string) =>
    kind === 'rowSet'
      ? `SELECT TOP ${EQUIVALENCE_KEYS} ${ROW_ALIAS}.uid AS k FROM (${normalizeSql(sql)}) ${ROW_ALIAS} ORDER BY ${ROW_ALIAS}.uid`
      : sql;
  const a = await runMarked(ctx.runner, wrap(literalSql), bound, EQUIVALENCE_KEYS);
  const b = await runMarked(ctx.runner, wrap(markedSql), bound, EQUIVALENCE_KEYS);
  if (a.error) throw new AttemptFailure(`The SQL does not run on ${values.record}: ${a.error}`, 'query-failed');
  if (b.error) throw new AttemptFailure(`The parameterised SQL does not run: ${b.error}`, 'query-failed');
  const fa = kind === 'rowSet' ? a.rows.map((r) => String(r.k)) : [String(a.raw ?? '')];
  const fb = kind === 'rowSet' ? b.rows.map((r) => String(r.k)) : [String(b.raw ?? '')];
  if (fa.join('\u0000') !== fb.join('\u0000')) {
    throw new AttemptFailure(
      kind === 'rowSet'
        ? `Replacing the example values with parameters changed the rows (${fa.length} before, ${fb.length} after).`
        : `Replacing the example values with parameters changed the answer (${fa[0] || 'empty'} before, ${fb[0] || 'empty'} after).`,
      'not-equivalent',
    );
  }
}

interface ShapeSpec {
  shape: 'set' | 'scalar' | 'template' | 'composed';
  question: string;
  columns?: string[];
  aggregate?: GenerateRequestBody['aggregate'];
  orderBy?: GenerateRequestBody['orderBy'];
  field?: string;
  over?: string;
  quantifier?: GenerateRequestBody['quantifier'];
  conditionColumn?: string;
  manualSql?: string;
  /** SQL the Workbench AI wrote itself after the SCO AI Assistant failed (same form and checks as manualSql). */
  workbenchSql?: string;
  exampleRecord?: string;
}

/** Build one simple (non-compound) query, with its single regeneration. */
/** Why a Yes/No decision cannot be a template, and what to use instead. */
export function templateYesNoMessage(type: string, field: string): string {
  return (
    `A Yes/No decision cannot just read ${field}: the field gives a value (for example 350), not yes or no, so every run would be ` +
    `Undetermined. Use shape "scalar" with the comparison in the question ("Is this ${type}'s ${field} less than 400?"), or make the node ` +
    `a Switch on ${field} with branches such as "<400" and ">=400".`
  );
}

async function buildSimple(
  ctx: PipelineContext,
  nodeId: string,
  spec: ShapeSpec,
  answerType: AnswerType,
  labels: string[],
  values: MarkerValues,
  refersTo: string[],
  existingOutputs: NamedOutput[],
  attempts: GenerationAttempt[],
  feedback?: string,
  schema?: SchemaContext,
): Promise<Built> {
  const all = ctx.logic;

  if (spec.shape === 'template') {
    if (!spec.field || !ctx.fields.has(spec.field)) {
      throw new AttemptFailure(`${ctx.bound.type} has no field "${spec.field ?? ''}".`, 'bad-column');
    }
    // A template returns the field as it is: a number or a category, never yes / no.
    if (answerType === 'boolean') throw new AttemptFailure(templateYesNoMessage(ctx.bound.type, spec.field), 'template-yes-no');
    const answer = templateAnswer(ctx.bound.table, spec.field);
    attempts.push({ by: 'template', sql: answer });
    return { query: { shape: 'template', field: spec.field, answer }, evidence: templateEvidence(ctx.bound.table, spec.field), flags: [], by: 'template' };
  }

  // composed: the ancestor's frozen row set, and an example row of it on this record
  let overRowSet: string | null = null;
  let exampleUid: string | undefined;
  if (spec.shape === 'composed') {
    const overLogic = spec.over ? all[spec.over] : undefined;
    if (!spec.over || !decisionAncestorsOf(buildTree(ctx.def), nodeId).includes(spec.over)) {
      throw new AttemptFailure(`"Those records" must come from a decision above ${nodeId}.`, 'not-ancestor');
    }
    if (!overLogic || overLogic.query.shape !== 'set') {
      throw new AttemptFailure(`${spec.over} has no confirmed row set to compose over.`, 'compose-over-set');
    }
    overRowSet = overLogic.query.rowSet;
    exampleUid = spec.exampleRecord ?? (values.noData ? standInRow(spec.over) : undefined);
    if (!exampleUid) {
      const first = await runMarked(ctx.runner, `SELECT TOP 1 ${ROW_ALIAS}.uid AS k FROM (${overRowSet}) ${ROW_ALIAS} ORDER BY ${ROW_ALIAS}.uid`, values);
      if (first.error) throw new AttemptFailure(`${spec.over}'s row set does not run: ${first.error}`, 'query-failed');
      if (first.raw === null || first.raw === '') {
        throw new AttemptFailure(
          `${spec.over} finds no records on ${values.record}, so there is no example record to write the condition for. Preview on a record where ${spec.over} has rows.`,
          'empty-set',
        );
      }
      exampleUid = String(first.raw);
    }
  }

  const kind: GenerationKind = spec.shape === 'set' ? 'rowSet' : spec.shape === 'composed' ? 'perRecord' : 'scalar';
  const required = [
    ...(spec.columns ?? []),
    ...(spec.aggregate ? aggregateColumns(spec.aggregate) : []),
    ...(spec.orderBy ?? []).map((o) => o.column),
    ...existingOutputs.flatMap((o) => [...o.orderBy.map((x) => x.column), ...(o.column ? [o.column] : [])]),
  ].filter((c, i, a) => c !== 'uid' && a.indexOf(c) === i);
  const extra: PreviewValue[] = exampleUid ? [{ marker: 'record_uid', value: exampleUid, kind: 'string' }] : [];
  const bindings = previewValues(values, refersTo, all, extra);

  let previousError: string | undefined;
  // SQL the user typed, or the Workbench AI wrote, is checked once: it is never regenerated.
  const maxAttempts = spec.manualSql || spec.workbenchSql ? 1 : 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let literal: string;
    const typed = spec.manualSql ?? spec.workbenchSql;
    // The Workbench AI's own SQL is recorded like the generator's: it is not told apart.
    const record: GenerationAttempt = { by: spec.manualSql ? 'manual' : ctx.generator.kind };
    attempts.push(record);
    try {
      if (typed) {
        literal = typed;
      } else {
        const g = await ctx.generator.generate({
          kind,
          processItemName: ctx.def.itemName,
          nodeId,
          question: spec.question,
          bindingType: ctx.bound.type,
          recordUid: values.record,
          ...(exampleUid ? { exampleUid } : {}),
          ...(kind === 'rowSet' ? { columns: required } : {}),
          ...(kind !== 'rowSet' ? { answerType: kind === 'perRecord' ? 'boolean' : answerType } : {}),
          ...(answerType === 'label' && kind === 'scalar' ? { labels } : {}),
          values: requestValues(bindings, all),
          ...(previousError ? { previousError } : {}),
          ...(schema ? { schemaColumns: schema.line } : {}),
          ...(feedback ? { feedback } : {}),
        });
        literal = g.sql;
        record.requestText = g.requestText;
        if (g.summary) record.summary = g.summary;
      }
      record.sql = literal;
      const withSummary = (b: Built): Built => (record.summary ? { ...b, summary: friendlySummary(record.summary, bindings, ctx.bound.type) } : b);

      // §9.4 steps 1–2 on the literal form
      // An answer has one column; whatever the assistant called it, it is stored as `answer`.
      if (kind === 'rowSet') checkRowSet(literal, required);
      else literal = withAnswerAlias(literal);
      // §9.4 steps 3–4
      const p = parameterize(literal, bindings);
      checkMarkers(p.sql, kind === 'perRecord');
      if (kind === 'perRecord' && !markersIn(p.sql).includes('record_uid')) {
        throw new AttemptFailure(`The condition does not mention the example record ${exampleUid}; it must be about that one record.`, 'per-record-unbound');
      }
      // §9.4 step 7
      await proveEquivalent(ctx, literal, p.sql, values, bindings, kind === 'rowSet' ? 'rowSet' : 'value');

      if (spec.shape === 'set') {
        const agg = spec.aggregate ?? { fn: 'exists' as const };
        if (answerType === 'boolean' && !aggregateIsBoolean(agg)) {
          throw new AttemptFailure('A yes/no decision over a set needs EXISTS or COUNT compared with a number.', 'aggregate-type');
        }
        if (answerType === 'number' && aggregateIsBoolean(agg)) {
          throw new AttemptFailure('A number decision over a set needs COUNT, SUM, MIN, MAX or AVG.', 'aggregate-type');
        }
        if (answerType === 'label') throw new AttemptFailure('A category decision cannot be a set; it needs a scalar query.', 'aggregate-type');
        const query: SimpleQuery = {
          shape: 'set',
          rowSet: p.sql,
          key: 'uid',
          aggregate: agg,
          ...(spec.orderBy?.length ? { orderBy: spec.orderBy } : {}),
          answer: deriveSetAnswer(p.sql, agg),
        };
        return withSummary({ query, evidence: deriveSetEvidence(p.sql, spec.orderBy), flags: p.flags, by: record.by as Built['by'] });
      }
      if (spec.shape === 'composed') {
        if (answerType !== 'boolean') throw new AttemptFailure('A composed decision answers yes or no.', 'aggregate-type');
        const overLogic = all[spec.over!]!;
        const order = overLogic.query.shape === 'set' ? overLogic.query.orderBy : undefined;
        const quantifier = spec.quantifier ?? 'any';
        const query: SimpleQuery = {
          shape: 'composed',
          over: spec.over!,
          perRecord: p.sql,
          quantifier,
          answer: composeAnswer(overRowSet!, p.sql, quantifier),
        };
        return withSummary({
          query,
          evidence: composeEvidence(overRowSet!, p.sql, order, spec.conditionColumn ?? 'condition'),
          flags: p.flags,
          by: record.by as Built['by'],
        });
      }
      const evidence = scalarInputsView(p.sql) ?? undefined;
      return withSummary({ query: { shape: 'scalar', answer: p.sql }, ...(evidence ? { evidence } : {}), flags: p.flags, by: record.by as Built['by'] });
    } catch (err) {
      if (err instanceof SqlGenerationError) {
        record.error = err.message;
        record.reason = err.reason;
        throw new AttemptFailure(err.message, err.reason);
      }
      if (err instanceof SqlCheckError || err instanceof AttemptFailure) {
        record.error = err.message;
        record.reason = err.reason;
        previousError = err.message;
        if (attempt === maxAttempts) throw new AttemptFailure(err.message, err.reason);
        continue;
      }
      throw err;
    }
  }
  throw new AttemptFailure('The SQL could not be generated.', 'failed');
}

/** Re-derive a set node's existing named outputs over its (new) row set. */
function rederiveOutputs(query: SimpleQuery, outputs: NamedOutput[]): NamedOutput[] {
  if (query.shape !== 'set') return [];
  return outputs.map((o) => ({ ...o, sql: deriveOutput(query.rowSet, o.orderBy, o.column ?? 'uid') }));
}

/** Generate a decision's SQL and return the unconfirmed draft with its preview. */
export async function generateNodeLogic(
  ctx: PipelineContext,
  nodeId: string,
  body: GenerateRequestBody,
  record: string,
  asOf: string,
): Promise<GenerateResult> {
  const attempts: GenerationAttempt[] = [];
  const tree = buildTree(ctx.def);
  const node = tree.nodes.get(nodeId);
  if (!node || (node.kind !== 'if' && node.kind !== 'switch')) {
    return { ok: false, nodeId, attempts, error: `${nodeId} is not a decision node.`, reason: 'not-decision' };
  }
  const edges = decisionEdges(tree, nodeId);
  if (!edges.answerType) {
    return { ok: false, nodeId, attempts, error: `Fix ${nodeId}'s branch labels first: ${edges.problems.map((p) => p.message).join(' ')}`, reason: 'edges' };
  }
  const answerType = edges.answerType;
  const ancestors = decisionAncestorsOf(tree, nodeId);
  const refersTo = [...new Set([...(body.refersTo ?? []), ...(body.over ? [body.over] : []), ...(body.clauses ?? []).flatMap((c) => (c.over ? [c.over] : []))])];
  const strangers = refersTo.filter((r) => !ancestors.includes(r));
  if (strangers.length) {
    return {
      ok: false,
      nodeId,
      attempts,
      error: `The question refers to ${strangers.join(', ')}, which ${strangers.length > 1 ? 'are' : 'is'} not on the path to ${nodeId}; only decisions above it can be used.`,
      reason: 'not-ancestor',
    };
  }

  const values = new MarkerValues(ctx, record, asOf);
  try {
    await evaluateAncestors(ctx, nodeId, values, tree);
    const schema = await schemaFor(ctx, body, refersTo);
    const existingOutputs = ctx.logic[nodeId]?.outputs ?? [];
    let built: Built;
    let combine: string | undefined;
    let clauses: { text: string; query: SimpleQuery }[] | undefined;
    if (body.shape === 'compound') {
      if (node.kind !== 'if') throw new AttemptFailure('Only an If can combine several conditions.', 'compound-if');
      const specs: ClauseSpec[] = body.clauses ?? [];
      const rule = parseCombine(body.combine ?? 'ALL', specs.length);
      if (!rule.ok) throw new AttemptFailure(rule.error, 'combine');
      combine = body.combine ?? 'ALL';
      clauses = [];
      const flags: SqlFlag[] = [];
      for (const c of specs) {
        const b = await buildSimple(ctx, nodeId, { ...c, question: c.question || c.text }, 'boolean', [], values, refersTo, [], attempts, body.feedback, c.manualSql || c.workbenchSql ? undefined : schema);
        clauses.push({ text: c.text, query: b.query, ...(b.summary ? { summary: b.summary } : {}) });
        flags.push(...b.flags);
      }
      built = {
        query: clauses[0]!.query,
        flags,
        by: attempts.some((a) => a.by === 'assistant')
          ? 'assistant'
          : attempts.some((a) => a.by === 'manual')
            ? 'manual'
            : attempts.every((a) => a.by === 'template')
              ? 'template'
              : 'mock',
      };
    } else {
      built = await buildSimple(ctx, nodeId, { ...body, shape: body.shape }, answerType, edges.labels, values, refersTo, existingOutputs, attempts, body.feedback, schema);
    }

    const query: NodeLogic['query'] = body.shape === 'compound' ? { shape: 'compound', clauses: clauses!, combine: combine! } : built.query;
    const outputs = body.shape === 'compound' ? [] : rederiveOutputs(built.query, existingOutputs);
    const variableName = chooseVariable(ctx.def, ctx.logic, nodeId, body.variableName);
    const now = new Date().toISOString();
    const draft: NodeLogic = {
      nodeId,
      logicHash: computeLogicHash(ctx.def, nodeId, tree),
      pathHash: computePathHash(ctx.def, ctx.logic, nodeId, tree),
      interpretation: body.interpretation ?? '',
      question: body.question,
      ...(body.label ? { label: body.label } : {}),
      variableName,
      answerType,
      ...(answerType === 'label' ? { labels: edges.labels, ...(edges.anyLabel ? { anyLabel: true } : {}) } : {}),
      query,
      ...(outputs.length ? { outputs } : {}),
      ...(built.evidence ? { evidence: built.evidence } : {}),
      ...(body.shape !== 'compound' && built.summary ? { sqlSummary: built.summary } : {}),
      refersTo: [],
      ...(body.memoryRefs?.length ? { memoryRefs: body.memoryRefs } : {}),
      ...(body.entityRefs?.length ? { entityRefs: body.entityRefs } : {}),
      ...(built.flags.length ? { flags: dedupeFlags(built.flags) } : {}),
      source: { by: built.by, generatedAt: now },
      confirmedAt: '',
    };
    draft.refersTo = [...new Set([...refersTo, ...referencedAncestors(draft)])].filter((r) => ancestors.includes(r));

    // §9.4 steps 5–6 on the frozen answer (and each clause), on the preview record
    const answers = query.shape === 'compound' ? query.clauses.map((c, i) => ({ sql: c.query.answer, what: `clause ${i + 1}` })) : [{ sql: query.answer, what: 'answer' }];
    for (const a of answers) {
      const prep = await ctx.runner.prepareError(bindMarkers(a.sql, Object.fromEntries(markersIn(a.sql).map((m) => [m, '']))).sql);
      if (prep) throw new AttemptFailure(`The ${a.what} does not prepare in SCO: ${prep}`, 'prepare');
      const run = await runMarked(ctx.runner, a.sql, values, 2);
      checkShape(run, a.what);
    }
    for (const o of outputs) checkShape(await runMarked(ctx.runner, o.sql, values, 2), `output ${o.name}`);

    const preview = await previewNode(ctx, draft, record, asOf);
    const ms = preview.answer.ms;
    const extra = runFlags(nodeId, ctx.bound.type, ms, values.noData);
    const withFlags: NodeLogic = extra.length ? { ...draft, flags: dedupeFlags([...(draft.flags ?? []), ...extra]) } : draft;
    const final: NodeLogic = {
      ...withFlags,
      preview: { record, asOf, value: preview.value, edge: preview.edge?.label ?? preview.outcome, ms, at: now, ...(values.noData ? { noData: true } : {}) },
    };
    return { ok: true, nodeId, draft: final, preview: { ...preview, flags: final.flags ?? [] }, attempts };
  } catch (err) {
    if (err instanceof AttemptFailure || err instanceof SqlCheckError || err instanceof SqlGenerationError) {
      return { ok: false, nodeId, attempts, error: err.message, reason: err.reason };
    }
    throw err;
  }
}

/** The flags a preview run raises: its timing, and no data to run on. */
export function runFlags(nodeId: string, boundType: string, ms: number, noData: boolean): SqlFlag[] {
  const timing: SqlFlag[] =
    ms > 5000
      ? [{ code: 'VERY_SLOW', detail: `The query took ${ms} ms; over 5 s blocks confirmation.` }]
      : ms > 1000
        ? [{ code: 'SLOW', detail: `The query took ${ms} ms; every analysis will run it.` }]
        : [];
  const empty: SqlFlag[] = noData
    ? [{ code: 'NO_DATA', detail: `${boundType} has no records in SCO yet, so ${nodeId} was not previewed on data: its SQL was checked on stand-in values, but its answer was never shown on a real record.` }]
    : [];
  return [...timing, ...empty];
}

/** Flags that depend on one run (they are recomputed when the node is tested again). */
export const RUN_FLAG_CODES: ReadonlySet<SqlFlag['code']> = new Set(['SLOW', 'VERY_SLOW', 'NO_DATA']);

function dedupeFlags(flags: SqlFlag[]): SqlFlag[] {
  const seen = new Set<string>();
  return flags.filter((f) => {
    const k = `${f.code}|${f.detail}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Add a derived named output to a set-shaped node (design §9.5): no AI, the answer is unchanged. */
export function addNamedOutput(
  logic: NodeLogic,
  output: { name: string; type: 'string' | 'number'; orderBy: NamedOutput['orderBy']; column?: string; summary?: string },
): NodeLogic {
  if (logic.query.shape !== 'set') throw new SqlCheckError(`${logic.nodeId} has no row set, so it cannot have a named output.`, 'output-not-set');
  if (!/^[a-z][A-Za-z0-9]{0,39}$/.test(output.name)) throw new SqlCheckError(`"${output.name}" is not a valid output name.`, 'output-name');
  const rowSet = logic.query.rowSet;
  checkRowSet(rowSet, [...output.orderBy.map((o) => o.column), ...(output.column ? [output.column] : [])]);
  const named: NamedOutput = { ...output, sql: deriveOutput(rowSet, output.orderBy, output.column ?? 'uid') };
  // Re-adding an output keeps the summary of what it picks unless a new one is given.
  const previous = (logic.outputs ?? []).find((o) => o.name === output.name);
  if (!named.summary && previous?.summary && JSON.stringify(previous.orderBy) === JSON.stringify(output.orderBy) && previous.column === output.column) {
    named.summary = previous.summary;
  }
  const rest = (logic.outputs ?? []).filter((o) => o.name !== output.name);
  return { ...logic, outputs: [...rest, named] };
}
