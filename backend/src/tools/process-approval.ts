/**
 * The user's go-ahead for the business-process steps that need it, asked FROM
 * INSIDE the tools that act — so the assistant cannot skip it, the way it can skip
 * a sentence in its skill:
 *
 *  - sco_save_node_logic freezes a decision's SQL. The SQL is the AI's reading of
 *    the user's words ("on time" may mean arrived by the committed date, or shipped
 *    by it), so the user confirms it before every analysis runs it; "Needs a change"
 *    sends their feedback back for the assistant to revise.
 *  - sco_deploy_process and sco_delete_process change SCO: the user approves the
 *    plan.
 *
 * The question itself is one short line with its options. What the user judges —
 * the decision in plain words, the assumptions, the preview, the SQL; or the plan —
 * the assistant has just written in the chat, as a normal message (the skill says
 * so); the question points back to it ("as described above"). Asked through the
 * QuestionBroker (the ask_user_question popup). The Workbench's own buttons (Test,
 * Deploy vN, Delete) are already the user's choice and do not come through here.
 */
import type { QuestionBroker, AskAnswers } from '../server/question.js';
import type { DeployPlan } from '../process/api-models.js';

export const SAVE_OPTION = 'Correct — save it';
export const CHANGE_OPTION = 'Needs a change';
export const DEPLOY_OPTION = 'Deploy';
export const DELETE_OPTION = 'Delete';
export const CANCEL_OPTION = 'Cancel';

/** The user's answer: go ahead, or not (with what they typed, if anything). */
export type Approval = { approved: true } | { approved: false; feedback: string | null };

function answerOf(answers: AskAnswers | null, header: string, yes: string): Approval {
  if (answers === null) return { approved: false, feedback: null };
  const a = answers[header];
  const other = a?.other?.trim() || null;
  if (a?.selected.includes(yes) && !other) return { approved: true };
  return { approved: false, feedback: other };
}

async function ask(questions: QuestionBroker, header: string, question: string, yes: [string, string], no: [string, string]): Promise<Approval> {
  const answers = await questions.ask([{ header, question, options: [{ label: yes[0], description: yes[1] }, { label: no[0], description: no[1] }] }]);
  return answerOf(answers, header, yes[0]);
}

/** "Is n3 correct as described above?" */
export function approveDecision(questions: QuestionBroker, nodeId: string): Promise<Approval> {
  return ask(
    questions,
    `Check ${nodeId}`,
    `Is ${nodeId} correct as described above?`,
    [SAVE_OPTION, 'Every analysis runs this SQL.'],
    [CHANGE_OPTION, 'Type what is wrong; the Workbench Bot revises it.'],
  );
}

/** "Create LowInventory v1 in SCO, as planned above?" */
export function approveDeploy(questions: QuestionBroker, plan: DeployPlan, itemName: string): Promise<Approval> {
  const verb = plan.mode === 'create' ? 'Create' : plan.mode === 'repair' ? 'Repair' : 'Update';
  return ask(questions, 'Deploy', `${verb} ${itemName} v${plan.targetRev} in SCO, as planned above?`, [DEPLOY_OPTION, 'Carry out the plan now.'], [CANCEL_OPTION, 'Change nothing in SCO.']);
}

/** "Delete LowInventory, as described above?" */
export function approveDelete(questions: QuestionBroker, itemName: string): Promise<Approval> {
  return ask(questions, 'Delete', `Delete ${itemName}, as described above?`, [DELETE_OPTION, 'Delete it now.'], [CANCEL_OPTION, 'Keep it.']);
}
