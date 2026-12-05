// The only code that moves inventory. Global lock order everywhere:
//   idempotency row -> events -> orders -> promo codes (id asc) -> ticket_types (id asc) -> seats -> tickets / waitlist / rest.
// Every function that takes `tx` assumes it runs inside sql.begin.
import type { Sql, Tx } from '../db.ts';
import { err } from '../errors.ts';
import { toIso } from '../lib/dto.ts';
import { releaseFor } from '../promo/core.ts';
import { claimSeats, nextFreeSeat, releaseSeats, sellSeats } from '../seats/core.ts';
import { orderTotals, priceUnit } from './pricing.ts';

export const orderDto = (o: any, items: any[]) => ({
  id: o.id, user_id: o.user_id, event_id: o.event_id, status: o.status,
  // Addendum B (D98): total_cents = subtotal_cents - discount_cents + fees_cents + tax_cents, each a sum over the tickets.
  subtotal_cents: Number(o.subtotal_cents ?? o.total_cents), discount_cents: Number(o.discount_cents ?? 0),
  fees_cents: Number(o.fees_cents ?? 0), tax_cents: Number(o.tax_cents ?? 0), total_cents: Number(o.total_cents),
  expires_at: toIso(o.expires_at), card_last4: o.card_last4 ?? null,
  items: items.map((i) => ({ ticket_type_id: i.ticket_type_id, quantity: i.quantity, unit_price_cents: Number(i.unit_price_cents) })),
  created_at: toIso(o.created_at), paid_at: o.paid_at ? toIso(o.paid_at) : null,
});

/** `code` only for the buyer, the holder and org members; webhooks use withCode = false. */
export const ticketDto = (t: any, withCode = true) => ({
  id: t.id, order_id: t.order_id ?? null, event_id: t.event_id, ticket_type_id: t.ticket_type_id,
  holder_email: t.holder_email, holder_name: t.holder_name, ...(withCode ? { code: t.code } : {}),
  status: t.status, checked_in_at: t.checked_in_at ? toIso(t.checked_in_at) : null,
  seat: t.seat ?? null, transfer_count: Number(t.transfer_count ?? 0),
  price_paid_cents: Number(t.price_paid_cents ?? t.price_cents ?? 0), fee_cents: Number(t.fee_cents ?? 0),
  tax_cents: Number(t.tax_cents ?? 0), refunded_cents: Number(t.refunded_cents ?? 0),
});

export const itemsOf = (q: Sql | Tx, orderId: string) =>
  q`select ticket_type_id, quantity, unit_price_cents from order_items where order_id = ${orderId} order by ticket_type_id`;
export const ticketsOf = (q: Sql | Tx, orderId: string) => q`select * from tickets where order_id = ${orderId} order by seq`;

/** Items for many orders in one query (no N+1). */
export async function itemsFor(q: Sql | Tx, orderIds: string[]) {
  const by = new Map<string, any[]>();
  if (!orderIds.length) return by;
  const rows = await q`select order_id, ticket_type_id, quantity, unit_price_cents from order_items
    where order_id = any(${orderIds}::text[]) order by ticket_type_id`;
  for (const r of rows) (by.get(r.order_id) ?? by.set(r.order_id, []).get(r.order_id)!).push(r);
  return by;
}

/** Lock ticket type rows in id order; join UPDATEs don't promise an order, this call does. */
export const lockTypes = (tx: Tx, ids: string[]) =>
  tx`select id from ticket_types where id = any(${[...ids].sort()}::text[]) order by id for update`;

/** Outbox: one event row plus one delivery per subscribed webhook, only if somebody listens. */
/**
 * Webhooks that receive `type` for an event of `eventId`, decided now, "when the event fires" (Addendum A, D89 as
 * tightened by the gate): a hook gets everything while its creator is an owner, only led events while its creator leads
 * the event's team (any ancestor-or-self lead role), and nothing once its creator is neither (demoted or removed). KEY SHARE: a concurrent webhook DELETE waits for this transaction.
 */
const subscribers = (tx: Tx, orgId: string, type: string, eventId: string) => tx`
  select w.id from webhooks w where w.org_id = ${orgId} and ${type} = any(w.events)
    and (w.created_by is null -- legacy hooks (before teams), all created by owners
      or exists (select 1 from memberships m where m.org_id = w.org_id and m.user_id = w.created_by and m.role = 'owner')
      or exists (select 1 from events e join teams t on t.id = e.team_id
                   join team_memberships tm on tm.org_id = w.org_id and tm.team_id = any(t.path) and tm.role = 'lead'
                  where e.id = ${eventId} and tm.user_id = w.created_by))
  for key share of w`;

export async function emit(tx: Tx, orgId: string, type: string, data: unknown, eventId: string) {
  await tx`with subs as (${subscribers(tx, orgId, type, eventId)}),
    ev as (insert into webhook_events (org_id, type, data)
           select ${orgId}, ${type}, ${tx.json(data as any)} where exists (select 1 from subs) returning id)
    insert into webhook_deliveries (event_id, webhook_id) select ev.id, subs.id from ev, subs`;
}

/** Many events of one type in two statements (event cancel can refund thousands of orders). */
export async function emitMany(tx: Tx, orgId: string, type: string, datas: unknown[], eventId: string) {
  if (!datas.length) return;
  const docs = datas.map((d) => JSON.stringify(d));
  await tx`with subs as (${subscribers(tx, orgId, type, eventId)}),
    ev as (insert into webhook_events (org_id, type, data)
           select ${orgId}, ${type}, u.d::jsonb from unnest(${docs}::text[]) with ordinality as u(d, n)
            where exists (select 1 from subs) order by u.n returning id)
    insert into webhook_deliveries (event_id, webhook_id) select ev.id, subs.id from ev, subs`;
}

export async function issueTickets(tx: Tx, orderId: string) {
  // Amounts were fixed when the order was created (order_items); seats were moved to `sold` by the caller.
  return tx`insert into tickets (event_id, ticket_type_id, order_id, order_item_id, unit_no, holder_email, holder_name,
      price_cents, price_paid_cents, fee_cents, tax_cents, seat_id, seat)
    select o.event_id, oi.ticket_type_id, o.id, oi.id, g, u.email, u.name,
           oi.unit_price_cents, oi.unit_price_cents - oi.unit_discount_cents, oi.unit_fee_cents, oi.unit_tax_cents, s.id, s.label
      from orders o join order_items oi on oi.order_id = o.id join users u on u.id = o.user_id
      cross join lateral generate_series(1, oi.quantity) g
      left join lateral (select id, label from seats where order_id = o.id and ticket_type_id = oi.ticket_type_id
                          order by id offset g - 1 limit 1) s on true
     where o.id = ${orderId}
     order by oi.ticket_type_id, g
    returning *`;
}

/** One merged order line, priced (D99). `seats`: claimed seat ids for a seated type (n = seats.length). */
export type Line = { tt: string; n: number; price: number; discount: number; fee: number; tax: number; seats?: number[] };

/**
 * Writes an order for lines already merged, sorted by id and validated against LOCKED ticket type
 * rows. Pending orders hold inventory; free orders are paid at once with tickets and no ledger row.
 * Shared by POST /orders and waitlist promotion (step 06).
 */
export async function insertOrderLines(tx: Tx, p: { userId: string; event: { id: string; org_id: string }; lines: Line[];
  source: 'api' | 'waitlist'; key: string | null; holdSeconds: number; promoId?: string | null }) {
  const t = orderTotals(p.lines);
  const free = t.total === 0; // free only when the WHOLE total is 0: a fee makes a 0-price ticket payable (D100)
  const [o] = await tx`insert into orders (user_id, event_id, org_id, status, total_cents, subtotal_cents, discount_cents, fees_cents,
      tax_cents, expires_at, paid_at, source, idempotency_key, promo_code_id)
    values (${p.userId}, ${p.event.id}, ${p.event.org_id}, ${free ? 'paid' : 'pending'}, ${t.total}, ${t.subtotal}, ${t.discount}, ${t.fees},
      ${t.tax}, clock_timestamp() + make_interval(secs => ${free ? 0 : p.holdSeconds}::float8),
      case when ${free} then clock_timestamp() end, ${p.source}, ${p.key}, ${p.promoId ?? null})
    returning *`;
  const tts = p.lines.map((l) => l.tt), ns = p.lines.map((l) => l.n);
  await tx`insert into order_items (order_id, ticket_type_id, quantity, unit_price_cents, unit_discount_cents, unit_fee_cents, unit_tax_cents)
    select ${o!.id}, v.tt, v.n, v.p, v.d, v.f, v.x
    from unnest(${tts}::text[], ${ns}::int[], ${p.lines.map((l) => l.price)}::bigint[], ${p.lines.map((l) => l.discount)}::bigint[],
                ${p.lines.map((l) => l.fee)}::bigint[], ${p.lines.map((l) => l.tax)}::bigint[]) as v(tt, n, p, d, f, x)`;
  // Seated lines claim their exact seats FIRST: an unavailable seat is 409 seat_unavailable (D105), never sold_out,
  // and rolls everything back. The ticket type rows are already locked by the caller.
  for (const l of p.lines) if (l.seats?.length) await claimSeats(tx, o!.id, l.tt, l.seats);
  const moved = free
    ? await tx`update ticket_types t set sold = t.sold + v.n from unnest(${tts}::text[], ${ns}::int[]) as v(id, n)
        where t.id = v.id and t.quantity - t.sold - t.held >= v.n returning t.id`
    : await tx`update ticket_types t set held = t.held + v.n from unnest(${tts}::text[], ${ns}::int[]) as v(id, n)
        where t.id = v.id and t.quantity - t.sold - t.held >= v.n returning t.id`;
  if (moved.length !== p.lines.length) throw err(409, 'sold_out', 'Not enough tickets left'); // belt; the caller checked
  if (free && p.lines.some((l) => l.seats?.length)) await sellSeats(tx, o!.id); // a free order sells its seats at once
  const tickets = free ? await issueTickets(tx, o!.id) : [];
  const items = await itemsOf(tx, o!.id);
  if (free) await emit(tx, p.event.org_id, 'order.paid', { order: orderDto(o, items), tickets: tickets.map((t) => ticketDto(t, false)) }, p.event.id);
  return { order: o!, items, tickets };
}

/** Caller holds the ORDER row lock and saw status = 'pending'. Releases the hold. */
export async function releaseOrderLocked(tx: Tx, o: any, status: 'expired' | 'cancelled') {
  const [row] = await tx`update orders set status = ${status}, updated_at = clock_timestamp()
    where id = ${o.id} and status = 'pending' returning *`;
  if (row) await releaseFor(tx, [row as any]); // an expired/cancelled order gives its promo redemption back (refunds never do)
  const items = await itemsOf(tx, o.id);
  const ids = items.map((i) => i.ticket_type_id), ns = items.map((i) => i.quantity);
  await lockTypes(tx, ids);
  await tx`update ticket_types t set held = greatest(t.held - v.n, 0) from unnest(${ids}::text[], ${ns}::int[]) as v(id, n) where t.id = v.id`;
  await releaseSeats(tx, [o.id]); // held seats are available again before the waitlist is served
  for (const id of ids) await promote(tx, id);
  return { order: row!, items };
}

/** Hold length for promoted orders; set once at boot from config (promote runs deep inside release paths). */
export const holds = { seconds: 600 };

/**
 * The only consumer of waitlist rows. Precondition: the caller holds the ticket_types row lock for ttId
 * (every release path does), which also excludes join/leave, so the head-of-line delete can't race.
 * Each free unit goes to the next person in line as a 1-ticket order; units go public only when the line is empty.
 * A promoted order that later expires or is cancelled releases through releaseOrderLocked -> promote again.
 */
export async function promote(tx: Tx, ttId: string): Promise<void> {
  const [ev] = await tx`select e.id, e.org_id, e.status, e.tax_rate_bps, clock_timestamp() >= e.starts_at as started
    from events e join ticket_types t on t.event_id = e.id where t.id = ${ttId}`;
  if (!ev || ev.status !== 'published' || ev.started) return; // no promotions after start or cancel
  for (;;) {
    const [tt] = await tx`select price_cents, fee_cents, seated, quantity - sold - held as rem,
        (sales_start is null or clock_timestamp() >= sales_start) and (sales_end is null or clock_timestamp() < sales_end) as open
      from ticket_types where id = ${ttId}`;
    if (!tt || tt.rem <= 0 || !tt.open) return;
    const [w] = await tx`delete from waitlist_entries
      where id = (select id from waitlist_entries where ticket_type_id = ${ttId} order by seq limit 1) returning user_id`;
    if (!w) return; // nobody waiting: the unit is back on public sale
    // A freed seat goes to the head of the line as a pending order for that seat (D106). Priced now, never with a promo (D100).
    const seat = tt.seated ? await nextFreeSeat(tx, ttId) : null;
    if (tt.seated && !seat) return; // counters say a unit is free but no seat row is: never promote without a seat
    const r = await insertOrderLines(tx, { userId: w.user_id, event: ev as any,
      lines: [{ tt: ttId, n: 1, ...priceUnit(tt as any, Number(ev.tax_rate_bps), null), ...(seat ? { seats: [seat.id] } : {}) }],
      source: 'waitlist', key: null, holdSeconds: holds.seconds });
    await emit(tx, ev.org_id, 'waitlist.promoted', { order: orderDto(r.order, r.items), ticket_type_id: ttId }, ev.id);
  }
}

/** Expire one overdue pending order. wait=false (sweeper) skips rows another txn holds. */
export async function expireOrder(sql: Sql, id: string, wait: boolean) {
  return sql.begin(async (tx) => {
    const [o] = wait
      ? await tx`select id from orders where id = ${id} and status = 'pending' and expires_at <= clock_timestamp() for update`
      : await tx`select id from orders where id = ${id} and status = 'pending' and expires_at <= clock_timestamp() for update skip locked`;
    if (!o) return false;
    await releaseOrderLocked(tx, o, 'expired');
    return true;
  });
}

/**
 * Expire up to `limit` overdue pending orders (one event, or all) in ONE transaction, set-based.
 * SKIP LOCKED: an order held by an in-flight pay/cancel/GET is expired by that request instead.
 * Lock order: orders (id asc) -> ticket types (id asc), the global order. Returns how many expired.
 */
export async function expireDue(sql: Sql, eventId: string | null, limit = 500): Promise<number> {
  return sql.begin(async (tx) => {
    const os = eventId
      ? await tx`select id from orders where event_id = ${eventId} and status = 'pending' and expires_at <= clock_timestamp()
          order by id limit ${limit} for update skip locked`
      : await tx`select id from orders where status = 'pending' and expires_at <= clock_timestamp()
          order by id limit ${limit} for update skip locked`;
    if (!os.length) return 0;
    const ids = os.map((o) => o.id as string);
    const expired = await tx`update orders set status = 'expired', updated_at = clock_timestamp() where id = any(${ids}::text[])
      returning promo_code_id`;
    await releaseFor(tx, expired as any[]); // promo rows (id asc) before ticket types: the global lock order
    const per = await tx`select ticket_type_id as id, sum(quantity)::int as n from order_items
      where order_id = any(${ids}::text[]) group by 1 order by 1`;
    await lockTypes(tx, per.map((p) => p.id));
    await tx`update ticket_types t set held = greatest(t.held - v.n, 0)
      from unnest(${per.map((p) => p.id)}::text[], ${per.map((p) => p.n)}::int[]) as v(id, n) where t.id = v.id`;
    await releaseSeats(tx, ids);
    for (const p of per) await promote(tx, p.id);
    return ids.length;
  });
}

/** Release every overdue hold of one event before selling or reporting `remaining` (one indexed read when none). */
export async function sweepEvent(sql: Sql, eventId: string) {
  while ((await expireDue(sql, eventId)) === 500);
  // expireDue skips rows another sweep has locked; wait for that sweep to commit so this caller never reads its
  // holds as still held (gate G4 major). Returns nothing once the other transaction committed. One indexed read.
  await sql`select 1 from orders where event_id = ${eventId} and status = 'pending' and expires_at <= clock_timestamp() for share`;
}
