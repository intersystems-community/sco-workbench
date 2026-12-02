/** Trial SQL in a preview: replaces the answer query (or each clause's) for one run, checked like stored SQL. */
import { describe, it, expect } from 'vitest';
import { answerCount, withTrialAnswers } from '../../src/process/sql/trial.js';
import { sampleDefinitionInput, sampleLogic } from '../../src/process/sample-process.js';
import { ValidationError } from '../../src/iris/iris-error.js';
import type { NodeLogic, ProcessDefinition } from '../../src/process/process-definition.model.js';

const def = { ...sampleDefinitionInput(), id: '1', caseUid: 'u', updatedAt: '' } as unknown as ProcessDefinition;
const all = Object.values(sampleLogic(def));
const simple = all.find((l) => l.query.shape === 'set')!;
const compound = all.find((l) => l.query.shape === 'compound') as NodeLogic & { query: { shape: 'compound'; clauses: { query: { answer: string } }[] } };

describe('withTrialAnswers', () => {
  it('replaces the answer of a simple decision and leaves the rest (row set, evidence) as it is', () => {
    const sql = 'SELECT COUNT(*) AS answer FROM SC_Data.SupplyShipment s WHERE s.uid <> :impacted_uid';
    const t = withTrialAnswers(simple, [sql]);
    expect(t.query).toEqual({ ...simple.query, answer: sql });
    expect(t.evidence).toBe(simple.evidence);
    expect(simple.query).not.toEqual(t.query); // the stored logic is untouched
  });

  it('replaces each clause of a compound If', () => {
    expect(answerCount(compound)).toBe(compound.query.clauses.length);
    const answers = compound.query.clauses.map((_c, i) => `SELECT ${i % 2} AS answer`);
    const t = withTrialAnswers(compound, answers);
    if (t.query.shape !== 'compound') throw new Error('expected compound');
    expect(t.query.clauses.map((c) => c.query.answer)).toEqual(answers);
  });

  it('an edit may name its one column anything (or nothing): it is stored as answer', () => {
    const t = withTrialAnswers(simple, ['SELECT COUNT(*) FROM SC_Data.SupplyShipment s WHERE s.uid <> :impacted_uid']);
    expect(t.query.shape !== 'compound' && t.query.answer).toBe('SELECT COUNT(*) AS answer FROM SC_Data.SupplyShipment s WHERE s.uid <> :impacted_uid');
  });

  it.each([
    ['two columns', () => withTrialAnswers(simple, ['SELECT 1 AS answer, 2 AS other']), /exactly one column; it returns 2/],
    ['not one query per clause', () => withTrialAnswers(simple, ['SELECT 1 AS answer', 'SELECT 2 AS answer']), /send one SQL statement/],
    ['a write', () => withTrialAnswers(simple, ['DELETE FROM SC_Data.SupplyShipment']), /The SQL:/],
    ['two statements', () => withTrialAnswers(simple, ['SELECT 1 AS answer; SELECT 2 AS answer']), /The SQL:/],
    ['an unknown parameter', () => withTrialAnswers(simple, ['SELECT 1 AS answer WHERE :nope = 1']), /Unknown parameter :nope/],
    ['a per-record marker outside a condition', () => withTrialAnswers(simple, ['SELECT 1 AS answer WHERE :record_uid = 1']), /record_uid/],
  ])('refuses %s', (_what, run, why) => {
    expect(run).toThrow(ValidationError);
    expect(run).toThrow(why);
  });
});
