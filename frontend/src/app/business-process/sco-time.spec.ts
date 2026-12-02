import { formatScoTime, scoOffsetMinutes } from './sco-time';
import { formatTime } from './process-state';

/** What the page shows for a clock reading (in this browser's format), given as UTC fields. */
const shown = (isoUtcFields: string) => new Date(isoUtcFields).toLocaleString(undefined, { timeZone: 'UTC' });

describe('times on the Business Processes page are SCO time', () => {
  afterEach(() => scoOffsetMinutes.set(null));

  it("SCO's own times (an issue's creation, a run's start) are shown as SCO wrote them, whatever the offset", () => {
    for (const offset of [null, 0, 60, -300]) {
      expect(formatScoTime('2026-11-04 15:14:45', offset)).toBe(shown('2026-11-04T15:14:45Z'));
      expect(formatScoTime('2026-11-04 15:14:45.694', offset)).toBe(shown('2026-11-04T15:14:45Z'));
    }
  });

  it("the Workbench's times (a version's deploy) are shown at SCO's offset: the same clock as SCO's own", () => {
    const deployed = '2026-11-04T15:14:12.000Z';
    expect(formatScoTime(deployed, 0)).toBe(shown('2026-11-04T15:14:12Z'));
    expect(formatScoTime(deployed, 60)).toBe(shown('2026-11-04T16:14:12Z'));
    expect(formatScoTime(deployed, -300)).toBe(shown('2026-11-04T10:14:12Z'));
    expect(formatScoTime('2026-11-04T16:14:12+01:00', 0)).toBe(shown('2026-11-04T15:14:12Z'));
    // A version deployed when an issue was created reads the same time as the issue.
    expect(formatScoTime(deployed, 0).slice(0, 10)).toBe(formatScoTime('2026-11-04 15:14:12', 0).slice(0, 10));
  });

  it("formatTime follows SCO's offset once the page has read it; before that, this browser's time", () => {
    const deployed = '2026-11-04T15:14:12.000Z';
    expect(formatTime(deployed)).toBe(new Date(deployed).toLocaleString());
    scoOffsetMinutes.set(0);
    expect(formatTime(deployed)).toBe(shown('2026-11-04T15:14:12Z'));
  });

  it('no time, or text that is not one', () => {
    expect(formatScoTime(null, 0)).toBe('—');
    expect(formatScoTime('', 0)).toBe('—');
    expect(formatScoTime('soon', 0)).toBe('soon');
  });
});
