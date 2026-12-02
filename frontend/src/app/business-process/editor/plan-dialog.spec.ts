import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { AI_CREDENTIALS_DOC, AI_SETUP_DOC, blockerParts, COMMUNITY_EDITION_URL, PlanDialogComponent, planTitle } from './plan-dialog';
import type { DeployOptions } from './deploy-flow';
import { samplePlan } from '../testing';
import type { DeployPlan, DeployResult } from '../../services/process.models';

function mount(plan: DeployPlan | null, extra: Record<string, unknown> = {}) {
  TestBed.configureTestingModule({ imports: [PlanDialogComponent] });
  const fixture = TestBed.createComponent(PlanDialogComponent);
  fixture.componentRef.setInput('plan', plan);
  fixture.componentRef.setInput('itemName', 'EarlyArrivalBP');
  fixture.componentRef.setInput('nodeTexts', { n2: 'More shipments today', n3: 'The shipment value is' });
  for (const [k, v] of Object.entries(extra)) fixture.componentRef.setInput(k, v);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const deploys: DeployOptions[] = [];
  let resolved = 0;
  let cancelled = 0;
  fixture.componentInstance.deploy.subscribe((o) => deploys.push(o));
  fixture.componentInstance.resolve.subscribe(() => resolved++);
  fixture.componentInstance.cancelled.subscribe(() => cancelled++);
  return { fixture, el, deploys, resolved: () => resolved, cancelled: () => cancelled };
}

const q = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const btn = (el: HTMLElement, id: string) => q(el, id) as HTMLButtonElement | null;

function check(fixture: ComponentFixture<PlanDialogComponent>, el: HTMLElement, id: string): void {
  const box = q(el, id) as HTMLInputElement;
  box.checked = true;
  box.dispatchEvent(new Event('change'));
  fixture.detectChanges();
}

describe('PlanDialogComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('titles each mode like the §12.4 mock-up', () => {
    expect(planTitle(samplePlan(), 'EarlyArrivalBP')).toBe('Update EarlyArrivalBP · v3 → v4');
    expect(planTitle(samplePlan({ mode: 'create', currentRev: null, targetRev: 1 }), 'X')).toBe('Create X · v1');
    expect(planTitle(samplePlan({ mode: 'repair', currentRev: 3, targetRev: 3 }), 'X')).toBe('Repair X · redeploy v3');
    expect(planTitle(samplePlan({ mode: 'noop', actions: [] }), 'X')).toBe('X is already up to date');
  });

  it('lists what will happen in SCO from the actions, in order: last, with its steps behind an ⓘ', () => {
    const { el, fixture } = mount(samplePlan());
    const section = q(el, 'plan-actions-section')!;
    // The last section of the plan, its title with the number of steps.
    const sections = Array.from(el.querySelectorAll('.pd-body > .pd-section'));
    expect(sections.at(-1)).toBe(section);
    expect(section.querySelector('.pd-section__title')!.textContent!.replace(/\s+/g, ' ').trim()).toBe('What will happen in SCO (3 steps)');
    expect(section.querySelector('details, summary')).toBeNull();
    // The ⓘ next to the title shows and hides the steps.
    const toggle = btn(el, 'plan-actions-toggle')!;
    expect(toggle.closest('.pd-section__head')).not.toBeNull();
    expect(toggle.classList).toContain('ni-icon-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe('Show the steps');
    // Its hint opens beside it: above, the window's header cuts it off; below, the window's end.
    expect(toggle.getAttribute('data-tooltip-pos')).toBe('right');
    expect(q(el, 'plan-actions')).toBeNull();
    toggle.click();
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(q(el, 'plan-actions')!.id).toBe(toggle.getAttribute('aria-controls'));
    const items = Array.from(q(el, 'plan-actions')!.querySelectorAll('li')).map((li) => li.textContent?.trim());
    expect(items).toEqual([
      'Test-compile the new version (no effect on the running process)',
      'Compile version r4',
      'Check that r4 is running',
    ]);
    // Numbered steps (a counter in a circle, joined by a line), indented like the other sections.
    expect(q(el, 'plan-actions')!.tagName).toBe('OL');
    expect(q(el, 'plan-actions')!.classList).toContain('pd-steps');
    toggle.click();
    fixture.detectChanges();
    expect(q(el, 'plan-actions')).toBeNull();
  });

  it('a node\'s line: its name, then its text in its own column (wrapping under the text, not the name)', () => {
    const { el } = mount(samplePlan({ resolve: [{ nodeId: 'n2', reason: 'unconfirmed' }], changes: [{ nodeId: 'n2', summary: 'Wording changed' }, { summary: 'New process with 3 nodes.' }] }));
    const line = q(el, 'plan-resolve')!.querySelector('.pd-list > li')!;
    expect(line.classList).toContain('pd-node-item');
    expect(line.querySelector(':scope > strong')!.textContent).toBe('Node 2\u00a0');
    expect(line.querySelector(':scope > .pd-node-item__text')!.textContent).toMatch(/^“.*” — /);
    const changes = Array.from(el.querySelectorAll('.pd-section'))
      .find((x) => x.querySelector('.pd-section__title')?.textContent === 'Changes')!
      .querySelectorAll('li');
    expect(changes[0]!.classList).toContain('pd-node-item');
    expect(changes[0]!.querySelector('.pd-node-item__text')!.textContent).toBe('Wording changed');
    expect(changes[1]!.classList).not.toContain('pd-node-item');
  });

  it('deploys directly when nothing needs resolving', () => {
    const { el, deploys } = mount(samplePlan());
    expect(btn(el, 'plan-resolve-btn')).toBeNull();
    const deploy = btn(el, 'plan-deploy')!;
    expect(deploy.textContent).toContain('Deploy v4');
    deploy.click();
    expect(deploys).toEqual([{ overrideDrift: false }]);
  });

  it('offers only "Resolve with the Workbench Bot" when nodes need resolving', () => {
    const plan = samplePlan({ resolve: [{ nodeId: 'n2', reason: 're-resolve' }, { nodeId: 'n3', reason: 'unconfirmed' }] });
    const { el, deploys, resolved } = mount(plan);
    expect(btn(el, 'plan-deploy')).toBeNull();
    expect(q(el, 'plan-resolve')!.textContent).toContain('More shipments today');
    expect(q(el, 'plan-resolve')!.textContent).toContain('wording changed');
    // "Nodes", not "decision nodes"; what resolving does is in the ⓘ next to the title, not a paragraph.
    const section = q(el, 'plan-resolve')!;
    expect(section.querySelector('.pd-section__title')!.textContent).toBe('Nodes the Workbench Bot needs to resolve first');
    expect(section.querySelector('.pd-section__head [data-testid="resolve-help"] .ni-info')).not.toBeNull();
    expect(section.querySelector(':scope > .bp-hint')).toBeNull();
    const help = q(el, 'resolve-help-text')!;
    expect(help.getAttribute('role')).toBe('tooltip');
    expect(help.querySelector('.ni-card__title')!.textContent).toBe('What resolving does');
    expect(Array.from(help.querySelectorAll('li')).map((li) => li.textContent)).toEqual([
      'Each node listed is new or changed.',
      'The Workbench Bot works out what it means in SCO data, and the SCO AI Assistant writes its SQL.',
      'It previews the SQL with you and asks you to confirm it.',
      'Then it plans again and deploys.',
    ]);
    btn(el, 'plan-resolve-btn')!.click();
    expect(resolved()).toBe(1);
    expect(deploys).toEqual([]);
  });

  it('blocks deploy on a non-overridable blocker', () => {
    const plan = samplePlan({ blockers: [{ code: 'COLLISION', detail: 'Another team owns EarlyArrivalBP.' }] });
    const { el, deploys } = mount(plan);
    expect(btn(el, 'plan-deploy')!.disabled).toBe(true);
    btn(el, 'plan-deploy')!.click();
    expect(deploys).toEqual([]);
  });

  it('needs the explicit "Overwrite anyway" before deploying over drift, and sends overrideDrift', () => {
    const plan = samplePlan({ blockers: [{ code: 'DRIFT', detail: 'The class was edited in SCO.', overridable: true }] });
    const { fixture, el, deploys } = mount(plan);
    expect(btn(el, 'plan-deploy')!.disabled).toBe(true);
    check(fixture, el, 'override-DRIFT');
    expect(btn(el, 'plan-deploy')!.disabled).toBe(false);
    btn(el, 'plan-deploy')!.click();
    expect(deploys).toEqual([{ overrideDrift: true }]);
  });

  it('still blocks when drift is overridden but another blocker remains', () => {
    const plan = samplePlan({
      blockers: [
        { code: 'DRIFT', detail: 'edited', overridable: true },
        { code: 'ROUTER_DISABLED', detail: 'Run Issue Analysis is disabled.' },
      ],
    });
    const { fixture, el } = mount(plan);
    check(fixture, el, 'override-DRIFT');
    expect(btn(el, 'plan-deploy')!.disabled).toBe(true);
  });

  it('open issues are a heads-up only: no option to re-run them', () => {
    const plan = samplePlan({ warnings: [{ code: 'OPEN_ISSUES', detail: '12 open issues use EarlyArrivalBP and keep their current recommendation.' }] });
    const { el, deploys } = mount(plan);
    expect(q(el, 'plan-warnings')!.textContent).toContain('12 open issues use EarlyArrivalBP');
    expect(el.querySelector('[data-testid="plan-warnings"] input')).toBeNull();
    btn(el, 'plan-deploy')!.click();
    expect(deploys).toEqual([{ overrideDrift: false }]);
  });

  it('has nothing to deploy for a noop plan', () => {
    const { el } = mount(samplePlan({ mode: 'noop', actions: [] }));
    expect(btn(el, 'plan-deploy')).toBeNull();
    expect(btn(el, 'plan-cancel')!.textContent).toContain('Close');
  });

  it('an unchanged process with older system classes: an "Upgrade" plan that can run, naming what it pauses', () => {
    const upgrade = { op: 'upgradeSystemClasses' as const, from: 2, to: 3, processes: ['EarlyArrivalBP', 'OtherBP'], detail: 'Upgrade the SCO Workbench system classes v2 → v3: pause EarlyArrivalBP, OtherBP, install the new classes, recompile them on them and resume.' };
    const plan = samplePlan({
      mode: 'noop',
      actions: [upgrade],
      warnings: [{ code: 'SYSTEM_UPGRADE', detail: 'Deploying first upgrades the SCO Workbench system classes v2 → v3, which every deployed process runs on: EarlyArrivalBP, OtherBP are paused…' }],
    });
    expect(planTitle(plan, 'EarlyArrivalBP')).toBe('Upgrade the SCO Workbench system classes · v2 → v3');
    const { el, deploys, fixture } = mount(plan);
    expect(q(el, 'plan-upgrade-only')!.textContent).toContain('older than this Workbench');
    btn(el, 'plan-actions-toggle')!.click();
    fixture.detectChanges();
    expect(q(el, 'plan-actions')!.textContent).toContain('pause EarlyArrivalBP, OtherBP');
    expect(q(el, 'plan-warnings')!.textContent).toContain('EarlyArrivalBP, OtherBP are paused');
    expect(btn(el, 'plan-cancel')!.textContent).toContain('Cancel');
    const go = btn(el, 'plan-deploy')!;
    expect(go.textContent!.trim()).toBe('Upgrade');
    go.click();
    expect(deploys).toHaveLength(1);
  });

  it('an unchanged process with only outdated support classes: "Update support classes", nothing paused', () => {
    const plan = samplePlan({
      mode: 'noop',
      actions: [{ op: 'ensureSystemClasses', classes: ['SC.Workbench.AI.Generate'], detail: 'SCO Workbench support classes for the SCO AI Assistant and data integration: update SC.Workbench.AI.Generate v1 → v2 (no process is paused).' }],
      warnings: [],
    });
    expect(planTitle(plan, 'X')).toBe('Update the SCO Workbench support classes');
    const { el, deploys } = mount(plan);
    expect(q(el, 'plan-upgrade-only')!.textContent).toContain('no process is paused');
    const go = btn(el, 'plan-deploy')!;
    expect(go.textContent!.trim()).toBe('Update support classes');
    go.click();
    expect(deploys).toHaveLength(1);
  });

  it('an update with older system classes deploys with the upgrade first, never blocked by it', () => {
    const upgrade = { op: 'upgradeSystemClasses' as const, from: 2, to: 3, processes: ['EarlyArrivalBP'], detail: 'Upgrade the SCO Workbench system classes v2 → v3.' };
    const base = samplePlan();
    const { el, fixture } = mount(samplePlan({ actions: [upgrade, ...base.actions] }));
    btn(el, 'plan-actions-toggle')!.click();
    fixture.detectChanges();
    expect(q(el, 'plan-actions')!.querySelector('li')!.textContent).toContain('Upgrade the SCO Workbench system classes v2 → v3');
    expect(btn(el, 'plan-deploy')!.disabled).toBe(false);
  });

  describe('a rename or type change with dependencies', () => {
    const dependencies = {
      from: { itemName: 'EarlyArrivalBP', impactedObjectType: 'SupplyShipment' },
      to: { itemName: 'LateArrivalBP', impactedObjectType: 'SupplyShipment' },
      summary: 'The process is renamed "EarlyArrivalBP" → "LateArrivalBP".',
      kpis: [{ name: 'LateShipments', baseObject: 'SupplyShipment', change: 'rename' as const, detail: 'KPI "LateShipments": its analysis service "EarlyArrivalBP" → "LateArrivalBP"' }],
      issues: [{ change: 'rename' as const, count: 7, sample: ['ISS-1', 'ISS-2'], detail: '7 open issues: process "EarlyArrivalBP" → "LateArrivalBP"' }],
      ifLeft: '"EarlyArrivalBP" is removed from the production by this deploy: KPIs and issues left pointing to it fail.',
    };

    it('lists what would be updated and asks: Deploy waits for an answer, and sends it', () => {
      const { fixture, el, deploys } = mount(samplePlan({ dependencies }));
      const list = q(el, 'dependency-list')!.textContent!;
      expect(list).toContain('KPI "LateShipments"');
      expect(list).toContain('7 open issues');
      expect(list).toContain('ISS-1, ISS-2, …');
      expect(btn(el, 'plan-deploy')!.disabled).toBe(true);
      check(fixture, el, 'dependencies-leave');
      expect(q(el, 'dependencies-if-left')!.textContent).toContain('is removed from the production');
      expect(btn(el, 'plan-deploy')!.disabled).toBe(false);
      check(fixture, el, 'dependencies-update');
      expect(q(el, 'dependencies-if-left')).toBeNull();
      btn(el, 'plan-deploy')!.click();
      expect(deploys).toEqual([{ overrideDrift: false, updateDependencies: true }]);
    });

    it('while decisions still need resolving: shows the list, and asks once they are resolved', () => {
      const { el } = mount(samplePlan({ dependencies, resolve: [{ nodeId: 'n2', reason: 're-resolve' }] }));
      expect(q(el, 'dependency-list')).not.toBeNull();
      expect(q(el, 'dependency-choice')).toBeNull();
      expect(q(el, 'dependency-later')!.textContent).toContain('Once the nodes are resolved');
    });

    it('nothing depends on it: says so and asks nothing', () => {
      const { el, deploys } = mount(samplePlan({ dependencies: { ...dependencies, kpis: [], issues: [], ifLeft: 'Nothing in SCO uses "EarlyArrivalBP".' } }));
      expect(q(el, 'dependencies-none')!.textContent).toContain('Nothing in SCO uses');
      btn(el, 'plan-deploy')!.click();
      expect(deploys).toEqual([{ overrideDrift: false }]);
    });

    it('after the deploy: what was updated, what was not, and anything left to do', () => {
      const result: DeployResult = {
        ok: true, caseId: '7', mode: 'update', rev: 4, state: 'deployed', steps: [],
        dependencies: { updated: ['KPI "LateShipments": analysis service "EarlyArrivalBP" → "LateArrivalBP"'], errors: ['Issue ISS-9: 500'] },
        warnings: ['Paused "EarlyArrivalBP" but could not remove it: locked The next Update retries it.'],
      };
      const { el } = mount(samplePlan({ dependencies }), { result });
      expect(q(el, 'deploy-dependencies')!.textContent).toContain('KPI "LateShipments"');
      expect(q(el, 'deploy-dependencies')!.textContent).toContain('Not updated: Issue ISS-9');
      expect(q(el, 'deploy-warning')!.textContent).toContain('The next Update retries it.');
    });
  });

  it('disables everything while busy and does not cancel on Escape', () => {
    const { el, cancelled, fixture } = mount(samplePlan(), { busy: true });
    expect(btn(el, 'plan-deploy')!.disabled).toBe(true);
    expect(btn(el, 'plan-cancel')!.disabled).toBe(true);
    fixture.componentInstance.onEscape();
    expect(cancelled()).toBe(0);
  });

  it('shows the steps of a failed deploy and allows retrying', () => {
    const result: DeployResult = {
      ok: false, caseId: '7', mode: 'update', rev: null, state: 'failed', error: 'Compile failed',
      steps: [{ op: 'dryCompile', status: 'failed', detail: 'Test-compile failed', ms: 120 }],
      nodeErrors: { n3: 'ERROR #5559: invalid expression' },
    };
    const { el } = mount(samplePlan(), { result, error: 'Compile failed' });
    expect(q(el, 'deploy-result')!.textContent).toContain('Deploy failed');
    expect(q(el, 'deploy-result')!.textContent).toContain('Node 3');
    expect(q(el, 'plan-error')!.textContent).toContain('Compile failed');
    expect(btn(el, 'plan-deploy')!.disabled).toBe(false);
  });

  it('hides Deploy once the deploy succeeded', () => {
    const result: DeployResult = { ok: true, caseId: '7', mode: 'update', rev: 4, state: 'deployed', steps: [] };
    const { el } = mount(samplePlan(), { result });
    expect(btn(el, 'plan-deploy')).toBeNull();
    expect(q(el, 'deploy-result')!.textContent).toContain('Deployed v4');
  });

  it('shows the plan-changed notice', () => {
    const { el } = mount(samplePlan(), { notice: 'The plan changed.' });
    expect(q(el, 'plan-notice')!.textContent).toContain('The plan changed.');
  });

  it('without the SCO AI Assistant, Resolve with the Workbench Bot is blocked and says why', () => {
    const { el } = mount(samplePlan({
      resolve: [{ nodeId: 'n2', reason: 'unconfirmed' }],
      blockers: [
        { code: 'NEEDS_RESOLUTION', detail: '1 node needs resolving with the Workbench Bot before deploying: n2.' },
        { code: 'AI_NOT_CONFIGURED', detail: 'The SCO AI Assistant is not configured, and it writes the SQL this node needs. Set up its Azure OpenAI credentials in SCO first.' },
      ],
    }));
    const b = btn(el, 'plan-resolve-btn')!;
    expect(b.disabled).toBe(true);
    expect(b.getAttribute('data-tooltip')).toContain('no Azure OpenAI credentials');
    // "Needs resolving" is not something to fix by hand: the nodes are listed above, for Resolve.
    expect(q(el, 'plan-blockers')!.textContent).not.toContain('needs resolving');
    expect(q(el, 'plan-blockers')!.textContent).toContain('The SCO AI Assistant is not configured');
    expect(q(el, 'plan-resolve')!.textContent).toContain('Node 2');
    // Its "Azure OpenAI credentials" open SCO's setup page, in a new tab; the sentence reads as before.
    const link = q(el, 'ai-credentials-doc') as HTMLAnchorElement;
    expect(link.textContent).toBe('Azure OpenAI credentials');
    expect(link.getAttribute('href')).toBe(AI_CREDENTIALS_DOC);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener');
    expect(link.parentElement!.textContent).toContain('Set up its Azure OpenAI credentials in SCO first.');
  });

  it('not installed is a different fix: it links the install guide, not the credentials page, and says so on the button', () => {
    const { el } = mount(samplePlan({
      resolve: [{ nodeId: 'n2', reason: 'unconfirmed' }],
      blockers: [{
        code: 'AI_NOT_INSTALLED',
        detail:
          'The SCO AI Assistant is not installed in SCO, and it writes the SQL this node needs. Install the SCO AI Assistant package in SCO (the SCO Community Edition already includes it), then set up its Azure OpenAI credentials.',
      }],
    }));
    const b = btn(el, 'plan-resolve-btn')!;
    expect(b.disabled).toBe(true);
    expect(b.getAttribute('data-tooltip')).toContain('not installed');
    const link = q(el, 'ai-setup-doc') as HTMLAnchorElement;
    expect(link.textContent).toBe('Install the SCO AI Assistant package');
    expect(link.getAttribute('href')).toBe(AI_SETUP_DOC);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(q(el, 'ai-credentials-doc')).toBeNull();
    // Where to get SCO with the package already in it.
    const ce = q(el, 'community-edition-link') as HTMLAnchorElement;
    expect(ce.textContent).toBe('SCO Community Edition');
    expect(ce.getAttribute('href')).toBe(COMMUNITY_EDITION_URL);
    expect(ce.getAttribute('target')).toBe('_blank');
    expect(link.parentElement!.textContent).toContain(
      'Install the SCO AI Assistant package in SCO (the SCO Community Edition already includes it), then set up its Azure OpenAI credentials.',
    );
  });

  it('the credentials link survives a reworded blocker (it follows the text), and no other blocker gets one', () => {
    expect(blockerParts({ code: 'AI_NOT_CONFIGURED', detail: 'The SCO AI Assistant is not configured.' })).toEqual([
      { text: 'The SCO AI Assistant is not configured.', href: null },
      { text: ' ', href: null },
      { text: 'How to set up its credentials', href: AI_CREDENTIALS_DOC },
    ]);
    expect(blockerParts({ code: 'DRIFT', detail: 'Set up its Azure OpenAI credentials.' })).toEqual([{ text: 'Set up its Azure OpenAI credentials.', href: null }]);
    // Not installed, reworded: the install guide still follows; the Community Edition link needs its words.
    expect(blockerParts({ code: 'AI_NOT_INSTALLED', detail: 'No SCO AI Assistant.' })).toEqual([
      { text: 'No SCO AI Assistant.', href: null },
      { text: ' ', href: null },
      { text: 'How to install the SCO AI Assistant', href: AI_SETUP_DOC },
    ]);
    const { el } = mount(samplePlan({ blockers: [{ code: 'SQL_BROKEN', nodeId: 'n2', detail: "n2's frozen SQL no longer prepares in SCO." }] }));
    expect(q(el, 'ai-credentials-doc')).toBeNull();
  });

  it('a change names its node, with a space before what changed', () => {
    const { el } = mount(samplePlan({ changes: [{ nodeId: 'n2', summary: 'Wording changed: "a" → "b"' }] }));
    const li = [...el.querySelectorAll('li')].find((x) => x.textContent?.includes('Wording changed'))!;
    expect(li.textContent!.replace(/\u00a0/g, ' ')).toContain('Node 2 Wording changed');
  });

  it('heads-up and blocker lines: the icon, then the text in its own column, indented like the other sections', () => {
    const { el } = mount(
      samplePlan({
        warnings: [{ code: 'OPEN_ISSUES', detail: '12 open issues use EarlyArrivalBP and keep their current recommendation.' }],
        blockers: [{ code: 'SQL_BROKEN', nodeId: 'n2', detail: "n2's frozen SQL no longer prepares in SCO (no such table)." }],
      }),
    );
    for (const id of ['plan-warnings', 'plan-blockers']) {
      const list = q(el, id)!.querySelector('ul')!;
      expect(list.classList).toContain('pd-list');
      const li = list.querySelector('li')!;
      expect(li.classList).toContain('pd-icon-item');
      expect(li.querySelector(':scope > .pd-icon-item__icon')!.getAttribute('aria-hidden')).toBe('true');
      expect(li.querySelector(':scope > .pd-icon-item__text')!.textContent).toMatch(/^1?\d* ?\w/);
    }
    expect(q(el, 'plan-blockers')!.querySelector('.pd-icon-item__text')!.textContent).toContain("Node 2's frozen SQL no longer prepares in SCO (no such table).");
    // The node's name keeps its space after the sentence.
    expect(q(el, 'plan-blockers')!.querySelector('.pd-icon-item__text')!.textContent!.replace(/\s+/g, ' ')).toContain('(no such table). (Node 2)');
  });

  it('an edited node only to test: Resolve with the Workbench Bot (it tests it), and nothing listed under Must be fixed', () => {
    const { el } = mount(
      samplePlan({
        resolve: [{ nodeId: 'n2', reason: 're-preview', detail: 'Its SQL was changed since it was tested.' }],
        blockers: [{ code: 'NEEDS_RESOLUTION', detail: '1 node needs resolving with the Workbench Bot before deploying: n2.' }],
      }),
    );
    expect(q(el, 'plan-blockers')).toBeNull();
    expect(q(el, 'plan-resolve')!.textContent).toContain('its SQL or an input changed: the Workbench Bot tests it again');
    expect(btn(el, 'plan-resolve-btn')!.disabled).toBe(false);
  });

  it('an unchanged process whose only step sets up its human decisions says so, with a Set up button', () => {
    const plan = samplePlan({
      mode: 'noop',
      actions: [{ op: 'ensureWorkflow', item: 'SCO Workbench Admin', user: 'SuperUser', detail: 'Human decisions: add SuperUser (the account the Workbench connects as) to its role, so it gets the tasks too.' }],
    });
    expect(planTitle(plan, 'EarlyArrivalBP')).toBe('Set up human decisions for EarlyArrivalBP');
    const { el } = mount(plan);
    expect(q(el, 'plan-upgrade-only')!.textContent).toContain('its human decisions need setting up in SCO');
    expect(q(el, 'plan-upgrade-only')!.textContent).not.toContain('Workbench classes');
    expect(btn(el, 'plan-deploy')!.textContent!.trim()).toBe('Set up');
    expect(btn(el, 'plan-deploy')!.disabled).toBe(false);
  });
});
