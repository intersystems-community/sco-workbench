import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { BusinessProcessComponent } from './business-process';
import { ProcessService } from '../services/process.service';
import { WorkbenchBridgeService, type GuidedFormController } from '../core/workbench-bridge.service';
import { okValidation, sampleCase } from './testing';
import type { ProcessSummary } from '../services/process.models';
import { stateBadge } from './process-state';

function summary(over: Partial<ProcessSummary> = {}): ProcessSummary {
  return {
    id: '7', itemName: 'EarlyArrivalBP', bindingType: 'SupplyShipment', state: 'draft', currentRev: null, everDeployed: false,
    poolSize: 2, sqlGenerator: 'mock', decisionCount: 2, unresolvedCount: 2, lastError: null, updatedAt: '2026-10-14T10:00:00Z',
    ...over,
  };
}

async function mount(processes: ProcessSummary[] = [summary()], listFails = false) {
  const api = {
    list: vi.fn(() => (listFails ? throwError(() => ({ status: 0 })) : of({ processes }))),
    get: vi.fn((id: string) => (id === '7' ? of({ process: sampleCase() }) : throwError(() => ({ status: 404, error: { error: 'not found', code: 'NOT_FOUND' } })))),
    validate: vi.fn(() => of({ validation: okValidation() })),
    objectTypes: vi.fn(() => of({ types: [] })),
    records: vi.fn(() => of({ records: [], defaultRecord: null })),
    create: vi.fn(() => of({ process: sampleCase() })),
    createSample: vi.fn(() => of({ process: sampleCase() })),
    openExample: vi.fn(() => of({ process: sampleCase() })),
  };
  TestBed.configureTestingModule({ imports: [BusinessProcessComponent], providers: [{ provide: ProcessService, useValue: api }] });
  const bridge = TestBed.inject(WorkbenchBridgeService);
  const register = vi.spyOn(bridge, 'register');
  const fixture = TestBed.createComponent(BusinessProcessComponent);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const controller = register.mock.calls[0]![0] as GuidedFormController;
  return { fixture, el: fixture.nativeElement as HTMLElement, api, controller, component: fixture.componentInstance };
}

describe('BusinessProcessComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('lists processes in the left column with their state chips', async () => {
    const { el } = await mount([
      summary(),
      summary({ id: '8', itemName: 'B', state: 'deployed', currentRev: 3 }),
      summary({ id: '9', itemName: 'C', state: 'modified', currentRev: 2 }),
      summary({ id: '10', itemName: 'D', state: 'failed', lastError: 'Dry-compile failed' }),
      summary({ id: '11', itemName: 'E', state: 'deploying' }),
    ]);
    const rows = Array.from(el.querySelectorAll('.bp-list-panel [data-case]'));
    expect(rows.map((r) => r.querySelector('.bp-item-name')!.textContent?.trim())).toEqual(['EarlyArrivalBP', 'B', 'C', 'D', 'E']);
    const tags = rows.slice(0, 4).map((r) => r.querySelector('.bp-status-tag')!);
    expect(tags.map((t) => t.textContent?.trim())).toEqual(['Draft', 'Deployed', 'Modified', 'Failed']);
    expect(tags[3]!.getAttribute('title')).toBe('Dry-compile failed');
    // Deploying: a spinner instead of a chip, as on the Data Integration list.
    expect(rows[4]!.querySelector('.bp-status-tag')).toBeNull();
    const spinner = rows[4]!.querySelector('[data-testid="state-spinner"]')!;
    expect(spinner.classList).toContain('bp-spinner');
    expect(spinner.getAttribute('role')).toBe('status');
    expect(spinner.getAttribute('aria-label')).toBe('Deploying…');
    expect(spinner.textContent?.trim()).toBe('');
    expect(el.querySelector('.panel-header .count')!.textContent).toBe('(5)');
  });

  it('shows the intro on the right until a process is opened, with the original description', async () => {
    const { el } = await mount();
    const intro = el.querySelector('.bp-detail-panel app-process-intro')!;
    expect(intro).not.toBeNull();
    expect(intro.textContent).toContain('A business process automates a supply chain workflow in Supply Chain');
    expect(intro.textContent).toContain('Beyond SCO Workbench');
    expect(intro.textContent).toContain('How to Use');
    expect(intro.textContent).not.toContain('Not yet available');
    // The page speaks of business processes, never of the BPL they are built in.
    expect(intro.textContent).not.toMatch(/\bBPL\b/);
    expect(el.querySelector('details')).toBeNull();
    expect(el.querySelector('app-process-editor')).toBeNull();
  });

  it('shows an empty list next to the intro when there are no processes', async () => {
    const { el } = await mount([]);
    expect(el.querySelector('[data-testid="list-empty"]')!.textContent).toContain('No business processes yet');
    expect(el.querySelector('.panel-header .count')).toBeNull();
    expect(el.querySelector('app-process-intro')).not.toBeNull();
  });

  /** Let the open-example round trips (open → reload the list → open the case) settle. */
  async function settle(fixture: Awaited<ReturnType<typeof mount>>['fixture']) {
    for (let i = 0; i < 3; i++) {
      fixture.detectChanges();
      await new Promise((r) => setTimeout(r, 0));
      await fixture.whenStable();
    }
    fixture.detectChanges();
  }

  function exampleLinks(el: HTMLElement) {
    return Array.from(el.querySelectorAll<HTMLButtonElement>('app-process-intro [data-testid^="open-example-"]'));
  }

  it('How to Use starts with the four built-in examples, the sample first', async () => {
    const { el } = await mount();
    const steps = Array.from(el.querySelectorAll('app-process-intro .bp-step__title')).map((t) => t.textContent!.trim());
    expect(steps[0]).toBe('Explore Built-in Examples');
    expect(steps).toHaveLength(5);
    const nums = Array.from(el.querySelectorAll('app-process-intro .bp-step__num')).map((n) => n.textContent!.trim());
    expect(nums).toEqual(['1', '2', '3', '4', '5']);
    expect(exampleLinks(el).map((b) => b.getAttribute('data-testid'))).toEqual([
      'open-example-late-supply-shipment', 'open-example-late-sales-order', 'open-example-supplier-delay', 'open-example-low-inventory',
    ]);
    const titles = Array.from(el.querySelectorAll('app-process-intro .bp-builtin__title')).map((t) => t.textContent!.trim());
    expect(titles).toEqual(['🚛Late supply shipment', '🚚Late sales order', '🏭Supplier delay', '📦Low inventory']);
    for (const desc of Array.from(el.querySelectorAll('app-process-intro .bp-builtin__desc'))) {
      expect(desc.textContent!.trim().length).toBeGreaterThan(40);
    }
  });

  it('ends the intro with a tip linking to the step-by-step tutorial, opened in a new tab', async () => {
    const { el } = await mount();
    const tip = el.querySelector('app-process-intro [data-testid="bp-intro-tutorial"]')!;
    expect(tip.textContent).toContain('step-by-step tutorial');
    const link = tip.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('https://community.intersystems.com/post/building-your-first-supply-chain-decision-intelligence-solution-intersystems-supply-chain');
    expect(link.textContent).toContain('Building Your First Supply Chain Decision Intelligence Solution');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    // It is the last thing on the page.
    expect(el.querySelector('app-process-intro .fi-wrap')!.lastElementChild).toBe(tip);
  });

  it('each intro example links to its business process, and opens it (also one that was deleted: it is added back)', async () => {
    const { fixture, el, api, component } = await mount([]);
    const links = exampleLinks(el);
    expect(links[1]!.textContent!.trim()).toBe('Open example →');
    links[2]!.click();
    fixture.detectChanges();
    expect(links[2]!.textContent!.trim()).toBe('Opening…');
    expect(links.filter((b) => b.disabled)).toHaveLength(4); // one at a time
    await settle(fixture);
    expect(api.openExample).toHaveBeenCalledWith('supplier-delay');
    expect(api.createSample).not.toHaveBeenCalled();
    expect(api.list).toHaveBeenCalledTimes(2); // the list shows it
    expect(component.open()?.id).toBe('7');
    expect(el.querySelector('app-process-intro')).toBeNull(); // the editor took its place
  });

  it('the sample example opens the sample already in the list, without adding another', async () => {
    const { fixture, el, api, component } = await mount([summary({ id: '7', itemName: 'ExampleLateSupplyShipment', builtIn: true })]);
    exampleLinks(el)[0]!.click();
    await settle(fixture);
    expect(api.createSample).not.toHaveBeenCalled();
    expect(api.openExample).not.toHaveBeenCalled();
    expect(component.open()?.id).toBe('7');
  });

  it('the sample example adds the sample back when it was deleted, then opens it', async () => {
    const { fixture, el, api, component } = await mount([summary({ id: '3', itemName: 'SomethingElse' })]);
    exampleLinks(el)[0]!.click();
    await settle(fixture);
    expect(api.createSample).toHaveBeenCalledTimes(1);
    expect(api.openExample).not.toHaveBeenCalled();
    expect(component.open()?.id).toBe('7');
  });

  it('an example that cannot be opened says so in the list, and the links work again', async () => {
    const { fixture, el, api, component } = await mount([]);
    api.openExample.mockReturnValue(throwError(() => ({ status: 503, error: { error: 'SCO is unreachable' } })) as never);
    exampleLinks(el)[1]!.click();
    await settle(fixture);
    expect(el.querySelector('.bp-list-error[role="alert"]')).not.toBeNull();
    expect(component.open()).toBeNull();
    expect(exampleLinks(el).every((b) => !b.disabled)).toBe(true);
  });

  it('an empty list offers the sample process and opens it once added', async () => {
    const { fixture, el, api, component } = await mount([]);
    const add = el.querySelector('[data-testid="add-sample"]') as HTMLButtonElement;
    expect(add.textContent).toContain('Add the sample process');
    api.list.mockReturnValue(of({ processes: [summary({ itemName: 'ExampleLateSupplyShipment' })] }) as never);
    add.click();
    for (let i = 0; i < 3; i++) {
      fixture.detectChanges();
      await new Promise((r) => setTimeout(r, 0));
      await fixture.whenStable();
    }
    fixture.detectChanges();
    expect(api.createSample).toHaveBeenCalledTimes(1);
    expect(component.open()?.id).toBe('7');
    expect(el.querySelector('[data-testid="add-sample"]')).toBeNull();
    expect(el.querySelector('.bp-item-name')!.textContent).toContain('ExampleLateSupplyShipment');
  });

  it('explains an unreachable backend instead of an empty state', async () => {
    const { el } = await mount([], true);
    expect(el.querySelector('[data-testid="list-error"]')!.textContent).toContain('could not be reached');
    expect(el.querySelector('[data-testid="list-empty"]')).toBeNull();
  });

  it('never says IRIS on the page', async () => {
    const { el } = await mount([]);
    expect(el.textContent).not.toMatch(/\bIRIS\b/);
  });

  it('opens a case in the right panel and highlights its row; the list stays', async () => {
    const { fixture, el, controller } = await mount();
    (el.querySelector('[data-case="7"]') as HTMLElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.querySelector('.bp-detail-panel app-process-editor')).not.toBeNull();
    expect(el.querySelector('app-process-intro')).toBeNull();
    expect(el.querySelector('[data-case="7"]')!.classList).toContain('bp-item--active');
    expect(el.querySelector('[data-testid="back"]')).toBeNull();
    expect(controller.currentItem!()).toBe('7');
    expect((controller.snapshot()['mode'] as string)).toContain('editing');
  });

  it('"+" opens a new process; unsaved edits are resolved before switching', async () => {
    const { fixture, el, controller, component } = await mount();
    (el.querySelector('[data-testid="new-process"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector('app-process-editor')).not.toBeNull();
    expect(controller.currentItem!()).toBeNull();
    await controller.setField('itemName', 'Unsaved');
    const before = component.open();
    (el.querySelector('[data-case="7"]') as HTMLElement).click();
    fixture.detectChanges();
    expect(component.open()).toBe(before); // held until the leave prompt is answered
    await controller.resolveUnsaved!('discard');
    (el.querySelector('[data-case="7"]') as HTMLElement).click();
    fixture.detectChanges();
    expect(component.open()?.id).toBe('7');
  });

  it('collapses the list to a hover strip and expands it again', async () => {
    const { fixture, el } = await mount();
    (el.querySelector('.list-collapse-btn') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('.bp-list-panel')).toBeNull();
    expect(el.querySelector('.bp-page')!.classList).toContain('bp-page--list-collapsed');
    (el.querySelector('.list-expand-btn') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('.bp-list-panel')).not.toBeNull();
  });

  describe('guided controller', () => {
    it('registers for business-process and snapshots the list', async () => {
      const { controller } = await mount();
      expect(controller.feature).toBe('business-process');
      const snap = controller.snapshot();
      expect(snap['mode']).toBe('the Business Processes list');
      expect(snap['processes']).toEqual([expect.objectContaining({ caseId: '7', itemName: 'EarlyArrivalBP', state: 'Draft' })]);
    });

    it('opens an entity by item name, case-insensitively, and refuses unknown or blank names', async () => {
      const { controller } = await mount();
      expect((await controller.openEntity!('   ')).applied).toBe(false);
      expect((await controller.openEntity!('NoSuchBP')).applied).toBe(false);
      expect((await controller.openEntity!('earlyarrivalbp')).applied).toBe(true);
      expect(controller.currentItem!()).toBe('7');
    });

    it('restores a deep link only for an existing numeric case id', async () => {
      const { controller, api } = await mount();
      await expect(controller.restoreItem!('../7')).resolves.toBe(false);
      await expect(controller.restoreItem!('abc')).resolves.toBe(false);
      expect(api.get).not.toHaveBeenCalled();
      await expect(controller.restoreItem!('99')).resolves.toBe(false);
      await expect(controller.restoreItem!(' 7 ')).resolves.toBe(true);
      expect(controller.currentItem!()).toBe('7');
    });

    it('refuses to set a field with no process open', async () => {
      const { controller } = await mount();
      expect(await controller.setField('itemName', 'X')).toEqual(expect.objectContaining({ applied: false }));
    });

    it('opens a new process form and can fill it', async () => {
      const { fixture, controller } = await mount();
      controller.openNewForm();
      fixture.detectChanges();
      await fixture.whenStable();
      expect(controller.currentItem!()).toBeNull();
      expect(await controller.setField('itemName', 'NewBP')).toEqual({ applied: true });
      expect(controller.hasUnsavedEdits!()).toBe(true);
      expect(controller.canLeave!(() => {})).toBe(false);
      await controller.resolveUnsaved!('discard');
      expect(controller.hasUnsavedEdits!()).toBe(false);
      expect(controller.canLeave!(() => {})).toBe(true);
    });

    it('follows a new process to its case id once it is first saved', async () => {
      const { fixture, controller, api, component } = await mount();
      controller.openNewForm();
      fixture.detectChanges();
      await fixture.whenStable();
      expect(controller.currentItem!()).toBeNull();
      await controller.setField('itemName', 'EarlyArrivalBP');
      const res = await controller.resolveUnsaved!('save');
      expect(res.applied).toBe(true);
      expect(api.create).toHaveBeenCalledTimes(1);
      expect(controller.currentItem!()).toBe('7');
      expect(component.open()).not.toBeNull();
    });
  });
});

describe('stateBadge', () => {
  it('names the revision for deployed, and falls back without one', () => {
    expect(stateBadge({ state: 'deployed', currentRev: 4, lastError: null }).label).toBe('Deployed');
    expect(stateBadge({ state: 'deployed', currentRev: 4, lastError: null }).title).toContain('v4');
    expect(stateBadge({ state: 'deployed', currentRev: null, lastError: null }).label).toBe('Deployed');
    expect(stateBadge({ state: 'modified', currentRev: 4, lastError: null }).title).toContain('v4');
    expect(stateBadge({ state: 'failed', currentRev: 4, lastError: 'boom' }).title).toBe('boom');
  });

  it('marks Deploying as busy (shown as a spinner), and nothing else', () => {
    expect(stateBadge({ state: 'deploying', currentRev: 2, lastError: null }).busy).toBe(true);
    for (const state of ['draft', 'deployed', 'modified', 'missing', 'failed', 'deleted'] as const) {
      expect(stateBadge({ state, currentRev: 2, lastError: null }).busy, state).toBeFalsy();
    }
  });

  it('says when SCO no longer has the deployed version, and what to do', () => {
    const b = stateBadge({ state: 'missing', currentRev: 3, lastError: null });
    // The Data Integration page's word and chip colour.
    expect(b.label).toBe('Ready to Deploy');
    expect(b.tone).toBe('ready');
    expect(b.title).toContain('v3');
    expect(b.title).toContain('Update');
    expect(b.title).not.toMatch(/IRIS/);
  });
});
