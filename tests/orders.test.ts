// Step 04 black-box rows: order creation, validation, idempotency. Every test uses a fresh tenant.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, buyTicket, createEvent, createTicketType, expectError, expectStatus, payOrder, psql, publishedEvent,
  register, setupTenant, uniq, HOLD_SECONDS, type Res,
} from './helpers.ts';

const items = (...xs: [string, number][]) => xs.map(([ticket_type_id, quantity]) => ({ ticket_type_id, quantity }));
const remaining = async (eventId: string, ttId: string): Promise<number> => {
  const r = await api('GET', `/events/${eventId}`);
  expectStatus(r, 200);
  return r.body.ticket_types.find((t: any) => t.id === ttId).remaining;
};
const rawOrder = (token: string | undefined, eventId: string, o: { idem?: string; raw?: string; contentType?: string; headers?: Record<string, string> }) =>
  api('POST', `/events/${eventId}/orders`, { token, idem: o.idem, raw: o.raw, contentType: o.contentType ?? 'application/json', headers: o.headers });
const patchTT = (t: Awaited<ReturnType<typeof setupTenant>>, eventId: string, ttId: string, body: unknown) =>
  api('PATCH', `/orgs/${t.org.id}/events/${eventId}/ticket-types/${ttId}`, { token: t.owner.token, body });

async function fixture(tt: Record<string, unknown> = {}, ev: Record<string, unknown> = {}) {
  const t = await setupTenant();
  const { event, tt: ticketType } = await publishedEvent(t.owner.token, t.org.id, tt, ev);
  const buyer = await register({ name: 'Buyer' });
  return { t, event, tt: ticketType, buyer };
}

test('T04-01/02/26/28 create paid order: shape, totals, hold, ids, no tickets yet', async () => {
  const { event, tt, buyer } = await fixture({ price_cents: 1250, quantity: 10 });
  const t0 = Date.now();
  const r = await buyTicket(buyer.token, event.id, items([tt.id, 2]));
  expectStatus(r, 201);
  const { order, tickets } = r.body;
  assert.deepEqual(tickets, []);
  assert.equal(order.status, 'pending');
  assert.equal(order.total_cents, 2500);
  assert.equal(order.user_id, buyer.user.id);
  assert.equal(order.event_id, event.id);
  assert.equal(order.card_last4, null);
  assert.equal(order.paid_at, null);
  assert.deepEqual(order.items, [{ ticket_type_id: tt.id, quantity: 2, unit_price_cents: 1250 }]);
  assert.match(order.expires_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
  const delta = Date.parse(order.expires_at) - t0;
  assert.ok(Math.abs(delta - HOLD_SECONDS * 1000) < 2500 + 1000, `expires_at off by ${delta - HOLD_SECONDS * 1000} ms`);
  assert.match(order.created_at, /Z$/);
  assert.match(order.id, /^ord_[0-9a-f]{32}$/, 'order id format');
  assert.equal(await remaining(event.id, tt.id), 8);
  const g = await api('GET', `/orders/${order.id}`, { token: buyer.token });
  expectStatus(g, 200);
  assert.equal(g.body.order.expires_at, order.expires_at);
  assert.deepEqual(g.body.tickets, []);
  const o2 = await buyTicket(buyer.token, event.id, items([tt.id, 1]));
  assert.notEqual(o2.body.order.id, order.id);
});

test('T04-26 tickets default holder_email to buyer and appear only after payment', async () => {
  const { event, tt, buyer } = await fixture();
  const r = await buyTicket(buyer.token, event.id, items([tt.id, 3]));
  assert.deepEqual(r.body.tickets, []);
  const p = await payOrder(buyer.token, r.body.order.id);
  expectStatus(p, 200);
  assert.equal(p.body.tickets.length, 3);
  for (const k of p.body.tickets) {
    assert.equal(k.holder_email, buyer.email);
    assert.equal(k.order_id, r.body.order.id);
    assert.equal(k.event_id, event.id);
    assert.equal(k.ticket_type_id, tt.id);
  }
});

test('T04-03/50 free ticket type: created paid with tickets and no ledger row', async () => {
  const { event, tt, buyer } = await fixture({ price_cents: 0, quantity: 10 });
  const r = await buyTicket(buyer.token, event.id, items([tt.id, 3]));
  expectStatus(r, 201);
  assert.equal(r.body.order.status, 'paid');
  assert.equal(r.body.order.total_cents, 0);
  assert.equal(r.body.order.card_last4, null);
  assert.ok(r.body.order.paid_at);
  assert.equal(r.body.tickets.length, 3);
  assert.ok(r.body.tickets.every((k: any) => k.status === 'valid' && k.holder_email === buyer.email));
  assert.equal(await remaining(event.id, tt.id), 7);
  assert.equal(psql(`select count(*) from ledger where order_id='${r.body.order.id}'`), '0');
  assert.equal(psql(`select sold||','||held from ticket_types where id='${tt.id}'`), '3,0');
});

test('T04-04 mixed free and paid lines: pending, total is the paid line, both lines held', async () => {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const free = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'Free', price_cents: 0, quantity: 10 });
  const paid = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'Paid', price_cents: 700, quantity: 10 });
  expectStatus(await api('POST', `/orgs/${t.org.id}/events/${event.id}/publish`, { token: t.owner.token }), 200);
  const buyer = await register();
  const r = await buyTicket(buyer.token, event.id, items([free.id, 2], [paid.id, 3]));
  expectStatus(r, 201);
  assert.equal(r.body.order.status, 'pending');
  assert.equal(r.body.order.total_cents, 2100);
  assert.equal(await remaining(event.id, free.id), 8);
  assert.equal(await remaining(event.id, paid.id), 7);
});

test('T04-05/06 draft, cancelled, unknown and malformed event ids all 404 with one body', async () => {
  const t = await setupTenant();
  const buyer = await register();
  const draft = await createEvent(t.owner.token, t.org.id);
  const dtt = await createTicketType(t.owner.token, t.org.id, draft.id);
  const { event: cancelled, tt: ctt } = await publishedEvent(t.owner.token, t.org.id);
  expectStatus(await api('POST', `/orgs/${t.org.id}/events/${cancelled.id}/cancel`, { token: t.owner.token }), 200);
  const body = items([dtt.id, 1]);
  const bodies = new Set<string>();
  for (const [id, token] of [
    [draft.id, buyer.token], [cancelled.id, buyer.token], ['evt_' + '0'.repeat(32), buyer.token], ['x', buyer.token],
    ['y'.repeat(200), buyer.token], [draft.id, t.owner.token], [draft.id, t.staff.token],
  ] as const) {
    const r = await buyTicket(token, id, id === cancelled.id ? items([ctt.id, 1]) : body);
    expectError(r, 404, 'not_found');
    bodies.add(JSON.stringify(r.body));
  }
  assert.equal(bodies.size, 1, 'identical 404 bodies');
});

test('T04-07 auth outranks 404, 400 and key problems', async () => {
  const { event, tt, buyer } = await fixture();
  const out = await register();
  expectStatus(await api('POST', '/auth/logout', { token: out.token }), 204);
  const good = JSON.stringify({ items: items([tt.id, 1]) });
  const cases: [string, Record<string, string>, string, string | undefined, string][] = [
    ['no token', {}, good, 'k-' + uniq(), event.id],
    ['bad token', { authorization: 'Bearer nope' }, good, 'k-' + uniq(), event.id],
    ['Basic', { authorization: 'Basic abc' }, good, 'k-' + uniq(), event.id],
    ['empty Bearer', { authorization: 'Bearer ' }, good, 'k-' + uniq(), event.id],
    ['logged out', { authorization: `Bearer ${out.token}` }, good, 'k-' + uniq(), event.id],
    ['bad json', {}, '{', 'k-' + uniq(), event.id],
    ['no key', {}, good, undefined, event.id],
    ['unknown event', {}, good, 'k-' + uniq(), 'evt_' + '1'.repeat(32)],
  ];
  for (const [name, headers, raw, idem, id] of cases) {
    const r = await rawOrder(undefined, id, { idem, raw, headers });
    expectError(r, 401, 'unauthenticated');
    assert.ok(name);
  }
  assert.ok(buyer);
});

test('T04-08 foreign, unknown and malformed ticket types: one 400 message', async () => {
  const { t, event, tt, buyer } = await fixture();
  const sibling = await createEvent(t.owner.token, t.org.id);
  const sibTT = await createTicketType(t.owner.token, t.org.id, sibling.id);
  const t2 = await setupTenant();
  const other = await publishedEvent(t2.owner.token, t2.org.id);
  const msgs = new Set<string>();
  for (const id of [sibTT.id, other.tt.id, 'ttp_' + '0'.repeat(32), 'x']) {
    const r = await buyTicket(buyer.token, event.id, items([id, 1]));
    expectError(r, 400, 'validation_error');
    msgs.add(r.body.error.message);
  }
  assert.equal(msgs.size, 1, 'one message for all four');
  assert.ok(tt);
});

test('T04-09/10 max_per_order: merged lines, boundaries, default 10', async () => {
  const { event, tt, buyer } = await fixture({ max_per_order: 4, quantity: 100 });
  expectError(await buyTicket(buyer.token, event.id, items([tt.id, 2], [tt.id, 3])), 400, 'max_per_order_exceeded');
  expectError(await buyTicket(buyer.token, event.id, items([tt.id, 5])), 400, 'max_per_order_exceeded');
  expectStatus(await buyTicket(buyer.token, event.id, items([tt.id, 4])), 201);
  const d = await fixture({ quantity: 100 });
  expectStatus(await buyTicket(d.buyer.token, d.event.id, items([d.tt.id, 10])), 201);
  expectError(await buyTicket(d.buyer.token, d.event.id, items([d.tt.id, 11])), 400, 'max_per_order_exceeded');
  assert.equal(await remaining(d.event.id, d.tt.id), 90);
});

test('T04-11/13 400 outranks 409; sales_closed outranks sold_out', async () => {
  const soldOut = await fixture({ quantity: 2, max_per_order: 2 });
  expectStatus(await buyTicket(soldOut.buyer.token, soldOut.event.id, items([soldOut.tt.id, 2])), 201);
  const b2 = await register();
  expectError(await buyTicket(b2.token, soldOut.event.id, items([soldOut.tt.id, 3])), 400, 'max_per_order_exceeded');
  expectError(await buyTicket(b2.token, soldOut.event.id, items([soldOut.tt.id, 1])), 409, 'sold_out');

  const closed = await fixture({ quantity: 5, max_per_order: 2, sales_end: '2020-01-01T00:00:00Z' });
  expectError(await buyTicket(closed.buyer.token, closed.event.id, items([closed.tt.id, 3])), 400, 'max_per_order_exceeded');
  expectError(await buyTicket(closed.buyer.token, closed.event.id, items([closed.tt.id, 1])), 409, 'sales_closed');

  const both = await fixture({ quantity: 1 });
  const t = both.t;
  expectStatus(await buyTicket(both.buyer.token, both.event.id, items([both.tt.id, 1])), 201);
  expectStatus(await patchTT(t, both.event.id, both.tt.id, { sales_end: '2020-01-01T00:00:00Z' }), 200);
  expectError(await buyTicket(b2.token, both.event.id, items([both.tt.id, 1])), 409, 'sales_closed');
});

test('T04-12/14 sales window and event start close sales', async () => {
  const early = await fixture({ sales_start: '2099-01-01T00:00:00Z' });
  expectError(await buyTicket(early.buyer.token, early.event.id, items([early.tt.id, 1])), 409, 'sales_closed');
  const late = await fixture({ sales_end: '2020-01-01T00:00:00Z' });
  expectError(await buyTicket(late.buyer.token, late.event.id, items([late.tt.id, 1])), 409, 'sales_closed');
  const started = await fixture({}, { starts_at_local: '2020-01-01T10:00', ends_at_local: '2020-01-01T12:00' });
  expectError(await buyTicket(started.buyer.token, started.event.id, items([started.tt.id, 1])), 409, 'sales_closed');
  // sales_end in the future but after the (past) event start: still closed
  const afterStart = await fixture({ sales_end: '2099-01-01T00:00:00Z' }, { starts_at_local: '2020-01-01T10:00', ends_at_local: '2020-01-01T12:00' });
  expectError(await buyTicket(afterStart.buyer.token, afterStart.event.id, items([afterStart.tt.id, 1])), 409, 'sales_closed');
  const open = await fixture({ sales_start: '2020-01-01T00:00:00Z', sales_end: '2099-01-01T00:00:00Z' });
  expectStatus(await buyTicket(open.buyer.token, open.event.id, items([open.tt.id, 1])), 201);
});

test('T04-16/17/18 sold_out is all-or-nothing', async () => {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const a = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'A', quantity: 5 });
  const b = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'B', quantity: 2 });
  expectStatus(await api('POST', `/orgs/${t.org.id}/events/${event.id}/publish`, { token: t.owner.token }), 200);
  const buyer = await register();
  expectError(await buyTicket(buyer.token, event.id, items([b.id, 3])), 409, 'sold_out');
  expectError(await buyTicket(buyer.token, event.id, items([a.id, 2], [b.id, 3])), 409, 'sold_out');
  assert.equal(await remaining(event.id, a.id), 5, 'fillable line untouched');
  assert.equal(await remaining(event.id, b.id), 2);
  assert.equal(psql(`select count(*) from orders where event_id='${event.id}'`), '0');
  expectStatus(await buyTicket(buyer.token, event.id, items([b.id, 2])), 201);
  assert.equal(await remaining(event.id, b.id), 0);
  expectError(await buyTicket(buyer.token, event.id, items([b.id, 1])), 409, 'sold_out');
});

test('T04-19 body validation matrix', async () => {
  const { event, tt, buyer } = await fixture({ quantity: 5000, max_per_order: 1000 });
  const line = (o: Record<string, unknown>) => ({ items: [{ ticket_type_id: tt.id, quantity: 1, ...o }] });
  const bodies: [string, unknown][] = [
    ['items missing', {}], ['items null', { items: null }], ['items []', { items: [] }], ['items object', { items: {} }],
    ['items string', { items: 'x' }], ['51 lines', { items: Array.from({ length: 51 }, () => ({ ticket_type_id: tt.id, quantity: 1 })) }],
    ['line not object', { items: ['x'] }], ['line null', { items: [null] }],
    ['no ttid', { items: [{ quantity: 1 }] }], ['ttid number', line({ ticket_type_id: 5 })], ['ttid null', line({ ticket_type_id: null })],
    ['ttid NUL', line({ ticket_type_id: 'a\u0000b' })],
    ['qty 0', line({ quantity: 0 })], ['qty -1', line({ quantity: -1 })], ['qty 1.5', line({ quantity: 1.5 })],
    ['qty "2"', line({ quantity: '2' })], ['qty null', line({ quantity: null })], ['qty true', line({ quantity: true })],
    ['qty missing', { items: [{ ticket_type_id: tt.id }] }],
    ['body null', null], ['body []', []], ['body string', 'x'],
  ];
  for (const [name, b] of bodies) {
    const r = await rawOrder(buyer.token, event.id, { idem: 'k-' + uniq(), raw: JSON.stringify(b) });
    expectError(r, 400, 'validation_error');
    assert.ok(name);
  }
  // Over the type's limit is the specific code, not a generic 400 (spec: max_per_order_exceeded).
  expectError(await rawOrder(buyer.token, event.id, { idem: 'k-' + uniq(), raw: JSON.stringify(line({ quantity: 1001 })) }), 400, 'max_per_order_exceeded');
  expectError(await rawOrder(buyer.token, event.id, { idem: 'k-' + uniq(), raw: JSON.stringify(line({ quantity: 2 ** 40 })) }), 400, 'max_per_order_exceeded');
  // 1e309 is not valid-as-number in JSON.stringify output, send literally
  const huge = await rawOrder(buyer.token, event.id, { idem: 'k-' + uniq(), raw: `{"items":[{"ticket_type_id":"${tt.id}","quantity":1e309}]}` });
  assert.equal(huge.status, 400, huge.text);
  const fifty = await buyTicket(buyer.token, event.id, Array.from({ length: 50 }, () => ({ ticket_type_id: tt.id, quantity: 1 })));
  expectStatus(fifty, 201); // 50 lines is the allowed maximum, merged qty 50 <= max_per_order 1000
  assert.equal(fifty.body.order.items.reduce((s: number, i: any) => s + i.quantity, 0), 50);
});

test('T04-20/24 junk payloads never 5xx', async () => {
  const { event, tt, buyer } = await fixture();
  const k = () => 'k-' + uniq();
  expectError(await rawOrder(buyer.token, event.id, { idem: k(), raw: '{' }), 400, 'validation_error');
  const ct = await rawOrder(buyer.token, event.id, { idem: k(), raw: '{}', contentType: 'text/plain' });
  assert.ok(ct.status === 400 || ct.status === 415, `content-type: ${ct.status}`);
  assert.equal(ct.body?.error?.code && typeof ct.body.error.code, 'string');
  const big = await rawOrder(buyer.token, event.id, { idem: k(), raw: JSON.stringify({ items: [], pad: 'a'.repeat(2 * 1024 * 1024) }) });
  assert.equal(big.status, 413);
  assert.equal(big.body.error.code, 'payload_too_large');
  const deep = await rawOrder(buyer.token, event.id, { idem: k(), raw: '['.repeat(40) + ']'.repeat(40) });
  expectError(deep, 400, 'validation_error');
  for (const id of ['😀', '票', 'אבג', tt.id + '😀']) {
    const r = await buyTicket(buyer.token, event.id, items([id, 1]));
    expectError(r, 400, 'validation_error');
  }
});

test('T04-21 extra body fields are ignored', async () => {
  const { event, tt, buyer } = await fixture({ price_cents: 500 });
  const r = await api('POST', `/events/${event.id}/orders`, {
    token: buyer.token, idem: 'k-' + uniq(),
    body: { items: items([tt.id, 2]), total_cents: 1, status: 'paid', user_id: 'usr_x', price_cents: 0, expires_at: '2099-01-01T00:00:00Z' },
  });
  expectStatus(r, 201);
  assert.equal(r.body.order.total_cents, 1000);
  assert.equal(r.body.order.status, 'pending');
  assert.equal(r.body.order.user_id, buyer.user.id);
  assert.ok(Date.parse(r.body.order.expires_at) < Date.now() + 24 * 3600_000);
  assert.deepEqual(r.body.tickets, []);
});

test('T04-22 maximum total is an exact integer', async () => {
  const { event, tt, buyer } = await fixture({ price_cents: 100_000_000, quantity: 2000, max_per_order: 1000 });
  const r = await buyTicket(buyer.token, event.id, items([tt.id, 1000]));
  expectStatus(r, 201);
  assert.equal(r.body.order.total_cents, 100_000_000_000);
  assert.ok(Number.isSafeInteger(r.body.order.total_cents));
});

test('T04-23 price edits after ordering do not change the order', async () => {
  const { t, event, tt, buyer } = await fixture({ price_cents: 1000 });
  const r = await buyTicket(buyer.token, event.id, items([tt.id, 2]));
  expectStatus(await patchTT(t, event.id, tt.id, { price_cents: 99 }), 200);
  const g = await api('GET', `/orders/${r.body.order.id}`, { token: buyer.token });
  assert.equal(g.body.order.total_cents, 2000);
  assert.equal(g.body.order.items[0].unit_price_cents, 1000);
  const p = await payOrder(buyer.token, r.body.order.id);
  expectStatus(p, 200);
  assert.equal(p.body.order.total_cents, 2000);
});

test('T04-27 Idempotency-Key matrix', async () => {
  const { event, tt, buyer } = await fixture({ quantity: 100 });
  const body = { items: items([tt.id, 1]) };
  const send = (key: string | undefined) => api('POST', `/events/${event.id}/orders`, { token: buyer.token, idem: key, body });
  expectError(await send(undefined), 400, 'validation_error');
  for (const bad of ['', 'k'.repeat(256), 'a\tb', 'é', 'a\u007fb', 'a\nb']) {
    // invalid header values may be refused client-side by fetch: only server-side responses count
    let r: Res | undefined;
    try { r = await send(bad); } catch { continue; }
    expectError(r, 400, 'validation_error');
  }
  expectStatus(await send('k'.repeat(255)), 201);
  expectStatus(await send('a b ~!@#$%^&*()_+-=[]{}|;:,.<>?/'), 201);
  expectStatus(await send("'; DROP TABLE orders;--"), 201);
  assert.ok(Number(psql('select count(*) from orders')) >= 3, 'orders table intact');
});

test('T04-29/30/31 same key replays the original 201 snapshot', async () => {
  const { event, tt, buyer } = await fixture({ price_cents: 300, quantity: 10 });
  const b = { items: items([tt.id, 2]) };
  const send = (key: string, body: unknown = b) => api('POST', `/events/${event.id}/orders`, { token: buyer.token, idem: key, body });
  const key = 'k-' + uniq();
  const r1 = await send(key);
  const r2 = await send(key);
  expectStatus(r1, 201);
  expectStatus(r2, 201);
  assert.equal(r2.text, r1.text, 'byte-identical replay');
  assert.equal(await remaining(event.id, tt.id), 8, 'held once');
  // after pay: still the pending snapshot
  expectStatus(await payOrder(buyer.token, r1.body.order.id), 200);
  const r3 = await send(key);
  assert.equal(r3.status, 201);
  assert.equal(r3.text, r1.text);
  assert.equal(r3.body.order.status, 'pending');
  assert.equal(await remaining(event.id, tt.id), 8);
  // after cancel
  const k2 = 'k-' + uniq();
  const c1 = await send(k2, { items: items([tt.id, 1]) });
  expectStatus(await api('POST', `/orders/${c1.body.order.id}/cancel`, { token: buyer.token }), 200);
  const c2 = await send(k2, { items: items([tt.id, 1]) });
  assert.equal(c2.status, 201);
  assert.equal(c2.text, c1.text);
  assert.equal(c2.body.order.status, 'pending');
  assert.equal(await remaining(event.id, tt.id), 8, 'replay of cancelled order does not hold again');
  // free order replay
  const free = await fixture({ price_cents: 0 });
  const fk = 'k-' + uniq();
  const f1 = await buyTicket(free.buyer.token, free.event.id, items([free.tt.id, 2]), fk);
  const f2 = await buyTicket(free.buyer.token, free.event.id, items([free.tt.id, 2]), fk);
  assert.equal(f2.status, 201);
  assert.equal(f2.text, f1.text);
  assert.equal(f1.body.order.status, 'paid');
  assert.equal(psql(`select count(*) from orders where user_id='${free.buyer.user.id}'`), '1');
});

test('T04-32 line order and splitting do not change the body', async () => {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const A = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'A', quantity: 20 });
  const B = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'B', quantity: 20 });
  expectStatus(await api('POST', `/orgs/${t.org.id}/events/${event.id}/publish`, { token: t.owner.token }), 200);
  const buyer = await register();
  const key = 'k-' + uniq();
  const r1 = await buyTicket(buyer.token, event.id, items([A.id, 1], [B.id, 2]), key);
  const r2 = await buyTicket(buyer.token, event.id, items([B.id, 2], [A.id, 1]), key);
  const r3 = await buyTicket(buyer.token, event.id, items([A.id, 1], [B.id, 1], [B.id, 1]), key);
  expectStatus(r1, 201);
  for (const r of [r2, r3]) { assert.equal(r.status, 201); assert.equal(r.text, r1.text); }
  assert.equal(psql(`select count(*) from orders where user_id='${buyer.user.id}'`), '1');
  assert.equal(await remaining(event.id, A.id), 19);
  assert.equal(await remaining(event.id, B.id), 18);
});

test('T04-33 same key with a different body or event is idempotency_conflict', async () => {
  const t = await setupTenant();
  const e1 = await publishedEvent(t.owner.token, t.org.id, { quantity: 20 });
  const e2Event = await createEvent(t.owner.token, t.org.id);
  const e2tt = await createTicketType(t.owner.token, t.org.id, e2Event.id, { quantity: 20 });
  expectStatus(await api('POST', `/orgs/${t.org.id}/events/${e2Event.id}/publish`, { token: t.owner.token }), 200);
  const e1b = await createTicketType(t.owner.token, t.org.id, e1.event.id, { name: 'Other', quantity: 20 }).catch(() => null);
  const buyer = await register();
  const key = 'k-' + uniq();
  const r1 = await buyTicket(buyer.token, e1.event.id, items([e1.tt.id, 2]), key);
  expectStatus(r1, 201);
  expectError(await buyTicket(buyer.token, e1.event.id, items([e1.tt.id, 3]), key), 409, 'idempotency_conflict');
  expectError(await buyTicket(buyer.token, e2Event.id, items([e2tt.id, 2]), key), 409, 'idempotency_conflict');
  if (e1b) expectError(await buyTicket(buyer.token, e1.event.id, items([e1b.id, 2]), key), 409, 'idempotency_conflict');
  const g = await api('GET', `/orders/${r1.body.order.id}`, { token: buyer.token });
  assert.equal(g.body.order.status, 'pending');
  assert.equal(psql(`select count(*) from orders where user_id='${buyer.user.id}'`), '1');
  const again = await buyTicket(buyer.token, e1.event.id, items([e1.tt.id, 2]), key);
  assert.equal(again.text, r1.text);
});

test('T04-34 keys are per user', async () => {
  const { event, tt, buyer } = await fixture({ quantity: 10 });
  const other = await register();
  const key = 'shared-' + uniq();
  const a = await buyTicket(buyer.token, event.id, items([tt.id, 1]), key);
  const b = await buyTicket(other.token, event.id, items([tt.id, 1]), key);
  expectStatus(a, 201);
  expectStatus(b, 201);
  assert.notEqual(a.body.order.id, b.body.order.id);
  assert.equal(b.body.order.user_id, other.user.id);
});

test('T04-35/36 a failed request does not consume its key', async () => {
  const { event, tt, buyer } = await fixture({ quantity: 2, max_per_order: 2 });
  const filler = await register();
  const hold = await buyTicket(filler.token, event.id, items([tt.id, 2]));
  expectStatus(hold, 201);
  const key = 'k-' + uniq();
  expectError(await buyTicket(buyer.token, event.id, items([tt.id, 1]), key), 409, 'sold_out');
  expectStatus(await api('POST', `/orders/${hold.body.order.id}/cancel`, { token: filler.token }), 200);
  const retry = await buyTicket(buyer.token, event.id, items([tt.id, 1]), key);
  expectStatus(retry, 201);
  // 400 then corrected body, same key
  const k2 = 'k-' + uniq();
  expectError(await buyTicket(buyer.token, event.id, items([tt.id, 3]), k2), 400, 'max_per_order_exceeded');
  expectStatus(await buyTicket(buyer.token, event.id, items([tt.id, 1]), k2), 201);
  // malformed body then valid body
  const k3 = 'k-' + uniq();
  expectError(await buyTicket(buyer.token, event.id, [] as any, k3), 400, 'validation_error');
  assert.equal(psql(`select count(*) from idempotency_keys where user_id='${buyer.user.id}' and key='${k3}'`), '0');
});

test('T04-37 idempotency table keyed on (user_id, scope, key) and kept', async () => {
  const { event, tt, buyer } = await fixture();
  const key = 'k-' + uniq();
  expectStatus(await buyTicket(buyer.token, event.id, items([tt.id, 1]), key), 201);
  assert.equal(psql(`select count(*) from idempotency_keys where user_id='${buyer.user.id}' and key='${key}'`), '1');
  const pk = psql(`select string_agg(a.attname, ',' order by a.attname) from pg_index i join pg_attribute a on a.attrelid=i.indrelid and a.attnum = any(i.indkey) where i.indrelid='idempotency_keys'::regclass and i.indisprimary`);
  assert.equal(pk, 'key,scope,user_id');
});
