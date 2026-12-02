/**
 * What a decision's SQL means, opened from the ⓘ on its SQL (in a window): the summary
 * in plain words (what the SQL does, how the answer is decided, the context it relies
 * on), then the technical details — the question sent to the SCO AI Assistant, the
 * query's shape and every query behind the decision. Read-only.
 */
import type { NodeParameter } from '../../services/process.models';
import { WithNodeNamesPipe } from '../node-name';
import { ChangeDetectionStrategy, Component, computed, inject, input, effect, untracked, signal } from '@angular/core';
import type { NodeLogic } from '../../services/process.models';
import { formatTime } from '../process-state';
import { shapeSummary, sqlBlocks } from '../sql-display';
import { plainWords } from '../plain-words';
import { SqlCodeComponent } from '../sql-code';
import { ProcessEditorStore } from './process-editor.store';

@Component({
  selector: 'app-sql-about',
  standalone: true,
  imports: [SqlCodeComponent, WithNodeNamesPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['../bp-common.css', './plan-dialog.css', './sql-preview.css'],
  template: `
    @if (logic(); as l) {
      @if (plain(); as pw) {
        <section class="pd-section" data-testid="summary" aria-labelledby="sa-summary">
          <h4 class="pd-section__title" id="sa-summary">Summary</h4>
          <div class="sp-plain">
            @if (pw.sqlSummary) {
              <p data-testid="plain-sql-summary"><strong>What the SQL does</strong> {{ pw.sqlSummary | withNodeNames }}</p>
            }
            <p data-testid="plain-decided"><strong>How the answer is decided</strong> {{ pw.decided | withNodeNames }}</p>
            @for (c of pw.clauses; track c.n) {
              <p class="sp-plain__clause"><strong>Clause {{ c.n }}</strong> {{ c.text | withNodeNames }}.@if (c.summary) { {{ c.summary | withNodeNames }}} {{ c.decided | withNodeNames }}</p>
            }
            @if (pw.uses.length || l.memoryRefs?.length || l.entityRefs?.length) {
              <div class="sp-plain__context" data-testid="plain-context">
                <!-- The space sits inside the span: Angular drops a whitespace-only gap between tags. -->
                <p><strong>Context it relies on</strong>@if (pw.uses.length) {<span data-testid="plain-uses"> {{ pw.uses.join(', ') | withNodeNames }}</span>}</p>
                @if (l.memoryRefs?.length || l.entityRefs?.length) {
                  <ul class="sp-plain__refs">
                    @for (m of l.memoryRefs ?? []; track m.uid) { <li><span class="bp-badge">memory</span> {{ m.excerpt }}</li> }
                    @for (e of l.entityRefs ?? []; track e.term + e.value) {
                      <li><span class="bp-badge">value</span> “{{ e.term }}” → <span class="bp-mono">{{ e.table }}.{{ e.column }} = '{{ e.value }}'</span></li>
                    }
                  </ul>
                }
              </div>
            }
          </div>
        </section>
      }

      <section class="pd-section" data-testid="technical-details" aria-labelledby="sa-technical">
        <h4 class="pd-section__title" id="sa-technical">More technical details</h4>
        <div class="sp-tech">
          <dl class="sp-facts">
            <dt>Helper question sent to SCO AI Assistant</dt><dd data-testid="question">{{ l.question | withNodeNames }}</dd>
            <dt>Shape</dt><dd data-testid="shape">{{ shape() }} · {{ formatTime(l.source.generatedAt) }}</dd>
          </dl>
          @for (block of allSql(); track block.title) {
            <div class="sp-sql">
              <div class="bp-label">{{ block.title }}</div>
              <app-sql-code [sql]="block.sql" [label]="block.title" [parameters]="parameters()" />
            </div>
          }
        </div>
      </section>
    }
  `,
})
export class SqlAboutComponent {
  private readonly store = inject(ProcessEditorStore);
  readonly nodeId = input.required<string>();
  /** The parameters this node's SQL may use (explained in the list under each SQL, offered after ":"); null until read. */
  readonly parameters = signal<NodeParameter[] | null>(null);
  private readonly loadParameters = effect(() => {
    const id = this.nodeId();
    this.store.caseData(); // a save or a test can change what the node may use
    untracked(() => {
      void this.store.nodeParameters(id).then((p) => {
        if (this.nodeId() === id) this.parameters.set(p);
      });
    });
  });

  /** An unconfirmed draft wins over the confirmed logic, as in the node's details. */
  readonly logic = computed<NodeLogic | null>(() => this.store.caseData()?.drafts[this.nodeId()] ?? this.store.caseData()?.nodeLogic[this.nodeId()] ?? null);
  /** The SQL in words: what it does, how the answer is decided, what it uses. */
  readonly plain = computed(() => {
    const l = this.logic();
    return l ? plainWords(l, this.store.draft().binding.impactedObjectType) : null;
  });
  /** The query's shape, without who wrote it. */
  readonly shape = computed(() => {
    const l = this.logic();
    return l ? shapeSummary(l, false) : '';
  });
  /** Every query behind the decision (row set, per-record condition, derived answer). */
  readonly allSql = computed(() => {
    const l = this.logic();
    return l ? sqlBlocks(l.query) : [];
  });

  readonly formatTime = formatTime;
}
