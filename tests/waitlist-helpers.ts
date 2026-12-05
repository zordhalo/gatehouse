// Step 06 helpers: waitlist wrappers and fixtures. Black-box (HTTP + psql only). Does not touch helpers.ts.
import assert from 'node:assert/strict';
import {
  api, buyTicket, createEvent, createTicketType, expectStatus, fanOut, listAll, payOrder, psql, publishedEvent, register, setupTenant, uniq,
  type Actor, type Res,
} from './helpers.ts';

export const line = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];
export const wlPath = (eventId: string, ttId: string) => `/events/${eventId}/ticket-types/${ttId}/waitlist`;
export const join = (token: string | undefined, eventId: string, ttId: string, o: { raw?: string; contentType?: string; body?: unknown } = {}) =>
  api('POST', wlPath(eventId, ttId), { token, ...o });
export const leave = (token: string | undefined, eventId: string, ttId: string, qs = '') => api('DELETE', wlPath(eventId, ttId) + qs, { token });
export const me = (token: string | undefined, eventId: string, ttId: string, qs = '') => api('GET', wlPath(eventId, ttId) + '/me' + qs, { token });

export const cancelOrderHttp = (token: string, orderId: string) => api('POST', `/orders/${orderId}/cancel`, { token });
export const refundTickets = (token: string, orgId: string, orderId: string, ticketIds: string[], key = `rk-${uniq()}`) =>
  api('POST', `/orgs/${orgId}/orders/${orderId}/refunds`, { token, idem: key, body: { ticket_ids: ticketIds } });
export const patchTt = (token: string, orgId: string, eventId: string, ttId: string, body: Record<string, unknown>) =>
  api('PATCH', `/orgs/${orgId}/events/${eventId}/ticket-types/${ttId}`, { token, body });

export const remaining = async (eventId: string, ttId: string): Promise<number> =>
  (await api('GET', `/events/${eventId}`)).body.ticket_types.find((t: any) => t.id === ttId).remaining;
export const counters = (ttId: string) => psql(`select sold||','||held from ticket_types where id='${ttId}'`);
export const waitlistRows = (ttId: string) => Number(psql(`select count(*) from waitlist_entries where ticket_type_id='${ttId}'`));
export const startEventInPast = (eventId: string) =>
  psql(`update events set starts_at = now() - interval '1 hour', ends_at = now() + interval '1 hour' where id='${eventId}'`);
export const subscribe = (orgId: string, events: string[]) =>
  psql(`insert into webhooks(org_id, url, events, secret) values ('${orgId}', 'http://example.invalid/hook', array[${events.map((e) => `'${e}'`).join(',')}], 'whsec_t')`);
export const outbox = (orgId: string, type: string) => Number(psql(`select count(*) from webhook_events where org_id='${orgId}' and type='${type}'`));
export const ledgerRows = (orgId: string) => Number(psql(`select count(*) from ledger where org_id='${orgId}'`));

export const noServerError = (rs: Res[]) => rs.forEach((r) => assert.ok(r.status < 500, `5xx: ${r.status} ${r.text.slice(0, 200)}`));
export const settled = (xs: PromiseSettledResult<Res>[]): Res[] =>
  xs.map((x) => { assert.equal(x.status, 'fulfilled', 'request rejected'); return (x as PromiseFulfilledResult<Res>).value; });
export const users = (n: number): Promise<Actor[]> => Promise.all(Array.from({ length: n }, () => register()));

export type Sold = Awaited<ReturnType<typeof soldOutTt>>;
/**
 * Fresh tenant, published event, one ticket type of `qty` filled by `qty` distinct buyers (1 ticket each).
 * mode 'pending' leaves the orders held, 'paid' pays them (free types are paid on creation).
 */
export async function soldOutTt(qty: number, o: { price_cents?: number; mode?: 'pending' | 'paid'; tt?: Record<string, unknown> } = {}) {
  const t = await setupTenant();
  const price = o.price_cents ?? 1000;
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: qty, price_cents: price, ...(o.tt ?? {}) });
  const buyers = await users(qty);
  const orders: any[] = [];
  const tickets: any[][] = [];
  for (const b of buyers) {
    const r = await buyTicket(b.token, event.id, line(tt.id));
    expectStatus(r, 201);
    let order = r.body.order;
    let tk: any[] = r.body.tickets ?? [];
    if (o.mode === 'paid' && order.status === 'pending') {
      const p = await payOrder(b.token, order.id);
      expectStatus(p, 200);
      order = p.body.order; tk = p.body.tickets;
    }
    orders.push(order); tickets.push(tk);
  }
  assert.equal(await remaining(event.id, tt.id), 0, 'fixture: type must be sold out');
  return { t, event, tt, buyers, orders, tickets };
}

/** Register n users and join them one by one (positions 1..n in order). */
export async function joinMany(eventId: string, ttId: string, n: number): Promise<Actor[]> {
  const us = await users(n);
  for (let i = 0; i < n; i++) {
    const r = await join(us[i]!.token, eventId, ttId);
    expectStatus(r, 201);
    assert.deepEqual(r.body, { position: i + 1 });
  }
  return us;
}

/** The caller's orders, oldest first. */
export const myOrders = (token: string): Promise<any[]> => listAll('/me/orders', token);
export const pendingOf = async (token: string) => (await myOrders(token)).filter((o) => o.status === 'pending');
export const posOf = async (u: Actor, eventId: string, ttId: string): Promise<number | null> => {
  const r = await me(u.token, eventId, ttId);
  if (r.status === 404) return null;
  expectStatus(r, 200);
  return r.body.position;
};
export const positions = (us: Actor[], eventId: string, ttId: string) => Promise.all(us.map((u) => posOf(u, eventId, ttId)));
export const unitsOf = (o: any): number => o.items.reduce((s: number, i: any) => s + i.quantity, 0);
export { fanOut, createEvent, createTicketType };
