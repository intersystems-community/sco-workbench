/**
 * Where to read more about workflow (the InterSystems documentation SCO's workflow
 * runs on), linked from the Workflow node's help.
 */
const BASE = 'https://docs.intersystems.com/irislatest/csp/docbook/DocBook.UI.Page.cls?KEY=EGWF_overview';

export const WORKFLOW_DOCS = {
  /** What a workflow is, and how a task reaches people. */
  workflow: BASE,
  /** Workflow roles: who a task goes to. */
  roles: `${BASE}#EGWF_overview_workflow_roles`,
  /** The workflow inbox where users see and decide their tasks. */
  inbox: `${BASE}#EGWF_overview_workflow_gui_end_users`,
} as const;
