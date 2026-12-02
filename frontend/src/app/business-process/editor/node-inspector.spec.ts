import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { NodeInspectorComponent } from './node-inspector';
import { ProcessEditorStore } from './process-editor.store';
import { ProcessService } from '../../services/process.service';
import { sampleCase, sampleDefinition, sampleLogic } from '../testing';
import type { ProcessCase } from '../../services/process.models';
import { setWorkflowEnabled } from '../../core/features';
// These specs cover Human decision nodes: this install offers them (WORKFLOW_ENABLED=1) unless a test says not.
beforeEach(() => setWorkflowEnabled(true));
afterEach(() => setWorkflowEnabled(false));


function mount(pc: ProcessCase, nodeId: string) {
  const api = {
    records: vi.fn(() => of({ records: [], defaultRecord: null })),
    validate: vi.fn(() => of({ validation: pc.validation })),
    scoNow: vi.fn(() => of({ now: '2026-10-19 10:00:00' })),
    generate: vi.fn(),
    workflowUsers: vi.fn(() => of({
      role: 'SCO Workbench Admin',
      roleExists: true,
      users: [
        { name: 'superuser', fullName: null, current: true, member: true },
        { name: 'alice', fullName: 'Alice Ng', current: false, member: true },
      ],
    })),
  };
  TestBed.configureTestingModule({
    imports: [NodeInspectorComponent],
    providers: [ProcessEditorStore, { provide: ProcessService, useValue: api }],
  });
  const store = TestBed.inject(ProcessEditorStore);
  store.applyCase(pc, 'replace');
  store.select({ kind: 'node', id: nodeId });
  const fixture = TestBed.createComponent(NodeInspectorComponent);
  fixture.detectChanges();
  return { fixture, el: fixture.nativeElement as HTMLElement };
}

describe('NodeInspectorComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('a decision: the status tag sits next to the header and explains itself only on hover', () => {
    const pc = sampleCase({
      nodeLogic: { n2: sampleLogic() },
      nodeStatus: { n2: { nodeId: 'n2', status: 'confirmed', hasDraft: false, noData: true } },
    });
    const { el } = mount(pc, 'n2');
    const head = el.querySelector('.ni-head')!;
    // Just the node's name: the kind is in the Kind picker below.
    expect(head.querySelector('.ni-title')!.textContent!.trim()).toBe('Node 2');
    expect(head.querySelector('[data-testid="node-status"]')!.textContent).toBe('Tested · no data');
    const tip = head.querySelector<HTMLElement>('[data-testid="node-status-detail"]')!;
    expect(tip.getAttribute('role')).toBe('tooltip');
    expect(tip.textContent).toBe('Tested while there were no records, so no real answer was shown. Once there are records, Update tests it again with the Workbench Bot; to check it now, use ▶ Run SQL preview.');
    // Hidden until hovered or focused (CSS), and announced as the tag's description.
    expect(head.querySelector('.ni-tip')!.getAttribute('aria-describedby')).toBe(tip.id);
    expect(head.querySelector('.ni-tip')!.getAttribute('tabindex')).toBe('0');
  });

  it('an unresolved decision explains what Not tested means', () => {
    const { el } = mount(sampleCase(), 'n2');
    expect(el.querySelector('[data-testid="node-status"]')!.textContent).toBe('Not tested');
    expect(el.querySelector('[data-testid="node-status-detail"]')!.textContent).toContain('Create / Update works out and tests its SQL with the Workbench Bot');
  });

  it('the structure controls sit on the header line (no "Kind" label), then the sections; a recommendation has no status tag', () => {
    const { el } = mount(sampleCase({ nodeLogic: { n2: sampleLogic() } }), 'n2');
    const head = el.querySelector('.ni-head')!;
    expect(head.querySelector('[data-testid="node-kind"]')).not.toBeNull();
    expect(head.querySelector('[data-testid="delete-subtree"]')).not.toBeNull();
    expect(head.textContent).not.toMatch(/\bKind\b/);
    expect(el.querySelector('[data-testid="section-structure"]')).toBeNull();
    expect(Array.from(el.querySelectorAll('.ni-sec')).map((x) => x.getAttribute('data-testid'))).toEqual(['section-decision', 'section-logic']);
    TestBed.resetTestingModule();
    const leaf = mount(sampleCase(), 'n4');
    expect(leaf.el.querySelector('.ni-head [data-testid="node-kind"]')).not.toBeNull();
    expect(Array.from(leaf.el.querySelectorAll('.ni-sec')).map((x) => x.getAttribute('data-testid'))).toEqual(['section-recommendation']);
    expect(leaf.el.querySelector('[data-testid="node-status"]')).toBeNull();
  });

  describe('a branch', () => {
    const mountEdge = (edgeId: string, edges?: (e: { id: string; fallback?: boolean; label: string }) => object) => {
      const base = sampleCase();
      const pc = edges ? { ...base, definition: { ...base.definition, edges: base.definition.edges.map((e) => ({ ...e, ...edges(e) })) } } : base;
      TestBed.configureTestingModule({
        imports: [NodeInspectorComponent],
        providers: [ProcessEditorStore, { provide: ProcessService, useValue: { validate: vi.fn(() => of({ validation: pc.validation })) } }],
      });
      const store = TestBed.inject(ProcessEditorStore);
      store.applyCase(pc, 'replace');
      store.select({ kind: 'edge', id: edgeId });
      const fixture = TestBed.createComponent(NodeInspectorComponent);
      fixture.detectChanges();
      return { fixture, el: fixture.nativeElement as HTMLElement, store };
    };

    it('titles it by its nodes, not its label, with Remove next to the title', () => {
      const { el } = mountEdge('n3-n5');
      expect(el.querySelector('[data-testid="edge-title"]')!.textContent!.replace(/\s+/g, ' ').trim()).toBe('Branch Node 3 → Node 5');
      expect(el.querySelector('.ni-head [data-testid="remove-branch"]')).not.toBeNull();
    });

    it('explains how to write a label on hover of the ⓘ: numbers, words, quoting and the fallback', () => {
      const { el } = mountEdge('n3-n5');
      const help = el.querySelector('[data-testid="label-help-text"]')!.textContent!;
      expect(help).toContain('between 1000 and 5000');
      expect(help).toContain('Case and outer spaces are ignored');
      expect(help).toContain('"Smith, Inc"');
      // The examples keep their spaces (Angular drops a whitespace-only gap between tags).
      expect(help).toContain('<1000 <=1000 >5000 >=5000');
      expect(help).toContain('"Smith, Inc" "not ready" "500"');
      expect(help).toContain('A quote inside quotes is written ""');
      expect(help).toContain('Tick Fallback branch for "anything else"');
      // A card, like the Workflow's: a title, then Numbers / Words / Fallback as short bullet lists.
      const card = el.querySelector('[data-testid="label-help-text"]')!;
      expect(card.classList).toContain('ni-card');
      expect(card.querySelector('.ni-card__title')!.textContent).toBe('Writing a branch label');
      expect([...card.querySelectorAll('.ni-card__sub')].map((x) => x.textContent)).toEqual(['Numbers', 'Words', 'Fallback']);
      expect(card.querySelectorAll('.ni-card__list').length).toBe(3);
      expect(el.querySelector('[data-testid="label-help"]')!.getAttribute('tabindex')).toBe('0');
    });

    it('the fallback is a setting: ticking it hides the label and makes the other branches normal', () => {
      const { el, fixture, store } = mountEdge('n3-n7', (e) => (e.id === 'n3-n6' ? { fallback: true } : {}));
      const box = el.querySelector<HTMLInputElement>('[data-testid="edge-fallback"]')!;
      expect(box.checked).toBe(false);
      box.checked = true;
      box.dispatchEvent(new Event('change'));
      fixture.detectChanges();
      const edges = store.draft().edges;
      expect(edges.find((e) => e.id === 'n3-n7')!.fallback).toBe(true);
      expect(edges.find((e) => e.id === 'n3-n6')!.fallback).toBe(false);
      expect(el.querySelector('[data-testid="edge-label"]')).toBeNull();
    });

    it('an If branch has no fallback and no label to type', () => {
      const { el } = mountEdge('n2-n3');
      expect(el.querySelector('[data-testid="edge-fallback"]')).toBeNull();
      expect(el.textContent).toContain('An If always has a Yes and a No branch.');
    });
  });

  it('deleting or changing a node that removes others names them as the page does ("node 5"), never n5', () => {
    const { el, fixture } = mount(sampleCase(), 'n3');
    (el.querySelector('[data-testid="delete-subtree"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    const title = el.querySelector('.cd-title')!.textContent!.trim();
    const message = el.querySelector('.cd-message')!.textContent!.trim();
    expect(title).toBe('Delete node 3 and everything below it');
    expect(message).toMatch(/^This removes \d+ nodes \((node \d+, )*node \d+\) and any SQL confirmed for them\. Node numbers are never reused\.$/);
    expect(`${title} ${message}`).not.toMatch(/\bn\d+\b/);
  });

  describe('a Workflow node', () => {
    /** n3 as a Workflow: options A <1000 … C >5000 (the Switch's branches). */
    const workflowCase = () => {
      const base = sampleDefinition();
      return sampleCase({ definition: { ...base, nodes: base.nodes.map((n) => (n.id === 'n3' ? { ...n, kind: 'workflow' as const, text: 'Approve expediting?' } : n)) } });
    };

    it('shows the task and its options by letter, with no status tag and no SQL sections', () => {
      const { el } = mount(workflowCase(), 'n3');
      expect(el.querySelector('.ni-title')!.textContent!.trim()).toBe('Node 3');
      expect(el.querySelector('[data-testid="node-status"]')).toBeNull();
      expect((el.querySelector('[data-testid="workflow-text"]') as HTMLTextAreaElement).value).toBe('Approve expediting?');
      expect([...el.querySelectorAll('[data-option]')].map((o) => o.getAttribute('data-option'))).toEqual(['A', 'B', 'C']);
      expect((el.querySelector('[data-testid="option-B"]') as HTMLInputElement).value).toBe('1000-5000');
      expect(el.querySelector('[data-testid="section-logic"]')).toBeNull();
      // No hint under the options; adding one is the + next to the title.
      expect(el.querySelector('[data-testid="section-options"] .bp-hint')).toBeNull();
      const add = el.querySelector('[data-testid="add-option"]')!;
      expect(add.closest('.ni-sec-head')).not.toBeNull();
      expect(add.getAttribute('aria-label')).toBe('Add option');
      expect(add.textContent!.trim()).toBe('');
      expect(el.textContent).not.toMatch(/IRIS/);
    });

    it('+ Add option adds D; editing an option changes its branch label', () => {
      const { fixture, el } = mount(workflowCase(), 'n3');
      (el.querySelector('[data-testid="add-option"]') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect([...el.querySelectorAll('[data-option]')].map((o) => o.getAttribute('data-option'))).toEqual(['A', 'B', 'C', 'D']);
      const a = el.querySelector('[data-testid="option-A"]') as HTMLInputElement;
      a.value = 'Approve';
      a.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      const store = TestBed.inject(ProcessEditorStore);
      expect(store.draft().edges.find((e) => e.id === 'n3-n5')!.label).toBe('Approve');
    });

    it('explains itself on the info icon next to its title', () => {
      const { el } = mount(workflowCase(), 'n3');
      const tip = el.querySelector('[data-testid="workflow-help"]')!;
      expect(tip.closest('.ni-head')).not.toBeNull();
      expect(tip.getAttribute('aria-describedby')).toBe('ni-workflow-help');
      const text = el.querySelector('[data-testid="workflow-help-text"]')!;
      expect(text.getAttribute('role')).toBe('tooltip');
      expect(text.textContent).toContain('The analysis pauses and asks everyone in the associated role to decide.');
      // Powered by Workflow, linked — never IRIS.
      expect(text.querySelector('.ni-card__foot')!.textContent!.trim()).toBe('Powered by Workflow.');
      expect(text.textContent).toContain('continues down that option');
      // Short points, and the terms link to the workflow documentation in a new tab.
      expect(text.querySelectorAll('.ni-card__list > li').length).toBe(3);
      expect(text.textContent).not.toContain('No SQL');
      const links = [...text.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('target')]);
      expect(links).toEqual([
        ['role', 'https://docs.intersystems.com/irislatest/csp/docbook/DocBook.UI.Page.cls?KEY=EGWF_overview#EGWF_overview_workflow_roles', '_blank'],
        ['Workflow', 'https://docs.intersystems.com/irislatest/csp/docbook/DocBook.UI.Page.cls?KEY=EGWF_overview', '_blank'],
      ]);
      expect(text.textContent).not.toMatch(/IRIS/);
    });

    it('Associated role: the default role, fixed (greyed out); its ⓘ says who decides and why it is fixed, with links, and lists who is in it', async () => {
      const { el, fixture } = mount(workflowCase(), 'n3');
      await fixture.whenStable();
      fixture.detectChanges();
      expect(el.querySelector('[data-testid="section-role"] .ni-sec-title')!.textContent!.trim()).toBe('Associated role');
      const sel = el.querySelector('[data-testid="workflow-role"]') as HTMLSelectElement;
      expect([...sel.options].map((o) => o.textContent!.trim())).toEqual(['SCO Workbench Admin']);
      // Not selectable: the Workbench always uses its own role.
      expect(sel.disabled).toBe(true);
      expect(sel.getAttribute('data-tooltip')).toBe('The Workbench always uses its own role, SCO Workbench Admin');
      // No hover list on the field itself: the ⓘ explains it.
      expect(el.querySelector('[data-testid="role-field"]')).toBeNull();
      expect(sel.closest('.ni-tip')).toBeNull();
      const help = el.querySelector('[data-testid="role-help"]')!;
      expect(help.closest('.ni-sec-head')).not.toBeNull();
      const card = el.querySelector('[data-testid="role-help-text"]')!;
      const lines = Array.from(card.querySelectorAll('.ni-card__list li')).map((li) => li.textContent!.replace(/\s+/g, ' ').trim());
      expect(lines).toEqual([
        // The Workbench sets the role up, with the account it connects as (named once SCO says which).
        'On deploy, the Workbench creates this role and adds you (superuser) to it.',
        'When a run reaches this node, decide in Test, or in your workflow inbox.',
        'Everyone else in the role gets it too; the first to choose decides. To add someone, give them this role in SCO.',
        'SCO can send a decision to any role; the Workbench always uses this one.',
      ]);
      expect([...card.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
        ['workflow inbox', 'https://docs.intersystems.com/irislatest/csp/docbook/DocBook.UI.Page.cls?KEY=EGWF_overview#EGWF_overview_workflow_gui_end_users'],
        ['role', 'https://docs.intersystems.com/irislatest/csp/docbook/DocBook.UI.Page.cls?KEY=EGWF_overview#EGWF_overview_workflow_roles'],
      ]);
      expect(el.querySelector('[data-testid="role-members"]')!.textContent!.trim()).toBe('In this role: superuser, Alice Ng (alice)');
      // "Test" opens the editor's Test tab.
      const store = TestBed.inject(ProcessEditorStore);
      const before = store.testTabRequest();
      (el.querySelector('[data-testid="role-help-test"]') as HTMLButtonElement).click();
      expect(store.testTabRequest()).toBe(before + 1);
      // Who is asked, then what they decide, then the options.
      const order = [...el.querySelectorAll('section.ni-sec')].map((x) => x.getAttribute('data-testid'));
      expect(order.slice(0, 3)).toEqual(['section-role', 'section-workflow', 'section-options']);
      expect(el.querySelector('[data-testid="section-workflow"]')!.textContent).toContain('Ask a person in this role to…');
    });

    it('before the first deploy the Workbench user is listed as joining the role on deploy', async () => {
      const pc = workflowCase();
      TestBed.resetTestingModule();
      const api = { records: vi.fn(() => of({ records: [], defaultRecord: null })), validate: vi.fn(() => of({ validation: pc.validation })), scoNow: vi.fn(() => of({ now: '' })), generate: vi.fn(),
        workflowUsers: vi.fn(() => of({ role: 'SCO Workbench Admin', roleExists: false, users: [{ name: 'superuser', fullName: null, current: true, member: false }] })) };
      TestBed.configureTestingModule({ imports: [NodeInspectorComponent], providers: [ProcessEditorStore, { provide: ProcessService, useValue: api }] });
      const store = TestBed.inject(ProcessEditorStore);
      store.applyCase(pc, 'replace');
      store.select({ kind: 'node', id: 'n3' });
      const fixture = TestBed.createComponent(NodeInspectorComponent);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const members = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="role-members"]')!;
      expect(members.textContent!.trim()).toBe('In this role: superuser (added on deploy)');
    });

    it('the kind picker offers Human decision, also below another one', () => {
      const { el } = mount(workflowCase(), 'n3');
      expect([...el.querySelectorAll('[data-testid="node-kind"] option')].map((o) => o.textContent)).toContain('Human decision');
      TestBed.resetTestingModule();
      const below = mount(workflowCase(), 'n5');
      expect([...below.el.querySelectorAll('[data-testid="node-kind"] option')].map((o) => o.textContent)).toContain('Human decision');
    });
  });

  it('WORKFLOW_ENABLED off (the default): the kind picker offers no Human decision; a node that already is one keeps it', () => {
    setWorkflowEnabled(false);
    const { el } = mount(sampleCase(), 'n4');
    expect([...el.querySelectorAll('[data-testid="node-kind"] option')].map((o) => o.textContent)).toEqual(['If', 'Switch', 'Recommendation']);
  });
});
