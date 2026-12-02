import { TestBed, type ComponentFixture } from '@angular/core/testing';
import type { LiveAnalysis, ProcessDefinition } from '../../services/analysis.models';
import { RunTraceComponent } from './run-trace';
import { liveOf, sampleDefinition, step } from './run-trace.fixtures';

function render(live: LiveAnalysis, definition: ProcessDefinition | null = null): ComponentFixture<RunTraceComponent> {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ imports: [RunTraceComponent] });
  const fixture = TestBed.createComponent(RunTraceComponent);
  fixture.componentRef.setInput('live', live);
  fixture.componentRef.setInput('definition', definition);
  fixture.detectChanges();
  return fixture;
}

const el = (f: ComponentFixture<RunTraceComponent>) => f.nativeElement as HTMLElement;
const stageState = (f: ComponentFixture<RunTraceComponent>, id: string) =>
  [...el(f).querySelector(`[data-stage="${id}"]`)!.classList].find((c) => c.startsWith('rt-stage--'));

describe('RunTraceComponent', () => {
  it.each([
    ['queued', 'queued', 'rt-stage--current'],
    ['dispatching', 'queued', 'rt-stage--done'],
    ['waiting', 'waiting', 'rt-stage--current'],
    ['running', 'running', 'rt-stage--current'],
    ['completed', 'completed', 'rt-stage--done'],
    ['failed', 'failed', 'rt-stage--failed'],
  ] as const)('stage %s renders %s as %s', (stage, id, cls) => {
    const f = render(liveOf({ stage, terminal: stage === 'completed' || stage === 'failed' }));
    expect(stageState(f, id)).toBe(cls);
  });

  it('marks the current stage for assistive tech', () => {
    const f = render(liveOf({ stage: 'dispatching' }));
    expect(el(f).querySelector('[aria-current="step"]')?.getAttribute('data-stage')).toBe('dispatching');
  });

  it('with no definition (non-Workbench BP) shows stages only — no tree, no timeline', () => {
    const f = render(
      liveOf({ stage: 'completed', terminal: true, revision: null, steps: [], headline: 'Completed' }),
      null,
    );
    expect(el(f).querySelector('app-run-trace-tree')).toBeNull();
    expect(el(f).querySelector('.rt-steps')).toBeNull();
    expect(el(f).querySelector('.rt-note')?.textContent).toContain('was not built in SCO Workbench');
    expect(el(f).textContent).not.toMatch(/IRIS/);
  });

  it('a process built elsewhere: while running, only its stage; once finished, what SCO recorded', () => {
    const a = liveOf().analysis!;
    const running = render(liveOf({ stage: 'running', terminal: false, revision: null, steps: [], builtByWorkbench: false, analysis: { ...a, processName: 'MyCustomBP' } }), null);
    expect(el(running).querySelector('[data-testid="external-run-note"]')!.textContent).toContain("MyCustomBP was not built in SCO Workbench, so its steps can't be shown while it runs");
    expect(el(running).querySelector('[data-testid="external-data"]')).toBeNull();
    const done = render(
      liveOf({
        stage: 'completed', terminal: true, revision: null, steps: [], builtByWorkbench: false,
        analysis: { ...a, processName: 'MyCustomBP', status: 'completed', statusMessage: 'Workflow approved', supportingData: '{"route":"dock B"}' },
      }),
      null,
    );
    expect(el(done).querySelector('[data-testid="external-run-note"]')!.textContent).toContain('here is what SCO recorded');
    expect(el(done).querySelector('[data-testid="external-status"]')!.textContent).toBe('Workflow approved');
    expect(el(done).querySelector('[data-testid="external-data"]')!.textContent).toBe('{"route":"dock B"}');
  });

  it('a Workbench run that failed before its first step still counts as ours (no "not built" note)', () => {
    const f = render(liveOf({ stage: 'failed', terminal: true, steps: [], builtByWorkbench: true }), null);
    expect(el(f).querySelector('[data-testid="external-run-note"]')).toBeNull();
  });

  it('with no definition but steps (revision still loading) still lists the steps', () => {
    const f = render(liveOf({ steps: [step({ nodeId: 'load', kind: 'system', label: 'Load issue and analysis' })] }));
    expect(el(f).querySelector('app-run-trace-tree')).toBeNull();
    expect(el(f).querySelectorAll('.rt-step')).toHaveLength(1);
  });

  it('draws the mini tree: visited nodes filled, the running node pulsing with its elapsed time', () => {
    const live = liveOf({
      steps: [
        step({ nodeId: 'load', kind: 'system' }),
        step({ nodeId: 'n2', output: { value: 'yes' } }),
        step({ nodeId: 'n3', status: 'running', startedAt: '2026-10-16 08:00:00', output: null }),
      ],
      serverNow: '2026-10-16T08:00:12Z',
    });
    const f = render(live, sampleDefinition());
    const node = (id: string) => el(f).querySelector(`[data-node="${id}"]`)!.getAttribute('class') ?? '';
    expect(node('n1')).toContain('mt-node--visited');
    expect(node('n2')).toContain('mt-node--visited');
    expect(node('n3')).toContain('mt-node--current');
    expect(node('n4')).not.toContain('mt-node--visited');
    expect(el(f).querySelector('.mt-elapsed')?.textContent?.trim()).toBe('12 s');

    const edge = (id: string) => el(f).querySelector(`[data-edge="${id}"]`)!.getAttribute('class') ?? '';
    expect(edge('e1')).toContain('mt-edge--taken');
    expect(edge('e2')).toContain('mt-edge--taken');
    expect(edge('e3')).not.toContain('mt-edge--taken');
    // The running row is timed live, not with its (empty) duration.
    expect(el(f).querySelector('[data-step="n3"] .rt-step-dur')?.textContent?.trim()).toBe('12 s');
  });

  it('hovering a node or a branch label of the mini tree shows its full text at once (no slow native <title>)', () => {
    const f = render(liveOf({ steps: [step({ nodeId: 'n2', output: { value: 'yes' } })] }), sampleDefinition());
    const root = el(f);
    expect(root.querySelector('title')).toBeNull();
    const hover = (target: Element, type: string) => {
      target.dispatchEvent(new MouseEvent(type, { clientX: 100, clientY: 100 }));
      f.detectChanges();
    };
    const node = root.querySelector('[data-node="n2"]')!;
    hover(node, 'mouseenter');
    const hint = root.querySelector<HTMLElement>('[data-testid="mini-tree-hint"]')!;
    expect(hint.getAttribute('role')).toBe('tooltip');
    // Just the node's text: its name is on its label already.
    expect(hint.textContent).toBe('More shipments coming today?');
    expect(hint.style.left).toBe('112px');
    expect(hint.style.top).toBe('116px');
    hover(node, 'mouseleave');
    expect(root.querySelector('[data-testid="mini-tree-hint"]')).toBeNull();
    // A branch label: the whole label, not its shortened chip.
    const chip = root.querySelector('[data-edge] .mt-hover')!;
    hover(chip, 'mouseenter');
    expect(root.querySelector('[data-testid="mini-tree-hint"]')!.textContent!.length).toBeGreaterThan(0);
    hover(chip, 'mouseleave');
    expect(root.querySelector('[data-testid="mini-tree-hint"]')).toBeNull();
  });

  it('shows each decision`s value and the answer it took on the timeline', () => {
    const f = render(
      liveOf({
        stage: 'completed',
        terminal: true,
        steps: [step({ nodeId: 'n2', output: { value: 'yes' } }), step({ nodeId: 'n3', output: { value: 'Late' } }),
          step({ nodeId: 'n5', kind: 'leaf' })],
      }),
      sampleDefinition(),
    );
    const row = el(f).querySelector('[data-step="n2"]')!;
    expect(row.querySelector('.rt-step-value')?.textContent?.trim()).toBe('yes');
    expect(row.querySelector('.rt-step-answer')?.textContent?.trim()).toBe('→ Yes');
    expect(el(f).querySelector('[data-step="n5"] .rt-step-value')).toBeNull(); // leaves have no value
  });

  it('expands a step into its drawer (SQL, parameters, evidence) and collapses it again', () => {
    const f = render(
      liveOf({
        stage: 'completed',
        terminal: true,
        steps: [
          step({
            nodeId: 'n2',
            durationMs: 38,
            input: { sql: 'SELECT 1 WHERE uid = ?', params: [{ source: 'impacted.uid', value: 'SS-2077' }] },
            output: { value: 'yes', evidence: [{ uid: 'SS-2081' }] },
          }),
        ],
      }),
      sampleDefinition(),
    );
    const btn = el(f).querySelector<HTMLButtonElement>('[data-step="n2"] .rt-step-row')!;
    expect(el(f).querySelector('app-run-step-drawer')).toBeNull();

    btn.click();
    f.detectChanges();
    const drawer = el(f).querySelector('app-run-step-drawer')!;
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    expect(drawer.querySelector('.sd-sql')?.textContent).toContain('SELECT 1 WHERE uid = ?');
    expect(drawer.querySelector('.sd-params')?.textContent).toContain('SS-2077');
    expect(drawer.querySelector('.sd-evidence')?.textContent).toContain('SS-2081');
    expect(drawer.textContent).toContain('38 ms');

    btn.click();
    f.detectChanges();
    expect(el(f).querySelector('app-run-step-drawer')).toBeNull();
  });

  it('a failed run: the cut-short step reads "stopped" and shows the error in its drawer', () => {
    const f = render(
      liveOf({
        stage: 'failed',
        terminal: true,
        headline: 'n2: query failed: Field X not found',
        steps: [
          step({ nodeId: 'n2', status: 'running', output: null }),
          step({ nodeId: 'error', kind: 'error', status: 'failed', label: 'Analysis failed',
            output: { error: 'n2: query failed: Field X not found' } }),
        ],
      }),
      sampleDefinition(),
    );
    expect(el(f).querySelector('.rt-headline--failed')).not.toBeNull();
    expect(el(f).querySelector('[data-step="n2"] .rt-step-status')?.textContent?.trim()).toBe('stopped');
    expect(el(f).querySelector('[data-step="n2"]')!.className).toContain('rt-step--failed');
    expect(el(f).querySelector('[data-node="n2"]')!.getAttribute('class')).toContain('mt-node--failed');

    el(f).querySelector<HTMLButtonElement>('[data-step="error"] .rt-step-row')!.click();
    f.detectChanges();
    expect(el(f).querySelector('.sd-error')?.textContent).toContain('Field X not found');
  });
});
