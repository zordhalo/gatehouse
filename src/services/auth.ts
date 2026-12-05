// Token and membership lookups used by the access hooks (one indexed probe each).
import type { Sql } from '../db.ts';
import type { AccessDeps, Role, User } from '../http/access.ts';
import { loadScope } from '../teams/scope.ts';

export function accessDeps(sql: Sql): AccessDeps {
  return {
    async authenticate(tokenHash) {
      const [u] = await sql<User[]>`
        select u.id, u.email, u.name, u.created_at
        from sessions s join users u on u.id = s.user_id
        where s.token_hash = ${tokenHash} and s.revoked_at is null and s.expires_at > clock_timestamp()`;
      return u ?? null;
    },
    async membership(orgId, userId) {
      const [m] = await sql<{ role: Role }[]>`select role from memberships where org_id = ${orgId} and user_id = ${userId}`;
      return m?.role ?? null;
    },
    scope: (orgId, userId) => loadScope(sql, orgId, userId),
  };
}
