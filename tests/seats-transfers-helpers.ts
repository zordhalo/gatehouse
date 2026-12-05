// Addendum B helpers for seats and transfers tests. Black-box (HTTP + psql only); reuses the older helper files read-only.
import assert from 'node:assert/strict';
import { api, buyTicket, createEvent, expectStatus, listAll, payOrder, psql, publishEvent, register, setupTenant, uniq, type Actor, type Res } from './helpers.ts';
import { subscribe } from './checkin-helpers.ts';

export { subscribe };
export const labels = (n: number, prefix = 'A') => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);
export const seatLine = (ttId: string, seats: string[]) => [{ ticket_type_id: ttId, seats }];
export const qtyLine = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];

/** Raw order create with arbitrary items (so tests can send malformed lines). */
export const order = (token: string | undefined, eventId: string, items: unknown, idem = `k-${uniq()}`) =>
  api('POST', `/events/${eventId}/orders`, { token, idem, body: { items } });
export const buySeats = (token: string, eventId: string, ttId: string, seats: string[], idem?: string) =>
  order(token, eventId, seatLine(ttId, seats), idem);

/** Create a ticket type from a raw body (no default quantity, unlike createTicketType). */
export const postTt = (token: string, orgId: string, eventId: string, body: Record<string, unknown>) =>
  api('POST', `/orgs/${orgId}/events/${eventId}/ticket-types`, { token, body });
export const patchTt = (token: string, orgId: string, eventId: string, ttId: string, body: Record<string, unknown>) =>
  api('PATCH', `/orgs/${orgId}/events/${eventId}/ticket-types/${ttId}`, { token, body });

/** Seated ticket type of the given labels (count or list) on an existing event. */
export async function seatedType(token: string, orgId: string, eventId: string, seats: number | string[], o: Record<string, unknown> = {}) {
  const r = await postTt(token, orgId, eventId, { name: 'Seated', price_cents: 1000, seats: typeof seats === 'number' ? labels(seats) : seats, ...o });
  expectStatus(r, 201);
  return r.body.ticket_type;
}

/** Fresh tenant + published event with one seated type (and optionally an unseated one). */
export async function seatedEvent(n: number | string[] = 10, tt: Record<string, unknown> = {}, o: { unseated?: boolean } = {}) {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const seated = await seatedType(t.owner.token, t.org.id, event.id, n, tt);
  let plain: any;
  if (o.unseated) {
    const r = await postTt(t.owner.token, t.org.id, event.id, { name: 'Plain', price_cents: 1000, quantity: 10 });
    expectStatus(r, 201);
    plain = r.body.ticket_type;
  }
  await publishEvent(t.owner.token, t.org.id, event.id);
  return { t, event, tt: seated, plain };
}

export const seatsPath = (eventId: string, ttId: string) => `/events/${eventId}/ticket-types/${ttId}/seats`;
export const seatMap = (eventId: string, ttId: string, qs = '', token?: string) =>
  api('GET', seatsPath(eventId, ttId) + (qs ? `?${qs}` : ''), { token });
export const allSeats = (eventId: string, ttId: string): Promise<{ label: string; status: string }[]> => listAll(seatsPath(eventId, ttId));
export async function statusOf(eventId: string, ttId: string): Promise<Record<string, string>> {
  return Object.fromEntries((await allSeats(eventId, ttId)).map((s) => [s.label, s.status]));
}
export const countStatus = (m: Record<string, string>, s: string) => Object.values(m).filter((x) => x === s).length;

export const counters = (ttId: string) => psql(`select sold||','||held from ticket_types where id='${ttId}'`);
export const heldCounter = (ttId: string) => Number(psql(`select held from ticket_types where id='${ttId}'`));
export const soldCounter = (ttId: string) => Number(psql(`select sold from ticket_types where id='${ttId}'`));

/** Make an order's hold overdue (the sweeper or lazy expiry then releases it). */
export const makeOverdue = (orderId: string) => psql(`update orders set expires_at = clock_timestamp() - interval '1 second' where id='${orderId}' and status='pending'`);
export const orderStatus = (orderId: string) => psql(`select status from orders where id='${orderId}'`);
export const startEventInPast = (eventId: string) =>
  psql(`update events set starts_at = now() - interval '1 hour', ends_at = now() + interval '1 hour' where id='${eventId}'`);

/** Poll until fn() is true or ms elapse; returns the last value. */
export async function until<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  let v = await fn();
  while (!ok(v) && Date.now() < deadline) { await new Promise((r) => setTimeout(r, 200)); v = await fn(); }
  return v;
}

/** Buy and pay seats; returns paid {order, tickets}. */
export async function paySeats(token: string, eventId: string, ttId: string, seats: string[]) {
  const r = await buySeats(token, eventId, ttId, seats);
  expectStatus(r, 201);
  if (r.body.order.status === 'paid') return r.body as { order: any; tickets: any[] };
  const p = await payOrder(token, r.body.order.id);
  expectStatus(p, 200);
  return p.body as { order: any; tickets: any[] };
}

export const cancelOrderHttp = (token: string, orderId: string) => api('POST', `/orders/${orderId}/cancel`, { token });
export const getOrder = (token: string, orderId: string) => api('GET', `/orders/${orderId}`, { token });
export const ticketIds = (o: { tickets: any[] }) => o.tickets.map((t) => t.id as string);

export const noServerError = (rs: Res[]) => rs.forEach((r) => assert.ok(r.status < 500, `5xx: ${r.status} ${r.text.slice(0, 200)}`));
export const settled = (xs: PromiseSettledResult<Res>[]): Res[] =>
  xs.map((x) => { assert.equal(x.status, 'fulfilled', `request rejected: ${(x as PromiseRejectedResult).reason}`); return (x as PromiseFulfilledResult<Res>).value; });
export const users = (n: number): Promise<Actor[]> => Promise.all(Array.from({ length: n }, () => register()));

// ---- transfers ----
export const transfer = (token: string | undefined, ticketId: string, to_email: unknown) =>
  api('POST', `/tickets/${ticketId}/transfer`, { token, body: { to_email } });
export const getTicket = (token: string | undefined, ticketId: string) => api('GET', `/tickets/${ticketId}`, { token });
export const meTickets = (token: string) => listAll('/me/tickets', token);
export const ticketDb = (id: string) => psql(`select status||'|'||holder_email||'|'||transfer_count from tickets where id='${id}'`);
export const transferredOutbox = (orgId: string): any[] =>
  psql(`select data::text from webhook_events where org_id='${orgId}' and type='ticket.transferred' order by created_at`)
    .split('\n').filter(Boolean).map((x) => JSON.parse(x));

/** Tenant, published event with a plain type, and a buyer who paid for `qty` tickets (buyer holds them all). */
export async function transferFixture(qty = 2, tt: Record<string, unknown> = {}) {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const r = await postTt(t.owner.token, t.org.id, event.id, { name: 'General', price_cents: 1000, quantity: 50, max_per_order: 50, ...tt });
  expectStatus(r, 201);
  await publishEvent(t.owner.token, t.org.id, event.id);
  const buyer = await register();
  const b = await buyTicket(buyer.token, event.id, qtyLine(r.body.ticket_type.id, qty));
  expectStatus(b, 201);
  const p = await payOrder(buyer.token, b.body.order.id);
  expectStatus(p, 200);
  return { t, event, tt: r.body.ticket_type, buyer, order: p.body.order, tickets: p.body.tickets as any[] };
}
