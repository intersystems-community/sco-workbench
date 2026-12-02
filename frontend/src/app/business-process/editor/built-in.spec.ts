/**
 * The shipped sample (builtIn) is read-only, like SCO's built-in cubes: every edit
 * and delete control is greyed out and says, on hover, to duplicate it. Testing,
 * deploying and duplicating it stay available.
 */
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ProcessEditorComponent } from './process-editor';
import { NodeInspectorComponent } from './node-inspector';
import { ProcessEditorStore } from './process-editor.store';
import { ProcessService } from '../../services/process.service';
import { WorkbenchBridgeService } from '../../core/workbench-bridge.service';
import { okValidation, sampleCase, sampleLogic, samplePlan } from '../testing';
import { setNodeText } from '../tree-ops';
import { BUILT_IN_HINT } from '../process-state';
import type { ProcessCase } from '../../services/process.models';

const builtIn = (): ProcessCase =>
  sampleCase({
    builtIn: true,
    nodeLogic: { n2: sampleLogic() },
    nodeStatus: { n2: { nodeId: 'n2', status: 'confirmed', hasDraft: false }, n3: { nodeId: 'n3', status: 'unconfirmed', hasDraft: false } },
  });

function api(pc: ProcessCase) {
  return {
    get: vi.fn(() => of({ process: pc })),
    validate: vi.fn(() => of({ validation: okValidation() })),
    plan: vi.fn(() => of({ plan: samplePlan() })),
    deletePlan: vi.fn(() => of({ itemName: null, blockers: [], warnings: [] })),
    objectTypes: vi.fn(() => of({ types: [] })),
    records: vi.fn(() => of({ records: [], defaultRecord: null })),
    scoNow: vi.fn(() => of({ now: '2026-10-21 10:00:00' })),
    runs: vi.fn(() => of({ runs: [] })),
    update: vi.fn(() => of({ process: pc })),
    generate: vi.fn(),
  };
}

const q = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const disabledWithHint = (b: HTMLElement | null) => {
  expect(b).not.toBeNull();
  expect((b as HTMLButtonElement).disabled).toBe(true);
  expect(b!.getAttribute('data-tooltip')).toBe(BUILT_IN_HINT);
};

describe('the built-in sample: read-only', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('an intro example (a built-in with no SQL yet): the note says how to try it — duplicate, then Create', async () => {
    const pc = sampleCase({ builtIn: true, nodeLogic: {}, nodeStatus: {} });
    TestBed.configureTestingModule({ imports: [ProcessEditorComponent], providers: [{ provide: ProcessService, useValue: api(pc) }] });
    const fixture = TestBed.createComponent(ProcessEditorComponent);
    fixture.componentRef.setInput('caseId', '7');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const note = q(fixture.nativeElement as HTMLElement, 'built-in-note')!.textContent!.replace(/\s+/g, ' ');
    expect(note).toContain('Read-only example decision tree.');
    expect(note).toContain("duplicate it and click Create: the Workbench Bot works out each conditional node's SQL with you.");
    expect(note).not.toContain('deploy the process');
    expect(q(fixture.nativeElement as HTMLElement, 'built-in-duplicate')).not.toBeNull();
  });

  it('the editor: a note with Duplicate, a badge, and Save, Delete and the version picker greyed out with the hint', async () => {
    const pc = { ...builtIn(), versions: [{ rev: 1, deployedAt: '2026-10-20T10:00:00Z', poolSize: 2, current: true }], draftVersion: 1 };
    const a = api(pc);
    TestBed.configureTestingModule({ imports: [ProcessEditorComponent], providers: [{ provide: ProcessService, useValue: a }] });
    vi.spyOn(TestBed.inject(WorkbenchBridgeService), 'runAgentPrompt').mockImplementation(() => {});
    const fixture = TestBed.createComponent(ProcessEditorComponent);
    fixture.componentRef.setInput('caseId', '7');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    expect(q(el, 'built-in-note')!.textContent).toContain('Read-only SCO built-in sample.');
    // What you can do with it, in the page's terms: nodes, their business data, a sample analysis in Test.
    const note = q(el, 'built-in-note')!.textContent!.replace(/\s+/g, ' ');
    expect(note).toContain('Open any conditional node to see how it gets its business data, or deploy the process and run a sample issue analysis in the Test tab. To change it, duplicate it.');
    expect(note).not.toContain('decision');
    expect(q(el, 'built-in-badge')!.getAttribute('data-tooltip')).toBe(BUILT_IN_HINT);
    disabledWithHint(q(el, 'save'));
    disabledWithHint(q(el, 'delete'));
    expect((q(el, 'version-picker') as HTMLSelectElement).disabled).toBe(true);
    // Still available: deploy it, and duplicate it (from the toolbar or the note).
    expect((q(el, 'deploy') as HTMLButtonElement).disabled).toBe(false);
    expect((q(el, 'duplicate') as HTMLButtonElement).disabled).toBe(false);
    expect(q(el, 'duplicate')!.getAttribute('data-tooltip')).toBe('Duplicate it to make your own version to change');
    (q(el, 'built-in-duplicate') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(fixture.componentInstance.duplicateOpen()).toBe(true);
    // The canvas does not edit labels in place.
    expect(el.querySelector('app-tree-canvas')).not.toBeNull();
  });

  it('a process made by the user has none of it', async () => {
    const a = api(sampleCase());
    TestBed.configureTestingModule({ imports: [ProcessEditorComponent], providers: [{ provide: ProcessService, useValue: a }] });
    const fixture = TestBed.createComponent(ProcessEditorComponent);
    fixture.componentRef.setInput('caseId', '7');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(q(el, 'built-in-note')).toBeNull();
    expect(q(el, 'built-in-badge')).toBeNull();
    expect(q(el, 'delete')!.getAttribute('data-tooltip')).not.toBe(BUILT_IN_HINT);
    expect((q(el, 'delete') as HTMLButtonElement).disabled).toBe(false);
  });

  function inspector(pc: ProcessCase, sel: { kind: 'node' | 'edge'; id: string }) {
    TestBed.configureTestingModule({ imports: [NodeInspectorComponent], providers: [ProcessEditorStore, { provide: ProcessService, useValue: api(pc) }] });
    const store = TestBed.inject(ProcessEditorStore);
    store.applyCase(pc, 'replace');
    store.select(sel);
    const fixture = TestBed.createComponent(NodeInspectorComponent);
    fixture.detectChanges();
    return { el: fixture.nativeElement as HTMLElement, store };
  }

  it('a decision: structure, sentence, result variable and SQL edits are frozen; Test still runs', () => {
    const { el } = inspector(builtIn(), { kind: 'node', id: 'n2' });
    expect((q(el, 'node-kind') as HTMLSelectElement).disabled).toBe(true);
    disabledWithHint(q(el, 'delete-subtree'));
    expect((q(el, 'decision-text') as HTMLTextAreaElement).disabled).toBe(true);
    disabledWithHint(q(el, 'sql-edit-0'));
    disabledWithHint(q(el, 'sql-ai-0'));
    // Reading and testing are allowed on the built-in sample: the ⓘ and ▶ stay enabled.
    for (const id of ['sql-about', 'sql-run']) {
      expect((q(el, id) as HTMLButtonElement).disabled).toBe(false);
      expect(q(el, id)!.getAttribute('data-tooltip')).not.toBe(BUILT_IN_HINT);
    }
  });

  it('a Switch, a recommendation, a branch and the process settings are frozen too', () => {
    const sw = inspector(builtIn(), { kind: 'node', id: 'n3' });
    disabledWithHint(q(sw.el, 'add-branch'));
    TestBed.resetTestingModule();
    const leaf = inspector(builtIn(), { kind: 'node', id: 'n5' });
    expect((q(leaf.el, 'leaf-text') as HTMLInputElement).disabled).toBe(true);
    disabledWithHint(q(leaf.el, 'remove-branch'));
    TestBed.resetTestingModule();
    const edge = inspector(builtIn(), { kind: 'edge', id: 'n3-n5' });
    expect((q(edge.el, 'edge-label') as HTMLInputElement).disabled).toBe(true);
    expect((q(edge.el, 'edge-fallback') as HTMLInputElement).disabled).toBe(true);
    disabledWithHint(q(edge.el, 'remove-branch'));
    TestBed.resetTestingModule();
    const start = inspector(builtIn(), { kind: 'node', id: 'n1' });
    expect((q(start.el, 'settings-fields') as HTMLFieldSetElement).disabled).toBe(true);
  });

  it('the store refuses every edit (canvas, inspector, the assistant filling a field)', () => {
    const { store } = inspector(builtIn(), { kind: 'node', id: 'n2' });
    const before = store.draft();
    expect(store.edit((d) => setNodeText(d, 'n2', 'changed'))).toBe(BUILT_IN_HINT);
    store.patchSettings({ description: 'changed' });
    expect(store.draft()).toBe(before);
    expect(store.dirty()).toBe(false);
  });
});
