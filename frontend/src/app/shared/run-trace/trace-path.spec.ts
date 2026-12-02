import type { ProcessDefinition } from '../../services/analysis.models';
import { sampleDefinition, step } from './run-trace.fixtures';
import { stageViews, stepNodeId, takenEdges, tracePath } from './trace-path';

describe('tracePath — taken-edge derivation from steps alone', () => {
  it('highlights the incoming edge of every visited node, start included', () => {
    const steps = [
      step({ nodeId: 'load', kind: 'system' }),
      step({ nodeId: 'n2', output: { value: 'yes' } }),
      step({ nodeId: 'n3', output: { value: 'Late' } }),
      step({ nodeId: 'n5', kind: 'leaf' }),
      step({ nodeId: 'finalise', kind: 'system' }),
    ];
    const p = tracePath(sampleDefinition(), steps, true);
    expect([...p.takenEdges].sort()).toEqual(['e1', 'e2', 'e4']);
    expect([...p.visited].sort()).toEqual(['n1', 'n2', 'n3', 'n5']);
    expect(p.results.get('n2')).toBe('yes');
    expect(p.results.get('n3')).toBe('Late');
    expect(p.current).toBeNull();
  });

  it('marks the running node current while live, and highlights only the path so far', () => {
    const steps = [
      step({ nodeId: 'load', kind: 'system' }),
      step({ nodeId: 'n2', output: { value: 'no' } }),
      step({ nodeId: 'n4', kind: 'leaf', status: 'running', output: null }),
    ];
    const p = tracePath(sampleDefinition(), steps, false);
    expect(p.current).toBe('n4');
    expect([...p.takenEdges].sort()).toEqual(['e1', 'e3']);
    expect(p.takenEdges.has('e2')).toBe(false);
  });

  it('turns a step left "running" by a failed run into the failed node, not a current one', () => {
    const steps = [
      step({ nodeId: 'n2', status: 'running', output: null }),
      step({ nodeId: 'error', kind: 'error', status: 'failed', output: { error: 'n2: query failed' } }),
    ];
    const p = tracePath(sampleDefinition(), steps, true);
    expect(p.current).toBeNull();
    expect(p.failed).toBe('n2');
    expect(p.results.has('n2')).toBe(false);
  });

  it('reads an "undetermined:n3" outcome as n3 being undetermined, with no edge out of it', () => {
    const steps = [
      step({ nodeId: 'n2', output: { value: 'yes' } }),
      step({ nodeId: 'n3', status: 'undetermined', output: { value: '' } }),
      step({ nodeId: 'undetermined:n3', kind: 'outcome' }),
    ];
    const p = tracePath(sampleDefinition(), steps, true);
    expect(p.undetermined.has('n3')).toBe(true);
    expect(p.takenEdges.has('e4')).toBe(false);
    expect(p.takenEdges.has('e5')).toBe(false);
    expect(p.results.get('n3')).toBe('(undetermined)');
  });

  it('ignores steps whose node is not in the revision (e.g. a trace from another rev)', () => {
    const steps = [step({ nodeId: 'n99' }), step({ nodeId: 'n2', output: { value: 'yes' } })];
    const p = tracePath(sampleDefinition(), steps, true);
    expect(p.visited.has('n99')).toBe(false);
    expect([...p.takenEdges]).toEqual(['e1']);
  });

  it('returns an empty path with no definition (non-Workbench BP) or no steps', () => {
    expect(tracePath(null, [step({ nodeId: 'n2' })], true).visited.size).toBe(0);
    expect(tracePath(sampleDefinition(), [], false).takenEdges.size).toBe(0);
  });

  it('with several incoming edges (invalid tree) prefers the one from the previous node', () => {
    const def = sampleDefinition();
    const dag: ProcessDefinition = {
      ...def,
      edges: [...def.edges, { id: 'e9', from: 'n4', to: 'n5', label: 'x', order: 0 }],
    };
    expect([...takenEdges(dag, ['n1', 'n2', 'n3', 'n5'])].sort()).toEqual(['e1', 'e2', 'e4']);
    // Neither parent visited: nothing is claimed as taken.
    expect([...takenEdges(dag, ['n5'])]).toEqual([]);
  });

  it('strips outcome prefixes from node ids', () => {
    expect(stepNodeId({ nodeId: 'nomatch:n3' })).toBe('n3');
    expect(stepNodeId({ nodeId: 'n3' })).toBe('n3');
  });
});

describe('stageViews — the stage stepper per stage', () => {
  const states = (stage: Parameters<typeof stageViews>[0]) => stageViews(stage).map((s) => `${s.id}:${s.state}`);

  it('none: everything pending', () => {
    expect(states('none').every((s) => s.endsWith(':pending'))).toBe(true);
  });

  it('queued: first stage current, the rest pending', () => {
    expect(states('queued')).toEqual([
      'queued:current', 'dispatching:pending', 'waiting:pending', 'running:pending', 'completed:pending',
    ]);
  });

  it('dispatching / waiting / running: earlier stages done', () => {
    expect(states('dispatching').slice(0, 2)).toEqual(['queued:done', 'dispatching:current']);
    expect(states('waiting')[2]).toBe('waiting:current');
    expect(states('running')).toEqual([
      'queued:done', 'dispatching:done', 'waiting:done', 'running:current', 'completed:pending',
    ]);
  });

  it('completed: every stage done', () => {
    expect(states('completed').every((s) => s.endsWith(':done'))).toBe(true);
  });

  it('failed: replaces Completed with a failed final stage', () => {
    const views = stageViews('failed');
    expect(views[views.length - 1]).toEqual({ id: 'failed', label: 'Failed', state: 'failed' });
    expect(views.some((v) => v.id === 'completed')).toBe(false);
  });
});
