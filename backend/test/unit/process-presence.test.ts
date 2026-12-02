import { describe, it, expect, beforeEach } from 'vitest';
import { openDatabase } from '../../src/db/sqlite.js';
import { ProcessService } from '../../src/process/process-service.js';
import { processClassNames } from '../../src/process/process-generator.js';
import type { ScoPresencePort } from '../../src/process/sco-presence.js';
import type { IrisServices } from '../../src/iris/index.js';
import type { SqlRunner } from '../../src/process/sql/runner.js';

const runner: SqlRunner = {
  async run() {
    return { ok: true, columns: ['answer'], rows: [{ answer: 1 }], ms: 1 };
  },
  async prepareError() {
    return null;
  },
  async now() {
    return '2026-10-15 09:30:00';
  },
};

const iris = { atelier: { query: async () => [] } } as unknown as IrisServices;

/** SCO as the test sets it: the production's items and the classes it has. */
interface FakeSco {
  items: string[] | null;
  classes: Set<string>;
  calls: number;
  fail: boolean;
  port: ScoPresencePort;
}

function fakeSco(): FakeSco {
  const sco: FakeSco = {
    items: ['SC.Core.Queue', 'SC.Core.Router'] as string[] | null,
    classes: new Set<string>(),
    calls: 0,
    fail: false,
    port: {
      productionItems: async () => {
        sco.calls++;
        if (sco.fail) throw new Error('SCO is not reachable');
        return sco.items;
      },
      existingClasses: async (names: readonly string[]) => {
        if (sco.fail) throw new Error('SCO is not reachable');
        return new Set(names.filter((n) => sco.classes.has(n)));
      },
    },
  };
  return sco;
}

describe('a deployed process that SCO no longer has', () => {
  let sco: FakeSco;
  let svc: ProcessService;
  let id: string;
  let className: string;

  /** Deploy v1 as far as the Workbench knows, and put it in SCO. */
  const deploy = () => {
    const rec = svc.record(id);
    svc.repo.addRevision({
      caseId: id, rev: 1, definition: rec.definition, logic: rec.logic, specJson: '{}', bplSource: '', sourceSha: 'x',
      systemVersion: 1, poolSize: 2, sqlGenerator: 'mock', deployedAt: 'now',
    });
    svc.repo.setState(id, 'deployed', { currentRev: 1, everDeployed: true });
    sco.items = [...(sco.items ?? []), rec.definition.itemName];
    sco.classes.add(className);
  };

  beforeEach(() => {
    sco = fakeSco();
    svc = new ProcessService({ iris, db: openDatabase(':memory:'), runner, presence: sco.port });
    const c = svc.duplicate(svc.createSample('SampleBP').id, 'PresenceBP');
    id = c.id;
    className = processClassNames(id, 'PresenceBP').className;
  });

  it('stays "deployed" while SCO has its production item and its class', async () => {
    deploy();
    await svc.checkInSco();
    expect(svc.get(id).state).toBe('deployed');
    expect(svc.list().find((p) => p.id === id)!.state).toBe('deployed');
  });

  it('is "missing" when the production item is gone (SCO restarted or restored)', async () => {
    deploy();
    sco.items = ['SC.Core.Queue', 'SC.Core.Router'];
    await svc.checkInSco();
    expect(svc.get(id).state).toBe('missing');
    expect(svc.list().find((p) => p.id === id)!.state).toBe('missing');
  });

  it('is "missing" when the class is gone, even with the item still listed', async () => {
    deploy();
    sco.classes.clear();
    await svc.checkInSco();
    expect(svc.get(id).state).toBe('missing');
  });

  it('"missing" wins over "modified": SCO runs no version at all', async () => {
    deploy();
    const def = svc.record(id).definition;
    svc.update(id, { ...def, nodes: def.nodes.map((n) => (n.kind === 'leaf' ? { ...n, text: `${n.text} (changed)` } : n)) });
    await svc.checkInSco();
    expect(svc.get(id).state).toBe('modified');
    sco.items = [];
    sco.classes.clear();
    await svc.checkInSco();
    expect(svc.get(id).state).toBe('missing');
  });

  it('keeps the stored state when SCO cannot be read: no false alarm', async () => {
    deploy();
    sco.fail = true;
    await expect(svc.checkInSco()).resolves.toBeUndefined();
    expect(svc.get(id).state).toBe('deployed');
  });

  it('keeps the stored state when SCO has no production to look in', async () => {
    deploy();
    sco.items = null;
    await svc.checkInSco();
    expect(svc.get(id).state).toBe('deployed');
  });

  it('keeps the earlier answer when a later check cannot reach SCO', async () => {
    deploy();
    sco.items = [];
    await svc.checkInSco();
    sco.fail = true;
    await svc.checkInSco();
    expect(svc.get(id).state).toBe('missing');
  });

  it('is "deployed" again once SCO has it back (a repair deploy, or SCO restored)', async () => {
    deploy();
    sco.items = [];
    await svc.checkInSco();
    expect(svc.get(id).state).toBe('missing');
    svc.markInSco(id);
    expect(svc.get(id).state).toBe('deployed');
    sco.items = ['PresenceBP'];
    await svc.checkInSco();
    expect(svc.get(id).state).toBe('deployed');
  });

  it('does not ask SCO when nothing is deployed, and a draft stays a draft', async () => {
    await svc.checkInSco();
    expect(sco.calls).toBe(0);
    expect(svc.get(id).state).toBe('draft');
  });

  it('looks up the deployed name, not a rename that is not deployed yet', async () => {
    deploy();
    svc.update(id, { ...svc.record(id).definition, itemName: 'RenamedBP' });
    await svc.checkInSco();
    expect(svc.get(id).state).toBe('modified');
  });
});
