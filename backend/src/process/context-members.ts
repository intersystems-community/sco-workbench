/**
 * Names a result variable may not take (design §8.2 rule 10). A result variable
 * becomes a BPL context property of the generated `.Context` subclass of
 * SC.Workbench.BP.IssueContext, so it must not collide with anything that class
 * (or its supers) already defines, nor with the variables a BPL <code> block sees.
 *
 * A unit test parses the IssueContext source in system-classes.ts and fails if a
 * member is missing here, so the two cannot drift.
 */

/** Properties and methods of SC.Workbench.BP.IssueContext and SC.Core.BP.IssueContext. */
export const CONTEXT_MEMBERS: readonly string[] = [
  // SC.Core.BP.IssueContext
  'issueId',
  'issue',
  'analysis',
  'newScenario',
  'issueIdSet',
  'createNewScenario',
  'addScenarioToAnalysis',
  'saveAnalysisToIssue',
  'saveWorkflowAnalysisToIssue',
  'getImpactedObject',
  // SC.Workbench.BP.IssueContext
  'impacted',
  'bplClass',
  'spec',
  'rev',
  'runAnalysisId',
  'runIssueUid',
  'runProcess',
  'runNow',
  'runStartedZh',
  'runSteps',
  'resultsJson',
  'outputsJson',
  'outcome',
  'outcomeNode',
  'decisionPath',
  'openStep',
  'wfChoice',
  'wfNode',
  'wfStep',
  'wfAsked',
  'wfCancelled',
  'wfReason',
  'load',
  'queryNode',
  'recommend',
  'undetermined',
  'noRuleMatched',
  'finalise',
  'fail',
  'evaluate',
  'evalExpr',
  'mapValue',
  'canonicalNumber',
  'recordResult',
  'runOutputs',
  'runEvidence',
  'runScalar',
  'runRows',
  'execute',
  'previewJson',
  'prepareError',
  'prepareSelect',
  'fieldValue',
  'paramValue',
  'paramValues',
  'describeNode',
  'stepBegin',
  'stepEnd',
  'stepMark',
  'askBegin',
  'askWaiting',
  'askEnd',
  'workflowCancelled',
  'taskSubject',
  'taskMessage',
  'taskActions',
  'taskUser',
  'liveStatus',
  'cap',
  'node',
  'elapsedMs',
  'utcNow',
  'err',
  'errorText',
];

/** Variables visible inside a generated BPL <code> block. */
export const BPL_SCOPE_NAMES: readonly string[] = ['request', 'response', 'context', 'process', 'status'];

/** Reserved names, lower-cased (ObjectScript member names are case-sensitive, but a near-collision is confusing). */
export const RESERVED_VARIABLE_NAMES: ReadonlySet<string> = new Set(
  [...CONTEXT_MEMBERS, ...BPL_SCOPE_NAMES].map((n) => n.toLowerCase()),
);

/** Ens.BP.Context members all start with %, which the variable pattern already excludes. */
export function isReservedVariableName(name: string): boolean {
  return name.startsWith('%') || RESERVED_VARIABLE_NAMES.has(name.toLowerCase());
}
