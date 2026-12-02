/**
 * (Mirror of the backend's util/html-entities.ts, which decodes on storing; this
 * one covers text stored before that.)
 *
 * Plain text that arrived HTML-escaped ("&lt;500, 500–1000, &gt;1000"): the SCO
 * AI Assistant's summaries and the Workbench Bot's own text are shown as text, so
 * an escaped "<" would read as "&lt;". Decodes the named entities that occur in
 * prose and every numeric one; anything else is left as it is.
 */
const NAMED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', le: '≤', ge: '≥' };

export function decodeHtmlEntities(text: string): string {
  // Twice at most: "&amp;lt;" (escaped twice) becomes "<", but plain "&" text is never touched.
  let out = text;
  for (let i = 0; i < 2 && /&(?:#\d+|#x[0-9a-f]+|[a-z]+);/i.test(out); i++) {
    out = out.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
      if (name[0] === '#') {
        const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      return NAMED[name.toLowerCase()] ?? whole;
    });
  }
  return out;
}
