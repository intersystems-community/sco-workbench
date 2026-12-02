/**
 * Process settings, shown when the Start node is selected (design §15.4): the
 * name, a description and the impacted-object type (required: SCO creates every
 * issue with an impacted object). Pool size (2) and the SQL generator (the SCO AI Assistant) are
 * defaults, not settings. Both the name and the type may change once deployed:
 * SCO keeps running the deployed ones until the next Update, and this panel says
 * what that Update will do — and which KPIs and open issues use the deployed name
 * or type, which the deploy plan then offers to update.
 */
import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ProcessService } from '../../services/process.service';
import type { ObjectTypeOption, PlanDependencies } from '../../services/process.models';
import { ITEM_NAME_PATTERN } from '../../services/process.models';
import { errorMessage } from '../process-errors';
import { processIssues } from '../process-state';
import { ProcessEditorStore } from './process-editor.store';
const isDecision = (n: { kind: string }): boolean => n.kind === 'if' || n.kind === 'switch';

const DEPENDENCY_DEBOUNCE_MS = 400;

@Component({
  selector: 'app-process-settings',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['../bp-common.css', './inspector.css'],
  template: `
    <div class="bp-section-title">Process settings</div>
    <!-- The shipped sample: every field read-only (the toolbar's note says to duplicate it). -->
    <fieldset class="ni-fieldset" [disabled]="store.readOnly()" data-testid="settings-fields">
    <label class="bp-field">
      <span class="bp-label">Name</span>
      <input class="bp-input" data-testid="item-name" [value]="draft().itemName" maxlength="64"
        placeholder="e.g. EarlyArrivalBP" (input)="setItemName($any($event.target).value)" />
      @if (itemNameProblem()) {
        <span class="bp-hint bp-hint--error">{{ itemNameProblem() }}</span>
      } @else {
        <span class="bp-hint">The name issues are routed to (letters, digits, space, _ . -).</span>
      }
    </label>
    <label class="bp-field">
      <span class="bp-label">Description</span>
      <textarea class="bp-textarea" maxlength="512" [value]="draft().description ?? ''"
        (input)="store.patchSettings({ description: $any($event.target).value })"></textarea>
    </label>
    <div class="bp-field">
      <span class="ni-label-row">
        <label class="bp-label" for="ps-binding-type">Impacted object type</label>
        <span class="ni-tip" tabindex="0" aria-describedby="ps-binding-type-help" data-testid="binding-type-help">
          <svg class="ni-info" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
          <span class="ni-tip__text ni-tip__text--card ni-card" role="tooltip" id="ps-binding-type-help" data-testid="binding-type-help-text">
            <span class="ni-card__title">The type of record each issue is about</span>
            <ul class="ni-card__list">
              <li>Every issue SCO raises points to one record, its impacted object. Choose the type of that record.</li>
              <li>For example, a late inbound shipment raises an issue on one SupplyShipment, so a process for late shipments uses SupplyShipment.</li>
              <li>The process's decisions can then read that record's fields, such as the shipment's status, supplier and committed arrival date.</li>
            </ul>
          </span>
        </span>
      </span>
      <select id="ps-binding-type" class="bp-select" data-testid="binding-type" (change)="setType($any($event.target).value)">
        <option value="" disabled [selected]="!draft().binding.impactedObjectType">Choose a type…</option>
        @for (t of typeOptions(); track t.name) { <option [value]="t.name" [selected]="t.name === draft().binding.impactedObjectType">{{ t.name }}</option> }
      </select>
      @if (typesError()) { <span class="bp-hint bp-hint--error">{{ typesError() }}</span> }
    </div>
    </fieldset>
    @if (renamed() || retyped()) {
      <div class="bp-alert bp-alert--warn" data-testid="identity-change">
        @if (renamed()) {
          <p>SCO runs this process as “{{ deployedName() }}”. Update deploys it as “{{ draft().itemName }}” and then takes “{{ deployedName() }}” out of the production.</p>
        }
        @if (retyped()) {
          <p>Changing the type from {{ deployedType() }} to {{ draft().binding.impactedObjectType }} sends {{ decisionCount() === 1 ? 'the decision' : 'all ' + decisionCount() + ' decisions' }} back to the Workbench Bot to resolve for the new type.</p>
        }
        @if (dependencies(); as d) {
          @if (d.kpis.length || d.issues.length) {
            <p data-testid="identity-dependencies">{{ dependencyLine(d) }} When you Update, the plan lists them and asks whether the Workbench updates them.</p>
          } @else {
            <p class="bp-muted" data-testid="identity-no-dependencies">No KPI or open issue in SCO is affected.</p>
          }
        }
        <p class="bp-muted">Nothing changes in SCO until you Update.</p>
      </div>
    }
    @for (i of problems(); track i.code + i.message) {
      <p class="bp-alert" [class.bp-alert--error]="i.severity === 'error'" [class.bp-alert--warn]="i.severity === 'warning'">{{ i.message }}</p>
    }
  `,
})
export class ProcessSettingsComponent implements OnInit {
  readonly store = inject(ProcessEditorStore);
  private readonly api = inject(ProcessService);


  readonly draft = this.store.draft;
  /** What SCO runs (the deployed version's name and type); null when never deployed. */
  readonly deployedName = computed(() => this.store.caseData()?.deployedItemName ?? null);
  readonly deployedType = computed(() => this.store.caseData()?.deployedBindingType ?? null);
  readonly renamed = computed(() => this.deployedName() !== null && this.draft().itemName !== this.deployedName());
  readonly retyped = computed(() => this.deployedType() !== null && this.draft().binding.impactedObjectType !== this.deployedType());
  readonly decisionCount = computed(() => this.draft().nodes.filter(isDecision).length);
  /** The KPIs and open issues the pending rename / type change affects (from SCO). */
  readonly dependencies = signal<PlanDependencies | null>(null);
  private dependencyTimer: ReturnType<typeof setTimeout> | null = null;
  readonly types = signal<ObjectTypeOption[]>([]);
  readonly typesError = signal<string | null>(null);

  /** The loaded types, plus the bound one if SCO no longer lists it. */
  readonly typeOptions = computed(() => {
    const bound = this.draft().binding.impactedObjectType;
    const list = this.types();
    return bound && !list.some((t) => t.name === bound) ? [{ name: bound, className: '', table: '' }, ...list] : list;
  });
  readonly itemNameProblem = computed(() => {
    const name = this.draft().itemName;
    if (!name.trim()) return 'An item name is required.';
    return ITEM_NAME_PATTERN.test(name) ? null : 'Use up to 64 letters, digits, spaces, _ . or -.';
  });
  readonly problems = computed(() => {
    const g = processIssues(this.store.validation());
    return [...g.errors, ...g.warnings];
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      if (this.dependencyTimer) clearTimeout(this.dependencyTimer);
    });
    // Ask SCO what the pending change affects, once the user stops typing.
    effect(() => {
      const id = this.store.caseId();
      const changed = this.renamed() || this.retyped();
      const itemName = this.draft().itemName;
      const type = this.draft().binding.impactedObjectType;
      untracked(() => {
        if (this.dependencyTimer) clearTimeout(this.dependencyTimer);
        if (!id || !changed || this.itemNameProblem()) {
          this.dependencies.set(null);
          return;
        }
        this.dependencyTimer = setTimeout(() => void this.loadDependencies(id, itemName, type), DEPENDENCY_DEBOUNCE_MS);
      });
    });
  }

  dependencyLine(d: PlanDependencies): string {
    const kpis = d.kpis.map((k) => `KPI “${k.name}”`);
    const n = d.issues.reduce((a, g) => a + g.count, 0);
    const parts = [...kpis, ...(n ? [`${n} open issue${n === 1 ? '' : 's'}`] : [])];
    const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
    return `${list} ${parts.length === 1 && !n ? 'uses' : 'use'} “${d.from.itemName}”.`;
  }

  private async loadDependencies(id: string, itemName: string, type: string): Promise<void> {
    try {
      const res = await firstValueFrom(this.api.dependencies(id, { itemName, type }));
      if (this.draft().itemName === itemName && this.draft().binding.impactedObjectType === type) this.dependencies.set(res.dependencies);
    } catch {
      // Not shown: the deploy plan lists them anyway.
      this.dependencies.set(null);
    }
  }

  async ngOnInit(): Promise<void> {
    try {
      const res = await firstValueFrom(this.api.objectTypes());
      this.types.set(res.types);
    } catch (err) {
      this.typesError.set(errorMessage(err, 'Could not load the SCO object types.'));
    }
  }

  setItemName(value: string): void {
    this.store.patchSettings({ itemName: value });
  }

  setType(value: string): void {
    this.store.patchSettings({ binding: { ...this.draft().binding, impactedObjectType: value } });
  }

}
