/**
 * The generated issue-analysis BPL class (design §11.5). A pure function of
 * (definition, node logic, rev, system version): byte-stable for the same input.
 *
 * Invariants (§11.7, unit-tested):
 *  - only <process> <context> <sequence> <scope> <code> <switch> <case> <default>
 *    <faulthandlers> <catchall>; never <sql>, <alert>, <transform>. The one exception is a
 *    workflow node (docs/design/2026-11-02-workflow-node-design.md §4): one async <call> of
 *    an EnsLib.Workflow.TaskRequest to WORKFLOW_ITEM, with <assign>s, and its <sync>;
 *    nothing else is ever sent, so SCO's detector sees the task as the run's only message;
 *  - system steps only through the context class: one Load, one Finalise, one Fail;
 *  - every decision is exactly one context.QueryNode("nX") inside the branch that
 *    reaches it (only nodes on the taken path run), and starts with an
 *    Undetermined case; every outcome falls through to the single Finalise;
 *  - user text reaches the XML only through xmlAttr, never inside CDATA.
 */
import { osStr, sanitizeClassSegment, xmlAttr } from '../codegen/escape.js';
import type { NodeLogicMap, ProcessDefinition } from './process-definition.model.js';
import { buildTree, workflowOptionsOf, type ProcessTree } from './process-tree.js';
import { decisionEdges } from './process-validator.js';
import { renderCondition, undeterminedCondition } from './predicate-renderer.js';
import { buildSpec, nodeLabel, renderSpecJson, type WorkbenchSpec } from './spec-renderer.js';

export const CONTEXT_CLASS = 'SC.Workbench.BP.IssueContext';

/**
 * The production item workflow tasks are sent to (EnsLib.Workflow.Operation). Its name is
 * also the workflow role the Workbench user is a member of (Admin.EnsureWorkflow).
 */
export const WORKFLOW_ITEM = 'SCO Workbench Admin';
/** Its first name: processes deployed before the rename send their tasks there until updated. */
export const LEGACY_WORKFLOW_ITEM = 'SC Workbench Workflow';
export const WORKFLOW_ITEM_CLASS = 'EnsLib.Workflow.Operation';

/** Does the tree send a workflow task anywhere? */
export function hasWorkflow(def: Pick<ProcessDefinition, 'nodes'>): boolean {
  return def.nodes.some((n) => n.kind === 'workflow');
}

export interface ProcessClassNames {
  /** The production item's class. */
  className: string;
  /** The throwaway class compiled first by the deploy executor. */
  candidateClassName: string;
  /** Package holding everything this case generates. */
  packageName: string;
}

export function processClassNames(caseId: string, itemName: string): ProcessClassNames {
  if (!/^[0-9]+$/.test(caseId)) throw new Error(`Case id "${caseId}" must be numeric.`);
  const name = sanitizeClassSegment(itemName, 'Analysis');
  const pkg = `SC.Workbench.Process${caseId}`;
  return {
    className: `${pkg}.BP.${name}Process`,
    candidateClassName: `${pkg}.Candidate.${name}Process`,
    packageName: pkg,
  };
}

export interface GeneratedProcess {
  className: string;
  spec: WorkbenchSpec;
  specJson: string;
  bplSource: string;
}

/** Render the class source. `className` lets the executor render the candidate copy. */
export function generateProcessClass(
  def: ProcessDefinition,
  logic: NodeLogicMap,
  rev: number,
  systemVersion: number,
  className = processClassNames(def.id, def.itemName).className,
): GeneratedProcess {
  const spec = buildSpec(def, logic, rev, systemVersion);
  const specJson = renderSpecJson(spec);
  const tree = buildTree(def);
  if (!tree.start) throw new Error('The process has no Start node.');
  const first = tree.outgoing.get(tree.start.id)?.[0];
  if (!first) throw new Error('The Start node leads nowhere.');

  const variables = def.nodes
    .filter((n) => (n.kind === 'if' || n.kind === 'switch') && logic[n.id])
    .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))
    .map((n) => logic[n.id]!.variableName);
  const context = variables
    .map(
      (v) =>
        `  <property name='${xmlAttr(v)}' type='%String' instantiate='0'><parameters><parameter name='MAXLEN' value='256'/></parameters></property>`,
    )
    .join('\n');

  const body = renderNode(def, logic, tree, first.to, '  ');
  const bpl = [
    `<process language='objectscript' request='SC.Core.BP.Message.IssueAnalysisRequest' response='Ens.Response' contextsuperclass='${CONTEXT_CLASS}' layout='automatic'>`,
    variables.length ? `<context>\n${context}\n</context>` : '',
    '<sequence>',
    `<scope name='${xmlAttr(`Analyse issue · ${def.itemName}`)}'>`,
    `  <code name='System · Load issue and analysis'><![CDATA[ do context.Load(request, $classname(process)) ]]></code>`,
    body,
    `  <code name='System · Save recommendation'><![CDATA[ do context.Finalise() ]]></code>`,
    '  <faulthandlers>',
    `    <catchall name='System · Record failure'>`,
    `      <code name='System · Mark analysis failed'><![CDATA[ do context.Fail() ]]></code>`,
    '    </catchall>',
    '  </faulthandlers>',
    '</scope>',
    '</sequence>',
    '</process>',
  ]
    .filter((l) => l !== '')
    .join('\n');

  const source = `/// Generated by SCO Workbench · process "${def.itemName}" · rev ${rev} · do not edit (regenerate from the Workbench).
Class ${className} Extends Ens.BusinessProcessBPL [ ClassType = persistent, DependsOn = ${CONTEXT_CLASS} ]
{

XData WorkbenchSpec [ MimeType = application/json ]
{
${specJson}
}

XData BPL [ XMLNamespace = "http://www.intersystems.com/bpl" ]
{
${bpl}
}

}
`;
  return { className, spec, specJson, bplSource: source };
}

function activity(nodeId: string, what: string): string {
  const full = `${nodeId} · ${what}`;
  return xmlAttr(full.length > 120 ? `${full.slice(0, 119)}…` : full);
}

function call(method: string, nodeId: string): string {
  return `<![CDATA[ do context.${method}(${osStr(nodeId)}) ]]>`;
}

function renderNode(def: ProcessDefinition, logic: NodeLogicMap, tree: ProcessTree, nodeId: string, pad: string): string {
  const node = tree.nodes.get(nodeId);
  if (!node) throw new Error(`Branch leads to unknown node ${nodeId}.`);
  if (node.kind === 'leaf') {
    return `${pad}<code name='${activity(nodeId, node.text.trim())}'>${call('Recommend', nodeId)}</code>`;
  }
  if (node.kind === 'workflow') return renderWorkflow(def, logic, tree, nodeId, pad);
  if (node.kind !== 'if' && node.kind !== 'switch') throw new Error(`${nodeId} cannot appear inside the tree.`);
  const l = logic[nodeId];
  if (!l) throw new Error(`Decision ${nodeId} has no confirmed logic.`);
  const label = nodeLabel(def, l, nodeId);
  const v = l.variableName;
  const edges = decisionEdges(tree, nodeId);
  const inner = `${pad}  `;
  const lines: string[] = [];
  lines.push(`${pad}<code name='${activity(nodeId, `Query: ${label}`)}'><![CDATA[ set context.${v} = context.QueryNode(${osStr(nodeId)}) ]]></code>`);
  lines.push(`${pad}<switch name='${activity(nodeId, label)}'>`);
  lines.push(`${inner}<case name='Undetermined' condition='${xmlAttr(undeterminedCondition(v))}'>`);
  lines.push(`${inner}  <code name='${activity(nodeId, 'Undetermined')}'>${call('Undetermined', nodeId)}</code>`);
  lines.push(`${inner}</case>`);

  const ordered = [...edges.edges].sort((a, b) => a.order - b.order);
  const defaultEdge = ordered.find((e) => e.pred.kind === 'default' || e.pred.kind === 'no');
  for (const e of ordered) {
    if (e === defaultEdge) continue;
    const cond = renderCondition(e.pred, v);
    if (cond === null) continue;
    lines.push(`${inner}<case name='${xmlAttr(e.label.trim())}' condition='${xmlAttr(cond)}'>`);
    lines.push(renderNode(def, logic, tree, e.to, `${inner}  `));
    lines.push(`${inner}</case>`);
  }
  if (defaultEdge) {
    lines.push(`${inner}<default name='${xmlAttr(defaultEdge.label.trim() || 'Otherwise')}'>`);
    lines.push(renderNode(def, logic, tree, defaultEdge.to, `${inner}  `));
    lines.push(`${inner}</default>`);
  } else if (node.kind === 'switch' && (edges.answerType === 'label' || edges.gap !== null)) {
    // A numeric gap, or a value no category matches: an explicit outcome, never a silent fall-through.
    lines.push(`${inner}<default name='No rule matched'>`);
    lines.push(`${inner}  <code name='${activity(nodeId, 'No rule matched')}'>${call('NoRuleMatched', nodeId)}</code>`);
    lines.push(`${inner}</default>`);
  }
  lines.push(`${pad}</switch>`);
  return lines.join('\n');
}

/**
 * A workflow node: register its options, send the task, link it, wait for the person, then
 * branch on the chosen key (design 2026-11-02 §4). A cancelled task ends the run. The task
 * names no user: IRIS Workflow gives it to every member of the role (the workflow item's
 * name), and any of them can decide it.
 */
function renderWorkflow(def: ProcessDefinition, logic: NodeLogicMap, tree: ProcessTree, nodeId: string, pad: string): string {
  const label = nodeLabel(def, undefined, nodeId);
  const id = osStr(nodeId);
  const callName = activity(nodeId, 'Task');
  const inner = `${pad}  `;
  const lines = [
    `${pad}<code name='${activity(nodeId, `Ask: ${label}`)}'><![CDATA[ do context.AskBegin(${id}) ]]></code>`,
    `${pad}<call name='${callName}' target='${xmlAttr(WORKFLOW_ITEM)}' async='1'>`,
    `${inner}<request type='EnsLib.Workflow.TaskRequest'>`,
    `${inner}  <assign property='callrequest.%Subject' value='${xmlAttr(`context.TaskSubject(${id})`)}' action='set'/>`,
    `${inner}  <assign property='callrequest.%Message' value='${xmlAttr(`context.TaskMessage(${id})`)}' action='set'/>`,
    `${inner}  <assign property='callrequest.%Actions' value='${xmlAttr(`context.TaskActions(${id})`)}' action='set'/>`,
    `${inner}</request>`,
    `${inner}<response type='EnsLib.Workflow.TaskResponse'>`,
    `${inner}  <assign property='context.wfChoice' value='callresponse.%Action' action='set'/>`,
    `${inner}</response>`,
    `${pad}</call>`,
    `${pad}<code name='${activity(nodeId, 'Link the task')}'><![CDATA[ do context.AskWaiting(${id}, process.%SessionId, process.%ConfigName) ]]></code>`,
    `${pad}<sync name='${activity(nodeId, 'Wait for a decision')}' calls='${callName}' type='all'/>`,
    `${pad}<code name='${activity(nodeId, 'Read the decision')}'><![CDATA[ do context.AskEnd(${id}) ]]></code>`,
    `${pad}<switch name='${activity(nodeId, label)}'>`,
    `${inner}<case name='Cancelled' condition='${xmlAttr('(context.wfChoice = "")')}'>`,
    `${inner}  <code name='${activity(nodeId, 'Cancelled')}'>${call('WorkflowCancelled', nodeId)}</code>`,
    `${inner}</case>`,
  ];
  for (const o of workflowOptionsOf(tree, nodeId)) {
    lines.push(`${inner}<case name='${xmlAttr(`${o.key} · ${o.text}`.slice(0, 120))}' condition='${xmlAttr(`(context.wfChoice = ${osStr(o.key)})`)}'>`);
    lines.push(renderNode(def, logic, tree, o.to, `${inner}  `));
    lines.push(`${inner}</case>`);
  }
  // A key SCO never offered (a hand-completed task): an explicit outcome, never a silent fall-through.
  lines.push(`${inner}<default name='No rule matched'>`);
  lines.push(`${inner}  <code name='${activity(nodeId, 'No rule matched')}'>${call('NoRuleMatched', nodeId)}</code>`);
  lines.push(`${inner}</default>`);
  lines.push(`${pad}</switch>`);
  return lines.join('\n');
}
