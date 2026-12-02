import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import type { LiveAnalysis, RunStepDto } from '../../services/analysis.models';
import { AnalysisPoller, POLL_AWAITING_MS, POLL_SLOW_MS, POLL_STOP_AFTER_MS } from './analysis-poller';
import { liveOf } from './run-trace.fixtures';
import { stageViews, tracePath, workflowChoice } from './trace-path';
import { WorkflowTaskCardComponent } from './workflow-task-card';
import { MiniTreeComponent } from './mini-tree';
import { layoutMiniTree } from './mini-tree-layout';

const wf = (status: RunStepDto['status'], output: unknown = {}): RunStepDto => ({
  id: '5', nodeId: 'n3', kind: 'workflow', label: 'Approve expediting?', status, startedAt: '2026-11-02 20:14:14.000', endedAt: null, durationMs: null,
  input: { task: 'Approve expediting?', options: [{ key: 'A', text: 'Approve' }, { key: 'B', text: 'Reject' }] }, output,
});

describe('the trace of a run waiting for a person', () => {
  it('the stepper says "Needs your decision" where it would say Running', () => {
    const views = stageViews('awaiting');
    expect(views.map((v) => [v.label, v.state])).toEqual([
      ['Queued', 'done'], ['Dispatching', 'done'], ['Waiting', 'done'], ['Needs your decision', 'current'], ['Completed', 'pending'],
    ]);
  });

  it('the waiting node is where the run is, and a decided one shows the choice', () => {
    const def = {
      nodes: [{ id: 'n1', kind: 'start', text: '' }, { id: 'n3', kind: 'workflow', text: 'Approve?' }, { id: 'n5', kind: 'leaf', text: 'Go' }],
      edges: [{ id: 'e1', from: 'n1', to: 'n3', label: '', order: 0 }, { id: 'e4', from: 'n3', to: 'n5', label: 'Approve', order: 0 }],
    } as never;
    expect(tracePath(def, [wf('waiting')], false).current).toBe('n3');
    const decided = wf('done', { value: 'B', option: 'Reject', decidedBy: 'superuser' });
    expect(workflowChoice(decided)).toBe('B · Reject');
    expect(tracePath(def, [decided], true).results.get('n3')).toBe('B · Reject');
    // Who chose it, from the step SCO recorded.
    expect(tracePath(def, [decided], true).deciders.get('n3')).toBe('superuser');
    expect(tracePath(def, [wf('waiting')], false).deciders.size).toBe(0);
    expect(workflowChoice(wf('cancelled'))).toBeNull();
    expect(workflowChoice(wf('waiting'))).toBeNull();
  });
});

describe('polling a run that waits for a person', () => {
  it('keeps polling every 10 s past the 15-minute limit, then gives the rest of the run a full budget', () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const responses = new Subject<LiveAnalysis>();
      const timedOut = vi.fn();
      const fetches = vi.fn(() => responses.asObservable());
      const poller = new AnalysisPoller(fetches, { onLive: () => undefined, onError: () => undefined, onTerminal: () => undefined, onTimedOut: timedOut }, () => now);
      poller.start();
      const awaiting = liveOf({ stage: 'awaiting' });
      responses.next(awaiting);
      // While it waits: the next poll 5 s later, not before (a decision in the inbox shows soon).
      expect(POLL_AWAITING_MS).toBe(5_000);
      const before = fetches.mock.calls.length;
      vi.advanceTimersByTime(POLL_AWAITING_MS - 1);
      expect(fetches.mock.calls.length).toBe(before);
      vi.advanceTimersByTime(1);
      expect(fetches.mock.calls.length).toBe(before + 1);
      now += POLL_AWAITING_MS;
      responses.next(awaiting);
      // An hour of waiting: no timeout, a poll every 5 s.
      for (let i = 0; i < 720; i++) {
        now += POLL_AWAITING_MS;
        vi.advanceTimersByTime(POLL_AWAITING_MS);
        responses.next(awaiting);
      }
      expect(timedOut).not.toHaveBeenCalled();
      expect(fetches.mock.calls.length).toBeGreaterThan(700);
      // Decided: running again, with a fresh 15 minutes.
      responses.next(liveOf({ stage: 'running' }));
      now += POLL_STOP_AFTER_MS - 60_000;
      vi.advanceTimersByTime(POLL_SLOW_MS);
      responses.next(liveOf({ stage: 'running' }));
      expect(timedOut).not.toHaveBeenCalled();
      poller.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('MiniTreeComponent: the snapshot tree of a run', () => {
  const def = {
    nodes: [{ id: 'n1', kind: 'start', text: '' }, { id: 'n2', kind: 'if', text: 'Late?' }, { id: 'n3', kind: 'workflow', text: 'Approve?' }, { id: 'n5', kind: 'leaf', text: 'Go' }],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0 },
      { id: 'e2', from: 'n2', to: 'n3', label: 'Yes', order: 0 },
      { id: 'e4', from: 'n3', to: 'n5', label: 'Approve', order: 0 },
    ],
  } as never;
  function mount() {
    const decided = wf('done', { value: 'A', option: 'Approve', decidedBy: 'SuperUser' });
    const ifStep = { ...wf('done'), id: '4', nodeId: 'n2', kind: 'decision' as const, output: { value: 'yes' } } as RunStepDto;
    const fixture = TestBed.createComponent(MiniTreeComponent);
    fixture.componentRef.setInput('layout', layoutMiniTree(def));
    fixture.componentRef.setInput('path', tracePath(def, [ifStep, decided], true));
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  it("names every node outside it, as the design canvas does (a diamond's against its edge)", () => {
    const { el } = mount();
    const names = Array.from(el.querySelectorAll('[data-node]')).map((g) => [g.getAttribute('data-node'), g.querySelector('.mt-name')?.textContent, g.querySelector('.mt-name')?.getAttribute('text-anchor')]);
    expect(names).toEqual([
      ['n1', 'Node 1', 'start'],
      ['n2', 'Node 2', 'end'],
      ['n3', 'Node 3', 'start'],
      ['n5', 'Node 5', 'start'],
    ]);
    // Outside the box: above it.
    expect(Number(el.querySelector('[data-node="n1"] .mt-name')!.getAttribute('y'))).toBeLessThan(0);
  });

  it("a human decision's result says who chose it; an If's or a Switch's, what it output", () => {
    const { el, fixture } = mount();
    const hover = (g: Element) => {
      g.dispatchEvent(new MouseEvent('mouseenter', { clientX: 50, clientY: 50 }));
      fixture.detectChanges();
      return el.querySelector('[data-testid="mini-tree-hint"]')!.textContent!.trim();
    };
    expect(hover(el.querySelector('[data-node="n3"] .mt-hover')!)).toBe('SuperUser answered A · Approve');
    expect(hover(el.querySelector('[data-node="n2"] .mt-hover')!)).toBe('Node 2 output: yes');
  });
});

describe('WorkflowTaskCardComponent', () => {
  function mount(over: { busy?: boolean; error?: string | null } = {}) {
    const fixture = TestBed.createComponent(WorkflowTaskCardComponent);
    fixture.componentRef.setInput('task', { nodeId: 'n3', text: 'Approve expediting this shipment by air?', options: [{ key: 'A', text: 'Approve' }, { key: 'B', text: 'Reject' }], role: 'SCO Workbench Admin', taskId: '23', since: '2026-11-02 20:14:14.000' });
    fixture.componentRef.setInput('serverNow', '2026-11-02 20:16:14.000');
    fixture.componentRef.setInput('busy', over.busy ?? false);
    fixture.componentRef.setInput('error', over.error ?? null);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  it('the ⓘ in the header says who decides, as a card, with the workflow inbox linked to its docs', () => {
    const { el } = mount();
    const tip = el.querySelector('.wt-head [data-testid="workflow-task-help"]')!;
    expect(tip.querySelector('.ni-info')).not.toBeNull();
    expect(tip.getAttribute('tabindex')).toBe('0');
    const card = el.querySelector('[data-testid="workflow-task-help-text"]')!;
    expect(card.getAttribute('role')).toBe('tooltip');
    expect(card.querySelector('.ni-card__title')!.textContent).toBe('Who decides');
    expect(Array.from(card.querySelectorAll('li')).map((li) => li.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
      'The task goes to everyone in the SCO Workbench Admin role.',
      'The first person to choose an option decides it, here or in their workflow inbox.',
      'The run then continues down the option chosen.',
    ]);
    const link = card.querySelector('a')!;
    expect(link.textContent).toBe('workflow inbox');
    expect(link.getAttribute('href')).toBe('https://docs.intersystems.com/irislatest/csp/docbook/DocBook.UI.Page.cls?KEY=EGWF_overview#EGWF_overview_workflow_gui_end_users');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
  });

  it('shows the task, how long it has waited, and one button per option that emits its key', () => {
    const { fixture, el } = mount();
    expect(el.querySelector('[data-testid="workflow-task-text"]')!.textContent).toContain('Approve expediting');
    expect(el.textContent).toContain('Needs your decision · Node 3');
    expect(el.textContent).toContain('waiting 2 min');
    // Who decides is behind the ⓘ in the header, not a sentence under the options.
    expect(el.querySelector('.wt-note')).toBeNull();
    expect(el.querySelector('[data-testid="workflow-task-help-text"]')!.textContent).toContain('The task goes to everyone in the SCO Workbench Admin role.');
    const chosen: string[] = [];
    fixture.componentInstance.choose.subscribe((k) => chosen.push(k));
    (el.querySelector('[data-option="B"]') as HTMLButtonElement).click();
    expect(chosen).toEqual(['B']);
    expect(el.textContent).not.toMatch(/IRIS/);
  });

  it('while the choice is sent the options are disabled; a refusal is shown', () => {
    expect((mount({ busy: true }).el.querySelector('[data-option="A"]') as HTMLButtonElement).disabled).toBe(true);
    expect(mount({ error: 'SCO refused it' }).el.querySelector('[data-testid="workflow-task-error"]')!.textContent).toContain('SCO refused it');
  });
});
