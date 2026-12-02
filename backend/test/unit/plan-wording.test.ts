/**
 * The deploy plan's wording for a new process: how many nodes, and of which kind — Start,
 * If, Switch, Workflow, Recommendation — in the canvas's order, leaving out kinds it has none of.
 */
import { describe, it, expect } from 'vitest';
import { describeChanges, newProcessSummary } from '../../src/process/deploy-planner.js';
import type { ProcessDefinition } from '../../src/process/process-definition.model.js';

type Kind = ProcessDefinition['nodes'][number]['kind'];
const withKinds = (...kinds: Kind[]) => ({ nodes: kinds.map((kind, i) => ({ id: `n${i + 1}`, kind, text: 'x' })) }) as unknown as ProcessDefinition;

describe('the plan of a new process', () => {
  it('says how many nodes of each kind, in the canvas order, whatever order they were drawn in', () => {
    const def = withKinds('start', 'leaf', 'if', 'switch', 'leaf', 'workflow', 'if', 'leaf', 'leaf', 'leaf');
    expect(newProcessSummary(def)).toBe('New process with 10 nodes: 1 Start node, 2 If nodes, 1 Switch node, 1 Workflow node and 5 Recommendations.');
    expect(describeChanges(def, {}, null)).toEqual([{ summary: newProcessSummary(def) }]);
  });

  it('leaves out kinds it has none of, and says one node / one kind in the singular', () => {
    expect(newProcessSummary(withKinds('start', 'leaf'))).toBe('New process with 2 nodes: 1 Start node and 1 Recommendation.');
    expect(newProcessSummary(withKinds('start'))).toBe('New process with 1 node: 1 Start node.');
    expect(newProcessSummary(withKinds('start', 'workflow', 'workflow', 'leaf', 'leaf', 'leaf'))).toBe(
      'New process with 6 nodes: 1 Start node, 2 Workflow nodes and 3 Recommendations.',
    );
  });

  it('no longer says "decision nodes"', () => {
    expect(newProcessSummary(withKinds('start', 'if', 'leaf', 'leaf'))).not.toMatch(/decision/i);
  });
});
