/**
 * The parameters a SQL statement uses, listed under it once each with their meaning
 * ("the impacted object's uid") and, when a run bound it, its value — shared by the
 * SQL viewer and the SQL editor, so the list stays while the SQL is edited.
 *
 * With the node's parameters (`parameters`, from the backend): each name opens a window
 * with what it is — its type, how a run sets its value, the SQL behind it — a name the
 * node cannot use is flagged, and the ⓘ next to "Parameters" opens a window listing every
 * parameter the node may use.
 */
import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import type { NodeParameter } from '../services/process.models';
import { sqlMarkers } from './sql-display';
import { displayMarker, displaySqlMarkers, withNodeNames } from './node-name';
import { formatSql, tokenizeSql } from './sql-format';
import { BpModalComponent } from './editor/bp-modal';

/** The groups "Show all available parameters" lists, in order. */
const GROUPS: { source: NodeParameter['source'][]; title: string }[] = [
  { source: ['impacted'], title: 'The impacted record' },
  { source: ['node', 'output'], title: 'Earlier nodes on the path' },
  { source: ['run'], title: 'The run' },
  { source: ['issue'], title: 'The issue' },
];

interface Shown {
  marker: string;
  shown: string;
  meaning: string;
  value?: string;
  standIn: boolean;
  info: NodeParameter | null;
  /** Used in the SQL, but not a parameter this node can use. */
  unknown: boolean;
}

@Component({
  selector: 'app-sql-params',
  standalone: true,
  imports: [BpModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  // bp-common.css: its badges (stand-in, not yet, not a parameter this node can use).
  styleUrls: ['./sql-tokens.css', './bp-common.css'],
  styles: `
    :host { display: block; }
    .sqlc-params { margin: 6px 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
    .sqlc-params__title { font-size: 11px; font-weight: 600; color: var(--db-text-secondary, #5f6b7a); margin: 6px 0 0; }
    .sqlc-params__marker { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: #a3005f; }
    button.sqlc-params__marker {
      padding: 0; border: 0; background: none; font-size: inherit; cursor: pointer;
      text-decoration: underline dotted; text-underline-offset: 3px;
    }
    button.sqlc-params__marker:hover { color: #7a0047; text-decoration-style: solid; }
    button.sqlc-params__marker:focus-visible { outline: 2px solid var(--db-focus, #0066cc); outline-offset: 1px; border-radius: 2px; }
    .sqlc-params__value { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    .sqlc-params__stand { margin-left: 4px; }
    .sqlc-params__unknown { margin-left: 4px; }
    .sqlc-params__title { display: flex; align-items: center; gap: 4px; }
    /* The ⓘ: a plain icon (no border), blue on hover and while the list is open. */
    .sqlc-params__info {
      display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; padding: 0; border: 0;
      border-radius: 4px; background: none; color: var(--db-text-secondary, #5f6b7a); cursor: pointer;
    }
    .sqlc-params__info svg { width: 14px; height: 14px; }
    .sqlc-params__info:hover, .sqlc-params__info--on { color: #0066cc; }
    .sqlc-params__info:focus-visible { outline: 2px solid var(--db-focus, #0066cc); outline-offset: 1px; }
    /* Every parameter the node may use (its window): a table, a header row per group, the head kept in view. */
    /* Its own scroll area, so the window stays compact; the head stays in view as it scrolls. */
    .sqlc-ptable-wrap { max-height: min(440px, 60vh); overflow-y: auto; border: 1px solid #e3e6ea; border-radius: 8px; }
    .sqlc-ptable { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    .sqlc-ptable th, .sqlc-ptable td { padding: 4px 10px; text-align: left; vertical-align: top; border-bottom: 1px solid #eceef1; }
    .sqlc-ptable thead th {
      position: sticky; top: 0; z-index: 1; background: var(--db-surface, #fff);
      font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--db-text-secondary, #5f6b7a);
      border-bottom: 1px solid #d5dbe3;
    }
    .sqlc-ptable__group th { padding-top: 8px; background: #f6f8fa; font-weight: 600; color: #3d4752; }
    .sqlc-ptable tbody tr:not(.sqlc-ptable__group):hover td { background: #f8fafc; }
    .sqlc-ptable td:first-child { white-space: nowrap; }
    .sqlc-ptable__type { white-space: nowrap; color: var(--db-text-secondary, #5f6b7a); }
    .sqlc-ptable__badge { margin-left: 6px; }
    .sqlc-params__group { margin: 6px 0 2px; font-size: 11px; font-weight: 600; color: var(--db-text-secondary, #5f6b7a); }
    .sqlc-params__group:first-child { margin-top: 0; }
    .sqlc-params__off { color: var(--db-text-secondary, #5f6b7a); }
    .sp-detail { display: grid; grid-template-columns: max-content 1fr; gap: 6px 14px; margin: 0 0 12px; font-size: 13px; }
    .sp-detail dt { color: var(--db-text-secondary, #5f6b7a); font-weight: 600; }
    .sp-detail dd { margin: 0; }
    .sp-detail__sql {
      margin: 4px 0 0; padding: 8px 10px; border-radius: 8px; background: #f7f9fb; border: 1px solid #e3e7ec;
      font: 12px/1.6 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere;
    }
  `,
  template: `
    @if (params().length || available().length) {
      <p class="sqlc-params__title">
        Parameters
        @if (available().length) {
          <!-- Every parameter the node may use: shown when asked for. -->
          <button type="button" class="sqlc-params__info" data-testid="params-all-toggle" [class.sqlc-params__info--on]="allOpen()" aria-haspopup="dialog"
            [attr.aria-label]="allHint()" data-tooltip-pos="right" [attr.data-tooltip]="allHint()" (click)="allOpen.set(true)"
            ><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg></button>
        }
      </p>
    }
    @if (params().length) {
      <ul class="sqlc-params" data-testid="sql-params">
        @for (p of params(); track p.marker) {
          <li [attr.data-marker]="p.marker">
            @if (p.info) {
              <button type="button" class="sqlc-params__marker" [attr.data-testid]="'param-' + p.marker" (click)="open(p.info)">:{{ p.shown }}</button>
            } @else {
              <span class="sqlc-params__marker">:{{ p.shown }}</span>
            } — {{ p.meaning }}@if (p.value !== undefined) { = <span class="sqlc-params__value">{{ p.value === '' ? '(empty)' : p.value }}</span>}@if (p.standIn) { <span class="bp-badge bp-badge--warn sqlc-params__stand">stand-in</span>}@if (p.unknown) { <span class="bp-badge bp-badge--error sqlc-params__unknown" [attr.data-testid]="'param-unknown-' + p.marker">not a parameter this node can use</span>}
          </li>
        }
      </ul>
    }
    <!-- Every parameter the node may use, in a window (it scrolls when long); a name opens its own window on top. -->
    @if (allOpen()) {
      <app-bp-modal testId="params-all-window" [heading]="'Available parameters (' + available().length + ')'" (closed)="allOpen.set(false)">
        <div class="sqlc-ptable-wrap" data-testid="params-all-scroll">
        <table class="sqlc-ptable" data-testid="params-all">
          <thead><tr><th scope="col">Parameter</th><th scope="col">Stands for</th><th scope="col">Type</th></tr></thead>
          @for (g of groups(); track g.title) {
            <tbody>
              <tr class="sqlc-ptable__group"><th scope="colgroup" colspan="3">{{ g.title }} <span class="sqlc-params__off">({{ g.items.length }})</span></th></tr>
              @for (p of g.items; track p.marker) {
                <tr [attr.data-marker]="p.marker" [class.sqlc-params__off]="!!p.unavailable">
                  <td><button type="button" class="sqlc-params__marker" [attr.data-testid]="'param-all-' + p.marker" (click)="open(p)">:{{ shown(p.marker) }}</button></td>
                  <td>{{ meaningOf(p) }}@if (p.unavailable) { <span class="bp-badge bp-badge--warn sqlc-ptable__badge">not yet</span>}</td>
                  <td class="sqlc-ptable__type">{{ p.type }}</td>
                </tr>
              }
            </tbody>
          }
        </table>
        </div>
      </app-bp-modal>
    }

    @if (detail(); as d) {
      <app-bp-modal testId="param-window" [heading]="'Parameter :' + shown(d.marker)" (closed)="detail.set(null)">
        <dl class="sp-detail" data-testid="param-detail">
          <dt>Stands for</dt><dd data-testid="param-meaning">{{ meaningOf(d) }}</dd>
          <dt>Type</dt><dd data-testid="param-type">{{ d.type }}@if (d.irisType) {<span class="sqlc-params__off"> ({{ d.irisType }})</span>}</dd>
          <dt>Value</dt><dd data-testid="param-how">{{ howOf(d) }}</dd>
          @if (d.unavailable) { <dt>Can it be used?</dt><dd data-testid="param-unavailable">{{ unavailableOf(d) }}</dd> }
        </dl>
        @if (d.sql) {
          <p class="sqlc-params__group">{{ d.source === 'impacted' || d.source === 'issue' ? 'The same value, read with SQL' : 'The SQL that works it out' }}</p>
          <pre class="sp-detail__sql" data-testid="param-sql"><code>@for (t of sqlTokens(d.sql); track $index) {<span [class]="'t-' + t.kind">{{ t.text }}</span>}</code></pre>
        }
      </app-bp-modal>
    }
  `,
})
export class SqlParamsComponent {
  readonly sql = input.required<string>();
  /** The values a run bound, by marker. */
  readonly values = input<Readonly<Record<string, string>> | null>(null);
  /** Values that are stand-ins (no data to preview on). */
  readonly standIns = input<ReadonlySet<string> | null>(null);
  /** The parameters this node's SQL may use (null: not known here — the names are not explained). */
  readonly parameters = input<readonly NodeParameter[] | null>(null);

  /** The window with every parameter the node may use is open. */
  readonly allOpen = signal(false);
  readonly detail = signal<NodeParameter | null>(null);

  private readonly byMarker = computed(() => new Map((this.parameters() ?? []).map((p) => [p.marker, p])));

  readonly params = computed<Shown[]>(() => {
    const values = this.values();
    const stand = this.standIns();
    const known = this.parameters() !== null;
    return sqlMarkers(this.sql() ?? '').map((m) => {
      const value = values?.[m.marker];
      const info = this.byMarker().get(m.marker) ?? null;
      return {
        ...m,
        shown: displayMarker(m.marker),
        value,
        standIn: value !== undefined && !!stand?.has(value),
        info,
        unknown: known && !info,
      };
    });
  });

  /** Every parameter the node may use (the "Show all" list). */
  readonly available = computed(() => this.parameters() ?? []);
  /** The ⓘ's hint: what a click opens. */
  readonly allHint = computed(() => `Show all available parameters (${this.available().length})`);

  readonly groups = computed(() =>
    GROUPS.map((g) => ({ title: g.title, items: this.available().filter((p) => g.source.includes(p.source)) })).filter((g) => g.items.length),
  );

  shown(marker: string): string {
    return displayMarker(marker);
  }

  meaningOf(p: NodeParameter): string {
    return withNodeNames(p.meaning);
  }

  howOf(p: NodeParameter): string {
    return withNodeNames(p.how);
  }

  unavailableOf(p: NodeParameter): string {
    return withNodeNames(p.unavailable ?? '');
  }

  open(p: NodeParameter): void {
    this.detail.set(p);
  }

  /** The SQL as the editor shows it: laid out, coloured, node parameters as people read them. */
  sqlTokens(sql: string): ReturnType<typeof tokenizeSql> {
    const shown = displaySqlMarkers(sql);
    return tokenizeSql(formatSql(shown) || shown);
  }
}

