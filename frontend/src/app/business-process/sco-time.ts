/**
 * Every time on the Business Processes page is SCO time: what SCO itself writes (an issue's
 * creation, a run's start) and what the Workbench records (a version's deploy, when SQL was
 * generated). SCO's times arrive as its own wall-clock strings ("2026-11-04 15:14:45") and
 * are shown as written; the Workbench's are UTC instants, shown at SCO's offset from UTC,
 * which the page reads once from SCO (`/meta/sco-now`). Until then they show in this
 * browser's time.
 */
import { signal } from '@angular/core';

/** SCO's offset from UTC in minutes (UTC+1 → 60); null until read. */
export const scoOffsetMinutes = signal<number | null>(null);

/** An instant: ends with Z or an offset ("2026-11-04T15:14:12.345Z", "…+01:00"). */
const INSTANT = /(?:Z|[+-]\d{2}:?\d{2})$/i;
/** SCO's wall time: "YYYY-MM-DD HH:MM[:SS[.fff]]", no zone. */
const WALL = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/;

/** A date and time in this browser's format, for the clock reading given (as UTC fields). */
function show(utcFieldsMs: number): string {
  return new Date(utcFieldsMs).toLocaleString(undefined, { timeZone: 'UTC' });
}

/** A time from SCO or the Workbench, in SCO time; '—' for none, the text itself when it is not a time. */
export function formatScoTime(value: string | null | undefined, offset: number | null = scoOffsetMinutes()): string {
  if (!value) return '—';
  const text = value.trim();
  const wall = WALL.exec(text);
  if (wall && !INSTANT.test(text)) {
    // Already SCO's own clock: as written.
    const [, y, mo, d, h, mi, s] = wall;
    return show(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0)));
  }
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) return value;
  return offset === null ? new Date(ms).toLocaleString() : show(ms + offset * 60_000);
}
