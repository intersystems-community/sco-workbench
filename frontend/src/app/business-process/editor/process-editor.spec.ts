import { ProcessEditorStore } from './process-editor.store';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ProcessEditorComponent } from './process-editor';
import { ProcessService } from '../../services/process.service';
import { WorkbenchBridgeService } from '../../core/workbench-bridge.service';
import { okValidation, sampleCase, samplePlan } from '../testing';
import type { DeployPlan, ProcessCase } from '../../services/process.models';

function apiMock(pc: ProcessCase, plan: DeployPlan) {
  return {
    get: vi.fn(() => of({ process: pc })),
    validate: vi.fn(() => of({ validation: okValidation() })),
    plan: vi.fn(() => of({ plan })),
    deploy: vi.fn(() => of({ ok: true, caseId: '7', mode: plan.mode, rev: plan.targetRev, state: 'deployed' as const, steps: [] })),
    delete: vi.fn(() => of({ ok: true, caseId: '7', steps: [], warnings: [] })),
    deletePlan: vi.fn(() => of({ itemName: 'EarlyArrivalBP', blockers: [], warnings: [] })),
    objectTypes: vi.fn(() => of({ types: [] })),
    records: vi.fn(() => of({ records: [], defaultRecord: null })),
    runs: vi.fn(() => of({ runs: [] })),
    create: vi.fn(() => of({ process: pc })),
    update: vi.fn(() => of({ process: pc })),
    restoreVersion: vi.fn((_id: string, rev: number) => of({ process: { ...pc, state: 'modified' as const, draftVersion: rev } })),
    waitingDecisions: vi.fn(() => of({ count: pc.waitingDecisions ?? 0 })),
  };
}

async function mount(caseId: string | null, plan: DeployPlan = samplePlan(), pc: ProcessCase = sampleCase()) {
  const api = apiMock(pc, plan);
  TestBed.configureTestingModule({
    imports: [ProcessEditorComponent],
    providers: [{ provide: ProcessService, useValue: api }],
  });
  const bridge = TestBed.inject(WorkbenchBridgeService);
  const runAgentPrompt = vi.spyOn(bridge, 'runAgentPrompt').mockImplementation(() => {});
  const fixture = TestBed.createComponent(ProcessEditorComponent);
  fixture.componentRef.setInput('caseId', caseId);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  return { fixture, el, api, bridge, runAgentPrompt, component: fixture.componentInstance };
}

const btn = (el: HTMLElement, id: string) => el.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;

describe('ProcessEditorComponent', () => {
  it('on the Design tab too the count stays current: polled every 5 s, as often as a waiting run', async () => {
    vi.useFakeTimers();
    try {
      const { el, fixture, api } = await mount('7', samplePlan(), sampleCase({ waitingDecisions: 1, everDeployed: true }));
      const badge = () => el.querySelector('[data-testid="test-tab-waiting"] [aria-hidden="true"]')?.textContent ?? null;
      expect(badge()).toBe('1');
      // Decided in the workflow inbox: none waits any more.
      api.waitingDecisions.mockReturnValue(of({ count: 0 }));
      vi.advanceTimersByTime(4_999);
      expect(api.waitingDecisions).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      fixture.detectChanges();
      expect(api.waitingDecisions).toHaveBeenCalledWith('7');
      expect(badge()).toBeNull();
      // A new run waits: it shows up on the next poll.
      api.waitingDecisions.mockReturnValue(of({ count: 2 }));
      vi.advanceTimersByTime(5_000);
      fixture.detectChanges();
      expect(badge()).toBe('2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a process that cannot wait (never deployed, or no Workflow node and none waiting) is not polled', async () => {
    vi.useFakeTimers();
    try {
      const { api } = await mount('7', samplePlan(), sampleCase({ waitingDecisions: 0 }));
      vi.advanceTimersByTime(30_000);
      expect(api.waitingDecisions).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('the Test tab counts the issues waiting for a decision, and says so on hover (and to screen readers)', async () => {
    const { el } = await mount('7', samplePlan(), sampleCase({ waitingDecisions: 1 }));
    const count = el.querySelector<HTMLElement>('[data-testid="test-tab-waiting"]')!;
    expect(count.querySelector('[aria-hidden="true"]')!.textContent).toBe('1');
    expect(count.getAttribute('data-tooltip')).toBe('1 issue needs your decision');
    expect(count.getAttribute('title')).toBeNull(); // the app's hint, at once: not the slow native one
    expect(count.querySelector('.db-visually-hidden')!.textContent).toBe(': 1 issue needs your decision');
    TestBed.resetTestingModule();
    const two = await mount('7', samplePlan(), sampleCase({ waitingDecisions: 2 }));
    expect(two.el.querySelector('[data-testid="test-tab-waiting"]')!.getAttribute('data-tooltip')).toBe('2 issues need your decision');
    TestBed.resetTestingModule();
    const none = await mount('7', samplePlan(), sampleCase({ waitingDecisions: 0 }));
    expect(none.el.querySelector('[data-testid="test-tab-waiting"]')).toBeNull();
  });

  afterEach(() => TestBed.resetTestingModule());

  it('opens the case and draws every node on the canvas', async () => {
    const { el, api } = await mount('7');
    expect(api.get).toHaveBeenCalledWith('7');
    expect(el.querySelector('[data-testid="editor-title"]')!.textContent).toContain('EarlyArrivalBP');
    expect(el.querySelectorAll('[data-node]').length).toBe(7);
    // Each node's name sits outside it, just above its top-left corner.
    const node = el.querySelector<HTMLElement>('[data-node="n2"]')!;
    const name = el.querySelector<HTMLElement>('[data-node-id="n2"]')!;
    expect(name.textContent!.trim()).toBe('Node 2');
    expect(node.contains(name)).toBe(false);
    expect(node.textContent).not.toContain('Node 2');
    expect(name.classList).toContain('tc-node-id--tucked'); // n2 is an If: against its diamond's edge
    const n1 = el.querySelector<HTMLElement>('[data-node-id="n1"]')!;
    expect(n1.classList).toContain('tc-node-id--above');
    expect(n1.style.left).toBe(el.querySelector<HTMLElement>('[data-node="n1"]')!.style.left);
    // An icon with a hover hint, like the cube page's buttons.
    expect(btn(el, 'deploy').getAttribute('aria-label')).toBe('Create');
    expect(btn(el, 'deploy').getAttribute('data-tooltip')).toContain('deploy the process to SCO');
    expect(btn(el, 'deploy').querySelector('svg')).not.toBeNull();
    for (const id of ['save', 'duplicate', 'delete']) expect(btn(el, id).getAttribute('data-tooltip')).toBeTruthy();
  });

  it('the node details open only when a node is clicked, and close with their ✕ (the canvas takes the width)', async () => {
    const { el, fixture } = await mount('7');
    // Opening (or reloading after Create / Update) shows no details panel.
    expect(el.querySelector('[data-testid="inspector"]')).toBeNull();
    expect(el.querySelector('[data-testid="inspector-resize"]')).toBeNull();
    el.querySelector<HTMLElement>('[data-node="n2"]')!.click();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="inspector"]')).not.toBeNull();
    const close = el.querySelector<HTMLButtonElement>('[data-testid="inspector-close"]')!;
    expect(close.getAttribute('aria-label')).toBe('Close the details');
    close.click();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="inspector"]')).toBeNull();
  });

  it('the node details column is resized by dragging its strip, or with the arrow keys; double-click resets it', async () => {
    localStorage.removeItem('sco-workbench.bp.inspectorWidth');
    const { el, fixture, component } = await mount('7');
    // The details open with a node.
    el.querySelector<HTMLElement>('[data-node="n2"]')!.click();
    fixture.detectChanges();
    const strip = el.querySelector<HTMLElement>('[data-testid="inspector-resize"]')!;
    const aside = () => el.querySelector<HTMLElement>('.pe-inspector')!;
    const start = component.inspectorWidth();
    strip.dispatchEvent(new PointerEvent('pointerdown', { clientX: 1000, pointerId: 1 }));
    strip.dispatchEvent(new PointerEvent('pointermove', { clientX: 900, pointerId: 1 }));
    strip.dispatchEvent(new PointerEvent('pointerup', { clientX: 900, pointerId: 1 }));
    fixture.detectChanges();
    expect(component.inspectorWidth()).toBe(start + 100); // dragged left = wider
    expect(aside().style.width).toBe(`${start + 100}px`);
    expect(localStorage.getItem('sco-workbench.bp.inspectorWidth')).toBe(String(start + 100));
    strip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    expect(component.inspectorWidth()).toBe(start + 76);
    strip.dispatchEvent(new MouseEvent('dblclick'));
    expect(component.inspectorWidth()).toBe(start);
    expect(strip.getAttribute('role')).toBe('separator');
    localStorage.removeItem('sco-workbench.bp.inspectorWidth');
  });

  it('shows the version next to the title, and switching to another loads it after a confirmation', async () => {
    const versions = [
      { rev: 3, deployedAt: '2026-10-19T10:00:00Z', poolSize: 2, current: true },
      { rev: 2, deployedAt: '2026-10-18T10:00:00Z', poolSize: 2, current: false },
      { rev: 1, deployedAt: '2026-10-17T10:00:00Z', poolSize: 2, current: false },
    ];
    const pc = sampleCase({ state: 'deployed', currentRev: 3, everDeployed: true, versions, draftVersion: 3 });
    const { el, fixture, api } = await mount('7', samplePlan(), pc);
    const picker = el.querySelector<HTMLSelectElement>('[data-testid="version-picker"]')!;
    const options = Array.from(picker.options).map((o) => o.textContent!.trim());
    expect(options[0]).toMatch(/^v3 · running in SCO · /);
    expect(options).toHaveLength(3); // no "Draft" entry: the draft is v3
    expect(picker.value).toBe('3');
    expect(el.querySelector('[data-testid="editor-state"]')!.textContent!.trim()).toBe('Deployed');

    picker.value = '1';
    picker.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(picker.value).toBe('3'); // nothing changes until it is confirmed
    expect(api.restoreVersion).not.toHaveBeenCalled();
    const dialog = el.querySelector('.cd-modal')!;
    expect(dialog.textContent).toContain('Load v1 into the editor?');
    expect(dialog.textContent).toContain('SCO keeps running v3 until you click Update, which deploys this as v4.');
    (Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent!.trim() === 'Switch') as HTMLButtonElement).click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.restoreVersion).toHaveBeenCalledWith('7', 1, pc.definition.updatedAt);
  });

  it('an edited draft shows as "Draft (edited)", and a never-deployed process has no picker', async () => {
    const versions = [{ rev: 1, deployedAt: '2026-10-17T10:00:00Z', poolSize: 2, current: true }];
    const edited = await mount('7', samplePlan(), sampleCase({ state: 'modified', currentRev: 1, everDeployed: true, versions, draftVersion: null }));
    const picker = edited.el.querySelector<HTMLSelectElement>('[data-testid="version-picker"]')!;
    expect(picker.value).toBe('draft');
    expect(picker.options[0]!.textContent).toContain('Draft (edited)');
    TestBed.resetTestingModule();
    const fresh = await mount('7');
    expect(fresh.el.querySelector('[data-testid="version-picker"]')).toBeNull();
  });

  it('shows a spinner instead of the state badge while a deploy runs', async () => {
    const { el } = await mount('7', samplePlan(), sampleCase({ everDeployed: true, state: 'deploying', currentRev: 3 }));
    expect(el.querySelector('[data-testid="editor-state"]')).toBeNull();
    const spinner = el.querySelector('[data-testid="editor-state-spinner"]')!;
    expect(spinner.classList).toContain('bp-spinner');
    expect(spinner.getAttribute('aria-label')).toBe('Deploying…');
  });

  it('labels the button Update once deployed', async () => {
    const { el } = await mount('7', samplePlan(), sampleCase({ everDeployed: true, state: 'deployed', currentRev: 3 }));
    expect(btn(el, 'deploy').getAttribute('aria-label')).toBe('Update');
    expect(btn(el, 'deploy').getAttribute('data-tooltip')).toContain('deploy the changes to SCO');
    expect(el.querySelector('[data-testid="editor-state"]')!.textContent).toContain('Deployed');
  });

  it('hands nodes to resolve to the assistant in a fresh session, and never deploys itself', async () => {
    const plan = samplePlan({ mode: 'create', currentRev: null, targetRev: 1, resolve: [{ nodeId: 'n2', reason: 'unconfirmed' }] });
    const { fixture, el, api, runAgentPrompt } = await mount('7', plan);
    btn(el, 'deploy').click();
    await fixture.whenStable();
    fixture.detectChanges();
    btn(el, 'plan-resolve-btn').click();
    fixture.detectChanges();

    expect(runAgentPrompt).toHaveBeenCalledTimes(1);
    const [prompt, display, fresh] = runAgentPrompt.mock.calls[0]!;
    expect(prompt.split('\n')[0]).toBe('[business-process] Resolve and deploy process case 7 (EarlyArrivalBP).');
    expect(prompt).toContain('- n2 (if)');
    expect(display).toBe('Resolve 1 node and create the business process EarlyArrivalBP');
    expect(fresh).toBe(true);
    expect(api.deploy).not.toHaveBeenCalled();
    expect(el.querySelector('app-plan-dialog')).toBeNull();
  });

  it('deploys directly from the dialog when nothing needs resolving', async () => {
    const { fixture, el, api, runAgentPrompt } = await mount('7');
    btn(el, 'deploy').click();
    await fixture.whenStable();
    fixture.detectChanges();
    btn(el, 'plan-deploy').click();
    await fixture.whenStable();
    expect(api.deploy).toHaveBeenCalledWith('7', { planHash: 'sha256:9c1e' });
    expect(runAgentPrompt).not.toHaveBeenCalled();
  });

  it('reloads the case when the assistant reports on THIS case only', async () => {
    const { bridge, api } = await mount('7');
    api.get.mockClear();
    await bridge.applyDirective({ action: 'report_status', target: '8', value: { phase: 'deployed', ok: true } });
    expect(api.get).not.toHaveBeenCalled();
    await bridge.applyDirective({ action: 'report_status', target: '7', value: { phase: 'deployed', ok: true } });
    expect(api.get).toHaveBeenCalledWith('7');
  });

  it('asks before leaving with unsaved edits, and leaves at once when clean', async () => {
    const { fixture, component } = await mount('7');
    let left = 0;
    expect(component.requestLeave(() => left++)).toBe(true);
    expect(left).toBe(1);

    component.store.patchSettings({ description: 'changed' });
    fixture.detectChanges();
    expect(component.requestLeave(() => left++)).toBe(false);
    expect(left).toBe(1);
    component.leaveWithoutSaving();
    expect(left).toBe(2);
    expect(component.store.dirty()).toBe(false);
  });

  it('deleting a never-saved process just closes the editor', async () => {
    const { component, api } = await mount(null);
    let closed = 0;
    component.closed.subscribe(() => closed++);
    await component.openDelete();
    expect(api.deletePlan).not.toHaveBeenCalled();
    await component.remove({});
    expect(closed).toBe(1);
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('Delete reads from SCO what uses the process and asks whether to clear it; the answer goes with the delete', async () => {
    const { fixture, el, component, api } = await mount('7');
    api.deletePlan.mockReturnValue(
      of({
        itemName: 'EarlyArrivalBP',
        blockers: [],
        warnings: [],
        dependencies: {
          from: { itemName: 'EarlyArrivalBP', impactedObjectType: 'SupplyShipment' },
          to: { itemName: '', impactedObjectType: 'SupplyShipment' },
          summary: '',
          kpis: [{ name: 'LateShipments', baseObject: 'SupplyShipment', change: 'detach', detail: 'KPI "LateShipments": its analysis service "EarlyArrivalBP" is cleared' }],
          issues: [{ change: 'detach', count: 2, sample: ['ISS-1', 'ISS-2'], detail: '2 open issues: process "EarlyArrivalBP" is cleared' }],
          ifLeft: 'Left as they are, their analysis fails once it is gone.',
        },
      }) as never,
    );
    (el.querySelector('[data-testid="delete"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    fixture.detectChanges();
    const dialog = el.querySelector('app-delete-dialog')!;
    expect(dialog.querySelector('[data-testid="delete-title"]')!.textContent).toContain('Delete EarlyArrivalBP');
    expect(dialog.querySelector('[data-testid="delete-dependency-list"]')!.textContent).toContain('KPI "LateShipments"');
    const confirm = dialog.querySelector<HTMLButtonElement>('[data-testid="delete-confirm"]')!;
    expect(confirm.disabled).toBe(true); // an answer is needed
    const clear = dialog.querySelector<HTMLInputElement>('[data-testid="delete-clear"]')!;
    clear.checked = true;
    clear.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    confirm.click();
    await fixture.whenStable();
    expect(api.delete).toHaveBeenCalledWith('7', true);
  });

  it('a running analysis blocks the delete in the dialog; a refused delete keeps the editor open and says why', async () => {
    const { fixture, el, component, api } = await mount('7');
    api.deletePlan.mockReturnValue(of({ itemName: 'EarlyArrivalBP', blockers: [{ code: 'ANALYSES_RUNNING', detail: '1 analysis of EarlyArrivalBP is queued or running' }], warnings: [] }) as never);
    await component.openDelete();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="delete-blockers"]')!.textContent).toContain('queued or running');
    expect(el.querySelector<HTMLButtonElement>('[data-testid="delete-confirm"]')!.disabled).toBe(true);

    api.delete.mockReturnValue(of({ ok: false, caseId: '7', steps: [], warnings: [], error: 'The item EarlyArrivalBP is not this process.' }) as never);
    let closed = 0;
    component.closed.subscribe(() => closed++);
    await component.remove({});
    fixture.detectChanges();
    expect(closed).toBe(0);
    expect(el.textContent).toContain('The item EarlyArrivalBP is not this process.');
  });

  it('a "Test" link in the node details opens the Test tab of a saved process', async () => {
    const { fixture, component } = await mount('7', samplePlan(), sampleCase({ state: 'deployed', currentRev: 1, everDeployed: true }));
    expect(component.tab()).toBe('design');
    fixture.debugElement.injector.get(ProcessEditorStore).showTest();
    fixture.detectChanges();
    expect(component.tab()).toBe('test');
  });
});
