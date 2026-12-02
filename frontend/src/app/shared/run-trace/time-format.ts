/**
 * Time helpers for the run trace. RunStep timestamps are SCO `%TimeStamp`s in UTC
 * ("2026-10-16 08:00:00", no zone), while `serverNow` is ISO; both are read as UTC
 * so elapsed times don't drift by the browser's offset.
 */

const SQL_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/** Epoch ms of a server timestamp, or null when it is missing or unreadable. */
export function parseServerTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const text = value.trim();
  const iso = SQL_TIMESTAMP.test(text) ? `${text.replace(' ', 'T')}Z` : text;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/** Milliseconds from `from` to `to`, never negative; null if either is unreadable. */
export function elapsedMs(from: string | null | undefined, to: string | null | undefined): number | null {
  const a = parseServerTime(from);
  const b = parseServerTime(to);
  if (a === null || b === null) return null;
  return Math.max(0, b - a);
}

/** "12 ms", "1.2 s", "38 s", "2 min 5 s". */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds} s`;
  // The two largest units, the smaller left out when 0: "3 min 12 s", "2 h 5 min", "1 day 3 h".
  const parts: [number, string][] = [
    [Math.floor(totalSeconds / 86_400), 'day'],
    [Math.floor(totalSeconds / 3600) % 24, 'h'],
    [Math.floor(totalSeconds / 60) % 60, 'min'],
    [totalSeconds % 60, 's'],
  ];
  const first = parts.findIndex(([n]) => n > 0);
  return parts
    .slice(first, first + 2)
    .filter(([n], i) => i === 0 || n > 0)
    .map(([n, unit]) => (unit === 'day' ? `${n} day${n === 1 ? '' : 's'}` : `${n} ${unit}`))
    .join(' ');
}

/** Local wall-clock "14:05" of a server timestamp, or '' when unreadable. */
export function formatClock(value: string | null | undefined): string {
  const ms = parseServerTime(value);
  if (ms === null) return '';
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}
