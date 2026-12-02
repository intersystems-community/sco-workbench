/**
 * One SQL statement as the editor shows it: laid out (sql-format.ts — whitespace
 * only), coloured by token and numbered, with the parameters it uses listed under
 * the block — each with its meaning ("the impacted object's uid") and, when a run
 * bound it, its value. Every SQL block of the decision panels uses it, so they all
 * read the same.
 */
import type { NodeParameter } from '../services/process.models';
import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { formatSql, tokenizeSql, type SqlToken } from './sql-format';
import { SqlParamsComponent } from './sql-params';
import { displaySqlMarkers } from './node-name';

interface CodeLine {
  n: number;
  tokens: SqlToken[];
}

@Component({
  selector: 'app-sql-code',
  standalone: true,
  imports: [SqlParamsComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['./sql-tokens.css'],
  styles: `
    :host { display: block; }
    .sqlc {
      margin: 4px 0 0; padding: 8px 0; border-radius: 8px; background: #f7f9fb; border: 1px solid #e3e7ec;
      font: 12px/1.6 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: #24292f;
      max-height: 320px; overflow: auto;
    }
    .sqlc__line { display: flex; white-space: pre; padding: 0 10px 0 0; }
    .sqlc__line:hover { background: #eef3f8; }
    .sqlc__n { flex: none; width: 2.6em; padding-right: 10px; text-align: right; color: #a0a8b3; user-select: none; }
    .sqlc__code { flex: 1; min-width: 0; }
  `,
  template: `
    <pre class="sqlc" [attr.aria-label]="label()"><code>@for (line of lines(); track line.n) {<span class="sqlc__line"><span class="sqlc__n" aria-hidden="true">{{ line.n }}</span><span class="sqlc__code">@for (t of line.tokens; track $index) {<span [class]="'t-' + t.kind">{{ t.text }}</span>}</span></span>}</code></pre>
    <app-sql-params [sql]="sql()" [values]="values()" [standIns]="standIns()" [parameters]="parameters()" />
  `,
})
export class SqlCodeComponent {
  readonly sql = input.required<string>();
  /** Lay the SQL out (default); off shows it exactly as stored, line for line. */
  readonly format = input(true);
  readonly label = input('SQL');
  /** The values a run bound, by marker (shown after each parameter's meaning). */
  readonly values = input<Readonly<Record<string, string>> | null>(null);
  /** Values that are stand-ins (no data to preview on). */
  readonly standIns = input<ReadonlySet<string> | null>(null);
  /** The parameters the node's SQL may use: each name in the list then explains itself. */
  readonly parameters = input<readonly NodeParameter[] | null>(null);

  readonly lines = computed<CodeLine[]>(() => {
    // Node parameters as people read them (:node_4); the SQL itself is unchanged.
    const raw = displaySqlMarkers(this.sql() ?? '');
    const text = this.format() ? formatSql(raw) || raw : raw;
    return text ? text.split('\n').map((l, i) => ({ n: i + 1, tokens: tokenizeSql(l) })) : [];
  });

}
