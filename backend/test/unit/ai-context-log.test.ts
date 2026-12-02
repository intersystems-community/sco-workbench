import { describe, it, expect, vi, afterEach } from 'vitest';
import { logRefreshRequest } from '../../src/ai-assistant/context-refresh.js';

describe('AI context refresh outcomes go to the backend log, never to the page', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a started or queued refresh is an info line', () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    logRefreshRequest('sample data Demo', { outcome: 'started' });
    logRefreshRequest('sample data Demo', { outcome: 'queued' });
    expect(out.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(/INFO \[ai-context\] refresh after sample data Demo: started\n$/),
      expect.stringMatching(/INFO \[ai-context\] refresh after sample data Demo: queued\n$/),
    ]);
  });

  it('without the SCO AI Assistant configured, the refresh is skipped, which is no warning', () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    logRefreshRequest('sample data Demo', { outcome: 'not-configured' });
    expect(String(out.mock.calls[0]![0])).toContain('skipped: the SCO AI Assistant is not configured');
    expect(err).not.toHaveBeenCalled();
  });

  it('an error or missing classes is a warning with the reason', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    logRefreshRequest('sample data Demo', { outcome: 'error', message: 'SCO is not reachable' });
    logRefreshRequest('sample data Demo', { outcome: 'not-installed', message: 'The Workbench AI system classes are not installed in SCO.' });
    expect(String(err.mock.calls[0]![0])).toMatch(/WARN \[ai-context\] refresh after sample data Demo: error \(SCO is not reachable\)/);
    expect(String(err.mock.calls[1]![0])).toContain('not-installed');
  });
});
