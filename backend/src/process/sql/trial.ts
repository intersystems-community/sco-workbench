/**
 * Trying other SQL in a preview (the SQL preview's "SQL this preview runs"): the
 * user edits the query a decision answers with and runs it on the same record and
 * time, without changing the decision. The decision keeps its own SQL until the
 * user explicitly uses the edited one (Edit SQL → a new draft, validated like
 * generated SQL). A trial query passes the same checks as stored SQL: one
 * read-only SELECT returning one column (named `answer` whatever it was called),
 * known parameters, and it renders to SCO's positional form.
 */
import type { NodeLogic } from '../process-definition.model.js';
import { ValidationError } from '../../iris/iris-error.js';
import { checkMarkers, renderFrozen } from './markers.js';
import { SqlCheckError, withAnswerAlias } from './statement.js';

/** How many answer queries a decision has: one, or one per clause of a compound If. */
export function answerCount(logic: NodeLogic): number {
  return logic.query.shape === 'compound' ? logic.query.clauses.length : 1;
}

/** The logic with its answer query (or each clause's) replaced by `answers`, after checking them. */
export function withTrialAnswers(logic: NodeLogic, answers: readonly string[]): NodeLogic {
  const count = answerCount(logic);
  if (answers.length !== count) {
    throw new ValidationError(`${logic.nodeId} has ${count === 1 ? 'one query' : `${count} clauses`}; send ${count === 1 ? 'one SQL statement' : 'one SQL statement per clause'}.`);
  }
  const normalized = answers.map((sql, i) => {
    try {
      const named = withAnswerAlias(sql, { derived: true });
      checkMarkers(named);
      renderFrozen(named);
      return named;
    } catch (err) {
      if (err instanceof SqlCheckError) throw new ValidationError(`${count === 1 ? 'The SQL' : `Clause ${i + 1}`}: ${err.message}`);
      throw err;
    }
  });
  const q = logic.query;
  if (q.shape === 'compound') {
    return { ...logic, query: { ...q, clauses: q.clauses.map((c, i) => ({ ...c, query: { ...c.query, answer: normalized[i]! } })) } };
  }
  return { ...logic, query: { ...q, answer: normalized[0]! } };
}
