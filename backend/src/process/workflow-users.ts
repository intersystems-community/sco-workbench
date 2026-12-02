/**
 * Who gets workflow tasks: the members of the workflow role, which is named after the
 * production item tasks are sent to (WORKFLOW_ITEM). IRIS Workflow gives each task to
 * every member, and any of them can decide it (design 2026-11-02 §3). The SCO account the
 * Workbench connects as is always one: the deploy adds it.
 */
import type { SqlQuerier } from '../iris/schema-ops.js';
import { WORKFLOW_ITEM } from './process-generator.js';

export interface WorkflowUser {
  name: string;
  fullName: string | null;
  /** The SCO account the Workbench connects as (the deploy makes it a member). */
  current: boolean;
  /** A member of the role in SCO (the current user may not be yet: the first deploy adds it). */
  member: boolean;
}

export interface WorkflowUsers {
  role: string;
  /** The role exists in SCO (it is created by the first deploy of a workflow process). */
  roleExists: boolean;
  users: WorkflowUser[];
}

/**
 * IRIS's own spelling of the account the Workbench connects as: $USERNAME ("SuperUser" for a
 * login "superuser"). IRIS Workflow matches user names exactly, and the User Portal's Workflow
 * Inbox looks up the signed-in user by this spelling — a role member under another spelling
 * gets its tasks in an inbox nobody sees. Read once; until SCO answers, the configured name.
 */
export function scoAccountName(q: SqlQuerier, configured: string): () => Promise<string> {
  let known: string | null = null;
  return async () => {
    if (known) return known;
    try {
      const [row] = await q.query<{ u: string }>('SELECT $USERNAME AS u');
      const name = String(row?.u ?? '').trim();
      // Only ever another spelling of the same account: never a different one.
      if (name && name.toLowerCase() === configured.toLowerCase()) known = name;
    } catch {
      // SCO unreachable: try again next time.
    }
    return known ?? configured;
  };
}

export async function listWorkflowUsers(q: SqlQuerier, currentUser: string): Promise<WorkflowUsers> {
  const roles = await q.query<{ Name: string }>('SELECT Name FROM EnsLib_Workflow.RoleDefinition WHERE Name = ?', [WORKFLOW_ITEM]);
  const rows = roles.length
    ? await q.query<{ UserName: string; FullName: string | null }>(
        `SELECT m.UserName, u.FullName FROM EnsLib_Workflow.RoleMembership m LEFT JOIN EnsLib_Workflow.UserDefinition u ON u.Name = m.UserName
         WHERE m.RoleName = ? ORDER BY m.UserName`,
        [WORKFLOW_ITEM],
      )
    : [];
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  // A full name that only repeats the user name (what the Workbench creates) says nothing more.
  const members = rows.map((r) => {
    const name = String(r.UserName);
    const full = r.FullName ? String(r.FullName).trim() : '';
    return { name, fullName: full && !same(full, name) ? full : null };
  });
  const users: WorkflowUser[] = members.map((m) => ({ ...m, current: same(m.name, currentUser), member: true }));
  // The current user is always listed first: the deploy makes it a member if it is not one yet.
  if (!users.some((u) => u.current)) users.unshift({ name: currentUser, fullName: null, current: true, member: false });
  else users.sort((a, b) => Number(b.current) - Number(a.current));
  return { role: WORKFLOW_ITEM, roleExists: roles.length > 0, users };
}
