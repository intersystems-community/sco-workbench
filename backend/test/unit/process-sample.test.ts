import { describe, it, expect, beforeEach } from 'vitest';
import { openDatabase } from '../../src/db/sqlite.js';
import { ProcessService } from '../../src/process/process-service.js';
import { SAMPLE_ITEM_NAME, sampleDefinitionInput, sampleLogic } from '../../src/process/sample-process.js';
import { logicQueries, validateDefinition, validateLogic } from '../../src/process/process-validator.js';
import { nodeStatuses } from '../../src/process/staleness.js';
import { generateProcessClass, processClassNames } from '../../src/process/process-generator.js';
import { analyzeStatement } from '../../src/process/sql/statement.js';
import { markersIn, parseMarker, renderFrozen } from '../../src/process/sql/markers.js';
import { SYSTEM_VERSION } from '../../src/process/system-classes.js';
import type { ProcessDefinition, SimpleQuery } from '../../src/process/process-definition.model.js';
import type { IrisServices } from '../../src/iris/index.js';
import type { SqlRunner } from '../../src/process/sql/runner.js';
import { ConflictError } from '../../src/iris/iris-error.js';

const def: ProcessDefinition = { ...sampleDefinitionInput(), id: '1', caseUid: '00000000-0000-4000-8000-000000000001', updatedAt: '2026-10-15T00:00:00.000Z' };
const logic = sampleLogic(def, '2026-10-15T09:30:00.000Z');

const runner: SqlRunner = {
  run: async () => ({ ok: true, columns: ['answer'], rows: [], ms: 1 }),
  prepareError: async () => null,
  now: async () => '2026-10-15 09:30:00',
};
const service = () => new ProcessService({ iris: { atelier: { query: async () => [] } } as unknown as IrisServices, db: openDatabase(':memory:'), runner });

describe('the sample business process', () => {
  it('is a valid tree with every decision confirmed', () => {
    const report = validateDefinition(def);
    expect(report.issues.filter((i) => i.severity === 'error')).toEqual([]);
    for (const l of Object.values(logic)) expect(validateLogic(def, logic, l).filter((p) => p.severity === 'error'), l.nodeId).toEqual([]);
    const statuses = nodeStatuses(def, logic);
    expect(Object.values(statuses).map((s) => `${s.nodeId}:${s.status}`)).toEqual(
      ['n2', 'n4', 'n8', 'n9', 'n10', 'n15', 'n17'].map((id) => `${id}:confirmed`),
    );
  });

  it('uses every node kind, query shape, answer type and marker kind', () => {
    expect(new Set(def.nodes.map((n) => n.kind))).toEqual(new Set(['start', 'if', 'switch', 'leaf']));
    const simple = Object.values(logic).flatMap((l) => (l.query.shape === 'compound' ? l.query.clauses.map((c) => c.query) : [l.query])) as SimpleQuery[];
    expect(new Set([...Object.values(logic).map((l) => l.query.shape), ...simple.map((q) => q.shape)])).toEqual(
      new Set(['template', 'scalar', 'set', 'composed', 'compound']),
    );
    expect(new Set(Object.values(logic).map((l) => l.answerType))).toEqual(new Set(['boolean', 'number', 'label']));
    const markers = Object.values(logic).flatMap((l) => logicQueries(l).flatMap((q) => markersIn(q.sql)));
    const kinds = new Set(
      markers.map((m) => {
        const r = parseMarker(m);
        if (r === null) throw new Error(`unknown marker :${m}`);
        return r === 'record' ? 'record' : r.from === 'impacted' ? (r.field === 'uid' ? 'impacted_uid' : 'impacted_field') : r.from;
      }),
    );
    expect(kinds).toEqual(new Set(['impacted_uid', 'impacted_field', 'issue', 'run', 'node', 'output', 'record']));
    // A default branch, a list label and numeric ranges are all on the canvas.
    expect(def.edges.map((e) => e.label)).toEqual(expect.arrayContaining(['tactical, operational', '<1', '1-3', '>3']));
    expect(def.edges.filter((e) => e.fallback).map((e) => e.from)).toEqual(['n2', 'n9']);
  });

  it('every query is a read-only SELECT over the allowed schemas that renders to positional SQL', () => {
    for (const l of Object.values(logic)) {
      for (const q of logicQueries(l)) {
        expect(() => analyzeStatement(q.sql, undefined, { derived: true }), `${l.nodeId} ${q.what}`).not.toThrow();
        if (!q.allowRecord) expect(() => renderFrozen(q.sql)).not.toThrow();
      }
    }
  });

  it('generates its BPL class', () => {
    const names = processClassNames('1', def.itemName);
    const g = generateProcessClass(def, logic, 1, SYSTEM_VERSION, names.className);
    expect(g.bplSource).toContain(`Class ${names.className}`);
    for (const id of ['n2', 'n4', 'n8', 'n9', 'n10', 'n15', 'n17']) expect(g.bplSource).toContain(id);
  });

  describe('seeding', () => {
    let svc: ProcessService;
    beforeEach(() => {
      svc = service();
    });

    it('is created once, fully confirmed, as a draft', () => {
      const seeded = svc.seedSampleOnce();
      expect(seeded?.definition.itemName).toBe(SAMPLE_ITEM_NAME);
      expect(seeded?.state).toBe('draft');
      expect(Object.values(seeded!.nodeStatus).every((s) => s.status === 'confirmed')).toBe(true);
      expect(svc.seedSampleOnce()).toBeNull();
      expect(svc.list().filter((p) => p.itemName === SAMPLE_ITEM_NAME)).toHaveLength(1);
    });

    it('does not come back after the user deletes it, but can be re-created on request', () => {
      const seeded = svc.seedSampleOnce()!;
      svc.repo.deleteDraft(seeded.id);
      expect(svc.seedSampleOnce()).toBeNull();
      expect(svc.list()).toEqual([]);
      const again = svc.createSample();
      expect(Number(again.id)).toBeGreaterThan(Number(seeded.id));
      expect(() => svc.createSample()).toThrow(ConflictError);
    });

    it('a process the user already named like the sample is left alone', () => {
      svc.create({ ...sampleDefinitionInput(), nodes: [{ id: 'n1', kind: 'start', text: 'Mine' }], edges: [], nextNodeSeq: 2 });
      expect(svc.seedSampleOnce()).toBeNull();
      expect(svc.list()).toHaveLength(1);
    });
  });
});
