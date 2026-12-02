/**
 * The intro's three examples as read-only built-in decision trees (example-processes.ts):
 * each is a valid tree — also with Human decision nodes off — and opening one creates it
 * once, read-only, then returns the same process.
 */
import { describe, it, expect } from 'vitest';
import { EXAMPLE_KEYS, EXAMPLE_PROCESSES, exampleLogic } from '../../src/process/example-processes.js';
import { validateLogic } from '../../src/process/process-validator.js';
import { nodeStatuses } from '../../src/process/staleness.js';
import { LEGACY_SAMPLE_ITEM_NAME, SAMPLE_ITEM_NAME, sampleDefinitionInput } from '../../src/process/sample-process.js';
import { validateDefinition } from '../../src/process/process-validator.js';
import { ProcessService } from '../../src/process/process-service.js';
import { openDatabase } from '../../src/db/sqlite.js';
import { LIMITS, type ProcessDefinition } from '../../src/process/process-definition.model.js';
import type { IrisServices } from '../../src/iris/index.js';
import type { SqlRunner } from '../../src/process/sql/runner.js';

const runner: SqlRunner = { run: async () => ({ ok: true, columns: [], rows: [], ms: 1 }), prepareError: async () => null, now: async () => '2026-11-16 10:00:00' };

describe('the intro examples as decision trees', () => {
  it.each(EXAMPLE_KEYS)('%s is a valid tree, without Human decision nodes, and every recommendation fits', (key) => {
    const def = { ...EXAMPLE_PROCESSES[key](), id: '1', caseUid: 'c', updatedAt: '' } as ProcessDefinition;
    const errors = validateDefinition(def, { workflowEnabled: false }).issues.filter((i) => i.severity === 'error');
    expect(errors, JSON.stringify(errors)).toEqual([]);
    expect(def.nodes.some((n) => n.kind === 'workflow')).toBe(false);
    for (const n of def.nodes.filter((x) => x.kind === 'leaf')) {
      expect(n.text.length).toBeLessThanOrEqual(LIMITS.leafText);
      expect(n.text).not.toMatch(/[\r\n]/);
    }
    expect(def.nextNodeSeq).toBeGreaterThan(Math.max(...def.nodes.map((n) => Number(n.id.slice(1)))));
  });

  it('opening one creates it read-only (built-in) the first time, then returns the same process', () => {
    const service = new ProcessService({ iris: {} as IrisServices, db: openDatabase(':memory:'), runner });
    const first = service.openExample('late-sales-order');
    expect(first.definition.itemName).toBe('ExampleLateSalesOrder');
    expect(first.definition.binding.impactedObjectType).toBe('SalesOrder');
    expect(service.record(first.id).builtIn).toBe(true);
    // Ready to deploy: every decision node has tested SQL.
    expect(Object.keys(first.nodeLogic).sort()).toEqual(['n2', 'n4', 'n6']);
    expect(Object.values(first.nodeStatus).every((st) => st.status === 'confirmed')).toBe(true);
    expect(service.openExample('late-sales-order').id).toBe(first.id);
    // The three are separate processes.
    const ids = new Set(EXAMPLE_KEYS.map((k) => service.openExample(k).id));
    expect(ids.size).toBe(3);
  });

  it('the examples are in the list from the start, once each: one deleted stays deleted (its intro link brings it back)', () => {
    const service = new ProcessService({ iris: {} as IrisServices, db: openDatabase(':memory:'), runner });
    const added = service.seedExamplesOnce();
    expect(added.map((p) => p.definition.itemName)).toEqual(['ExampleLateSalesOrder', 'ExampleSupplierDelay', 'ExampleLowInventory']);
    expect(added.every((p) => service.record(p.id).builtIn)).toBe(true);
    expect(service.seedExamplesOnce()).toEqual([]); // not again
    // Deleted: not seeded back on the next start; opening it from the intro creates it again.
    service.repo.setState(added[0]!.id, 'deleted');
    expect(service.seedExamplesOnce()).toEqual([]);
    expect(service.openExample('late-sales-order').id).not.toBe(added[0]!.id);
  });

  it('a process of the user\'s with an example\'s name is left alone', () => {
    const service = new ProcessService({ iris: {} as IrisServices, db: openDatabase(':memory:'), runner });
    const mine = service.create({ ...EXAMPLE_PROCESSES['low-inventory'](), description: 'mine' });
    const added = service.seedExamplesOnce();
    expect(added.map((p) => p.definition.itemName)).toEqual(['ExampleLateSalesOrder', 'ExampleSupplierDelay']);
    expect(service.record(mine.id).builtIn).toBe(false);
  });

  it.each(EXAMPLE_KEYS)('%s: every decision node has SQL that passes the checks, and reads Tested (ready to deploy)', (key) => {
    const def = { ...EXAMPLE_PROCESSES[key](), id: '1', caseUid: 'c', updatedAt: '' } as ProcessDefinition;
    const logic = exampleLogic(key, def);
    const decisions = def.nodes.filter((n) => n.kind === 'if' || n.kind === 'switch').map((n) => n.id);
    expect(Object.keys(logic).sort()).toEqual([...decisions].sort());
    for (const id of decisions) {
      const errors = validateLogic(def, logic, logic[id]!).filter((p) => p.severity === 'error');
      expect(errors, `${key} ${id}: ${JSON.stringify(errors)}`).toEqual([]);
    }
    expect(Object.values(nodeStatuses(def, logic)).map((st) => st.status)).toEqual(decisions.map(() => 'confirmed'));
  });

  it('on start, the sample takes its new name, and an example never deployed gets its tested SQL; once only', () => {
    const service = new ProcessService({ iris: {} as IrisServices, db: openDatabase(':memory:'), runner });
    const old = service.create({ ...sampleDefinitionInput(), itemName: LEGACY_SAMPLE_ITEM_NAME }, { builtIn: true });
    // An example added before it had SQL.
    const bare = service.create(EXAMPLE_PROCESSES['low-inventory'](), { builtIn: true });
    expect(service.refreshBuiltIns()).toEqual([`${LEGACY_SAMPLE_ITEM_NAME} → ${SAMPLE_ITEM_NAME}`, 'ExampleLowInventory']);
    expect(service.record(old.id).definition.itemName).toBe('ExampleLateSupplyShipment');
    expect(Object.keys(service.record(bare.id).logic).sort()).toEqual(['n2', 'n4']);
    expect(service.refreshBuiltIns()).toEqual([]);
  });

  it("an example that was deployed is left as it is; a user's process is never touched", () => {
    const service = new ProcessService({ iris: {} as IrisServices, db: openDatabase(':memory:'), runner });
    const deployed = service.create(EXAMPLE_PROCESSES['supplier-delay'](), { builtIn: true });
    service.repo.setState(deployed.id, 'deployed', { currentRev: 1, everDeployed: true });
    const mine = service.create(EXAMPLE_PROCESSES['late-sales-order']());
    expect(service.refreshBuiltIns()).toEqual([]);
    expect(service.record(deployed.id).logic).toEqual({});
    expect(service.record(mine.id).logic).toEqual({});
  });
});
