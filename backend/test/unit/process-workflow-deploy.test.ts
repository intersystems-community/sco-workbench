/**
 * Deploying a process with a workflow node (design 2026-11-02 §5.1): the plan adds and
 * enables the workflow item and makes the Workbench account its user only when needed,
 * blocks an update or delete while runs wait for a decision, and the executor sets the
 * workflow up through the admin job. A delete takes the item out once nothing uses it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const sco = {
  items: [] as { name: string; enabled: boolean; className: string }[],
  taskUser: '',
  member: 0,
  waiting: 0,
  calls: [] as string[],
  ensure: 'OK',
  /** The role's members, exactly as SCO spells them. */
  memberNames: [] as string[],
};
vi.mock('../../src/process/system-classes.js', async (orig) => {
  const real = await orig<typeof import('../../src/process/system-classes.js')>();
  return {
    ...real,
    installedSystemVersion: vi.fn(async () => real.SYSTEM_VERSION),
    optionalSystemClassStates: vi.fn(async () => []),
    itemJobCount: vi.fn(() => 0),
    runAdminChange: vi.fn(async (_n: unknown, action: string, item: string) => {
      sco.calls.push(`${action} ${item}`);
      if (action === 'enable') sco.items = sco.items.map((i) => (i.name === item ? { ...i, enabled: true } : i));
      return { ok: true, text: 'OK', ms: 1 };
    }),
  };
});
vi.mock('../../src/iris/production-ops.js', async (orig) => ({
  ...(await orig<typeof import('../../src/iris/production-ops.js')>()),
  getProductionStatus: () => ({ productionName: 'SC.Production', running: true }),
  listConfigItems: () => [
    { name: 'Queue Issue Analysis', enabled: true, className: 'q' },
    { name: 'Run Issue Analysis', enabled: true, className: 'r' },
    ...sco.items,
  ],
  addOrUpdateConfigItem: vi.fn(async (_n: unknown, _a: unknown, args: { name: string; className: string; enabled: boolean; settings?: { name: string; value: string }[] }) => {
    sco.calls.push(`add ${args.name} ${args.className} enabled=${args.enabled} ${JSON.stringify(args.settings ?? [])}`);
    sco.items = [...sco.items.filter((i) => i.name !== args.name), { name: args.name, enabled: args.enabled, className: args.className }];
    return { ok: true, message: 'added' };
  }),
  removeConfigItem: vi.fn(async (_n: unknown, _a: unknown, _p: string, name: string) => {
    sco.calls.push(`remove ${name}`);
    sco.items = sco.items.filter((i) => i.name !== name);
    return { ok: true, message: 'removed' };
  }),
}));

const { planDeploy, sourceSha } = await import('../../src/process/deploy-planner.js');
const { DeployExecutor } = await import('../../src/process/deploy-executor.js');
const { ProcessService } = await import('../../src/process/process-service.js');
const { generateProcessClass, processClassNames, WORKFLOW_ITEM, LEGACY_WORKFLOW_ITEM } = await import('../../src/process/process-generator.js');
const { SYSTEM_VERSION } = await import('../../src/process/system-classes.js');
const { computeLogicHash, computePathHash } = await import('../../src/process/staleness.js');
import { openDatabase } from '../../src/db/sqlite.js';
import type { IrisServices } from '../../src/iris/index.js';
import type { SqlRunner } from '../../src/process/sql/runner.js';
import type { ProcessDefinition } from '../../src/process/process-definition.model.js';
import { earlyArrivalLogic } from '../fixtures/early-arrival.js';

const runner: SqlRunner = { run: async () => ({ ok: true, columns: [], rows: [], ms: 1 }), prepareError: async () => null, now: async () => '2026-10-19 10:00:00' };

function input(itemName: string): Omit<ProcessDefinition, 'id' | 'caseUid' | 'updatedAt'> {
  return {
    itemName,
    binding: { impactedObjectType: 'SupplyShipment' },
    poolSize: 2,
    sqlGenerator: 'mock',
    nextNodeSeq: 7,
    nodes: [
      { id: 'n1', kind: 'start', text: 'Issue on SupplyShipment' },
      { id: 'n2', kind: 'if', text: 'There are more shipments coming today' },
      { id: 'n3', kind: 'workflow', text: 'Approve expediting this shipment by air?' },
      { id: 'n4', kind: 'leaf', text: 'Receive the shipment as normal' },
      { id: 'n5', kind: 'leaf', text: 'Book the air freight' },
      { id: 'n6', kind: 'leaf', text: 'Wait for the next truck' },
    ],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0 },
      { id: 'e2', from: 'n2', to: 'n4', label: 'No', order: 0 },
      { id: 'e3', from: 'n2', to: 'n3', label: 'Yes', order: 1 },
      { id: 'e4', from: 'n3', to: 'n5', label: 'Approve expedite', order: 0 },
      { id: 'e5', from: 'n3', to: 'n6', label: 'Reject', order: 1 },
    ],
  };
}

function setup() {
  const classSources = new Map<string, string>();
  const iris = {
    atelier: {
      readClass: async (name: string) => classSources.get(name) ?? '',
      importAndCompile: vi.fn(async (name: string, source: string) => {
        sco.calls.push(`compile ${name}`);
        if (!name.includes('.Candidate.')) classSources.set(name, source);
        return { ok: true, errors: [] };
      }),
      query: async (sql: string) => {
        if (/PoolSize FROM Ens_Config\.Item/.test(sql)) return [{ PoolSize: 2 }];
        if (/status = 'workflow'/.test(sql)) return [{ c: sco.waiting }];
        if (/%EXACT\(UserName\) AS u FROM EnsLib_Workflow\.RoleMembership/.test(sql)) return sco.memberNames.map((u) => ({ u }));
        if (/RoleMembership/.test(sql)) return [{ c: sco.member }];
        if (/COUNT\(\*\) AS c/.test(sql)) return [{ c: 0 }];
        if (/SELECT Super FROM %Dictionary\.CompiledClass/.test(sql)) return [{ Super: 'SC.Workbench.BP.IssueContext' }];
        if (/CompiledClass WHERE Name = \?/.test(sql)) return [{ Name: 'SC.Data.SupplyShipment', SqlSchemaName: 'SC_Data', SqlTableName: 'SupplyShipment' }];
        if (/impactedObjectId AS id/.test(sql)) return [{ id: 'SS-1', issue: 'I-1' }];
        return [];
      },
    },
    native: {
      withFreshConnection: async <T>(f: (n: unknown) => T) => f({}),
      callValue: (cls: string, method: string, ...args: unknown[]) => {
        if (method === 'TaskUser') return sco.taskUser;
        if (method === 'EnsureWorkflow') {
          sco.calls.push(`EnsureWorkflow ${args.join(' ')}`);
          if (sco.ensure === 'OK') {
            sco.taskUser = String(args[1]);
            sco.member = 1;
            if (!sco.memberNames.includes(String(args[1]))) sco.memberNames.push(String(args[1]));
          }
          return sco.ensure;
        }
        if (method === 'RemoveUserFromRole') {
          sco.calls.push(`RemoveUserFromRole ${args.join(' ')}`);
          sco.memberNames = sco.memberNames.filter((u) => u !== args[1]);
          return 1;
        }
        return '';
      },
    },
    kpi: { list: async () => [] },
  } as unknown as IrisServices;
  const service = new ProcessService({ iris, db: openDatabase(':memory:'), runner });
  const create = (itemName: string) => {
    const c = service.create(input(itemName));
    const def = service.record(c.id).definition;
    const n2 = { ...earlyArrivalLogic().n2!, logicHash: computeLogicHash(def, 'n2') };
    service.repo.setLogic(c.id, { n2: { ...n2, pathHash: computePathHash(def, { n2 }, 'n2') } });
    return c.id;
  };
  const deploy = (itemName: string) => {
    const id = create(itemName);
    const rec = service.record(id);
    const names = processClassNames(id, itemName);
    const g = generateProcessClass(rec.definition, rec.logic, 1, SYSTEM_VERSION, names.className);
    service.repo.addRevision({
      caseId: id, rev: 1, definition: rec.definition, logic: rec.logic, specJson: g.specJson, bplSource: g.bplSource,
      sourceSha: sourceSha(g.bplSource), systemVersion: SYSTEM_VERSION, poolSize: 2, sqlGenerator: 'mock', deployedAt: '2026-10-15T10:00:00Z',
    });
    service.repo.setState(id, 'deployed', { currentRev: 1, everDeployed: true });
    sco.items = [...sco.items, { name: itemName, enabled: true, className: names.className }];
    classSources.set(names.className, g.bplSource);
    return id;
  };
  const deps = { iris, runner, service, scbi: {} as never, workflowUser: 'superuser', deployedItems: () => [] };
  return { service, create, deploy, deps, executor: new DeployExecutor(deps) };
}

describe('deploying a workflow process', () => {
  beforeEach(() => {
    sco.items = [];
    sco.taskUser = '';
    sco.member = 0;
    sco.waiting = 0;
    sco.calls = [];
    sco.ensure = 'OK';
    sco.memberNames = [];
  });

  it('a first deploy sets up the workflow item and its user before the process is enabled', async () => {
    const s = setup();
    const id = s.create('ApprovalBP');
    const plan = await planDeploy(s.deps, s.service.record(id), null);
    expect(plan.blockers).toEqual([]);
    const ops = plan.actions.map((a) => a.op);
    expect(ops).toContain('ensureWorkflow');
    expect(ops.indexOf('ensureWorkflow')).toBeLessThan(ops.indexOf('enableItem'));
    const action = plan.actions.find((a) => a.op === 'ensureWorkflow')!;
    expect(action).toMatchObject({ item: WORKFLOW_ITEM, user: 'superuser' });
    expect(action.detail).toContain(`add the production item "${WORKFLOW_ITEM}"`);
    expect(action.detail).toContain('add superuser (the account the Workbench connects as) to its role');
    expect(plan.observed.workflow).toEqual({ item: 'missing', user: null, member: false, waiting: 0 });

    const r = await s.executor.deploy(id, plan.planHash);
    expect(r.error ?? '').toBe('');
    expect(r.ok).toBe(true);
    // Added disabled, enabled through the admin job, then the user.
    const wf = sco.calls.filter((c) => c.includes(WORKFLOW_ITEM));
    expect(wf[0]).toMatch(new RegExp(`^add ${WORKFLOW_ITEM} EnsLib.Workflow.Operation enabled=false .*AutoCreateRole`));
    expect(wf[1]).toBe(`enable ${WORKFLOW_ITEM}`);
    expect(wf[2]).toBe(`EnsureWorkflow ${WORKFLOW_ITEM} superuser`);
    expect(r.steps.find((st) => st.op === 'ensureWorkflow')?.detail).toContain('tasks go to superuser');
  });

  it('WORKFLOW_ENABLED off: a process with a Human decision node is blocked, and nothing about workflow is set up', async () => {
    const s = setup();
    const id = s.create('ApprovalBP');
    const plan = await planDeploy({ ...s.deps, workflowEnabled: false }, s.service.record(id), null);
    expect(plan.blockers).toContainEqual(expect.objectContaining({ code: 'INVALID_TREE', nodeId: 'n3', detail: expect.stringContaining('Human decision nodes are not available in this Workbench') }));
    await expect(new DeployExecutor({ ...s.deps, workflowEnabled: false }).deploy(id, plan.planHash)).rejects.toThrow(/Human decision nodes are not available in this Workbench/);
    expect(sco.calls.filter((c) => c.includes('EnsureWorkflow'))).toEqual([]);
  });

  it('nothing to set up when the item runs and the user is in its role', async () => {
    const s = setup();
    const id = s.create('ApprovalBP');
    sco.items = [{ name: WORKFLOW_ITEM, enabled: true, className: 'EnsLib.Workflow.Operation' }];
    sco.taskUser = 'superuser';
    sco.member = 1;
    const plan = await planDeploy(s.deps, s.service.record(id), null);
    expect(plan.actions.map((a) => a.op)).not.toContain('ensureWorkflow');
  });

  it('IRIS spells the account "SuperUser" but the role has "superuser": set up again under IRIS\'s spelling, the other taken out', async () => {
    // The User Portal's inbox looks the signed-in user up by IRIS's spelling; Workflow matches names exactly.
    const s = setup();
    const id = s.create('ApprovalBP');
    sco.items = [{ name: WORKFLOW_ITEM, enabled: true, className: 'EnsLib.Workflow.Operation' }];
    sco.taskUser = 'superuser';
    sco.member = 1;
    sco.memberNames = ['superuser', 'Someone Else'];
    const deps = { ...s.deps, workflowUser: async () => 'SuperUser' };
    const plan = await planDeploy(deps, s.service.record(id), null);
    const action = plan.actions.find((a) => a.op === 'ensureWorkflow')!;
    expect(action).toMatchObject({ item: WORKFLOW_ITEM, user: 'SuperUser' });
    expect(action.detail).toContain('add SuperUser (the account the Workbench connects as) to its role');
    const r = await new DeployExecutor(deps).deploy(id, plan.planHash);
    expect(r.error ?? '').toBe('');
    expect(sco.calls).toContain(`EnsureWorkflow ${WORKFLOW_ITEM} SuperUser`);
    expect(sco.calls).toContain(`RemoveUserFromRole ${WORKFLOW_ITEM} superuser`);
    // Only the same account spelled differently goes: other members stay.
    expect(sco.memberNames).toEqual(['Someone Else', 'SuperUser']);
    expect(r.steps.find((st) => st.op === 'ensureWorkflow')?.detail).toContain('removed "superuser" (the same account, spelled differently)');
  });

  it('a disabled item, another user, or a user taken out of the role is set up again', async () => {
    const s = setup();
    const id = s.create('ApprovalBP');
    for (const state of [
      { items: [{ name: WORKFLOW_ITEM, enabled: false, className: 'x' }], taskUser: 'superuser', member: 1, want: `enable "${WORKFLOW_ITEM}"` },
      { items: [{ name: WORKFLOW_ITEM, enabled: true, className: 'x' }], taskUser: 'someone', member: 1, want: 'add superuser' },
      { items: [{ name: WORKFLOW_ITEM, enabled: true, className: 'x' }], taskUser: 'superuser', member: 0, want: 'add superuser' },
    ]) {
      Object.assign(sco, state);
      const plan = await planDeploy(s.deps, s.service.record(id), null);
      expect(plan.actions.find((a) => a.op === 'ensureWorkflow')?.detail, JSON.stringify(state)).toContain(state.want);
    }
  });

  it('a process without a workflow node never touches the workflow item', async () => {
    const s = setup();
    const c = s.service.create({ ...input('PlainBP'), nodes: input('PlainBP').nodes.map((n) => (n.id === 'n3' ? { ...n, kind: 'leaf' as const, text: 'Expedite' } : n)), edges: input('PlainBP').edges.filter((e) => e.from !== 'n3'), nextNodeSeq: 7 });
    const plan = await planDeploy(s.deps, s.service.record(c.id), null);
    expect(plan.actions.map((a) => a.op)).not.toContain('ensureWorkflow');
    expect(plan.observed.workflow).toBeUndefined();
  });

  it('the executor fails the step, and the deploy, when the user cannot be set up', async () => {
    const s = setup();
    const id = s.create('ApprovalBP');
    sco.ensure = 'ERROR #5002: no such user';
    const plan = await planDeploy(s.deps, s.service.record(id), null);
    const r = await s.executor.deploy(id, plan.planHash);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Could not add superuser to the role human decisions go to: ERROR #5002');
  });

  it('an update is blocked while runs wait for a decision; a repair is not', async () => {
    const s = setup();
    const id = s.deploy('ApprovalBP');
    sco.items = [...sco.items, { name: WORKFLOW_ITEM, enabled: true, className: 'x' }];
    sco.taskUser = 'superuser';
    sco.member = 1;
    sco.waiting = 2;
    const def = s.service.record(id).definition;
    s.service.update(id, { ...def, nodes: def.nodes.map((n) => (n.id === 'n6' ? { ...n, text: 'Wait for the next truck tomorrow' } : n)) });
    const plan = await planDeploy(s.deps, s.service.record(id), s.service.repo.getRevision(id, 1));
    const b = plan.blockers.find((x) => x.code === 'WORKFLOW_WAITING');
    expect(b?.detail).toContain('2 analyses of ApprovalBP are waiting for a decision');
    expect(plan.observed.workflow?.waiting).toBe(2);
    // SCO lost the item: a repair restores it even though runs wait.
    sco.items = sco.items.filter((i) => i.name !== 'ApprovalBP');
    s.service.update(id, { ...def, updatedAt: s.service.record(id).updatedAt });
    const repair = await planDeploy(s.deps, s.service.record(id), s.service.repo.getRevision(id, 1));
    expect(repair.mode).toBe('repair');
    expect(repair.blockers.map((x) => x.code)).not.toContain('WORKFLOW_WAITING');
  });

  it('delete is blocked while runs wait, then takes the workflow item out with the last such process', async () => {
    const s = setup();
    const a = s.deploy('ApprovalBP');
    const b = s.deploy('ApprovalTwoBP');
    sco.items = [...sco.items, { name: WORKFLOW_ITEM, enabled: true, className: 'x' }];
    sco.waiting = 1;
    expect((await s.executor.deletePlan(a)).blockers.map((x) => x.code)).toContain('WORKFLOW_WAITING');
    sco.waiting = 0;
    const first = await s.executor.delete(a);
    expect(first.ok).toBe(true);
    expect(sco.items.some((i) => i.name === WORKFLOW_ITEM)).toBe(true); // ApprovalTwoBP still asks
    const second = await s.executor.delete(b);
    expect(second.ok).toBe(true);
    expect(second.steps.find((st) => st.op === 'retireWorkflow')?.status).toBe('ok');
    expect(sco.items.some((i) => i.name === WORKFLOW_ITEM)).toBe(false);
  });

  it('the workflow item’s first name goes once no deployed process sends tasks there', async () => {
    const s2 = setup();
    // An older version targeted the first name; it is redeployed now.
    const old = s2.deploy('OldBP');
    const rev = s2.service.repo.getRevision(old, 1)!;
    s2.service.repo.addRevision({ ...rev, rev: 2, bplSource: rev.bplSource.replaceAll(`target='${WORKFLOW_ITEM}'`, `target='${LEGACY_WORKFLOW_ITEM}'`), deployedAt: 'later' });
    s2.service.repo.setState(old, 'deployed', { currentRev: 2, everDeployed: true });
    sco.items = [...sco.items, { name: LEGACY_WORKFLOW_ITEM, enabled: true, className: 'EnsLib.Workflow.Operation' }];
    // Another process deploys: OldBP still sends to the first name, so it stays.
    const other = s2.create('NewBP');
    const plan1 = await planDeploy(s2.deps, s2.service.record(other), null);
    expect((await s2.executor.deploy(other, plan1.planHash)).ok).toBe(true);
    expect(sco.items.some((i) => i.name === LEGACY_WORKFLOW_ITEM)).toBe(true);
    // OldBP updated (v3 targets the current name): that takes the first name out.
    const def = s2.service.record(old).definition;
    s2.service.update(old, { ...def, nodes: def.nodes.map((n) => (n.id === 'n6' ? { ...n, text: 'Wait for tomorrow' } : n)) });
    const plan2 = await planDeploy(s2.deps, s2.service.record(old), s2.service.repo.getRevision(old, 2));
    const r = await s2.executor.deploy(old, plan2.planHash);
    expect(r.ok, r.error).toBe(true);
    expect(r.steps.find((st) => st.op === 'retireWorkflow')?.detail).toContain(LEGACY_WORKFLOW_ITEM);
    expect(sco.items.some((i) => i.name === LEGACY_WORKFLOW_ITEM)).toBe(false);
    expect(sco.items.some((i) => i.name === WORKFLOW_ITEM)).toBe(true);
  });

  it('without the SCO AI Assistant, a plan that needs new SQL is blocked; one that does not only warns', async () => {
    const s3 = setup();
    const deps = { ...s3.deps, aiCredentials: async () => 'not-configured' as const };
    // n2 has no tested SQL: resolving it needs the SCO AI Assistant.
    const raw = s3.service.create({ ...input('NeedsSqlBP'), sqlGenerator: 'assistant' });
    const blocked = await planDeploy(deps, s3.service.record(raw.id), null);
    const b = blocked.blockers.find((x) => x.code === 'AI_NOT_CONFIGURED');
    expect(b?.detail).toContain('it writes the SQL this node needs');
    expect(blocked.blockers.find((x) => x.code === 'NEEDS_RESOLUTION')?.detail).toBe('1 node needs resolving with the Workbench Bot before deploying: n2.');
    // Every decision node tested: frozen SQL only, so a heads-up and no blocker.
    const ready = s3.create('ReadyBP');
    s3.service.repo.saveDefinition(ready, { ...s3.service.record(ready).definition, sqlGenerator: 'assistant' });
    const ok = await planDeploy(deps, s3.service.record(ready), null);
    expect(ok.blockers.map((x) => x.code)).not.toContain('AI_NOT_CONFIGURED');
    expect(ok.warnings.find((x) => x.code === 'AI_NOT_CONFIGURED')?.detail).toContain('this deploy needs none');
    expect(ok.actions.find((x) => x.op === 'ensureSystemClasses')?.detail ?? '').not.toContain('first deploy');
    // Installed without credentials: the fix is the credentials, not an install.
    expect(b?.detail).toContain('Set up its Azure OpenAI credentials in SCO first.');
    expect(b?.detail).not.toContain('Install');
  });

  it('the SCO AI Assistant package missing is its own blocker, telling the user to install it first', async () => {
    const s4 = setup();
    const deps = { ...s4.deps, aiCredentials: async () => 'not-installed' as const };
    const raw = s4.service.create({ ...input('NoPackageBP'), sqlGenerator: 'assistant' });
    const blocked = await planDeploy(deps, s4.service.record(raw.id), null);
    expect(blocked.blockers.map((x) => x.code)).not.toContain('AI_NOT_CONFIGURED');
    const b = blocked.blockers.find((x) => x.code === 'AI_NOT_INSTALLED');
    expect(b?.detail).toBe(
      'The SCO AI Assistant is not installed in SCO, and it writes the SQL this node needs. Install the SCO AI Assistant package in SCO (the SCO Community Edition already includes it), then set up its Azure OpenAI credentials.',
    );
    const ready = s4.create('ReadyNoPackageBP');
    s4.service.repo.saveDefinition(ready, { ...s4.service.record(ready).definition, sqlGenerator: 'assistant' });
    const ok = await planDeploy(deps, s4.service.record(ready), null);
    expect(ok.blockers.map((x) => x.code)).not.toContain('AI_NOT_INSTALLED');
    expect(ok.warnings.find((x) => x.code === 'AI_NOT_INSTALLED')?.detail).toContain('is not installed in SCO, so new SQL cannot be generated');
  });
});
