import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import {
  CREDENTIAL_STATUS_SQL,
  aiCredentialsState,
  odbcUtcToIso,
  readAiAssistantStatus,
  readCredentialStatus,
  refreshStatusFrom,
} from '../../src/ai-assistant/ai-readiness-ops.js';
import { createAiAssistantRouter } from '../../src/server/ai-assistant-routes.js';
import { errorEnvelope } from '../../src/server/error-middleware.js';
import type { SqlQuerier } from '../../src/iris/schema-ops.js';
import type { NativeClient } from '../../src/iris/native-client.js';
import type { IrisServices } from '../../src/iris/index.js';
import type { Env } from '../../src/config/env.js';
import { AI_SYSTEM_CLASSES } from '../../src/process/system-classes-ai.js';
import { allSystemClasses, CORE_SYSTEM_CLASSES, SYSTEM_VERSION } from '../../src/process/system-classes.js';

interface World {
  credentials?: Record<string, unknown>[] | Error;
  ddl?: { n: number; newest: string } | Error;
  ner?: { n: number; newest: string } | Error;
  memories?: number | Error;
  versions?: { parent: string; v: number }[] | Error;
  refreshJson?: unknown;
  refreshInstalled?: boolean;
}

function fakeSql(w: World): SqlQuerier & { statements: string[] } {
  const statements: string[] = [];
  const pick = <T>(v: T | Error | undefined, fallback: T): T => {
    if (v instanceof Error) throw v;
    return v ?? fallback;
  };
  return {
    statements,
    query: async <Row>(sql: string): Promise<Row[]> => {
      statements.push(sql);
      if (sql.includes('SC_Core_AI_Data.Credentials')) return pick(w.credentials, []) as Row[];
      if (sql.includes('SC_Core_AI_Vector.DDL')) return [pick(w.ddl, { n: 0, newest: '' })] as Row[];
      if (sql.includes('SC_Core_AI_Vector.NER')) return [pick(w.ner, { n: 0, newest: '' })] as Row[];
      if (sql.includes('SC_Core_AI_Vector.Memory')) return [{ n: pick(w.memories, 0) }] as Row[];
      if (sql.includes('%Dictionary.CompiledParameter')) return pick(w.versions, []) as Row[];
      throw new Error(`unexpected ${sql}`);
    },
  };
}

function fakeNative(w: World): NativeClient {
  return {
    callValue: (cls: string, method: string) => {
      if (cls === '%Dictionary.CompiledClass') return w.refreshInstalled === false ? 0n : 1n;
      if (method === 'StatusJson') {
        if (w.refreshJson instanceof Error) throw w.refreshJson;
        return JSON.stringify(w.refreshJson ?? { configured: 1, running: 0, pending: [], recent: [] });
      }
      throw new Error(`unexpected ${cls}.${method}`);
    },
  } as unknown as NativeClient;
}

const CONFIGURED = [
  { vendor: 'azure', enabled: 1, modelName: 'gpt-4.1-2025-04-14', llmName: 'gpt-4.1', embeddingName: 'text-embedding-3-large' },
];

const allVersions = () => allSystemClasses().map((c) => ({ parent: c.name, v: SYSTEM_VERSION }));

describe('credential status (non-secret columns only)', () => {
  it('never selects a key or endpoint column', () => {
    expect(CREDENTIAL_STATUS_SQL).not.toMatch(/apiKey|apiEndpoint|\*/i);
    expect(CREDENTIAL_STATUS_SQL).toMatch(/vendor, enabled, modelName, llmDeployment_name AS llmName, embeddingDeployment_name AS embeddingName/);
  });

  it('maps the row; enabled false is configured-but-disabled', async () => {
    expect(await readCredentialStatus(fakeSql({ credentials: CONFIGURED }))).toEqual({
      installed: true,
      configured: true,
      enabled: true,
      vendor: 'azure',
      modelName: 'gpt-4.1-2025-04-14',
      llmDeployment: { name: 'gpt-4.1' },
      embeddingDeployment: { name: 'text-embedding-3-large' },
    });
    const off = await readCredentialStatus(fakeSql({ credentials: [{ ...CONFIGURED[0], enabled: 0 }] }));
    expect(off).toMatchObject({ configured: true, enabled: false });
  });

  it('no row → installed but not configured; no AI Assistant tables → not installed; neither throws', async () => {
    expect(await readCredentialStatus(fakeSql({ credentials: [] }))).toMatchObject({ installed: true, configured: false });
    const missing = await readCredentialStatus(fakeSql({ credentials: new Error('Table SC_Core_AI_Data.Credentials not found') }));
    expect(missing).toMatchObject({ installed: false, configured: false, enabled: false, vendor: null });
    // SCO could not be asked: nothing says the package is missing, so it is not reported missing.
    const down = await readCredentialStatus(fakeSql({ credentials: new Error('request failed: ECONNREFUSED') }));
    expect(down).toMatchObject({ installed: true, configured: false });
  });
});

describe('refreshStatusFrom', () => {
  const row = (outcome: string, extra: Record<string, unknown> = {}) => ({
    triggers: 'sample-data',
    startedAt: '2026-10-15 14:05:00.123',
    finishedAt: '2026-10-15 14:06:10',
    outcome,
    outcomeText: '',
    ...extra,
  });

  it('up-to-date after a successful refresh, with ISO UTC times', () => {
    const s = refreshStatusFrom({ running: 0, pending: [], recent: [row('ok')] }, true);
    expect(s).toMatchObject({
      state: 'up-to-date',
      lastStarted: '2026-10-15T14:05:00.123Z',
      lastFinished: '2026-10-15T14:06:10.000Z',
      lastResult: 'ok',
      pendingTriggers: [],
    });
    expect(s.recent[0]).toEqual({ trigger: 'sample-data', startedAt: '2026-10-15T14:05:00.123Z', finishedAt: '2026-10-15T14:06:10.000Z', result: 'ok' });
  });

  it('running wins over pending; pending triggers are de-duplicated', () => {
    expect(refreshStatusFrom({ running: 1, pending: ['integration', 'integration'], recent: [row('running')] }, true)).toMatchObject({
      state: 'running',
      pendingTriggers: ['integration'],
    });
    expect(refreshStatusFrom({ running: 0, pending: ['sample-data'], recent: [] }, true).state).toBe('pending');
  });

  it('failed shows the reason; waiting names SCO\'s own index task', () => {
    const failed = refreshStatusFrom({ running: 0, pending: [], recent: [row('failed', { outcomeText: 'ERROR #5002' })] }, true);
    expect(failed).toMatchObject({ state: 'failed', lastResult: 'failed: ERROR #5002' });
    const waiting = refreshStatusFrom({ running: 1, pending: [], recent: [row('waiting', { finishedAt: '' })] }, true);
    expect(waiting).toMatchObject({ state: 'running', lastResult: "waiting for SCO's own index task", lastFinished: null });
  });

  it('no credentials → not-configured even with history; classes missing → unknown', () => {
    expect(refreshStatusFrom({ running: 0, pending: [], recent: [row('ok')] }, false).state).toBe('not-configured');
    expect(refreshStatusFrom(null, true)).toMatchObject({ state: 'unknown', recent: [], pendingTriggers: [] });
  });

  it('odbcUtcToIso rejects anything that is not an ODBC timestamp', () => {
    expect(odbcUtcToIso('2026-10-15 15:27:53.45')).toBe('2026-10-15T15:27:53.450Z');
    expect(odbcUtcToIso('')).toBeNull();
    expect(odbcUtcToIso(0)).toBeNull();
    expect(odbcUtcToIso('67858,55631')).toBeNull();
  });
});

describe('readAiAssistantStatus', () => {
  it('assembles credentials, index, refresh and the system-class version', async () => {
    const s = await readAiAssistantStatus({
      sql: fakeSql({
        credentials: CONFIGURED,
        ddl: { n: 36, newest: '2026-10-15 15:27:11' },
        ner: { n: 134, newest: '2026-10-15 15:27:53' },
        memories: 2,
        versions: allVersions(),
      }),
      native: fakeNative({}),
    });
    expect(s.index).toEqual({
      ddl: { rows: 36, lastFinished: '2026-10-15T15:27:11.000Z' },
      ner: { rows: 134, lastFinished: '2026-10-15T15:27:53.000Z' },
      systemMemories: 2,
    });
    expect(s.refresh.state).toBe('up-to-date');
    expect(s.workbench).toEqual({ systemClassesVersion: SYSTEM_VERSION, expectedVersion: SYSTEM_VERSION });
  });

  it('an SCO without the AI Assistant degrades to nulls and not-configured, never a throw', async () => {
    const boom = new Error('Table not found');
    const s = await readAiAssistantStatus({
      sql: fakeSql({ credentials: boom, ddl: boom, ner: boom, memories: boom, versions: boom }),
      native: fakeNative({ refreshInstalled: false }),
    });
    expect(s.credentials.configured).toBe(false);
    expect(s.index).toEqual({ ddl: { rows: null, lastFinished: null }, ner: { rows: null, lastFinished: null }, systemMemories: null });
    expect(s.refresh.state).toBe('not-configured');
    expect(s.workbench.systemClassesVersion).toBeNull();
  });

  it('the version is the CORE classes\' (the AI classes are optional); a missing core class makes it null', async () => {
    const withoutAi = allVersions().filter((v) => !AI_SYSTEM_CLASSES.some((c) => c.name === v.parent));
    const s1 = await readAiAssistantStatus({ sql: fakeSql({ credentials: CONFIGURED, versions: withoutAi }), native: fakeNative({}) });
    expect(s1.workbench.systemClassesVersion).toBe(SYSTEM_VERSION);
    const withoutCore = allVersions().filter((v) => v.parent !== CORE_SYSTEM_CLASSES[0]!.name);
    const s2 = await readAiAssistantStatus({ sql: fakeSql({ credentials: CONFIGURED, versions: withoutCore }), native: fakeNative({}) });
    expect(s2.workbench.systemClassesVersion).toBeNull();
  });

  it('a Native failure reading the refresh state → unknown, the rest still answers', async () => {
    const s = await readAiAssistantStatus({
      sql: fakeSql({ credentials: CONFIGURED, versions: allVersions() }),
      native: fakeNative({ refreshJson: new Error('COMMUNICATION LINK ERROR') }),
    });
    expect(s.refresh.state).toBe('unknown');
    expect(s.credentials.enabled).toBe(true);
  });
});

describe('GET /api/ai-assistant/status', () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  function start(w: World): string {
    const iris = { atelier: fakeSql(w), native: fakeNative(w) } as unknown as IrisServices;
    const app = express();
    app.use('/api/ai-assistant', createAiAssistantRouter(iris, {} as Env));
    app.use(errorEnvelope(false));
    server = app.listen(0);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('answers the AiAssistantStatus shape, with no secret anywhere in it', async () => {
    const base = start({ credentials: [{ ...CONFIGURED[0], apiKey: 'sk-SHOULD-NEVER-APPEAR' }], versions: allVersions() });
    const res = await fetch(`${base}/api/ai-assistant/status`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('sk-SHOULD-NEVER-APPEAR');
    const body = JSON.parse(text);
    expect(Object.keys(body)).toEqual(['credentials', 'index', 'refresh', 'workbench']);
    expect(Object.keys(body.credentials).sort()).toEqual(['configured', 'embeddingDeployment', 'enabled', 'installed', 'llmDeployment', 'modelName', 'vendor']);
  });

  it('only GET /status exists (no refresh button, no credentials endpoint)', async () => {
    const base = start({});
    expect((await fetch(`${base}/api/ai-assistant/status`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${base}/api/ai-assistant/refresh`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${base}/api/ai-assistant/credentials`)).status).toBe(404);
  });
});

describe('aiCredentialsState (for the deploy plan)', () => {
  const q = (answer: () => unknown): SqlQuerier => ({ query: async <R>() => answer() as R[] });
  it('configured only with an enabled row', async () => {
    expect(await aiCredentialsState(q(() => CONFIGURED))).toBe('configured');
    expect(await aiCredentialsState(q(() => [{ ...CONFIGURED[0], enabled: 0 }]))).toBe('not-configured');
    expect(await aiCredentialsState(q(() => []))).toBe('not-configured');
  });
  it('no AI Assistant tables → not-installed (a different fix from no credentials); SCO unreachable or anything else → unknown', async () => {
    const thrower = (m: string) => q(() => {
      throw new Error(m);
    });
    expect(await aiCredentialsState(thrower("SCO query failed: ERROR #5540: SQLCODE: -30 Message: Table 'SC_CORE_AI_DATA.CREDENTIALS' not found"))).toBe('not-installed');
    expect(await aiCredentialsState(thrower('request failed after 3 attempts: ECONNREFUSED'))).toBe('unknown');
    expect(await aiCredentialsState(thrower('SQLCODE: -99 Privilege violation'))).toBe('unknown');
  });
});
