import { stateBadge, nodeStatusBadge } from '../process-state';
import { noDataText, standInValues } from './no-data';

const nd = { boundType: 'MfgOrder', standIns: [{ marker: 'impacted_uid', value: 'WBEXAMPLE-MfgOrder' }, { marker: 'node_n3', value: '739101' }], note: '' };

describe('noDataText', () => {
  it('says what was checked and that the value is no answer', () => {
    const t = noDataText('n2', nd, 'no');
    expect(t.headline).toBe('Not previewed on data: MfgOrder has no records in Supply Chain Orchestrator yet.');
    expect(t.checked).toContain('prepares and runs in SCO, returns the right shape, and binds its parameters, on stand-in values');
    expect(t.notChecked).toBe('Whether it answers your question. With no records it gives "no" for any question, so that is not a result. Preview n2 on a real record once MfgOrder has records.');
    expect(noDataText('n4', nd, '').notChecked).toContain('it gives no value for any question');
  });

  it('collects the stand-in values to label them', () => {
    expect([...standInValues(nd)]).toEqual(['WBEXAMPLE-MfgOrder', '739101']);
    expect(standInValues(undefined).size).toBe(0);
  });
});


describe('nodeStatusBadge for a node confirmed without data', () => {
  it('reads "Tested · no data" until it is previewed on a real record', () => {
    expect(nodeStatusBadge({ nodeId: 'n2', status: 'confirmed', hasDraft: false, noData: true })).toEqual(expect.objectContaining({ label: 'Tested · no data', tone: 'warn' }));
    expect(nodeStatusBadge({ nodeId: 'n2', status: 'confirmed', hasDraft: false })!.label).toBe('Tested');
    // New SQL on a tested node reads "Edited", whatever the old test was: not "Tested" with a request to test it.
    expect(nodeStatusBadge({ nodeId: 'n2', status: 'confirmed', hasDraft: true, noData: true })).toEqual(
      expect.objectContaining({
        label: 'Edited',
        tone: 'warn',
        title: 'Its SQL was changed. Update tests it with the Workbench Bot and deploys it; to check it now, use ▶ Run SQL preview. Until then every analysis runs the SQL in use.',
      }),
    );
    expect(nodeStatusBadge({ nodeId: 'n2', status: 're-preview', hasDraft: false, noData: true, reason: 'records now' })!.label).toBe('Re-test');
  });

  it('every status tells, on hover, what it means and what to do', () => {
    const tip = (st: Parameters<typeof nodeStatusBadge>[0]) => nodeStatusBadge(st)!;
    expect(tip({ nodeId: 'n2', status: 'confirmed', hasDraft: false })).toEqual(expect.objectContaining({ label: 'Tested', title: 'Every analysis runs this frozen SQL.' }));
    expect(tip({ nodeId: 'n2', status: 'unconfirmed', hasDraft: false }).title).toBe('It has no tested SQL yet. Create / Update works out and tests its SQL with the Workbench Bot.');
    expect(tip({ nodeId: 'n2', status: 'unconfirmed', hasDraft: true })).toEqual(expect.objectContaining({ label: 'Not tested · draft', title: 'It has no tested SQL yet. New SQL is waiting: Update tests it with the Workbench Bot; to check it now, use ▶ Run SQL preview.' }));
    const fresh = tip({ nodeId: 'n2', status: 're-resolve', hasDraft: false, reason: 'Its wording, branches or impacted object type changed since it was tested.' });
    expect(fresh).toEqual(
      expect.objectContaining({ label: 'Needs new SQL', title: 'Its wording, branches or impacted object type changed since it was tested. Update or Apply feedback works out new SQL with the Workbench Bot.' }),
    );
    expect(tip({ nodeId: 'n2', status: 're-test', hasDraft: false, reason: 'A decision above it changed, or it moved.' }).title).toBe('A decision above it changed, or it moved. Update tests it again with the Workbench Bot; to check it now, use ▶ Run SQL preview.');
    expect(tip({ nodeId: 'n2', status: 're-confirm', hasDraft: false }).label).toBe('Re-test');
    expect(tip({ nodeId: 'n2', status: 'confirmed', hasDraft: false }).title).not.toContain('AI');
    // No hint asks for a Test button that no longer exists.
    for (const st of ['confirmed', 'unconfirmed', 're-resolve', 're-test', 're-preview', 're-confirm'] as const) {
      for (const hasDraft of [false, true]) expect(tip({ nodeId: 'n2', status: st, hasDraft }).title).not.toMatch(/press Test/i);
    }
  });
});

describe('stateBadge for a process never deployed', () => {
  const draft = { state: 'draft' as const, currentRev: null, lastError: null };

  it('every decision node tested (the built-in examples): Ready to Deploy, in the Data Integration colours', () => {
    expect(stateBadge({ ...draft, decisionCount: 3, unresolvedCount: 0 })).toEqual(
      expect.objectContaining({ label: 'Ready to Deploy', tone: 'ready', title: 'Every decision node is tested. Create deploys it to SCO.' }),
    );
  });

  it('a decision not tested yet, no decisions at all, or no counts: Draft', () => {
    expect(stateBadge({ ...draft, decisionCount: 3, unresolvedCount: 1 }).label).toBe('Draft');
    expect(stateBadge({ ...draft, decisionCount: 0, unresolvedCount: 0 }).label).toBe('Draft');
    expect(stateBadge(draft).label).toBe('Draft');
  });
});
