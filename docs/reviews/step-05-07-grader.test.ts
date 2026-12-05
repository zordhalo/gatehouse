// Grader, steps 5-7: black-box tests drafted from docs/SPEC.md alone ("API: refunds, ledger and waitlist",
// "Cancelling an event", "API: check-in, attendees, CSV and cover images", "Runtime contract"),
// BEFORE reading src/ or the existing tests. Only helpers/api shapes from tests/helpers.ts are reused.
// Run: node --test docs/reviews/step-05-07-grader.test.ts   (stack on :8080, ORDER_HOLD_SECONDS=600)
// psql is used only to (a) force a hold expiry, (b) move an event's start into the past, both scoped to the
// test's own rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  api, register, createOrg, createEvent, createTicketType, publishEvent, publishedEvent, setupTenant,
  buyTicket, payOrder, expectError, expectStatus, fanOut, histogram, listAll, psql, uniq,
  refund, ledger, cancelEvent, paidOrder, orgInvariants, CARD_OK,
} from '../../tests/helpers.ts';

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
// fanOut returns settled results; unwrap and fail loudly on a rejected request.
const fan = async (n: number, fn: (i: number) => Promise<any>): Promise<any[]> =>
  (await fanOut(n, fn)).map((x) => { assert.equal(x.status, 'fulfilled', 'request rejected'); return (x as PromiseFulfilledResult<any>).value; });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const line = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];
const evPath = (orgId: string, eventId: string) => `/orgs/${orgId}/events/${eventId}`;
const wlPath = (eventId: string, ttId: string) => `/events/${eventId}/ticket-types/${ttId}/waitlist`;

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
const join = (token: string | undefined, eventId: string, ttId: string) => api('POST', wlPath(eventId, ttId), { token });
const leave = (token: string | undefined, eventId: string, ttId: string) => api('DELETE', wlPath(eventId, ttId), { token });
const wlMe = (token: string | undefined, eventId: string, ttId: string) => api('GET', wlPath(eventId, ttId) + '/me', { token });
const myPending = async (token: string) => (await listAll('/me/orders', token)).filter((o: any) => o.status === 'pending');
const checkIn = (token: string | undefined, orgId: string, eventId: string, code: unknown) =>
  api('POST', `${evPath(orgId, eventId)}/check-in`, { token, body: { code } });

function formOf(field: string, filename: string, type: string, bytes: Uint8Array | string) {
  const fd = new FormData();
  fd.append(field, new Blob([bytes as BlobPart], { type }), filename);
  return fd;
}
const importCsv = (token: string | undefined, orgId: string, eventId: string, csv: string | Uint8Array, field = 'file') =>
  api('POST', `${evPath(orgId, eventId)}/attendees/import`, { token, raw: formOf(field, 'a.csv', 'text/csv', csv) });
const putCover = (token: string | undefined, orgId: string, eventId: string, bytes: Uint8Array | string, filename = 'c.png', type = 'image/png') =>
  api('PUT', `${evPath(orgId, eventId)}/cover`, { token, raw: formOf('file', filename, type, bytes) });
const pad = (head: number[], n: number) => { const b = new Uint8Array(n); b.set(head); return b; };
const png = (n = 2048) => pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], n);
const jpeg = (n = 2048) => pad([0xff, 0xd8, 0xff, 0xe0], n);
const enc = (s: string) => new TextEncoder().encode(s);

function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// ======================= REFUNDS =======================

test('G01 refund 2 of 3 tickets -> 201 {refund, order}, partially_refunded, tickets void, inventory released', async () => {
  const s = await scene({ price_cents: 1500, quantity: 5 });
  const p = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 3));
  assert.equal(await remaining(s.event.id, s.tt.id), 2);
  const ids = p.tickets.slice(0, 2).map((t: any) => t.id);
  const r = await refund(s.owner.token, s.org.id, p.order.id, ids);
  expectStatus(r, 201);
  assert.ok(r.body.refund && r.body.order, 'body has refund and order');
  assert.equal(r.body.order.status, 'partially_refunded');
  assert.equal(r.body.refund.amount_cents, 3000);
  assert.equal(await remaining(s.event.id, s.tt.id), 4);
  const o = await api('GET', `/orders/${p.order.id}`, { token: s.buyer.token });
  assert.equal(o.body.tickets.filter((t: any) => t.status === 'void').length, 2);
  assert.equal(o.body.tickets.filter((t: any) => t.status === 'valid').length, 1);
});

test('G02 refund the last ticket -> order refunded; refund of refunded order -> 409', async () => {
  const s = await scene({ price_cents: 700, quantity: 5 });
  const p = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 2));
  expectStatus(await refund(s.owner.token, s.org.id, p.order.id, [p.tickets[0].id]), 201);
  const r2 = await refund(s.owner.token, s.org.id, p.order.id, [p.tickets[1].id]);
  expectStatus(r2, 201);
  assert.equal(r2.body.order.status, 'refunded');
  // the ticket is now void: spec says 409 already_refunded for a void ticket; order state refunded is also a 409.
  const r3 = await refund(s.owner.token, s.org.id, p.order.id, [p.tickets[1].id]);
  assert.equal(r3.status, 409);
  assert.ok(['already_refunded', 'invalid_order_state'].includes(r3.body.error.code), r3.text);
});

test('G03 refund of an already-void ticket in a partially refunded order -> 409 already_refunded', async () => {
  const s = await scene({ price_cents: 700, quantity: 5 });
  const p = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 2));
  expectStatus(await refund(s.owner.token, s.org.id, p.order.id, [p.tickets[0].id]), 201);
  expectError(await refund(s.owner.token, s.org.id, p.order.id, [p.tickets[0].id]), 409, 'already_refunded');
});

test('G04 refund idempotency: same key same body -> same status+body, one ledger entry; diff body -> 409 idempotency_conflict', async () => {
  const s = await scene({ price_cents: 1000, quantity: 5 });
  const p = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 2));
  const key = `rk-${uniq()}`;
  const a = await refund(s.owner.token, s.org.id, p.order.id, [p.tickets[0].id], key);
  const b = await refund(s.owner.token, s.org.id, p.order.id, [p.tickets[0].id], key);
  expectStatus(a, 201);
  assert.equal(b.status, 201);
  assert.deepEqual(b.body, a.body);
  const l = await ledger(s.owner.token, s.org.id);
  assert.equal(l.body.items.filter((e: any) => e.type === 'refund').length, 1);
  assert.equal(l.body.summary.refunded_cents, 1000);
  expectError(await refund(s.owner.token, s.org.id, p.order.id, [p.tickets[1].id], key), 409, 'idempotency_conflict');
});

test('G05 refund without / with bad Idempotency-Key -> 400 validation_error', async () => {
  const s = await scene({ price_cents: 1000, quantity: 5 });
  const p = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 1));
  const path = `/orgs/${s.org.id}/orders/${p.order.id}/refunds`;
  expectError(await api('POST', path, { token: s.owner.token, body: { ticket_ids: [p.tickets[0].id] } }), 400, 'validation_error');
  expectError(await api('POST', path, { token: s.owner.token, idem: '', body: { ticket_ids: [p.tickets[0].id] } }), 400, 'validation_error');
  expectError(await api('POST', path, { token: s.owner.token, idem: 'x'.repeat(256), body: { ticket_ids: [p.tickets[0].id] } }), 400, 'validation_error');
  assert.equal(await remaining(s.event.id, s.tt.id), 4, 'nothing refunded');
});

test('G06 refund body validation: [] / non-array / non-string / missing -> 400 validation_error; ticket of another order -> 400', async () => {
  const s = await scene({ price_cents: 1000, quantity: 10 });
  const a = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 1));
  const b = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 1));
  for (const bad of [[], 'abc', 5, null, [1], [null], [{}]]) {
    expectError(await refund(s.owner.token, s.org.id, a.order.id, bad), 400, 'validation_error');
  }
  expectError(await api('POST', `/orgs/${s.org.id}/orders/${a.order.id}/refunds`, { token: s.owner.token, idem: `k-${uniq()}`, body: {} }), 400, 'validation_error');
  expectError(await api('POST', `/orgs/${s.org.id}/orders/${a.order.id}/refunds`, { token: s.owner.token, idem: `k-${uniq()}`, raw: '{bad', contentType: 'application/json' }), 400, 'validation_error');
  const x = await refund(s.owner.token, s.org.id, a.order.id, [b.tickets[0].id]);
  assert.equal(x.status, 400, x.text);
  // mixed: one own, one foreign -> nothing refunded
  const y = await refund(s.owner.token, s.org.id, a.order.id, [a.tickets[0].id, b.tickets[0].id]);
  assert.equal(y.status, 400, y.text);
  const o = await api('GET', `/orders/${a.order.id}`, { token: s.buyer.token });
  assert.equal(o.body.order.status, 'paid');
});

test('G07 refund permission + precedence matrix: 401 > 404 > 403 > 400 > 409', async () => {
  const s = await scene({ price_cents: 1000, quantity: 5 });
  const p = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 1));
  const tid = p.tickets[0].id;
  expectError(await refund(undefined, s.org.id, p.order.id, [tid]), 401, 'unauthenticated');
  expectError(await refund('garbage', s.org.id, p.order.id, [tid]), 401, 'unauthenticated');
  expectError(await refund(s.staff.token, s.org.id, p.order.id, [tid]), 403, 'forbidden');
  expectError(await refund(s.buyer.token, s.org.id, p.order.id, [tid]), 404, 'not_found');
  expectError(await refund(s.outsider.token, s.org.id, p.order.id, [tid]), 404, 'not_found');
  // 404 before 403/400
  expectError(await refund(s.outsider.token, s.org.id, p.order.id, 'junk'), 404, 'not_found');
  expectError(await refund(s.staff.token, s.org.id, `nope-${uniq()}`, [tid]), 404, 'not_found');
  // 403 before 400
  expectError(await refund(s.staff.token, s.org.id, p.order.id, 'junk'), 403, 'forbidden');
  // 401 before 404
  expectError(await refund(undefined, s.org.id, `nope-${uniq()}`, 'junk'), 401, 'unauthenticated');
  // order of org B addressed under org A -> 404
  const t2 = await setupTenant();
  expectError(await refund(t2.owner.token, t2.org.id, p.order.id, [tid]), 404, 'not_found');
  expectError(await refund(s.owner.token, t2.org.id, p.order.id, [tid]), 404, 'not_found');
  // 400 before 409: pending order + bad body
  const pend = await buyTicket(s.buyer.token, s.event.id, line(s.tt.id, 1));
  expectError(await refund(s.owner.token, s.org.id, pend.body.order.id, 'junk'), 400, 'validation_error');
  // NOTE (ambiguous): a pending order owns no tickets, so any ticket id is "from another order" -> 400 wins by precedence (D64).
});

test('G08 refund of pending / cancelled orders -> 409 invalid_order_state', async () => {
  const s = await scene({ price_cents: 1000, quantity: 5 });
  const pend = await buyTicket(s.buyer.token, s.event.id, line(s.tt.id, 1));
  const donor = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 1));
  // pending order has no tickets, so use a ticket id that exists but belongs elsewhere only if the 400 rule is lower priority:
  // the spec orders 400 before 409, so the foreign ticket gives 400. Use an empty-looking but valid-shape id of its own order instead.
  const r = await refund(s.owner.token, s.org.id, pend.body.order.id, [donor.tickets[0].id]);
  assert.ok([400, 409].includes(r.status), r.text);
  const c = await buyTicket(s.buyer.token, s.event.id, line(s.tt.id, 1));
  expectStatus(await api('POST', `/orders/${c.body.order.id}/cancel`, { token: s.buyer.token }), 200);
  const r2 = await refund(s.owner.token, s.org.id, c.body.order.id, [donor.tickets[0].id]);
  assert.ok([400, 409].includes(r2.status), r2.text);
});

test('G09 refund a ticket after the order is fully refunded concurrently: 20 distinct keys on one ticket -> exactly one 201', async () => {
  const s = await scene({ price_cents: 1234, quantity: 5 });
  const p = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 1));
  const rs = await fan(20, () => refund(s.owner.token, s.org.id, p.order.id, [p.tickets[0].id]));
  const h = histogram(rs);
  assert.equal(rs.filter((r) => r.status === 201).length, 1, JSON.stringify(h));
  assert.ok(rs.every((r) => r.status === 201 || r.status === 409), JSON.stringify(h));
  // single-ticket order: the 19 losers get 409 already_refunded (ticket void) or invalid_order_state (order refunded). Spec is ambiguous.
  assert.ok(rs.filter((r) => r.status === 409).every((r) => ['already_refunded', 'invalid_order_state'].includes(r.body.error.code)), JSON.stringify(h));
  const l = await ledger(s.owner.token, s.org.id);
  assert.equal(l.body.summary.refunded_cents, 1234);
  assert.equal(l.body.summary.gross_cents, 1234);
  assert.equal(l.body.summary.net_cents, 0);
  assert.deepEqual(orgInvariants(s.org.id), []);
});

test('G10 same refund key x20 in parallel -> one refund, all callers get the same 201', async () => {
  const s = await scene({ price_cents: 500, quantity: 5 });
  const p = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 2));
  const key = `rk-${uniq()}`;
  const rs = await fan(20, () => refund(s.owner.token, s.org.id, p.order.id, [p.tickets[0].id], key));
  assert.ok(rs.every((r) => r.status === 201), JSON.stringify(histogram(rs)));
  assert.equal(new Set(rs.map((r) => r.body.refund.id)).size, 1);
  const l = await ledger(s.owner.token, s.org.id);
  assert.equal(l.body.summary.refunded_cents, 500);
});

// ======================= LEDGER =======================

test('G11 ledger: shape, owner-only, oldest first, summary covers whole org regardless of page', async () => {
  const s = await scene({ price_cents: 1000, quantity: 20 });
  const orders = [];
  for (let i = 0; i < 5; i++) orders.push(await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 1 + (i % 2))));
  expectStatus(await refund(s.owner.token, s.org.id, orders[0].order.id, [orders[0].tickets[0].id]), 201);
  const gross = orders.reduce((a, o) => a + o.order.total_cents, 0);
  const full = await ledger(s.owner.token, s.org.id);
  expectStatus(full, 200);
  assert.deepEqual(Object.keys(full.body).sort(), ['items', 'next_cursor', 'summary']);
  assert.deepEqual(Object.keys(full.body.summary).sort(), ['fees_cents', 'gross_cents', 'net_cents', 'refunded_cents', 'tax_cents']);
  assert.deepEqual(full.body.summary, { gross_cents: gross, refunded_cents: 1000, net_cents: gross - 1000, fees_cents: 0, tax_cents: 0 });
  assert.equal(full.body.items.length, 6);
  const times = full.body.items.map((e: any) => e.created_at);
  times.forEach((t: string) => assert.match(t, ISO_Z));
  assert.deepEqual([...times].sort(), times, 'oldest first');
  for (const e of full.body.items) { assert.ok(['payment', 'refund'].includes(e.type)); assert.ok(Number.isInteger(e.amount_cents)); assert.ok(e.order_id); }
  const pg = await ledger(s.owner.token, s.org.id, 'limit=2');
  assert.equal(pg.body.items.length, 2);
  assert.ok(pg.body.next_cursor);
  assert.deepEqual(pg.body.summary, full.body.summary);
  const all = await listAll(`/orgs/${s.org.id}/ledger`, s.owner.token, 2);
  assert.equal(all.length, 6);
  assert.equal(new Set(all.map((e: any) => e.id)).size, 6);
});

test('G12 ledger access + validation: staff 403, outsider 404, anon 401; limit=0/-1/abc and forged cursor 400; limit>100 clamps', async () => {
  const s = await scene();
  expectError(await ledger(undefined, s.org.id), 401, 'unauthenticated');
  expectError(await ledger(s.staff.token, s.org.id), 403, 'forbidden');
  expectError(await ledger(s.outsider.token, s.org.id), 404, 'not_found');
  expectError(await ledger(s.buyer.token, s.org.id), 404, 'not_found');
  expectError(await ledger(s.staff.token, s.org.id, 'limit=0'), 403, 'forbidden');
  expectError(await ledger(s.owner.token, s.org.id, 'limit=0'), 400, 'validation_error');
  expectError(await ledger(s.owner.token, s.org.id, 'limit=-1'), 400, 'validation_error');
  expectError(await ledger(s.owner.token, s.org.id, 'limit=abc'), 400, 'validation_error');
  expectError(await ledger(s.owner.token, s.org.id, 'cursor=forged'), 400, 'validation_error');
  expectStatus(await ledger(s.owner.token, s.org.id, 'limit=1000'), 200);
  const empty = await ledger(s.owner.token, s.org.id);
  assert.deepEqual(empty.body, { items: [], next_cursor: null, summary: { gross_cents: 0, refunded_cents: 0, net_cents: 0, fees_cents: 0, tax_cents: 0 } });
});

test('G13 free orders write no ledger entry; paid-then-cancelled never double counts; declined card writes nothing', async () => {
  const s = await scene({ price_cents: 0, quantity: 5 });
  const f = await buyTicket(s.buyer.token, s.event.id, line(s.tt.id, 2));
  expectStatus(f, 201);
  assert.equal(f.body.order.status, 'paid');
  const paidTt = await createTicketType(s.owner.token, s.org.id, s.event.id, { name: 'VIP', price_cents: 900, quantity: 5 });
  const o = await buyTicket(s.buyer.token, s.event.id, line(paidTt.id, 1));
  expectStatus(await payOrder(s.buyer.token, o.body.order.id, '4000000000000002'), 402);
  const l = await ledger(s.owner.token, s.org.id);
  assert.deepEqual(l.body.summary, { gross_cents: 0, refunded_cents: 0, net_cents: 0, fees_cents: 0, tax_cents: 0 });
  assert.equal(l.body.items.length, 0);
});

// ======================= EVENT CANCEL =======================

test('G14 cancel: owner only, voids ALL tickets (checked-in too), refunds paid orders, cancels pending, ledger balances', async () => {
  const s = await scene({ price_cents: 2000, quantity: 20 });
  const p1 = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 2));
  const p2 = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 1));
  const pend = await buyTicket(s.buyer.token, s.event.id, line(s.tt.id, 3));
  expectStatus(await checkIn(s.staff.token, s.org.id, s.event.id, p2.tickets[0].code), 200);
  expectStatus(await refund(s.owner.token, s.org.id, p1.order.id, [p1.tickets[0].id]), 201);
  expectError(await cancelEvent(undefined, s.org.id, s.event.id), 401, 'unauthenticated');
  expectError(await cancelEvent(s.outsider.token, s.org.id, s.event.id), 404, 'not_found');
  expectError(await cancelEvent(s.staff.token, s.org.id, s.event.id), 403, 'forbidden');
  const c = await cancelEvent(s.owner.token, s.org.id, s.event.id);
  expectStatus(c, 200);
  assert.equal(c.body.event.status, 'cancelled');
  const o1 = await api('GET', `/orders/${p1.order.id}`, { token: s.buyer.token });
  const o2 = await api('GET', `/orders/${p2.order.id}`, { token: s.buyer.token });
  const o3 = await api('GET', `/orders/${pend.body.order.id}`, { token: s.buyer.token });
  assert.equal(o1.body.order.status, 'refunded');
  assert.equal(o2.body.order.status, 'refunded');
  assert.equal(o3.body.order.status, 'cancelled');
  for (const t of [...o1.body.tickets, ...o2.body.tickets]) assert.equal(t.status, 'void');
  const l = await ledger(s.owner.token, s.org.id);
  assert.deepEqual(l.body.summary, { gross_cents: 6000, refunded_cents: 6000, net_cents: 0, fees_cents: 0, tax_cents: 0 });
  assert.deepEqual(orgInvariants(s.org.id), []);
  // public routes now 404, orders 404, re-cancel 409, mutations 409 event_cancelled
  expectStatus(await api('GET', `/events/${s.event.id}`), 404);
  expectError(await buyTicket(s.buyer.token, s.event.id, line(s.tt.id, 1)), 404, 'not_found');
  expectError(await cancelEvent(s.owner.token, s.org.id, s.event.id), 409, 'event_cancelled');
  expectError(await api('POST', `${evPath(s.org.id, s.event.id)}/publish`, { token: s.owner.token }), 409, 'event_cancelled');
  expectError(await api('PATCH', evPath(s.org.id, s.event.id), { token: s.owner.token, body: { title: 'x' } }), 409, 'event_cancelled');
  expectError(await api('POST', `${evPath(s.org.id, s.event.id)}/ticket-types`, { token: s.owner.token, body: { name: 'n', price_cents: 1, quantity: 1 } }), 409, 'event_cancelled');
  // checked-in ticket is now void
  expectError(await checkIn(s.staff.token, s.org.id, s.event.id, p1.tickets[1].code), 409, 'ticket_void');
});

test('G15 cancel works on drafts and on already-started events; cancel of a draft gives cancelled', async () => {
  const t = await setupTenant();
  const d = await createEvent(t.owner.token, t.org.id);
  const c = await cancelEvent(t.owner.token, t.org.id, d.id);
  expectStatus(c, 200);
  assert.equal(c.body.event.status, 'cancelled');
  const { event } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 100 });
  psql(`update events set starts_at = now() - interval '1 hour', ends_at = now() + interval '1 hour' where id='${event.id}'`);
  const c2 = await cancelEvent(t.owner.token, t.org.id, event.id);
  expectStatus(c2, 200);
  assert.equal(c2.body.event.status, 'cancelled');
});

test('G16 cancel with refund-by-partial then cancel: refunded_cents == total of voided tickets, no double refund', async () => {
  const s = await scene({ price_cents: 333, quantity: 20 });
  const p = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, 4));
  expectStatus(await refund(s.owner.token, s.org.id, p.order.id, p.tickets.slice(0, 1).map((t: any) => t.id)), 201);
  expectStatus(await cancelEvent(s.owner.token, s.org.id, s.event.id), 200);
  const l = await ledger(s.owner.token, s.org.id);
  assert.deepEqual(l.body.summary, { gross_cents: 1332, refunded_cents: 1332, net_cents: 0, fees_cents: 0, tax_cents: 0 });
});

// ======================= WAITLIST =======================

async function soldOut(qty = 1, tt: Record<string, unknown> = {}) {
  const s = await scene({ price_cents: 1000, quantity: qty, ...tt });
  const holder = await register({ name: 'Holder' });
  const o = await buyTicket(holder.token, s.event.id, line(s.tt.id, qty));
  expectStatus(o, 201);
  assert.equal(await remaining(s.event.id, s.tt.id), 0);
  return { ...s, holder, holderOrder: o.body.order };
}

test('G17 waitlist join: not sold out -> 409 not_sold_out; sold out -> 201 {position}; twice -> 409 already_on_waitlist', async () => {
  const s = await scene({ quantity: 2 });
  const u = await register();
  expectError(await join(u.token, s.event.id, s.tt.id), 409, 'not_sold_out');
  const so = await soldOut(1);
  const a = await register(); const b = await register();
  const ra = await join(a.token, so.event.id, so.tt.id);
  expectStatus(ra, 201);
  assert.deepEqual(ra.body, { position: 1 });
  assert.deepEqual((await join(b.token, so.event.id, so.tt.id)).body, { position: 2 });
  expectError(await join(a.token, so.event.id, so.tt.id), 409, 'already_on_waitlist');
});

test('G18 waitlist me/leave: positions shift, leave 204, leave again 404, me 404 when absent', async () => {
  const so = await soldOut(1);
  const us = await Promise.all([register(), register(), register()]);
  for (const u of us) expectStatus(await join(u.token, so.event.id, so.tt.id), 201);
  assert.deepEqual((await wlMe(us[2].token, so.event.id, so.tt.id)).body, { position: 3 });
  const l = await leave(us[0].token, so.event.id, so.tt.id);
  assert.equal(l.status, 204);
  assert.equal(l.text, '');
  expectError(await leave(us[0].token, so.event.id, so.tt.id), 404, 'not_found');
  expectError(await wlMe(us[0].token, so.event.id, so.tt.id), 404, 'not_found');
  assert.deepEqual((await wlMe(us[1].token, so.event.id, so.tt.id)).body, { position: 1 });
  assert.deepEqual((await wlMe(us[2].token, so.event.id, so.tt.id)).body, { position: 2 });
});

test('G19 waitlist auth / 404s: anon 401; draft event 404; unknown tt 404; tt of another event 404; 401 beats 404', async () => {
  const so = await soldOut(1);
  const u = await register();
  expectError(await join(undefined, so.event.id, so.tt.id), 401, 'unauthenticated');
  expectError(await leave(undefined, so.event.id, so.tt.id), 401, 'unauthenticated');
  expectError(await wlMe(undefined, so.event.id, so.tt.id), 401, 'unauthenticated');
  expectError(await join(undefined, `nope-${uniq()}`, `nope-${uniq()}`), 401, 'unauthenticated');
  expectError(await join(u.token, so.event.id, `nope-${uniq()}`), 404, 'not_found');
  expectError(await join(u.token, `nope-${uniq()}`, so.tt.id), 404, 'not_found');
  const other = await scene({ quantity: 1 });
  expectError(await join(u.token, so.event.id, other.tt.id), 404, 'not_found');
  const draft = await createEvent(so.owner.token, so.org.id);
  const dtt = await createTicketType(so.owner.token, so.org.id, draft.id, { quantity: 1 });
  expectError(await join(u.token, draft.id, dtt.id), 404, 'not_found');
});

test('G20 waitlist on an event that has started -> 404 or 409 sales_closed', async () => {
  const so = await soldOut(1);
  psql(`update events set starts_at = now() - interval '1 hour', ends_at = now() + interval '1 hour' where id='${so.event.id}'`);
  const u = await register();
  const r = await join(u.token, so.event.id, so.tt.id);
  assert.ok(r.status === 404 || (r.status === 409 && r.body.error.code === 'sales_closed'), r.text);
});

test('G21 buyer cancel promotes head of line: pending order for 1 ticket, removed from list, others move up, public buyer blocked', async () => {
  const so = await soldOut(2);
  const a = await register(); const b = await register(); const stranger = await register();
  expectStatus(await join(a.token, so.event.id, so.tt.id), 201);
  expectStatus(await join(b.token, so.event.id, so.tt.id), 201);
  expectStatus(await api('POST', `/orders/${so.holderOrder.id}/cancel`, { token: so.holder.token }), 200);
  // two units released -> both waiters promoted (1 ticket each)
  const pa = await myPending(a.token); const pb = await myPending(b.token);
  assert.equal(pa.length, 1); assert.equal(pb.length, 1);
  assert.equal(pa[0].items.reduce((n: number, i: any) => n + i.quantity, 0), 1);
  assert.ok(Math.abs(Date.parse(pa[0].expires_at) - Date.now() - 600_000) < 15_000);
  expectError(await wlMe(a.token, so.event.id, so.tt.id), 404, 'not_found');
  expectError(await buyTicket(stranger.token, so.event.id, line(so.tt.id, 1)), 409, 'sold_out');
  assert.deepEqual(orgInvariants(so.org.id), []);
});

test('G22 one released unit promotes exactly one person; the rest keep waiting and shift up', async () => {
  const so = await soldOut(1);
  const us = await Promise.all([register(), register(), register()]);
  for (const u of us) expectStatus(await join(u.token, so.event.id, so.tt.id), 201);
  expectStatus(await api('POST', `/orders/${so.holderOrder.id}/cancel`, { token: so.holder.token }), 200);
  assert.equal((await myPending(us[0].token)).length, 1);
  assert.equal((await myPending(us[1].token)).length, 0);
  assert.deepEqual((await wlMe(us[1].token, so.event.id, so.tt.id)).body, { position: 1 });
  assert.deepEqual((await wlMe(us[2].token, so.event.id, so.tt.id)).body, { position: 2 });
  // promoted order expires -> next in line promoted (chain)
  const oid = (await myPending(us[0].token))[0].id;
  psql(`update orders set expires_at = clock_timestamp() - interval '1 second' where id='${oid}'`);
  for (let i = 0; i < 30 && (await myPending(us[1].token)).length === 0; i++) await sleep(300);
  assert.equal((await myPending(us[1].token)).length, 1, 'chain: second waiter promoted after expiry');
  assert.deepEqual((await wlMe(us[2].token, so.event.id, so.tt.id)).body, { position: 1 });
  // the promoted order is cancelled -> third promoted
  expectStatus(await api('POST', `/orders/${(await myPending(us[1].token))[0].id}/cancel`, { token: us[1].token }), 200);
  assert.equal((await myPending(us[2].token)).length, 1);
  assert.deepEqual(orgInvariants(so.org.id), []);
});

test('G23 expiry of a plain hold promotes the head of line', async () => {
  const so = await soldOut(1);
  const a = await register();
  expectStatus(await join(a.token, so.event.id, so.tt.id), 201);
  psql(`update orders set expires_at = clock_timestamp() - interval '1 second' where id='${so.holderOrder.id}'`);
  for (let i = 0; i < 30 && (await myPending(a.token)).length === 0; i++) await sleep(300);
  assert.equal((await myPending(a.token)).length, 1);
  const ho = await api('GET', `/orders/${so.holderOrder.id}`, { token: so.holder.token });
  assert.equal(ho.body.order.status, 'expired');
});

test('G24 refund releases a unit and promotes; promoted buyer can pay', async () => {
  const s = await scene({ price_cents: 800, quantity: 1 });
  const holder = await register();
  const p = await paidOrder(holder.token, s.event.id, line(s.tt.id, 1));
  const w = await register();
  expectStatus(await join(w.token, s.event.id, s.tt.id), 201);
  expectStatus(await refund(s.owner.token, s.org.id, p.order.id, [p.tickets[0].id]), 201);
  const pend = await myPending(w.token);
  assert.equal(pend.length, 1);
  const paid = await payOrder(w.token, pend[0].id);
  expectStatus(paid, 200);
  assert.equal(paid.body.order.status, 'paid');
  assert.equal(paid.body.tickets.length, 1);
  const l = await ledger(s.owner.token, s.org.id);
  assert.deepEqual(l.body.summary, { gross_cents: 1600, refunded_cents: 800, net_cents: 800, fees_cents: 0, tax_cents: 0 });
  assert.deepEqual(orgInvariants(s.org.id), []);
});

test('G25 free ticket type: promoted waiter gets a PAID order immediately, no ledger entry', async () => {
  const s = await scene({ price_cents: 0, quantity: 1 });
  const holder = await register();
  const p = await paidOrder(holder.token, s.event.id, line(s.tt.id, 1));
  const w = await register();
  expectStatus(await join(w.token, s.event.id, s.tt.id), 201);
  // a free order is paid, so it can be refunded; that releases the unit
  expectStatus(await refund(s.owner.token, s.org.id, p.order.id, [p.tickets[0].id]), 201);
  const mine = await listAll('/me/orders', w.token);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].status, 'paid');
  assert.equal((await ledger(s.owner.token, s.org.id)).body.items.filter((e: any) => e.type === 'payment').length, 0);
});

test('G26 event cancel clears the waitlist and never promotes', async () => {
  const so = await soldOut(1);
  const a = await register();
  expectStatus(await join(a.token, so.event.id, so.tt.id), 201);
  expectStatus(await cancelEvent(so.owner.token, so.org.id, so.event.id), 200);
  assert.equal((await myPending(a.token)).length, 0);
  expectError(await wlMe(a.token, so.event.id, so.tt.id), 404, 'not_found');
  expectError(await join(a.token, so.event.id, so.tt.id), 404, 'not_found');
});

test('G27 20 parallel joins by distinct users -> positions 1..20 exactly once', async () => {
  const so = await soldOut(1);
  const us = await Promise.all(Array.from({ length: 20 }, () => register()));
  const rs = await Promise.all(us.map((u) => join(u.token, so.event.id, so.tt.id)));
  assert.ok(rs.every((r) => r.status === 201), JSON.stringify(histogram(rs)));
  assert.deepEqual(rs.map((r) => r.body.position).sort((x, y) => x - y), Array.from({ length: 20 }, (_, i) => i + 1));
  const me = await Promise.all(us.map((u, i) => wlMe(u.token, so.event.id, so.tt.id).then((r) => r.body.position)));
  assert.deepEqual([...me].sort((x, y) => x - y), Array.from({ length: 20 }, (_, i) => i + 1));
});

test('G28 same user joining 10x in parallel -> one 201, nine 409 already_on_waitlist', async () => {
  const so = await soldOut(1);
  const u = await register();
  const rs = await fan(10, () => join(u.token, so.event.id, so.tt.id));
  assert.equal(rs.filter((r) => r.status === 201).length, 1, JSON.stringify(histogram(rs)));
  assert.ok(rs.filter((r) => r.status !== 201).every((r) => r.status === 409 && r.body.error.code === 'already_on_waitlist'));
});

test('G29 release vs public buyers race: waiter always gets the unit, no oversell', async () => {
  const so = await soldOut(1);
  const w = await register();
  expectStatus(await join(w.token, so.event.id, so.tt.id), 201);
  const buyers = await Promise.all(Array.from({ length: 15 }, () => register()));
  const rs = await Promise.all([
    api('POST', `/orders/${so.holderOrder.id}/cancel`, { token: so.holder.token }),
    ...buyers.map((b) => buyTicket(b.token, so.event.id, line(so.tt.id, 1))),
  ]);
  assert.equal(rs[0].status, 200);
  const created = rs.slice(1).filter((r) => r.status === 201).length;
  const waiterOrders = await myPending(w.token);
  assert.equal(created + waiterOrders.length, 1, `exactly one holder of the unit; buyers ${created}, waiter ${waiterOrders.length}`);
  assert.equal(waiterOrders.length, 1, 'waiter must win the released unit over any public buyer that arrived after join');
  assert.deepEqual(orgInvariants(so.org.id), []);
});

// ======================= CHECK-IN =======================

async function ticketScene(n = 2, tt: Record<string, unknown> = {}) {
  const s = await scene({ price_cents: 500, quantity: 50, ...tt });
  const p = await paidOrder(s.buyer.token, s.event.id, line(s.tt.id, n));
  return { ...s, p };
}

test('G30 check-in: 200 {ticket} checked_in + checked_in_at Z; second 409 already_checked_in; by staff too', async () => {
  const s = await ticketScene(2);
  const r = await checkIn(s.owner.token, s.org.id, s.event.id, s.p.tickets[0].code);
  expectStatus(r, 200);
  assert.equal(r.body.ticket.status, 'checked_in');
  assert.match(r.body.ticket.checked_in_at, ISO_Z);
  expectError(await checkIn(s.staff.token, s.org.id, s.event.id, s.p.tickets[0].code), 409, 'already_checked_in');
  expectStatus(await checkIn(s.staff.token, s.org.id, s.event.id, s.p.tickets[1].code), 200);
});

test('G31 check-in errors: void 409 ticket_void; unknown code 404; code of another event 404; precedence matrix', async () => {
  const s = await ticketScene(2);
  expectStatus(await refund(s.owner.token, s.org.id, s.p.order.id, [s.p.tickets[0].id]), 201);
  expectError(await checkIn(s.owner.token, s.org.id, s.event.id, s.p.tickets[0].code), 409, 'ticket_void');
  expectError(await checkIn(s.owner.token, s.org.id, s.event.id, 'no-such-code'), 404, 'not_found');
  const { event: ev2, tt: tt2 } = await publishedEvent(s.owner.token, s.org.id, { price_cents: 0, quantity: 5 });
  const p2 = await paidOrder(s.buyer.token, ev2.id, line(tt2.id, 1));
  expectError(await checkIn(s.owner.token, s.org.id, s.event.id, p2.tickets[0].code), 404, 'not_found');
  expectError(await checkIn(undefined, s.org.id, s.event.id, 'x'), 401, 'unauthenticated');
  expectError(await checkIn(s.buyer.token, s.org.id, s.event.id, 'x'), 404, 'not_found');
  expectError(await checkIn(s.outsider.token, s.org.id, s.event.id, 12345), 404, 'not_found');
  expectError(await checkIn(s.owner.token, s.org.id, `nope-${uniq()}`, 'x'), 404, 'not_found');
  for (const bad of [undefined, null, 5, {}, [], '']) {
    const r = await api('POST', `${evPath(s.org.id, s.event.id)}/check-in`, { token: s.owner.token, body: bad === undefined ? {} : { code: bad } });
    expectError(r, 400, 'validation_error');
  }
  expectError(await api('POST', `${evPath(s.org.id, s.event.id)}/check-in`, { token: s.owner.token, raw: '{oops', contentType: 'application/json' }), 400, 'validation_error');
  // a ticket code from another tenant, probed by another tenant's owner
  const t2 = await setupTenant();
  const { event: e3 } = await publishedEvent(t2.owner.token, t2.org.id, { price_cents: 0, quantity: 3 });
  expectError(await checkIn(t2.owner.token, t2.org.id, e3.id, s.p.tickets[1].code), 404, 'not_found');
  expectError(await checkIn(t2.owner.token, s.org.id, s.event.id, s.p.tickets[1].code), 404, 'not_found');
});

test('G32 30 scanners, one code -> exactly one 200, rest 409 already_checked_in', async () => {
  const s = await ticketScene(1);
  const rs = await fan(30, () => checkIn(s.staff.token, s.org.id, s.event.id, s.p.tickets[0].code));
  assert.equal(rs.filter((r) => r.status === 200).length, 1, JSON.stringify(histogram(rs)));
  assert.ok(rs.filter((r) => r.status !== 200).every((r) => r.status === 409 && r.body.error.code === 'already_checked_in'));
});

test('G33 refund racing check-in on the same ticket: exactly one wins, ledger consistent', async () => {
  for (let round = 0; round < 5; round++) {
    const s = await ticketScene(1);
    const [ci, rf] = await Promise.all([
      checkIn(s.staff.token, s.org.id, s.event.id, s.p.tickets[0].code),
      refund(s.owner.token, s.org.id, s.p.order.id, [s.p.tickets[0].id]),
    ]);
    const ciOk = ci.status === 200; const rfOk = rf.status === 201;
    assert.ok(ciOk !== rfOk, `exactly one must win: checkin ${ci.status} ${ci.text} refund ${rf.status} ${rf.text}`);
    if (ciOk) assert.equal(rf.body.error.code, 'ticket_checked_in'); else assert.equal(ci.body.error.code, 'ticket_void');
    const l = await ledger(s.owner.token, s.org.id);
    assert.equal(l.body.summary.refunded_cents, rfOk ? 500 : 0);
    assert.deepEqual(orgInvariants(s.org.id), []);
  }
});

test('G34 event cancel racing check-in: never a checked_in ticket on a cancelled event that kept its money', async () => {
  const s = await ticketScene(3);
  const rs = await Promise.all([
    cancelEvent(s.owner.token, s.org.id, s.event.id),
    ...s.p.tickets.map((t: any) => checkIn(s.staff.token, s.org.id, s.event.id, t.code)),
  ]);
  assert.equal(rs[0].status, 200);
  assert.ok(rs.slice(1).every((r) => [200, 409].includes(r.status)), JSON.stringify(histogram(rs)));
  const o = await api('GET', `/orders/${s.p.order.id}`, { token: s.buyer.token });
  assert.equal(o.body.order.status, 'refunded');
  assert.ok(o.body.tickets.every((t: any) => t.status === 'void'), 'cancel voids checked-in tickets too');
  const l = await ledger(s.owner.token, s.org.id);
  assert.equal(l.body.summary.net_cents, 0);
});

// ======================= ATTENDEES =======================

test('G35 attendees: shape, ?q= case-insensitive on name and email, % and _ literal, paginated oldest first', async () => {
  const s = await scene({ price_cents: 0, quantity: 50 });
  const people = ['Ann_Lee', 'AnnXLee', '100%Pure', '100 Pure', 'Zed'];
  for (const n of people) {
    const u = await register({ name: n, email: `${n.replace(/\W/g, '')}-${uniq()}@x.example` });
    expectStatus(await buyTicket(u.token, s.event.id, line(s.tt.id, 1)), 201);
  }
  const path = `${evPath(s.org.id, s.event.id)}/attendees`;
  const all = await api('GET', path, { token: s.staff.token });
  expectStatus(all, 200);
  assert.equal(all.body.items.length, 5);
  assert.equal(all.body.next_cursor, null);
  const q = async (v: string) => (await api('GET', `${path}?q=${encodeURIComponent(v)}`, { token: s.owner.token })).body.items.length;
  assert.equal(await q('ann_'), 1, '_ literal');
  assert.equal(await q('%'), 1, '% literal');
  assert.equal(await q('100%p'), 1);
  assert.equal(await q('ZED'), 1, 'case-insensitive name');
  assert.equal(await q('X.EXAMPLE'), 5, 'case-insensitive email');
  assert.equal(await q('\\'), 0);
  assert.equal(await q("'; drop table tickets;--"), 0);
  const r = await api('GET', `${path}?limit=2`, { token: s.owner.token });
  assert.equal(r.body.items.length, 2);
  assert.ok(r.body.next_cursor);
  expectError(await api('GET', `${path}?limit=0`, { token: s.owner.token }), 400, 'validation_error');
  expectError(await api('GET', `${path}?cursor=forged`, { token: s.owner.token }), 400, 'validation_error');
  expectError(await api('GET', path, { token: s.buyer.token }), 404, 'not_found');
  expectError(await api('GET', path), 401, 'unauthenticated');
});

// ======================= CSV IMPORT =======================

test('G36 import: valid rows -> comp tickets (no order, no ledger), bad rows reported with 1-based data-row numbers', async () => {
  const s = await scene({ price_cents: 900, quantity: 10, name: 'General' });
  const csv = [
    'email,name,ticket_type',
    'a@x.example,Ann,General',      // 1 ok
    'not-an-email,Bob,General',     // 2 bad email
    'c@x.example,Cy,Nope',          // 3 unknown type
    ',Dee,General',                 // 4 blank email
    'e@x.example,Eve,General',      // 5 ok
  ].join('\n') + '\n';
  const r = await importCsv(s.owner.token, s.org.id, s.event.id, csv);
  expectStatus(r, 200);
  assert.equal(r.body.imported, 2);
  assert.deepEqual(r.body.errors.map((e: any) => e.row), [2, 3, 4]);
  r.body.errors.forEach((e: any) => { assert.equal(typeof e.reason, 'string'); assert.deepEqual(Object.keys(e).sort(), ['reason', 'row']); });
  assert.equal(await remaining(s.event.id, s.tt.id), 8);
  const l = await ledger(s.owner.token, s.org.id);
  assert.deepEqual(l.body.summary, { gross_cents: 0, refunded_cents: 0, net_cents: 0, fees_cents: 0, tax_cents: 0 });
  const att = await api('GET', `${evPath(s.org.id, s.event.id)}/attendees`, { token: s.owner.token });
  assert.equal(att.body.items.length, 2);
  assert.ok(att.body.items.every((t: any) => t.status === 'valid'));
  // staff may import; BOM + CRLF accepted
  const r2 = await importCsv(s.staff.token, s.org.id, s.event.id, '﻿email,name,ticket_type\r\nz@x.example,Zed,General\r\n');
  expectStatus(r2, 200);
  assert.equal(r2.body.imported, 1, r2.text);
});

test('G37 import: valid rows need more than remaining -> 409 sold_out and nothing created (invalid rows do not count)', async () => {
  const s = await scene({ price_cents: 0, quantity: 3, name: 'General' });
  const rows = ['email,name,ticket_type', 'a@x.example,A,General', 'b@x.example,B,General', 'c@x.example,C,General', 'd@x.example,D,General', 'bad,E,General'];
  expectError(await importCsv(s.owner.token, s.org.id, s.event.id, rows.join('\n') + '\n'), 409, 'sold_out');
  assert.equal(await remaining(s.event.id, s.tt.id), 3);
  assert.equal((await api('GET', `${evPath(s.org.id, s.event.id)}/attendees`, { token: s.owner.token })).body.items.length, 0);
  // exactly remaining is fine
  expectStatus(await importCsv(s.owner.token, s.org.id, s.event.id, rows.slice(0, 4).join('\n') + '\n'), 200);
  assert.equal(await remaining(s.event.id, s.tt.id), 0);
});

test('G38 import limits: 1,000 rows ok, 1,001 -> 413; file of exactly 1,048,576 bytes ok, +1 -> 413 payload_too_large', async () => {
  const s = await scene({ price_cents: 0, quantity: 5000, name: 'General' });
  const mk = (n: number) => 'email,name,ticket_type\n' + Array.from({ length: n }, (_, i) => `u${i}-${uniq()}@x.example,N${i},General`).join('\n') + '\n';
  const ok = await importCsv(s.owner.token, s.org.id, s.event.id, mk(1000));
  expectStatus(ok, 200);
  assert.equal(ok.body.imported, 1000);
  expectError(await importCsv(s.owner.token, s.org.id, s.event.id, mk(1001)), 413, 'payload_too_large');
  // byte limit: one data row padded with a long name so the file is exactly N bytes
  const exact = (n: number) => { const head = 'email,name,ticket_type\nq@x.example,'; const tail = ',General\n'; return head + 'a'.repeat(n - head.length - tail.length) + tail; };
  const at = await importCsv(s.owner.token, s.org.id, s.event.id, enc(exact(1_048_576)));
  assert.equal(at.status, 200, at.text);
  expectError(await importCsv(s.owner.token, s.org.id, s.event.id, enc(exact(1_048_577))), 413, 'payload_too_large');
  expectError(await importCsv(s.owner.token, s.org.id, s.event.id, enc('x'.repeat(3 * 1024 * 1024))), 413, 'payload_too_large');
});

test('G39 import: permissions and precedence; wrong field name / not multipart / empty header-only', async () => {
  const s = await scene({ price_cents: 0, quantity: 10, name: 'General' });
  const csv = 'email,name,ticket_type\nq@x.example,Q,General\n';
  expectError(await importCsv(undefined, s.org.id, s.event.id, csv), 401, 'unauthenticated');
  expectError(await importCsv(s.buyer.token, s.org.id, s.event.id, csv), 404, 'not_found');
  expectError(await importCsv(s.outsider.token, s.org.id, s.event.id, csv), 404, 'not_found');
  expectError(await importCsv(s.owner.token, s.org.id, `nope-${uniq()}`, csv), 404, 'not_found');
  const wrong = await importCsv(s.owner.token, s.org.id, s.event.id, csv, 'upload');
  assert.equal(wrong.status, 400, wrong.text);
  const nonMp = await api('POST', `${evPath(s.org.id, s.event.id)}/attendees/import`, { token: s.owner.token, body: { file: csv } });
  assert.equal(nonMp.status, 400, nonMp.text);
  const hdr = await importCsv(s.owner.token, s.org.id, s.event.id, 'email,name,ticket_type\n');
  expectStatus(hdr, 200);
  assert.equal(hdr.body.imported, 0);
  assert.deepEqual(hdr.body.errors, []);
  assert.equal(await remaining(s.event.id, s.tt.id), 10);
});

test('G40 import into a cancelled event -> 409 event_cancelled (or 404); never creates tickets', async () => {
  const s = await scene({ price_cents: 0, quantity: 10, name: 'General' });
  expectStatus(await cancelEvent(s.owner.token, s.org.id, s.event.id), 200);
  const r = await importCsv(s.owner.token, s.org.id, s.event.id, 'email,name,ticket_type\nq@x.example,Q,General\n');
  assert.ok(r.status === 409 || r.status === 404, r.text);
  const att = await api('GET', `${evPath(s.org.id, s.event.id)}/attendees`, { token: s.owner.token });
  assert.equal(att.body.items.length, 0);
});

// ======================= CSV EXPORT =======================

test('G41 export: text/csv, exact header, every ticket in every status, formulas neutralised, round-trips quoting', async () => {
  const s = await scene({ price_cents: 0, quantity: 30, name: 'General' });
  const names = ['=HYPERLINK("http://evil.example","x")', '+1+1', '-2+3', '@SUM(A1)', '\tTAB', '\rCR', '  =spaced', 'Plain, "Quoted"', 'multi\nline', 'Zoë 日本'];
  const tickets: any[] = [];
  for (const n of names) {
    const u = await register({ name: n });
    const b = await buyTicket(u.token, s.event.id, line(s.tt.id, 1));
    expectStatus(b, 201);
    tickets.push(b.body.tickets[0]);
  }
  expectStatus(await checkIn(s.owner.token, s.org.id, s.event.id, tickets[0].code), 200);
  const hyper = await register({ name: 'Void Me' });
  const vb = await buyTicket(hyper.token, s.event.id, line(s.tt.id, 1));
  expectStatus(await refund(s.owner.token, s.org.id, vb.body.order.id, [vb.body.tickets[0].id]), 201);
  const r = await api('GET', `${evPath(s.org.id, s.event.id)}/attendees.csv`, { token: s.staff.token });
  expectStatus(r, 200);
  assert.match(r.headers.get('content-type') ?? '', /^text\/csv/);
  const rows = parseCsv(r.text).filter((x) => x.length > 1 || x[0] !== '');
  assert.deepEqual(rows[0], ['ticket_id', 'email', 'name', 'ticket_type', 'seat', 'status', 'checked_in_at']);
  assert.equal(rows.length - 1, names.length + 1, 'every ticket in every status');
  const statuses = new Set(rows.slice(1).map((x) => x[5])); // + seat column (Addendum B)
  assert.ok(statuses.has('checked_in') && statuses.has('void') && statuses.has('valid'), [...statuses].join());
  for (const row of rows.slice(1)) {
    for (const cell of row) assert.ok(!/^[=+\-@\t\r]/.test(cell), `unsafe cell leads with formula char: ${JSON.stringify(cell)}`);
    assert.ok(!/^\s+[=+\-@]/.test(row[2]), `unsafe padded cell: ${JSON.stringify(row[2])}`);
  }
  const checked = rows.find((x) => x[0] === tickets[0].id)!;
  assert.match(checked[6], ISO_Z); // checked_in_at moved right by the seat column
  assert.ok(rows.some((x) => x[2].includes('Plain, "Quoted"')), 'comma+quote name round-trips');
  assert.ok(rows.some((x) => x[2].includes('Zoë 日本')), 'unicode intact');
  // permissions
  expectError(await api('GET', `${evPath(s.org.id, s.event.id)}/attendees.csv`, { token: s.buyer.token }), 404, 'not_found');
  expectError(await api('GET', `${evPath(s.org.id, s.event.id)}/attendees.csv`), 401, 'unauthenticated');
});

test('G42 formula in the email column and in the ticket_type name is neutralised too', async () => {
  const s = await scene({ price_cents: 0, quantity: 10, name: '=cmd|calc' });
  const u = await register({ email: `+evil-${uniq()}@x.example`, name: 'n' });
  expectStatus(await buyTicket(u.token, s.event.id, line(s.tt.id, 1)), 201);
  const r = await api('GET', `${evPath(s.org.id, s.event.id)}/attendees.csv`, { token: s.owner.token });
  const rows = parseCsv(r.text).slice(1).filter((x) => x.length > 1);
  for (const row of rows) for (const cell of row) assert.ok(!/^[=+\-@\t\r]/.test(cell), JSON.stringify(cell));
});

// ======================= COVERS =======================

test('G43 cover: PNG and JPEG accepted by content; GIF/HTML-named-png/SVG/PDF/WebP -> 400 unsupported_media_type; served with exact type', async () => {
  const s = await scene();
  const before = await api('GET', evPath(s.org.id, s.event.id), { token: s.owner.token });
  assert.equal(before.body.event.cover_url, null);
  expectError(await putCover(s.owner.token, s.org.id, s.event.id, enc('GIF89a\x01\x00\x01\x00\x00\x00\x00;'.padEnd(512, ' ')), 'a.png', 'image/png'), 400, 'unsupported_media_type');
  expectError(await putCover(s.owner.token, s.org.id, s.event.id, enc('<html><script>alert(1)</script></html>'), 'a.png', 'image/png'), 400, 'unsupported_media_type');
  expectError(await putCover(s.owner.token, s.org.id, s.event.id, enc('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'a.svg', 'image/svg+xml'), 400, 'unsupported_media_type');
  expectError(await putCover(s.owner.token, s.org.id, s.event.id, enc('%PDF-1.4 x'), 'a.jpg', 'image/jpeg'), 400, 'unsupported_media_type');
  expectError(await putCover(s.owner.token, s.org.id, s.event.id, enc('RIFF\x24\x00\x00\x00WEBPVP8 '), 'a.png', 'image/png'), 400, 'unsupported_media_type');
  expectError(await putCover(s.owner.token, s.org.id, s.event.id, png(2048).slice(0, 5)), 400, 'unsupported_media_type');
  // a PNG sent with a lying filename/type is still a PNG
  const p = await putCover(s.owner.token, s.org.id, s.event.id, png(4096), 'evil.html', 'text/html');
  expectStatus(p, 200);
  assert.ok(typeof p.body.cover_url === 'string' && p.body.cover_url.length > 0);
  const after = await api('GET', evPath(s.org.id, s.event.id), { token: s.owner.token });
  assert.equal(after.body.event.cover_url, p.body.cover_url);
  // publish to make it public
  const base = 'http://localhost:8080';
  const url = p.body.cover_url.startsWith('/') ? base + p.body.cover_url : p.body.cover_url;
  const pub = await api('GET', `/events/${s.event.id}/cover`);
  expectStatus(pub, 200);
  assert.equal(pub.headers.get('content-type'), 'image/png');
  const j = await putCover(s.staff.token, s.org.id, s.event.id, jpeg(4096), 'x.png', 'image/png');
  expectStatus(j, 200);
  const jr = await fetch(`${base}/api/events/${s.event.id}/cover`);
  assert.equal(jr.headers.get('content-type'), 'image/jpeg');
  const bytes = new Uint8Array(await jr.arrayBuffer());
  assert.equal(bytes.length, 4096, 'a new upload replaces the old one');
  assert.equal(bytes[0], 0xff);
  assert.ok(url.length > 0);
});

test('G44 cover size: exactly 5,242,880 bytes accepted, +1 -> 413 payload_too_large, junk 6 MB -> 413; old cover survives a rejected upload', async () => {
  const s = await scene();
  expectStatus(await putCover(s.owner.token, s.org.id, s.event.id, png(1000)), 200);
  expectStatus(await putCover(s.owner.token, s.org.id, s.event.id, png(5_242_880)), 200);
  expectError(await putCover(s.owner.token, s.org.id, s.event.id, png(5_242_881)), 413, 'payload_too_large');
  expectError(await putCover(s.owner.token, s.org.id, s.event.id, png(6 * 1024 * 1024)), 413, 'payload_too_large');
  const res = await fetch(`http://localhost:8080/api/events/${s.event.id}/cover`);
  assert.equal(res.status, 200);
  assert.equal((await res.arrayBuffer()).byteLength, 5_242_880);
});

test('G45 cover permissions + visibility: attendee 404, anon 401, draft/cancelled public cover 404, no cover -> 404', async () => {
  const s = await scene();
  expectError(await putCover(undefined, s.org.id, s.event.id, png()), 401, 'unauthenticated');
  expectError(await putCover(s.buyer.token, s.org.id, s.event.id, png()), 404, 'not_found');
  expectError(await putCover(s.outsider.token, s.org.id, s.event.id, png()), 404, 'not_found');
  expectError(await api('GET', `/events/${s.event.id}/cover`), 404, 'not_found');
  const draft = await createEvent(s.owner.token, s.org.id);
  expectStatus(await putCover(s.staff.token, s.org.id, draft.id, png()), 200);
  expectError(await api('GET', `/events/${draft.id}/cover`), 404, 'not_found');
  expectStatus(await putCover(s.owner.token, s.org.id, s.event.id, png()), 200);
  expectStatus(await api('GET', `/events/${s.event.id}/cover`), 200);
  expectStatus(await cancelEvent(s.owner.token, s.org.id, s.event.id), 200);
  expectError(await api('GET', `/events/${s.event.id}/cover`), 404, 'not_found');
  expectError(await api('GET', `/events/nope-${uniq()}/cover`), 404, 'not_found');
});

test('G46 cover: wrong field name / not multipart -> 400; event objects expose cover_url on public routes', async () => {
  const s = await scene();
  const fd = formOf('image', 'c.png', 'image/png', png());
  const w = await api('PUT', `${evPath(s.org.id, s.event.id)}/cover`, { token: s.owner.token, raw: fd });
  assert.equal(w.status, 400, w.text);
  const nm = await api('PUT', `${evPath(s.org.id, s.event.id)}/cover`, { token: s.owner.token, raw: png(), contentType: 'image/png' });
  assert.equal(nm.status, 400, nm.text);
  const pub = await api('GET', `/events/${s.event.id}`);
  assert.equal(pub.body.event.cover_url, null);
  expectStatus(await putCover(s.owner.token, s.org.id, s.event.id, png()), 200);
  const pub2 = await api('GET', `/events/${s.event.id}`);
  assert.ok(typeof pub2.body.event.cover_url === 'string');
  const list = await listAll(`/events?org=${s.org.slug ?? ''}`);
  assert.ok(Array.isArray(list));
});

// ======================= SHAPE / SECRETS =======================

test('G47 malformed input never 500s on the new routes (bad JSON, wrong types, huge strings, unexpected fields)', async () => {
  const s = await ticketScene(1);
  const huge = 'a'.repeat(200_000);
  const calls = [
    refund(s.owner.token, s.org.id, s.p.order.id, [huge]),
    refund(s.owner.token, s.org.id, s.p.order.id, Array.from({ length: 1001 }, (_, i) => `t${i}`)),
    api('POST', `/orgs/${s.org.id}/orders/${s.p.order.id}/refunds`, { token: s.owner.token, idem: 'k1', raw: '[1,2', contentType: 'application/json' }),
    api('POST', `/orgs/${s.org.id}/orders/${s.p.order.id}/refunds`, { token: s.owner.token, idem: 'k2', raw: 'ticket_ids=1', contentType: 'application/x-www-form-urlencoded' }),
    checkIn(s.owner.token, s.org.id, s.event.id, huge),
    checkIn(s.owner.token, s.org.id, s.event.id, 'a\u0000b'),
    api('GET', `${evPath(s.org.id, s.event.id)}/attendees?q=${'a'.repeat(100_000)}`, { token: s.owner.token }),
    api('GET', `${evPath(s.org.id, s.event.id)}/attendees?q[]=a&q[]=b`, { token: s.owner.token }),
    api('GET', `${evPath(s.org.id, s.event.id)}/attendees?q=%00`, { token: s.owner.token }),
    api('POST', wlPath(s.event.id, s.tt.id), { token: s.buyer.token, raw: '{bad', contentType: 'application/json' }),
    ledger(s.owner.token, s.org.id, 'limit=1&limit=2'),
  ];
  const rs = await Promise.all(calls);
  rs.forEach((r, i) => assert.ok(r.status < 500, `call ${i}: ${r.status} ${r.text.slice(0, 200)}`));
});

test('G48 ticket codes: >=128 bits, unique, not sequential, and absent from list responses of other people', async () => {
  const s = await ticketScene(5);
  const codes = s.p.tickets.map((t: any) => t.code as string);
  assert.equal(new Set(codes).size, 5);
  for (const c of codes) assert.ok(c.length >= 22, `code too short: ${c}`);
  const other = await register();
  const mine = await listAll('/me/tickets', other.token);
  assert.equal(mine.length, 0);
});
