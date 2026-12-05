// Token and membership lookups used by the access hooks. Step 02 creates the tables; until a
// table exists the lookup fails closed (no user, no role), so every protected route is 401/404.
import type { Sql } from '../db.ts';
import type { AccessDeps, Role, User } from '../http/access.ts';

export function accessDeps(sql: Sql): AccessDeps {
  return {
    async authenticate(tokenHash) {
      try {
        const [u] = await sql<User[]>`
          select u.id, u.email, u.name, u.created_at
          from sessions s join users u on u.id = s.user_id
          where s.token_hash = ${tokenHash} and s.revoked_at is null and s.expires_at > now()`;
        return u ?? null;
      } catch (e: any) {
        if (e?.code === '42P01') return null; // undefined_table: schema not there yet
        throw e;
      }
    },
    async membership(orgId, userId) {
      try {
        const [m] = await sql<{ role: Role }[]>`
          select role from memberships where org_id = ${orgId} and user_id = ${userId}`;
        return m?.role ?? null;
      } catch (e: any) {
        if (e?.code === '42P01') return null;
        throw e;
      }
    },
  };
}
