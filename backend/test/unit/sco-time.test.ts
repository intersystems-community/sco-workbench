/** SCO's offset from UTC, worked out from its wall time and the host's clock (util/sco-time.ts). */
import { describe, it, expect } from 'vitest';
import { scoOffsetMinutes, scoWallMs } from '../../src/util/sco-time.js';

const at = (iso: string) => Date.parse(iso);

describe("SCO's clock", () => {
  it('reads SCO wall time as written, with or without seconds or fractions', () => {
    expect(scoWallMs('2026-11-04 15:14:45')).toBe(at('2026-11-04T15:14:45Z'));
    expect(scoWallMs('2026-11-04 15:14:45.694')).toBe(at('2026-11-04T15:14:45Z'));
    expect(scoWallMs('2026-11-04 15:14')).toBe(at('2026-11-04T15:14:00Z'));
    expect(scoWallMs('not a time')).toBeNull();
  });

  it('SCO on UTC, ahead of it, behind it, on a half hour — despite a few seconds of latency', () => {
    expect(scoOffsetMinutes('2026-11-04 15:14:45', at('2026-11-04T15:14:41Z'))).toBe(0);
    expect(scoOffsetMinutes('2026-11-04 16:14:45', at('2026-11-04T15:14:47Z'))).toBe(60);
    expect(scoOffsetMinutes('2026-11-04 10:14:45', at('2026-11-04T15:14:45Z'))).toBe(-300);
    expect(scoOffsetMinutes('2026-11-04 20:44:45', at('2026-11-04T15:14:45Z'))).toBe(330);
  });

  it('a clock that is not a time zone (or not a time) gives no offset', () => {
    expect(scoOffsetMinutes('2026-11-06 15:14:45', at('2026-11-04T15:14:45Z'))).toBeNull();
    expect(scoOffsetMinutes('', Date.now())).toBeNull();
  });
});
