/**
 * Edge-label grammar (design §8.3). Parsed deterministically, never by AI: a
 * label that does not parse is an error on the canvas and blocks deploy.
 *
 *   yes|y|true · no|n|false (If nodes)
 *   <n  <=n  ≤n  >n  >=n  ≥n               n-m · n to m · between n and m (inclusive)
 *   =x · bare x                              !=x · <>x · not x
 *   x, y, z · in x, y, z
 *   "text"                                   a quoted value is always text, taken as written:
 *                                            commas inside are kept and "" is a quote
 *
 * The fallback branch of a Switch (taken when no other branch matches) is not a
 * word: it is the edge's `fallback` setting, so a category may be called "Other"
 * or "Otherwise". Older processes that labelled it default / else / otherwise /
 * other are read as fallback once (withLegacyFallbacks); every save records it.
 *
 * Numbers accept `1,000`, `$2,500`, `1000.5`, `.5` and `-3`. Text compares
 * case-insensitively and as a whole value. The same predicates are rendered to
 * ObjectScript by predicate-renderer.ts and evaluated here for the preview, so the
 * two are kept in lockstep by a shared test table.
 */
import type { ProcessDefinition } from './process-definition.model.js';

export type CmpOp = '<' | '<=' | '>' | '>=';

export type EdgePredicate =
  | { kind: 'yes' }
  | { kind: 'no' }
  | { kind: 'default' }
  | { kind: 'cmp'; op: CmpOp; value: number }
  | { kind: 'range'; min: number; max: number }
  | { kind: 'eq'; value: number }
  | { kind: 'ne'; value: number }
  | { kind: 'inNum'; values: number[] }
  | { kind: 'eqs'; value: string }
  | { kind: 'nes'; value: string }
  | { kind: 'in'; values: string[] };

export type ParsedLabel = { ok: true; pred: EdgePredicate } | { ok: false; error: string };

/** Which side of the numeric / categorical split a predicate is on. */
export type PredicateFamily = 'yesno' | 'default' | 'numeric' | 'categorical';

const YES = new Set(['yes', 'y', 'true']);
const NO = new Set(['no', 'n', 'false']);
/** The words older processes used for the fallback branch (read once by withLegacyFallbacks). */
const LEGACY_FALLBACK_WORDS = new Set(['default', 'else', 'otherwise', 'other']);

/**
 * A definition stored before the fallback branch was a setting: an edge with no
 * `fallback` field whose label is one of the old fallback words is the fallback.
 * Edges saved since always carry the field, so a category named "Other" is never
 * taken for one.
 */
export function withLegacyFallbacks<T extends Pick<ProcessDefinition, 'nodes' | 'edges'>>(def: T): T {
  if (!def?.edges?.length) return def;
  const switches = new Set((def.nodes ?? []).filter((n) => n.kind === 'switch').map((n) => n.id));
  let changed = false;
  const edges = def.edges.map((e) => {
    if (e.fallback !== undefined || !switches.has(e.from) || !LEGACY_FALLBACK_WORDS.has((e.label ?? '').trim().toLowerCase())) return e;
    changed = true;
    return { ...e, fallback: true };
  });
  return changed ? { ...def, edges } : def;
}

/** A number as users write it: optional sign, optional $, thousands commas, decimals. */
const NUMBER_RE = /^[-−]?\s*\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$|^[-−]?\s*\$?\s*\.\d+$/;

/** Parse a user-written number, or null. `1,000` → 1000, `$2,500` → 2500, `-3` → -3. */
export function parseNumber(raw: string): number | null {
  const s = raw.trim();
  if (!NUMBER_RE.test(s)) return null;
  const negative = /^[-−]/.test(s);
  const digits = s.replace(/^[-−]/, '').replace(/[$,\s]/g, '');
  const n = Number(digits);
  if (!Number.isFinite(n)) return null;
  return negative ? -n : n;
}

/**
 * Parse one edge label. `nodeKind` decides whether yes/no words are the If
 * branches (an If node) or ordinary category names (a switch); `fallback` (a
 * Switch's fallback branch) needs no label at all.
 */
export function parseEdgeLabel(label: string, nodeKind: 'if' | 'switch', fallback = false): ParsedLabel {
  const raw = (label ?? '').trim();
  if (nodeKind === 'switch' && fallback) return { ok: true, pred: { kind: 'default' } };
  if (!raw) return { ok: false, error: 'The edge has no label.' };
  const lower = raw.toLowerCase().replace(/\s+/g, ' ');

  if (nodeKind === 'if') {
    if (YES.has(lower)) return { ok: true, pred: { kind: 'yes' } };
    if (NO.has(lower)) return { ok: true, pred: { kind: 'no' } };
    return { ok: false, error: `An If branch must be labelled Yes or No, not "${raw}".` };
  }

  // Quoted: always text, exactly as written — one value, or a list of them.
  if (raw.startsWith('"') || raw.startsWith("'")) {
    const items = splitValues(raw);
    if (!items.ok) return { ok: false, error: items.error };
    return items.values.length === 1 ? { ok: true, pred: { kind: 'eqs', value: items.values[0]!.text } } : listPredicate(raw, items.values);
  }

  // Comparisons: <n <=n ≤n >n >=n ≥n
  const cmp = /^(<=|>=|≤|≥|<|>)\s*(.+)$/.exec(raw);
  if (cmp && !raw.startsWith('<>')) {
    const n = parseNumber(cmp[2]!);
    if (n === null) return { ok: false, error: `"${raw}" compares with "${cmp[2]!.trim()}", which is not a number.` };
    const op = ({ '≤': '<=', '≥': '>=' } as Record<string, CmpOp>)[cmp[1]!] ?? (cmp[1] as CmpOp);
    return { ok: true, pred: { kind: 'cmp', op, value: n } };
  }

  // Not equal: !=x <>x not x
  const ne = /^(?:!=|<>)\s*(.*)$/.exec(raw) ?? /^not\s+(.+)$/i.exec(raw);
  if (ne) {
    const v = ne[1]!.trim();
    if (!v) return { ok: false, error: `"${raw}" says "not equal" but names no value.` };
    const one = single(raw, v);
    if (!one.ok) return one;
    const n = one.quoted ? null : parseNumber(one.text);
    return { ok: true, pred: n === null ? { kind: 'nes', value: one.text } : { kind: 'ne', value: n } };
  }

  // Explicit equality: =x
  const eq = /^=\s*(.+)$/.exec(raw);
  if (eq) {
    const one = single(raw, eq[1]!.trim());
    if (!one.ok) return one;
    return { ok: true, pred: one.quoted ? { kind: 'eqs', value: one.text } : equality(one.text) };
  }

  // Ranges: between n and m · n to m · n-m (inclusive). Only when both ends are
  // numbers, so a category such as "Route to dock" stays a category.
  const between = /^between\s+(.+?)\s+and\s+(.+)$/i.exec(raw) ?? /^(.+?)\s+to\s+(.+)$/i.exec(raw);
  if (between && parseNumber(between[1]!) !== null && parseNumber(between[2]!) !== null) {
    return range(raw, between[1]!, between[2]!);
  }
  const dash = /^([-−]?\s*\$?[\d,.]+)\s*[-–—]\s*([-−]?\s*\$?[\d,.]+)$/.exec(raw);
  if (dash && parseNumber(raw) === null) return range(raw, dash[1]!, dash[2]!);

  // Lists: in x, y, z · x, y, z   (but "1,000" is a number, not a list)
  const inList = /^in\s+(.+)$/i.exec(raw);
  if (inList || (raw.includes(',') && parseNumber(raw) === null)) {
    const items = splitValues(inList ? inList[1]! : raw);
    if (!items.ok) return { ok: false, error: items.error };
    return listPredicate(raw, items.values);
  }

  return { ok: true, pred: equality(raw) };
}

interface ValueToken {
  text: string;
  quoted: boolean;
}

/**
 * Comma-separated values, each plain (trimmed) or quoted with "…" or '…' (taken
 * exactly as written; the quote doubled inside — "" or '' — is a quote).
 */
function splitValues(raw: string): { ok: true; values: ValueToken[] } | { ok: false; error: string } {
  const values: ValueToken[] = [];
  let i = 0;
  const s = raw.trim();
  while (i <= s.length) {
    while (s[i] === ' ' || s[i] === '\t') i++;
    const q = s[i];
    if (q === '"' || q === "'") {
      let text = '';
      let j = i + 1;
      for (;;) {
        if (j >= s.length) return { ok: false, error: `"${raw}" has a quote that is never closed.` };
        if (s[j] === q) {
          if (s[j + 1] === q) {
            text += q;
            j += 2;
            continue;
          }
          break;
        }
        text += s[j++];
      }
      j++;
      while (s[j] === ' ' || s[j] === '\t') j++;
      if (j < s.length && s[j] !== ',') return { ok: false, error: `In "${raw}", put a comma between the values after the quoted ${q}${text}${q}.` };
      values.push({ text, quoted: true });
      i = j + 1;
    } else {
      const end = s.indexOf(',', i);
      const text = (end < 0 ? s.slice(i) : s.slice(i, end)).trim();
      if (text) values.push({ text, quoted: false });
      if (end < 0) break;
      i = end + 1;
    }
  }
  if (!values.length) return { ok: false, error: `"${raw}" is an empty list.` };
  return { ok: true, values };
}

/** One value after = / not: quoted or plain, but never a list. */
function single(raw: string, v: string): ({ ok: true } & ValueToken) | { ok: false; error: string } {
  if (!v.startsWith('"') && !v.startsWith("'")) return { ok: true, text: v, quoted: false };
  const items = splitValues(v);
  if (!items.ok) return items;
  if (items.values.length !== 1) return { ok: false, error: `"${raw}" names several values; list them without = or not.` };
  return { ok: true, ...items.values[0]! };
}

/** A list of values: all numbers (unquoted) is a number list, else a list of texts. */
function listPredicate(raw: string, values: ValueToken[]): ParsedLabel {
  if (!values.length) return { ok: false, error: `"${raw}" is an empty list.` };
  const nums = values.map((v) => (v.quoted ? null : parseNumber(v.text)));
  if (nums.every((n) => n !== null)) return { ok: true, pred: { kind: 'inNum', values: nums as number[] } };
  return { ok: true, pred: { kind: 'in', values: values.map((v) => v.text) } };
}

function equality(v: string): EdgePredicate {
  const n = parseNumber(v);
  return n === null ? { kind: 'eqs', value: v.trim() } : { kind: 'eq', value: n };
}

function range(raw: string, a: string, b: string): ParsedLabel {
  const min = parseNumber(a);
  const max = parseNumber(b);
  if (min === null || max === null) return { ok: false, error: `"${raw}" is not a range of two numbers.` };
  if (min > max) return { ok: false, error: `"${raw}" runs backwards: ${min} is greater than ${max}.` };
  return { ok: true, pred: { kind: 'range', min, max } };
}

export function predicateFamily(pred: EdgePredicate): PredicateFamily {
  switch (pred.kind) {
    case 'yes':
    case 'no':
      return 'yesno';
    case 'default':
      return 'default';
    case 'cmp':
    case 'range':
    case 'eq':
    case 'ne':
    case 'inNum':
      return 'numeric';
    default:
      return 'categorical';
  }
}

/** The literal category values a categorical predicate mentions. */
export function categoryValues(pred: EdgePredicate): string[] {
  switch (pred.kind) {
    case 'eqs':
    case 'nes':
      return [pred.value];
    case 'in':
      return pred.values;
    default:
      return [];
  }
}

/** Human-readable form of a predicate, for plan summaries and errors. */
export function describePredicate(pred: EdgePredicate): string {
  switch (pred.kind) {
    case 'yes':
      return 'Yes';
    case 'no':
      return 'No';
    case 'default':
      return 'any other value (fallback)';
    case 'cmp':
      return `${pred.op} ${pred.value}`;
    case 'range':
      return `${pred.min}–${pred.max}`;
    case 'eq':
      return `= ${pred.value}`;
    case 'ne':
      return `≠ ${pred.value}`;
    case 'inNum':
      return `in ${pred.values.join(', ')}`;
    case 'eqs':
      return `"${pred.value}"`;
    case 'nes':
      return `not "${pred.value}"`;
    case 'in':
      return `in ${pred.values.map((v) => `"${v}"`).join(', ')}`;
  }
}

// ── Evaluation (the preview's mirror of the rendered ObjectScript) ─────

/**
 * Does a node value satisfy a predicate? `v` is the mapped value (value-mapping.ts):
 * "yes"/"no", a canonical number, or a label. "" (undetermined) satisfies nothing —
 * the generated BPL tests for it in its own first case.
 */
export function evalPredicate(pred: EdgePredicate, v: string): boolean {
  if (v === '') return false;
  const upper = v.toUpperCase();
  const num = Number(v);
  const numeric = v.trim() !== '' && Number.isFinite(num);
  switch (pred.kind) {
    case 'yes':
      return v === 'yes';
    case 'no':
      return v === 'no';
    case 'default':
      return true;
    case 'cmp':
      if (!numeric) return false;
      return pred.op === '<' ? num < pred.value : pred.op === '<=' ? num <= pred.value : pred.op === '>' ? num > pred.value : num >= pred.value;
    case 'range':
      return numeric && num >= pred.min && num <= pred.max;
    case 'eq':
      return numeric && num === pred.value;
    case 'ne':
      return numeric && num !== pred.value;
    case 'inNum':
      return numeric && pred.values.includes(num);
    case 'eqs':
      return upper === pred.value.toUpperCase();
    case 'nes':
      return upper !== pred.value.toUpperCase();
    case 'in':
      return pred.values.some((x) => x.toUpperCase() === upper);
  }
}

export interface LabelledEdge {
  id: string;
  to: string;
  label: string;
  order: number;
  pred: EdgePredicate;
}

/**
 * The edge a value takes, in the order the BPL tests them: the first matching
 * non-default edge, else the default edge, else null (no rule matched).
 * `''` (undetermined) takes no edge.
 */
export function selectEdge(edges: LabelledEdge[], v: string): LabelledEdge | null {
  if (v === '') return null;
  const ordered = [...edges].sort((a, b) => a.order - b.order);
  const hit = ordered.find((e) => e.pred.kind !== 'default' && evalPredicate(e.pred, v));
  return hit ?? ordered.find((e) => e.pred.kind === 'default') ?? null;
}

// ── Numeric coverage: overlaps are errors, gaps are warnings ───────────

interface Interval {
  lo: number;
  loClosed: boolean;
  hi: number;
  hiClosed: boolean;
}

function intervalsOf(pred: EdgePredicate): Interval[] {
  switch (pred.kind) {
    case 'cmp':
      switch (pred.op) {
        case '<':
          return [{ lo: -Infinity, loClosed: true, hi: pred.value, hiClosed: false }];
        case '<=':
          return [{ lo: -Infinity, loClosed: true, hi: pred.value, hiClosed: true }];
        case '>':
          return [{ lo: pred.value, loClosed: false, hi: Infinity, hiClosed: true }];
        case '>=':
          return [{ lo: pred.value, loClosed: true, hi: Infinity, hiClosed: true }];
      }
      return [];
    case 'range':
      return [{ lo: pred.min, loClosed: true, hi: pred.max, hiClosed: true }];
    case 'eq':
      return [{ lo: pred.value, loClosed: true, hi: pred.value, hiClosed: true }];
    case 'inNum':
      return pred.values.map((v) => ({ lo: v, loClosed: true, hi: v, hiClosed: true }));
    case 'ne':
      return [
        { lo: -Infinity, loClosed: true, hi: pred.value, hiClosed: false },
        { lo: pred.value, loClosed: false, hi: Infinity, hiClosed: true },
      ];
    default:
      return [];
  }
}

function isEmpty(i: Interval): boolean {
  return i.lo > i.hi || (i.lo === i.hi && !(i.loClosed && i.hiClosed));
}

function intersect(a: Interval, b: Interval): Interval {
  const lo = Math.max(a.lo, b.lo);
  const hi = Math.min(a.hi, b.hi);
  const loClosed = (a.lo === lo ? a.loClosed : true) && (b.lo === lo ? b.loClosed : true);
  const hiClosed = (a.hi === hi ? a.hiClosed : true) && (b.hi === hi ? b.hiClosed : true);
  return { lo, loClosed, hi, hiClosed };
}

/** Pairs of numeric edges whose value ranges overlap (cases are first-match, so this is an error). */
export function numericOverlaps(edges: LabelledEdge[]): Array<[LabelledEdge, LabelledEdge]> {
  const out: Array<[LabelledEdge, LabelledEdge]> = [];
  const numeric = edges.filter((e) => predicateFamily(e.pred) === 'numeric');
  for (let i = 0; i < numeric.length; i++) {
    for (let j = i + 1; j < numeric.length; j++) {
      const a = intervalsOf(numeric[i]!.pred);
      const b = intervalsOf(numeric[j]!.pred);
      if (a.some((x) => b.some((y) => !isEmpty(intersect(x, y))))) out.push([numeric[i]!, numeric[j]!]);
    }
  }
  return out;
}

/**
 * The first number range no numeric edge covers, described in words, or null when
 * the edges cover every number. Used only when the switch has no default edge.
 */
export function numericGap(edges: LabelledEdge[]): string | null {
  const intervals = edges.flatMap((e) => intervalsOf(e.pred)).filter((i) => !isEmpty(i));
  intervals.sort((a, b) => a.lo - b.lo || Number(b.loClosed) - Number(a.loClosed));
  let reach = -Infinity;
  let reachClosed = false;
  for (const i of intervals) {
    const startsAfter = i.lo > reach || (i.lo === reach && !reachClosed && !i.loClosed && reach !== -Infinity);
    if (startsAfter) return describeGap(reach, reachClosed, i.lo, i.loClosed);
    if (i.hi > reach || (i.hi === reach && i.hiClosed)) {
      reachClosed = i.hi > reach ? i.hiClosed : reachClosed || i.hiClosed;
      reach = i.hi;
    }
  }
  if (reach !== Infinity) return describeGap(reach, reachClosed, Infinity, false);
  return null;
}

function describeGap(from: number, fromCovered: boolean, to: number, toCovered: boolean): string {
  if (from === -Infinity) return `values ${toCovered ? 'below' : 'up to and including'} ${to}`;
  if (to === Infinity) return `values ${fromCovered ? 'above' : 'from'} ${from}`;
  if (from === to) return `the value ${from}`;
  return `values between ${from} and ${to}`;
}
