/**
 * Deploy rollback (design §12.5 step 6) against a scripted SCO: the order of the
 * admin calls matters — the class is never recompiled under running jobs, and a
 * pool size the failed deploy changed is set back.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const calls: string[] = [];
const adminResult = { ok: true };
vi.mock('../../src/process/system-classes.js', async (orig) => ({
  ...(await orig<typeof import('../../src/process/system-classes.js')>()),
  runAdminChange: vi.fn(async (_n: unknown, action: string, item: string) => {
    calls.push(`${action} ${item}`);
    return { ok: action === 'disable' ? adminResult.ok : true, text: adminResult.ok ? 'OK' : 'jobs still running', ms: 1 };
  }),
}));
vi.mock('../../src/iris/production-ops.js', async (orig) => ({
  ...(await orig<typeof import('../../src/iris/production-ops.js')>()),
  getProductionStatus: () => ({ productionName: 'SC.Production', running: true }),
  addOrUpdateConfigItem: vi.fn(async (_n: unknown, _a: unknown, spec: { name: string; poolSize: number; enabled: boolean }) => {
    calls.push(`settings ${spec.name} pool=${spec.poolSize} enabled=${spec.enabled}`);
    return { ok: true, message: 'ok' };
  }),
}));

const { DeployExecutor } = await import('../../src/process/deploy-executor.js');
import type { RevisionRecord } from '../../src/db/process-cases.js';
import type { DeployStep } from '../../src/process/api-models.js';
import { earlyArrivalDefinition } from '../fixtures/early-arrival.js';

const compileOk = { ok: true };
function executor() {
  const iris = {
    atelier: {
      importAndCompile: async (name: string) => {
        calls.push(`compile ${name}`);
        return compileOk.ok ? { ok: true, errors: [] } : { ok: false, errors: ['ERROR #5475'] };
      },
    },
    native: { withFreshConnection: async <T>(f: (n: unknown) => T) => f({}) },
  };
  return new DeployExecutor({ iris, service: {}, scbi: {} } as never);
}

const prevRev = { rev: 1, definition: { ...earlyArrivalDefinition(), itemName: 'EarlyArrivalBP' }, bplSource: 'Class X {}', poolSize: 2 } as RevisionRecord;
type Flags = { compiledNew: boolean; paused: boolean; wasEnabled: boolean; settingsChanged: boolean };
async function rollback(st: Flags): Promise<{ ok: boolean; steps: string[] }> {
  const steps: string[] = [];
  const log = (op: string, status: DeployStep['status'], detail: string) => steps.push(`${status}: ${detail}`);
  const ok = await (executor() as unknown as { rollback: (...a: unknown[]) => Promise<boolean> }).rollback('5', prevRev, 'C.EarlyArrivalBPProcess', st, log);
  return { ok, steps };
}

describe('rollback', () => {
  beforeEach(() => {
    calls.length = 0;
    adminResult.ok = true;
    compileOk.ok = true;
  });

  it('a compile failure while paused: recompile r(N-1), then resume', async () => {
    const r = await rollback({ compiledNew: false, paused: true, wasEnabled: true, settingsChanged: false });
    expect(r.ok).toBe(true);
    expect(calls).toEqual(['compile C.EarlyArrivalBPProcess', 'enable EarlyArrivalBP']);
  });

  it('a verify failure after the item was enabled: pause FIRST, then recompile, restore the pool size, resume', async () => {
    const r = await rollback({ compiledNew: true, paused: false, wasEnabled: true, settingsChanged: true });
    expect(r.ok).toBe(true);
    expect(calls).toEqual([
      'disable EarlyArrivalBP',
      'compile C.EarlyArrivalBPProcess',
      'settings EarlyArrivalBP pool=2 enabled=false',
      'enable EarlyArrivalBP',
    ]);
  });

  it('cannot pause: nothing is recompiled under running jobs', async () => {
    adminResult.ok = false;
    const r = await rollback({ compiledNew: true, paused: false, wasEnabled: true, settingsChanged: false });
    expect(r.ok).toBe(false);
    expect(calls).toEqual(['disable EarlyArrivalBP']);
    expect(r.steps[0]).toMatch(/Could not pause EarlyArrivalBP/);
  });

  it('a previous revision that does not recompile is not resumed', async () => {
    compileOk.ok = false;
    const r = await rollback({ compiledNew: true, paused: true, wasEnabled: true, settingsChanged: false });
    expect(r.ok).toBe(false);
    expect(calls).toEqual(['compile C.EarlyArrivalBPProcess']);
  });

  it('an item that was disabled before the deploy stays disabled', async () => {
    const r = await rollback({ compiledNew: true, paused: true, wasEnabled: false, settingsChanged: true });
    expect(r.ok).toBe(true);
    expect(calls).toEqual(['compile C.EarlyArrivalBPProcess', 'settings EarlyArrivalBP pool=2 enabled=false']);
  });
});
