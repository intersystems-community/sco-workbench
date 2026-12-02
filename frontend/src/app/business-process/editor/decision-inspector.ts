/**
 * Sections 2–3 of an If / Switch node (the node inspector draws its header with
 * the status tag and the structure controls):
 *   2. the decision's sentence;
 *   3. its details — interpretation and the SQL it runs
 *      (decision-logic.ts).
 * Two windows open from the SQL's header: the ⓘ shows what the SQL means
 * (sql-about.ts), ▶ the Run SQL preview (sql-preview.ts). Section 3 and its windows
 * appear only once Create / Update has resolved the node: Save only saves the tree.
 */
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal } from '@angular/core';
import type { NodeLogic } from '../../services/process.models';
import { LIMITS } from '../../services/process.models';
import { findNode, setNodeText } from '../tree-ops';
import { ProcessEditorStore } from './process-editor.store';
import { SqlPreviewComponent } from './sql-preview';
import { DecisionLogicComponent } from './decision-logic';
import { SqlAboutComponent } from './sql-about';
import { BpModalComponent } from './bp-modal';
import { nodeName, nodeRef } from '../node-name';

@Component({
  selector: 'app-decision-inspector',
  standalone: true,
  imports: [DecisionLogicComponent, SqlPreviewComponent, SqlAboutComponent, BpModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['../bp-common.css', './inspector.css'],
  template: `
    @if (node(); as n) {
      <section class="ni-sec" data-testid="section-decision" aria-label="Decision">
        <label class="bp-field">
          <span class="ni-sec-title">{{ n.kind === 'if' ? 'If…' : 'The value of…' }}</span>
          <span class="bp-counted">
            <textarea class="bp-textarea" data-testid="decision-text" [value]="n.text" [disabled]="ro()"
              [placeholder]="n.kind === 'if' ? 'e.g. There are more shipments coming today' : 'e.g. The shipment value is'"
              (input)="setText($any($event.target).value)"></textarea>
            <span class="bp-counter" [class.bp-counter--over]="n.text.length > textMax">{{ n.text.length }} / {{ textMax }}</span>
          </span>
        </label>
      </section>

      <!-- The details appear once Create / Update has resolved the node (Save only saves the tree). -->
      @if (logic()) {
        <section class="ni-sec" data-testid="section-logic" aria-label="Decision details">
          <app-decision-logic [nodeId]="n.id" (about)="window.set('about')" (runPreview)="window.set('run')" />
        </section>
        @switch (window()) {
          @case ('about') {
            <app-bp-modal testId="sql-about-window" [heading]="'About the SQL used by ' + nodeRefOf(n.id)" (closed)="window.set(null)">
              <app-sql-about [nodeId]="n.id" />
            </app-bp-modal>
          }
          @case ('run') {
            <app-bp-modal testId="run-preview-window" [heading]="'Run SQL preview · ' + nodeNameOf(n.id)" [wide]="true" (closed)="window.set(null)">
              <app-sql-preview [nodeId]="n.id" />
            </app-bp-modal>
          }
        }
      }
    }
  `,
})
export class DecisionInspectorComponent {
  private readonly store = inject(ProcessEditorStore);
  /** The shipped sample: its sentence is read-only. */
  readonly ro = this.store.readOnly;
  readonly nodeId = input.required<string>();

  readonly textMax = LIMITS.decisionText;
  /** The window open over the page, from the SQL's ⓘ or ▶. */
  readonly window = signal<'about' | 'run' | null>(null);
  readonly nodeNameOf = nodeName;
  readonly nodeRefOf = nodeRef;

  readonly node = computed(() => findNode(this.store.draft(), this.nodeId()) ?? null);
  readonly logic = computed<NodeLogic | null>(() => this.store.caseData()?.drafts[this.nodeId()] ?? this.store.caseData()?.nodeLogic[this.nodeId()] ?? null);

  constructor() {
    effect(() => {
      this.nodeId();
      this.window.set(null);
    });
  }

  setText(text: string): void {
    this.store.edit((d) => setNodeText(d, this.nodeId(), text));
  }
}
