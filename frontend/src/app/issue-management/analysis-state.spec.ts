import { liveOf } from '../shared/run-trace/run-trace.fixtures';
import { issueOf, processOf } from './analysis.fixtures';
import {
  analysisCardVisible,
  cardMode,
  closeCommentError,
  closePrefill,
  defaultProcess,
  runOptions,
  detailSections,
  readLatestAnalysis,
  stageFromStatus,
} from './analysis-state';

describe('close comment rules', () => {
  it('rejects an empty or whitespace-only comment', () => {
    expect(closeCommentError('')).toMatch(/Enter a comment/);
    expect(closeCommentError('   \n ')).toMatch(/Enter a comment/);
  });

  it('accepts exactly 512 characters and rejects 513', () => {
    expect(closeCommentError('x'.repeat(512))).toBeNull();
    expect(closeCommentError('x'.repeat(513))).toBe('The comment is 513 characters; SCO allows at most 512.');
  });

  it('prefills "Accepted recommendation: …" and never exceeds the cap', () => {
    expect(closePrefill('Escalate to carrier')).toBe('Accepted recommendation: Escalate to carrier');
    expect(closePrefill('  ')).toBe('');
    expect(closePrefill(null)).toBe('');
    expect(closePrefill('y'.repeat(600)).length).toBe(512);
  });
});

describe('readLatestAnalysis', () => {
  it('reads SCO`s loosely typed fields, numbers as text and runSequence as a number', () => {
    const a = readLatestAnalysis(issueOf({
      latestAnalysis: { status: 'completed', recommendation: 'Accept', runSequence: '3', processName: '', extra: {} },
    }));
    expect(a).toEqual({
      status: 'completed', recommendation: 'Accept', statusMessage: null, supportingData: null,
      processName: null, runSequence: 3,
    });
  });

  it('returns null for no analysis, and ignores a non-numeric runSequence', () => {
    expect(readLatestAnalysis(issueOf())).toBeNull();
    expect(readLatestAnalysis(issueOf({ latestAnalysis: { runSequence: 'abc' } }))?.runSequence).toBeNull();
  });
});

describe('stageFromStatus / cardMode', () => {
  it.each([
    [null, 'none'], ['created', 'queued'], ['in progress', 'dispatching'], ['Running Custom BP', 'running'],
    ['running sam', 'running'], ['completed', 'completed'], ['failed', 'failed'], ['something new', 'completed'],
  ] as const)('%s → %s', (status, stage) => {
    expect(stageFromStatus(status)).toBe(stage);
  });

  it('a closed issue is read-only whatever the analysis says', () => {
    const issue = issueOf({ status: 'Closed', latestAnalysis: { status: 'running custom bp' } });
    expect(cardMode(issue, liveOf())).toBe('closed');
  });

  it('the live stage wins over SCO`s cached status', () => {
    const issue = issueOf({ latestAnalysis: { status: 'created' } });
    expect(cardMode(issue, null)).toBe('live');
    expect(cardMode(issue, liveOf({ stage: 'completed', terminal: true }))).toBe('completed');
    expect(cardMode(issueOf(), null)).toBe('none');
    expect(cardMode(issueOf(), liveOf({ stage: 'failed', terminal: true }))).toBe('failed');
  });
});

describe('defaultProcess — Run analysis default selection', () => {
  const list = [processOf('A'), processOf('B')];

  it('prefers issue.processName when it is one of the deployed processes', () => {
    expect(defaultProcess(issueOf({ processName: 'B' }), list)).toBe('B');
  });

  it('falls back to the latest analysis`s process, then to the first in the list', () => {
    expect(defaultProcess(issueOf({ latestAnalysis: { processName: 'B' } }), list)).toBe('B');
    expect(defaultProcess(issueOf(), list)).toBe('A');
    expect(defaultProcess(issueOf(), [])).toBe('');
  });

  it('an issue whose own process was built elsewhere re-runs with that process, not silently with one of ours', () => {
    expect(defaultProcess(issueOf({ processName: 'MyCustomBP' }), list)).toBe('MyCustomBP');
    expect(defaultProcess(issueOf({ latestAnalysis: { processName: 'MyCustomBP' } }), [])).toBe('MyCustomBP');
  });
});

describe('runOptions — what Run analysis offers', () => {
  const list = [processOf('A')];
  it('the issue\'s own process built elsewhere comes first and says so; ours follow', () => {
    expect(runOptions(issueOf({ processName: 'MyCustomBP' }), list).map((o) => [o.itemName, o.external])).toEqual([
      ['MyCustomBP', true],
      ['A', false],
    ]);
    expect(runOptions(issueOf({ processName: 'MyCustomBP' }), list)[0]!.label).toBe('MyCustomBP (not built in SCO Workbench)');
  });
  it('an issue on one of ours, or on none, lists only ours', () => {
    expect(runOptions(issueOf({ processName: 'A' }), list).map((o) => o.itemName)).toEqual(['A']);
    expect(runOptions(issueOf(), list).map((o) => o.itemName)).toEqual(['A']);
  });
});

describe('which sections the issue detail shows', () => {
  it('replaces "What now?" with the card only when a Workbench process exists', () => {
    expect(detailSections(issueOf(), false, [processOf('A')])).toMatchObject({ card: true, whatNow: false });
    expect(detailSections(issueOf(), false, [])).toMatchObject({ card: false, whatNow: true });
  });

  it('waits for the process lookup before offering either', () => {
    expect(detailSections(issueOf(), false, null)).toMatchObject({ card: false, whatNow: false });
    expect(detailSections(issueOf(), true, [processOf('A')])).toMatchObject({ card: false, whatNow: false });
  });

  it('shows the card for any analysis, even one by a non-Workbench process', () => {
    expect(analysisCardVisible(issueOf({ latestAnalysis: { status: 'completed' } }), [])).toBe(true);
  });

  it('a closed issue without an analysis gets no card; with one, the card carries the note', () => {
    const closed = issueOf({ status: 'Closed', resolutionNote: 'done' });
    expect(detailSections(closed, false, [processOf('A')])).toEqual({ card: false, whatNow: true, resolution: true });
    const analysed = { ...closed, latestAnalysis: { status: 'completed' } };
    expect(detailSections(analysed, false, [])).toEqual({ card: true, whatNow: false, resolution: false });
  });

  it('keeps the existing tile hidden when the issue has DETAILS', () => {
    expect(detailSections(issueOf({ issueData: 'x' }), false, [])).toMatchObject({ whatNow: false });
  });
});
