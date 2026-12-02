import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ProcessSettingsComponent } from './process-settings';
import { ProcessEditorStore } from './process-editor.store';
import { ProcessService } from '../../services/process.service';
import { sampleCase } from '../testing';
import { applyGuidedField } from '../guided-fields';
import type { ProcessCase } from '../../services/process.models';
import { setWorkflowEnabled } from '../../core/features';
// These specs cover Human decision nodes: this install offers them (WORKFLOW_ENABLED=1) unless a test says not.
beforeEach(() => setWorkflowEnabled(true));
afterEach(() => setWorkflowEnabled(false));


function mount(pc: ProcessCase | null, typesFail = false, dependencies: unknown = null) {
  const api = {
    dependencies: vi.fn(() => of({ dependencies })),
    objectTypes: vi.fn(() =>
      typesFail
        ? throwError(() => ({ status: 500, error: { error: 'SCO is not reachable', code: 'X' } }))
        : of({ types: [{ name: 'SupplyShipment', className: 'SC.Data.SupplyShipment', table: 'SC_Data.SupplyShipment' }, { name: 'SalesOrder', className: '', table: '' }] }),
    ),
    validate: vi.fn(() => of({ validation: { ok: true, issues: [], answerTypes: {}, edgeMeaning: {} } })),
  };
  TestBed.configureTestingModule({
    imports: [ProcessSettingsComponent],
    providers: [ProcessEditorStore, { provide: ProcessService, useValue: api }],
  });
  const store = TestBed.inject(ProcessEditorStore);
  if (pc) store.applyCase(pc, 'replace');
  else store.startNew();
  const fixture = TestBed.createComponent(ProcessSettingsComponent);
  fixture.detectChanges();
  return { fixture, el: fixture.nativeElement as HTMLElement, store, api };
}

const field = <T extends HTMLElement>(el: HTMLElement, id: string) => el.querySelector<T>(`[data-testid="${id}"]`)!;

function type(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

describe('ProcessSettingsComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('lets a never-deployed process rename its item and change its bound type', async () => {
    const { fixture, el, store } = mount(sampleCase());
    await fixture.whenStable();
    fixture.detectChanges();
    const name = field<HTMLInputElement>(el, 'item-name');
    expect(name.readOnly).toBe(false);
    type(name, 'LateArrivalBP');
    expect(store.draft().itemName).toBe('LateArrivalBP');

    const sel = field<HTMLSelectElement>(el, 'binding-type');
    expect(sel.disabled).toBe(false);
    sel.value = 'SalesOrder';
    sel.dispatchEvent(new Event('change'));
    expect(store.draft().binding.impactedObjectType).toBe('SalesOrder');
  });

  it('a deployed process can be renamed and retyped: it says what Update will do and which KPIs and issues use the deployed name', async () => {
    vi.useFakeTimers();
    try {
      const deps = {
        from: { itemName: 'EarlyArrivalBP', impactedObjectType: 'SupplyShipment' },
        to: { itemName: 'LateArrivalBP', impactedObjectType: 'SalesOrder' },
        summary: '',
        kpis: [{ name: 'LateShipments', baseObject: 'SupplyShipment', change: 'detach', detail: '' }],
        issues: [{ change: 'rename', count: 3, sample: [], detail: '' }],
        ifLeft: '',
      };
      const pc = sampleCase({ everDeployed: true, state: 'deployed', currentRev: 3, deployedItemName: 'EarlyArrivalBP', deployedBindingType: 'SupplyShipment' });
      const { fixture, el, store, api } = mount(pc, false, deps);
      await vi.advanceTimersByTimeAsync(0); // the object types load
      fixture.detectChanges();
      expect(el.querySelector('[data-testid="identity-change"]')).toBeNull();
      const name = field<HTMLInputElement>(el, 'item-name');
      expect(name.readOnly).toBe(false);
      expect(field<HTMLSelectElement>(el, 'binding-type').disabled).toBe(false);
      type(name, 'LateArrivalBP');
      const select = field<HTMLSelectElement>(el, 'binding-type');
      select.value = 'SalesOrder';
      select.dispatchEvent(new Event('change'));
      fixture.detectChanges();
      expect(store.draft().itemName).toBe('LateArrivalBP');
      const box = field(el, 'identity-change').textContent!;
      expect(box).toContain('SCO runs this process as “EarlyArrivalBP”. Update deploys it as “LateArrivalBP”');
      expect(box).toContain('from SupplyShipment to SalesOrder sends all 2 decisions back to the Workbench Bot');
      expect(box).toContain('Nothing changes in SCO until you Update.');
      await vi.advanceTimersByTimeAsync(500);
      fixture.detectChanges();
      expect(api.dependencies).toHaveBeenLastCalledWith(pc.id, { itemName: 'LateArrivalBP', type: 'SalesOrder' });
      expect(field(el, 'identity-dependencies').textContent).toContain('KPI “LateShipments” and 3 open issues use “EarlyArrivalBP”. When you Update, the plan lists them and asks');
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets the guided assistant rename a deployed process or change its type, and says nothing changes in SCO until Update', () => {
    const { store } = mount(sampleCase({ everDeployed: true, state: 'deployed', currentRev: 1 }));
    const r = applyGuidedField(store, 'itemName', 'Other');
    expect(r.applied).toBe(true);
    expect(r.detail).toContain('asks whether to update them');
    expect(applyGuidedField(store, 'binding.impactedObjectType', 'SalesOrder').detail).toContain('every decision must be resolved again');
    expect(store.draft().itemName).toBe('Other');
    expect(applyGuidedField(store, 'poolSize', 4)).toEqual({ applied: true });
  });

  it('flags an invalid item name locally', () => {
    const { fixture, el } = mount(null);
    const name = field<HTMLInputElement>(el, 'item-name');
    type(name, 'bad/name');
    fixture.detectChanges();
    expect(el.textContent).toContain('Use up to 64 letters');
    type(name, '');
    fixture.detectChanges();
    expect(el.textContent).toContain('An item name is required.');
  });

  it('shows only Name, Description and the required Impacted object type', () => {
    const { el } = mount(sampleCase());
    const labels = Array.from(el.querySelectorAll('.bp-label')).map((l) => l.textContent!.trim());
    expect(labels).toEqual(['Name', 'Description', 'Impacted object type']);
    expect(el.querySelector('[data-testid="pool-size"]')).toBeNull();
    expect(el.querySelector('[data-testid="sql-generator"]')).toBeNull();
    expect(el.textContent).not.toContain('KPI');
    // The type is explained by an ⓘ next to its label (a concrete example), not by a line under the field.
    const tip = el.querySelector('.ni-label-row [data-testid="binding-type-help"]')!;
    expect(tip.closest('.ni-label-row')!.querySelector('.bp-label')!.textContent!.trim()).toBe('Impacted object type');
    expect(tip.getAttribute('tabindex')).toBe('0'); // reachable from the keyboard
    const help = el.querySelector('[data-testid="binding-type-help-text"]')!;
    expect(help.getAttribute('role')).toBe('tooltip');
    expect(tip.getAttribute('aria-describedby')).toBe(help.id);
    expect(help.textContent).toContain('The type of record each issue is about');
    expect(help.textContent).toContain('For example, a late inbound shipment raises an issue on one SupplyShipment');
    expect(el.querySelector('[data-testid="binding-type-hint"]')).toBeNull();
    // The label still names the select (clicking it focuses the select).
    const select = field<HTMLSelectElement>(el, 'binding-type');
    expect(el.querySelector(`label[for="${select.id}"]`)!.textContent!.trim()).toBe('Impacted object type');
    // No "none" choice: SCO creates every issue with an impacted object.
    const placeholder = field<HTMLSelectElement>(el, 'binding-type').options[0]!;
    expect(placeholder.value).toBe('');
    expect(placeholder.disabled).toBe(true);
    expect(placeholder.textContent).toContain('Choose a type');
  });

  it('keeps a bound type SCO no longer lists, and shows a load error', async () => {
    const pc = sampleCase();
    const { fixture, el } = mount({ ...pc, definition: { ...pc.definition, binding: { impactedObjectType: 'GoneType' } } }, true);
    await fixture.whenStable();
    fixture.detectChanges();
    const options = Array.from(field<HTMLSelectElement>(el, 'binding-type').options).map((o) => o.value);
    expect(options).toContain('GoneType');
    expect(el.textContent).toContain('SCO is not reachable');
  });
});

describe('applyGuidedField', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('validates untrusted values and node paths', () => {
    const { store } = mount(sampleCase());
    expect(applyGuidedField(store, 'poolSize', '0').applied).toBe(false);
    expect(applyGuidedField(store, 'poolSize', 2.5).applied).toBe(false);
    expect(applyGuidedField(store, 'sqlGenerator', 'gpt').applied).toBe(false);
    expect(applyGuidedField(store, 'nodes.n1.text', 'x').applied).toBe(false); // Start has no text
    expect(applyGuidedField(store, 'nodes.n99.text', 'x').applied).toBe(false);
    expect(applyGuidedField(store, 'nodes.__proto__.text', 'x').applied).toBe(false);
    expect(applyGuidedField(store, 'nodes.n5.text', 'Refuse it').applied).toBe(true);
    expect(store.draft().nodes.find((n) => n.id === 'n5')!.text).toBe('Refuse it');
  });

  it('a value the assistant HTML-escaped ("&lt;1000") lands as the characters themselves', () => {
    const { store } = mount(sampleCase());
    const sw = store.draft().edges.filter((e) => e.from === 'n3');
    const r = applyGuidedField(store, `edges.${sw[0]!.id}.label`, '&lt;1000');
    expect(r.applied).toBe(true);
    expect(store.draft().edges.find((e) => e.id === sw[0]!.id)!.label).toBe('<1000');
    expect(r.detail).toContain('"<1000"');
    expect(r.detail).not.toContain('&lt;');
    expect(applyGuidedField(store, 'nodes.n3.addBranch', '&gt;=9000').detail).toContain('">=9000"');
    applyGuidedField(store, 'nodes.n5.text', 'Refuse it &amp; tell the supplier');
    expect(store.draft().nodes.find((n) => n.id === 'n5')!.text).toBe('Refuse it & tell the supplier');
    // Plain text is left alone.
    applyGuidedField(store, 'nodes.n5.text', 'Call AT&T');
    expect(store.draft().nodes.find((n) => n.id === 'n5')!.text).toBe('Call AT&T');
  });

  it('the assistant draws the tree: a recommendation becomes a Switch, its branches get labels, one becomes a Workflow', () => {
    const { store } = mount(sampleCase());
    // n4 "Receive the shipment as normal" → a Switch with two new, empty branches.
    const r = applyGuidedField(store, 'nodes.n4.kind', 'Switch');
    expect(r.applied).toBe(true);
    const d1 = store.draft();
    const out = d1.edges.filter((e) => e.from === 'n4');
    expect(out).toHaveLength(2);
    expect(r.detail).toContain('n4 (switch');
    expect(r.detail).toContain(`New: ${out.map((e) => e.to).join(', ')}`);
    // Name the branches by their edge ids, from the detail.
    expect(applyGuidedField(store, `edges.${out[0]!.id}.label`, 'Late').applied).toBe(true);
    expect(applyGuidedField(store, `edges.${out[1]!.id}.fallback`, true).detail).toContain('Otherwise (fallback)');
    const third = applyGuidedField(store, 'nodes.n4.addBranch', 'Delayed');
    expect(third.detail).toMatch(/"Delayed" → n\d+/);
    // The first new leaf asks a person: a Workflow with two options, then a third.
    const leaf = out[0]!.to;
    expect(applyGuidedField(store, `nodes.${leaf}.kind`, 'workflow').applied).toBe(true);
    expect(applyGuidedField(store, `nodes.${leaf}.text`, 'Manager: expedite?').applied).toBe(true);
    const opts = store.draft().edges.filter((e) => e.from === leaf);
    applyGuidedField(store, `edges.${opts[0]!.id}.label`, 'Approve');
    applyGuidedField(store, `edges.${opts[1]!.id}.label`, 'Reject');
    const c = applyGuidedField(store, `nodes.${leaf}.addBranch`, 'Escalate');
    expect(c.detail).toContain('option C "Escalate"');
    expect(c.detail).toContain('option A "Approve"');
    expect(store.dirty()).toBe(true); // nothing is saved: the user clicks Save
  });

  it('removes a branch or a subtree only when asked with true, and says what went', () => {
    const { store } = mount(sampleCase());
    const sw = store.draft().edges.filter((e) => e.from === 'n3');
    expect(applyGuidedField(store, `edges.${sw[2]!.id}.remove`, 'no').applied).toBe(false);
    const rm = applyGuidedField(store, `edges.${sw[2]!.id}.remove`, true);
    expect(rm.applied).toBe(true);
    expect(rm.detail).toContain(`Removed: ${sw[2]!.to}`);
    expect(applyGuidedField(store, 'nodes.n3.delete', false).applied).toBe(false);
    const del = applyGuidedField(store, 'nodes.n3.delete', true);
    expect(del.applied).toBe(true);
    expect(del.detail).toContain('Removed: n3');
    expect(store.draft().nodes.some((n) => n.id === 'n3')).toBe(false);
  });

  it('refuses what cannot be: an unknown kind, Start, an unknown branch, a third option past the limit', () => {
    const { store } = mount(sampleCase());
    expect(applyGuidedField(store, 'nodes.n4.kind', 'loop').detail).toContain('if, switch, workflow, leaf');
    expect(applyGuidedField(store, 'nodes.n1.kind', 'if').applied).toBe(false);
    expect(applyGuidedField(store, 'edges.nope.label', 'x').detail).toContain('There is no branch nope');
    expect(applyGuidedField(store, 'nodes.n2.addBranch', 'Maybe').applied).toBe(false); // an If has Yes and No only
    expect(applyGuidedField(store, 'edges.x.y.label', 'x').applied).toBe(false);
  });
});

describe('the snapshot the assistant reads', () => {
  it('lists every branch with its edge id, and the field paths it may fill', async () => {
    const { caseSnapshot } = await import('../process-snapshot');
    const pc = sampleCase();
    const snap = caseSnapshot({ pc, draft: pc.definition, dirty: false, validation: null, selectedNodeId: null, tab: 'design' });
    const n3 = (snap['tree'] as { id: string; branches: { edge: string; label: string; to: string }[] }[]).find((n) => n.id === 'n3')!;
    expect(n3.branches[0]).toEqual({ edge: 'n3-n5', label: '<1000', to: 'n5' });
    expect(snap['validFieldPaths']).toContain('nodes.<id>.kind');
    expect(snap['validFieldPaths']).toContain('edges.<id>.remove');
  });

  it('WORKFLOW_ENABLED off (the default): the assistant cannot turn a node into a Human decision', () => {
    setWorkflowEnabled(false);
    const { store } = mount(sampleCase());
    const r = applyGuidedField(store, 'nodes.n4.kind', 'workflow');
    expect(r.applied).toBe(false);
    expect(r.detail).toBe("A node's kind is one of if, switch, leaf (Start is fixed).");
    expect(store.draft().nodes.find((n) => n.id === 'n4')!.kind).toBe('leaf');
  });
});
