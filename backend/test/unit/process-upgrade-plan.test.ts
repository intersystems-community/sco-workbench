/**
 * System classes older than this Workbench (design §12.6): not a dead end. The
 * deploy plan carries the upgrade as its first action, naming every deployed
 * process it pauses; an unchanged process still gets a plan that only upgrades;
 * and the deploy runs the upgrade (pause → install → recompile → resume) before
 * its own steps, failing cleanly when the upgrade fails.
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
  const deploy = (itemName: string) => {
    const c = service.create({ ...sampleDefinitionInput(), itemName });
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

describe('older system classes: the plan upgrades them instead of blocking', () => {
  beforeEach(() => {
    sco.version = OLDER;
    sco.installOk = true;
    sco.calls = [];
    sco.optional = [];
  });

  it('an unchanged process: no blocker, an upgrade-only plan that names every process it pauses', async () => {
    const s = setup();
    const a = s.deploy('EarlyArrivalBP');
    s.deploy('OtherBP');
    s.setSource(a.source);
    const plan = await planDeploy(s.deps, s.service.record(a.id), s.service.repo.getRevision(a.id, 1));
    expect(plan.blockers.map((b) => b.code)).toEqual([]);
    expect(plan.mode).toBe('noop'); // the process itself did not change
    expect(plan.actions).toEqual([
      expect.objectContaining({ op: 'upgradeSystemClasses', from: OLDER, to: SYSTEM_VERSION, processes: ['EarlyArrivalBP', 'OtherBP'] }),
    ]);
    const w = plan.warnings.find((x) => x.code === 'SYSTEM_UPGRADE')!;
    expect(w.detail).toContain(`v${OLDER} → v${SYSTEM_VERSION}`);
    expect(w.detail).toContain('EarlyArrivalBP, OtherBP are paused');
    expect(w.detail).toContain(`the v${OLDER} classes are put back`);
  });

  it('up to date: no upgrade action at all', async () => {
    sco.version = SYSTEM_VERSION;
    const s = setup();
    const a = s.deploy('EarlyArrivalBP');
    const plan = await planDeploy(s.deps, s.service.record(a.id), s.service.repo.getRevision(a.id, 1));
    expect(plan.actions.map((x) => x.op)).not.toContain('upgradeSystemClasses');
    expect(plan.warnings.map((x) => x.code)).not.toContain('SYSTEM_UPGRADE');
  });

  it('deploying runs the upgrade first: pause every process, install, recompile them, resume', async () => {
    const s = setup();
    const a = s.deploy('EarlyArrivalBP');
    s.deploy('OtherBP');
    s.setSource(a.source);
    const ex = new DeployExecutor(s.deps);
    const plan = await ex.plan(a.id);
    const r = await ex.deploy(a.id, plan.planHash);
    expect(r.ok, r.error).toBe(true);
    // The phases matter (the processes' own order does not): every pause, then install,
    // then every recompile, then every resume.
    const phase = (c: string) => (c.startsWith('disable') ? 0 : c === 'install' ? 1 : c.startsWith('compile') ? 2 : 3);
    expect(sco.calls.map(phase)).toEqual([0, 0, 1, 2, 2, 3, 3]);
    expect([...sco.calls].sort()).toEqual([
      'compile SC.Workbench.Process1.BP.EarlyArrivalBPProcess',
      'compile SC.Workbench.Process2.BP.OtherBPProcess',
      'disable EarlyArrivalBP',
      'disable OtherBP',
      'enable EarlyArrivalBP',
      'enable OtherBP',
      'install',
    ]);
    expect(r.steps.find((x) => x.op === 'upgradeSystemClasses')).toEqual(expect.objectContaining({ status: 'ok', detail: `Upgraded the SCO Workbench system classes v${OLDER} → v${SYSTEM_VERSION}.` }));
  });

  it('a failed upgrade fails the deploy, says the previous classes are back, and resumes the processes', async () => {
    sco.installOk = false;
    const s = setup();
    const a = s.deploy('EarlyArrivalBP');
    s.setSource(a.source);
    const ex = new DeployExecutor(s.deps);
    const plan = await ex.plan(a.id);
    const r = await ex.deploy(a.id, plan.planHash);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Upgrading the SCO Workbench system classes failed (the previous ones are back in place)');
    expect(sco.calls).toContain('enable EarlyArrivalBP');
  });
});

describe('optional support classes are versioned one by one', () => {
  beforeEach(() => {
    sco.version = SYSTEM_VERSION;
    sco.installOk = true;
    sco.calls = [];
    sco.optional = [
      { name: 'SC.Workbench.AI.Generate', installed: 1, expected: 2, state: 'outdated' },
      { name: 'SC.Workbench.AI.EntitySearch', installed: null, expected: 1, state: 'missing' },
      { name: 'SC.Workbench.AI.ContextRefresh', installed: 1, expected: 1, state: 'current' },
      { name: 'SC.Workbench.Integration.Batch', installed: 4, expected: 1, state: 'newer' },
    ];
  });

  it('an unchanged process still gets a plan that installs the missing and updates the outdated ones, pausing nothing', async () => {
    const s = setup();
    const a = s.deploy('EarlyArrivalBP');
    s.setSource(a.source);
    const plan = await planDeploy(s.deps, s.service.record(a.id), s.service.repo.getRevision(a.id, 1));
    expect(plan.mode).toBe('noop');
    expect(plan.actions).toEqual([
      expect.objectContaining({ op: 'ensureSystemClasses', classes: ['SC.Workbench.AI.EntitySearch', 'SC.Workbench.AI.Generate'] }),
    ]);
    expect(plan.actions[0]!.detail).toBe(
      'SCO Workbench support classes for the SCO AI Assistant and data integration: install SC.Workbench.AI.EntitySearch; update SC.Workbench.AI.Generate v1 → v2 (no process is paused).',
    );
    expect(plan.actions.map((x) => x.op)).not.toContain('upgradeSystemClasses');
  });

  it('deploying compiles exactly those classes: no core class, no pause', async () => {
    const s = setup();
    const a = s.deploy('EarlyArrivalBP');
    s.setSource(a.source);
    const ex = new DeployExecutor(s.deps);
    const plan = await ex.plan(a.id);
    const r = await ex.deploy(a.id, plan.planHash);
    expect(r.ok, r.error).toBe(true);
    expect([...sco.calls].sort()).toEqual(['compile SC.Workbench.AI.EntitySearch', 'compile SC.Workbench.AI.Generate']);
  });

  it('all current (or newer: never downgraded): no action', async () => {
    sco.optional = sco.optional.map((o) => (o.state === 'newer' ? o : { ...o, installed: o.expected, state: 'current' as const }));
    const s = setup();
    const a = s.deploy('EarlyArrivalBP');
    s.setSource(a.source);
    const plan = await planDeploy(s.deps, s.service.record(a.id), s.service.repo.getRevision(a.id, 1));
    expect(plan.actions).toEqual([]);
  });
});
