// Addendum B section 3: reserved seats. Fresh tenant per test. Routes/fields are new: written from the spec.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, cancelEvent, createEvent, expectError, expectStatus, listAll, publishEvent, refund, setupTenant, register, payOrder } from './helpers.ts';
import { attendees, checkIn, exportCsv, HEADER, importCsv, makeCsv, parseCsv } from './checkin-helpers.ts';
import { join } from './waitlist-helpers.ts';
import {
  buySeats, cancelOrderHttp, counters, getOrder, labels, makeOverdue, order, paySeats, patchTt, postTt, qtyLine, seatLine, seatMap,
  seatedEvent, seatedType, statusOf, countStatus, until, soldCounter, heldCounter,
} from './seats-transfers-helpers.ts';

const publicTt = async (eventId: string, ttId: string) => (await api('GET', `/events/${eventId}`)).body.ticket_types.find((t: any) => t.id === ttId);

test('ADD-2.3.1 create seated type: quantity = seat count, seated true, remaining = available seats', async () => {
  const f = await seatedEvent(12);
  assert.equal(f.tt.seated, true);
  assert.equal(f.tt.quantity, 12);
  assert.equal(f.tt.remaining, 12);
  const pub = await publicTt(f.event.id, f.tt.id);
  assert.equal(pub.seated, true);
  assert.equal(pub.remaining, 12);
});

test('ADD-2.3.2 unseated type reports seated false', async () => {
  const f = await seatedEvent(3, {}, { unseated: true });
  assert.equal(f.plain.seated, false);
  assert.equal((await publicTt(f.event.id, f.plain.id)).seated, false);
});

test('ADD-2.3.3 seats with quantity, or neither, is 400', async () => {
  const t = await setupTenant();
  const ev = await createEvent(t.owner.token, t.org.id);
  expectError(await postTt(t.owner.token, t.org.id, ev.id, { name: 'X', price_cents: 100, seats: ['A1'], quantity: 1 }), 400, 'validation_error');
  expectError(await postTt(t.owner.token, t.org.id, ev.id, { name: 'X', price_cents: 100 }), 400, 'validation_error');
});

test('ADD-2.3.4 seat label rules: 1-10 chars of letters, digits, hyphens; list of 1..5000', async () => {
  const t = await setupTenant();
  const ev = await createEvent(t.owner.token, t.org.id);
  const bad: unknown[] = [[], [''], ['A'.repeat(11)], ['A 1'], ['A_1'], ['A.1'], ['é1'], [1], [null], ['A1', 'B 2'], 'A1', { 0: 'A1' }, labels(5001)];
  for (const seats of bad) {
    expectError(await postTt(t.owner.token, t.org.id, ev.id, { name: 'X', price_cents: 100, seats }), 400, 'validation_error');
  }
  const good = await postTt(t.owner.token, t.org.id, ev.id, { name: 'Edge', price_cents: 100, seats: ['A', 'BAL-3', '-', '1234567890', 'ab-CD-12'] });
  expectStatus(good, 201);
  assert.equal(good.body.ticket_type.quantity, 5);
});

test('ADD-2.3.5 5,000 seats are accepted', async () => {
  const t = await setupTenant();
  const ev = await createEvent(t.owner.token, t.org.id);
  const r = await postTt(t.owner.token, t.org.id, ev.id, { name: 'Big', price_cents: 100, seats: labels(5000, 'S') });
  expectStatus(r, 201);
  assert.equal(r.body.ticket_type.quantity, 5000);
});

test('ADD-2.3.6 duplicate labels, ignoring case, are 400', async () => {
  const t = await setupTenant();
  const ev = await createEvent(t.owner.token, t.org.id);
  expectError(await postTt(t.owner.token, t.org.id, ev.id, { name: 'X', price_cents: 100, seats: ['A1', 'A1'] }), 400, 'validation_error');
  expectError(await postTt(t.owner.token, t.org.id, ev.id, { name: 'X', price_cents: 100, seats: ['A1', 'a1'] }), 400, 'validation_error');
});

test('ADD-2.3.7 PATCH seats or quantity on a seated type is 400; other fields still patch', async () => {
  const f = await seatedEvent(4);
  const p = (b: Record<string, unknown>) => patchTt(f.t.owner.token, f.t.org.id, f.event.id, f.tt.id, b);
  expectError(await p({ seats: ['Z1'] }), 400, 'validation_error');
  expectError(await p({ quantity: 9 }), 400, 'validation_error');
  expectError(await p({ seats: ['A1'], quantity: 4 }), 400, 'validation_error');
  const ok = await p({ name: 'Renamed' });
  expectStatus(ok, 200);
  assert.equal(ok.body.ticket_type.name, 'Renamed');
  assert.equal(ok.body.ticket_type.quantity, 4);
});

test('ADD-2.3.8 seat map: public, creation order, exactly {label,status}, all available at first', async () => {
  const f = await seatedEvent(['B2', 'a1', 'C-3', 'A10']);
  const r = await seatMap(f.event.id, f.tt.id); // no token
  expectStatus(r, 200);
  assert.deepEqual(r.body.items, [
    { label: 'B2', status: 'available' }, { label: 'a1', status: 'available' }, { label: 'C-3', status: 'available' }, { label: 'A10', status: 'available' },
  ]);
  assert.ok('next_cursor' in r.body);
});

test('ADD-2.3.9 seat map 404: draft event, unseated type, unknown ids', async () => {
  const t = await setupTenant();
  const draft = await createEvent(t.owner.token, t.org.id);
  const seated = await seatedType(t.owner.token, t.org.id, draft.id, 3);
  expectError(await seatMap(draft.id, seated.id), 404, 'not_found');
  expectError(await seatMap(draft.id, seated.id, '', t.owner.token), 404, 'not_found'); // published only, even for the owner
  await publishEvent(t.owner.token, t.org.id, draft.id);
  expectStatus(await seatMap(draft.id, seated.id), 200);
  const f = await seatedEvent(2, {}, { unseated: true });
  expectError(await seatMap(f.event.id, f.plain.id), 404, 'not_found');
  expectError(await seatMap(f.event.id, 'tt_doesnotexist'), 404, 'not_found');
  expectError(await seatMap('evt_doesnotexist', f.tt.id), 404, 'not_found');
  expectError(await seatMap(f.event.id, seated.id), 404, 'not_found'); // type of another event
});

test('ADD-2.3.10 seat map pagination walks 25 seats in creation order', async () => {
  const f = await seatedEvent(labels(25, 'R'));
  const page = await seatMap(f.event.id, f.tt.id, 'limit=10');
  expectStatus(page, 200);
  assert.equal(page.body.items.length, 10);
  assert.ok(page.body.next_cursor);
  const all = await listAll(`/events/${f.event.id}/ticket-types/${f.tt.id}/seats`, undefined, 10);
  assert.deepEqual(all.map((s) => s.label), labels(25, 'R'));
  expectError(await seatMap(f.event.id, f.tt.id, 'limit=0'), 400, 'validation_error');
  expectError(await seatMap(f.event.id, f.tt.id, 'cursor=garbage'), 400, 'validation_error');
});

test('ADD-2.3.11 buying seats: pending holds them, pay sells them, tickets carry seat labels', async () => {
  const f = await seatedEvent(6);
  const b = await register();
  const r = await buySeats(b.token, f.event.id, f.tt.id, ['A2', 'A3']);
  expectStatus(r, 201);
  assert.equal(r.body.order.items[0].quantity, 2);
  assert.equal(r.body.order.total_cents, 2000);
  let m = await statusOf(f.event.id, f.tt.id);
  assert.deepEqual([m.A2, m.A3, m.A1, countStatus(m, 'held')], ['held', 'held', 'available', 2]);
  assert.equal(counters(f.tt.id), '0,2');
  assert.equal((await publicTt(f.event.id, f.tt.id)).remaining, 4);
  const p = await payOrder(b.token, r.body.order.id);
  expectStatus(p, 200);
  assert.deepEqual(p.body.tickets.map((k: any) => k.seat).sort(), ['A2', 'A3']);
  m = await statusOf(f.event.id, f.tt.id);
  assert.deepEqual([m.A2, m.A3, countStatus(m, 'sold')], ['sold', 'sold', 2]);
  assert.equal(counters(f.tt.id), '2,0');
  assert.deepEqual((await getOrder(b.token, r.body.order.id)).body.tickets.map((k: any) => k.seat).sort(), ['A2', 'A3']);
});

test('ADD-2.3.12 seated line shape errors are 400 validation_error and hold nothing', async () => {
  const f = await seatedEvent(5, {}, { unseated: true });
  const b = await register();
  const bad: unknown[] = [
    [{ ticket_type_id: f.tt.id, quantity: 2 }], // quantity for a seated type
    [{ ticket_type_id: f.plain.id, seats: ['A1'] }], // seats for an unseated type
    seatLine(f.tt.id, ['Z9']), // unknown label
    seatLine(f.tt.id, ['A1', 'A1']), // same seat twice
    seatLine(f.tt.id, ['A1', 'a1']), // same seat, other case
    [...seatLine(f.tt.id, ['A1']), ...seatLine(f.tt.id, ['A1'])], // same seat in two lines
    seatLine(f.tt.id, []), // empty
    seatLine(f.tt.id, [1 as any]),
    [{ ticket_type_id: f.tt.id, seats: ['A1'], quantity: 1 }], // both
  ];
  for (const items of bad) expectError(await order(b.token, f.event.id, items), 400, 'validation_error');
  assert.equal(counters(f.tt.id), '0,0');
  assert.equal(countStatus(await statusOf(f.event.id, f.tt.id), 'available'), 5);
});

test('ADD-2.3.13 a taken seat is 409 seat_unavailable and the whole order holds nothing', async () => {
  const f = await seatedEvent(6);
  const a = await register();
  const b = await register();
  expectStatus(await buySeats(a.token, f.event.id, f.tt.id, ['A2']), 201);
  expectError(await buySeats(b.token, f.event.id, f.tt.id, ['A1', 'A2', 'A3']), 409, 'seat_unavailable');
  const m = await statusOf(f.event.id, f.tt.id);
  assert.deepEqual([m.A1, m.A2, m.A3], ['available', 'held', 'available']);
  assert.equal(counters(f.tt.id), '0,1');
  // sold seats are unavailable too
  const sold = await seatedEvent(2);
  await paySeats(a.token, sold.event.id, sold.tt.id, ['A1']);
  expectError(await buySeats(b.token, sold.event.id, sold.tt.id, ['A1']), 409, 'seat_unavailable');
});

test('ADD-2.3.14 fully sold seated type answers seat_unavailable', async () => {
  const f = await seatedEvent(2);
  const a = await register();
  await paySeats(a.token, f.event.id, f.tt.id, ['A1', 'A2']);
  assert.equal((await publicTt(f.event.id, f.tt.id)).remaining, 0);
  expectError(await buySeats((await register()).token, f.event.id, f.tt.id, ['A1']), 409, 'seat_unavailable');
});

test('ADD-2.3.15 max_per_order counts seats', async () => {
  const f = await seatedEvent(10, { max_per_order: 2 });
  const b = await register();
  expectError(await buySeats(b.token, f.event.id, f.tt.id, ['A1', 'A2', 'A3']), 400, 'max_per_order_exceeded');
  expectStatus(await buySeats(b.token, f.event.id, f.tt.id, ['A1', 'A2']), 201);
});

test('ADD-2.3.16 labels match ignoring case; responses use the label as created', async () => {
  const f = await seatedEvent(['Bal-3', 'A12']);
  const b = await register();
  const r = await buySeats(b.token, f.event.id, f.tt.id, ['bal-3', 'a12']);
  expectStatus(r, 201);
  const p = await payOrder(b.token, r.body.order.id);
  assert.deepEqual(p.body.tickets.map((k: any) => k.seat).sort(), ['A12', 'Bal-3']);
  assert.deepEqual(await statusOf(f.event.id, f.tt.id), { 'Bal-3': 'sold', A12: 'sold' });
});

test('ADD-2.3.17 idempotency: seat order does not change the body; a different seat set conflicts', async () => {
  const f = await seatedEvent(6);
  const b = await register();
  const k = 'idem-seats-1';
  const first = await buySeats(b.token, f.event.id, f.tt.id, ['A1', 'A2'], k);
  expectStatus(first, 201);
  const again = await buySeats(b.token, f.event.id, f.tt.id, ['A2', 'A1'], k);
  expectStatus(again, 201);
  assert.equal(again.body.order.id, first.body.order.id);
  expectError(await buySeats(b.token, f.event.id, f.tt.id, ['A1', 'A3'], k), 409, 'idempotency_conflict');
  assert.equal(counters(f.tt.id), '0,2');
});

test('ADD-2.3.18 tickets of unseated types have seat null, seated ones a label', async () => {
  const f = await seatedEvent(3, {}, { unseated: true });
  const b = await register();
  const plain = await order(b.token, f.event.id, qtyLine(f.plain.id, 2));
  expectStatus(plain, 201);
  const p = await payOrder(b.token, plain.body.order.id);
  assert.deepEqual(p.body.tickets.map((k: any) => k.seat), [null, null]);
  const s = await paySeats(b.token, f.event.id, f.tt.id, ['A3']);
  assert.equal(s.tickets[0].seat, 'A3');
  const mine = await listAll('/me/tickets', b.token);
  assert.equal(mine.length, 3);
  assert.equal(mine.filter((k) => k.seat === null).length, 2);
});

test('ADD-2.3.19 a free seated type is paid on creation with seats sold', async () => {
  const f = await seatedEvent(3, { price_cents: 0 });
  const b = await register();
  const r = await buySeats(b.token, f.event.id, f.tt.id, ['A1']);
  expectStatus(r, 201);
  assert.equal(r.body.order.status, 'paid');
  assert.equal(r.body.tickets[0].seat, 'A1');
  assert.equal((await statusOf(f.event.id, f.tt.id)).A1, 'sold');
});

test('ADD-2.3.20 release on expiry: overdue hold frees the seat', async () => {
  const f = await seatedEvent(3);
  const a = await register();
  const r = await buySeats(a.token, f.event.id, f.tt.id, ['A1', 'A2']);
  expectStatus(r, 201);
  makeOverdue(r.body.order.id);
  const m = await until(() => statusOf(f.event.id, f.tt.id), (x) => countStatus(x, 'available') === 3);
  assert.equal(countStatus(m, 'available'), 3, 'a seat past expires_at is never held');
  assert.equal(heldCounter(f.tt.id), 0);
  expectStatus(await buySeats((await register()).token, f.event.id, f.tt.id, ['A1']), 201);
});

test('ADD-2.3.21 release on buyer cancel', async () => {
  const f = await seatedEvent(3);
  const a = await register();
  const r = await buySeats(a.token, f.event.id, f.tt.id, ['A1']);
  expectStatus(await cancelOrderHttp(a.token, r.body.order.id), 200);
  assert.equal((await statusOf(f.event.id, f.tt.id)).A1, 'available');
  assert.equal(counters(f.tt.id), '0,0');
});

test('ADD-2.3.22 release on refund: only the refunded ticket seat frees', async () => {
  const f = await seatedEvent(4);
  const a = await register();
  const paid = await paySeats(a.token, f.event.id, f.tt.id, ['A1', 'A2']);
  const t1 = paid.tickets.find((k: any) => k.seat === 'A1');
  expectStatus(await refund(f.t.owner.token, f.t.org.id, paid.order.id, [t1.id]), 201);
  const m = await statusOf(f.event.id, f.tt.id);
  assert.deepEqual([m.A1, m.A2], ['available', 'sold']);
  assert.equal(counters(f.tt.id), '1,0');
  expectStatus(await buySeats((await register()).token, f.event.id, f.tt.id, ['A1']), 201);
});

test('ADD-2.3.23 release on event cancel: every seat is available again', async () => {
  const f = await seatedEvent(5);
  const a = await register();
  const b = await register();
  await paySeats(a.token, f.event.id, f.tt.id, ['A1', 'A2']);
  expectStatus(await buySeats(b.token, f.event.id, f.tt.id, ['A3']), 201);
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  const r = await seatMap(f.event.id, f.tt.id);
  if (r.status === 200) assert.equal(countStatus(await statusOf(f.event.id, f.tt.id), 'available'), 5);
  else assert.equal(r.status, 404); // a cancelled event may stop being public; then only the counters show it
  assert.equal(soldCounter(f.tt.id) + heldCounter(f.tt.id), 0);
});

test('ADD-2.3.24 waitlist: a freed seat goes to the first in line as a pending order for that seat', async () => {
  const f = await seatedEvent(['W1']);
  const buyer = await register();
  const waiter = await register();
  const paid = await paySeats(buyer.token, f.event.id, f.tt.id, ['W1']);
  expectStatus(await join(waiter.token, f.event.id, f.tt.id), 201);
  expectStatus(await refund(f.t.owner.token, f.t.org.id, paid.order.id, [paid.tickets[0].id]), 201);
  const mine = await listAll('/me/orders', waiter.token);
  const pending = mine.filter((o) => o.status === 'pending');
  assert.equal(pending.length, 1, 'waiter holds a pending order');
  assert.equal((await statusOf(f.event.id, f.tt.id)).W1, 'held', 'the seat is not available: the waiter holds it');
  const p = await payOrder(waiter.token, pending[0].id);
  expectStatus(p, 200);
  assert.equal(p.body.tickets[0].seat, 'W1');
});

test('ADD-2.3.25 CSV import: rows for a seated type are reported errors, nothing issued', async () => {
  const f = await seatedEvent(3, {}, { unseated: true });
  const csv = makeCsv([HEADER, ['s1@test.example', 'S One', f.tt.name], ['p1@test.example', 'P One', f.plain.name]]);
  const r = await importCsv(f.t.owner.token, f.t.org.id, f.event.id, csv);
  expectStatus(r, 200);
  assert.equal(r.body.imported, 1);
  assert.equal(r.body.errors.length, 1);
  assert.equal(r.body.errors[0].row, 1); // the seated row is data row 1
  assert.equal(counters(f.tt.id), '0,0');
  assert.equal(countStatus(await statusOf(f.event.id, f.tt.id), 'available'), 3);
});

test('ADD-2.3.26 attendees and check-in show the seat', async () => {
  const f = await seatedEvent(3, {}, { unseated: true });
  const b = await register();
  const paid = await paySeats(b.token, f.event.id, f.tt.id, ['A2']);
  const plain = await order(b.token, f.event.id, qtyLine(f.plain.id, 1));
  await payOrder(b.token, plain.body.order.id);
  const list = await attendees(f.t.staff.token, f.t.org.id, f.event.id, 'limit=100');
  expectStatus(list, 200);
  const seated = list.body.items.find((a: any) => a.ticket_type_id === f.tt.id);
  const other = list.body.items.find((a: any) => a.ticket_type_id === f.plain.id);
  assert.equal(seated.seat, 'A2');
  assert.equal(other.seat, null);
  const ci = await checkIn(f.t.staff.token, f.t.org.id, f.event.id, paid.tickets[0].code);
  expectStatus(ci, 200);
  assert.equal((ci.body.ticket ?? ci.body).seat, 'A2');
});

test('ADD-2.3.27 CSV export has a seat column right after ticket_type', async () => {
  const f = await seatedEvent(3, {}, { unseated: true });
  const b = await register();
  await paySeats(b.token, f.event.id, f.tt.id, ['A1']);
  const plain = await order(b.token, f.event.id, qtyLine(f.plain.id, 1));
  await payOrder(b.token, plain.body.order.id);
  const r = await exportCsv(f.t.owner.token, f.t.org.id, f.event.id);
  expectStatus(r, 200);
  const rows = parseCsv(r.text);
  const h = rows[0]!;
  assert.equal(h[h.indexOf('ticket_type') + 1], 'seat', `header ${h.join(',')}`);
  const si = h.indexOf('seat');
  const seatCells = rows.slice(1).map((x) => x[si]).sort();
  assert.deepEqual(seatCells, ['', 'A1']);
});
