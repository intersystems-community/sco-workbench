import { renderMarkdown } from './markdown.pipe';

const dom = (html: string) => {
  const el = document.createElement('div');
  el.innerHTML = html;
  return el;
};

describe('renderMarkdown — SQL in the chat', () => {
  const sql = 'select s.uid, s.status from SC_Data.SupplyShipment s where s.uid = :impacted_uid and s.quantity > 5';

  it('lays a ```sql block out and colours it like the decision details', () => {
    const el = dom(renderMarkdown('Here it is:\n\n```sql\n' + sql + '\n```\n'));
    const pre = el.querySelector('pre.md-sql')!;
    expect(pre).toBeTruthy();
    const lines = [...pre.querySelectorAll('.md-sql__line')].map((l) => l.querySelector('.md-sql__code')!.textContent);
    // One clause per line, AND on its own indented line (sql-format.ts).
    expect(lines[0]).toMatch(/^SELECT\b|^select\b/);
    expect(lines.some((l) => /^\s*FROM\b|^\s*from\b/.test(l ?? ''))).toBe(true);
    expect(lines.some((l) => /^\s+(AND|and)\b/.test(l ?? ''))).toBe(true);
    expect(pre.querySelectorAll('.md-sql__n')[0]!.textContent).toBe('1');
    expect(pre.querySelector('.t-keyword')).toBeTruthy();
    expect(pre.querySelector('.t-marker')!.textContent).toBe(':impacted_uid');
    expect(pre.querySelector('.t-number')!.textContent).toBe('5');
  });

  it('keeps every character of the SQL: formatting only changes whitespace', () => {
    const el = dom(renderMarkdown('```sql\n' + sql + '\n```'));
    const text = [...el.querySelectorAll('.md-sql__code')].map((l) => l.textContent).join(' ');
    expect(text.replace(/\s+/g, '')).toBe(sql.replace(/\s+/g, ''));
  });

  it('treats an untagged block that starts with SELECT or WITH as SQL', () => {
    expect(dom(renderMarkdown('```\nSELECT 1 AS answer\n```')).querySelector('pre.md-sql')).toBeTruthy();
    expect(dom(renderMarkdown('```\nwith x as (select 1) select * from x\n```')).querySelector('pre.md-sql')).toBeTruthy();
  });

  it('leaves other code blocks to the default rendering', () => {
    const el = dom(renderMarkdown('```json\n{"select": 1}\n```\n\n```\nnpm run build\n```'));
    expect(el.querySelector('pre.md-sql')).toBeNull();
    expect(el.querySelectorAll('pre code').length).toBe(2);
  });

  it('escapes the SQL: a string literal holding markup stays text', () => {
    const el = dom(renderMarkdown("```sql\nSELECT '<img src=x onerror=alert(1)>' AS answer\n```"));
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('.t-string')!.textContent).toBe("'<img src=x onerror=alert(1)>'");
  });

  it('leaves inline code and prose alone', () => {
    const el = dom(renderMarkdown('Use `SELECT 1` here.'));
    expect(el.querySelector('pre')).toBeNull();
    expect(el.querySelector('code')!.textContent).toBe('SELECT 1');
  });
});

describe('renderMarkdown — raw HTML in the text is sanitized', () => {
  it('drops script, event handlers and javascript: links that arrive as raw HTML', () => {
    const el = dom(
      renderMarkdown(
        'The supplier is <img src=x onerror="alert(1)"> <script>alert(2)</script>' +
          '<a href="javascript:alert(3)">here</a> <iframe src="https://example.com"></iframe>\n\n[link](javascript:alert(4))',
      ),
    );
    expect(el.querySelector('script')).toBeNull();
    expect(el.querySelector('iframe')).toBeNull();
    expect(el.querySelector('img')?.getAttribute('onerror') ?? null).toBeNull();
    for (const a of el.querySelectorAll('a')) expect(a.getAttribute('href') ?? '').not.toMatch(/^javascript:/i);
  });

  it('keeps the markdown it renders: tables, lists, code, links and emphasis', () => {
    const el = dom(
      renderMarkdown('**Bold** and `code`\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n[SCO](https://example.com/x)'),
    );
    expect(el.querySelector('strong')!.textContent).toBe('Bold');
    expect(el.querySelector('code')!.textContent).toBe('code');
    expect(el.querySelectorAll('li').length).toBe(2);
    expect(el.querySelectorAll('td').length).toBe(2);
    expect(el.querySelector('a')!.getAttribute('href')).toBe('https://example.com/x');
  });

  it('keeps the SQL block markup: its classes, numbered lines and label', () => {
    const el = dom(renderMarkdown('```sql\nSELECT 1 AS answer FROM SC_Data.Supplier WHERE uid = :impacted_uid\n```'));
    const pre = el.querySelector('pre.md-sql')!;
    expect(pre.getAttribute('aria-label')).toBe('SQL');
    expect(pre.querySelector('.md-sql__n')!.getAttribute('aria-hidden')).toBe('true');
    expect(pre.querySelector('.t-keyword')).toBeTruthy();
    expect(pre.querySelector('.t-marker')!.textContent).toBe(':impacted_uid');
  });
});
