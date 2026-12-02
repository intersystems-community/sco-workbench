/**
 * Renaming a deployed process, or changing its impacted object type, is never
 * blocked. The plan lists the KPIs and open issues that use the deployed name or
 * type, the user must answer whether the deploy updates them, and a rename runs
 * as: new class + item, verified, [dependencies], then the old item retired.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const sco = {
  calls: [] as string[],
  items: [] as { name: string; enabled: boolean; className: string }[],
  kpis: [] as { name: string; baseObject?: string; analysisService?: string; label?: string }[],
  /** Open issues routed to a process: uid, type, processName. */
  issues: [] as { uid: string; impactedObjectType: string; processName: string; status: string }[],
  compileFails: false,
  removeFails: false,
};
vi.mock('../../src/process/system-classes.js', async (orig) => ({
  ...(await orig<typeof import('../../src/process/system-classes.js')>()),
  installedSystemVersion: vi.fn(async () => (await orig<typeof import('../../src/process/system-classes.js')>()).SYSTEM_VERSION),
  missingOptionalSystemClasses: vi.fn(async () => []),
  optionalSystemClassStates: vi.fn(async () => []),
  itemJobCount: vi.fn(() => 0),
  runAdminChange: vi.fn(async (_n: unknown, action: string, item: string) => {
    sco.calls.push(`${action} ${item}`.trim());
    const it = sco.items.find((i) => i.name === item);
    if (it && action === 'disable') it.enabled = false;
    if (it && action === 'enable') it.enabled = true;
    return { ok: true, text: 'OK', ms: 1 };
  }),
}));
vi.mock('../../src/iris/production-ops.js', async (orig) => ({
  ...(await orig<typeof import('../../src/iris/production-ops.js')>()),
  getProductionStatus: () => ({ productionName: 'SC.Production', running: true }),
  listConfigItems: () => [
    { name: 'Queue Issue Analysis', enabled: true, className: 'q' },
    { name: 'Run Issue Analysis', enabled: true, className: 'r' },
    ...sco.items.map((i) => ({ ...i })),
  ],
  addOrUpdateConfigItem: (_n: unknown, _x: unknown, o: { name: string; className: string; enabled: boolean }) => {
    sco.calls.push(`addItem ${o.name}`);
    const it = sco.items.find((i) => i.name === o.name);
    if (it) Object.assign(it, { className: o.className, enabled: o.enabled });
    else sco.items.push({ name: o.name, className: o.className, enabled: o.enabled });
    return { ok: true, message: '' };
  },
  removeConfigItem: (_n: unknown, _x: unknown, _p: string, name: string) => {
    sco.calls.push(`removeItem ${name}`);
    if (sco.removeFails) return { ok: false, message: 'locked' };
    sco.items = sco.items.filter((i) => i.name !== name);
    return { ok: true, message: '' };
  },
}));

const { planDeploy, sourceSha } = await import('../../src/process/deploy-planner.js');
const { DeployExecutor } = await import('../../src/process/deploy-executor.js');
const { ProcessService } = await import('../../src/process/process-service.js');
const { generateProcessClass, processClassNames } = await import('../../src/process/process-generator.js');
const { SYSTEM_VERSION } = await import('../../src/process/system-classes.js');
const { findDependencies, updateDependencies } = await import('../../src/process/dependencies.js');
import { openDatabase } from '../../src/db/sqlite.js';
import { sampleDefinitionInput, sampleLogic } from '../../src/process/sample-process.js';
import type { IrisServices } from '../../src/iris/index.js';
import type { SqlRunner } from '../../src/process/sql/runner.js';

const runner: SqlRunner = { run: async () => ({ ok: true, columns: [], rows: [], ms: 1 }), prepareError: async () => null, now: async () => '2026-10-20 10:00:00' };
const OLD = 'ExampleLateSupplyShipment';

function setup() {
  /** Compiled classes in SCO: name → source. */
  const classes = new Map<string, string>();
  const scbi = { setIssueProcess: vi.fn(async (uid: string, processName: string | null) => {
    sco.calls.push(`issue ${uid} → ${processName ?? '(none)'}`);
  }), runIssueAnalysis: vi.fn() };
  const iris = {
    atelier: {
      readClass: async (name: string) => {
        const src = classes.get(name);
        if (src === undefined) {
          const { NotFoundError } = await import('../../src/iris/iris-error.js');
          throw new NotFoundError(`no ${name}`);
        }
        return src;
      },
      importAndCompile: vi.fn(async (name: string, source: string) => {
        sco.calls.push(`compile ${name}`);
        if (sco.compileFails && !name.includes('.Candidate.')) return { ok: false, errors: ['ERROR #5559'] };
        classes.set(name, source);
        return { ok: true, errors: [] };
      }),
      query: async (sql: string, params: unknown[] = []) => {
        if (/PoolSize FROM Ens_Config\.Item/.test(sql)) return [{ PoolSize: 2 }];
        if (/COUNT\(\*\) AS c FROM SC_Data\.Issue WHERE processName/.test(sql)) return [{ c: sco.issues.filter((i) => i.processName === params[0]).length }];
        if (/COUNT\(\*\) AS c/.test(sql)) return [{ c: 0 }];
        if (/SELECT TOP \d+ uid(?:, impactedObjectType)? FROM SC_Data\.Issue WHERE processName = \?/.test(sql)) {
          return sco.issues.filter((i) => i.processName === params[0] && i.status !== 'closed').map(({ uid, impactedObjectType }) => ({ uid, impactedObjectType }));
        }
        if (/CompiledClass WHERE Name = \?/.test(sql)) {
          if (String(params[0]).endsWith('.Context')) return [{ Super: 'SC.Workbench.BP.IssueContext' }];
          return [{ Name: 'SC.Data.SupplyShipment', SqlSchemaName: 'SC_Data', SqlTableName: 'SupplyShipment' }];
        }
        if (/impactedObjectId AS id/.test(sql)) return [{ id: 'SS-1', issue: 'I-1' }];
        if (/%Dictionary\.ClassDefinition WHERE Name %STARTSWITH/.test(sql)) {
          return [...classes.keys()].filter((k) => k.startsWith(String(params[0]))).map((Name) => ({ Name }));
        }
        return [];
      },
    },
    native: {
      withFreshConnection: async <T>(f: (n: unknown) => T) => f({}),
      callValue: (_c: string, _m: string, pattern: string) => {
        const prefix = pattern.replace(/\*$/, '');
        for (const k of [...classes.keys()]) if (k.startsWith(prefix)) classes.delete(k);
        sco.calls.push(`deleteClasses ${prefix}`);
        return '';
      },
    },
    kpi: {
      list: async () => sco.kpis.map((k) => ({ ...k })),
      get: async (name: string) => sco.kpis.find((k) => k.name === name) ?? null,
      update: vi.fn(async (name: string, def: { analysisService?: string }) => {
        sco.calls.push(`kpi ${name} → ${def.analysisService ?? '(none)'}`);
        const k = sco.kpis.find((x) => x.name === name)!;
        if (def.analysisService === undefined) delete k.analysisService;
        else k.analysisService = def.analysisService;
        return def;
      }),
    },
  } as unknown as IrisServices;
  const service = new ProcessService({ iris, db: openDatabase(':memory:'), runner });
  const c = service.create(sampleDefinitionInput());
  service.repo.setLogic(c.id, sampleLogic(service.record(c.id).definition));
  const rec = service.record(c.id);
  const names = processClassNames(c.id, OLD);
  const g = generateProcessClass(rec.definition, rec.logic, 1, SYSTEM_VERSION, names.className);
  classes.set(names.className, g.bplSource);
  service.repo.addRevision({
    caseId: c.id, rev: 1, definition: rec.definition, logic: rec.logic, specJson: g.specJson, bplSource: g.bplSource,
    sourceSha: sourceSha(g.bplSource), systemVersion: SYSTEM_VERSION, poolSize: 2, sqlGenerator: 'mock', deployedAt: '2026-10-15T10:00:00Z',
  });
  service.repo.setState(c.id, 'deployed', { currentRev: 1, everDeployed: true });
  sco.items.push({ name: OLD, enabled: true, className: names.className });
  const deps = { iris, runner, service, scbi: scbi as never, deployedItems: () => [OLD] };
  const rename = (itemName: string, type?: string) => {
    const d = service.record(c.id).definition;
    return service.update(c.id, { ...d, itemName, ...(type !== undefined ? { binding: { impactedObjectType: type } } : {}) });
  };
  return { id: c.id, service, deps, classes, scbi, rename, oldClass: names.className, newClass: (n: string) => processClassNames(c.id, n).className };
}

beforeEach(() => {
  sco.calls = [];
  sco.items = [];
  sco.kpis = [
    { name: 'LateShipments', baseObject: 'SupplyShipment', analysisService: OLD },
    { name: 'LateOrders', baseObject: 'SalesOrder', analysisService: OLD },
    { name: 'Unrelated', baseObject: 'SupplyShipment', analysisService: 'OtherBP' },
  ];
  sco.issues = [
    { uid: 'ISS-1', impactedObjectType: 'SupplyShipment', processName: OLD, status: 'open' },
    { uid: 'ISS-2', impactedObjectType: 'SalesOrder', processName: OLD, status: 'open' },
    { uid: 'ISS-3', impactedObjectType: 'SupplyShipment', processName: OLD, status: 'closed' },
  ];
  sco.compileFails = false;
  sco.removeFails = false;
});

describe('findDependencies', () => {
  it('a rename: every KPI and open issue on the old name is renamed; closed issues and other KPIs are not touched', async () => {
    const s = setup();
    const d = (await findDependencies(s.deps.iris, { itemName: OLD, impactedObjectType: 'SupplyShipment' }, { itemName: 'LateArrivalBP', impactedObjectType: 'SupplyShipment' }))!;
    expect(d.kpis.map((k) => [k.name, k.change])).toEqual([['LateShipments', 'rename'], ['LateOrders', 'rename']]);
    expect(d.issues).toEqual([expect.objectContaining({ change: 'rename', count: 2, sample: ['ISS-1', 'ISS-2'] })]);
    expect(d.summary).toBe(`The process is renamed "${OLD}" → "LateArrivalBP".`);
    expect(d.ifLeft).toContain(`"${OLD}" is removed from the production by this deploy`);
  });

  it('a type change: what the new type no longer takes is detached, the rest left alone', async () => {
    const s = setup();
    const d = (await findDependencies(s.deps.iris, { itemName: OLD, impactedObjectType: 'SupplyShipment' }, { itemName: OLD, impactedObjectType: 'SalesOrder' }))!;
    expect(d.kpis.map((k) => [k.name, k.change])).toEqual([['LateShipments', 'detach']]);
    expect(d.kpis[0]!.detail).toContain('will analyse SalesOrder issues');
    expect(d.issues).toEqual([expect.objectContaining({ change: 'detach', count: 1, sample: ['ISS-1'] })]);
  });

  it('rename + type change at once: fitting ones renamed, the others detached', async () => {
    const s = setup();
    const d = (await findDependencies(s.deps.iris, { itemName: OLD, impactedObjectType: 'SupplyShipment' }, { itemName: 'OrderBP', impactedObjectType: 'SalesOrder' }))!;
    expect(d.kpis.map((k) => [k.name, k.change])).toEqual([['LateShipments', 'detach'], ['LateOrders', 'rename']]);
    expect(d.issues.map((g) => [g.change, g.sample])).toEqual([['rename', ['ISS-2']], ['detach', ['ISS-1']]]);
  });

  it('no change: no dependencies at all', async () => {
    const s = setup();
    expect(await findDependencies(s.deps.iris, { itemName: OLD, impactedObjectType: 'SupplyShipment' }, { itemName: OLD, impactedObjectType: 'SupplyShipment' })).toBeNull();
  });

  it('updating keeps the rest of the KPI and re-checks it has not been changed meanwhile', async () => {
    const s = setup();
    sco.kpis[0]!.label = 'Late shipments';
    const d = (await findDependencies(s.deps.iris, { itemName: OLD, impactedObjectType: 'SupplyShipment' }, { itemName: 'OrderBP', impactedObjectType: 'SalesOrder' }))!;
    sco.kpis[1]!.analysisService = 'SomeoneElseBP'; // changed after the plan
    const r = await updateDependencies(s.deps.iris, s.scbi as never, d);
    expect(sco.kpis[0]).toEqual({ name: 'LateShipments', baseObject: 'SupplyShipment', label: 'Late shipments' });
    expect(sco.kpis[1]!.analysisService).toBe('SomeoneElseBP');
    expect(r.updated).toEqual([
      `KPI "LateShipments": analysis service "${OLD}" cleared`,
      'KPI "LateOrders": left as it is (its analysis service is now "SomeoneElseBP")',
      `1 open issue: process "${OLD}" → "OrderBP"`,
      `1 open issue: process "${OLD}" cleared`,
    ]);
    expect(s.scbi.setIssueProcess.mock.calls).toEqual([['ISS-2', 'OrderBP'], ['ISS-1', null]]);
  });
});

describe('renaming a deployed process', () => {
  it('is saved, and the plan says what SCO gets, what goes, and what depends on the old name', async () => {
    const s = setup();
    s.rename('LateArrivalBP');
    const c = s.service.record(s.id);
    const plan = await planDeploy(s.deps, c, s.service.repo.getRevision(s.id, 1));
    expect(plan.blockers).toEqual([]);
    expect(plan.mode).toBe('update');
    expect(plan.actions.map((a) => a.op)).toEqual(['dryCompile', 'importCompile', 'addItem', 'enableItem', 'verify', 'updateDependencies', 'retireItem', 'recordRevision']);
    expect(plan.actions.find((a) => a.op === 'retireItem')).toEqual(expect.objectContaining({ item: OLD, class: s.oldClass }));
    expect(plan.changes[0]!.summary).toBe(`Renamed: "${OLD}" → "LateArrivalBP"`);
    expect(plan.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(['RENAME', 'DEPENDENCIES']));
    expect(plan.warnings.map((w) => w.code)).not.toContain('KPI_REFERENCES');
    expect(plan.dependencies!.kpis.map((k) => k.name)).toEqual(['LateShipments', 'LateOrders']);
  });

  it('refuses to deploy until the user answers whether to update the dependencies', async () => {
    const s = setup();
    s.rename('LateArrivalBP');
    const ex = new DeployExecutor(s.deps);
    const plan = await ex.plan(s.id);
    await expect(ex.deploy(s.id, plan.planHash)).rejects.toThrow(/Choose whether the deploy updates the KPIs and open issues/);
    expect(sco.calls).toEqual([]);
  });

  it('updating them: the new item runs before the old one goes; KPIs and open issues follow the new name', async () => {
    const s = setup();
    s.rename('LateArrivalBP');
    const ex = new DeployExecutor(s.deps);
    const plan = await ex.plan(s.id);
    const r = await ex.deploy(s.id, plan.planHash, { updateDependencies: true });
    expect(r.ok, r.error).toBe(true);
    const newClass = s.newClass('LateArrivalBP');
    const order = (c: string) => sco.calls.indexOf(c);
    expect(order(`addItem LateArrivalBP`)).toBeLessThan(order(`kpi LateShipments → LateArrivalBP`));
    expect(order(`kpi LateShipments → LateArrivalBP`)).toBeLessThan(order(`disable ${OLD}`));
    expect(order(`disable ${OLD}`)).toBeLessThan(order(`removeItem ${OLD}`));
    expect(sco.calls).toContain('issue ISS-1 → LateArrivalBP');
    expect(sco.calls).toContain('issue ISS-2 → LateArrivalBP');
    expect(sco.calls).not.toContain('issue ISS-3 → LateArrivalBP');
    expect(sco.items.map((i) => i.name)).toEqual(['LateArrivalBP']);
    expect(s.classes.has(newClass)).toBe(true);
    expect(s.classes.has(s.oldClass)).toBe(false);
    expect(r.dependencies!.updated).toHaveLength(3);
    const after = s.service.get(s.id);
    expect(after.deployedItemName).toBe('LateArrivalBP');
    expect(after.className).toBe(newClass);
  });

  it('leaving them: nothing outside the process changes', async () => {
    const s = setup();
    s.rename('LateArrivalBP');
    const ex = new DeployExecutor(s.deps);
    const plan = await ex.plan(s.id);
    const r = await ex.deploy(s.id, plan.planHash, { updateDependencies: false });
    expect(r.ok, r.error).toBe(true);
    expect(sco.calls.filter((c) => c.startsWith('kpi') || c.startsWith('issue'))).toEqual([]);
    expect(r.steps.find((x) => x.op === 'updateDependencies')).toEqual(expect.objectContaining({ status: 'skipped' }));
  });

  it('a compile failure removes what was added; the old item was never touched and runs on', async () => {
    const s = setup();
    s.rename('LateArrivalBP');
    sco.compileFails = true;
    const ex = new DeployExecutor(s.deps);
    const plan = await ex.plan(s.id);
    const r = await ex.deploy(s.id, plan.planHash, { updateDependencies: true });
    expect(r.ok).toBe(false);
    expect(r.error).toContain(`v1 is still running as "${OLD}"`);
    expect(sco.items).toEqual([expect.objectContaining({ name: OLD, enabled: true })]);
    expect(sco.calls.some((c) => c.startsWith('kpi') || c.startsWith('issue') || c === `disable ${OLD}`)).toBe(false);
    expect(s.service.get(s.id).deployedItemName).toBe(OLD);
  });

  it('an old item that could not be removed: the deploy still succeeds, says so, and the next plan retires it', async () => {
    const s = setup();
    s.rename('LateArrivalBP');
    sco.removeFails = true;
    const ex = new DeployExecutor(s.deps);
    const r = await ex.deploy(s.id, (await ex.plan(s.id)).planHash, { updateDependencies: false });
    expect(r.ok, r.error).toBe(true);
    expect(r.warnings![0]).toContain(`could not remove it`);
    sco.removeFails = false;
    const next = await ex.plan(s.id);
    expect(next.actions).toEqual([expect.objectContaining({ op: 'retireItem', item: OLD })]);
    expect(next.warnings.map((w) => w.code)).toContain('LEFTOVER_ITEM');
    const again = await ex.deploy(s.id, next.planHash);
    expect(again.ok, again.error).toBe(true);
    expect(sco.items.map((i) => i.name)).toEqual(['LateArrivalBP']);
  });

  it('a new name another item already has is a collision', async () => {
    const s = setup();
    sco.items.push({ name: 'Taken', enabled: true, className: 'Some.Other.Class' });
    s.rename('Taken');
    const plan = await planDeploy(s.deps, s.service.record(s.id), s.service.repo.getRevision(s.id, 1));
    expect(plan.blockers.map((b) => b.code)).toContain('COLLISION');
  });

  it('Runs keep the history of the old name; delete removes what SCO runs, not the draft name', async () => {
    const s = setup();
    s.rename('LateArrivalBP');
    expect(s.service.itemNamesOf(s.service.record(s.id))).toEqual(['LateArrivalBP', OLD]);
    const ex = new DeployExecutor(s.deps);
    const out = await ex.delete(s.id, { clearDependencies: false });
    expect(out.ok, out.error).toBe(true);
    expect(sco.calls).toContain(`removeItem ${OLD}`);
    expect(s.classes.has(s.oldClass)).toBe(false);
  });
});

describe('changing the impacted object type of a deployed process', () => {
  it('is saved, sends every decision back to resolution, and lists what the new type no longer takes', async () => {
    const s = setup();
    const c = s.rename(OLD, 'SalesOrder');
    expect(Object.values(c.nodeStatus).every((x) => x.status === 're-resolve')).toBe(true);
    const plan = await planDeploy(s.deps, s.service.record(s.id), s.service.repo.getRevision(s.id, 1));
    expect(plan.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(['TYPE_CHANGE', 'DEPENDENCIES']));
    expect(plan.blockers.map((b) => b.code)).toContain('NEEDS_RESOLUTION');
    expect(plan.dependencies!.kpis).toEqual([expect.objectContaining({ name: 'LateShipments', change: 'detach' })]);
    expect(plan.changes[0]!.summary).toBe('Impacted object type: SupplyShipment → SalesOrder');
  });
});

describe('deleting a deployed process', () => {
  it('the plan lists what uses its deployed name — KPIs and open issues — and nothing changes until the user answers', async () => {
    const s = setup();
    const ex = new DeployExecutor(s.deps);
    const plan = await ex.deletePlan(s.id);
    expect(plan.itemName).toBe(OLD);
    expect(plan.blockers).toEqual([]);
    expect(plan.dependencies!.kpis.map((k) => [k.name, k.change])).toEqual([['LateShipments', 'detach'], ['LateOrders', 'detach']]);
    expect(plan.dependencies!.issues).toEqual([expect.objectContaining({ change: 'detach', count: 2, sample: ['ISS-1', 'ISS-2'] })]);
    expect(plan.dependencies!.ifLeft).toContain('their analysis fails once it is gone');
    await expect(ex.delete(s.id)).rejects.toThrow(/Choose whether the delete also clears the KPIs and open issues/);
    expect(sco.calls).toEqual([]);
  });

  it('clearing them: the process leaves SCO first, then the KPIs\' analysis service and the open issues\' process are cleared', async () => {
    const s = setup();
    const ex = new DeployExecutor(s.deps);
    const out = await ex.delete(s.id, { clearDependencies: true });
    expect(out.ok, out.error).toBe(true);
    expect(sco.calls.indexOf(`removeItem ${OLD}`)).toBeLessThan(sco.calls.indexOf('kpi LateShipments → (none)'));
    expect(sco.calls).toEqual(expect.arrayContaining(['kpi LateShipments → (none)', 'kpi LateOrders → (none)', 'issue ISS-1 → (none)', 'issue ISS-2 → (none)']));
    expect(sco.calls).not.toContain('issue ISS-3 → (none)'); // closed: history
    expect(sco.kpis.find((k) => k.name === 'Unrelated')!.analysisService).toBe('OtherBP');
    expect(out.dependencies!.updated).toHaveLength(3);
    expect(out.steps.map((x) => x.op)).toContain('clearDependencies');
  });

  it('leaving them, or a removal that fails, changes no KPI or issue', async () => {
    const s = setup();
    const ex = new DeployExecutor(s.deps);
    sco.removeFails = true;
    const failed = await ex.delete(s.id, { clearDependencies: true });
    expect(failed.ok).toBe(false);
    expect(sco.calls.filter((c) => c.startsWith('kpi') || c.startsWith('issue'))).toEqual([]);
    sco.removeFails = false;
    const left = await ex.delete(s.id, { clearDependencies: false });
    expect(left.ok, left.error).toBe(true);
    expect(sco.calls.filter((c) => c.startsWith('kpi') || c.startsWith('issue'))).toEqual([]);
  });

  it('a draft never deployed: nothing in SCO, no question', async () => {
    const s = setup();
    const draft = s.service.create({ ...sampleDefinitionInput(), itemName: 'NeverDeployedBP' });
    const ex = new DeployExecutor(s.deps);
    expect(await ex.deletePlan(draft.id)).toEqual({ itemName: null, blockers: [], warnings: [] });
    expect((await ex.delete(draft.id)).ok).toBe(true);
  });
});
