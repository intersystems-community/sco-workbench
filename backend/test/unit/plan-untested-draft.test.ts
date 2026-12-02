/**
 * New SQL on a tested node (edited by hand, or revised with AI) waits as a draft; the SQL in
 * use is unchanged. The plan used to compare only the SQL in use with the deployed revision
 * and read "already up to date". Now it is an Update whose resolution has the assistant test
 * the node with the user and deploy it — as Create does. Testing it first in its Run SQL
 * preview is optional, never a blocker of its own, and needs no SCO AI Assistant (no new SQL).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const sco = {
  version: 0 as number | null,
  installOk: true,
  calls: [] as string[],
  /** Optional classes SCO has: by default every one is current. */
  optional: [] as { name: string; installed: number | null; expected: number; state: 'missing' | 'outdated' | 'current' | 'newer' }[],
};
vi.mock('../../src/process/system-classes.js', async (orig) => ({
  ...(await orig<typeof import('../../src/process/system-classes.js')>()),
  installedSystemVersion: vi.fn(async () => sco.version),
  missingOptionalSystemClasses: vi.fn(async () => sco.optional.filter((o) => o.state === 'missing').map((o) => o.name)),
  optionalSystemClassStates: vi.fn(async () => sco.optional),
  itemJobCount: vi.fn(() => 0),
  installSystemClasses: vi.fn(async () => {
    sco.calls.push('install');
    return sco.installOk ? { ok: true, compiled: ['SC.Workbench.BP.IssueContext'], warnings: [] } : { ok: false, compiled: [], warnings: [], error: 'compile error' };
  }),
  runAdminChange: vi.fn(async (_n: unknown, action: string, item: string) => {
    sco.calls.push(`${action} ${item}`);
    return { ok: true, text: 'OK', ms: 1 };
  }),
}));
vi.mock('../../src/iris/production-ops.js', async (orig) => ({
  ...(await orig<typeof import('../../src/iris/production-ops.js')>()),
  getProductionStatus: () => ({ productionName: 'SC.Production', running: true }),
  listConfigItems: () => [
    { name: 'Queue Issue Analysis', enabled: true, className: 'q' },
    { name: 'Run Issue Analysis', enabled: true, className: 'r' },
    { name: 'EarlyArrivalBP', enabled: true, className: 'SC.Workbench.Process1.BP.EarlyArrivalBPProcess' },
    { name: 'OtherBP', enabled: true, className: 'SC.Workbench.Process2.BP.OtherBPProcess' },
  ],
}));

const { planDeploy } = await import('../../src/process/deploy-planner.js');
const { DeployExecutor } = await import('../../src/process/deploy-executor.js');
const { ProcessService } = await import('../../src/process/process-service.js');
const { generateProcessClass, processClassNames } = await import('../../src/process/process-generator.js');
const { sourceSha } = await import('../../src/process/deploy-planner.js');
const { SYSTEM_VERSION } = await import('../../src/process/system-classes.js');
/** One version behind this Workbench: what an SCO that needs the upgrade has. */
const OLDER = SYSTEM_VERSION - 1;
import { openDatabase } from '../../src/db/sqlite.js';
import { sampleDefinitionInput, sampleLogic } from '../../src/process/sample-process.js';
import type { IrisServices } from '../../src/iris/index.js';
import type { SqlRunner } from '../../src/process/sql/runner.js';

const runner: SqlRunner = { run: async () => ({ ok: true, columns: [], rows: [], ms: 1 }), prepareError: async () => null, now: async () => '2026-10-19 10:00:00' };

function setup() {
  let classSource = '';
  const iris = {
    atelier: {
      readClass: async () => classSource,
      importAndCompile: vi.fn(async (name: string) => {
        sco.calls.push(`compile ${name}`);
        return { ok: true, errors: [] };
      }),
      query: async (sql: string) => {
        if (/PoolSize FROM Ens_Config\.Item/.test(sql)) return [{ PoolSize: 2 }];
        if (/COUNT\(\*\) AS c/.test(sql)) return [{ c: 0 }];
        if (/CompiledClass WHERE Name = \?/.test(sql)) return [{ Name: 'SC.Data.SupplyShipment', SqlSchemaName: 'SC_Data', SqlTableName: 'SupplyShipment' }];
        if (/impactedObjectId AS id/.test(sql)) return [{ id: 'SS-1', issue: 'I-1' }];
        return [];
      },
    },
    native: { withFreshConnection: async <T>(f: (n: unknown) => T) => f({}), callValue: () => '' },
    kpi: { list: async () => [] },
  } as unknown as IrisServices;
  const service = new ProcessService({ iris, db: openDatabase(':memory:'), runner });
  const deploy = (itemName: string, sqlGenerator: 'mock' | 'assistant' = 'mock') => {
    const c = service.create({ ...sampleDefinitionInput(), itemName, sqlGenerator });
    service.repo.setLogic(c.id, sampleLogic(service.record(c.id).definition));
    const rec = service.record(c.id);
    const names = processClassNames(c.id, itemName);
    const g = generateProcessClass(rec.definition, rec.logic, 1, OLDER, names.className);
    service.repo.addRevision({
      caseId: c.id, rev: 1, definition: rec.definition, logic: rec.logic, specJson: g.specJson, bplSource: g.bplSource,
      sourceSha: sourceSha(g.bplSource), systemVersion: OLDER, poolSize: 2, sqlGenerator: 'mock', deployedAt: '2026-10-15T10:00:00Z',
    });
    service.repo.setState(c.id, 'deployed', { currentRev: 1, everDeployed: true });
    return { id: c.id, source: g.bplSource };
  };
  const deps = {
    iris,
    runner,
    service,
    scbi: {} as never,
    deployedItems: () => service.repo.list().filter((c) => c.everDeployed && c.currentRev !== null).map((c) => c.definition.itemName),
  };
  return { iris, service, deploy, deps, setSource: (s: string) => (classSource = s) };
}

describe('a tested node with new SQL waiting for its test', () => {
  beforeEach(() => {
    sco.version = SYSTEM_VERSION;
    sco.installOk = true;
    sco.calls = [];
    sco.optional = [];
  });

  it('unchanged: the plan is up to date', async () => {
    const s = setup();
    const a = s.deploy('EarlyArrivalBP');
    s.setSource(a.source);
    const plan = await planDeploy(s.deps, s.service.record(a.id), s.service.repo.getRevision(a.id, 1));
    expect(plan.mode).toBe('noop');
    expect(plan.blockers).toEqual([]);
  });

  it('edited by hand: not "up to date" but an Update that resolves the node with the assistant (it tests it), no blocker of its own', async () => {
    const s = setup();
    const a = s.deploy('EarlyArrivalBP');
    s.setSource(a.source);
    const nodeId = Object.keys(s.service.record(a.id).logic)[0]!;
    s.service.setAnswers(a.id, nodeId, ['SELECT 1 AS answer']);
    const plan = await planDeploy(s.deps, s.service.record(a.id), s.service.repo.getRevision(a.id, 1));
    expect(plan.mode).toBe('update');
    expect(plan.resolve).toEqual([{ nodeId, reason: 're-preview', detail: 'Its SQL was changed since it was tested.' }]);
    expect(plan.blockers.map((b) => b.code)).toEqual(['NEEDS_RESOLUTION']);
    expect(plan.blockers[0]!.detail).toBe(`1 node needs resolving with the Workbench Bot before deploying: ${nodeId}.`);
  });

  it('only testing to do: the SCO AI Assistant is not needed, so it is not configured is no blocker', async () => {
    const s = setup();
    const a = s.deploy('EarlyArrivalBP', 'assistant');
    s.setSource(a.source);
    const nodeId = Object.keys(s.service.record(a.id).logic)[0]!;
    s.service.setAnswers(a.id, nodeId, ['SELECT 1 AS answer']);
    const plan = await planDeploy({ ...s.deps, aiCredentials: async () => 'not-configured' as const }, s.service.record(a.id), s.service.repo.getRevision(a.id, 1));
    expect(plan.resolve.map((r) => r.reason)).toEqual(['re-preview']);
    expect(plan.blockers.map((b) => b.code)).not.toContain('AI_NOT_CONFIGURED');
    expect(plan.warnings.map((w) => w.code)).toContain('AI_NOT_CONFIGURED'); // said, as for a plan that needs no new SQL
  });

  it('reset to the SQL in use: the draft goes, and so does the blocker', async () => {
    const s = setup();
    const a = s.deploy('EarlyArrivalBP');
    s.setSource(a.source);
    const nodeId = Object.keys(s.service.record(a.id).logic)[0]!;
    s.service.setAnswers(a.id, nodeId, ['SELECT 1 AS answer']);
    s.service.setAnswers(a.id, nodeId, null);
    const plan = await planDeploy(s.deps, s.service.record(a.id), s.service.repo.getRevision(a.id, 1));
    expect(plan.blockers.map((x) => x.code)).not.toContain('DRAFT_UNTESTED');
    expect(plan.mode).toBe('noop');
  });
});
