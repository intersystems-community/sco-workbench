/**
 * Editing one SQL statement with the same look as viewing it: the SQL starts laid
 * out (sql-format.ts — whitespace only), is coloured by token as it is typed, and
 * the parameters it uses stay listed under it. A transparent textarea lies exactly
 * over a highlighted copy of its text (same font, padding and scroll), so typing,
 * selecting and pasting are the browser's own.
 *
 * Typing ":" offers the node's parameters (`parameters`) whose names start with what is
 * typed after it: ↑ ↓ to move, Enter or Tab to insert, Escape to close (the window around
 * stays open).
 */
import { displayMarker, displaySqlMarkers, storedSqlMarkers, withNodeNames } from './node-name';
import type { NodeParameter } from '../services/process.models';
import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, input, output, signal, untracked, viewChild } from '@angular/core';
import { formatSql, tokenizeSql } from './sql-format';
import { SqlParamsComponent } from './sql-params';

/** How many parameters ":" offers at once (the list scrolls; typing narrows it). */
const SUGGESTION_MAX = 50;
let nextListId = 0;

@Component({
  selector: 'app-sql-editor',
  standalone: true,
  imports: [SqlParamsComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['./sql-tokens.css'],
  styles: `
    :host { display: block; }
    .sqle {
      position: relative; margin: 4px 0 0; border-radius: 8px; background: #fff; border: 1px solid #b9c7d8;
      font: 12px/1.6 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: #24292f;
    }
    .sqle:focus-within { border-color: #0066cc; box-shadow: 0 0 0 2px rgb(0 102 204 / 15%); }
    .sqle__hl, .sqle__ta {
      margin: 0; padding: 8px 10px; border: 0; box-sizing: border-box; width: 100%; min-height: 140px;
      font: inherit; letter-spacing: normal; tab-size: 2; white-space: pre-wrap; overflow-wrap: anywhere;
    }
    .sqle__hl { position: absolute; inset: 0; overflow: hidden; pointer-events: none; }
    .sqle__ta {
      position: relative; display: block; resize: vertical; max-height: 420px; overflow: auto;
      background: transparent; color: transparent; caret-color: #24292f; outline: none;
    }
    .sqle__ta::selection { background: rgb(0 102 204 / 22%); color: transparent; }
    /* The copy must line up glyph for glyph with the textarea: no extra width or weight. */
    .sqle__hl .t-marker { padding: 0; border-radius: 0; }
    .sqle__hl .t-keyword { font-weight: inherit; }
    /* The parameters ":" offers, under the box. */
    .sqle__ac {
      position: absolute; left: 0; right: 0; top: calc(100% + 4px); z-index: 30; margin: 0; padding: 4px; list-style: none;
      max-height: 240px; overflow-y: auto; background: #fff; border: 1px solid #c9d3df; border-radius: 8px;
      box-shadow: 0 8px 24px rgb(0 0 0 / 14%); font: 12px/1.4 system-ui, -apple-system, sans-serif;
    }
    .sqle__ac-item { display: flex; align-items: baseline; gap: 8px; padding: 5px 8px; border-radius: 6px; cursor: pointer; }
    .sqle__ac-item--on, .sqle__ac-item:hover { background: #e8f0fb; }
    .sqle__ac-name { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: #a3005f; white-space: nowrap; }
    .sqle__ac-meaning { flex: 1; min-width: 0; color: #24292f; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .sqle__ac-type { color: #6b7785; white-space: nowrap; }
  `,
  template: `
    <div class="sqle">
      <pre class="sqle__hl" aria-hidden="true" #hl><code>@for (t of tokens(); track $index) {<span [class]="'t-' + t.kind">{{ t.text }}</span>}{{ '\\n' }}</code></pre>
      <textarea class="sqle__ta" #ta [attr.data-testid]="testId()" spellcheck="false" autocomplete="off" autocapitalize="off" [attr.aria-label]="label()"
        aria-autocomplete="list" [attr.aria-controls]="suggestions().length ? listId : null" [attr.aria-expanded]="suggestions().length > 0"
        [attr.aria-activedescendant]="suggestions().length ? listId + '-' + active() : null"
        [value]="text()" (input)="onInput($any($event.target).value)" (keydown)="onKeydown($event)" (blur)="closeSuggestions()" (scroll)="syncScroll()"></textarea>
      @if (suggestions(); as list) {
        @if (list.length) {
          <ul class="sqle__ac" role="listbox" [id]="listId" data-testid="sql-autocomplete" aria-label="Parameters">
            @for (p of list; track p.marker; let i = $index) {
              <li class="sqle__ac-item" role="option" [id]="listId + '-' + i" [class.sqle__ac-item--on]="i === active()" [attr.aria-selected]="i === active()"
                [attr.data-marker]="p.marker" (mousedown)="$event.preventDefault(); accept(i)">
                <span class="sqle__ac-name">:{{ shown(p.marker) }}</span><span class="sqle__ac-meaning">{{ meaning(p) }}</span><span class="sqle__ac-type">{{ p.type }}</span>
              </li>
            }
          </ul>
        }
      }
    </div>
    <app-sql-params [sql]="storedText()" [parameters]="parameters()" />
  `,
})
export class SqlEditorComponent {
  /** The SQL to start from (laid out before editing). */
  readonly value = input.required<string>();
  readonly label = input('SQL');
  /** The textarea's data-testid. */
  readonly testId = input('sql-text');
  readonly valueChange = output<string>();
  /** The parameters the node's SQL may use: offered after ":" and explained in the list under it. */
  readonly parameters = input<readonly NodeParameter[] | null>(null);

  readonly text = signal('');
  readonly listId = `sqle-ac-${++nextListId}`;
  /** The ":" being typed: where it starts and what follows it, up to the caret; null when none. */
  private readonly typing = signal<{ start: number; end: number; prefix: string } | null>(null);
  readonly active = signal(0);
  /** The parameters whose names start with what follows the ":", usable ones only. */
  readonly suggestions = computed<NodeParameter[]>(() => {
    const t = this.typing();
    if (!t) return [];
    const prefix = t.prefix.toLowerCase();
    return (this.parameters() ?? []).filter((p) => !p.unavailable && displayMarker(p.marker).toLowerCase().startsWith(prefix)).slice(0, SUGGESTION_MAX);
  });
  readonly tokens = computed(() => tokenizeSql(this.text()));
  /** The text being edited, with the internal parameter names (what is saved). */
  readonly storedText = computed(() => storedSqlMarkers(this.text()));
  private readonly hl = viewChild<ElementRef<HTMLPreElement>>('hl');
  private readonly ta = viewChild<ElementRef<HTMLTextAreaElement>>('ta');

  constructor() {
    // A new starting SQL: show it laid out, and hand that text up as the value being edited.
    effect(() => {
      const raw = this.value() ?? '';
      untracked(() => {
        const laidOut = formatSql(raw) || raw;
        // Shown with node parameters as people read them (:node_4); handed up as stored (:node_n4).
        this.text.set(displaySqlMarkers(laidOut));
        this.valueChange.emit(storedSqlMarkers(laidOut));
      });
    });
  }

  onInput(value: string): void {
    this.text.set(value);
    this.valueChange.emit(storedSqlMarkers(value));
    this.findTyping(value, this.ta()?.nativeElement.selectionStart ?? value.length);
    queueMicrotask(() => this.syncScroll());
  }

  /** ↑ ↓ move through the offered parameters, Enter or Tab inserts one, Escape closes the list. */
  onKeydown(e: KeyboardEvent): void {
    const n = this.suggestions().length;
    if (!n) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      this.active.set((this.active() + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      this.accept(this.active());
    } else if (e.key === 'Escape') {
      // The list closes; the window the editor is in stays open.
      e.preventDefault();
      e.stopPropagation();
      this.closeSuggestions();
    }
  }

  /** Put the chosen parameter in place of the ":" and what follows it. */
  accept(i: number): void {
    const t = this.typing();
    const p = this.suggestions()[i];
    if (!t || !p) return;
    const name = `:${displayMarker(p.marker)}`;
    const value = this.text().slice(0, t.start) + name + this.text().slice(t.end);
    const caret = t.start + name.length;
    this.text.set(value);
    this.valueChange.emit(storedSqlMarkers(value));
    this.closeSuggestions();
    const ta = this.ta()?.nativeElement;
    if (ta) {
      ta.value = value;
      ta.focus();
      ta.setSelectionRange(caret, caret);
    }
  }

  closeSuggestions(): void {
    this.typing.set(null);
    this.active.set(0);
  }

  shown(marker: string): string {
    return displayMarker(marker);
  }

  meaning(p: NodeParameter): string {
    return withNodeNames(p.meaning);
  }

  /** A ":" right before the caret, not part of a "::" cast or a word: what is being typed after it. */
  private findTyping(value: string, caret: number): void {
    const m = /(^|[^A-Za-z0-9_:]):([A-Za-z0-9_]*)$/.exec(value.slice(0, caret));
    if (!m || !this.parameters()?.length) {
      this.closeSuggestions();
      return;
    }
    const start = caret - m[2]!.length - 1;
    const before = this.typing();
    this.typing.set({ start, end: caret, prefix: m[2]! });
    if (!before || before.start !== start) this.active.set(0);
    else if (this.active() >= this.suggestions().length) this.active.set(0);
  }

  /** Keep the highlighted copy under the text as the textarea scrolls. */
  syncScroll(): void {
    const ta = this.ta()?.nativeElement;
    const hl = this.hl()?.nativeElement;
    if (ta && hl) {
      hl.scrollTop = ta.scrollTop;
      hl.scrollLeft = ta.scrollLeft;
    }
  }
}
