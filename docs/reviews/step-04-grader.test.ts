// Grader, step 4: black-box tests drafted from docs/SPEC.md alone ("API: orders and payments",
// "Domain model and roles", "Runtime contract"), before reading src/ or tests/.
// Run: node --test docs/reviews/step-04-grader.test.ts   (stack on :8080, ORDER_HOLD_SECONDS=600)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  api, register, createOrg, createEvent, createTicketType, publishEvent, publishedEvent, setupTenant,
  buyTicket, payOrder, expectError, expectStatus, fanOut, histogram, listAll, psql, uniq,
  CARD_OK, CARD_DECLINE, HOLD_SECONDS,
} from '../../tests/helpers.ts';

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Tenant + published event with one ticket type + a separate buyer. */
async function scene(tt: Record<string, unknown> = {}, ev: Record<string, unknown> = {}) {
  const t = await setupTenant();
  const { event, tt: ticketType } = await publishedEvent(t.owner.token, t.org.id, tt, ev);
  const buyer = await register({ name: 'Buyer' });
  return { ...t, event, tt: ticketType, buyer };
}
const remaining = async (eventId: string, ttId: string) => {
  const r = await api('GET', `/events/${eventId}`);
  expectStatus(r, 200);
  return r.body.ticket_types.find((x: any) => x.id === ttId).remaining as number;
};

// ---------- creation ----------

test('create order: happy path -> 201 {order, tickets}, pending, hold, remaining drops', async () => {
  const s = await scene({ price_cents: 1500, quantity: 10 });
  const before = Date.now();
  const r = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 3 }]);
  expectStatus(r, 201);
  assert.equal(r.body.order.status, 'pending');
  assert.equal(r.body.order.total_cents, 4500);
  assert.match(r.body.order.expires_at, ISO_Z);
  const ttl = Date.parse(r.body.order.expires_at) - before;
  assert.ok(Math.abs(ttl - HOLD_SECONDS * 1000) < 10_000, `hold ttl ${ttl} ms`);
  assert.ok(Array.isArray(r.body.tickets));
  assert.equal(r.body.tickets.length, 0, 'no tickets before payment');
  assert.ok(Array.isArray(r.body.order.items));
  assert.equal(await remaining(s.event.id, s.tt.id), 7);
});

test('create order: no token -> 401 even with bad body and no key', async () => {
  const s = await scene();
  expectError(await api('POST', `/events/${s.event.id}/orders`, { body: { items: 'x' } }), 401, 'unauthenticated');
});

test('create order: unknown, draft and cancelled event -> 404 (404 outranks 400 bad body)', async () => {
  const s = await scene();
  const draft = await createEvent(s.owner.token, s.org.id);
  const dtt = await createTicketType(s.owner.token, s.org.id, draft.id);
  const item = [{ ticket_type_id: dtt.id, quantity: 1 }];
  expectError(await buyTicket(s.buyer.token, draft.id, item), 404, 'not_found');
  expectError(await buyTicket(s.buyer.token, 'does-not-exist', item), 404, 'not_found');
  expectError(await api('POST', `/events/${draft.id}/orders`, { token: s.buyer.token, body: { items: 'junk' } }), 404, 'not_found');
  expectStatus(await api('POST', `/orgs/${s.org.id}/events/${s.event.id}/cancel`, { token: s.owner.token }), 200);
  expectError(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }]), 404, 'not_found');
});

test('create order: Idempotency-Key missing, empty, 256 chars, non-printable -> 400 validation_error', async () => {
  const s = await scene();
  const body = { items: [{ ticket_type_id: s.tt.id, quantity: 1 }] };
  const post = (headers: Record<string, string>) =>
    api('POST', `/events/${s.event.id}/orders`, { token: s.buyer.token, body, headers });
  expectError(await post({}), 400, 'validation_error');
  expectError(await post({ 'idempotency-key': '' }), 400, 'validation_error');
  expectError(await post({ 'idempotency-key': 'k'.repeat(256) }), 400, 'validation_error');
  expectError(await post({ 'idempotency-key': 'a\tb' }), 400, 'validation_error');
  // boundary: 255 printable chars is fine
  expectStatus(await post({ 'idempotency-key': 'k'.repeat(255) }), 201);
  assert.equal(await remaining(s.event.id, s.tt.id), 9);
});

test('create order: bad items (empty, 0, -1, 1.5, "2", null, missing, non-array) -> 400 validation_error', async () => {
  const s = await scene();
  const bad: unknown[] = [
    {}, { items: [] }, { items: 'x' }, { items: null },
    { items: [{ ticket_type_id: s.tt.id, quantity: 0 }] },
    { items: [{ ticket_type_id: s.tt.id, quantity: -1 }] },
    { items: [{ ticket_type_id: s.tt.id, quantity: 1.5 }] },
    { items: [{ ticket_type_id: s.tt.id, quantity: '2' }] },
    { items: [{ ticket_type_id: s.tt.id, quantity: null }] },
    { items: [{ ticket_type_id: s.tt.id }] },
    { items: [{ quantity: 1 }] },
    { items: [{ ticket_type_id: 42, quantity: 1 }] },
    { items: [{ ticket_type_id: s.tt.id, quantity: 1 }, 7] },
  ];
  for (const b of bad) {
    const r = await api('POST', `/events/${s.event.id}/orders`, { token: s.buyer.token, idem: `k-${uniq()}`, body: b });
    expectError(r, 400, 'validation_error');
  }
  expectError(await api('POST', `/events/${s.event.id}/orders`, {
    token: s.buyer.token, idem: `k-${uniq()}`, raw: '{"items":', contentType: 'application/json',
  }), 400, 'validation_error');
  assert.equal(await remaining(s.event.id, s.tt.id), 10, 'nothing held by rejected requests');
});

test('create order: ticket type of another event / unknown -> 400 validation_error', async () => {
  const s = await scene();
  const other = await publishedEvent(s.owner.token, s.org.id);
  expectError(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: other.tt.id, quantity: 1 }]), 400, 'validation_error');
  expectError(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: 'nope', quantity: 1 }]), 400, 'validation_error');
  assert.equal(await remaining(other.event.id, other.tt.id), 10);
});

test('create order: max_per_order boundary, split lines add up, 400 outranks 409 sold_out', async () => {
  const s = await scene({ quantity: 50 });
  // default max_per_order is 10: 10 ok, 11 not
  expectStatus(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 10 }]), 201);
  expectError(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 11 }]), 400, 'max_per_order_exceeded');
  // 6 + 6 across two lines of the same type = 12 > 10
  expectError(await buyTicket(s.buyer.token, s.event.id, [
    { ticket_type_id: s.tt.id, quantity: 6 }, { ticket_type_id: s.tt.id, quantity: 6 },
  ]), 400, 'max_per_order_exceeded');
  // sold-out AND oversize on a tiny type: 400 first
  const small = await createTicketType(s.owner.token, s.org.id, s.event.id, { quantity: 1, max_per_order: 2 });
  expectError(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: small.id, quantity: 3 }]), 400, 'max_per_order_exceeded');
  // custom max_per_order = 1
  const one = await createTicketType(s.owner.token, s.org.id, s.event.id, { quantity: 5, max_per_order: 1 });
  expectStatus(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: one.id, quantity: 1 }]), 201);
  expectError(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: one.id, quantity: 2 }]), 400, 'max_per_order_exceeded');
});

test('create order: all-or-nothing, a sold-out line holds nothing -> 409 sold_out', async () => {
  const s = await scene({ quantity: 5 });
  const b = await createTicketType(s.owner.token, s.org.id, s.event.id, { name: 'B', quantity: 1 });
  expectError(await buyTicket(s.buyer.token, s.event.id, [
    { ticket_type_id: s.tt.id, quantity: 2 }, { ticket_type_id: b.id, quantity: 2 },
  ]), 409, 'sold_out');
  assert.equal(await remaining(s.event.id, s.tt.id), 5);
  assert.equal(await remaining(s.event.id, b.id), 1);
  // exact fill works, one more does not
  expectStatus(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: b.id, quantity: 1 }]), 201);
  expectError(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: b.id, quantity: 1 }]), 409, 'sold_out');
});

test('create order: outside sales window (not yet open / already closed) -> 409 sales_closed', async () => {
  const s = await scene();
  const future = await createTicketType(s.owner.token, s.org.id, s.event.id, {
    name: 'Future', sales_start: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const past = await createTicketType(s.owner.token, s.org.id, s.event.id, {
    name: 'Past', sales_start: '2020-01-01T00:00:00Z', sales_end: '2020-02-01T00:00:00Z',
  });
  expectError(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: future.id, quantity: 1 }]), 409, 'sales_closed');
  expectError(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: past.id, quantity: 1 }]), 409, 'sales_closed');
  assert.equal(await remaining(s.event.id, future.id), 10);
});

test('create order: after the event has started -> 409 sales_closed', async () => {
  const s = await scene({}, { starts_at_local: '2020-06-01T10:00', ends_at_local: '2020-06-01T12:00' });
  expectError(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }]), 409, 'sales_closed');
});

// ---------- idempotency ----------

test('idempotency: same key + same body replays 201 with the same order, creates nothing new', async () => {
  const s = await scene();
  const items = [{ ticket_type_id: s.tt.id, quantity: 2 }];
  const k = `k-${uniq()}`;
  const a = await buyTicket(s.buyer.token, s.event.id, items, k);
  const b = await buyTicket(s.buyer.token, s.event.id, items, k);
  expectStatus(a, 201);
  assert.equal(b.status, 201);
  assert.equal(b.body.order.id, a.body.order.id);
  assert.deepEqual(b.body.order.items, a.body.order.items);
  assert.equal(await remaining(s.event.id, s.tt.id), 8, 'held once');
  const mine = await listAll('/me/orders', s.buyer.token);
  assert.equal(mine.filter((o) => o.id === a.body.order.id).length, 1);
  assert.equal(mine.length, 1);
});

test('idempotency: line order and line splitting do not change the body', async () => {
  const s = await scene({ quantity: 20 });
  const b = await createTicketType(s.owner.token, s.org.id, s.event.id, { name: 'B', quantity: 20 });
  const k = `k-${uniq()}`;
  const a1 = await buyTicket(s.buyer.token, s.event.id, [
    { ticket_type_id: s.tt.id, quantity: 2 }, { ticket_type_id: b.id, quantity: 1 },
  ], k);
  expectStatus(a1, 201);
  const a2 = await buyTicket(s.buyer.token, s.event.id, [
    { ticket_type_id: b.id, quantity: 1 }, { ticket_type_id: s.tt.id, quantity: 1 }, { ticket_type_id: s.tt.id, quantity: 1 },
  ], k);
  assert.equal(a2.status, 201, a2.text);
  assert.equal(a2.body.order.id, a1.body.order.id);
});

test('idempotency: same key, different body -> 409 idempotency_conflict', async () => {
  const s = await scene();
  const k = `k-${uniq()}`;
  expectStatus(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }], k), 201);
  expectError(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 2 }], k), 409, 'idempotency_conflict');
  assert.equal(await remaining(s.event.id, s.tt.id), 9);
});

test('idempotency: a failed request does not use up its key; keys are per user', async () => {
  const s = await scene({ quantity: 3 });
  const k = `k-${uniq()}`;
  // 4 > quantity 3 -> sold_out; nothing stored
  expectError(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 4 }], k), 409, 'sold_out');
  // same key, different (valid) body must NOT be an idempotency_conflict
  const ok = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }], k);
  expectStatus(ok, 201);
  // 400 failure also frees the key
  const k2 = `k-${uniq()}`;
  expectError(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 0 }], k2), 400, 'validation_error');
  expectStatus(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }], k2), 201);
  // another user, same key as the first: independent
  const other = await register();
  const o = await buyTicket(other.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }], k);
  expectStatus(o, 201);
  assert.notEqual(o.body.order.id, ok.body.order.id);
});

test('idempotency: 30 concurrent same-key requests -> exactly one order', async () => {
  const s = await scene({ quantity: 10 });
  const items = [{ ticket_type_id: s.tt.id, quantity: 2 }];
  const k = `k-${uniq()}`;
  const rs = await fanOut(30, () => buyTicket(s.buyer.token, s.event.id, items, k));
  const ok = rs.map((x) => (x as PromiseFulfilledResult<any>).value);
  const h = histogram(ok);
  assert.deepEqual(h, { '201': 30 }, JSON.stringify(h));
  assert.equal(new Set(ok.map((r) => r.body.order.id)).size, 1);
  assert.equal(await remaining(s.event.id, s.tt.id), 8);
  assert.equal((await listAll('/me/orders', s.buyer.token)).length, 1);
});

// ---------- pay ----------

test('pay: success -> 200, paid, one ticket per unit, unique 128-bit codes, holder email, last4 only', async () => {
  const s = await scene({ price_cents: 700 });
  const o = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 4 }]);
  const r = await payOrder(s.buyer.token, o.body.order.id);
  expectStatus(r, 200);
  assert.equal(r.body.order.status, 'paid');
  assert.equal(r.body.order.total_cents, 2800);
  assert.equal(r.body.order.card_last4, '4242');
  assert.match(r.body.order.paid_at, ISO_Z);
  assert.equal(r.body.tickets.length, 4);
  const codes = r.body.tickets.map((t: any) => t.code);
  assert.equal(new Set(codes).size, 4);
  for (const t of r.body.tickets) {
    assert.ok(typeof t.code === 'string' && t.code.length >= 22, `code too short: ${t.code}`); // >=128 bits base64url
    assert.equal(t.holder_email, s.buyer.email);
    assert.equal(t.status, 'valid');
  }
  assert.ok(!r.text.includes(CARD_OK), 'full card number in pay response');
  const g = await api('GET', `/orders/${o.body.order.id}`, { token: s.buyer.token });
  expectStatus(g, 200);
  assert.ok(!g.text.includes(CARD_OK), 'full card number in GET order');
  assert.equal(g.body.tickets.length, 4);
});

test('pay: decline -> 402 payment_declined, stays pending, retry works; bad cards -> 400 invalid_card', async () => {
  const s = await scene();
  const o = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }]);
  const id = o.body.order.id;
  expectError(await payOrder(s.buyer.token, id, CARD_DECLINE), 402, 'payment_declined');
  let g = await api('GET', `/orders/${id}`, { token: s.buyer.token });
  assert.equal(g.body.order.status, 'pending');
  assert.equal(g.body.tickets.length, 0);
  for (const bad of ['4242 4242 4242 4242', '424242424242424', '42424242424242421', '', 'abcd', '4242-4242-4242-4242']) {
    expectError(await payOrder(s.buyer.token, id, bad), 400, 'invalid_card');
  }
  for (const bad of [4242424242424242, null, true, { n: 1 }, ['4242424242424242']]) {
    const r = await api('POST', `/orders/${id}/pay`, { token: s.buyer.token, body: { card_number: bad } });
    expectError(r, 400, 'invalid_card');
  }
  const noCard = await api('POST', `/orders/${id}/pay`, { token: s.buyer.token, body: {} });
  assert.equal(noCard.status, 400, noCard.text); // invalid_card (plan) or validation_error: both 400
  expectStatus(await payOrder(s.buyer.token, id), 200);
});

test('pay: second pay -> 409 invalid_order_state, no second ticket batch; 400 outranks 409', async () => {
  const s = await scene();
  const o = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 2 }]);
  const id = o.body.order.id;
  expectStatus(await payOrder(s.buyer.token, id), 200);
  expectError(await payOrder(s.buyer.token, id), 409, 'invalid_order_state');
  expectError(await payOrder(s.buyer.token, id, CARD_DECLINE), 409, 'invalid_order_state');
  expectError(await payOrder(s.buyer.token, id, 'garbage'), 400, 'invalid_card');
  const mine = await listAll('/me/tickets', s.buyer.token);
  assert.equal(mine.length, 2);
});

test('pay: 15 concurrent pays -> exactly one 200, rest 409, one ticket batch', async () => {
  const s = await scene();
  const o = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 3 }]);
  const rs = await fanOut(15, () => payOrder(s.buyer.token, o.body.order.id));
  const h = histogram(rs);
  assert.deepEqual(h, { '200': 1, '409:invalid_order_state': 14 }, JSON.stringify(h));
  assert.equal((await listAll('/me/tickets', s.buyer.token)).length, 3);
});

test('free order (total 0) is created paid with tickets; mixed free+paid is pending', async () => {
  const s = await scene({ price_cents: 0, quantity: 10 });
  const r = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 2 }]);
  expectStatus(r, 201);
  assert.equal(r.body.order.status, 'paid');
  assert.equal(r.body.order.total_cents, 0);
  assert.equal(r.body.tickets.length, 2);
  expectError(await payOrder(s.buyer.token, r.body.order.id), 409, 'invalid_order_state');
  const paid = await createTicketType(s.owner.token, s.org.id, s.event.id, { name: 'Paid', price_cents: 500, quantity: 10 });
  const m = await buyTicket(s.buyer.token, s.event.id, [
    { ticket_type_id: s.tt.id, quantity: 1 }, { ticket_type_id: paid.id, quantity: 1 },
  ]);
  expectStatus(m, 201);
  assert.equal(m.body.order.status, 'pending');
  assert.equal(m.body.order.total_cents, 500);
  assert.equal(await remaining(s.event.id, s.tt.id), 10 - 2 - 1);
  assert.equal(await remaining(s.event.id, paid.id), 9);
});

// ---------- cancel ----------

test('cancel: pending -> 200 {order} cancelled, inventory freed at once; then pay/cancel -> 409', async () => {
  const s = await scene({ quantity: 5 });
  const o = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 5 }]);
  assert.equal(await remaining(s.event.id, s.tt.id), 0);
  const c = await api('POST', `/orders/${o.body.order.id}/cancel`, { token: s.buyer.token });
  expectStatus(c, 200);
  assert.equal(c.body.order.status, 'cancelled');
  assert.equal(await remaining(s.event.id, s.tt.id), 5);
  expectError(await payOrder(s.buyer.token, o.body.order.id), 409, 'invalid_order_state');
  expectError(await api('POST', `/orders/${o.body.order.id}/cancel`, { token: s.buyer.token }), 409, 'invalid_order_state');
  // freed units can be bought again
  expectStatus(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 5 }]), 201);
});

test('cancel: paid order -> 409 invalid_order_state', async () => {
  const s = await scene();
  const o = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }]);
  expectStatus(await payOrder(s.buyer.token, o.body.order.id), 200);
  expectError(await api('POST', `/orders/${o.body.order.id}/cancel`, { token: s.buyer.token }), 409, 'invalid_order_state');
});

test('pay vs cancel race x10: exactly one wins, inventory matches the winner', async () => {
  const s = await scene({ quantity: 20 });
  for (let i = 0; i < 10; i++) {
    const o = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }]);
    const [p, c] = await Promise.all([
      payOrder(s.buyer.token, o.body.order.id),
      api('POST', `/orders/${o.body.order.id}/cancel`, { token: s.buyer.token }),
    ]);
    const wins = [p.status === 200, c.status === 200].filter(Boolean).length;
    assert.equal(wins, 1, `pay ${p.status} cancel ${c.status}`);
    assert.equal([p, c].find((r) => r.status !== 200)!.status, 409);
    const g = await api('GET', `/orders/${o.body.order.id}`, { token: s.buyer.token });
    assert.equal(g.body.order.status, p.status === 200 ? 'paid' : 'cancelled');
    assert.equal(g.body.tickets.length, p.status === 200 ? 1 : 0);
  }
  const paidCount = (await listAll('/me/orders', s.buyer.token)).filter((o) => o.status === 'paid').length;
  assert.equal(await remaining(s.event.id, s.tt.id), 20 - paidCount);
});

// ---------- visibility and permissions ----------

test('order view/pay/cancel permission matrix, precedence 401 > 404 > 403 > 400 > 409', async () => {
  const s = await scene();
  const o = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }]);
  const id = o.body.order.id;
  const stranger = await register();
  const otherTenant = await setupTenant();
  // GET
  expectError(await api('GET', `/orders/${id}`), 401, 'unauthenticated');
  expectStatus(await api('GET', `/orders/${id}`, { token: s.buyer.token }), 200);
  expectStatus(await api('GET', `/orders/${id}`, { token: s.owner.token }), 200);
  expectStatus(await api('GET', `/orders/${id}`, { token: s.staff.token }), 200);
  expectError(await api('GET', `/orders/${id}`, { token: stranger.token }), 404, 'not_found');
  expectError(await api('GET', `/orders/${id}`, { token: otherTenant.owner.token }), 404, 'not_found');
  expectError(await api('GET', `/orders/nope`, { token: s.buyer.token }), 404, 'not_found');
  // pay / cancel
  expectError(await api('POST', `/orders/${id}/pay`, { body: { card_number: CARD_OK } }), 401, 'unauthenticated');
  expectError(await payOrder(s.owner.token, id), 403, 'forbidden');
  expectError(await payOrder(s.staff.token, id), 403, 'forbidden');
  expectError(await payOrder(stranger.token, id), 404, 'not_found');
  expectError(await payOrder(otherTenant.owner.token, id), 404, 'not_found');
  expectError(await payOrder(s.owner.token, id, 'garbage'), 403, 'forbidden'); // 403 before 400
  expectError(await payOrder(stranger.token, id, 'garbage'), 404, 'not_found'); // 404 before 400
  expectError(await api('POST', `/orders/${id}/cancel`, { token: s.owner.token }), 403, 'forbidden');
  expectError(await api('POST', `/orders/${id}/cancel`, { token: s.staff.token }), 403, 'forbidden');
  expectError(await api('POST', `/orders/${id}/cancel`, { token: stranger.token }), 404, 'not_found');
  expectError(await payOrder(s.buyer.token, 'nope'), 404, 'not_found');
  // the order is untouched by all the refused attempts
  const g = await api('GET', `/orders/${id}`, { token: s.buyer.token });
  assert.equal(g.body.order.status, 'pending');
  // an org member who is not the buyer cannot pay even a paid order: still 403 before 409
  expectStatus(await payOrder(s.buyer.token, id), 200);
  expectError(await payOrder(s.owner.token, id), 403, 'forbidden');
});

test('an org member can buy and pay their own order in their own org', async () => {
  const s = await scene();
  const o = await buyTicket(s.staff.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }]);
  expectStatus(o, 201);
  expectStatus(await payOrder(s.staff.token, o.body.order.id), 200);
  expectError(await payOrder(s.owner.token, o.body.order.id), 403, 'forbidden');
});

// ---------- lists ----------

test('GET /me/orders: own orders only, oldest first, pagination contract', async () => {
  const s = await scene({ quantity: 20 });
  const other = await register();
  await buyTicket(other.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }]);
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }]);
    ids.push(r.body.order.id);
  }
  expectError(await api('GET', '/me/orders'), 401, 'unauthenticated');
  const p1 = await api('GET', '/me/orders?limit=2', { token: s.buyer.token });
  expectStatus(p1, 200);
  assert.equal(p1.body.items.length, 2);
  assert.equal(typeof p1.body.next_cursor, 'string');
  const p2 = await api('GET', `/me/orders?limit=2&cursor=${encodeURIComponent(p1.body.next_cursor)}`, { token: s.buyer.token });
  assert.equal(p2.body.items.length, 1);
  assert.equal(p2.body.next_cursor, null);
  assert.deepEqual([...p1.body.items, ...p2.body.items].map((o: any) => o.id), ids);
  assert.equal(Object.keys(p1.body).sort().join(), 'items,next_cursor');
  for (const q of ['limit=0', 'limit=-1', 'limit=abc', 'limit=1.5', 'cursor=forged', 'cursor=']) {
    const r = await api('GET', `/me/orders?${q}`, { token: s.buyer.token });
    assert.equal(r.status, 400, `${q} -> ${r.status} ${r.text.slice(0, 120)}`);
  }
  expectStatus(await api('GET', '/me/orders?limit=100000', { token: s.buyer.token }), 200); // clamped to 100
  expectStatus(await api('GET', '/me/orders', { token: s.buyer.token }), 200);
});

test('GET /me/tickets: holder_email match, only after payment', async () => {
  const s = await scene();
  expectError(await api('GET', '/me/tickets'), 401, 'unauthenticated');
  const o = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 2 }]);
  assert.equal((await listAll('/me/tickets', s.buyer.token)).length, 0);
  expectStatus(await payOrder(s.buyer.token, o.body.order.id), 200);
  const t = await listAll('/me/tickets', s.buyer.token);
  assert.equal(t.length, 2);
  assert.ok(t.every((x) => x.holder_email === s.buyer.email && typeof x.code === 'string'));
  assert.equal((await listAll('/me/tickets', s.owner.token)).length, 0);
  expectError(await api('GET', '/me/tickets?limit=0', { token: s.buyer.token }), 400, 'validation_error');
});

test('GET /orgs/{id}/orders: owner and staff see all; attendee 404; anonymous 401', async () => {
  const s = await scene({ quantity: 10 });
  const mk = async () => (await buyTicket((await register()).token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }])).body.order.id;
  const ids = [await mk(), await mk(), await mk()];
  const seeOwner = (await listAll(`/orgs/${s.org.id}/orders`, s.owner.token)).map((o) => o.id);
  const seeStaff = (await listAll(`/orgs/${s.org.id}/orders`, s.staff.token)).map((o) => o.id);
  assert.deepEqual(seeOwner, ids);
  assert.deepEqual(seeStaff, ids);
  expectError(await api('GET', `/orgs/${s.org.id}/orders`), 401, 'unauthenticated');
  expectError(await api('GET', `/orgs/${s.org.id}/orders`, { token: s.buyer.token }), 404, 'not_found');
  expectError(await api('GET', `/orgs/${s.org.id}/orders`, { token: s.outsider.token }), 404, 'not_found');
  expectError(await api('GET', `/orgs/${s.org.id}/orders?limit=0`, { token: s.owner.token }), 400, 'validation_error');
  const other = await setupTenant();
  assert.equal((await listAll(`/orgs/${other.org.id}/orders`, other.owner.token)).length, 0, 'no cross-tenant leakage');
});

// ---------- oversell ----------

test('50 buyers race for 5 units -> exactly 5 orders, 45 sold_out, remaining 0, no 5xx', async () => {
  const s = await scene({ quantity: 5, price_cents: 100 });
  const buyers = await Promise.all(Array.from({ length: 10 }, () => register()));
  const rs = await fanOut(50, (i) => buyTicket(buyers[i % 10].token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }]));
  const h = histogram(rs);
  assert.deepEqual(h, { '201': 5, '409:sold_out': 45 }, JSON.stringify(h));
  assert.equal(await remaining(s.event.id, s.tt.id), 0);
  // freeing one lets exactly one more through
  const won = rs.map((x) => (x as PromiseFulfilledResult<any>).value).find((r) => r.status === 201)!;
  const owner = buyers.find((b) => b.user.id === won.body.order.user_id) ?? buyers[0];
  void owner;
  const cancelled = await Promise.all(buyers.map((b) => listAll('/me/orders', b.token)));
  const first = cancelled.flat().find((o: any) => o.status === 'pending')!;
  const tokenOf = buyers.find((_, i) => cancelled[i].some((o: any) => o.id === first.id))!.token;
  expectStatus(await api('POST', `/orders/${first.id}/cancel`, { token: tokenOf }), 200);
  assert.equal(await remaining(s.event.id, s.tt.id), 1);
});

test('mixed concurrent pay/cancel/buy storm keeps remaining = quantity - paid - pending', async () => {
  const s = await scene({ quantity: 12, price_cents: 100 });
  const buyers = await Promise.all(Array.from({ length: 6 }, () => register()));
  const created = (await fanOut(30, (i) => buyTicket(buyers[i % 6].token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }])))
    .map((x) => (x as PromiseFulfilledResult<any>).value).filter((r) => r.status === 201);
  assert.equal(created.length, 12);
  const tokenFor = (order: any) => buyers.find((b) => b.user.id === order.user_id)?.token;
  // pay half, cancel the other half, all at once, each twice
  await fanOut(created.length * 2, (i) => {
    const r = created[i % created.length];
    const tok = tokenFor(r.body.order) ?? buyers[0].token;
    return i % 2 === 0 && (i >> 1) % 2 === 0
      ? payOrder(tok, r.body.order.id)
      : api('POST', `/orders/${r.body.order.id}/cancel`, { token: tok });
  });
  const all = (await Promise.all(buyers.map((b) => listAll('/me/orders', b.token)))).flat();
  const paid = all.filter((o: any) => o.status === 'paid').length;
  const pending = all.filter((o: any) => o.status === 'pending').length;
  assert.equal(await remaining(s.event.id, s.tt.id), 12 - paid - pending);
  assert.ok(all.every((o: any) => ['paid', 'cancelled', 'pending'].includes(o.status)));
});

// ---------- expiry (database-clock boundary via psql) ----------

test('expiry: pay and cancel on an overdue order -> 409 invalid_order_state even if it still shows pending', async () => {
  const s = await scene({ quantity: 4 });
  const a = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 2 }]);
  const b = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 2 }]);
  psql(`update orders set expires_at = clock_timestamp() - interval '1 second' where id in ('${a.body.order.id}','${b.body.order.id}')`);
  // immediately, without waiting for any sweep
  expectError(await payOrder(s.buyer.token, a.body.order.id), 409, 'invalid_order_state');
  expectError(await api('POST', `/orders/${b.body.order.id}/cancel`, { token: s.buyer.token }), 409, 'invalid_order_state');
  const ga = await api('GET', `/orders/${a.body.order.id}`, { token: s.buyer.token });
  assert.equal(ga.body.order.status, 'expired');
  const gb = await api('GET', `/orders/${b.body.order.id}`, { token: s.buyer.token });
  assert.equal(gb.body.order.status, 'expired');
  assert.equal(await remaining(s.event.id, s.tt.id), 4, 'inventory released');
  expectStatus(await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 4 }]), 201);
});

test('expiry boundary: pay racing a 300 ms hold never returns 200 after expiry', async () => {
  const s = await scene({ quantity: 40 });
  for (let i = 0; i < 8; i++) {
    const o = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }]);
    psql(`update orders set expires_at = clock_timestamp() + interval '300 ms' where id = '${o.body.order.id}'`);
    await sleep(250 + i * 15);
    const r = await payOrder(s.buyer.token, o.body.order.id);
    await sleep(400);
    const after = Date.now();
    void after;
    const g = await api('GET', `/orders/${o.body.order.id}`, { token: s.buyer.token });
    if (r.status === 200) {
      assert.equal(g.body.order.status, 'paid');
      assert.equal(g.body.tickets.length, 1);
    } else {
      expectError(r, 409, 'invalid_order_state');
      assert.equal(g.body.order.status, 'expired');
    }
  }
  const mine = await listAll('/me/orders', s.buyer.token);
  const live = mine.filter((o: any) => o.status === 'paid').length;
  assert.equal(await remaining(s.event.id, s.tt.id), 40 - live);
});

// ---------- malformed input ----------

test('malformed pay/cancel/create bodies never 5xx', async () => {
  const s = await scene();
  const o = await buyTicket(s.buyer.token, s.event.id, [{ ticket_type_id: s.tt.id, quantity: 1 }]);
  const bodies: [string, string?][] = [['{"card_number":', 'application/json'], ['[]', 'application/json'], ['null', 'application/json'], ['"x"', 'application/json'], ['card_number=1', 'text/plain']];
  for (const [raw, ct] of bodies) {
    const r = await api('POST', `/orders/${o.body.order.id}/pay`, { token: s.buyer.token, raw, contentType: ct });
    assert.ok(r.status >= 400 && r.status < 500, `${raw} -> ${r.status} ${r.text.slice(0, 100)}`);
    assert.ok(r.body?.error?.code, r.text);
  }
  const big = await api('POST', `/events/${s.event.id}/orders`, {
    token: s.buyer.token, idem: `k-${uniq()}`,
    body: { items: [{ ticket_type_id: s.tt.id, quantity: 1 }], junk: 'x'.repeat(200_000) },
  });
  assert.ok(big.status >= 200 && big.status < 500, `${big.status}`);
  const uni = await api('POST', `/events/${s.event.id}/orders`, {
    token: s.buyer.token, headers: { 'idempotency-key': 'k-éé' }, body: { items: [{ ticket_type_id: s.tt.id, quantity: 1 }] },
  }).catch((e) => ({ status: -1, text: String(e) }));
  assert.ok(uni.status === 400 || uni.status === -1, `non-ASCII key accepted: ${uni.status}`);
});
