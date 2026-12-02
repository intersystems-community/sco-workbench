/**
 * SCO AI Assistant readiness (design §14.2, §14.5): credential status, the AI
 * context index, and the Workbench's automatic refresh — the data behind
 * GET /api/ai-assistant/status, the sco_ai_assistant_status tool and the status-bar
 * indicator.
 *
 * Credentials are read with SQL, NON-SECRET COLUMNS ONLY: the key columns of
 * SC_Core_AI_Data.Credentials (apiKey, llmDeployment_apiKey,
 * embeddingDeployment_apiKey) and the endpoints are never selected.
 *
 * Every part degrades on its own: an SCO without the AI Assistant answers
 * "not configured" with null counts rather than failing the whole status.
 */
import type { AiAssistantStatus } from '../process/api-models.js';
import type { SqlQuerier } from '../iris/schema-ops.js';
import type { NativeClient } from '../iris/native-client.js';
import { installedSystemVersion, SYSTEM_VERSION } from '../process/system-classes.js';
import { REFRESH_CLASS } from '../process/system-classes-ai.js';
import { classExists, isTruthyIris } from './context-refresh.js';

/** The ONLY columns of SC_Core_AI_Data.Credentials the Workbench ever reads. */
export const CREDENTIAL_STATUS_SQL =
  'SELECT TOP 1 vendor, enabled, modelName, llmDeployment_name AS llmName, embeddingDeployment_name AS embeddingName ' +
  'FROM SC_Core_AI_Data.Credentials ORDER BY enabled DESC, ID DESC';

/** How many log rows the indicator's hover shows. */
const RECENT_REFRESHES = 5;

export interface ReadinessDeps {
  sql: SqlQuerier;
  native: NativeClient;
}

type CredentialStatus = AiAssistantStatus['credentials'];
type IndexStatus = AiAssistantStatus['index'];
type RefreshStatus = AiAssistantStatus['refresh'];

const NO_CREDENTIALS: CredentialStatus = {
  installed: true,
  configured: false,
  enabled: false,
  vendor: null,
  modelName: null,
  llmDeployment: { name: null },
  embeddingDeployment: { name: null },
};

/** A UTC ODBC timestamp ("2026-10-15 15:27:53.123") as ISO 8601 with Z; anything else → null. */
export function odbcUtcToIso(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)?$/.exec(v.trim());
  if (!m) return null;
  const ms = m[3] ? m[3].slice(0, 4).padEnd(4, '0') : '.000';
  return `${m[1]}T${m[2]}${ms}Z`;
}

function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s : null;
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'bigint' ? Number(v) : Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * The credentials table does not exist: the SCO AI Assistant package is not installed in SCO
 * (the SCO Community Edition includes it). Not the same as installed without credentials.
 */
export function isAssistantNotInstalled(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /SQLCODE:?\s*-30\b|Table '?[\w.]*CREDENTIALS'? not found/i.test(msg);
}

/**
 * Non-secret credential status. `installed: false` when the package is missing (its table does
 * not exist); `configured: false` when it is installed but has no credentials.
 */
export async function readCredentialStatus(sql: SqlQuerier): Promise<CredentialStatus> {
  let rows: Record<string, unknown>[];
  try {
    rows = await sql.query<Record<string, unknown>>(CREDENTIAL_STATUS_SQL);
  } catch (err) {
    return { ...NO_CREDENTIALS, installed: !isAssistantNotInstalled(err) };
  }
  const row = rows[0];
  if (!row) return NO_CREDENTIALS;
  return {
    installed: true,
    configured: true,
    enabled: isTruthyIris(row.enabled) || row.enabled === 'true',
    vendor: str(row.vendor),
    modelName: str(row.modelName),
    llmDeployment: { name: str(row.llmName) },
    embeddingDeployment: { name: str(row.embeddingName) },
  };
}

/**
 * Coarse state for the deploy plan (ObservedState.aiCredentials) and the data-query tool:
 * configured = an enabled credential row; not-configured = installed, but no (enabled) row —
 * the user adds Azure OpenAI credentials; not-installed = the SCO AI Assistant package is not
 * in SCO (its table does not exist) — install it first; unknown = SCO could not be asked.
 * Non-secret columns only.
 */
export type AiCredentialsState = 'configured' | 'not-configured' | 'not-installed' | 'unknown';

export async function aiCredentialsState(sql: SqlQuerier): Promise<AiCredentialsState> {
  try {
    const rows = await sql.query<Record<string, unknown>>(CREDENTIAL_STATUS_SQL);
    const row = rows[0];
    return row && (isTruthyIris(row.enabled) || row.enabled === 'true') ? 'configured' : 'not-configured';
  } catch (err) {
    return isAssistantNotInstalled(err) ? 'not-installed' : 'unknown';
  }
}

async function tableStats(sql: SqlQuerier, table: string): Promise<{ rows: number | null; lastFinished: string | null }> {
  try {
    const [row] = await sql.query<{ n?: unknown; newest?: unknown }>(
      `SELECT COUNT(*) AS n, MAX(timestamp) AS newest FROM ${table}`,
    );
    return { rows: num(row?.n), lastFinished: odbcUtcToIso(row?.newest) };
  } catch {
    return { rows: null, lastFinished: null };
  }
}

/** Row counts and newest index timestamps (UTC) of the DDL and NER tables, and the system memories. */
export async function readIndexStatus(sql: SqlQuerier): Promise<IndexStatus> {
  const [ddl, ner] = await Promise.all([
    tableStats(sql, 'SC_Core_AI_Vector.DDL'),
    tableStats(sql, 'SC_Core_AI_Vector.NER'),
  ]);
  let systemMemories: number | null = null;
  try {
    const [row] = await sql.query<{ n?: unknown }>(
      'SELECT COUNT(*) AS n FROM SC_Core_AI_Vector.Memory WHERE isSystem = 1',
    );
    systemMemories = num(row?.n);
  } catch {
    systemMemories = null;
  }
  return { ddl, ner, systemMemories };
}

/** The JSON SC.Workbench.AI.ContextRefresh.StatusJson() answers. */
export interface RefreshStatusJson {
  configured?: unknown;
  running?: unknown;
  pending?: unknown;
  recent?: unknown;
  /** The watcher task ({id, suspended}) or null when it does not exist. */
  task?: unknown;
  error?: unknown;
}

interface RecentRow {
  triggers?: unknown;
  startedAt?: unknown;
  finishedAt?: unknown;
  outcome?: unknown;
  outcomeText?: unknown;
  waitedSeconds?: unknown;
}

function resultText(row: RecentRow): string | null {
  const outcome = str(row.outcome);
  if (!outcome) return null;
  const text = str(row.outcomeText);
  if (outcome === 'waiting') return "waiting for SCO's own index task";
  return text && outcome !== 'ok' ? `${outcome}: ${text}` : outcome;
}

/**
 * Turn StatusJson into the refresh part of the status. Pure, exported for tests.
 * `credentialsUsable` comes from the SQL credential read, so a status read on an
 * SCO without credentials says "not-configured" even before any request.
 */
export function refreshStatusFrom(json: RefreshStatusJson | null, credentialsUsable: boolean): RefreshStatus {
  const recentRows: RecentRow[] = Array.isArray(json?.recent) ? (json!.recent as RecentRow[]) : [];
  const pending = Array.isArray(json?.pending) ? (json!.pending as unknown[]).map((t) => String(t)) : [];
  const recent = recentRows.map((r) => ({
    trigger: str(r.triggers) ?? '',
    startedAt: odbcUtcToIso(r.startedAt),
    finishedAt: odbcUtcToIso(r.finishedAt),
    result: resultText(r),
  }));
  const latest = recentRows[0];
  const base = {
    lastStarted: latest ? odbcUtcToIso(latest.startedAt) : null,
    lastFinished: latest ? odbcUtcToIso(latest.finishedAt) : null,
    lastResult: latest ? resultText(latest) : null,
    pendingTriggers: [...new Set(pending)],
    recent,
  };
  if (!credentialsUsable) return { state: 'not-configured', ...base };
  if (!json) return { state: 'unknown', ...base };
  if (isTruthyIris(json.running)) return { state: 'running', ...base };
  if (pending.length > 0) return { state: 'pending', ...base };
  if (str(latest?.outcome) === 'failed') return { state: 'failed', ...base };
  return { state: 'up-to-date', ...base };
}

/** The refresh state from SCO (null when the system classes are missing or SCO cannot be asked). */
export async function readRefreshJson(native: NativeClient): Promise<RefreshStatusJson | null> {
  try {
    if (!classExists(native, REFRESH_CLASS)) return null;
    const raw = String(native.callValue(REFRESH_CLASS, 'StatusJson', RECENT_REFRESHES));
    return JSON.parse(raw) as RefreshStatusJson;
  } catch {
    return null;
  }
}

/** The whole readiness picture (design §14.5). Never throws for a partly missing SCO AI install. */
export async function readAiAssistantStatus(deps: ReadinessDeps): Promise<AiAssistantStatus> {
  const [credentials, index, refreshJson, systemClassesVersion] = await Promise.all([
    readCredentialStatus(deps.sql),
    readIndexStatus(deps.sql),
    readRefreshJson(deps.native),
    installedSystemVersion(deps.sql).catch(() => null),
  ]);
  return {
    credentials,
    index,
    refresh: refreshStatusFrom(refreshJson, credentials.configured && credentials.enabled),
    workbench: { systemClassesVersion, expectedVersion: SYSTEM_VERSION },
  };
}

/** Can SQL be generated with the SCO AI Assistant right now? (credentials present and enabled) */
export function assistantUsable(status: Pick<AiAssistantStatus, 'credentials'>): boolean {
  return status.credentials.configured && status.credentials.enabled;
}
