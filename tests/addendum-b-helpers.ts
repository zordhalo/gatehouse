// Addendum B (promo codes, fees and tax) helpers for tests/promo.test.ts, tests/pricing.test.ts and tests/conc/promo.test.ts.
// Black-box (HTTP + psql only). Own copy on purpose: does not edit tests/helpers.ts or the Addendum A helpers.
import assert from 'node:assert/strict';
import {
  api, buyTicket, createEvent, createTicketType, expectStatus, listAll, paidOrder, payOrder, psql, publishEvent, register, setupTenant, uniq,
  type Actor, type Res,
} from './helpers.ts';

export const line = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];
export const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const noServerError = (rs: Res[]) => rs.forEach((r) => assert.ok(r.status < 500, `5xx: ${r.status} ${r.text.slice(0, 200)}`));
export const settled = (xs: PromiseSettledResult<Res>[]): Res[] =>
  xs.map((x) => { assert.equal(x.status, 'fulfilled', `request rejected: ${(x as PromiseRejectedResult).reason}`); return (x as PromiseFulfilledResult<Res>).value; });
export const users = (n: number): Promise<Actor[]> => Promise.all(Array.from({ length: n }, () => register()));

// ---- promo code routes (raw: return the Res) ----
export const promoPath = (orgId: string, eventId: string, promoId?: string) =>
  `/orgs/${orgId}/events/${eventId}/promo-codes${promoId ? `/${promoId}` : ''}`;
export const createPromo = (token: string | undefined, orgId: string, eventId: string, body: unknown) =>
  api('POST', promoPath(orgId, eventId), { token, body });
export const patchPromo = (token: string | undefined, orgId: string, eventId: string, promoId: string, body: unknown) =>
  api('PATCH', promoPath(orgId, eventId, promoId), { token, body });
export const listPromos = (token: string | undefined, orgId: string, eventId: string, query = '') =>
  api('GET', promoPath(orgId, eventId) + (query ? `?${query}` : ''), { token });

/** Create a promo code and assert 201. Defaults: 10% off, unlimited. Returns the promo_code object. */
export async function mkPromo(token: string, orgId: string, eventId: string, o: Record<string, unknown> = {}) {
  const r = await createPromo(token, orgId, eventId, { code: `P${uniq().toUpperCase()}`, discount_type: 'percent', discount_value: 10, ...o });
  expectStatus(r, 201);
  return r.body.promo_code as { id: string; code: string; redemptions: number; [k: string]: any };
}
/** Current redemption counter, read through the list route (so it reflects holds the server has swept). */
export async function redemptions(token: string, orgId: string, eventId: string, promoId: string): Promise<number> {
  const items = await listAll(promoPath(orgId, eventId), token);
  const p = items.find((x) => x.id === promoId);
  assert.ok(p, `promo ${promoId} missing from list`);
  return p.redemptions;
}
/** Redemption counter straight from the database (the invariant the API must agree with). */
export const dbRedemptions = (promoId: string) => Number(psql(`select redemptions from promo_codes where id='${promoId}'`));

// ---- ordering ----
/** POST an order; `promo_code` is only sent when given (undefined = key absent, null = explicit null). */
export const orderWithPromo = (token: string, eventId: string, items: { ticket_type_id: string; quantity: number }[], promo_code?: unknown, idem = `k-${uniq()}`) =>
  api('POST', `/events/${eventId}/orders`, { token, idem, body: promo_code === undefined ? { items } : { items, promo_code } });

export const getOrder = (token: string, orderId: string) => api('GET', `/orders/${orderId}`, { token });
export const cancelOrderHttp = (token: string, orderId: string) => api('POST', `/orders/${orderId}/cancel`, { token });

/** Force a pending order past its hold, then poll until the server shows it expired (lazy expiry on GET, or the sweeper). */
export async function expireNow(token: string, orderId: string, ms = 8000): Promise<void> {
  psql(`update orders set expires_at = clock_timestamp() - interval '2 seconds' where id='${orderId}' and status='pending'`);
  const deadline = Date.now() + ms;
  for (;;) {
    const g = await getOrder(token, orderId);
    if (g.status === 200 && g.body.order.status === 'expired') return;
    if (Date.now() > deadline) throw new Error(`order ${orderId} not expired after ${ms} ms: ${g.text.slice(0, 200)}`);
    await sleep(150);
  }
}

// ---- event / ticket type edits ----
export const patchEvent = (token: string | undefined, orgId: string, eventId: string, body: unknown) =>
  api('PATCH', `/orgs/${orgId}/events/${eventId}`, { token, body });
export const patchTicketType = (token: string | undefined, orgId: string, eventId: string, ttId: string, body: unknown) =>
  api('PATCH', `/orgs/${orgId}/events/${eventId}/ticket-types/${ttId}`, { token, body });
export const createTicketTypeRaw = (token: string | undefined, orgId: string, eventId: string, body: unknown) =>
  api('POST', `/orgs/${orgId}/events/${eventId}/ticket-types`, { token, body });
export const createEventRaw = (token: string | undefined, orgId: string, body: Record<string, unknown> = {}) =>
  api('POST', `/orgs/${orgId}/events`, {
    token,
    body: { title: 'Priced Event', description: 'd', timezone: 'America/Toronto', starts_at_local: '2027-06-01T10:00', ends_at_local: '2027-06-01T12:00', ...body },
  });

/** Event (with tax_rate_bps) + ticket type (with fee_cents), published, in a given org. */
export async function pricedEvent(
  owner: string, orgId: string,
  o: { price?: number; fee?: number; bps?: number; quantity?: number; max_per_order?: number; tt?: Record<string, unknown>; ev?: Record<string, unknown> } = {},
) {
  const event = await createEvent(owner, orgId, { tax_rate_bps: o.bps ?? 0, ...(o.ev ?? {}) });
  const tt = await createTicketType(owner, orgId, event.id, {
    price_cents: o.price ?? 1000, fee_cents: o.fee ?? 0, quantity: o.quantity ?? 100, max_per_order: o.max_per_order ?? 20, ...(o.tt ?? {}),
  });
  await publishEvent(owner, orgId, event.id);
  return { event, tt };
}

/** Fresh tenant + one priced published event. */
export async function fixture(o: Parameters<typeof pricedEvent>[2] = {}) {
  const t = await setupTenant();
  const { event, tt } = await pricedEvent(t.owner.token, t.org.id, o);
  return { t, orgId: t.org.id as string, owner: t.owner.token as string, event, tt };
}
export type F = Awaited<ReturnType<typeof fixture>>;

/** Add another ticket type to a fixture's event (same event, same tax rate). */
export const addTt = (f: { owner: string; orgId: string; event: any }, o: Record<string, unknown> = {}) =>
  createTicketType(f.owner, f.orgId, f.event.id, { name: `T-${uniq()}`, price_cents: 1000, quantity: 100, max_per_order: 20, ...o });

export const ORDER_AMOUNTS = ['subtotal_cents', 'discount_cents', 'fees_cents', 'tax_cents', 'total_cents'] as const;
export const amounts = (o: any) => ({
  subtotal_cents: o.subtotal_cents, discount_cents: o.discount_cents, fees_cents: o.fees_cents, tax_cents: o.tax_cents, total_cents: o.total_cents,
});
/** total = subtotal - discount + fees + tax, all integers. */
export function assertIdentity(o: any, ctx = ''): void {
  for (const k of ORDER_AMOUNTS) assert.ok(Number.isInteger(o[k]) && o[k] >= 0, `${ctx} ${k} must be a non-negative integer: ${JSON.stringify(o)}`);
  assert.equal(o.total_cents, o.subtotal_cents - o.discount_cents + o.fees_cents + o.tax_cents, `${ctx} total identity: ${JSON.stringify(amounts(o))}`);
}

/** Buy (optionally with a code) and pay if needed. Returns the paid {order, tickets}; asserts 201/200. */
export async function buyAndPay(token: string, eventId: string, items: { ticket_type_id: string; quantity: number }[], code?: string) {
  const r = await orderWithPromo(token, eventId, items, code);
  expectStatus(r, 201);
  if (r.body.order.status === 'paid') return r.body as { order: any; tickets: any[] };
  const p = await payOrder(token, r.body.order.id);
  expectStatus(p, 200);
  return p.body as { order: any; tickets: any[] };
}
export { buyTicket, paidOrder };

export const ticketSums = (tickets: any[]) => ({
  price_paid: sum(tickets.map((t) => t.price_paid_cents)), fee: sum(tickets.map((t) => t.fee_cents)), tax: sum(tickets.map((t) => t.tax_cents)),
  refunded: sum(tickets.map((t) => t.refunded_cents)),
});

/** Ledger rows of one order as `type:amount,...` in creation order (psql, so it also shows rows the API hides). */
export const ledgerOf = (orderId: string) =>
  psql(`select coalesce(string_agg(type||':'||amount_cents, ',' order by seq), '') from ledger where order_id='${orderId}'`);
