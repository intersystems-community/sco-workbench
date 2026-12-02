/**
 * Named markers (design §9.4.1). Frozen queries are stored with named markers so
 * the backend can compose them; the spec renderer turns each one into IRIS's
 * positional form — `?` in order of appearance, one ParamRef per `?`. A marker
 * used twice becomes two `?`s bound to the same value.
 *
 *   :impacted_uid · :impacted_<field>    a field of the impacted record
 *   :issue_<field>                        a field of the issue
 *   :run_now                              the run's clock
 *   :node_<nodeId>                        an ancestor's value
 *   :out_<nodeId>_<name>                  an ancestor's named output
 *   :record_uid                           one row of an ancestor's set (per-record conditions only)
 */
import type { FrozenSql, ParamRef } from '../process-definition.model.js';
import { significant, tokenize, type Token } from './tokenizer.js';
import { SqlCheckError, tokensText } from './statement.js';

export const RECORD_MARKER = 'record_uid';
export const RUN_NOW_MARKER = 'run_now';
export const IMPACTED_UID_MARKER = 'impacted_uid';

const FIELD = '[A-Za-z][A-Za-z0-9]*';
const NODE = 'n[1-9][0-9]*';

/** The ParamRef a marker name stands for, 'record' for :record_uid, or null when unknown. */
export function parseMarker(name: string): ParamRef | 'record' | null {
  if (name === RECORD_MARKER) return 'record';
  if (name === RUN_NOW_MARKER) return { from: 'run', field: 'now' };
  let m = new RegExp(`^impacted_(${FIELD})$`).exec(name);
  if (m) return { from: 'impacted', field: m[1]! };
  m = new RegExp(`^issue_(${FIELD})$`).exec(name);
  if (m) return { from: 'issue', field: m[1]! };
  m = new RegExp(`^node_(${NODE})$`).exec(name);
  if (m) return { from: 'node', nodeId: m[1]! };
  m = new RegExp(`^out_(${NODE})_([a-z][A-Za-z0-9]*)$`).exec(name);
  if (m) return { from: 'output', nodeId: m[1]!, name: m[2]! };
  return null;
}

/** The marker name for a ParamRef. */
export function markerFor(ref: ParamRef): string {
  switch (ref.from) {
    case 'run':
      return RUN_NOW_MARKER;
    case 'impacted':
      return `impacted_${ref.field}`;
    case 'issue':
      return `issue_${ref.field}`;
    case 'node':
      return `node_${ref.nodeId}`;
    case 'output':
      return `out_${ref.nodeId}_${ref.name}`;
  }
}

/** Distinct marker names used by a query, in order of first appearance. */
export function markersIn(sql: string): string[] {
  const out: string[] = [];
  for (const t of tokenize(sql)) {
    if (t.kind !== 'marker') continue;
    const name = t.text.slice(1);
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** Throw unless every marker in the query is a known one (and :record_uid only where allowed). */
export function checkMarkers(sql: string, allowRecord = false): void {
  for (const name of markersIn(sql)) {
    const ref = parseMarker(name);
    if (ref === null) throw new SqlCheckError(`Unknown parameter :${name}.`, 'unknown-marker');
    if (ref === 'record' && !allowRecord) {
      throw new SqlCheckError(':record_uid can only be used in a condition about one record of an earlier set.', 'record-marker');
    }
  }
}

/** Replace every occurrence of a marker with literal SQL text (e.g. :record_uid → wbr.uid). */
export function replaceMarker(sql: string, marker: string, replacement: string): string {
  const tokens = significant(tokenize(sql)).map((t): Token =>
    t.kind === 'marker' && t.text.slice(1) === marker ? { kind: 'ident', text: replacement } : t,
  );
  return tokensText(tokens);
}

/**
 * Render a marker query to IRIS's positional form. Rejects :record_uid (it must
 * have been composed away) and unknown markers.
 */
export function renderFrozen(sql: string): FrozenSql {
  const params: ParamRef[] = [];
  const tokens = significant(tokenize(sql)).map((t): Token => {
    if (t.kind !== 'marker') return t;
    const ref = parseMarker(t.text.slice(1));
    if (ref === null) throw new SqlCheckError(`Unknown parameter ${t.text}.`, 'unknown-marker');
    if (ref === 'record') throw new SqlCheckError(`${t.text} was not composed into the query.`, 'record-marker');
    params.push(ref);
    return { kind: 'param', text: '?' };
  });
  const out = { sql: tokensText(tokens), params };
  const count = out.sql.split('').filter((c, i, all) => c === '?' && !insideLiteral(all, i)).length;
  if (count !== params.length) throw new SqlCheckError('Parameter count mismatch while rendering the query.', 'param-count');
  return out;
}

/** True when position i of the rendered SQL is inside a string literal or quoted name. */
function insideLiteral(chars: string[], i: number): boolean {
  let quote: string | null = null;
  for (let k = 0; k < i; k++) {
    const c = chars[k]!;
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') {
      quote = c;
    }
  }
  return quote !== null;
}

/**
 * Bind a marker query for execution: positional SQL plus the argument list, each
 * marker's value looked up by name. A missing value is an error, never a silent "".
 */
export function bindMarkers(
  sql: string,
  values: Readonly<Record<string, string>>,
): { sql: string; args: string[]; names: string[] } {
  const args: string[] = [];
  const names: string[] = [];
  const tokens = significant(tokenize(sql)).map((t): Token => {
    if (t.kind !== 'marker') return t;
    const name = t.text.slice(1);
    if (!(name in values)) throw new SqlCheckError(`No value for :${name}.`, 'unbound-marker');
    args.push(values[name]!);
    names.push(name);
    return { kind: 'param', text: '?' };
  });
  return { sql: tokensText(tokens), args, names };
}
