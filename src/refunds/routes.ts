// Refunds (owner, idempotent, all-or-nothing per request) and the org ledger.
// Lock order (global): idempotency row -> order -> ticket types (id asc) -> tickets.
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppCtx } from '../app.ts';
import { tx as withTx } from '../db.ts';
import { err, forbidden, notFound, validation } from '../errors.ts';
import { canSeeEvent, leadsEvent } from '../teams/scope.ts';
import { parsePage, toPage } from '../http/pagination.ts';
import { bodyObject } from '../http/validate.ts';
import { toIso } from '../lib/dto.ts';
import { ID_RE } from '../lib/ids.ts';
import { emit, itemsOf, lockTypes, orderDto, promote } from '../orders/core.ts';
import { freeTicketSeats } from '../seats/core.ts';

const KEY_RE = /^[\x20-\x7E]{1,255}$/;

export const refundDto = (r: any, ticketIds: string[]) => ({
  id: r.id, order_id: r.order_id, amount_cents: Number(r.amount_cents), ticket_ids: ticketIds, created_at: toIso(r.created_at),
});
const ledgerDto = (l: any) => ({
  id: l.id, order_id: l.order_id, type: l.type, amount_cents: Number(l.amount_cents), created_at: toIso(l.created_at),
});

export function refundRoutes(app: FastifyInstance, { sql, cursorKey }: AppCtx) {
  // org:member + requireOwner after the lookup, so an unknown order (404) outranks staff (403).
  app.post('/api/orgs/:orgId/orders/:orderId/refunds', { config: { access: 'org:member' } }, async (req, reply) => {
    const orderId = (req.params as any).orderId as string;
    const orgId = req.org!.id;
    const [known] = ID_RE.test(orderId) ? await sql`select e.team_id from orders o join events e on e.id = o.event_id
      where o.id = ${orderId} and o.org_id = ${orgId}` : [];
    // D91: an order of an event the caller can't see is 404; seeing it without owning or leading it is 403.
    if (!known || !canSeeEvent(req.scope!, known.team_id)) throw notFound();
    if (!leadsEvent(req.scope!, known.team_id)) throw forbidden();
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw validation('Idempotency-Key header must be 1 to 255 printable ASCII characters');
    const raw = bodyObject(req.body).ticket_ids;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 1000 || raw.some((t) => typeof t !== 'string' || t.length > 64)) {
      throw validation('ticket_ids must be a list of 1 to 1000 ticket ids');
    }
    const ids = [...new Set(raw as string[])].sort();
    const hash = createHash('sha256').update(JSON.stringify({ v: 1, o: orderId, t: ids })).digest();
    const uid = req.user!.id;

    const out = await withTx(sql, async (tx) => {
      const [mine] = await tx`insert into idempotency_keys (user_id, scope, key, request_hash) values (${uid}, 'refund', ${key}, ${hash})
        on conflict do nothing returning 1 as ok`;
      if (!mine) {
        const [k] = await tx`select request_hash, response_status, response_body from idempotency_keys
          where user_id = ${uid} and scope = 'refund' and key = ${key}`;
        if (!k || !Buffer.from(k.request_hash).equals(hash)) throw err(409, 'idempotency_conflict', 'Idempotency-Key was used with a different request');
        return { status: k.response_status as number, text: k.response_body as string };
      }
      // Lock order: idempotency row -> event (share) -> order. Re-check the lead right against the locked team.
      const [ev] = await tx`select e.team_id from events e join orders o on o.event_id = e.id where o.id = ${orderId} for share of e`;
      if (!canSeeEvent(req.scope!, ev!.team_id)) throw notFound(); // moved out of sight meanwhile: rule 8, same as up front
      if (!leadsEvent(req.scope!, ev!.team_id)) throw forbidden();
      const [o] = await tx`select * from orders where id = ${orderId} for update`;
      const items = await itemsOf(tx, orderId);
      await lockTypes(tx, items.map((i) => i.ticket_type_id));
      // An order that can't be refunded (pending/cancelled/expired has no tickets of its own) is 409 first;
      // for refundable orders, ticket membership (400) comes before the per-ticket 409s.
      if (o!.status !== 'paid' && o!.status !== 'partially_refunded') throw err(409, 'invalid_order_state', 'Order cannot be refunded');
      const found = ids.every((id) => ID_RE.test(id)) ? await tx`select id, order_id from tickets where id = any(${ids}::text[])` : [];
      if (found.length !== ids.length || found.some((t) => t.order_id !== orderId)) throw validation('Every ticket must belong to this order');
      const ts = await tx`select id, status, price_paid_cents, tax_cents, ticket_type_id from tickets where id = any(${ids}::text[]) order by id for update`;
      if (ts.some((t) => t.status === 'void')) throw err(409, 'already_refunded', 'Ticket is already refunded');
      if (ts.some((t) => t.status === 'checked_in')) throw err(409, 'ticket_checked_in', 'Ticket is already checked in');

      // A refund returns each ticket's price_paid + tax; fees are kept (D101). Event cancel (cancel.ts) also returns fees.
      const amount = ts.reduce((s, t) => s + Number(t.price_paid_cents) + Number(t.tax_cents), 0);
      const tax = ts.reduce((s, t) => s + Number(t.tax_cents), 0);
      const [refund] = await tx`insert into refunds (order_id, org_id, amount_cents) values (${orderId}, ${orgId}, ${amount}) returning *`;
      const voided = await tx`update tickets set status = 'void', voided_at = clock_timestamp(), void_reason = 'refund', refund_id = ${refund!.id},
          refunded_cents = price_paid_cents + tax_cents
        where id = any(${ids}::text[]) and status = 'valid' returning id`;
      if (voided.length !== ids.length) throw new Error('refund: ticket changed under lock'); // unreachable: rows are locked
      // Every refund of a priced order is one ledger entry, even at 0 cents; free orders never touch the ledger.
      if (Number(o!.total_cents) > 0) {
        await tx`insert into ledger (org_id, order_id, type, amount_cents, fee_cents, tax_cents, refund_id, reason)
          values (${orgId}, ${orderId}, 'refund', ${amount}, 0, ${tax}, ${refund!.id}, 'refund')`;
      }
      const per = new Map<string, number>();
      for (const t of ts) per.set(t.ticket_type_id, (per.get(t.ticket_type_id) ?? 0) + 1);
      const tts = [...per.keys()].sort(), ns = tts.map((id) => per.get(id)!);
      await tx`update ticket_types t set sold = t.sold - v.n from unnest(${tts}::text[], ${ns}::int[]) as v(id, n) where t.id = v.id`;
      await freeTicketSeats(tx, ids); // refunded seats are available again, unless the waitlist takes them first
      for (const id of tts) await promote(tx, id);
      const [ord] = await tx`update orders set updated_at = clock_timestamp(),
          status = case when exists (select 1 from tickets where order_id = ${orderId} and status <> 'void') then 'partially_refunded' else 'refunded' end
        where id = ${orderId} returning *`;
      const body = { refund: refundDto(refund, ids), order: orderDto(ord, items) };
      await emit(tx, orgId, 'order.refunded', body, o!.event_id);
      const text = JSON.stringify(body);
      await tx`update idempotency_keys set response_status = 201, response_body = ${text}
        where user_id = ${uid} and scope = 'refund' and key = ${key}`;
      return { status: 201, text };
    });
    return reply.code(out.status).type('application/json; charset=utf-8').send(out.text);
  });

  // Owners see the whole org; a team lead (D92) sees only entries of events they lead, and the summary covers the same set.
  app.get('/api/orgs/:orgId/ledger', { config: { access: 'org:lead' } }, async (req) => {
    const orgId = req.org!.id, s0 = req.scope!;
    const pc = { key: cursorKey, tag: 'ledger', scope: s0.owner ? orgId : `${orgId}:${req.user!.id}` };
    const { limit, after } = parsePage(req.query, pc);
    // One snapshot, so the page and the summary can't disagree under concurrent writes.
    const [rows, s] = await sql.begin('isolation level repeatable read read only', async (tx) => Promise.all(s0.owner ? [
      tx`select * from ledger where org_id = ${orgId} and seq > ${after} order by seq limit ${limit + 1}`,
      tx`select coalesce(sum(amount_cents) filter (where type = 'payment'), 0)::bigint as gross,
                coalesce(sum(amount_cents) filter (where type = 'refund'), 0)::bigint as refunded,
                coalesce(sum(case when type = 'payment' then fee_cents else -fee_cents end), 0)::bigint as fees,
                coalesce(sum(case when type = 'payment' then tax_cents else -tax_cents end), 0)::bigint as tax
           from ledger where org_id = ${orgId}`,
    ] : [
      tx`select l.* from ledger l join orders o on o.id = l.order_id join events e on e.id = o.event_id
          where l.org_id = ${orgId} and l.seq > ${after} and e.team_id = any(${s0.led}::text[]) order by l.seq limit ${limit + 1}`,
      tx`select coalesce(sum(l.amount_cents) filter (where l.type = 'payment'), 0)::bigint as gross,
                coalesce(sum(l.amount_cents) filter (where l.type = 'refund'), 0)::bigint as refunded,
                coalesce(sum(case when l.type = 'payment' then l.fee_cents else -l.fee_cents end), 0)::bigint as fees,
                coalesce(sum(case when l.type = 'payment' then l.tax_cents else -l.tax_cents end), 0)::bigint as tax
           from ledger l join orders o on o.id = l.order_id join events e on e.id = o.event_id
          where l.org_id = ${orgId} and e.team_id = any(${s0.led}::text[])`,
    ]));
    const gross = Number(s[0]!.gross), refunded = Number(s[0]!.refunded);
    return { ...toPage(rows as any[], limit, pc, ledgerDto), summary: { gross_cents: gross, refunded_cents: refunded, net_cents: gross - refunded,
      fees_cents: Number(s[0]!.fees), tax_cents: Number(s[0]!.tax) } };
  });
}
