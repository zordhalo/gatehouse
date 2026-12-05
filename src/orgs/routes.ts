// Orgs and members. Membership mutations serialise on the org row (SELECT ... FOR UPDATE), which
// is taken alone, never together with the events/orders lock chain.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppCtx } from '../app.ts';
import { err, notFound, validation } from '../errors.ts';
import { requireOwner } from '../http/access.ts';
import { parsePage, toPage } from '../http/pagination.ts';
import { bodyObject, email, name, str } from '../http/validate.ts';
import { orgDto, userDto } from '../lib/dto.ts';
import { ID_RE } from '../lib/ids.ts';

const SLUG = /^[a-z0-9-]{3,40}$/;
const role = (o: Record<string, unknown>) => {
  if (o.role !== 'owner' && o.role !== 'staff') throw validation('role must be owner or staff');
  return o.role;
};
const lastOwner = () => err(409, 'last_owner', 'An organization must keep at least one owner');

export function orgRoutes(app: FastifyInstance, { sql, cursorKey }: AppCtx) {
  app.post('/api/orgs', { config: { access: 'auth' } }, async (req, reply) => {
    const b = bodyObject(req.body);
    const nm = name(b)!;
    const slug = str(b, 'slug', { max: 40 })!;
    if (!SLUG.test(slug)) throw validation('slug must be 3 to 40 lowercase letters, digits or hyphens');
    try {
      const org = await sql.begin(async (tx) => {
        const [o] = await tx`insert into orgs (name, slug) values (${nm}, ${slug}) returning id, name, slug, created_at`;
        await tx`insert into memberships (org_id, user_id, role) values (${o!.id}, ${req.user!.id}, 'owner')`;
        return o!;
      });
      return reply.code(201).send({ org: orgDto(org as any) });
    } catch (e: any) {
      if (e?.code === '23505' && e?.constraint_name === 'orgs_slug_key') throw err(409, 'slug_taken', 'Slug already taken');
      throw e;
    }
  });

  app.get('/api/orgs', { config: { access: 'auth' } }, async (req) => {
    const pc = { key: cursorKey, tag: 'orgs', scope: req.user!.id };
    const { limit, after } = parsePage(req.query, pc);
    const rows = await sql`select o.id, o.name, o.slug, o.created_at, m.role, m.seq
      from memberships m join orgs o on o.id = m.org_id
      where m.user_id = ${req.user!.id} and m.seq > ${after} order by m.seq limit ${limit + 1}`;
    return toPage(rows as any[], limit, pc, (r) => ({ ...orgDto(r), role: r.role }));
  });

  app.get('/api/orgs/:orgId', { config: { access: 'org:member' } }, async (req) => {
    const [o] = await sql`select id, name, slug, created_at from orgs where id = ${req.org!.id}`;
    if (!o) throw notFound();
    return { org: orgDto(o as any) };
  });

  app.get('/api/orgs/:orgId/members', { config: { access: 'org:member' } }, async (req) => {
    const pc = { key: cursorKey, tag: 'members', scope: req.org!.id };
    const { limit, after } = parsePage(req.query, pc);
    const rows = await sql`select u.id, u.email, u.name, u.created_at, m.role, m.seq
      from memberships m join users u on u.id = m.user_id
      where m.org_id = ${req.org!.id} and m.seq > ${after} order by m.seq limit ${limit + 1}`;
    return toPage(rows as any[], limit, pc, (r) => ({ user: userDto(r), role: r.role }));
  });

  app.post('/api/orgs/:orgId/members', { config: { access: 'org:owner' } }, async (req, reply) => {
    const b = bodyObject(req.body);
    const em = email(b);
    const r = role(b);
    const [u] = await sql`select id, email, name, created_at from users where email_norm = ${em}`;
    if (!u) throw notFound();
    const ins = await sql`insert into memberships (org_id, user_id, role) values (${req.org!.id}, ${u.id}, ${r})
      on conflict (org_id, user_id) do nothing returning role`;
    if (!ins.length) throw err(409, 'already_member', 'User is already a member');
    return reply.code(201).send({ user: userDto(u as any), role: r });
  });

  // PATCH/DELETE are declared org:member, not org:owner, so a missing target (404) outranks
  // staff (403): order is target lookup -> requireOwner -> body -> locked mutation.
  async function target(req: FastifyRequest) {
    const userId = (req.params as any).userId as string;
    if (!ID_RE.test(userId)) throw notFound();
    const [m] = await sql`select 1 from memberships where org_id = ${req.org!.id} and user_id = ${userId}`;
    if (!m) throw notFound();
    requireOwner(req);
    return userId;
  }

  app.patch('/api/orgs/:orgId/members/:userId', { config: { access: 'org:member' } }, async (req) => {
    const userId = await target(req);
    const r = role(bodyObject(req.body));
    const orgId = req.org!.id;
    // The caller's ownership was decided at arrival (snapshot), so when two owners demote each
    // other at once, the loser sees last_owner (409), not 403.
    await sql.begin(async (tx) => {
      await tx`select id from orgs where id = ${orgId} for no key update`; // no key: event inserts (FK key share) stay unblocked
      const [m] = await tx`select role from memberships where org_id = ${orgId} and user_id = ${userId}`;
      if (!m) throw notFound();
      if (m.role === 'owner' && r !== 'owner') {
        const [{ n }] = (await tx`select count(*)::int as n from memberships where org_id = ${orgId} and role = 'owner'`) as any;
        if (n <= 1) throw lastOwner();
      }
      await tx`update memberships set role = ${r} where org_id = ${orgId} and user_id = ${userId}`;
    });
    const [u] = await sql`select id, email, name, created_at from users where id = ${userId}`;
    return { user: userDto(u as any), role: r };
  });

  app.delete('/api/orgs/:orgId/members/:userId', { config: { access: 'org:member' } }, async (req, reply) => {
    const userId = await target(req);
    const orgId = req.org!.id;
    await sql.begin(async (tx) => {
      await tx`select id from orgs where id = ${orgId} for no key update`; // no key: event inserts (FK key share) stay unblocked
      const [m] = await tx`select role from memberships where org_id = ${orgId} and user_id = ${userId}`;
      if (!m) throw notFound();
      if (m.role === 'owner') {
        const [{ n }] = (await tx`select count(*)::int as n from memberships where org_id = ${orgId} and role = 'owner'`) as any;
        if (n <= 1) throw lastOwner();
      }
      await tx`delete from memberships where org_id = ${orgId} and user_id = ${userId}`;
    });
    return reply.code(204).send();
  });
}
