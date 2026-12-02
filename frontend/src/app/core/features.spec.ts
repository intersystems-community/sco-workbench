import { isWorkflowEnabled, setWorkflowEnabled } from './features';

describe('features from /config.json', () => {
  afterEach(() => setWorkflowEnabled(false));

  it('Human decision nodes are off by default, and on only for an explicit true', () => {
    expect(isWorkflowEnabled()).toBe(false);
    for (const v of [undefined, null, 'true', 1, '1', {}]) {
      setWorkflowEnabled(v);
      expect(isWorkflowEnabled(), String(v)).toBe(false);
    }
    setWorkflowEnabled(true);
    expect(isWorkflowEnabled()).toBe(true);
  });
});
