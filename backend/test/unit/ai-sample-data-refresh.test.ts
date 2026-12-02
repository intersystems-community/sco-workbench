/**
 * The sample-data load files an AI context refresh request once rows are in
 * (design §14.3), best-effort: the request can never fail or change the load.
 */
import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createSampleDataRouter, requestRefreshAfterLoad, type RowsAddedHook } from '../../src/server/sample-data-routes.js';
import { errorEnvelope } from '../../src/server/error-middleware.js';
import { createFakeScDataIris } from './helpers/fake-sc-data-iris.js';
import type { ScDataLoadDeps } from '../../src/iris/sc-data-load-ops.js';

const scratch: string[] = [];
let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

function setWith(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'ai-sample-'));
  scratch.push(root);
  mkdirSync(join(root, 'Test1'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, 'Test1', name), text);
  return root;
}

const CARRIERS = 'ID,Name,Type,Status\nCAR-1,Speedy,Road,Active\nCAR-2,Slow,Road,Active\n';

function start(dir: string, deps: ScDataLoadDeps, hook: RowsAddedHook): string {
  const app = express();
  app.use(express.json());
  app.use('/api/sample-data', createSampleDataRouter(dir, deps, hook));
  app.use(errorEnvelope(false));
  server = app.listen(0);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function load(base: string) {
  const res = await fetch(`${base}/api/sample-data/load`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folder: 'Test1' }),
  });
  return { status: res.status, body: (await res.json()) as { totalRows: number; ok: boolean } };
}

describe('sample-data load → AI context refresh request', () => {
  it('a load that added rows requests a refresh once, with the folder and row count', async () => {
    const calls: [string, number][] = [];
    const base = start(setWith({ 'carriers.csv': CARRIERS }), createFakeScDataIris().deps, async (_iris, folder, rows) => {
      calls.push([folder, rows]);
    });
    const r = await load(base);
    expect(r.status).toBe(200);
    expect(r.body.totalRows).toBe(2);
    expect(calls).toEqual([['Test1', 2]]);
  });

  it('a load that added nothing (every uid already there) does not request one', async () => {
    const calls: unknown[] = [];
    const fake = createFakeScDataIris({ existing: { Carrier: ['CAR-1', 'CAR-2'] } });
    const base = start(setWith({ 'carriers.csv': CARRIERS }), fake.deps, async () => {
      calls.push(1);
    });
    const r = await load(base);
    expect(r.body.totalRows).toBe(0);
    expect(calls).toEqual([]);
  });

  it('a hook that throws never fails the load', async () => {
    const base = start(setWith({ 'carriers.csv': CARRIERS }), createFakeScDataIris().deps, async () => {
      throw new Error('SCO went away');
    });
    const r = await load(base);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, totalRows: 2 });
  });

  it('the default hook files a "sample-data" request through ContextRefresh.Request', async () => {
    const calls: unknown[][] = [];
    const deps = {
      ...createFakeScDataIris().deps,
      native: {
        callValue: (cls: string, method: string, ...args: unknown[]) => {
          calls.push([cls, method, ...args]);
          return cls === '%Dictionary.CompiledClass' ? 1n : 'started';
        },
      },
    } as unknown as ScDataLoadDeps;
    expect(await requestRefreshAfterLoad(deps, 'Test1', 12)).toEqual({ outcome: 'started' });
    expect(calls[1]).toEqual(['SC.Workbench.AI.ContextRefresh', 'Request', 'sample-data', 'Test1: 12 rows added']);
  });
});
