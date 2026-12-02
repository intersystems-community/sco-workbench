import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import type { RunStepDto } from '../../services/analysis.models';
import { describeStep } from './step-detail';
import { formatDuration } from './time-format';
import { formatScoTime } from '../../business-process/sco-time';
import { WithNodeNamesPipe, displayMarker, displaySqlMarkers } from '../../business-process/node-name';
import { markerOfSource } from '../../business-process/sql-display';

/**
 * One step's drawer: the SQL with its parameter values, the value (and each
 * clause's), named outputs, the evidence rows and the duration (design §13.3).
 * Sections with nothing to show are left out rather than rendered empty.
 */
@Component({
  selector: 'app-run-step-drawer',
  imports: [WithNodeNamesPipe],
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let d = detail();
    @if (d.error) {
      <div class="sd-error" role="alert"><span class="sd-k">Error</span> {{ d.error | withNodeNames }}</div>
    }

    @for (q of d.queries; track $index) {
      <div class="sd-section">
        <div class="sd-k">{{ q.title ?? 'SQL' }}</div>
        <pre class="sd-sql">{{ shownSql(q.sql) }}</pre>
        @if (q.params.length) {
          <table class="sd-table sd-params">
            <thead><tr><th>Parameter</th><th>Value</th></tr></thead>
            <tbody>
              @for (p of q.params; track $index) {
                <tr><td class="sd-mono">{{ shownParam(p.name) }}</td><td class="sd-mono">{{ p.value }}</td></tr>
              }
            </tbody>
          </table>
        }
      </div>
    }

    @if (d.value !== null) {
      <div class="sd-row">
        <span class="sd-k">Value</span>&ngsp;<span class="sd-value">{{ d.value }}</span>
        @if (d.raw !== null && d.raw !== d.value) {&ngsp;<span class="sd-dim">(SQL returned {{ d.raw === '' ? 'nothing' : d.raw }})</span> }
      </div>
    }

    @if (d.clauses.length) {
      <div class="sd-section">
        <div class="sd-k">Clause values</div>
        <ul class="sd-list">
          @for (c of d.clauses; track $index) {
            <li>
              {{ c.label | withNodeNames }}: <strong>{{ c.value }}</strong>
              @if (c.ms !== null) {&ngsp;<span class="sd-dim">({{ duration(c.ms) }})</span>}
              @if (c.error) {&ngsp;<span class="sd-error-inline">{{ c.error | withNodeNames }}</span>}
            </li>
          }
        </ul>
      </div>
    }

    @if (d.outputs.length) {
      <div class="sd-section">
        <div class="sd-k">Outputs</div>
        <ul class="sd-list">
          @for (o of d.outputs; track o.name) {
            <li><span class="sd-mono">{{ o.name }}</span> = <strong>{{ o.value }}</strong></li>
          }
        </ul>
      </div>
    }

    @if (d.evidence; as ev) {
      <div class="sd-section">
        <div class="sd-k">
          Evidence
          @if (ev.total !== null) { <span class="sd-dim">({{ ev.rows.length }} of {{ ev.total }} rows)</span> }
        </div>
        @if (ev.error) { <div class="sd-error-inline">{{ ev.error | withNodeNames }}</div> }
        @if (ev.rows.length) {
          <div class="sd-scroll">
            <table class="sd-table sd-evidence">
              <thead><tr>@for (c of ev.columns; track $index) { <th>{{ c }}</th> }</tr></thead>
              <tbody>
                @for (row of ev.rows; track $index) {
                  <tr>@for (cell of row; track $index) { <td>{{ cell }}</td> }</tr>
                }
              </tbody>
            </table>
          </div>
        }
      </div>
    }

    @if (d.recommendation) {
      <div class="sd-row"><span class="sd-k">Recommendation</span> {{ d.recommendation }}</div>
    }

    @for (x of d.extras; track x.name) {
      <div class="sd-row"><span class="sd-k">{{ x.name }}</span>&ngsp;<span class="sd-mono">{{ x.value }}</span></div>
    }

    <div class="sd-row sd-dim">
      <span class="sd-k">Duration</span> {{ duration(step().durationMs) }}
      @if (step().startedAt) { · started {{ startedAt() }} <span class="sd-dim">(SCO time)</span> }
    </div>
  `,
  styleUrl: './step-drawer.css',
})
export class StepDrawerComponent {
  /** When the step started, in SCO time (it is SCO's own clock). */
  /** Node parameters as people read them (:node_4); the SQL that ran is unchanged. */
  readonly shownSql = displaySqlMarkers;
  /** A node's result or output as its parameter reads (node_4, out_node_8_x); other sources as they are. */
  shownParam(name: string): string {
    return /^(node|output):n[0-9]/.test(name) ? displayMarker(markerOfSource(name)) : name;
  }
  readonly startedAt = computed(() => formatScoTime(this.step().startedAt));
  readonly step = input.required<RunStepDto>();

  readonly detail = computed(() => describeStep(this.step().input, this.step().output));

  duration(ms: number | null): string {
    return formatDuration(ms);
  }
}
