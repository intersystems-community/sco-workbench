import { offPathText, orList } from './off-path';
import type { PreviewOffPath } from '../../services/process.models';

const off = (over: Partial<PreviewOffPath> = {}): PreviewOffPath => ({
  nodeId: 'n2',
  label: 'Shipment status',
  reason: 'branch',
  value: 'Delivered',
  edgeLabel: 'Delivered',
  to: 'n3',
  recommendation: 'Close the issue: the shipment has already been delivered.',
  skipped: ['n4', 'n8', 'n10', 'n15'],
  ...over,
});

describe('offPathText', () => {
  it('a run that ends at a recommendation: one headline and one sentence, without repeating the value', () => {
    const t = offPathText('n17', off());
    expect(t.headline).toBe('A real run on this record never reaches n17.');
    expect(t.detail).toBe(
      'It stops at n2 and ends at n3: "Close the issue: the shipment has already been delivered". ' +
        'It never works out n4, n8, n10 or n15; their values here were computed only for this check. ' +
        "Only n17's SQL was checked; to test it as a run would, use a record whose path reaches n17.",
    );
    // The decision values above it are listed under the box: the box does not say it again.
    expect(t.detail).not.toContain('Delivered)');
  });

  it('a branch to another decision, one skipped node', () => {
    const t = offPathText('n9', off({ nodeId: 'n8', label: 'Other overdue?', value: 'no', edgeLabel: 'No', to: 'n9x', recommendation: null, skipped: ['n10'] }));
    expect(t.detail).toMatch(/^It takes n8's "No" branch to n9x instead\. It never works out n10; its value here was computed only for this check\./);
  });

  it('undetermined, no matching branch, nothing skipped', () => {
    expect(offPathText('n4', off({ reason: 'undetermined', value: '', edgeLabel: null, to: null, recommendation: null, skipped: [] })).detail).toMatch(
      /^It stops at n2, which has no value here, and ends as undetermined\. Only n4's SQL/,
    );
    expect(offPathText('n4', off({ reason: 'nomatch', value: 'Lost', edgeLabel: null, to: null, recommendation: null, skipped: [] })).detail).toMatch(
      /^It stops at n2: no branch matches its value\./,
    );
  });

  it('an untested ancestor: "may not", not "never"', () => {
    const t = offPathText('n17', off({ reason: 'unconfirmed', value: '', edgeLabel: null, to: null, recommendation: null }));
    expect(t.headline).toBe('A real run on this record may not reach n17: n2 has no tested SQL yet.');
    expect(t.headline).not.toContain('never');
    expect(t.detail).toBe("Only n17's SQL was checked. Test n2 first, then test n17 again.");
  });

  it('lists ids in words', () => {
    expect([[], ['n4'], ['n4', 'n8'], ['n4', 'n8', 'n10']].map(orList)).toEqual(['', 'n4', 'n4 or n8', 'n4, n8 or n10']);
  });
});
