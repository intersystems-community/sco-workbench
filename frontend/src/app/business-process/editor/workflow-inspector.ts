/**
 * A Workflow node's sections (the node inspector draws its header): the role whose members
 * get the task, what they decide, and the options A, B, C… — each one a branch of the node, so adding an
 * option adds a branch and removing one removes what is below it. A Workflow needs
 * no SQL: when a run reaches it, SCO sends a task with these options and the run
 * waits until one is chosen (design 2026-11-02).
 */
import { WithNodeNamesPipe } from '../node-name';
import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ProcessService } from '../../services/process.service';
import type { WorkflowUsers } from '../../services/process.models';
import { LIMITS } from '../../services/process.models';
import { BUILT_IN_HINT } from '../process-state';
import { addBranch, findNode, setEdgeLabel, setNodeText, workflowOptions } from '../tree-ops';
import { ProcessEditorStore } from './process-editor.store';
import { WORKFLOW_DOCS } from '../workflow-docs';

@Component({
  selector: 'app-workflow-inspector',
  imports: [WithNodeNamesPipe],
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['../bp-common.css', './inspector.css'],
  styles: `
    .wi-options { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 0; list-style: none; }
    .wi-option { display: flex; align-items: center; gap: 6px; }
    .wi-key {
      flex: none; width: 22px; height: 22px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center;
      font-size: 12px; font-weight: 700; background: #e3f2fd; color: #0d47a1; border: 1px solid #bbdefb;
    }
    .wi-option .bp-counted { flex: 1; min-width: 0; }
  `,
  template: `
    @if (node(); as n) {
      <section class="ni-sec" data-testid="section-role" aria-label="Associated role">
        <span class="ni-sec-head">
          <label class="ni-sec-title" for="wi-role">Associated role</label>
          <span class="ni-tip" tabindex="0" aria-describedby="wi-role-help" data-testid="role-help">
            <svg class="ni-info" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
            <span class="ni-tip__text ni-tip__text--card ni-card" role="tooltip" id="wi-role-help" data-testid="role-help-text">
              <span class="ni-card__title">Who decides</span>
              <ul class="ni-card__list">
                <li>On deploy, the Workbench creates this role and adds {{ you() }} to it.</li>
                <li>When a run reaches this node, decide in <button type="button" class="ni-card__link" data-testid="role-help-test" (click)="openTest()">Test</button>, or in your <a [href]="docs.inbox" target="_blank" rel="noopener">workflow inbox</a>.</li>
                <li>Everyone else in the <a [href]="docs.roles" target="_blank" rel="noopener">role</a> gets it too; the first to choose decides. To add someone, give them this role in SCO.</li>
                <li>SCO can send a decision to any role; the Workbench always uses this one.</li>
              </ul>
              <span class="ni-card__foot" data-testid="role-members">
                @if (members(); as a) {
                  In this role: {{ memberNames(a) }}
                } @else if (membersError()) {
                  Could not read who is in this role.
                } @else {
                  Reading who is in this role…
                }
              </span>
            </span>
          </span>
        </span>
        <!-- Fixed: the Workbench always uses its own role (the ⓘ says so). -->
        <select class="bp-select" id="wi-role" data-testid="workflow-role" disabled aria-describedby="wi-role-help"
          data-tooltip-pos="below" data-tooltip-align="start" [attr.data-tooltip]="'The Workbench always uses its own role, ' + role()">
          <option [value]="role()" selected>{{ role() }}</option>
        </select>
        @if (membersError(); as e) { <p class="bp-alert bp-alert--warn" role="status">{{ e }}</p> }
      </section>
      <section class="ni-sec" data-testid="section-workflow" aria-label="Human decision">
        <label class="bp-field">
          <span class="ni-sec-title">Ask a person in this role to…</span>
          <span class="bp-counted">
            <textarea class="bp-textarea" data-testid="workflow-text" [value]="n.text" [disabled]="ro()"
              placeholder="e.g. Approve expediting this shipment by air?"
              (input)="edit(textOp(n.id, $any($event.target).value))"></textarea>
            <span class="bp-counter" [class.bp-counter--over]="n.text.length > textMax">{{ n.text.length }} / {{ textMax }}</span>
          </span>
        </label>
      </section>
      <section class="ni-sec" data-testid="section-options" aria-label="Options">
        <span class="ni-sec-head">
          <span class="ni-sec-title">Options</span>
          <button type="button" class="bp-icon-btn bp-icon-btn--sm" data-testid="add-option" [disabled]="ro() || options().length >= optionsMax" (click)="edit(addOp(n.id))"
            data-tooltip-pos="below" [attr.data-tooltip]="ro() ? builtInHint : options().length >= optionsMax ? 'A human decision can have at most ' + optionsMax + ' options' : 'Add an option'"
            aria-label="Add option"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg></button>
        </span>
        <ul class="wi-options">
          @for (o of options(); track o.edge.id) {
            <li class="wi-option" [attr.data-option]="o.key">
              <span class="wi-key" aria-hidden="true">{{ o.key }}</span>
              <span class="bp-counted bp-counted--line">
                <input class="bp-input" [attr.data-testid]="'option-' + o.key" [value]="o.text" [disabled]="ro()" [attr.aria-label]="'Option ' + o.key"
                  [placeholder]="o.key === 'A' ? 'e.g. Approve' : o.key === 'B' ? 'e.g. Reject' : 'Option ' + o.key"
                  (input)="edit(labelOp(o.edge.id, $any($event.target).value))" />
                <span class="bp-counter" [class.bp-counter--over]="o.text.length > optionMax">{{ o.text.length }} / {{ optionMax }}</span>
              </span>
              <button type="button" class="bp-icon-btn bp-icon-btn--sm bp-icon-btn--danger" [attr.data-testid]="'remove-option-' + o.key"
                [disabled]="ro() || options().length <= optionsMin" (click)="removeOption.emit(o.edge.id)"
                data-tooltip-pos="below" data-tooltip-align="end"
                [attr.data-tooltip]="ro() ? builtInHint : options().length <= optionsMin ? 'A human decision needs at least ' + optionsMin + ' options' : 'Remove option ' + o.key + ' and everything below it'"
                [attr.aria-label]="'Remove option ' + o.key"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
            </li>
          }
        </ul>
        @if (error()) { <p class="bp-alert bp-alert--error" role="alert">{{ error() | withNodeNames }}</p> }
      </section>
    }
  `,
})
export class WorkflowInspectorComponent {
  private readonly store = inject(ProcessEditorStore);
  readonly ro = this.store.readOnly;
  readonly builtInHint = BUILT_IN_HINT;
  readonly nodeId = input.required<string>();
  /** Removing an option removes its subtree: the node inspector asks first. */
  readonly removeOption = output<string>();

  readonly textMax = LIMITS.workflowText;
  readonly optionMax = LIMITS.workflowOption;
  readonly optionsMin = LIMITS.workflowOptionsMin;
  readonly optionsMax = LIMITS.workflowOptionsMax;

  readonly node = computed(() => findNode(this.store.draft(), this.nodeId()) ?? null);
  readonly options = computed(() => workflowOptions(this.store.draft(), this.nodeId()));
  readonly error = signal<string | null>(null);
  /** Who is in the workflow role (everyone the task goes to), read once from SCO. */
  readonly members = signal<WorkflowUsers | null>(null);
  readonly membersError = signal<string | null>(null);
  readonly role = computed(() => this.members()?.role ?? 'SCO Workbench Admin');
  private readonly api = inject(ProcessService);
  readonly docs = WORKFLOW_DOCS;

  /** The account the Workbench connects as ("you, SuperUser"), once SCO said which it is. */
  readonly you = computed(() => {
    const me = this.members()?.users.find((u) => u.current);
    return me ? `you (${me.name})` : 'you (the account the Workbench connects as)';
  });

  /** "superuser, Alice Ng (alice)"; the Workbench's own account notes when the deploy adds it. */
  memberNames(m: WorkflowUsers): string {
    return m.users.map((u) => `${u.fullName ? `${u.fullName} (${u.name})` : u.name}${u.current && !u.member ? ' (added on deploy)' : ''}`).join(', ');
  }

  openTest(): void {
    this.store.showTest();
  }

  constructor() {
    void this.loadMembers();
  }

  private async loadMembers(): Promise<void> {
    try {
      this.members.set(await firstValueFrom(this.api.workflowUsers()));
    } catch {
      this.membersError.set('Could not read who is in the associated role from SCO; decisions still go to everyone in it.');
    }
  }

  textOp(id: string, text: string) {
    return (d: Parameters<typeof setNodeText>[0]) => setNodeText(d, id, text);
  }
  labelOp(id: string, label: string) {
    return (d: Parameters<typeof setEdgeLabel>[0]) => setEdgeLabel(d, id, label);
  }
  addOp(id: string) {
    return (d: Parameters<typeof addBranch>[0]) => addBranch(d, id);
  }

  edit(op: Parameters<ProcessEditorStore['edit']>[0]): void {
    this.error.set(this.store.edit(op));
  }
}
