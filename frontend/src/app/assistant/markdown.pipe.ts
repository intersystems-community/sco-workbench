import { Pipe, PipeTransform, inject } from '@angular/core';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { Marked, type Tokens } from 'marked';
import DOMPurify from 'dompurify';
import { formatSql, tokenizeSql } from '../business-process/sql-format';

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A fenced block tagged sql, or an untagged one that starts like a query. */
function isSqlBlock(token: Tokens.Code): boolean {
  const lang = (token.lang ?? '').trim().toLowerCase();
  return lang === 'sql' || (!lang && /^\s*(SELECT|WITH)\b/i.test(token.text));
}

/**
 * SQL laid out and coloured as the decision details show it (sql-code.ts): the same
 * formatter (whitespace only) and tokens, numbered lines, styled in styles.css.
 */
function renderSqlBlock(sql: string): string {
  const text = formatSql(sql) || sql;
  const lines = text.split('\n').map((line, i) => {
    const code = tokenizeSql(line).map((t) => `<span class="t-${t.kind}">${escapeHtml(t.text)}</span>`).join('');
    return `<span class="md-sql__line"><span class="md-sql__n" aria-hidden="true">${i + 1}</span><span class="md-sql__code">${code}</span></span>`;
  });
  return `<pre class="md-sql" aria-label="SQL"><code>${lines.join('')}</code></pre>\n`;
}

const md = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    // false: not SQL, so marked renders the block as usual.
    code: (token) => (isSqlBlock(token) ? renderSqlBlock(token.text) : false),
  },
});

/**
 * The chat's markdown as safe HTML.
 *
 * `marked` does NOT escape raw HTML: `<img onerror=…>` in the text comes out as is.
 * The text is the agent's, but it can quote SCO data (a record value, a supplier
 * name, an SCO AI Assistant answer), so the HTML is sanitized with DOMPurify's
 * default profile: scripts, event handlers, iframes and javascript: URLs go; the
 * markup markdown renders (tables, lists, code, links) and the SQL blocks' classes
 * and aria attributes stay.
 */
export function renderMarkdown(value: string | null | undefined): string {
  return DOMPurify.sanitize(md.parse(value ?? '', { async: false }) as string);
}

/**
 * Render GitHub-flavored markdown to HTML for the assistant timeline. The HTML is
 * already sanitized (renderMarkdown), so it is handed to Angular as trusted rather
 * than run through a second, stricter pass.
 */
@Pipe({ name: 'markdown', standalone: true })
export class MarkdownPipe implements PipeTransform {
  private readonly sanitizer = inject(DomSanitizer);

  transform(value: string | null | undefined): SafeHtml {
    return this.sanitizer.bypassSecurityTrustHtml(renderMarkdown(value));
  }
}
