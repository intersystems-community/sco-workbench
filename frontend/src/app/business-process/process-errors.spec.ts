import { errorMessage } from './process-errors';

describe('errorMessage names nodes as the page does', () => {
  it('a backend message about n2 reads node 2 (Node 2 at the start of a sentence)', () => {
    expect(errorMessage({ error: { error: "n2's frozen SQL no longer prepares in SCO." } }, 'x')).toBe("Node 2's frozen SQL no longer prepares in SCO.");
    expect(errorMessage({ error: 'Test n3 first, then n4.' }, 'x')).toBe('Test node 3 first, then node 4.');
    expect(errorMessage(null, 'Could not save the process.')).toBe('Could not save the process.');
  });
});
