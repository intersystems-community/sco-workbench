/**
 * Live SCO: the SCO AI Assistant integration (design §10.2, §11.4, §14).
 *
 * Self-provisioning and self-cleaning. Installs the AI system classes (and removes
 * them again only when this suite was the one to install them), then exercises:
 * batch markers, the refresh state machine (coalescing, the lock, waiting for SCO's
 * own index task, not-configured logging, failures, a dead job), the SQL-source
 * quiet rule, a generated file-pipeline business service writing its marker on the
 * error path, the lexical entity-search fallback, column values, and the status
 * endpoint.
 *
 * NO AZURE CALLS: the refresh runs through the ContextRefresh test seam
 * (Simulate: configured / refresh / scoTaskUntil), so nothing here re-embeds or
 * needs credentials. No test may need the SCO AI Assistant's Azure credentials:
 * what the real assistant returns is covered by unit tests on recorded responses
 * (test/unit/assistant-generator.test.ts, test/unit/data-query.test.ts).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { bootApp, type BootedApp } from './helpers/iris-app.js';
import { uniqueSuffix } from './helpers/provision.js';
import {
  AI_SYSTEM_CLASSES,
  BATCH_CLASS,
  BATCH_TABLE,
  REFRESH_CLASS,
  REFRESH_LOG_TABLE,
  REFRESH_REQUEST_TABLE,
} from '../../src/process/system-classes-ai.js';
import { classExists, ensureRefreshTask, removeRefreshTask, requestContextRefresh } from '../../src/ai-assistant/context-refresh.js';
import { readRefreshJson } from '../../src/ai-assistant/ai-readiness-ops.js';
import { columnValues, liveCheck, lexicalSearch, searchEntities } from '../../src/ai-assistant/entity-search.js';
import { createAiAssistantRouter } from '../../src/server/ai-assistant-routes.js';
import { errorEnvelope } from '../../src/server/error-middleware.js';
import { generateBusinessServiceClass, generateMessageClass, integrationClassNames } from '../../src/integration/integration-generator.js';
import type { IntegrationDefinition } from '../../src/integration/integration-definition.model.js';
import type { NativeClient } from '../../src/iris/native-client.js';
import { ValidationError } from '../../src/iris/iris-error.js';
import { SYSTEM_VERSION } from '../../src/process/system-classes.js';

const RUN = uniqueSuffix();
/** Every trigger this suite files starts with this, so cleanup can find them. */
const T = `wbit-${RUN}`;
/** Every batch this suite writes uses an integration id starting with this. */
const INTEGRATION = `WBIT${RUN.replace(/[^A-Za-z0-9]/g, '')}`;

let app: BootedApp;
let installedHere: string[] = [];
let taskExisted = false;
let baselineRequest = 0;
let baselineLog = 0;
const extraClasses: string[] = [];
const carriers: string[] = [];

const native = (): NativeClient => app.iris.native;
const sql = <R = Record<string, unknown>>(s: string, p: unknown[] = []) => app.iris.atelier.query<R>(s, p);
const sim = (key: 'configured' | 'refresh' | 'scoTaskUntil', value: string) =>
  expect(String(native().callValue(REFRESH_CLASS, 'Simulate', key, value))).toBe('ok');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** UTC ODBC timestamp `seconds` from now (SCO and this host share the clock). */
function utcIn(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString().replace('T', ' ').replace('Z', '');
}

interface RequestRow {
  ID: number;
  triggerName: string;
  state: string;
  logId: number | null;
}

async function requestsFor(prefix: string): Promise<RequestRow[]> {
  return sql<RequestRow>(
    `SELECT ID, triggerName, state, logId FROM ${REFRESH_REQUEST_TABLE} WHERE triggerName %STARTSWITH ? AND ID > ? ORDER BY ID`,
    [prefix, baselineRequest],
  );
}

interface LogRow {
  ID: number;
  triggers: string;
  requests: number;
  startedAt: string;
  finishedAt: string;
  outcome: string;
  outcomeText: string;
  waitedSeconds: number;
}

async function logs(ids: number[]): Promise<LogRow[]> {
  if (!ids.length) return [];
  return sql<LogRow>(
    `SELECT ID, triggers, requests, startedAt, finishedAt, outcome, outcomeText, waitedSeconds FROM ${REFRESH_LOG_TABLE} WHERE ID %INLIST $LISTFROMSTRING(?) ORDER BY ID`,
    [ids.join(',')],
  );
}

/** Wait until no refresh job runs and none of `prefix`'s requests are pending. */
async function waitIdle(prefix: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = await readRefreshJson(native());
    const pending = (await requestsFor(prefix)).some((r) => r.state === 'pending');
    if (status && Number(status.running) === 0 && !pending) return;
    if (Date.now() > deadline) throw new Error(`refresh still busy after ${timeoutMs} ms`);
    await sleep(500);
  }
}

async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

beforeAll(async () => {
  app = bootApp();
  // Install the AI system classes (idempotent); remember which ones we added.
  const before = AI_SYSTEM_CLASSES.map((c) => classExists(native(), c.name));
  for (const c of AI_SYSTEM_CLASSES) {
    const r = await app.iris.atelier.importAndCompile(c.name, c.source);
    expect(r.ok, `${c.name}: ${JSON.stringify(r).slice(0, 500)}`).toBe(true);
  }
  installedHere = AI_SYSTEM_CLASSES.filter((_, i) => !before[i]).map((c) => c.name);
  const status = await readRefreshJson(native());
  taskExisted = !!status && status.task !== null && status.task !== undefined;
  const maxId = async (table: string) => Number((await sql<{ m: unknown }>(`SELECT MAX(ID) AS m FROM ${table}`))[0]?.m ?? 0) || 0;
  baselineRequest = await maxId(REFRESH_REQUEST_TABLE);
  baselineLog = await maxId(REFRESH_LOG_TABLE);
}, 180_000);

afterAll(async () => {
  if (!app) return;
  const errors: string[] = [];
  const attempt = async (what: string, fn: () => unknown) => {
    try {
      await fn();
    } catch (err) {
      errors.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  for (const key of ['configured', 'refresh', 'scoTaskUntil'] as const) {
    await attempt(`simulate ${key}`, () => native().callValue(REFRESH_CLASS, 'Simulate', key, ''));
  }
  // Let a simulated refresh that is still running finish before deleting its rows.
  await attempt('wait idle', () => waitIdle(T, 90_000));
  await attempt('requests', async () => {
    const mine = await sql<{ logId: unknown }>(
      `SELECT logId FROM ${REFRESH_REQUEST_TABLE} WHERE ID > ? AND (triggerName %STARTSWITH ? OR detail [ ? OR triggerName = 'safety-net')`,
      [baselineRequest, T, INTEGRATION],
    );
    const logIds = [...new Set(mine.map((r) => Number(r.logId)).filter((n) => n > 0))];
    await sql(
      `DELETE FROM ${REFRESH_REQUEST_TABLE} WHERE ID > ? AND (triggerName %STARTSWITH ? OR detail [ ? OR triggerName = 'safety-net')`,
      [baselineRequest, T, INTEGRATION],
    );
    if (logIds.length) await sql(`DELETE FROM ${REFRESH_LOG_TABLE} WHERE ID %INLIST $LISTFROMSTRING(?)`, [logIds.join(',')]);
    // not-configured log rows carry only the trigger name.
    await sql(
      `DELETE FROM ${REFRESH_LOG_TABLE} WHERE ID > ? AND outcome = 'not-configured' AND (triggers %STARTSWITH ? OR triggers %INLIST $LISTBUILD('integration','integration-sql','safety-net'))`,
      [baselineLog, T],
    );
  });
  await attempt('batches', () => sql(`DELETE FROM ${BATCH_TABLE} WHERE integrationId %STARTSWITH ?`, [INTEGRATION]));
  for (const uid of carriers) await attempt(`carrier ${uid}`, () => sql('DELETE FROM SC_Data.Carrier WHERE uid = ?', [uid]));
  for (const cls of extraClasses) await attempt(`class ${cls}`, () => native().callValue('%SYSTEM.OBJ', 'Delete', cls, '-d'));
  if (!taskExisted) await attempt('task', () => removeRefreshTask(native()));
  for (const cls of [...installedHere].reverse()) {
    await attempt(`extent ${cls}`, () => {
      if (cls !== 'SC.Workbench.AI.EntitySearch' && cls !== 'SC.Workbench.AI.Generate' && cls !== REFRESH_CLASS) {
        native().callVoid(cls, '%KillExtent');
      }
    });
    await attempt(`class ${cls}`, () => native().callValue('%SYSTEM.OBJ', 'Delete', cls, '-d'));
  }
  await app.close();
  if (errors.length) throw new Error(`cleanup failed: ${errors.join('; ')}`);
}, 180_000);

// ── batch markers ───────────────────────────────────────────────────────

describe('SC.Workbench.Integration.Batch', () => {
  interface BatchRow {
    ID: number;
    status: string;
    rowsOk: number;
    rowsFailed: number;
    startedAt: string;
    endedAt: string;
    errorText: string;
    refreshRequest: string;
    sourceName: string;
    kind: string;
  }
  const batchRows = (id: string) =>
    sql<BatchRow>(
      `SELECT ID, status, rowsOk, rowsFailed, startedAt, endedAt, errorText, refreshRequest, sourceName, kind FROM ${BATCH_TABLE} WHERE integrationId = ? ORDER BY ID`,
      [id],
    );

  it('Begin writes a running row; End(ok, failed, OK) completes it and files a refresh request', async () => {
    sim('configured', '0'); // the request is logged as not-configured: no refresh job, no AI
    const id = `${INTEGRATION}a`;
    const batch = native().callObject(BATCH_CLASS, 'Begin', id, 'Svc.A', 'customers.csv');
    expect(batch).not.toBeNull();
    const [running] = await batchRows(id);
    expect(running).toMatchObject({ status: 'running', kind: 'file', sourceName: 'customers.csv', rowsOk: 0 });
    expect(batch!.invokeString('End', 1019, 2, '1')).toBe('not-configured');
    const [done] = await batchRows(id);
    expect(done).toMatchObject({ status: 'complete', rowsOk: 1019, rowsFailed: 2, refreshRequest: 'not-configured' });
    expect(done!.endedAt >= done!.startedAt).toBe(true);
    const req = (await requestsFor('integration')).filter((r) => r.ID > baselineRequest);
    expect(req.length).toBeGreaterThan(0);
  });

  it('End with an error status → failed with the text; rows that DID land still request a refresh', async () => {
    sim('configured', '0');
    const id = `${INTEGRATION}b`;
    const batch = native().callObject(BATCH_CLASS, 'Begin', id, 'Svc.B', 'orders.csv')!;
    const err = String(native().callValue('%SYSTEM.Status', 'Error', 5001, 'column x not found in header'));
    expect(batch.invokeString('End', 3, 1, err)).toBe('not-configured');
    const [row] = await batchRows(id);
    expect(row).toMatchObject({ status: 'failed', rowsOk: 3, rowsFailed: 1, refreshRequest: 'not-configured' });
    expect(row!.errorText).toContain('column x not found in header');
  });

  it('a failed batch with NO rows upserted does not request a refresh', async () => {
    const id = `${INTEGRATION}c`;
    const batch = native().callObject(BATCH_CLASS, 'Begin', id, 'Svc.C', 'empty.csv')!;
    const err = String(native().callValue('%SYSTEM.Status', 'Error', 5001, 'boom'));
    expect(batch.invokeString('End', 0, 1, err) ?? '').toBe('');
    const [row] = await batchRows(id);
    expect(row).toMatchObject({ status: 'failed' });
    expect(row!.refreshRequest ?? '').toBe('');
  });

  it('Begin with an invalid batch (no integration id) returns "" instead of throwing into the pipeline', () => {
    expect(native().callObject(BATCH_CLASS, 'Begin', '', 'Svc', 'x.csv')).toBeNull();
  });

  it('SQL sources: Touch keeps ONE running batch per integration and counts ok/failed messages', async () => {
    const id = `${INTEGRATION}s`;
    native().callVoid(BATCH_CLASS, 'Touch', id, 'No.Such.SqlService', 'No.Such.Process', 1);
    native().callVoid(BATCH_CLASS, 'Touch', id, 'No.Such.SqlService', 'No.Such.Process', 1);
    native().callVoid(BATCH_CLASS, 'Touch', id, 'No.Such.SqlService', 'No.Such.Process', 0);
    const rows = await batchRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'sql', status: 'running', rowsOk: 2, rowsFailed: 1, sourceName: 'SQL poll' });
  });

  it('quiet rule: not closed while recent; closed (and a refresh requested) after 3 poll intervals with an empty queue', async () => {
    sim('configured', '0');
    const id = `${INTEGRATION}s`;
    native().callValue(BATCH_CLASS, 'CloseQuiet');
    expect((await batchRows(id))[0]!.status).toBe('running');
    // CallInterval of an unknown host reads as the 5 s default: 3 intervals = 15 s. Age the activity.
    await sql(`UPDATE ${BATCH_TABLE} SET lastActivityAt = ? WHERE integrationId = ?`, [utcIn(-16), id]);
    expect(Number(native().callValue(BATCH_CLASS, 'CloseQuiet'))).toBeGreaterThanOrEqual(1);
    const [row] = await batchRows(id);
    expect(row).toMatchObject({ status: 'complete', rowsOk: 2, refreshRequest: 'not-configured' });
    // A message after the close opens a NEW batch rather than reviving the old one.
    native().callVoid(BATCH_CLASS, 'Touch', id, 'No.Such.SqlService', 'No.Such.Process', 1);
    expect((await batchRows(id)).map((r) => r.status)).toEqual(['complete', 'running']);
  });

  it('a generated file-pipeline service writes its marker on the ERROR path (outside a production every send fails)', async () => {
    sim('configured', '0');
    const id = `${INTEGRATION}f`;
    const def: IntegrationDefinition = {
      id,
      name: 'AiIt',
      adapter: 'File',
      service: { filePath: '/tmp', fileSpec: 'none.csv' },
      process: {
        hasHeader: true,
        targetClass: 'SC.Data.Carrier',
        mappings: [{ sourceField: 'ID', sourceType: 'string', targetProperty: 'uid' }],
      },
      keyIndex: 'uidIndex',
      keyRequestProp: 'ID',
    };
    const names = integrationClassNames(id, 'AiIt');
    extraClasses.push(names.bsConfigName, names.requestClass);
    for (const [cls, src] of [
      [names.requestClass, generateMessageClass(def, names)],
      [names.bsConfigName, generateBusinessServiceClass(def, names)!],
    ] as const) {
      const r = await app.iris.atelier.importAndCompile(cls, src);
      expect(r.ok, `${cls}: ${JSON.stringify(r).slice(0, 400)}`).toBe(true);
    }
    // Drive OnProcessInput directly with a two-row CSV stream. SendRequestSync cannot
    // succeed outside a running production, so the first row fails and the loop stops.
    const runner = `Workbench.Test.AiBatch${RUN.replace(/[^A-Za-z0-9]/g, '')}`;
    extraClasses.push(runner);
    const runnerSrc = `Class ${runner}
{

/// Ens leaves the calling process inside a transaction when SendRequestSync fails
/// outside a production, so the marker is read back inside it, then everything is rolled back.
ClassMethod Run(bs As %String, integrationId As %String) As %String
{
	set s = ##class(%Stream.TmpCharacter).%New()
	do s.Write("ID"_$char(10)_"CAR-X1"_$char(10)_"CAR-X2"_$char(10))
	do s.Rewind()
	set svc = $classmethod(bs, "%New", bs)
	set sc = svc.OnProcessInput(s, .out)
	set out = {"sc": ($select($$$ISOK(sc): "ok", 1: "error")), "tlevel": ($tlevel)}
	set rs = ##class(%SQL.Statement).%ExecDirect(, "SELECT status, rowsOk, rowsFailed, errorText, refreshRequest FROM SC_Workbench_Integration.Batch WHERE integrationId = ?", integrationId)
	if rs.%Next() {
		set out.status = rs.status, out.rowsOk = rs.rowsOk, out.rowsFailed = rs.rowsFailed, out.errorText = rs.errorText, out.refreshRequest = rs.refreshRequest
	}
	trollback:$tlevel>0
	quit out.%ToJSON()
}

}
`;
    const compiled = await app.iris.atelier.importAndCompile(runner, runnerSrc);
    expect(compiled.ok, JSON.stringify(compiled).slice(0, 400)).toBe(true);
    // A FRESH connection: whatever Ens leaves behind dies with it, never on the shared one.
    const out = JSON.parse(
      await native().withFreshConnection((c) => String(c.callValue(runner, 'Run', names.bsConfigName, id))),
    ) as Record<string, unknown>;
    expect(out).toMatchObject({ sc: 'error', status: 'failed', rowsOk: 0, rowsFailed: 1, refreshRequest: '' });
    expect(String(out.errorText)).toContain('not registered');
    // Begin was committed before the failing send; End was rolled back with the rest.
    const [row] = await batchRows(id);
    expect(row).toMatchObject({ status: 'running' });
  });
});

// ── the refresh state machine ───────────────────────────────────────────

describe('SC.Workbench.AI.ContextRefresh', () => {
  it('not configured: the request is logged as not-configured and nothing runs', async () => {
    sim('configured', '0');
    const trigger = `${T}-nc`;
    expect(await requestContextRefresh(native(), trigger, 'x')).toEqual({ outcome: 'not-configured' });
    const [req] = await requestsFor(trigger);
    expect(req).toMatchObject({ state: 'not-configured' });
    const status = await readRefreshJson(native());
    expect(Number(status!.running)).toBe(0);
    const recent = status!.recent as { triggers: string; outcome: string }[];
    expect(recent.some((r) => r.triggers === trigger && r.outcome === 'not-configured')).toBe(true);
  });

  it('a request with no refresh running starts one at once; requests during it coalesce into ONE follow-up', async () => {
    sim('configured', '1');
    sim('refresh', '4');
    const a = `${T}-co-a`;
    expect((await requestContextRefresh(native(), a, 'first')).outcome).toBe('started');
    // Wait until the job has taken the first request (it is now refreshing).
    await waitFor('job to take a', async () => (await requestsFor(a))[0]?.state === 'taken');
    const queued = await Promise.all(
      ['b', 'c', 'd'].map((x) => requestContextRefresh(native(), `${T}-co-${x}`, x)),
    );
    expect(queued.map((q) => q.outcome)).toEqual(['queued', 'queued', 'queued']);
    await waitIdle(`${T}-co-`, 60_000);
    const reqs = await requestsFor(`${T}-co-`);
    expect(reqs.map((r) => r.state)).toEqual(['taken', 'taken', 'taken', 'taken']);
    const logIds = [...new Set(reqs.map((r) => Number(r.logId)))];
    expect(logIds).toHaveLength(2); // the refresh + exactly one follow-up
    const [first, follow] = await logs(logIds);
    expect(first!.outcome).toBe('ok');
    expect(follow!.outcome).toBe('ok');
    expect(follow!.requests).toBeGreaterThanOrEqual(3);
    expect(reqs.slice(1).every((r) => Number(r.logId) === follow!.ID)).toBe(true);
    // Never two at once: the follow-up starts after the first one finished.
    expect(follow!.startedAt >= first!.finishedAt).toBe(true);
  }, 90_000);

  it("waits for SCO's own index task, then refreshes (waitedSeconds recorded, 'waiting' shown meanwhile)", async () => {
    sim('configured', '1');
    sim('refresh', '0');
    sim('scoTaskUntil', utcIn(12));
    const trigger = `${T}-wait`;
    expect((await requestContextRefresh(native(), trigger, 'x')).outcome).toBe('started');
    const logId = await waitFor('log row', async () => Number((await requestsFor(trigger))[0]?.logId) || null);
    await waitFor('waiting state', async () => (await logs([logId]))[0]?.outcome === 'waiting');
    await waitIdle(trigger, 60_000);
    const [log] = await logs([logId]);
    expect(log!.outcome).toBe('ok');
    expect(log!.waitedSeconds).toBeGreaterThanOrEqual(10);
    sim('scoTaskUntil', '');
  }, 90_000);

  it('a failing refresh is logged as failed with its reason, and the status endpoint says so', async () => {
    sim('configured', '1');
    sim('refresh', '-1');
    const trigger = `${T}-fail`;
    expect((await requestContextRefresh(native(), trigger, 'x')).outcome).toBe('started');
    await waitIdle(trigger);
    const [req] = await requestsFor(trigger);
    const [log] = await logs([Number(req!.logId)]);
    expect(log).toMatchObject({ outcome: 'failed' });
    expect(log!.outcomeText).toContain('Simulated refresh failure');
    const body = await getStatus();
    // The Simulate flag stands in for credentials on the ObjectScript side only: the status reads
    // SCO's credentials table, so an SCO without any (a clean CI instance) says not-configured.
    const usable = body.credentials.configured && body.credentials.enabled;
    expect(body.refresh.state).toBe(usable ? 'failed' : 'not-configured');
    expect(body.refresh.lastResult).toContain('Simulated refresh failure');
  }, 60_000);

  it('a job that dies releases the lock: the next request starts a new refresh', async () => {
    sim('configured', '1');
    sim('refresh', '60');
    const trigger = `${T}-dead`;
    expect((await requestContextRefresh(native(), trigger, 'x')).outcome).toBe('started');
    const logId = await waitFor('log row', async () => Number((await requestsFor(trigger))[0]?.logId) || null);
    const [{ job } = { job: 0 }] = await sql<{ job: number }>(`SELECT job FROM ${REFRESH_LOG_TABLE} WHERE ID = ?`, [logId]);
    expect(Number(job)).toBeGreaterThan(0);
    expect(Number((await readRefreshJson(native()))!.running)).toBe(1);
    native().callValue('%SYSTEM.Process', 'Terminate', Number(job));
    await waitFor('lock released', async () => Number((await readRefreshJson(native()))!.running) === 0);
    sim('refresh', '0');
    expect((await requestContextRefresh(native(), `${trigger}2`, 'x')).outcome).toBe('started');
    await waitIdle(`${trigger}2`);
    const [after] = await requestsFor(`${trigger}2`);
    expect((await logs([Number(after!.logId)]))[0]!.outcome).toBe('ok');
  }, 90_000);

  it('the status endpoint (router on a small app) answers the AiAssistantStatus shape with no secrets', async () => {
    sim('refresh', '0');
    const trigger = `${T}-ok`;
    await requestContextRefresh(native(), trigger, 'x');
    await waitIdle(trigger);
    const body = await getStatus();
    expect(Object.keys(body)).toEqual(['credentials', 'index', 'refresh', 'workbench']);
    expect(JSON.stringify(body)).not.toMatch(/apiKey|apiEndpoint/i);
    expect(['up-to-date', 'not-configured']).toContain(body.refresh.state);
    expect(body.refresh.recent.length).toBeGreaterThan(0);
    expect(body.workbench.expectedVersion).toBe(SYSTEM_VERSION);
  }, 60_000);

  it('EnsureTask creates the every-minute watcher once, then updates it; RemoveTask deletes it', async () => {
    const first = await ensureRefreshTask(native());
    expect(first.ok, first.error).toBe(true);
    expect(first.name).toMatch(/_WorkbenchAIContextRefresh$/);
    const again = await ensureRefreshTask(native());
    expect(again).toMatchObject({ ok: true, created: false, taskId: first.taskId });
    const [task] = await sql<Record<string, unknown>>(
      'SELECT TaskClass, DailyFrequency, DailyFrequencyTime, DailyIncrement, Suspended FROM %SYS.Task WHERE ID = ?',
      [first.taskId],
    );
    expect(task).toMatchObject({ TaskClass: REFRESH_CLASS, DailyFrequency: 1, DailyFrequencyTime: 0 });
    expect(Number(task!.DailyIncrement)).toBe(1);
    if (!taskExisted) {
      expect(await removeRefreshTask(native())).toEqual({ ok: true, deleted: true });
      expect(await removeRefreshTask(native())).toEqual({ ok: true, deleted: false });
    }
  });
});

let server: Server | undefined;
async function getStatus(): Promise<any> {
  if (!server) {
    const a = express();
    a.use('/api/ai-assistant', createAiAssistantRouter(app.iris, {} as never));
    a.use(errorEnvelope(false));
    server = a.listen(0);
  }
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ai-assistant/status`);
  expect(res.status).toBe(200);
  return res.json();
}
afterAll(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

// ── lookups ─────────────────────────────────────────────────────────────

describe('entity search and column values (no embeddings)', () => {
  const carrierUid = `WBIT-${RUN}`;
  const carrierName = `WbIt Carrier ${RUN}`;

  beforeAll(async () => {
    carriers.push(carrierUid);
    await sql('INSERT INTO SC_Data.Carrier (uid, name, type, status) VALUES (?, ?, ?, ?)', [carrierUid, carrierName, 'Road', 'Active']);
  });

  it('column values: the provisioned value comes back spelled EXACTLY as stored (mixed case)', async () => {
    const r = await columnValues(app.iris.atelier, { table: 'carrier', column: 'NAME', search: 'wbit carrier' });
    expect(r.table).toBe('SC_Data.Carrier');
    expect(r.column).toBe('name');
    expect(r.values).toContain(carrierName);
  });

  it('column values: an injection attempt in search is just a prefix that matches nothing', async () => {
    const r = await columnValues(app.iris.atelier, { table: 'SC_Data.Carrier', column: 'name', search: "x' OR '1'='1" });
    expect(r.values).toEqual([]);
  });

  it('column values: unknown column, unknown table, and non-SC_Data tables are rejected before any data query', async () => {
    await expect(columnValues(app.iris.atelier, { table: 'SC_Data.Carrier', column: 'noSuchField' })).rejects.toBeInstanceOf(ValidationError);
    await expect(columnValues(app.iris.atelier, { table: 'SC_Data.NoSuchTable', column: 'name' })).rejects.toBeInstanceOf(ValidationError);
    await expect(columnValues(app.iris.atelier, { table: 'SC_Core_AI_Data.Credentials', column: 'vendor' })).rejects.toThrow(/Only SC_Data/);
  });

  it('lexical fallback against the real NER table: values are live-checked and spelled as stored', async () => {
    // Force the fallback: a native client that reports the EntitySearch class missing.
    const noSemantic = { callValue: () => 0n } as unknown as NativeClient;
    const r = await searchEntities({ native: noSemantic, sql: app.iris.atelier }, { terms: ['a', 'zzzz-nothing'] });
    expect(r.method).toBe('lexical');
    expect(r.fallbackReason).toMatch(/not installed/);
    expect(r.terms.find((t) => t.term === 'zzzz-nothing')!.kind).toBe('none');
    for (const m of r.results) {
      const [hit] = await sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${m.table} WHERE %EXACT(${m.column}) = ?`, [m.value]);
      expect(Number(hit!.n), `${m.table}.${m.column} = ${m.value}`).toBeGreaterThan(0);
      expect(m.value.toUpperCase()).toBe(m.indexedValue.toUpperCase());
    }
  });

  it('live check drops a value that is not (or no longer) in its column', async () => {
    const { kept, dropped } = await liveCheck(app.iris.atelier, [
      { term: 't', table: 'SC_Data.Carrier', column: 'name', value: carrierName.toUpperCase(), score: 0.9, match: 'semantic' },
      { term: 't', table: 'SC_Data.Carrier', column: 'name', value: `GONE ${RUN}`, score: 0.8, match: 'semantic' },
      { term: 't', table: 'SC_Data.NoSuchTable', column: 'name', value: 'X', score: 0.7, match: 'semantic' },
    ]);
    expect(kept.map((k) => k.value)).toEqual([carrierName]);
    expect(dropped).toBe(2);
  });

  it('lexical search reads the NER metadata however Atelier renders it', async () => {
    const rows = await lexicalSearch(app.iris.atelier, ['zzzz-nothing'], 'SC_Data.Carrier', 'name');
    expect(rows).toEqual([]);
  });
});
