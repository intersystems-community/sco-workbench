import type { QuestionBroker } from '../server/question.js';
import { approveDecision, approveDelete, approveDeploy } from './process-approval.js';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { ProcessRuntime } from '../process/runtime.js';
import { readLiveAnalysis } from '../iris/run-trace-ops.js';
import { generateProcessClass, processClassNames } from '../process/process-generator.js';
import { SYSTEM_VERSION } from '../process/system-classes.js';
import { generateBodySchema } from '../server/process-routes.js';
import type { GenerateRequestBody } from '../process/api-models.js';
import { ok, fail, guard } from './result.js';

/**
 * The business-process tools (design §15.2) the `business-process` skill uses to
 * resolve each decision node and deploy through the deterministic executor. The
 * skill never writes SQL itself and never calls the compile or production tools
 * for a business process — generation, validation, derivation and the
 * plan/apply executor do that.
 *
 * Without a runtime (no database in this embedding) every tool reports that it is
 * unavailable; the tool LIST is always the same so the prompt-cache prefix is stable.
 */
/**
 * `questions` backs the user's go-ahead that sco_save_node_logic, sco_deploy_process
 * and sco_delete_process ask for themselves (process-approval.ts). Without one (a
 * harness with no chat), nobody can be asked, and those tools proceed.
 */
export function processTools(rt?: ProcessRuntime, questions?: QuestionBroker) {
  const caseId = z.string().regex(/^[0-9]+$/).describe('The business-process case id (numeric).');
  const nodeId = z.string().regex(/^n[1-9][0-9]*$/).describe('A decision node id, e.g. "n2".');
  const need = (): ProcessRuntime => {
    if (!rt) throw new Error('Business processes are not available in this session.');
    return rt;
  };

  const getProcess = tool(
    'sco_get_process',
    'Read one business-process case: its decision tree (nodes, edges and their parsed meaning), each decision node\'s status ' +
      '(confirmed / unconfirmed / re-resolve / re-test / re-preview / re-confirm), its confirmed logic (precise question, SQL with ' +
      ':markers, result variable, outputs) and any unconfirmed draft. Read this before resolving nodes. Read-only.',
    { caseId },
    async ({ caseId: id }) =>
      guard(async () => {
        const c = need().service.get(id);
        return ok({ process: c });
      }),
    { annotations: { title: 'Get business process', readOnlyHint: true } },
  );

  const validate = tool(
    'sco_validate_process_definition',
    'Check a business process\'s decision tree against the structural rules (one Start, a tree, If = one Yes and one No branch, ' +
      'Switch labels that parse and do not overlap, recommendations ≤ 128 characters, …). Returns errors and warnings with node/edge ids, ' +
      'the answer type each decision needs, and every edge label in words. Read-only.',
    { caseId },
    async ({ caseId: id }) =>
      guard(async () => {
        const c = need().service.get(id);
        return ok({ validation: c.validation });
      }),
    { annotations: { title: 'Validate business process', readOnlyHint: true } },
  );

  const plan = tool(
    'sco_plan_process_deploy',
    'Compute the deploy plan for a business process: compares the Workbench draft with what SCO actually runs and returns the mode ' +
      '(create / update / repair / noop), the nodes that still need resolution (`resolve`, process them top-down), what changes, blockers, ' +
      'warnings, the exact actions the executor will take, and the planHash to pass to sco_deploy_process. Read-only.',
    { caseId },
    async ({ caseId: id }) =>
      guard(async () => {
        const p = await need().executor.plan(id);
        return ok({ plan: p });
      }),
    { annotations: { title: 'Plan business-process deploy', readOnlyHint: true } },
  );

  /** Generation failures that are not about the SQL: fixed first, never by writing SQL instead. */
  const NOT_A_SQL_FAILURE: ReadonlySet<string> = new Set([
    'invalid-tree', 'edges', 'not-decision', 'not-ancestor', 'unknown-field', 'compound-if', 'combine', 'template-yes-no', 'bad-column', 'aggregate-type', 'no-fixture',
  ]);

  const generate = tool(
    'sco_generate_node_sql',
    'Generate, validate and preview the SQL for ONE decision node from its precise question (design §9). Choose the shape: ' +
      '"template" (a Switch whose value IS one field of the impacted record: give `field` — never for an If: a field is not yes/no, ' +
      'so "stock is less than 400" is "scalar" with the comparison); "set" (yes/no or count-like questions over a set of records: ' +
      'give `columns` the row set needs and `aggregate` — {fn:"exists"} or {fn:"count",op:">",value:2} for yes/no, ' +
      '{fn:"sum",column:"quantity",emptyAs:0} etc. for numbers — and `orderBy` for evidence and outputs); "scalar" (a computed value about ' +
      'one record); "composed" ("any/all/none/at least n of THOSE records": give `over` = the ancestor set node and `quantifier`); ' +
      '"compound" (an If with several clauses: give `clauses` and `combine` ALL / ANY / "1 AND (2 OR 3)"). List every earlier node whose ' +
      'value or output the question uses in `refersTo`. The backend writes literal example values, parameterises them, proves the result ' +
      'is unchanged, derives answers/evidence, and returns an UNCONFIRMED draft plus its preview (value, branch taken, evidence rows). ' +
      'Pass `tables` and `fields` (the exact Table.column names you mapped): unknown fields are refused with the table\'s real columns, and the ' +
      'rest are named in the request. Never pass SQL you wrote yourself in `manualSql` — that is only for SQL the USER typed. When generation ' +
      'fails on the SQL itself (the result says `next`), write it yourself and pass it as `workbenchSql`. Reads SCO data; changes nothing in SCO.',
    { caseId, nodeId, ...generateBodySchema.shape },
    async (args) =>
      guard(async () => {
        const { caseId: id, nodeId: nid, ...body } = args as { caseId: string; nodeId: string } & GenerateRequestBody;
        const r = await need().service.generate(id, nid, body);
        if (r.ok) return ok({ ...r });
        // A failure of the SQL itself: the Workbench AI writes it (workbenchSql). Anything else is fixed first.
        const own = !!(body.workbenchSql || body.manualSql);
        const next = own
          ? 'Fix the SQL from the error and call again with the corrected workbenchSql.'
          : !r.reason || !NOT_A_SQL_FAILURE.has(r.reason)
            ? 'Write the SQL yourself from the data model (sco_get_data_object / sco_list_properties) and call sco_generate_node_sql again with it as workbenchSql: same question and shape, for the same preview record.'
            : undefined;
        return fail(r.error ?? 'Generation failed.', { reason: r.reason, attempts: r.attempts, ...(next ? { next } : {}) });
      }),
    { annotations: { title: 'Generate decision SQL', readOnlyHint: true } },
  );

  const preview = tool(
    'sco_preview_node_sql',
    'Run a decision node\'s SQL (its draft when useDraft is true, else its confirmed SQL) on a record, as of a time, exactly as an ' +
      'analysis would: returns the value, the branch it takes, the evidence rows, named outputs, each clause of a compound node, and ' +
      'the values of the decisions above it on the same record (and whether the tree would even reach this node there). Read-only.',
    {
      caseId,
      nodeId,
      record: z.string().max(256).optional().describe('uid of a record of the bound type; default: the newest issue\'s record.'),
      asOf: z.string().max(40).optional().describe('"YYYY-MM-DD HH:MM" in SCO local time (no time zone) to test "today" logic; default: SCO now.'),
      useDraft: z.boolean().optional(),
    },
    async ({ caseId: id, nodeId: nid, ...opts }) =>
      guard(async () => ok({ preview: await need().service.preview(id, nid, opts) })),
    { annotations: { title: 'Preview decision SQL', readOnlyHint: true } },
  );

  const records = tool(
    'sco_list_records',
    'List records of an SCO object type (uid plus a few key fields), optionally filtered by a uid or name prefix, and the default ' +
      'preview record (the newest issue\'s impacted record). Use it to pick a preview record where the question has a real answer. Read-only.',
    {
      type: z.string().describe('The bound object type, e.g. "SupplyShipment".'),
      search: z.string().max(100).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async ({ type, search, limit }) =>
      guard(async () => ok({ ...(await need().service.records(type, search ?? '', limit ?? 20)) })),
    { annotations: { title: 'List records', readOnlyHint: true } },
  );

  const save = tool(
    'sco_save_node_logic',
    'Confirm a node\'s previewed draft and FREEZE its SQL (design §10.1 step 9). FIRST write, as a normal chat message, what the user ' +
      'judges: the interpretation, how the answer is decided in plain words (stored with sco_set_decision_summary — required), every ' +
      'assumption you made, the preview (record, time, value, branch) and the SQL. Then call this: it asks the user one short question ' +
      '("Is n2 correct as described above?") and saves only on "Correct — save it"; otherwise it changes nothing and returns their ' +
      'feedback: revise with sco_generate_node_sql (pass it as feedback) and call this again. Do not ask the question in text too. ' +
      'Re-validates everything (read-only SQL, parameters from ancestors, answer type, labels, result variable valid and unique, a preview ' +
      'exists); flags such as a fixed date (FIXED_DATE) or no data to preview on (NO_DATA) must be listed in acceptFlags only when the user accepted them. Writes the Workbench database only.',
    {
      caseId,
      nodeId,
      variableName: z.string().max(40).optional().describe('lower camelCase, named after the business meaning (e.g. moreShipmentsToday).'),
      interpretation: z.string().max(1000).optional().describe('The one-sentence restatement the user confirmed.'),
      label: z.string().max(120).optional().describe('A short title for traces, e.g. "More shipments coming today?".'),
      acceptFlags: z.array(z.string()).max(10).optional(),
      decisionSummary: z.string().max(2000).optional().describe('How the answer is decided, in plain words (see sco_set_decision_summary); updates the one already set.'),
      record: z.string().max(128).optional().describe('The record you previewed it on, for a node whose new SQL was never run (edited by hand): that run becomes its test.'),
    },
    async ({ caseId: id, nodeId: nid, record, ...opts }) =>
      guard(async () => {
        const service = need().service;
        if (questions) {
          const c = opts.decisionSummary ? service.setSummaries(id, nid, { decision: opts.decisionSummary }) : service.get(id);
          const l = c.drafts[nid] ?? c.nodeLogic[nid];
          // What the user confirms is the plain-words description the assistant wrote above: it must exist.
          if (l && !l.decisionSummary?.trim()) {
            return fail(
              `Store how ${nid}'s answer is decided in plain words first (sco_set_decision_summary), write it in the chat with the interpretation, your assumptions, the preview and the SQL, then call sco_save_node_logic again.`,
              { confirmed: false, nodeId: nid },
            );
          }
          const answer = await approveDecision(questions, nid);
          if (!answer.approved) {
            return fail(
              answer.feedback
                ? `The user did not confirm ${nid}: "${answer.feedback}". Revise it with sco_generate_node_sql (pass this as feedback), show the new preview, then call sco_save_node_logic again.`
                : `The user did not confirm ${nid}. Ask what is wrong, revise it with sco_generate_node_sql, then call sco_save_node_logic again.`,
              { confirmed: false, nodeId: nid, feedback: answer.feedback },
            );
          }
        }
        const pending = service.get(id).drafts[nid];
        // New SQL never run (edited by hand): run it on the record the user saw, and record that run.
        const c = await service.confirm(id, nid, { ...opts, ...(pending && !pending.preview && record ? { testedOn: { record } } : {}) });
        return ok({ confirmed: nid, nodeStatus: c.nodeStatus });
      }),
    { annotations: { title: 'Confirm decision SQL' } },
  );

  const decisionSummary = tool(
    'sco_set_decision_summary',
    'Store, for a business user, HOW THE ANSWER IS DECIDED by a node\'s decision SQL, in plain words (the editor shows it as the ' +
      'Summary\'s "How the answer is decided"). Write it after every sco_generate_node_sql, from the draft: start from its sqlSummary ' +
      '(the SCO AI Assistant\'s sql_summary from query_data: what the row set or query finds) and explain the decision SQL itself — the ' +
      'derived answer (EXISTS: yes when that list has at least one record; COUNT compared with a number; the value compared with each ' +
      'branch) — in business terms: "this <type>" for the impacted object, "the time of the run" for :run_now, earlier decisions by ' +
      'their meaning. No SQL words, no table or column names unless they are business terms. One paragraph, at most 600 characters. ' +
      'Also, when you can say it more specifically than the editor does, what the rows query shows (rowsSummary — always after the user ' +
      'edited the rows SQL) and which record each named output picks (outputSummaries). ' +
      'Writes the Workbench database only (on the draft under review, else the confirmed logic).',
    {
      caseId,
      nodeId,
      decisionSummary: z.string().min(1).max(2000).optional(),
      rowsSummary: z
        .string()
        .min(1)
        .max(2000)
        .optional()
        .describe('What the rows query (evidence) shows, specific to this decision: which records, why they explain the answer. Write it when the rows SQL was edited.'),
      outputSummaries: z.record(z.string(), z.string().min(1).max(600)).optional().describe('Output name → which record it picks, in plain words.'),
    },
    async ({ caseId: id, nodeId: nid, decisionSummary: text, rowsSummary, outputSummaries }) =>
      guard(async () => {
        if (!text && !rowsSummary && !outputSummaries) return fail('Give at least one summary: decisionSummary, rowsSummary or outputSummaries.');
        const c = need().service.setSummaries(id, nid, {
          ...(text ? { decision: text } : {}),
          ...(rowsSummary ? { rows: rowsSummary } : {}),
          ...(outputSummaries ? { outputs: outputSummaries } : {}),
        });
        const l = c.drafts[nid] ?? c.nodeLogic[nid];
        return ok({ nodeId: nid, decisionSummary: l?.decisionSummary, rowsSummary: l?.rowsSummary, outputs: (l?.outputs ?? []).map((o) => ({ name: o.name, summary: o.summary })) });
      }),
    { annotations: { title: 'Explain the decision' } },
  );

  const addOutput = tool(
    'sco_add_named_output',
    'Give a confirmed SET-shaped decision a named output — one record of its set, e.g. "the earliest-arriving one" — so a later node ' +
      'can refer to "that shipment" as :out_<nodeId>_<name> (design §9.5). Derived from the row set with no AI; the node\'s answer is unchanged. ' +
      'Writes the Workbench database only.',
    {
      caseId,
      nodeId,
      name: z.string().regex(/^[a-z][A-Za-z0-9]{0,39}$/),
      type: z.enum(['string', 'number']).optional(),
      orderBy: z.array(z.object({ column: z.string(), dir: z.enum(['asc', 'desc']) })).min(1).max(5),
      column: z.string().optional().describe('Row-set column to return; default uid.'),
      summary: z
        .string()
        .max(600)
        .optional()
        .describe(
          'Which record it picks, in plain words from what the user said — e.g. "The most overdue of these shipments: the one whose committed ' +
            'arrival passed first." Specific to this list and order, no SQL words, ≤ 300 characters. Shown with the output in the editor.',
        ),
    },
    async ({ caseId: id, nodeId: nid, name, type, orderBy, column, summary }) =>
      guard(async () => {
        const c = need().service.addOutput(id, nid, { name, type: type ?? 'string', orderBy, ...(column ? { column } : {}), ...(summary ? { summary } : {}) });
        return ok({ outputs: c.nodeLogic[nid]?.outputs ?? [] });
      }),
    { annotations: { title: 'Add named output' } },
  );

  const sources = tool(
    'sco_preview_process_classes',
    'Render the business process\'s generated class (XData WorkbenchSpec + XData BPL) without deploying anything — for explaining or ' +
      'debugging what would be deployed. Read-only.',
    { caseId },
    async ({ caseId: id }) =>
      guard(async () => {
        const c = need().service.record(id);
        const next = (need().service.repo.latestRevisionNumber(id) || 0) + 1;
        const g = generateProcessClass(c.definition, c.logic, next, SYSTEM_VERSION);
        return ok({ className: processClassNames(id, c.definition.itemName).className, rev: next, source: g.bplSource });
      }),
    { annotations: { title: 'Preview process classes', readOnlyHint: true } },
  );

  const deploy = tool(
    'sco_deploy_process',
    'Deploy a business process exactly as planned: the executor re-plans and refuses if the planHash changed, dry-compiles, pauses the ' +
      'item for an update, compiles, registers / enables the production item, verifies and records the revision — with automatic rollback. ' +
      'Pass the planHash from sco_plan_process_deploy. FIRST write the plan as a normal chat message (mode and version, the changes, what ' +
      'will happen in SCO, every heads-up); then call this: it asks the user one short question ("Create X v1 in SCO, as planned above?") ' +
      'and deploys only on "Deploy"; otherwise SCO is not touched. Do not ask "Deploy?" in text too. Changes the SCO instance.',
    {
      caseId,
      planHash: z.string().min(1),
      overrideDrift: z.boolean().optional().describe('Only when the user explicitly chose to overwrite a change made directly in SCO.'),
      updateDependencies: z
        .boolean()
        .optional()
        .describe(
          "REQUIRED when the plan has `dependencies` with KPIs or issues (a rename or a type change): the user's answer to whether the Workbench " +
            'updates them — true updates every one listed, false leaves them. Ask with ask_user_question first; never decide for the user.',
        ),
    },
    async ({ caseId: id, planHash, overrideDrift, updateDependencies }) =>
      guard(async () => {
        const { executor, service } = need();
        if (questions) {
          const plan = await executor.plan(id);
          if (plan.planHash !== planHash) {
            return fail('The plan changed since it was computed: call sco_plan_process_deploy again and show the user the new plan.', { planHash: plan.planHash });
          }
          const answer = await approveDeploy(questions, plan, service.record(id).definition.itemName);
          if (!answer.approved) {
            return fail(answer.feedback ? `The user did not approve the deploy: "${answer.feedback}". Nothing changed in SCO.` : 'The user cancelled the deploy. Nothing changed in SCO.', {
              deployed: false,
              feedback: answer.feedback,
            });
          }
        }
        const r = await executor.deploy(id, planHash, { overrideDrift, updateDependencies });
        return r.ok ? ok({ ...r }) : fail(r.error ?? 'Deploy failed.', { ...r });
      }),
    { annotations: { title: 'Deploy business process', destructiveHint: true } },
  );

  const del = tool(
    'sco_delete_process',
    'Delete a business process: refused while an analysis is queued or running; disables and removes its production item, deletes its ' +
      'generated classes from SCO, and keeps its revisions and run traces. Changes the SCO instance. KPIs whose analysis service is the ' +
      'process and its open issues would then point to a process that no longer exists: called without `clearDependencies`, it changes ' +
      'nothing and returns them (dependencies) when there are any — tell the user what would be cleared, ask with ask_user_question, ' +
      'and call it again with their answer.',
    {
      caseId,
      clearDependencies: z
        .boolean()
        .optional()
        .describe("The user's answer: true clears those KPIs' analysis service and the open issues' process; false leaves them."),
    },
    async ({ caseId: id, clearDependencies }) =>
      guard(async () => {
        const ex = need().executor;
        if (clearDependencies === undefined) {
          const plan = await ex.deletePlan(id);
          if (plan.dependencies && (plan.dependencies.kpis.length || plan.dependencies.issues.length)) {
            return fail('Ask the user whether to also clear the KPIs and open issues that use this process, then call again with clearDependencies.', {
              plan,
            });
          }
        }
        if (questions) {
          const plan = await ex.deletePlan(id);
          if (plan.blockers.length) return fail(plan.blockers.map((b) => b.detail).join(' '), { plan });
          const answer = await approveDelete(questions, need().service.record(id).definition.itemName);
          if (!answer.approved) {
            return fail(answer.feedback ? `The user did not approve the delete: "${answer.feedback}". Nothing was deleted.` : 'The user cancelled the delete. Nothing was deleted.', {
              deleted: false,
            });
          }
        }
        const r = await ex.delete(id, clearDependencies === undefined ? {} : { clearDependencies });
        return r.ok ? ok({ ...r }) : fail(r.error ?? 'Delete failed.', { ...r });
      }),
    { annotations: { title: 'Delete business process', destructiveHint: true } },
  );

  const run = tool(
    'sco_run_issue_analysis',
    'Run (or re-run) the analysis of an EXISTING issue with a business process, through SCO\'s own API. SCO queues it and picks it up ' +
      'within about 30 seconds; follow it with sco_get_analysis_trace. Changes the SCO instance.',
    {
      issueUid: z.string().min(1).max(256),
      processName: z.string().max(64).optional().describe('The production item name; default: the issue\'s own processName.'),
    },
    async ({ issueUid, processName }) =>
      guard(async () => ok({ analysis: await need().scbi.runIssueAnalysis(issueUid, processName) })),
    { annotations: { title: 'Run issue analysis' } },
  );

  const trace = tool(
    'sco_get_analysis_trace',
    'The latest analysis of an issue: its stage (queued / dispatching / waiting / running / awaiting / completed / failed), the recommendation, ' +
      'and every step a Workbench process recorded — each decision\'s SQL, bound parameter values, value, clauses, outputs and evidence rows. ' +
      'Poll it every few seconds after sco_run_issue_analysis until `terminal` is true. Stage `awaiting`: the run waits for a person on a Workflow node ' +
      '(`task` has its options); stop polling and tell the user to choose in Test or on the issue page — never choose for them. Read-only.',
    { issueUid: z.string().min(1).max(256) },
    async ({ issueUid }) =>
      guard(async () => {
        const r = need();
        return ok({ live: await readLiveAnalysis(r.service.iris.atelier, issueUid, r.lookup) });
      }),
    { annotations: { title: 'Analysis trace', readOnlyHint: true } },
  );

  return [getProcess, validate, plan, generate, preview, records, save, decisionSummary, addOutput, sources, deploy, del, run, trace];
}

export const PROCESS_TOOL_NAMES = [
  'sco_get_process',
  'sco_validate_process_definition',
  'sco_plan_process_deploy',
  'sco_generate_node_sql',
  'sco_preview_node_sql',
  'sco_list_records',
  'sco_save_node_logic',
  'sco_set_decision_summary',
  'sco_add_named_output',
  'sco_preview_process_classes',
  'sco_deploy_process',
  'sco_delete_process',
  'sco_run_issue_analysis',
  'sco_get_analysis_trace',
] as const;
