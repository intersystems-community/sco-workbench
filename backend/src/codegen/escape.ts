/**
 * Escaping shared by the deterministic class generators (data-integration
 * pipelines, issue-analysis business processes). User text reaches generated
 * XML only through `xmlAttr`, and ObjectScript string literals only through
 * `osStr`, so neither generator ever hand-escapes.
 */

/**
 * Escape a string for a SINGLE-quoted XML attribute value — every generated
 * BPL/DTL attribute is single-quoted, so `'` is escaped and `"` (common in
 * ObjectScript conditions) stays readable.
 */
export function xmlAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&apos;');
}

/** Quote an ObjectScript string literal. */
export function osStr(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

/** Split a fully-qualified class name into its package and short name. */
export function splitClass(fqn: string): { pkg: string; short: string } {
  const i = fqn.lastIndexOf('.');
  return { pkg: fqn.slice(0, i), short: fqn.slice(i + 1) };
}

/**
 * Sanitize a user-facing name into a legal ObjectScript class-name segment:
 * keep letters/digits, drop everything else, ensure it starts with a letter.
 * "ERP Orders" → "ERPOrders"; "3-way" → "P3way". Empty → `fallback`.
 */
export function sanitizeClassSegment(name: string, fallback: string): string {
  const cleaned = (name || '').replace(/[^A-Za-z0-9]/g, '');
  if (!cleaned) return fallback;
  return /^[A-Za-z]/.test(cleaned) ? cleaned : `P${cleaned}`;
}
