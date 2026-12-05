// Step 04 black-box rows: GET order, /me/orders, /me/tickets, org orders, visibility, IDOR. Fresh tenants per test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, buyTicket, createEvent, createTicketType, expectError, expectStatus, listAll, payOrder, psql, publishedEvent, register,
  setupTenant, CARD_OK,
} from './helpers.ts';

const line = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];
const ORDER_KEYS = ['card_last4', 'created_at', 'discount_cents', 'event_id', 'expires_at', 'fees_cents', 'id', 'items', 'paid_at', 'status', 'subtotal_cents', 'tax_cents', 'total_cents', 'user_id']; // + Addendum B fields
const TICKET_KEYS = ['checked_in_at', 'code', 'event_id', 'fee_cents', 'holder_email', 'holder_name', 'id', 'order_id', 'price_paid_cents', 'refunded_cents', 'seat', 'status', 'tax_cents', 'ticket_type_id', 'transfer_count']; // + Addendum B fields

async function fixture(tt: Record<string, unknown> = {}) {
  const t = await setupTenant();
  const { event, tt: ticketType } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 500, quantity: 100, ...tt });
  const buyer = await register({ name: 'Buyer' });
  return { t, event, tt: ticketType, buyer };
}

test('T04-55 GET order as buyer: pending has no tickets, paid has tickets with codes; shapes', async () => {
  const f = await fixture();
  const o = await buyTicket(f.buyer.token, f.event.id, line(f.tt.id, 2));
  const id = o.body.order.id;
  const pending = await api('GET', `/orders/${id}`, { token: f.buyer.token });
  expectStatus(pending, 200);
  assert.deepEqual(Object.keys(pending.body).sort(), ['order', 'tickets']);
  assert.deepEqual(Object.keys(pending.body.order).sort(), ORDER_KEYS);
  assert.equal(pending.body.order.status, 'pending');
  assert.deepEqual(pending.body.tickets, []);
  expectStatus(await payOrder(f.buyer.token, id), 200);
  const paid = await api('GET', `/orders/${id}`, { token: f.buyer.token });
  expectStatus(paid, 200);
  assert.equal(paid.body.order.status, 'paid');
  assert.equal(paid.body.order.card_last4, '4242');
  assert.equal(paid.body.tickets.length, 2);
  for (const k of paid.body.tickets) {
    assert.deepEqual(Object.keys(k).filter((x) => x !== 'proof').sort(), TICKET_KEYS); // `proof`: optional step 11 field (PQ_TICKET_PROOF)
    assert.match(k.id, /^tkt_[0-9a-f]{32}$|^[A-Za-z0-9_-]{8,}$/);
    assert.ok(k.code);
  }
});

test('T04-56 GET order visibility: org owner and staff see it with codes; others 404; no token 401', async () => {
  const f = await fixture();
  const o = await buyTicket(f.buyer.token, f.event.id, line(f.tt.id, 2));
  const id = o.body.order.id;
  expectStatus(await payOrder(f.buyer.token, id), 200);
  for (const who of [f.t.owner, f.t.staff]) {
    const r = await api('GET', `/orders/${id}`, { token: who.token });
    expectStatus(r, 200);
    assert.equal(r.body.tickets.length, 2);
    assert.ok(r.body.tickets.every((k: any) => typeof k.code === 'string' && k.code.length > 0));
  }
  const other = await setupTenant();
  expectError(await api('GET', `/orders/${id}`, { token: other.owner.token }), 404, 'not_found');
  expectError(await api('GET', `/orders/${id}`, { token: f.t.outsider.token }), 404, 'not_found');
  expectError(await api('GET', `/orders/${id}`, { token: (await register()).token }), 404, 'not_found');
  expectError(await api('GET', `/orders/${id}`), 401, 'unauthenticated');
  expectError(await api('GET', '/orders/x', { token: f.buyer.token }), 404, 'not_found');
  expectError(await api('GET', `/orders/${'y'.repeat(200)}`, { token: f.buyer.token }), 404, 'not_found');
});

test('T04-57 /me/orders: own only, oldest first, ignores user_id, pagination edges', async () => {
  const f = await fixture();
  const other = await register();
  const mine: string[] = [];
  for (let i = 0; i < 5; i++) mine.push((await buyTicket(f.buyer.token, f.event.id, line(f.tt.id))).body.order.id);
  const theirs = (await buyTicket(other.token, f.event.id, line(f.tt.id))).body.order.id;
  const all = await listAll('/me/orders', f.buyer.token);
  assert.deepEqual(all.map((o) => o.id), mine, 'oldest first, only mine');
  assert.ok(!all.some((o) => o.id === theirs));
  assert.ok(all.every((o) => o.user_id === f.buyer.user.id));
  const spoof = await api('GET', `/me/orders?user_id=${other.user.id}`, { token: f.buyer.token });
  expectStatus(spoof, 200);
  assert.deepEqual(spoof.body.items.map((o: any) => o.id), mine);
  const one = await listAll('/me/orders', f.buyer.token, 1);
  assert.deepEqual(one.map((o) => o.id), mine, 'limit=1 walk yields each exactly once');
  for (const bad of ['0', '-1', 'abc', '1.5']) expectError(await api('GET', `/me/orders?limit=${bad}`, { token: f.buyer.token }), 400, 'validation_error');
  const big = await api('GET', '/me/orders?limit=1000', { token: f.buyer.token });
  expectStatus(big, 200);
  assert.equal(big.body.items.length, 5);
  expectError(await api('GET', '/me/orders?cursor=garbage', { token: f.buyer.token }), 400, 'validation_error');
  expectError(await api('GET', '/me/orders'), 401, 'unauthenticated');
  const empty = await api('GET', '/me/orders', { token: (await register()).token });
  assert.deepEqual(empty.body, { items: [], next_cursor: null });
  // a cursor from another list is refused
  for (let i = 0; i < 2; i++) expectStatus(await payOrder(f.buyer.token, mine[i]!), 200);
  const tk = await api('GET', '/me/tickets?limit=1', { token: f.buyer.token });
  expectStatus(tk, 200);
  assert.ok(tk.body.next_cursor, 'two tickets, limit 1 gives a cursor');
  expectError(await api('GET', `/me/orders?cursor=${encodeURIComponent(tk.body.next_cursor)}`, { token: f.buyer.token }), 400, 'validation_error');
});

test('T04-58 /me/tickets: case-insensitive holder email, only after pay, ignores email param', async () => {
  const f = await fixture();
  const mixed = await register({ email: `MiXed-${Date.now()}@Test.example`, name: 'Mixed' });
  const o = await buyTicket(mixed.token, f.event.id, line(f.tt.id, 2));
  expectStatus(await api('GET', '/me/tickets', { token: mixed.token }), 200);
  assert.deepEqual((await listAll('/me/tickets', mixed.token)), [], 'nothing before payment');
  expectStatus(await payOrder(mixed.token, o.body.order.id), 200);
  const tickets = await listAll('/me/tickets', mixed.token);
  assert.equal(tickets.length, 2);
  assert.ok(tickets.every((k) => k.order_id === o.body.order.id && k.code));
  const stranger = await register();
  assert.deepEqual(await listAll('/me/tickets', stranger.token), []);
  const spoof = await api('GET', `/me/tickets?email=${encodeURIComponent(mixed.email)}`, { token: stranger.token });
  expectStatus(spoof, 200);
  assert.deepEqual(spoof.body.items, []);
  expectError(await api('GET', '/me/tickets'), 401, 'unauthenticated');
  expectError(await api('GET', '/me/tickets?limit=0', { token: mixed.token }), 400, 'validation_error');
});

test('T04-59 org orders: scoped to the org, members only, paginated exactly once', async () => {
  const a = await fixture();
  const b = await fixture();
  const buyer = a.buyer;
  const ids: string[] = [];
  for (let i = 0; i < 25; i++) ids.push((await buyTicket(buyer.token, a.event.id, line(a.tt.id))).body.order.id);
  const bOrder = (await buyTicket(buyer.token, b.event.id, line(b.tt.id))).body.order.id;
  for (const who of [a.t.owner, a.t.staff]) {
    const seen = await listAll(`/orgs/${a.t.org.id}/orders`, who.token, 7);
    assert.deepEqual(seen.map((o) => o.id), ids, 'oldest first, exactly once');
    assert.ok(!seen.some((o) => o.id === bOrder));
  }
  const bSeen = await listAll(`/orgs/${b.t.org.id}/orders`, b.t.owner.token);
  assert.deepEqual(bSeen.map((o) => o.id), [bOrder]);
  expectError(await api('GET', `/orgs/${a.t.org.id}/orders`, { token: buyer.token }), 404, 'not_found');
  expectError(await api('GET', `/orgs/${a.t.org.id}/orders`, { token: a.t.outsider.token }), 404, 'not_found');
  expectError(await api('GET', `/orgs/${a.t.org.id}/orders`, { token: b.t.owner.token }), 404, 'not_found');
  expectError(await api('GET', `/orgs/${a.t.org.id}/orders`), 401, 'unauthenticated');
  expectError(await api('GET', `/orgs/${a.t.org.id}/orders?limit=0`, { token: a.t.owner.token }), 400, 'validation_error');
  expectError(await api('GET', `/orgs/${a.t.org.id}/orders?cursor=junk`, { token: a.t.owner.token }), 400, 'validation_error');
});

test('T04-60 IDOR sweep: tenant B on tenant A order is always 404', async () => {
  const a = await fixture();
  const b = await setupTenant();
  const o = await buyTicket(a.buyer.token, a.event.id, line(a.tt.id));
  const id = o.body.order.id;
  for (const who of [b.owner, b.staff, b.outsider]) {
    expectError(await api('GET', `/orders/${id}`, { token: who.token }), 404, 'not_found');
    expectError(await payOrder(who.token, id), 404, 'not_found');
    expectError(await api('POST', `/orders/${id}/cancel`, { token: who.token }), 404, 'not_found');
    expectError(await payOrder(who.token, id, 'garbage'), 404, 'not_found');
  }
  const g = await api('GET', `/orders/${id}`, { token: a.buyer.token });
  assert.equal(g.body.order.status, 'pending');
  assert.equal(psql(`select count(*) from ledger where order_id='${id}'`), '0');
});

test('T04-78 auth variants on every order read route are 401', async () => {
  const f = await fixture();
  const out = await register();
  expectStatus(await api('POST', '/auth/logout', { token: out.token }), 204);
  const expired = await register();
  psql(`update sessions set expires_at = now() - interval '1 minute' where user_id='${expired.user.id}'`);
  const o = await buyTicket(f.buyer.token, f.event.id, line(f.tt.id));
  const paths = ['/me/orders', '/me/tickets', `/orders/${o.body.order.id}`, `/orgs/${f.t.org.id}/orders`];
  for (const authorization of ['Basic abc', 'Bearer ', 'Bearer not-a-token', `Bearer ${out.token}`, `Bearer ${expired.token}`]) {
    for (const p of paths) expectError(await api('GET', p, { headers: { authorization } }), 401, 'unauthenticated');
  }
  assert.ok(CARD_OK);
});

test('free order shows up in /me/orders and /me/tickets immediately', async () => {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const tt = await createTicketType(t.owner.token, t.org.id, event.id, { price_cents: 0, quantity: 5 });
  expectStatus(await api('POST', `/orgs/${t.org.id}/events/${event.id}/publish`, { token: t.owner.token }), 200);
  const buyer = await register();
  const o = await buyTicket(buyer.token, event.id, line(tt.id, 2));
  const orders = await listAll('/me/orders', buyer.token);
  assert.deepEqual(orders.map((x) => [x.id, x.status]), [[o.body.order.id, 'paid']]);
  assert.equal((await listAll('/me/tickets', buyer.token)).length, 2);
});
