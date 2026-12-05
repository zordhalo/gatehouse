// Reserved seats (Addendum B, design: docs/research/addendum-02/03-seats.md).
// Every function takes the caller's transaction handle and never opens its own. Whoever mutates seats of a
// ticket type already holds that ticket type's row lock (order create, pay, release, refund, cancel, promote),
// which is what serialises seat claims; the guarded UPDATEs are the second layer.
// Lock order: ... ticket_types (id asc) -> seats (ticket type asc, label_norm asc) -> tickets / rest.
import type { Db, Tx } from '../db.ts';
import { err, validation } from '../errors.ts';

export const SEAT_LABEL = /^[A-Za-z0-9-]{1,10}$/; // ASCII only, no /u, no \d
const MAX_SEATS = 5000;

/** Request shape for a seat list: 1..5000 labels of 1..10 [A-Za-z0-9-], no seat twice (a1 and A1 are the same seat).
 *  Returns the labels as sent. A malformed label is an unknown label: the same 400. */
export function parseSeatLabels(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_SEATS || raw.some((l) => typeof l !== 'string' || !SEAT_LABEL.test(l)))
    throw validation(`seats must be a list of 1 to ${MAX_SEATS} labels of 1 to 10 letters, digits or hyphens`);
  const labels = raw as string[];
  if (new Set(labels.map((l) => l.toUpperCase())).size !== labels.length) throw validation('The same seat appears twice, ignoring case');
  return labels;
}

/** Labels -> seat ids of one ticket type, in label_norm order. A label with no seat is a 400. Seats are immutable, so
 *  this is safe outside the lock. */
export async function resolveSeats(q: Db, ttId: string, labels: string[]): Promise<{ id: number; label: string }[]> {
  const norm = [...new Set(labels.map((l) => l.toUpperCase()))];
  const rows = await q`select id, label from seats where ticket_type_id = ${ttId} and label_norm = any(${norm}::text[]) order by label_norm`;
  if (rows.length !== norm.length) throw validation('Unknown seat for this ticket type');
  return rows.map((r) => ({ id: Number(r.id), label: r.label as string }));
}

/** Ticket type create: one INSERT ... SELECT from unnest WITH ORDINALITY, so identity order = input order. */
export async function createSeats(tx: Tx, ttId: string, labels: string[]): Promise<void> {
  const l = parseSeatLabels(labels); // 400 shape and case-insensitive duplicates before the unique index can 500
  await tx`insert into seats (ticket_type_id, label)
    select ${ttId}, u.label from unnest(${l}::text[]) with ordinality as u(label, n) order by u.n`;
}

/** available -> held for a pending order. Caller holds the ticket type lock and the order row exists with its items.
 *  Fewer rows than asked means a seat was not available: 409, the caller's transaction rolls back (all or nothing). */
export async function claimSeats(tx: Tx, orderId: string, ttId: string, seatIds: number[]): Promise<void> {
  const got = await tx`with c as (
      select id from seats where id = any(${seatIds}::bigint[]) and ticket_type_id = ${ttId} and status = 'available'
       order by label_norm for no key update)
    update seats s set status = 'held', order_id = ${orderId} from c where s.id = c.id returning s.id`;
  if (got.length !== seatIds.length) throw err(409, 'seat_unavailable', 'A requested seat is not available');
  // labels on the order line, for display (a promoted waiter sees which seat the pending order is for)
  await tx`update order_items set seats = (select array_agg(label order by id) from seats where order_id = ${orderId} and ticket_type_id = ${ttId})
    where order_id = ${orderId} and ticket_type_id = ${ttId}`;
}

/** held -> sold when the order is paid (or free). Returns the order's seats for issueTickets. */
export async function sellSeats(tx: Tx, orderId: string): Promise<{ seat_id: number; label: string; ticket_type_id: string }[]> {
  const rows = await tx`update seats set status = 'sold' where order_id = ${orderId} and status = 'held'
    returning id, label, ticket_type_id`;
  return rows.sort((a, b) => Number(a.id) - Number(b.id)).map((r) => ({ seat_id: Number(r.id), label: r.label as string, ticket_type_id: r.ticket_type_id as string }));
}

/** held -> available: hold expiry or buyer cancel. */
export async function releaseSeats(tx: Tx, orderIds: string[]): Promise<void> {
  if (orderIds.length) await tx`update seats set status = 'available', order_id = null where order_id = any(${orderIds}::text[]) and status = 'held'`;
}

/** sold -> available for the seats of tickets that were just voided (refund). Tickets keep seat_id for history. */
export async function freeTicketSeats(tx: Tx, ticketIds: string[]): Promise<void> {
  if (ticketIds.length) await tx`update seats s set status = 'available', order_id = null
    from tickets t where t.id = any(${ticketIds}::text[]) and t.seat_id = s.id and s.status = 'sold'`;
}

/** Event cancel: every taken seat of the event goes back to available (keeps seat counts equal to the zeroed counters). */
export async function freeEventSeats(tx: Tx, eventId: string): Promise<void> {
  await tx`update seats set status = 'available', order_id = null
    where ticket_type_id in (select id from ticket_types where event_id = ${eventId}) and status <> 'available'`;
}

/** Lowest-id available seat of a type, for promote. Caller holds the ticket type lock. */
export async function nextFreeSeat(tx: Tx, ttId: string): Promise<{ id: number; label: string } | null> {
  const [s] = await tx`select id, label from seats where ticket_type_id = ${ttId} and status = 'available' order by id limit 1`;
  return s ? { id: Number(s.id), label: s.label as string } : null;
}
