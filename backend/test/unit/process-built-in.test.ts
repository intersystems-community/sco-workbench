/**
 * The shipped sample is a read-only built-in (like SCO's built-in cubes): its
 * design never changes and it is never deleted; Duplicate makes a copy to change.
 * Testing, deploying and running it stay allowed.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { openDatabase } from '../../src/db/sqlite.js';
import { ProcessService } from '../../src/process/process-service.js';
import { DeployExecutor } from '../../src/process/deploy-executor.js';
import { ReadOnlyError } from '../../src/iris/iris-error.js';
import type { IrisServices } from '../../src/iris/index.js';
import type { SqlRunner } from '../../src/process/sql/runner.js';

const runner: SqlRunner = {
  run: async () => ({ ok: true, columns: ['answer'], rows: [{ answer: 1 }], ms: 1 }),
  prepareError: async () => null,
  now: async () => '2026-10-21 10:00:00',
};
/** Never reached: every refusal happens before SCO is asked anything. */
const iris = new Proxy({}, { get: () => { throw new Error('SCO must not be called'); } }) as unknown as IrisServices;

describe('the built-in sample is read-only', () => {
  let svc: ProcessService;
  let sampleId: string;
  beforeEach(() => {
    svc = new ProcessService({ iris, db: openDatabase(':memory:'), runner });
    sampleId = svc.createSample().id;
  });

  it('the sample is built in; a process made by the user, and a duplicate of the sample, are not', () => {
    expect(svc.get(sampleId).builtIn).toBe(true);
    expect(svc.list().find((p) => p.id === sampleId)!.builtIn).toBe(true);
    const copy = svc.duplicate(sampleId, 'MyLateShipment');
    expect(copy.builtIn).toBe(false);
    expect(copy.nodeLogic).toEqual(svc.get(sampleId).nodeLogic);
    // The copy can change.
    const d = svc.record(copy.id).definition;
    expect(svc.update(copy.id, { ...d, description: 'mine' }).definition.description).toBe('mine');
  });

  it.each([
    ['save the canvas', (s: ProcessService, id: string) => s.update(id, { ...s.record(id).definition, description: 'changed' })],
    ['switch to another version', (s: ProcessService, id: string) => s.restoreVersion(id, 1)],
    ['rename a result variable', (s: ProcessService, id: string) => s.patchLogic(id, 'n2', { variableName: 'renamed' })],
    ['edit the decision SQL', (s: ProcessService, id: string) => s.setAnswers(id, 'n2', ['SELECT 1 AS answer'])],
    ['store summaries', (s: ProcessService, id: string) => s.setSummaries(id, 'n2', { decision: 'x' })],
    ['clear a decision', (s: ProcessService, id: string) => s.clearLogic(id, 'n2')],
    ['add a named output', (s: ProcessService, id: string) => s.addOutput(id, 'n8', { name: 'x', type: 'string', orderBy: [{ column: 'uid', dir: 'asc' }] })],
  ])('refuses to %s, saying to duplicate it', (_what, write) => {
    const before = JSON.stringify(svc.record(sampleId));
    expect(() => write(svc, sampleId)).toThrow(ReadOnlyError);
    expect(() => write(svc, sampleId)).toThrow('ExampleLateSupplyShipment is a read-only built-in sample. Duplicate it to make your own version to change.');
    expect(JSON.stringify(svc.record(sampleId))).toBe(before);
  });

  it('refuses to generate SQL or edit the rows SQL (async writes), before asking SCO', async () => {
    await expect(svc.generate(sampleId, 'n2', { question: 'q', shape: 'scalar' })).rejects.toThrow(ReadOnlyError);
    await expect(svc.setEvidence(sampleId, 'n2', 'SELECT uid FROM SC_Data.SupplyShipment')).rejects.toThrow(ReadOnlyError);
  });

  it('is never deleted: the delete plan says why, and the delete itself is refused', async () => {
    const ex = new DeployExecutor({ iris, runner, service: svc, scbi: {} as never, deployedItems: () => [] });
    const plan = await ex.deletePlan(sampleId);
    expect(plan.blockers).toEqual([expect.objectContaining({ code: 'BUILT_IN', detail: expect.stringContaining('Duplicate it') })]);
    expect(() => ex.delete(sampleId)).toThrow(ReadOnlyError);
    expect(svc.record(sampleId).state).not.toBe('deleted');
  });
});

describe('migration: an existing sample becomes the built-in', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wb-builtin-'));
    return () => rmSync(dir, { recursive: true, force: true });
  });

  it('a database from before the flag: the sample is marked, other processes are not', () => {
    const path = join(dir, 'old.db');
    const old = new Database(path);
    old.exec(`CREATE TABLE process_cases (
      id INTEGER PRIMARY KEY AUTOINCREMENT, case_uid TEXT NOT NULL UNIQUE, item_name TEXT NOT NULL, state TEXT NOT NULL,
      definition_json TEXT NOT NULL, logic_json TEXT NOT NULL, drafts_json TEXT NOT NULL, current_rev INTEGER,
      ever_deployed INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT)`);
    const insert = old.prepare(`INSERT INTO process_cases (case_uid, item_name, state, definition_json, logic_json, drafts_json, created_at, updated_at) VALUES (?, ?, 'draft', '{}', '{}', '{}', 'now', 'now')`);
    insert.run('u1', 'SampleLateSupplyShipment');
    insert.run('u2', 'MyProcess');
    old.close();

    const db = openDatabase(path);
    const rows = db.prepare('SELECT item_name, built_in FROM process_cases ORDER BY id').all();
    expect(rows).toEqual([
      { item_name: 'SampleLateSupplyShipment', built_in: 1 },
      { item_name: 'MyProcess', built_in: 0 },
    ]);
    db.close();
  });
});
