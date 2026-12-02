import { withNodeNames } from './node-name';
/**
 * Reading the backend error envelope `{ error, code, ...details }` (see
 * error-middleware.ts) off an HttpErrorResponse, without trusting its shape.
 */

interface HttpLikeError {
  status?: number;
  message?: string;
  error?: unknown;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
}

/** The user-facing message: the envelope's `error`, else a fallback. */
export function errorMessage(err: unknown, fallback: string): string {
  const e = asRecord(err) as HttpLikeError | null;
  const body = asRecord(e?.error);
  const text = body?.['error'];
  // The backend names nodes by id (n4): the page says "node 4".
  if (typeof text === 'string' && text.trim()) return withNodeNames(text);
  if (typeof e?.error === 'string' && e.error.trim() && !e.error.trim().startsWith('<')) return withNodeNames(e.error);
  if (e?.status === 0) return 'The Workbench backend could not be reached. Check that it is running.';
  return fallback;
}

export function errorStatus(err: unknown): number | null {
  const status = (asRecord(err) as HttpLikeError | null)?.status;
  return typeof status === 'number' ? status : null;
}

export function errorCode(err: unknown): string | null {
  const code = asRecord((asRecord(err) as HttpLikeError | null)?.error)?.['code'];
  return typeof code === 'string' ? code : null;
}

/** A detail field of the envelope (e.g. the new `plan` on a 409 deploy). */
export function errorDetail<T>(err: unknown, key: string): T | null {
  const value = asRecord((asRecord(err) as HttpLikeError | null)?.error)?.[key];
  return value === undefined || value === null ? null : (value as T);
}
