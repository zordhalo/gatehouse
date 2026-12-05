// Orders: create (idempotent), pay, cancel, reads. Precedence: 401 (hook) -> 404 -> 403 -> 400 -> 409.
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppCtx } from '../app.ts';
import { tx as withTx } from '../db.ts';
import { err, forbidden, notFound, validation } from '../errors.ts';
import { parsePage, toPage } from '../http/pagination.ts';
import { bodyObject } from '../http/validate.ts';
import { ID_RE } from '../lib/ids.ts';
import { canSeeEvent, loadScope, visibleSql } from '../teams/scope.ts';
import {
  emit, expireOrder, insertOrderLines, issueTickets, itemsFor, itemsOf, lockTypes, orderDto, releaseOrderLocked, sweepEvent,
  ticketDto, ticketsOf, type Line,
} from './core.ts';

const KEY_RE = /^[\x20-\x7E]{1,255}$/;
const CARD_OK = '4242424242424242';
const CARD_DECLINED = '4000000000000002';
const badState = () => err(409, 'invalid_order_state', 'Order is not pending');

/** items -> merged { ttId: qty }, or 400. */
function parseItems(body: unknown): Map<string, number> {
  const b = bodyObject(body);
  const items = b.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) throw validation('items must be a list of 1 to 50 lines');
  const merged = new Map<string, number>();
  for (const it of items) {
    if (typeof it !== 'object' || it === null || Array.isArray(it)) throw validation('Invalid item');
    const { ticket_type_id: id, quantity: n } = it as Record<string, unknown>;
    if (typeof id !== 'string' || id.length > 64) throw validation('Invalid ticket_type_id');
    // Any positive integer: a quantity over the limit is max_per_order_exceeded (the type decides), not a 400.
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw validation('Invalid quantity');
    merged.set(id, (merged.get(id) ?? 0) + n);
  }
  return merged;
}

export function orderRoutes(app: FastifyInstance, { sql, cfg, cursorKey }: AppCtx) {
  const auth = { config: { access: 'auth' as const } };

  app.post('/api/events/:eventId/orders', auth, async (req, reply) => {
    const eventId = (req.params as any).eventId as string;
    const pub = async () => ID_RE.test(eventId) && (await sql`select 1 from events where id = ${eventId} and status = 'published'`).length > 0;
    if (!(await pub())) throw notFound();
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw validation('Idempotency-Key header must be 1 to 255 printable ASCII characters');
    const merged = parseItems(req.body);
    const ids = [...merged.keys()].sort();
    // Unknown, foreign and malformed ticket types all get the same 400 (no existence oracle).
    const own = ids.every((id) => ID_RE.test(id))
      ? await sql`select id from ticket_types where event_id = ${eventId} and id = any(${ids}::text[])` : [];
    if (own.length !== ids.length) throw validation('Unknown ticket type for this event');
    const hash = createHash('sha256').update(JSON.stringify({ v: 1, e: eventId, i: ids.map((id) => [id, merged.get(id)]) })).digest();
    await sweepEvent(sql, eventId); // release overdue holds first, outside the transaction
    const uid = req.user!.id;

    const out = await withTx(sql, async (tx) => {
      // FIRST statement: a concurrent request with the same key waits here, holding nothing else.
      const [mine] = await tx`insert into idempotency_keys (user_id, scope, key, request_hash) values (${uid}, 'order', ${key}, ${hash})
        on conflict do nothing returning 1 as ok`;
      if (!mine) {
        const [k] = await tx`select request_hash, response_status, response_body from idempotency_keys
          where user_id = ${uid} and scope = 'order' and key = ${key}`;
        if (!k || !Buffer.from(k.request_hash).equals(hash)) throw err(409, 'idempotency_conflict', 'Idempotency-Key was used with a different request');
        return { status: k.response_status as number, text: k.response_body as string };
      }
      const [ev] = await tx`select id, org_id, status, clock_timestamp() >= starts_at as started from events where id = ${eventId} for share`;
      if (!ev || ev.status !== 'published') throw notFound();
      const tts = await tx`select id, price_cents, quantity, sold, held, max_per_order,
          (sales_start is null or clock_timestamp() >= sales_start) and (sales_end is null or clock_timestamp() < sales_end) as in_window
        from ticket_types where id = any(${ids}::text[]) order by id for update`;
      for (const t of tts) if (merged.get(t.id)! > t.max_per_order) throw err(400, 'max_per_order_exceeded', `At most ${t.max_per_order} per order`);
      if (ev.started || tts.some((t) => !t.in_window)) throw err(409, 'sales_closed', 'Sales are closed');
      if (tts.some((t) => t.quantity - t.sold - t.held < merged.get(t.id)!)) throw err(409, 'sold_out', 'Not enough tickets left');
      const lines: Line[] = tts.map((t) => ({ tt: t.id, n: merged.get(t.id)!, price: t.price_cents }));
      const r = await insertOrderLines(tx, { userId: uid, event: ev as any, lines, source: 'api', key, holdSeconds: cfg.orderHoldSeconds });
      const text = JSON.stringify({ order: orderDto(r.order, r.items), tickets: r.tickets.map((t) => ticketDto(t)) });
      // LAST statement: only successful responses are stored, so a failure never uses up its key.
      await tx`update idempotency_keys set response_status = 201, response_body = ${text}
        where user_id = ${uid} and scope = 'order' and key = ${key}`;
      return { status: 201, text };
    });
    return reply.code(out.status).type('application/json; charset=utf-8').send(out.text);
  });

  /** Buyer -> 'buyer'; owner/staff of the event's org -> 'member'; anyone else -> 404. */
  async function orderAccess(req: FastifyRequest) {
    const id = (req.params as any).orderId as string;
    if (!ID_RE.test(id)) throw notFound();
    const [o] = await sql`select o.*, m.role as caller_role, e.team_id as event_team_id from orders o join events e on e.id = o.event_id
      left join memberships m on m.org_id = o.org_id and m.user_id = ${req.user!.id} where o.id = ${id}`;
    if (!o) throw notFound();
    if (o.user_id === req.user!.id) return { o, who: 'buyer' as const }; // rule 9: buyers are unaffected by teams
    if (o.caller_role === 'owner') return { o, who: 'member' as const };
    // Staff see an order only if they can see its event (Addendum A rule 8), else it doesn't exist for them.
    if (o.caller_role && canSeeEvent(await loadScope(sql, o.org_id, req.user!.id), o.event_team_id)) return { o, who: 'member' as const };
    throw notFound();
  }

  app.post('/api/orders/:orderId/pay', auth, async (req) => {
    const { o, who } = await orderAccess(req);
    if (who !== 'buyer') throw forbidden();
    const card = bodyObject(req.body).card_number;
    if (card !== CARD_OK && card !== CARD_DECLINED) throw err(400, 'invalid_card', 'Invalid card number');
    const out = await withTx(sql, async (tx) => {
      const [cur] = await tx`select *, (status = 'pending' and expires_at <= clock_timestamp()) as overdue from orders where id = ${o.id} for update`;
      if (cur!.status !== 'pending') return { e: badState() };
      if (cur!.overdue) { await releaseOrderLocked(tx, cur!, 'expired'); return { e: badState() }; } // return so the expiry commits
      if (card === CARD_DECLINED) return { e: err(402, 'payment_declined', 'Card was declined') };
      // The expiry guard and paid_at come from ONE clock read: paid_at can never land after expires_at.
      const [paid] = await tx`with now as (select clock_timestamp() as t)
        update orders set status = 'paid', paid_at = now.t, card_last4 = ${card.slice(-4)}, updated_at = now.t
        from now where id = ${o.id} and status = 'pending' and expires_at > now.t returning orders.*`;
      if (!paid) { await releaseOrderLocked(tx, cur!, 'expired'); return { e: badState() }; }
      const items = await itemsOf(tx, o.id);
      const ids = items.map((i) => i.ticket_type_id), ns = items.map((i) => i.quantity);
      await lockTypes(tx, ids);
      await tx`update ticket_types t set held = t.held - v.n, sold = t.sold + v.n
        from unnest(${ids}::text[], ${ns}::int[]) as v(id, n) where t.id = v.id`;
      const tickets = await issueTickets(tx, o.id);
      await tx`insert into ledger (org_id, order_id, type, amount_cents, reason) values (${o.org_id}, ${o.id}, 'payment', ${paid!.total_cents}, 'purchase')`;
      const order = orderDto(paid, items);
      await emit(tx, o.org_id, 'order.paid', { order, tickets: tickets.map((t) => ticketDto(t, false)) }, o.event_id);
      return { ok: { order, tickets: tickets.map((t) => ticketDto(t)) } };
    });
    if (out.e) throw out.e;
    return out.ok;
  });

  app.post('/api/orders/:orderId/cancel', auth, async (req) => {
    const { o, who } = await orderAccess(req);
    if (who !== 'buyer') throw forbidden();
    const out = await withTx(sql, async (tx) => {
      const [cur] = await tx`select *, (expires_at <= clock_timestamp()) as overdue from orders where id = ${o.id} for update`;
      if (cur!.status !== 'pending') return { e: badState() };
      if (cur!.overdue) { await releaseOrderLocked(tx, cur!, 'expired'); return { e: badState() }; }
      const r = await releaseOrderLocked(tx, cur!, 'cancelled');
      return { ok: { order: orderDto(r.order, r.items) } };
    });
    if (out.e) throw out.e;
    return out.ok;
  });

  app.get('/api/orders/:orderId', auth, async (req) => {
    let { o } = await orderAccess(req);
    if (o.status === 'pending' && new Date(o.expires_at).getTime() <= Date.now() + 1000) {
      await expireOrder(sql, o.id, true); // a GET never shows pending after expires_at
      [o] = await sql`select * from orders where id = ${o.id}`;
    }
    const [items, tickets] = await Promise.all([itemsOf(sql, o.id), ticketsOf(sql, o.id)]);
    return { order: orderDto(o, items), tickets: tickets.map((t) => ticketDto(t)) };
  });

  async function orderPage(rows: any[], limit: number, pc: { key: Buffer; tag: string; scope: string }) {
    const by = await itemsFor(sql, rows.slice(0, limit).map((r) => r.id));
    return toPage(rows, limit, pc, (r) => orderDto(r, by.get(r.id) ?? []));
  }

  app.get('/api/me/orders', auth, async (req) => {
    const pc = { key: cursorKey, tag: 'me.orders', scope: req.user!.id };
    const { limit, after } = parsePage(req.query, pc);
    const rows = await sql`select * from orders where user_id = ${req.user!.id} and seq > ${after} order by seq limit ${limit + 1}`;
    return orderPage(rows as any[], limit, pc);
  });

  app.get('/api/me/tickets', auth, async (req) => {
    const pc = { key: cursorKey, tag: 'me.tickets', scope: req.user!.id };
    const { limit, after } = parsePage(req.query, pc);
    const rows = await sql`select * from tickets where lower(holder_email) = lower(${req.user!.email}) and seq > ${after}
      order by seq limit ${limit + 1}`;
    return toPage(rows as any[], limit, pc, (t) => ticketDto(t));
  });

  app.get('/api/orgs/:orgId/orders', { config: { access: 'org:member' } }, async (req) => {
    const pc = { key: cursorKey, tag: 'org.orders', scope: req.org!.id };
    const { limit, after } = parsePage(req.query, pc);
    const rows = await sql`select o.* from orders o join events e on e.id = o.event_id
      where o.org_id = ${req.org!.id} and o.seq > ${after} and ${visibleSql(sql, req.scope!)} order by o.seq limit ${limit + 1}`;
    return orderPage(rows as any[], limit, pc);
  });
}

