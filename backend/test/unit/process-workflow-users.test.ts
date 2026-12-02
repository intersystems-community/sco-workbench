import { describe, it, expect } from 'vitest';
import { listWorkflowUsers, scoAccountName } from '../../src/process/workflow-users.js';
import { WORKFLOW_ITEM } from '../../src/process/process-generator.js';
import type { SqlQuerier } from '../../src/iris/schema-ops.js';

function sco(roleExists: boolean, members: { UserName: string; FullName: string | null }[]): SqlQuerier & { sql: string[] } {
  const sql: string[] = [];
  return {
    sql,
    query: async <Row>(s: string, p?: unknown[]) => {
      sql.push(s);
      expect(p).toEqual([WORKFLOW_ITEM]);
      if (/RoleDefinition/.test(s)) return (roleExists ? [{ Name: WORKFLOW_ITEM }] : []) as Row[];
      if (/RoleMembership/.test(s)) return members as Row[];
      throw new Error(s);
    },
  };
}

describe('who workflow tasks can go to', () => {
  it('before the first workflow deploy: no role yet, only the Workbench user, not a member yet', async () => {
    const q = sco(false, []);
    expect(await listWorkflowUsers(q, 'superuser')).toEqual({
      role: WORKFLOW_ITEM,
      roleExists: false,
      users: [{ name: 'superuser', fullName: null, current: true, member: false }],
    });
    expect(q.sql.some((s) => /RoleMembership/.test(s))).toBe(false);
  });

  it('lists the role’s members, the Workbench user first, matching its name in any case', async () => {
    const r = await listWorkflowUsers(sco(true, [{ UserName: 'alice', FullName: 'Alice Ng' }, { UserName: 'SuperUser', FullName: 'superuser' }]), 'superuser');
    expect(r.roleExists).toBe(true);
    expect(r.users).toEqual([
      { name: 'SuperUser', fullName: null, current: true, member: true },
      { name: 'alice', fullName: 'Alice Ng', current: false, member: true },
    ]);
  });

  it('a role without the Workbench user still lists it first, as not a member yet', async () => {
    const r = await listWorkflowUsers(sco(true, [{ UserName: 'alice', FullName: null }]), 'superuser');
    expect(r.users.map((u) => [u.name, u.current, u.member])).toEqual([['superuser', true, false], ['alice', false, true]]);
  });
});

describe("the account's name as IRIS spells it (scoAccountName)", () => {
  const querier = (answer: () => unknown[] | Promise<unknown[]>) => ({ calls: 0, query: async function (this: { calls: number }) { this.calls++; return answer(); } });

  it('reads $USERNAME once: "SuperUser" for a login "superuser"', async () => {
    const q = querier(() => [{ u: 'SuperUser' }]);
    const name = scoAccountName(q as never, 'superuser');
    expect(await name()).toBe('SuperUser');
    expect(await name()).toBe('SuperUser');
    expect(q.calls).toBe(1);
  });

  it('never another account; SCO unreachable: the configured name, and it asks again next time', async () => {
    expect(await scoAccountName(querier(() => [{ u: 'cchang' }]) as never, 'superuser')()).toBe('superuser');
    let fail = true;
    const q = querier(() => {
      if (fail) throw new Error('down');
      return [{ u: 'SuperUser' }];
    });
    const name = scoAccountName(q as never, 'superuser');
    expect(await name()).toBe('superuser');
    fail = false;
    expect(await name()).toBe('SuperUser');
  });
});
