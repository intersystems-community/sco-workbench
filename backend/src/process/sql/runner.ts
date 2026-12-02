/**
 * Design-time SQL execution. Every preview, equivalence check and plan
 * re-prepare runs through SC.Workbench.BP.IssueContext's own `Execute` (via the
 * `PreviewJson` / `PrepareError` class methods over the Native SDK), so a preview
 * computes exactly what a run computes: the same ODBC select mode, the same
 * parameter binding, and SQL NULL read as "" — Atelier SQL renders a NULL number
 * as 0, which would show an Undetermined decision as a real value.
 */
import type { NativeClient } from '../../iris/native-client.js';
import { ISSUE_CONTEXT_CLASS } from '../system-classes.js';

export interface SqlRows {
  columns: string[];
  rows: Record<string, unknown>[];
  ms: number;
}

export type RunOutcome = ({ ok: true } & SqlRows) | { ok: false; error: string; ms: number };

export interface SqlRunner {
  /** Execute positional SQL with its arguments, returning at most `max` rows. Never throws for a SQL error. */
  run(sql: string, args: readonly string[], max: number): Promise<RunOutcome>;
  /** null when the SQL prepares, else the error text. */
  prepareError(sql: string): Promise<string | null>;
  /** SCO's local clock, as GETDATE() would read it ("YYYY-MM-DD HH:MM:SS"). */
  now(): Promise<string>;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * The live runner. When the system classes are not there at all, `install` is
 * called once and the call retried — the preview is often the first thing a new
 * SCO instance sees from the Workbench. A missing METHOD means an older version
 * is installed: that is never replaced here (`outdated` builds the error), since
 * an upgrade must pause the processes that use the classes.
 */
export class NativeSqlRunner implements SqlRunner {
  private installed = false;

  constructor(
    private readonly native: NativeClient,
    private readonly install: () => Promise<void>,
    private readonly outdated: (installed: number | null) => Error = () => new Error('The SCO Workbench system classes on SCO are out of date.'),
  ) {}

  private async call(method: string, ...args: unknown[]): Promise<unknown> {
    try {
      return this.native.callValue(ISSUE_CONTEXT_CLASS, method, ...args);
    } catch (err) {
      if (/METHOD DOES NOT EXIST/i.test(errorText(err))) throw this.outdated(null);
      if (this.installed || !/CLASS DOES NOT EXIST/i.test(errorText(err))) throw err;
      this.installed = true;
      await this.install();
      return this.native.callValue(ISSUE_CONTEXT_CLASS, method, ...args);
    }
  }

  async run(sql: string, args: readonly string[], max: number): Promise<RunOutcome> {
    const started = Date.now();
    const raw = await this.call('PreviewJson', sql, JSON.stringify(args), max);
    let parsed: { ok?: number; columns?: string[]; rows?: Record<string, unknown>[]; ms?: number; error?: string };
    try {
      parsed = JSON.parse(String(raw));
    } catch {
      return { ok: false, error: `SCO returned an unreadable preview result: ${String(raw).slice(0, 200)}`, ms: Date.now() - started };
    }
    if (parsed.ok !== 1) return { ok: false, error: parsed.error ?? 'The query failed.', ms: Date.now() - started };
    return { ok: true, columns: parsed.columns ?? [], rows: parsed.rows ?? [], ms: typeof parsed.ms === 'number' ? parsed.ms : Date.now() - started };
  }

  async prepareError(sql: string): Promise<string | null> {
    const raw = await this.call('PrepareError', sql);
    return raw === null || raw === undefined || raw === '' ? null : String(raw);
  }

  async now(): Promise<string> {
    const r = await this.run('SELECT GETDATE() AS now', [], 1);
    if (!r.ok || !r.rows[0]) throw new Error(r.ok ? 'SCO returned no time.' : r.error);
    return String(r.rows[0].now).slice(0, 19);
  }
}
