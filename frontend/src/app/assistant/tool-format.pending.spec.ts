import { pendingStepIndex } from './tool-format';
import type { UiItem } from './models';

const step = (name: string, toolId?: string, status: 'running' | 'done' = 'running'): UiItem => ({
  kind: 'step', ...(toolId ? { toolId } : {}), name, label: name, toolName: name, isSkill: false, input: {}, status, expanded: false,
});

describe('pendingStepIndex: a tool result lands on its own call', () => {
  it('two tools run in parallel: the result of the first one finished goes to that call, not to the latest one', () => {
    const items = [step('sco_ai_assistant_status', 'a'), step('sco_list_properties', 'b')];
    expect(pendingStepIndex(items, 'a')).toBe(0);
    expect(pendingStepIndex(items, 'b')).toBe(1);
  });

  it('without an id (an older backend), the most recent running step; nothing running, none', () => {
    expect(pendingStepIndex([step('x'), step('y')])).toBe(1);
    expect(pendingStepIndex([step('x', undefined, 'done')])).toBe(-1);
    // An id no step has: fall back to the most recent running one.
    expect(pendingStepIndex([step('x', 'a'), step('y', 'b')], 'zzz')).toBe(1);
  });
});
