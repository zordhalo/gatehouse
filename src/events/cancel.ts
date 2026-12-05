// Event cancellation cascade, inside the caller's transaction (event row already FOR UPDATE).
// Lock order: event -> every live order (id asc) -> ticket types (id asc) -> tickets.
// In-flight pays and refunds hold an order lock and finish first; new ones queue behind us and see
// the event cancelled. promote() is never called: cancelled inventory doesn't go to the waitlist.
import type { Tx } from '../db.ts';
import { emit, emitMany, itemsFor, orderDto } from '../orders/core.ts';
import { releaseFor } from '../promo/core.ts';
import { freeEventSeats } from '../seats/core.ts';
import { refundDto } from '../refunds/routes.ts';
import { eventDto } from './dto.ts';

export async function cancelEvent(tx: Tx, event: any) {
  const [ev] = await tx`update events set status = 'cancelled', cancelled_at = clock_timestamp(), updated_at = clock_timestamp()
    where id = ${event.id} returning *`;
  await tx`select id from orders where event_id = ${ev!.id} and status in ('pending', 'paid', 'partially_refunded') order by id for update`;
  // Pending orders are cancelled and give their promo redemptions back: promo rows before ticket types (D102 lock order).
  const dropped = await tx`update orders set status = 'cancelled', updated_at = clock_timestamp()
    where event_id = ${ev!.id} and status = 'pending' returning promo_code_id`;
  await releaseFor(tx, dropped as any[]);
  await tx`select id from ticket_types where event_id = ${ev!.id} order by id for update`;
  await tx`delete from waitlist_entries where ticket_type_id in (select id from ticket_types where event_id = ${ev!.id})`;
  // Every ticket not already void, checked-in and imported ones included.
  // Cancelling returns everything paid, fees included (D101): refunded_cents = price_paid + fee + tax.
  const voided = await tx`update tickets set status = 'void', voided_at = clock_timestamp(), void_reason = 'event_cancelled',
      refunded_cents = price_paid_cents + fee_cents + tax_cents
    where event_id = ${ev!.id} and status <> 'void' returning id, order_id, refunded_cents, fee_cents, tax_cents`;
  await freeEventSeats(tx, ev!.id);

  // One refund + one ledger entry per paid, priced order, for the sum of the tickets voided here.
  const per = new Map<string, { cents: number; fee: number; tax: number; ids: string[] }>();
  for (const v of voided) {
    if (!v.order_id) continue;
    const p = per.get(v.order_id) ?? per.set(v.order_id, { cents: 0, fee: 0, tax: 0, ids: [] }).get(v.order_id)!;
    p.cents += Number(v.refunded_cents);
    p.fee += Number(v.fee_cents);
    p.tax += Number(v.tax_cents);
    p.ids.push(v.id);
  }
  const oids = [...per.keys()].sort();
  const priced = oids.length
    ? (await tx`select id from orders where id = any(${oids}::text[]) and paid_at is not null and total_cents > 0 order by id`).map((r) => r.id as string)
    : [];
  const due = priced.filter((id) => per.get(id)!.cents > 0);
  const refunds = due.length ? await tx`insert into refunds (order_id, org_id, amount_cents)
      select v.o, ${ev!.org_id}, v.a from unnest(${due}::text[], ${due.map((id) => per.get(id)!.cents)}::bigint[]) as v(o, a)
      returning *` : [];
  if (refunds.length) {
    await tx`update tickets t set refund_id = r.id from refunds r where r.id = any(${refunds.map((r) => r.id)}::text[])
      and t.order_id = r.order_id and t.event_id = ${ev!.id} and t.void_reason = 'event_cancelled' and t.refund_id is null`;
    const rs = refunds.map((r) => r.id as string), ro = refunds.map((r) => r.order_id as string);
    await tx`insert into ledger (org_id, order_id, type, amount_cents, fee_cents, tax_cents, refund_id, reason)
      select r.org_id, r.order_id, 'refund', r.amount_cents, v.f, v.x, r.id, 'event_cancelled'
      from unnest(${rs}::text[], ${ro.map((o) => per.get(o)!.fee)}::bigint[], ${ro.map((o) => per.get(o)!.tax)}::bigint[]) as v(id, f, x)
      join refunds r on r.id = v.id order by r.order_id`;
  }
  const orders = await tx`update orders set status = 'refunded', updated_at = clock_timestamp()
    where event_id = ${ev!.id} and status in ('paid', 'partially_refunded') returning *`;
  await tx`update ticket_types set sold = 0, held = 0 where event_id = ${ev!.id}`;

  if (refunds.length) {
    const byOrder = new Map(orders.map((o) => [o.id as string, o]));
    const items = await itemsFor(tx, refunds.map((r) => r.order_id));
    await emitMany(tx, ev!.org_id, 'order.refunded', refunds.map((r) => ({
      refund: refundDto(r, [...per.get(r.order_id)!.ids].sort()), order: orderDto(byOrder.get(r.order_id), items.get(r.order_id) ?? []),
    })), ev!.id);
  }
  await emit(tx, ev!.org_id, 'event.cancelled', { event: eventDto(ev) }, ev!.id);
  return ev!;
}
