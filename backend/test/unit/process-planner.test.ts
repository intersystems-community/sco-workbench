import { describe, it, expect } from 'vitest';
import { normalizeClassSource, sourceSha, specIdentity } from '../../src/process/deploy-planner.js';
import { generateProcessClass } from '../../src/process/process-generator.js';
import { mapCompileErrors } from '../../src/process/deploy-executor.js';
import { earlyArrivalDefinition, earlyArrivalLogic } from '../fixtures/early-arrival.js';

describe('drift detection helpers', () => {
  const g = generateProcessClass(earlyArrivalDefinition(), earlyArrivalLogic(), 3, 1);

  it('reads caseUid and rev back from the generated class', () => {
    expect(specIdentity(g.bplSource)).toEqual({ caseUid: earlyArrivalDefinition().caseUid, rev: 3 });
    expect(specIdentity(g.bplSource.replace(/\n/g, '\r\n'))).toEqual({ caseUid: earlyArrivalDefinition().caseUid, rev: 3 });
    expect(specIdentity('Class X {}')).toEqual({ caseUid: null, rev: null });
  });

  it('ignores the Storage block IRIS adds on compile, and trailing whitespace', () => {
    const compiled = g.bplSource.replace(/\n}\n$/, '\nStorage Default\n{\n<Type>%Storage.Persistent</Type>\n}\n\n}\n').replace(/\n/g, '  \n');
    expect(sourceSha(compiled)).toBe(sourceSha(g.bplSource));
    expect(normalizeClassSource(compiled)).not.toContain('Storage');
  });

  it('a real edit changes the sha', () => {
    expect(sourceSha(g.bplSource.replace('Refuse delivery', 'Refuse it'))).not.toBe(sourceSha(g.bplSource));
  });

  it('maps compile errors back to node ids', () => {
    expect(mapCompileErrors(["ERROR: activity 'n5 · Refuse delivery': bad", 'other'])).toEqual({ n5: "ERROR: activity 'n5 · Refuse delivery': bad" });
  });
});
