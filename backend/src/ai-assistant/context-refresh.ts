/**
 * The backend's side of the automatic SCO AI context refresh (design §14.3). The
 * refresh itself runs inside SCO (SC.Workbench.AI.ContextRefresh, a background job
 * and an every-minute watcher task); the backend only files requests — after a
 * sample-data load — and makes sure the watcher task exists.
 *
 * Both calls are best-effort: a missing system class or an unreachable SCO must
 * never fail the operation that triggered them.
 */
import type { NativeClient } from '../iris/native-client.js';
import { REFRESH_CLASS } from '../process/system-classes-ai.js';
import { log } from '../util/log.js';

/** What a refresh request led to. */
export type RefreshRequestOutcome =
  /** A background refresh started at once. */
  | 'started'
  /** A refresh is running; this request is covered by its single follow-up. */
  | 'queued'
  /** SCO has no enabled AI credentials: the request was logged, nothing runs. */
  | 'not-configured'
  /** The Workbench AI system classes are not installed in SCO yet. */
  | 'not-installed'
  /** SCO could not be asked, or answered something unexpected. */
  | 'error';

export interface RefreshRequestResult {
  outcome: RefreshRequestOutcome;
  message?: string;
}

const KNOWN_OUTCOMES: ReadonlySet<string> = new Set(['started', 'queued', 'not-configured']);
const MAX_TRIGGER = 64;
const MAX_DETAIL = 1000;

/** True for the Native SDK's renderings of a true %Boolean (1n, 1, "1", true). */
export function isTruthyIris(v: unknown): boolean {
  return v === true || v === 1 || v === 1n || v === '1';
}

/** Is a class compiled in the SCO namespace? Throws only when SCO cannot be reached. */
export function classExists(native: NativeClient, className: string): boolean {
  return isTruthyIris(native.callValue('%Dictionary.CompiledClass', '%ExistsId', className));
}

/**
 * File an AI context refresh request in SCO. Never throws: every failure is
 * reported as an outcome, so the caller (a load that already succeeded) can
 * ignore it.
 */
export async function requestContextRefresh(
  native: NativeClient,
  trigger: string,
  detail: string,
): Promise<RefreshRequestResult> {
  try {
    if (!classExists(native, REFRESH_CLASS)) {
      return { outcome: 'not-installed', message: 'The Workbench AI system classes are not installed in SCO.' };
    }
    const raw = String(
      native.callValue(
        REFRESH_CLASS,
        'Request',
        trigger.trim().slice(0, MAX_TRIGGER) || 'unknown',
        detail.slice(0, MAX_DETAIL),
      ),
    );
    if (KNOWN_OUTCOMES.has(raw)) return { outcome: raw as RefreshRequestOutcome };
    return { outcome: 'error', message: `SCO answered "${raw.slice(0, 80)}" to the refresh request.` };
  } catch (err) {
    return { outcome: 'error', message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Record what a refresh request led to in the backend log (never on the page: the
 * refresh is a background chore). Without SCO AI credentials SCO runs nothing; the
 * embedding model the refresh needs comes with them.
 */
export function logRefreshRequest(trigger: string, r: RefreshRequestResult): void {
  const text = `refresh after ${trigger}: ${r.outcome}${r.message ? ` (${r.message})` : ''}`;
  if (r.outcome === 'error' || r.outcome === 'not-installed') log.warn('ai-context', text);
  else if (r.outcome === 'not-configured') log.info('ai-context', `refresh after ${trigger} skipped: the SCO AI Assistant is not configured`);
  else log.info('ai-context', text);
}

export interface EnsureTaskResult {
  ok: boolean;
  taskId?: string;
  created?: boolean;
  name?: string;
  suspended?: boolean;
  error?: string;
}

/**
 * Create or update the every-minute watcher task (`{ns}_WorkbenchAIContextRefresh`)
 * in the SCO namespace. It runs as the Workbench's SCO user; an admin's Suspended
 * setting is kept. Called by ensureSystemClasses() after the AI classes compile.
 * Never throws: a failure comes back as `{ ok: false, error }`.
 */
export async function ensureRefreshTask(native: NativeClient): Promise<EnsureTaskResult> {
  try {
    if (!classExists(native, REFRESH_CLASS)) {
      return { ok: false, error: 'The Workbench AI system classes are not installed in SCO.' };
    }
    return parseTaskJson(String(native.callValue(REFRESH_CLASS, 'EnsureTask', '')));
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Delete the watcher task (tests and uninstall). Never throws. */
export async function removeRefreshTask(native: NativeClient): Promise<{ ok: boolean; deleted?: boolean; error?: string }> {
  try {
    if (!classExists(native, REFRESH_CLASS)) return { ok: true, deleted: false };
    const parsed = JSON.parse(String(native.callValue(REFRESH_CLASS, 'RemoveTask'))) as {
      ok?: unknown;
      deleted?: unknown;
      error?: unknown;
    };
    return isTruthyIris(parsed.ok)
      ? { ok: true, deleted: isTruthyIris(parsed.deleted) }
      : { ok: false, error: String(parsed.error ?? 'unknown error') };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Parse EnsureTask's JSON answer. Exported for unit tests. */
export function parseTaskJson(raw: string): EnsureTaskResult {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { ok: false, error: `SCO answered a non-JSON result: ${raw.slice(0, 80)}` };
  }
  if (!isTruthyIris(parsed.ok)) return { ok: false, error: String(parsed.error ?? 'unknown error') };
  return {
    ok: true,
    taskId: parsed.taskId === undefined ? undefined : String(parsed.taskId),
    created: isTruthyIris(parsed.created),
    name: typeof parsed.name === 'string' ? parsed.name : undefined,
    suspended: parsed.suspended === undefined ? undefined : isTruthyIris(parsed.suspended),
  };
}
