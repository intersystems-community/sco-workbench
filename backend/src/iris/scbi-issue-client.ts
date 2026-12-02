import { irisFetch, redact, safeText } from './http.js';
import { httpStatusToError } from './normalize-error.js';
import { IrisProtocolError } from './iris-error.js';

export interface ScbiIssueConfig {
  host: string;
  port: number;
  namespace: string;
  user: string;
  password: string;
  prefix?: string;
  timeoutMs?: number;
}

/** The analysis row SCO creates for a run (status "created"). */
export interface ScoAnalysis {
  issueId?: number;
  runSequence?: number;
  processName?: string;
  status?: string;
  [key: string]: unknown;
}

/** A new issue, as SCO's data API takes it (`SC.Core.API.Data.IssueApiImpl`). */
export interface NewScoIssue {
  uid: string;
  description: string;
  /** Required: the class marks both optional, but SCO's data API refuses an issue without them (verified on SCO 1.7.3). */
  impactedObjectType: string;
  impactedObjectId: string;
  triggerType: string;
  status: string;
  severity?: number;
  urgency?: number;
  processName?: string;
}

/**
 * SCO's issue actions (`SC.Core.API.KPI.IssueApiImpl`), base /api/{ns}/scbi/v1:
 *   POST /runissueanalysis/{uid}  {processName?}  → 201, an IssueAnalysis in status "created"
 *   POST /closeissue/{uid}        {comment}       → 200 (even when the save fails — J5)
 * and, for the Test tab's playground issues, SCO's data API (base /api/{ns}/scdata/v1):
 *   POST   /issues        → 201
 *   GET    /issues/{uid}  → 200
 *   PUT    /issues/{uid}  → 200 — REPLACES the issue: a field left out of the body is
 *                           cleared, and the body must carry the uid (verified on SCO 1.7.3)
 *   DELETE /issues/{uid}  → 200
 *
 * Neither POST is ever retried: a retried run would queue a second analysis, and a
 * retried close is not idempotent either (both follow kpi-rest-client.ts).
 */
export class ScbiIssueClient {
  private readonly base: string;
  private readonly dataBase: string;
  private readonly authHeader: string;
  private readonly timeoutMs?: number;

  constructor(config: ScbiIssueConfig) {
    const prefix = config.prefix ? `/${config.prefix.replace(/^\/+|\/+$/g, '')}` : '';
    this.base = `http://${config.host}:${config.port}${prefix}/api/${encodeURIComponent(config.namespace)}/scbi/v1`;
    this.dataBase = `http://${config.host}:${config.port}${prefix}/api/${encodeURIComponent(config.namespace)}/scdata/v1`;
    this.authHeader = 'Basic ' + Buffer.from(`${config.user}:${config.password}`).toString('base64');
    this.timeoutMs = config.timeoutMs;
  }

  async runIssueAnalysis(uid: string, processName?: string): Promise<ScoAnalysis> {
    return this.post<ScoAnalysis>(`/runissueanalysis/${encodeURIComponent(uid)}`, processName ? { processName } : {});
  }

  async closeIssue(uid: string, comment: string): Promise<unknown> {
    return this.post<unknown>(`/closeissue/${encodeURIComponent(uid)}`, { comment });
  }

  async createIssue(issue: NewScoIssue): Promise<unknown> {
    return this.send<unknown>('POST', `${this.dataBase}/issues`, issue);
  }

  async deleteIssue(uid: string): Promise<unknown> {
    return this.send<unknown>('DELETE', `${this.dataBase}/issues/${encodeURIComponent(uid)}`);
  }

  /**
   * Point an issue at another process (null: no process). SCO's PUT replaces the
   * whole issue, so it is read and written back in full with only processName
   * changed. Not retried, like every other write here.
   */
  async setIssueProcess(uid: string, processName: string | null): Promise<void> {
    const url = `${this.dataBase}/issues/${encodeURIComponent(uid)}`;
    const current = await this.send<Record<string, unknown> | undefined>('GET', url);
    if (!current || current.uid !== uid) throw new IrisProtocolError(`SCO returned no issue ${uid}.`);
    // Server-maintained fields are not written back.
    const { ID: _id, recordCreatedTime: _c, lastUpdatedTime: _u, processName: _p, ...rest } = current;
    await this.send<unknown>('PUT', url, processName ? { ...rest, processName } : rest);
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    return this.send<T>('POST', `${this.base}${path}`, body);
  }

  private async send<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown): Promise<T> {
    const res = await irisFetch(
      url,
      {
        method,
        headers: { Authorization: this.authHeader, 'Content-Type': 'application/json', Accept: 'application/json', Connection: 'close' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      { timeoutMs: this.timeoutMs, attempts: 1, retryOn5xx: false, op: 'SCO issue action' },
    );
    if (!res.ok) throw httpStatusToError(res.status, await safeText(res), { op: 'SCO issue action', url: redact(url) });
    const text = await safeText(res);
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch (err) {
      throw new IrisProtocolError(`SCO issue action returned a non-JSON body: ${method} ${redact(url)}`, { cause: err });
    }
  }
}
