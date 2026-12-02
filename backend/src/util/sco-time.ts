/**
 * SCO's clock. SCO writes its times as wall-clock strings in its own time zone
 * ("2026-11-04 15:14:45"), while the Workbench stores UTC instants. The Business
 * Processes page shows every time in SCO time, so it needs SCO's offset from UTC.
 */

/** "YYYY-MM-DD HH:MM:SS[.fff]", SCO's local time, as if it were UTC (ms); null when it is not one. */
export function scoWallMs(wall: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(wall.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0));
}

/**
 * SCO's offset from UTC in minutes (UTC+1 → 60), from its current wall time and this
 * host's clock at the same moment. Rounded to a quarter hour: every time zone is a
 * multiple of it, and it absorbs the query's latency and a small clock drift.
 */
export function scoOffsetMinutes(scoNow: string, hostNowMs: number): number | null {
  const wall = scoWallMs(scoNow);
  if (wall === null) return null;
  const minutes = (wall - hostNowMs) / 60_000;
  const rounded = Math.round(minutes / 15) * 15;
  // Real offsets run from UTC−12 to UTC+14; anything else is a broken clock, not a zone.
  return rounded >= -12 * 60 && rounded <= 14 * 60 ? rounded : null;
}
