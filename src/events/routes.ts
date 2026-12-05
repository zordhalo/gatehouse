// Org-scoped events and ticket types, plus the public event routes.
// Order inside every handler: resource 404 -> role 403 -> body 400 -> locked state 409.
// Lock order (shared with orders): events -> ticket types (id asc).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppCtx } from '../app.ts';
import { tx as withTx, type Tx } from '../db.ts';
import { err, forbidden, notFound, validation } from '../errors.ts';
import { canSeeEvent, leadsEvent, visibleSql } from '../teams/scope.ts';
import { requireOwner } from '../http/access.ts';
import { parsePage, toPage } from '../http/pagination.ts';
import { bodyObject, instant, int, str } from '../http/validate.ts';
import { ID_RE } from '../lib/ids.ts';
import { localToUtc, validTimeZone } from '../lib/time.ts';
import { promote, sweepEvent } from '../orders/core.ts';
import { cancelEvent } from './cancel.ts';
import { orgEvent, orgTeam } from './load.ts';
import { createSeats, parseSeatLabels } from '../seats/core.ts';
import { eventDto, ticketTypeDto } from './dto.ts';

const SLUG = /^[a-z0-9-]{3,40}$/;
const cancelled = () => err(409, 'event_cancelled', 'Event is cancelled');
const title = (b: Record<string, unknown>, k: string, optional = false) => {
  const v = str(b, k, { max: 200, optional });
  if (v !== undefined && !/\S/.test(v)) throw validation(`${k} is invalid`);
  return v;
};
const conv = (local: string, tz: string) => {
  const r = localToUtc(local, tz);
  if (!r.ok) throw r.code === 'invalid_local_time' ? err(400, 'invalid_local_time', 'Local time does not exist in this time zone') : validation('Invalid local time');
  return r.utcMs;
};
const lockEvent = async (tx: Tx, id: string, mode: 'update' | 'share') =>
  // 'update' is FOR NO KEY UPDATE: it still excludes order creators (FOR SHARE) but not the FK KEY SHARE that
  // a pay/promote takes when it inserts tickets or orders, which would otherwise deadlock with event cancel.
  (mode === 'update' ? await tx`select * from events where id = ${id} for no key update` : await tx`select * from events where id = ${id} for share`)[0]!;
const ticketTypes = (q: any, eventId: string) => q`select * from ticket_types where event_id = ${eventId} order by seq`;

export function eventRoutes(app: FastifyInstance, { sql, cursorKey }: AppCtx) {
  const loadEvent = (req: FastifyRequest) => orgEvent(sql, req); // 404 for other orgs AND for events the caller can't see
  const member = { config: { access: 'org:member' as const } };

  app.post('/api/orgs/:orgId/events', member, async (req, reply) => {
    const b = bodyObject(req.body);
    // D87: owners and staff in no team may use any team of the org; staff in teams only a team they cover (or none).
    const teamId = b.team_id === undefined || b.team_id === null ? null : (await orgTeam(sql, req.org!.id, b.team_id)).id as string;
    if (teamId !== null && !req.scope!.all && !req.scope!.covered.includes(teamId)) throw forbidden();
    const t = title(b, 'title')!;
    const description = str(b, 'description', { min: 0, max: 5000, optional: true }) ?? '';
    const taxBps = int(b, 'tax_rate_bps', { min: 0, max: 2500, optional: true }) ?? 0;
    const tz = validTimeZone(b.timezone);
    if (!tz) throw validation('Unknown time zone');
    const sl = str(b, 'starts_at_local', { max: 19 })!;
    const el = str(b, 'ends_at_local', { max: 19 })!;
    const s = conv(sl, tz), e = conv(el, tz);
    if (e <= s) throw validation('ends_at must be after starts_at');
    const [row] = await sql`insert into events (org_id, team_id, title, description, timezone, starts_local, ends_local, starts_at, ends_at, tax_rate_bps)
      values (${req.org!.id}, ${teamId}, ${t}, ${description}, ${tz}, ${sl}, ${el}, ${new Date(s)}, ${new Date(e)}, ${taxBps}) returning *`;
    return reply.code(201).send({ event: eventDto(row) });
  });

  app.get('/api/orgs/:orgId/events', member, async (req) => {
    const pc = { key: cursorKey, tag: 'events', scope: req.org!.id };
    const { limit, after } = parsePage(req.query, pc);
    const rows = await sql`select * from events e where org_id = ${req.org!.id} and seq > ${after} and ${visibleSql(sql, req.scope!)}
      order by seq limit ${limit + 1}`;
    return toPage(rows as any[], limit, pc, eventDto);
  });

  app.get('/api/orgs/:orgId/events/:eventId', member, async (req) => {
    const e = await loadEvent(req);
    await sweepEvent(sql, e.id); // `remaining` never counts a hold past its expires_at
    return { event: eventDto(e), ticket_types: (await ticketTypes(sql, e.id)).map(ticketTypeDto) };
  });

  app.patch('/api/orgs/:orgId/events/:eventId', member, async (req) => {
    const loaded = await loadEvent(req);
    const id = loaded.id as string;
    const b = bodyObject(req.body);
    // D88: 404 (team) > 403 (move right) > 400 (other fields). Re-checked under the event lock below.
    const moving = b.team_id !== undefined;
    const newTeam = !moving || b.team_id === null ? null : (await orgTeam(sql, req.org!.id, b.team_id)).id as string;
    const mayMove = (from: string | null) => from === newTeam || req.scope!.owner
      || (newTeam !== null && leadsEvent(req.scope!, from) && leadsEvent(req.scope!, newTeam));
    if (moving && !mayMove(loaded.team_id)) throw forbidden();
    const t = title(b, 'title', true);
    const description = str(b, 'description', { min: 0, max: 5000, optional: true });
    const taxBps = int(b, 'tax_rate_bps', { min: 0, max: 2500, optional: true }); // never changes existing orders (D98)
    if (b.timezone !== undefined && !validTimeZone(b.timezone)) throw validation('Unknown time zone');
    const slIn = str(b, 'starts_at_local', { max: 19, optional: true });
    const elIn = str(b, 'ends_at_local', { max: 19, optional: true });
    const row = await sql.begin(async (tx) => {
      const ev = await lockEvent(tx, id, 'update');
      const changes: Record<string, unknown> = {};
      if (!canSeeEvent(req.scope!, ev.team_id)) throw notFound(); // moved out of sight since the pre-check (rule 8)
      if (moving && !mayMove(ev.team_id)) throw forbidden(); // the team changed since the pre-check
      if (moving && ev.team_id !== newTeam) changes.team_id = newTeam;
      if (t !== undefined) changes.title = t;
      if (description !== undefined) changes.description = description;
      if (taxBps !== undefined) changes.tax_rate_bps = taxBps;
      if (b.timezone !== undefined || slIn !== undefined || elIn !== undefined) {
        const tz = (b.timezone as string | undefined) ?? ev.timezone;
        const sl = slIn ?? ev.starts_local, el = elIn ?? ev.ends_local;
        const s = conv(sl, tz), e = conv(el, tz);
        if (e <= s) throw validation('ends_at must be after starts_at');
        Object.assign(changes, { timezone: tz, starts_local: sl, ends_local: el, starts_at: new Date(s), ends_at: new Date(e) });
      }
      if (ev.status === 'cancelled') throw cancelled(); // after every 400
      if (!Object.keys(changes).length) return ev;
      const [r] = await tx`update events set ${tx(changes)}, updated_at = clock_timestamp() where id = ${id} returning *`;
      // A later start can reopen sales: serve waiting buyers (types locked in id order, the global order).
      const waiting = await tx`select id from ticket_types where event_id = ${id}
        and exists (select 1 from waitlist_entries w where w.ticket_type_id = ticket_types.id) order by id for update`;
      for (const w of waiting) await promote(tx, w.id);
      return r!;
    });
    return { event: eventDto(row) };
  });

  app.post('/api/orgs/:orgId/events/:eventId/publish', member, async (req) => {
    const { id } = await loadEvent(req);
    const row = await sql.begin(async (tx) => {
      const ev = await lockEvent(tx, id, 'update');
      if (ev.status === 'cancelled') throw cancelled();
      if (ev.status === 'published') return ev;
      if (!(await tx`select 1 from ticket_types where event_id = ${id} limit 1`).length) throw err(409, 'no_ticket_types', 'Event has no ticket types');
      const [r] = await tx`update events set status = 'published', published_at = clock_timestamp(), updated_at = clock_timestamp()
        where id = ${id} returning *`;
      return r!;
    });
    return { event: eventDto(row) };
  });

  app.post('/api/orgs/:orgId/events/:eventId/cancel', member, async (req) => {
    const { id } = await loadEvent(req);
    requireOwner(req);
    const row = await withTx(sql, async (tx) => {
      const ev = await lockEvent(tx, id, 'update');
      if (ev.status === 'cancelled') throw cancelled();
      return cancelEvent(tx, ev);
    });
    return { event: eventDto(row) };
  });

  function ttFields(b: Record<string, unknown>, partial: boolean) {
    return {
      name: title(b, 'name', partial),
      price_cents: int(b, 'price_cents', { min: 0, max: 100_000_000, optional: partial }),
      fee_cents: int(b, 'fee_cents', { min: 0, max: 100_000_000, optional: true }),
      // A seated type sends `seats` instead of `quantity` (exactly one of them on create).
      quantity: b.seats !== undefined && !partial ? undefined : int(b, 'quantity', { min: 1, max: 1_000_000, optional: partial }),
      max_per_order: int(b, 'max_per_order', { min: 1, max: 1000, optional: true }),
      sales_start: instant(b, 'sales_start', { optional: true, nullable: true }),
      sales_end: instant(b, 'sales_end', { optional: true, nullable: true }),
    };
  }
  const window = (s: Date | null, e: Date | null) => {
    if (s && e && e <= s) throw validation('sales_end must be after sales_start');
  };

  app.post('/api/orgs/:orgId/events/:eventId/ticket-types', member, async (req, reply) => {
    const { id } = await loadEvent(req);
    const b = bodyObject(req.body);
    if (b.seats !== undefined && b.quantity !== undefined) throw validation('Send either seats or quantity, not both');
    const labels = b.seats !== undefined ? parseSeatLabels(b.seats) : null; // 1..5000 labels, unique ignoring case
    const f = ttFields(b, false);
    window(f.sales_start ?? null, f.sales_end ?? null);
    const quantity = labels ? labels.length : f.quantity!;
    const row = await sql.begin(async (tx) => {
      const ev = await lockEvent(tx, id, 'share'); // concurrent creates don't block each other
      if (ev.status === 'cancelled') throw cancelled();
      const [r] = await tx`insert into ticket_types (event_id, name, price_cents, fee_cents, quantity, seated, max_per_order, sales_start, sales_end)
        values (${id}, ${f.name!}, ${f.price_cents!}, ${f.fee_cents ?? 0}, ${quantity}, ${labels !== null}, ${f.max_per_order ?? 10},
                ${f.sales_start ?? null}, ${f.sales_end ?? null})
        returning *`;
      if (labels) await createSeats(tx, r!.id, labels);
      return r!;
    });
    return reply.code(201).send({ ticket_type: ticketTypeDto(row) });
  });

  app.patch('/api/orgs/:orgId/events/:eventId/ticket-types/:ttId', member, async (req) => {
    const { id } = await loadEvent(req);
    const ttId = (req.params as any).ttId as string;
    if (!ID_RE.test(ttId) || !(await sql`select 1 from ticket_types where id = ${ttId} and event_id = ${id}`).length) throw notFound();
    const b = bodyObject(req.body);
    // Seats are fixed at creation: `seats` is never patchable, and neither is `quantity` on a seated type (400).
    const [cur] = await sql`select seated from ticket_types where id = ${ttId}`;
    if (b.seats !== undefined || (cur!.seated && b.quantity !== undefined)) throw validation('Seats can\'t be changed after creation');
    const f = ttFields(b, true);
    const row = await sql.begin(async (tx) => {
      const ev = await lockEvent(tx, id, 'share');
      const [t] = await tx`select * from ticket_types where id = ${ttId} for update`;
      const changes: Record<string, unknown> = {};
      for (const k of ['name', 'price_cents', 'fee_cents', 'quantity', 'max_per_order', 'sales_start', 'sales_end'] as const)
        if (f[k] !== undefined) changes[k] = f[k];
      window(f.sales_start !== undefined ? f.sales_start : t!.sales_start, f.sales_end !== undefined ? f.sales_end : t!.sales_end);
      if (ev.status === 'cancelled') throw cancelled();
      if (!Object.keys(changes).length) return t!;
      const qty = f.quantity ?? t!.quantity;
      const [r] = await tx`update ticket_types set ${tx(changes)} where id = ${ttId} and sold + held <= ${qty} returning *`;
      if (!r) throw err(409, 'quantity_below_sold', 'Quantity is below tickets sold or held');
      await promote(tx, ttId); // more quantity or a reopened window serves the waitlist first (no-op if none)
      return (await tx`select * from ticket_types where id = ${ttId}`)[0]!;
    });
    return { ticket_type: ticketTypeDto(row) };
  });

  // Public: published events only; drafts, cancelled and unknown ids are all the same 404.
  app.get('/api/events', { config: { access: 'public' } }, async (req) => {
    // Any string slug that names no org (unknown, malformed, NUL) is an empty list; only arrays are 400.
    const slug = (req.query as Record<string, unknown>)?.org;
    if (slug !== undefined && typeof slug !== 'string') throw validation('org is invalid');
    let orgId: string | null = null;
    if (slug !== undefined) {
      const [o] = SLUG.test(slug) ? await sql`select id from orgs where slug = ${slug}` : [];
      if (!o) { parsePage(req.query, { key: cursorKey, tag: 'pub-events', scope: `none:${slug}` }); return { items: [], next_cursor: null }; } // limit/cursor still validated
      orgId = o.id;
    }
    const pc = { key: cursorKey, tag: 'pub-events', scope: orgId ?? '*' };
    const { limit, after } = parsePage(req.query, pc);
    const rows = orgId
      ? await sql`select * from events where status = 'published' and org_id = ${orgId} and seq > ${after} order by seq limit ${limit + 1}`
      : await sql`select * from events where status = 'published' and seq > ${after} order by seq limit ${limit + 1}`;
    return toPage(rows as any[], limit, pc, eventDto);
  });

  app.get('/api/events/:eventId', { config: { access: 'public' } }, async (req) => {
    const id = (req.params as any).eventId as string;
    if (!ID_RE.test(id)) throw notFound();
    const [e] = await sql`select * from events where id = ${id} and status = 'published'`;
    if (!e) throw notFound();
    await sweepEvent(sql, id); // `remaining` never counts a hold past its expires_at
    return { event: eventDto(e), ticket_types: (await ticketTypes(sql, id)).map(ticketTypeDto) };
  });
}
