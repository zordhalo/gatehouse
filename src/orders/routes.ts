// Orders: create (idempotent), pay, cancel, reads. Precedence: 401 (hook) -> 404 -> 403 -> 400 -> 409.
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppCtx } from '../app.ts';
import { tx as withTx } from '../db.ts';
import { err, forbidden, notFound, validation } from '../errors.ts';
import { parsePage, toPage } from '../http/pagination.ts';
import { bodyObject } from '../http/validate.ts';
import { ID_RE } from '../lib/ids.ts';
import { assertApplies, lockPromo, normCode, redeem } from '../promo/core.ts';
import { parseSeatLabels, resolveSeats, sellSeats } from '../seats/core.ts';
import { priceUnit } from './pricing.ts';
import { withProofs } from '../crypto/pq.ts';
import { canSeeEvent, loadScope, visibleSql } from '../teams/scope.ts';
import {
  emit, expireOrder, insertOrderLines, issueTickets, itemsFor, itemsOf, lockTypes, orderDto, releaseOrderLocked, sweepEvent,
  ticketDto, ticketsOf, type Line,
} from './core.ts';

const KEY_RE = /^[\x20-\x7E]{1,255}$/;
const CARD_OK = '4242424242424242';
const CARD_DECLINED = '4000000000000002';
const badState = () => err(409, 'invalid_order_state', 'Order is not pending');

type Want = { n: number; seats?: string[] }; // seats: labels as sent (seated types); n = seats.length

/** items -> merged { ttId: {n, seats?} }, or 400. A line sends `quantity` OR `seats` (Addendum B), never both. */
function parseItems(body: unknown): Map<string, Want> {
  const b = bodyObject(body);
  const items = b.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) throw validation('items must be a list of 1 to 50 lines');
  const merged = new Map<string, Want>();
  for (const it of items) {
    if (typeof it !== 'object' || it === null || Array.isArray(it)) throw validation('Invalid item');
    const { ticket_type_id: id, quantity: n, seats } = it as Record<string, unknown>;
    if (typeof id !== 'string' || id.length > 64) throw validation('Invalid ticket_type_id');
    const prev = merged.get(id);
    if (seats !== undefined) {
      if (n !== undefined) throw validation('Send seats or quantity, not both');
      const labels = parseSeatLabels(seats).map((l) => l.toUpperCase());
      if (prev && !prev.seats) throw validation('Send seats or quantity, not both');
      const all = [...(prev?.seats ?? []), ...labels];
      if (new Set(all).size !== all.length) throw validation('The same seat appears twice'); // 400, D105
      merged.set(id, { n: all.length, seats: all });
      continue;
    }
    // Any positive integer: a quantity over the limit is max_per_order_exceeded (the type decides), not a 400.
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw validation('Invalid quantity');
    if (prev?.seats) throw validation('Send seats or quantity, not both');
    merged.set(id, { n: (prev?.n ?? 0) + n });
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
    const code = normCode(bodyObject(req.body).promo_code); // null = no code; malformed -> 400 invalid_promo_code
    const ids = [...merged.keys()].sort();
    // Unknown, foreign and malformed ticket types all get the same 400 (no existence oracle).
    const own = ids.every((id) => ID_RE.test(id))
      ? await sql`select id, seated from ticket_types where event_id = ${eventId} and id = any(${ids}::text[])` : [];
    if (own.length !== ids.length) throw validation('Unknown ticket type for this event');
    // Seated types take seats, unseated types take quantity (400); labels resolve before any lock (seats are immutable).
    const seatIds = new Map<string, number[]>();
    for (const t of own) {
      const w = merged.get(t.id)!;
      if (t.seated !== !!w.seats) throw validation(t.seated ? 'Send seats for a seated ticket type' : 'This ticket type has no seats');
      if (w.seats) seatIds.set(t.id, (await resolveSeats(sql, t.id, w.seats)).map((x) => x.id)); // unknown label -> 400
    }
    // Hash (D103): unseated lines keep the old [id, qty] encoding and no promo means no `p`, so existing keys stay valid.
    const enc = ids.map((id) => { const w = merged.get(id)!; return w.seats ? [id, [...w.seats].sort()] : [id, w.n]; });
    const hash = createHash('sha256').update(JSON.stringify(code ? { v: 1, e: eventId, i: enc, p: code } : { v: 1, e: eventId, i: enc })).digest();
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
      const [ev] = await tx`select id, org_id, status, tax_rate_bps, clock_timestamp() >= starts_at as started from events where id = ${eventId} for share`;
      if (!ev || ev.status !== 'published') throw notFound();
      // Lock order: idempotency -> event -> (new order) -> promo -> ticket types (D102). Invalid code is a 400.
      const promo = code ? await lockPromo(tx, eventId, code) : null;
      if (promo) assertApplies(promo, ids);
      const tts = await tx`select id, price_cents, fee_cents, seated, quantity, sold, held, max_per_order,
          (sales_start is null or clock_timestamp() >= sales_start) and (sales_end is null or clock_timestamp() < sales_end) as in_window
        from ticket_types where id = any(${ids}::text[]) order by id for update`;
      const n = (id: string) => merged.get(id)!.n; // seats count toward max_per_order
      for (const t of tts) if (n(t.id) > t.max_per_order) throw err(400, 'max_per_order_exceeded', `At most ${t.max_per_order} per order`);
      if (ev.started || tts.some((t) => !t.in_window)) throw err(409, 'sales_closed', 'Sales are closed');
      if (promo) await redeem(tx, promo, uid); // 409 already_used, then 409 exhausted; rolled back if anything below fails
      // Seated lines skip this: an unavailable seat is seat_unavailable (claimed in insertOrderLines), not sold_out.
      if (tts.some((t) => !t.seated && t.quantity - t.sold - t.held < n(t.id))) throw err(409, 'sold_out', 'Not enough tickets left');
      const lines: Line[] = tts.map((t) => {
        const eligible = promo && (!promo.ttIds.length || promo.ttIds.includes(t.id));
        const d = eligible ? { type: promo!.discount_type, value: promo!.discount_value } : null;
        return { tt: t.id, n: n(t.id), ...priceUnit(t as any, Number(ev.tax_rate_bps), d), ...(seatIds.has(t.id) ? { seats: seatIds.get(t.id) } : {}) };
      });
      const r = await insertOrderLines(tx, { userId: uid, event: ev as any, lines, source: 'api', key, holdSeconds: cfg.orderHoldSeconds,
        promoId: promo?.id ?? null });
      const text = JSON.stringify({ order: orderDto(r.order, r.items), tickets: r.tickets.map((t) => ticketDto(t)) }); // no proofs here: this body is stored for replays (gate A2)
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
      await sellSeats(tx, o.id); // held seats -> sold (no-op for unseated orders); issueTickets puts one ticket on each
      const tickets = await issueTickets(tx, o.id);
      // Payment = the order total; its fee and tax parts are recorded for the ledger summary (D101).
      await tx`insert into ledger (org_id, order_id, type, amount_cents, fee_cents, tax_cents, reason)
        values (${o.org_id}, ${o.id}, 'payment', ${paid!.total_cents}, ${paid!.fees_cents}, ${paid!.tax_cents}, 'purchase')`;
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
    let { o, who } = await orderAccess(req);
    if (o.status === 'pending' && new Date(o.expires_at).getTime() <= Date.now() + 1000) {
      await expireOrder(sql, o.id, true); // a GET never shows pending after expires_at
      [o] = await sql`select * from orders where id = ${o.id}`;
    }
    const [items, tickets] = await Promise.all([itemsOf(sql, o.id), ticketsOf(sql, o.id)]);
    // D108: the buyer sees every ticket of the order, but a code only while they still hold it; org members see codes.
    const me = req.user!.email.toLowerCase();
    const mayCode = (t: any) => who !== 'buyer' || String(t.holder_email).toLowerCase() === me;
    const dtos = tickets.map((t) => ticketDto(t, mayCode(t)));
    // Step 11 (b): offline proofs only in the buyer's own view (D-Q7), never for org members.
    return { order: orderDto(o, items), tickets: who === 'buyer' ? await withProofs(dtos) : dtos };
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
    const page = toPage(rows as any[], limit, pc, (t) => ticketDto(t));
    return { ...page, items: await withProofs(page.items as any[]) };
  });

  app.get('/api/orgs/:orgId/orders', { config: { access: 'org:member' } }, async (req) => {
    const pc = { key: cursorKey, tag: 'org.orders', scope: req.org!.id };
    const { limit, after } = parsePage(req.query, pc);
    const rows = await sql`select o.* from orders o join events e on e.id = o.event_id
      where o.org_id = ${req.org!.id} and o.seq > ${after} and ${visibleSql(sql, req.scope!)} order by o.seq limit ${limit + 1}`;
    return orderPage(rows as any[], limit, pc);
  });
}

