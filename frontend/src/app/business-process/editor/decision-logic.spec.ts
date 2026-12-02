import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { DecisionLogicComponent } from './decision-logic';
import { ProcessEditorStore } from './process-editor.store';
import { ProcessService } from '../../services/process.service';
import { sampleCase, sampleLogic } from '../testing';
import type { ProcessCase } from '../../services/process.models';
import { setNodeText } from '../tree-ops';
import { WorkbenchBridgeService } from '../../core/workbench-bridge.service';
import { sampleParameters } from '../sql-parameters.fixtures';

function mount(pc: ProcessCase) {
  const api = {
    generate: vi.fn(() => of({ ok: true, nodeId: 'n2', attempts: [] })),
    setAnswers: vi.fn(() => of({ process: pc })),
    get: vi.fn(() => of({ process: pc })),
    validate: vi.fn(() => of({ validation: pc.validation })),
    nodeParameters: vi.fn(() => of({ parameters: sampleParameters() })),
  };
  TestBed.configureTestingModule({
    imports: [DecisionLogicComponent],
    providers: [ProcessEditorStore, { provide: ProcessService, useValue: api }],
  });
  const store = TestBed.inject(ProcessEditorStore);
  store.applyCase(pc, 'replace');
  const fixture = TestBed.createComponent(DecisionLogicComponent);
  fixture.componentRef.setInput('nodeId', 'n2');
  fixture.detectChanges();
  return { fixture, el: fixture.nativeElement as HTMLElement, api, store };
}

const btn = (el: HTMLElement, id: string) => el.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
const q = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const draft = (over = {}) => sampleCase({ drafts: { n2: sampleLogic({ confirmedAt: '', ...over }) }, nodeStatus: { n2: { nodeId: 'n2', status: 'unconfirmed', hasDraft: true } } });

function typeFeedback(el: HTMLElement, text: string): void {
  const fb = el.querySelector<HTMLTextAreaElement>('[data-testid="feedback"]')!;
  fb.value = text;
  fb.dispatchEvent(new Event('input'));
}

describe('DecisionLogicComponent (section 3: decision details)', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('an empty interpretation shows the question', () => {
    const pc = sampleCase({
      nodeLogic: { n2: sampleLogic() },
      drafts: { n2: sampleLogic({ confirmedAt: '', interpretation: '', question: 'Are other shipments due today?' }) },
      nodeStatus: { n2: { nodeId: 'n2', status: 'confirmed', hasDraft: true } },
    });
    const { el } = mount(pc);
    expect(q(el, 'interpretation')!.textContent).toBe('Are other shipments due today?');
  });

  it('node ids in what the AI wrote read as the page names nodes; SQL parameters as node_4, while the SQL kept is unchanged', async () => {
    const answer = 'SELECT CASE WHEN :node_n4 > 3 THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment WHERE uid = :out_n8_mostOverdueShipmentUid';
    const { el, fixture, api } = mount(draft({ interpretation: "Compares n8's most overdue shipment with this one (n4).", query: { ...sampleLogic().query, answer } }));
    expect(q(el, 'interpretation')!.textContent).toBe("Compares node 8's most overdue shipment with this one (node 4).");
    const code = q(el, 'decision-sql')!;
    expect(code.querySelector('.sqlc')!.textContent).toContain(':node_4 > 3');
    expect(code.querySelector('.sqlc')!.textContent).toContain(':out_node_8_mostOverdueShipmentUid');
    expect(code.querySelector('.sqlc')!.textContent).not.toMatch(/:node_n4|:out_n8_/);
    const params = Array.from(code.querySelectorAll('[data-testid="sql-params"] li')).map((li) => li.textContent!.replace(/\s+/g, ' ').trim());
    expect(params).toEqual([":node_4 — node 4's result", ":out_node_8_mostOverdueShipmentUid — node 8's output mostOverdueShipmentUid"]);
    // Edit manually shows the same names, and saves the ones SCO runs.
    btn(el, 'sql-edit-0')!.click();
    fixture.detectChanges();
    const ta = el.querySelector<HTMLTextAreaElement>('[data-testid="sql-text"]')!;
    expect(ta.value).toContain(':node_4');
    ta.value = ta.value.replace(':node_4 > 3', ':node_4 > 5');
    ta.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    btn(el, 'sql-save')!.click();
    await fixture.whenStable();
    const saved = (api.setAnswers.mock.calls.at(-1) as unknown as [string, string, string[]])[2][0]!;
    expect(saved).toContain(':node_n4 > 5');
    expect(saved).toContain(':out_n8_mostOverdueShipmentUid');
    expect(saved).not.toMatch(/:node_4\b|:out_node_8_/);
  });

  it('no result variable: the name a run stores the answer under is not something people need', () => {
    for (const pc of [draft(), sampleCase({ nodeLogic: { n2: sampleLogic() }, nodeStatus: { n2: { nodeId: 'n2', status: 'confirmed', hasDraft: false } } })]) {
      const { el } = mount(pc);
      expect(q(el, 'variable-name')).toBeNull();
      expect(btn(el, 'rename-variable')).toBeNull();
      expect(el.textContent).not.toContain('Result variable');
      expect(el.textContent).not.toContain(sampleLogic().variableName);
      TestBed.resetTestingModule();
    }
  });

  it('shows the SQL used by this decision; its summary and the technical details open from the ⓘ, the Run SQL preview from ▶', () => {
    const { el, fixture } = mount(draft({ source: { by: 'manual', generatedAt: '2026-10-15T15:28:27Z' } }));
    // Just the heading: no ⓘ next to it any more.
    const title = el.querySelector('.ni-sec-title')!;
    expect(title.textContent).toBe('Node details generated by SCO AI Assistant');
    expect(el.querySelector('.ni-sec-head')).toBeNull();
    expect(title.nextElementSibling!.matches('button, .ni-tip')).toBe(false);
    // The interpretation (no label), the result variable, the SQL — no Summary, no technical details on the page.
    expect(el.querySelector(':scope > [data-testid="interpretation"]')).not.toBeNull();
    expect(el.textContent).not.toContain('Interpretation');
    expect(Array.from(el.querySelectorAll(':scope > .bp-field > .bp-label, :scope > .sp-sql .sp-rows-head > .bp-label')).map((x) => x.textContent!.trim())).toEqual([
      'SQL used by node 2',
    ]);
    expect(q(el, 'summary')).toBeNull();
    expect(q(el, 'technical-details')).toBeNull();
    expect(q(el, 'question')).toBeNull();
    // Feedback is not shown until "Edit with AI".
    expect(q(el, 'feedback-box')).toBeNull();
    expect(q(el, 'decision-sql')!.textContent).toContain('SELECT CASE WHEN EXISTS');
    // On the SQL's header: ⓘ, Edit manually, Edit with AI, ▶ — each saying what it does.
    const head = el.querySelector('[data-testid="decision-sql"] .sp-rows-head')!;
    expect(Array.from(head.querySelectorAll('button')).map((b) => b.getAttribute('aria-label'))).toEqual(['About this SQL', 'Edit manually', 'Edit with AI', 'Run SQL preview']);
    expect(btn(el, 'sql-edit-0')!.getAttribute('data-tooltip')).toBe('Edit manually');
    expect(btn(el, 'sql-ai-0')!.getAttribute('data-tooltip')).toBe('Edit with AI');
    // The ⓘ is a plain icon (no button border); both open a window.
    expect(btn(el, 'sql-about')!.classList).toContain('ni-icon-toggle');
    expect(btn(el, 'sql-about')!.classList).not.toContain('bp-icon-btn');
    expect(btn(el, 'sql-about')!.getAttribute('aria-haspopup')).toBe('dialog');
    expect(btn(el, 'sql-run')!.getAttribute('aria-haspopup')).toBe('dialog');
    const opened: string[] = [];
    fixture.componentInstance.about.subscribe(() => opened.push('about'));
    fixture.componentInstance.runPreview.subscribe(() => opened.push('run'));
    btn(el, 'sql-about')!.click();
    btn(el, 'sql-run')!.click();
    expect(opened).toEqual(['about', 'run']);
  });

  it('the ⓘ and ▶ hide while the SQL is edited', () => {
    const { el, fixture } = mount(draft());
    btn(el, 'sql-edit-0')!.click();
    fixture.detectChanges();
    expect(btn(el, 'sql-about')).toBeNull();
    expect(btn(el, 'sql-run')).toBeNull();
  });

  it("reads the node's parameters: each one under its SQL explains itself, and the editor offers them after \":\"", async () => {
    const answer = 'SELECT CASE WHEN EXISTS (SELECT 1 FROM SC_Data.SupplyShipment WHERE uid <> :impacted_uid) THEN 1 ELSE 0 END AS answer';
    const { el, fixture, api } = mount(draft({ query: { ...sampleLogic().query, answer } }));
    // The parameters arrive in a promise: let it settle.
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
    expect(api.nodeParameters).toHaveBeenCalledWith('7', 'n2');
    expect(el.querySelector('[data-testid="decision-sql"] [data-testid="param-impacted_uid"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="decision-sql"] [data-testid="params-all-toggle"]')!.getAttribute('data-tooltip')).toBe('Show all available parameters (6)');
    btn(el, 'sql-edit-0')!.click();
    fixture.detectChanges();
    const ta = el.querySelector<HTMLTextAreaElement>('[data-testid="sql-text"]')!;
    ta.value += ' :run';
    ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(Array.from(el.querySelectorAll('[data-testid="sql-autocomplete"] li')).map((li) => li.getAttribute('data-marker'))).toEqual(['run_now']);
  });

  it('a compound If: one SQL block per clause', () => {
    const clause = (n: number) => ({ text: `clause ${n}`, query: { shape: 'scalar' as const, answer: `SELECT ${n} AS answer` } });
    const { el } = mount(draft({ answerType: 'boolean', query: { shape: 'compound', clauses: [clause(1), clause(2)], combine: '1 AND 2' } }));
    expect(Array.from(el.querySelectorAll('[data-testid="decision-sql"] .bp-label')).map((x) => x.textContent)).toEqual(['Clause 1 · clause 1', 'Clause 2 · clause 2']);
    // The ⓘ and ▶ are about the whole decision: on the first clause's header only.
    expect(el.querySelectorAll('[data-testid="sql-about"]').length).toBe(1);
    expect(el.querySelectorAll('[data-testid="sql-run"]').length).toBe(1);
    expect(el.querySelector('[data-answer="0"] [data-testid="sql-run"]')).not.toBeNull();
  });

  it('feedback sits under the SQL and goes to the assistant like Update: a fresh agent chat that revises the decision without deploying', () => {
    const { el, fixture } = mount(draft());
    const bridge = TestBed.inject(WorkbenchBridgeService);
    const run = vi.spyOn(bridge, 'runAgentPrompt').mockImplementation(() => undefined);
    btn(el, 'sql-ai-0')!.click();
    fixture.detectChanges();
    expect(btn(el, 'apply-feedback')!.disabled).toBe(true);
    typeFeedback(el, 'only count shipments to the same warehouse');
    fixture.detectChanges();
    btn(el, 'apply-feedback')!.click();
    const [prompt, display, fresh] = run.mock.calls[0]!;
    expect(prompt).toContain('[business-process] Revise decision n2 of process case 7');
    expect(prompt).toContain("The user's feedback: only count shipments to the same warehouse");
    expect(prompt).toContain('Never call sco_deploy_process');
    // This decision only: what depends on it follows by status, and Update resolves it.
    expect(prompt).toContain('Revise n2 only');
    expect(prompt).not.toContain('sco_plan_process_deploy');
    expect(prompt).toContain('phase: "resolved"');
    expect(display).toBe('Revise node 2 with my feedback: only count shipments to the same warehouse');
    expect(fresh).toBe(true);
  });

  it('the SQL used by this decision is editable: Save makes it a draft to test; Reset brings back the generated SQL', async () => {
    const { el, fixture, api } = mount(draft());
    btn(el, 'sql-edit-0')!.click();
    fixture.detectChanges();
    const ta = el.querySelector<HTMLTextAreaElement>('[data-testid="sql-text"]')!;
    expect(ta.value).toContain('SELECT CASE WHEN EXISTS');
    expect(q(el, 'sql-actions')!.classList).toContain('sp-edit__actions');
    // Editing looks like viewing: coloured as typed, and the parameters stay listed under it.
    expect(el.querySelector('[data-testid="sql-editor"] .sqle__hl .t-keyword')!.textContent).toBe('SELECT');
    expect(el.querySelector('[data-testid="sql-editor"]')!.textContent).not.toContain('One read-only SELECT');
    ta.value = 'SELECT 1 AS answer';
    ta.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    btn(el, 'sql-save')!.click();
    await fixture.whenStable();
    expect(api.setAnswers).toHaveBeenCalledWith('7', 'n2', ['SELECT 1 AS answer']);
    TestBed.resetTestingModule();
    const edited = mount(draft({ answersEdited: true, answersDerived: ['SELECT 0 AS answer'] }));
    expect(edited.el.querySelector('[data-testid="sql-edited"]')).not.toBeNull();
    // Reset sits in the SQL's header, left of Edit manually — not under the SQL.
    const head = edited.el.querySelector('[data-testid="decision-sql"] .sp-rows-head')!;
    expect(Array.from(head.querySelectorAll('button')).map((b) => b.getAttribute('aria-label'))).toEqual([
      'About this SQL',
      'Reset to the SQL the SCO AI Assistant generated',
      'Edit manually',
      'Edit with AI',
      'Run SQL preview',
    ]);
    btn(edited.el, 'sql-reset')!.click();
    await edited.fixture.whenStable();
    expect(edited.api.setAnswers).toHaveBeenCalledWith('7', 'n2', null);
  });

  it('the SQL is laid out and coloured, and the parameters it uses are listed under it with their meaning', () => {
    const answer =
      'SELECT CASE WHEN EXISTS (SELECT s.uid FROM SC_Data.SupplyShipment s WHERE s.supplierId = :impacted_supplierId AND s.uid <> :impacted_uid) THEN 1 ELSE 0 END AS answer';
    const base = sampleLogic();
    const { el } = mount(draft({ query: { ...base.query, answer } }));
    const code = q(el, 'sql')!;
    const lines = Array.from(code.querySelectorAll('.sqlc__code')).map((x) => x.textContent);
    expect(lines[0]).toBe('SELECT CASE WHEN EXISTS (');
    expect(lines.length).toBeGreaterThan(3);
    expect(code.querySelector('.t-keyword')!.textContent).toBe('SELECT');
    expect(Array.from(code.querySelectorAll('.t-marker')).map((x) => x.textContent)).toContain(':impacted_uid');
    // No explanations inside the SQL: they are listed below the block, once each.
    expect(code.querySelector('.sqlc')!.textContent).not.toContain('←');
    expect(Array.from(code.querySelectorAll('[data-testid="sql-params"] li')).map((x) => x.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
      ":impacted_supplierId — the impacted object's supplierId",
      ":impacted_uid — the impacted object's uid",
    ]);
  });

  it('editing the SQL and feedback wait for unsaved edits to be saved', () => {
    const { el, fixture, store } = mount(draft());
    store.edit((d) => setNodeText(d, 'n4', 'Receive it'));
    fixture.detectChanges();
    btn(el, 'sql-ai-0')!.click();
    fixture.detectChanges();
    typeFeedback(el, 'x');
    fixture.detectChanges();
    expect(btn(el, 'sql-edit-0')!.disabled).toBe(true);
    expect(btn(el, 'apply-feedback')!.disabled).toBe(true);
    expect(el.textContent).toContain('Save first.');
  });
});
