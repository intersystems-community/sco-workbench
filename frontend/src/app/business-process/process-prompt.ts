/**
 * The Create/Update button's agent prompt, as pure functions (design §12.4
 * "Who triggers what", §15.1). When the deploy plan still has nodes to resolve,
 * the button hands the case to the backend `business-process` skill, which
 * resolves each node with the user (generate, preview, confirm), re-plans and
 * deploys through the executor. The prompt only carries ids and facts — the
 * skill re-reads the plan itself and never trusts this text for state.
 */
import { nodeRef } from './node-name';
import { hasDependencies, type DeployPlan, type PlanResolve, type ProcessCase } from '../services/process.models';
import { topDownOrder } from './tree-ops';

/** Prefix that routes the turn to the backend skill. */
export const PROCESS_SKILL_TAG = '[business-process]';
/** Node text is user input; keep each mention to one short line. */
const NODE_TEXT_MAX = 160;

export const RESOLVE_REASON_LABELS: Record<PlanResolve['reason'], string> = {
  unconfirmed: 'not resolved and tested yet',
  're-resolve': 'wording changed, needs resolving again',
  're-test': 'an earlier decision changed, re-test it',
  're-preview': 'its SQL or an input changed: the Workbench Bot tests it again',
  're-confirm': 'a memory it uses changed, test it again',
};

/** One line, trimmed, quotes neutralised, capped — safe to quote in the prompt. */
export function promptText(text: string, max = NODE_TEXT_MAX): string {
  const flat = (text ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').replace(/"/g, "'").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The plan's resolve list, top-down by the tree (the order the skill works in). */
export function orderedResolve(pc: ProcessCase, plan: DeployPlan): PlanResolve[] {
  const order = topDownOrder(pc.definition);
  const rank = (id: string) => {
    const i = order.indexOf(id);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  return [...plan.resolve].sort((a, b) => rank(a.nodeId) - rank(b.nodeId));
}

function modeLine(plan: DeployPlan): string {
  const target = `v${plan.targetRev}`;
  switch (plan.mode) {
    case 'create':
      return `Create (first deploy, ${target})`;
    case 'update':
      return `Update v${plan.currentRev ?? '?'} → ${target}`;
    case 'repair':
      return `Repair (redeploy v${plan.currentRev ?? plan.targetRev} as-is)`;
    case 'noop':
      return plan.actions.some((a) => a.op === 'upgradeSystemClasses')
        ? 'No changes; upgrade the SCO Workbench system classes only'
        : plan.actions.length
          ? 'No changes; update the SCO Workbench support classes only'
          : 'Already up to date';
  }
}

/** A pending rename or type change, and what depends on the deployed name / type. */
function dependencyLines(plan: DeployPlan): string[] {
  const d = plan.dependencies;
  if (!d) return [];
  return [
    `Rename / type change: ${promptText(d.summary, 200)}`,
    ...(hasDependencies(d)
      ? [`Depends on "${promptText(d.from.itemName, 64)}": ${d.kpis.map((k) => `KPI "${promptText(k.name, 128)}" (${k.change})`).concat(d.issues.map((g) => `${g.count} open issue(s) (${g.change})`)).join(', ')}`]
      : []),
  ];
}

/** The friendly one-liner shown as the user's chat message. */
export function processPromptDisplayText(pc: ProcessCase, plan: DeployPlan): string {
  const n = plan.resolve.length;
  const verb = plan.mode === 'create' ? 'create' : 'update';
  return `Resolve ${n} node${n === 1 ? '' : 's'} and ${verb} the business process ${pc.itemName}`;
}

/** The full prompt sent to the backend business-process skill. */
export function buildProcessPrompt(pc: ProcessCase, plan: DeployPlan): string {
  const nodes = new Map(pc.definition.nodes.map((n) => [n.id, n]));
  const resolveLines = orderedResolve(pc, plan).map((r) => {
    const node = nodes.get(r.nodeId);
    const text = node ? ` "${promptText(node.text)}"` : '';
    const kind = node ? ` (${node.kind})` : '';
    const detail = r.detail ? ` — ${promptText(r.detail)}` : '';
    return `- ${r.nodeId}${kind}${text}: ${r.reason} (${RESOLVE_REASON_LABELS[r.reason]})${detail}`;
  });
  const binding = pc.definition.binding;
  return [
    `${PROCESS_SKILL_TAG} Resolve and deploy process case ${pc.id} (${promptText(pc.itemName, 64)}).`,
    `Use the business-process skill (agent workflow).`,
    ``,
    `Case id: ${pc.id}`,
    `Item name: ${promptText(pc.itemName, 64)}`,
    `Bound impacted-object type: ${promptText(binding.impactedObjectType, 64)}`,
    ...(binding.kpiName ? [`KPI: ${promptText(binding.kpiName, 128)}`] : []),
    `SQL generator: ${pc.definition.sqlGenerator}`,
    `Plan seen by the user: ${modeLine(plan)}`,
    ...dependencyLines(plan),
    ``,
    `Decisions to resolve (top-down):`,
    ...resolveLines,
    ``,
    `Steps:`,
    `1. Call sco_plan_process_deploy with caseId "${pc.id}" and work from that fresh plan, not this list.`,
    `2. Resolve every node in plan.resolve top-down, one question at a time: look up the terms,`,
    `   generate the SQL, preview it on a record, take the user's feedback, then save the node logic.`,
    `3. Re-plan, summarise the mode, target revision, changes and warnings, and ask the user to confirm.`,
    ...(hasDependencies(plan.dependencies)
      ? [
          `   The plan lists dependencies (plan.dependencies): tell the user exactly what would be updated (each KPI and`,
          `   the open issues) and what happens if they are left (plan.dependencies.ifLeft), then ask with ask_user_question`,
          `   whether the Workbench updates all of them. Never decide for the user.`,
        ]
      : []),
    `4. Deploy with sco_deploy_process using the new planHash${hasDependencies(plan.dependencies) ? ' and updateDependencies set to the user\'s answer' : ''}. Never call compile or production tools directly.`,
    `5. Report the outcome with ui_report_status { target: "${pc.id}", phase: "deployed", ok, detail }.`,
  ].join('\n');
}

/** The chat line for a node feedback hand-off. */
export function nodeFeedbackDisplayText(nodeId: string, feedback: string): string {
  // What the user sees in the chat: "node 2"; the prompt itself keeps the id the tools use.
  return `Revise ${nodeRef(nodeId)} with my feedback: ${promptText(feedback, 200)}`;
}

/**
 * Feedback on one decision's interpretation or SQL, handed to the business-process
 * skill like Update hands it the resolution — but for this decision only, in the
 * Workbench: it is resolved again and tested with the user; nothing is deployed.
 * The decisions that depend on it need nothing here: their status follows (Re-test /
 * Needs new SQL), and Update's plan lists them and resolves them.
 */
export function buildNodeFeedbackPrompt(pc: ProcessCase, nodeId: string, feedback: string): string {
  const node = pc.definition.nodes.find((n) => n.id === nodeId);
  const logic = pc.drafts[nodeId] ?? pc.nodeLogic[nodeId];
  const binding = pc.definition.binding;
  return [
    `${PROCESS_SKILL_TAG} Revise decision ${nodeId} of process case ${pc.id} (${promptText(pc.itemName, 64)}) with the user's feedback. Do not deploy.`,
    `Use the business-process skill (agent workflow, "Feedback on a decision").`,
    ``,
    `Case id: ${pc.id}`,
    `Item name: ${promptText(pc.itemName, 64)}`,
    `Bound impacted-object type: ${promptText(binding.impactedObjectType, 64)}`,
    `Decision: ${nodeId}${node ? ` (${node.kind}) "${promptText(node.text)}"` : ''}`,
    ...(logic?.interpretation ? [`Current interpretation: ${promptText(logic.interpretation, 400)}`] : []),
    `The user's feedback: ${promptText(feedback, 1000)}`,
    ``,
    `Revise ${nodeId} only. The decisions that depend on it need nothing now: their status follows, and Update's plan resolves them.`,
    ``,
    `Steps:`,
    `1. sco_get_process {caseId: "${pc.id}"}: read ${nodeId}, its branches, and what it uses from the decisions above it (their results, outputs or list).`,
    `2. Work the feedback into ${nodeId}'s precise question (ask the user when it is ambiguous), then sco_generate_node_sql with \`feedback\`.`,
    `3. Preview it, explain it in plain words (sco_set_decision_summary), and ask whether the interpretation and the SQL now look correct.`,
    `4. Once the user agrees, sco_save_node_logic (the editor shows it as Tested). Never call sco_deploy_process.`,
    `5. Report with ui_report_status { target: "${pc.id}", phase: "resolved", ok, detail }, and say that Update checks the rest of the tree and deploys.`,
  ].join('\n');
}
