/**
 * The backend's own log (stdout / stderr, one line each): for internal troubleshooting,
 * not for the page. "2026-11-03T16:40:12.001Z [ai-context] refresh after sample-data: started".
 */
type Level = 'info' | 'warn' | 'error';

function line(level: Level, area: string, message: string): string {
  return `${new Date().toISOString()} ${level.toUpperCase()} [${area}] ${message}\n`;
}

export const log = {
  info(area: string, message: string): void {
    process.stdout.write(line('info', area, message));
  },
  warn(area: string, message: string): void {
    process.stderr.write(line('warn', area, message));
  },
  error(area: string, message: string): void {
    process.stderr.write(line('error', area, message));
  },
};
