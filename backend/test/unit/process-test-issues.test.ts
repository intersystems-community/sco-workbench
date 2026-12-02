import { describe, it, expect, vi, beforeEach } from 'vitest';
import { openDatabase } from '../../src/db/sqlite.js';
import { ProcessService } from '../../src/process/process-service.js';
import { createTestIssue, deleteTestIssue, listTestIssues, rerunTestIssue, testIssuePrefix } from '../../src/process/test-issues.js';
import type { ProcessRuntime } from '../../src/process/runtime.js';
import type { IrisServices } from '../../src/iris/index.js';
import type { SqlRunner } from '../../src/process/sql/runner.js';
import { NotFoundError, ValidationError } from '../../src/iris/iris-error.js';
import { sampleDefinitionInput } from '../../src/process/sample-process.js';

const runner: SqlRunner = { run: async () => ({ ok: true, columns: [], rows: [], ms: 1 }), prepareError: async () => null, now: async () => '2026-10-15 09:30:00' };

function setup(opts: { recordExists?: boolean; runFails?: boolean } = {}) {
  const sql: Array<{ sql: string; params: unknown[] }> = [];
  const query = vi.fn(async (s: string, params: unknown[] = []) => {
    sql.push({ sql: s, params });
    if (/CompiledClass WHERE Name = \?/.test(s)) return [{ Name: 'SC.Data.SupplyShipment', SqlSchemaName: 'SC_Data', SqlTableName: 'SupplyShipment' }];
    if (/COUNT\(\*\) AS n FROM SC_Data\.SupplyShipment/.test(s)) return [{ n: opts.recordExists === false ? 0 : 1 }];
    if (/FROM SC_Data\.Issue WHERE uid %STARTSWITH/.test(s)) {
      return [
        { ID: 9, uid: `${testIssuePrefix('1')}B`, impactedObjectId: 'SS-2', status: 'closed', severity: 0, urgency: 2, description: '', recordCreatedTime: '2026-10-15 09:31:00' },
        { ID: 8, uid: `${testIssuePrefix('1')}A`, impactedObjectId: 'SS-1', status: 'open', severity: 3, urgency: 1, description: 'x', recordCreatedTime: '2026-10-15 09:30:00' },
      ];
    }
    if (/FROM SC_Core_Data_Internal\.IssueAnalysis WHERE issueId %INLIST/.test(s)) {
      return [
        { ID: 21, issueId: 8, status: 'completed', recommendation: 'Expedite' },
        { ID: 20, issueId: 8, status: 'failed', recommendation: '' },
      ];
    }
    if (/SELECT ID FROM SC_Data\.Issue WHERE uid = \?/.test(s)) return params[0] === `${testIssuePrefix('1')}GONE` ? [] : [{ ID: 8 }];
    if (/AS status FROM SC_Data\.Issue WHERE uid = \?/.test(s)) {
      const uid = String(params[0]);
      return uid.endsWith('GONE') ? [] : [{ status: uid.endsWith('CLOSED') ? 'Closed' : 'open' }];
    }
    if (/SELECT ID FROM SC_Core_Data_Internal\.IssueAnalysis WHERE issueId = \?/.test(s)) return [{ ID: 20 }, { ID: 21 }];
    return [];
  });
  const iris = { atelier: { query } } as unknown as IrisServices;
  const service = new ProcessService({ iris, db: openDatabase(':memory:'), runner });
  const scbi = {
    createIssue: vi.fn(async (_issue: Record<string, unknown>) => ({})),
    deleteIssue: vi.fn(async () => ({})),
    runIssueAnalysis: vi.fn(async () => {
      if (opts.runFails) throw new Error('SCO answered 500');
      return { status: 'created' };
    }),
  };
  const rt = { service, scbi } as unknown as ProcessRuntime;
  const c = service.createSample();
  return { rt, service, scbi, sql, id: c.id };
}

describe('Test tab playground issues', () => {
  let s: ReturnType<typeof setup>;
  beforeEach(() => {
    s = setup();
  });

  it('refuses to test a process that has never been deployed', async () => {
    await expect(createTestIssue(s.rt, s.id, { record: 'SS-1' })).rejects.toThrow(/Deploy ExampleLateSupplyShipment first/);
    expect(s.scbi.createIssue).not.toHaveBeenCalled();
  });

  describe('once deployed', () => {
    beforeEach(() => s.service.repo.setState(s.id, 'deployed', { currentRev: 1, everDeployed: true }));

    it('creates a prefixed issue on the record for the deployed process, without running it', async () => {
      const out = await createTestIssue(s.rt, s.id, { record: ' SS-1 ', severity: 3, urgency: 1 });
      expect(out).toEqual({ uid: out.uid });
      expect(out.uid.startsWith(testIssuePrefix(s.id))).toBe(true);
      expect(s.scbi.createIssue).toHaveBeenCalledWith(
        expect.objectContaining({ uid: out.uid, impactedObjectType: 'SupplyShipment', impactedObjectId: 'SS-1', severity: 3, urgency: 1, status: 'open' }),
      );
      // No processName: SCO's AnalyzeAllNewIssues would otherwise start a first analysis by itself within a minute.
      expect(s.scbi.createIssue.mock.calls[0]![0]).not.toHaveProperty('processName');
      expect(s.scbi.runIssueAnalysis).not.toHaveBeenCalled();
      // Run names the deployed process itself.
      await rerunTestIssue(s.rt, s.id, out.uid);
      expect(s.scbi.runIssueAnalysis).toHaveBeenCalledWith(out.uid, 'ExampleLateSupplyShipment');
      const other = await createTestIssue(s.rt, s.id, { record: 'SS-1' });
      expect(other.uid).not.toBe(out.uid);
    });

    it('uses the KPI scale (1 most critical … 5 least): defaults to 3 — Medium, and accepts the whole 1–5 range', async () => {
      await createTestIssue(s.rt, s.id, { record: 'SS-1' });
      expect(s.scbi.createIssue).toHaveBeenLastCalledWith(expect.objectContaining({ severity: 3, urgency: 3 }));
      await createTestIssue(s.rt, s.id, { record: 'SS-1', severity: 5, urgency: 4 });
      expect(s.scbi.createIssue).toHaveBeenLastCalledWith(expect.objectContaining({ severity: 5, urgency: 4 }));
    });

    it.each([
      [{}, /record/],
      [{ record: '' }, /record/],
      [{ record: 'SS-1', severity: 6 }, /severity/],
      [{ record: 'SS-1', urgency: 0 }, /urgency/],
      [{ record: 'SS-1', severity: 2.5 }, /severity/],
      [{ record: 'SS-1', description: 'x'.repeat(201) }, /description/],
    ])('rejects %j', async (body, why) => {
      await expect(createTestIssue(s.rt, s.id, body)).rejects.toThrow(why);
      expect(s.scbi.createIssue).not.toHaveBeenCalled();
    });

    it('a renamed process is tested under the name SCO runs it as until the rename is deployed', async () => {
      // The sample itself is read-only: rename a copy of it.
      const copy = s.service.duplicate(s.id, 'MyLateShipment');
      s.service.repo.setState(copy.id, 'deployed', { currentRev: 1, everDeployed: true });
      const rec = s.service.record(copy.id);
      s.service.repo.addRevision({
        caseId: copy.id, rev: 1, definition: rec.definition, logic: {}, specJson: '{}', bplSource: '', sourceSha: 'x', systemVersion: 4, poolSize: 2, sqlGenerator: 'mock', deployedAt: '2026-10-20T10:00:00Z',
      });
      s.service.update(copy.id, { ...rec.definition, itemName: 'RenamedBP' });
      const out = await createTestIssue(s.rt, copy.id, { record: 'SS-1' });
      await rerunTestIssue(s.rt, copy.id, out.uid);
      expect(s.scbi.runIssueAnalysis).toHaveBeenCalledWith(out.uid, 'MyLateShipment');
    });

    it('refuses a record that does not exist, before creating anything', async () => {
      const t = setup({ recordExists: false });
      t.service.repo.setState(t.id, 'deployed', { currentRev: 1, everDeployed: true });
      await expect(createTestIssue(t.rt, t.id, { record: 'nope' })).rejects.toThrow(/There is no SupplyShipment with uid nope/);
      expect(t.scbi.createIssue).not.toHaveBeenCalled();
    });

    it('a Run that SCO refuses says why', async () => {
      const t = setup({ runFails: true });
      t.service.repo.setState(t.id, 'deployed', { currentRev: 1, everDeployed: true });
      const out = await createTestIssue(t.rt, t.id, { record: 'SS-1' });
      await expect(rerunTestIssue(t.rt, t.id, out.uid)).rejects.toThrow('SCO answered 500');
    });

    it('lists its issues newest first with the latest analysis; NULL severity is not 0', async () => {
      const list = await listTestIssues(s.rt, s.id);
      expect(list.map((i) => i.uid)).toEqual([`${testIssuePrefix('1')}B`, `${testIssuePrefix('1')}A`]);
      expect(list[0]).toEqual(expect.objectContaining({ status: 'closed', severity: null, description: null, analysis: null }));
      expect(list[1]!.status).toBe('open');
      expect(list[1]!.analysis).toEqual({ id: 21, status: 'completed', recommendation: 'Expedite' });
      expect(s.sql.find((q) => /%STARTSWITH/.test(q.sql))!.params).toEqual([testIssuePrefix(s.id)]);
    });

    it('re-runs and deletes only its own issues', async () => {
      await expect(rerunTestIssue(s.rt, s.id, 'ISSUE-1009')).rejects.toThrow(ValidationError);
      await expect(rerunTestIssue(s.rt, s.id, `${testIssuePrefix('99')}X`)).rejects.toThrow(/not a test issue of this process/);
      await expect(deleteTestIssue(s.rt, s.id, 'ISSUE-1009')).rejects.toThrow(ValidationError);
      expect(s.scbi.runIssueAnalysis).not.toHaveBeenCalled();
      expect(s.scbi.deleteIssue).not.toHaveBeenCalled();
      await rerunTestIssue(s.rt, s.id, `${testIssuePrefix(s.id)}A`);
      expect(s.scbi.runIssueAnalysis).toHaveBeenCalledWith(`${testIssuePrefix(s.id)}A`, 'ExampleLateSupplyShipment');
    });

    it('a closed issue is never run: the reason is given before SCO is asked', async () => {
      await expect(rerunTestIssue(s.rt, s.id, `${testIssuePrefix(s.id)}CLOSED`)).rejects.toThrow(
        `${testIssuePrefix(s.id)}CLOSED is closed: SCO never analyses a closed issue again. Create a new test issue to test again.`,
      );
      await expect(rerunTestIssue(s.rt, s.id, `${testIssuePrefix(s.id)}GONE`)).rejects.toThrow(/does not exist/);
      expect(s.scbi.runIssueAnalysis).not.toHaveBeenCalled();
    });

    it('deletes the run steps and analyses before the issue', async () => {
      await deleteTestIssue(s.rt, s.id, `${testIssuePrefix(s.id)}A`);
      const deletes = s.sql.filter((q) => /^DELETE/.test(q.sql)).map((q) => `${q.sql.split(' WHERE')[0]} ${JSON.stringify(q.params)}`);
      expect(deletes).toEqual([
        'DELETE FROM SC_Workbench_BP.RunStep [20]',
        'DELETE FROM SC_Workbench_BP.RunStep [21]',
        'DELETE FROM SC_Core_Data_Internal.IssueAnalysis [8]',
      ]);
      expect(s.scbi.deleteIssue).toHaveBeenCalledWith(`${testIssuePrefix(s.id)}A`);
      await expect(deleteTestIssue(s.rt, s.id, `${testIssuePrefix(s.id)}GONE`)).rejects.toThrow(NotFoundError);
    });
  });

  it('the sample is the only seeded process and is named as documented', () => {
    expect(sampleDefinitionInput().itemName).toBe('ExampleLateSupplyShipment');
  });
});
