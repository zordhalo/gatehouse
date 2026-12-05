// Addendum B section 4: ticket transfers. Fresh tenant per test. Routes/fields are new: written from the spec.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, cancelEvent, expectError, expectStatus, newEmail, psql, refund, register, uniq } from './helpers.ts';
import { attendees, checkIn, exportCsv, parseCsv } from './checkin-helpers.ts';
import {
  getOrder, getTicket, meTickets, paySeats, seatedEvent, startEventInPast, subscribe, ticketDb, transfer, transferFixture, transferredOutbox,
} from './seats-transfers-helpers.ts';

const strip = (k: any) => { const { code, holder_email, transfer_count, proof, ...rest } = k; return rest; }; // proof: step 11, per code

/** The ticket's current code, straight from the DB (the transfer response deliberately omits it). */
const codeOf = (ticketId: string) => psql(`select code from tickets where id = '${ticketId}'`);

test('ADD-2.4.1 GET ticket: holder 200 with code; everyone else 404; no token 401', async () => {
  const f = await transferFixture(1);
  const k = f.tickets[0];
  const r = await getTicket(f.buyer.token, k.id);
  expectStatus(r, 200);
  assert.equal(r.body.ticket.id, k.id);
  assert.equal(r.body.ticket.code, k.code);
  assert.equal(r.body.ticket.holder_email, f.buyer.email);
  assert.equal(r.body.ticket.transfer_count, 0);
  for (const who of [f.t.owner, f.t.staff, f.t.outsider]) expectError(await getTicket(who.token, k.id), 404, 'not_found');
  expectError(await getTicket(undefined, k.id), 401, 'unauthenticated');
  expectError(await getTicket(f.buyer.token, 'tkt_doesnotexist'), 404, 'not_found');
  expectError(await getTicket(f.buyer.token, 'nonsense!'), 404, 'not_found');
});

test('ADD-2.4.2 transfer: new code, count 1, holder changed, id/order/amounts unchanged', async () => {
  const f = await transferFixture(1);
  const k = f.tickets[0];
  const to = newEmail('rcpt');
  const r = await transfer(f.buyer.token, k.id, to);
  expectStatus(r, 200);
  const t = r.body.ticket;
  assert.equal(t.id, k.id);
  assert.equal(t.holder_email.toLowerCase(), to.toLowerCase());
  assert.equal(t.transfer_count, 1);
  assert.equal(t.code, undefined, 'the old holder never sees the new code (D108)');
  assert.notEqual(codeOf(k.id), k.code, 'a new code was issued');
  assert.ok(codeOf(k.id).length >= 32);
  assert.deepEqual(strip(t), strip(k), 'order, seat, type, status and what it cost stay as they were');
  assert.equal(ticketDb(k.id), `valid|${to}|1`);
});

test('ADD-2.4.3 transfer is holder only: buyer after transfer, org owner and staff, outsiders get 404; no token 401', async () => {
  const f = await transferFixture(1);
  const k = f.tickets[0];
  expectStatus(await transfer(f.buyer.token, k.id, newEmail()), 200);
  for (const who of [f.buyer, f.t.owner, f.t.staff, f.t.outsider]) expectError(await transfer(who.token, k.id, newEmail()), 404, 'not_found');
  expectError(await transfer(undefined, k.id, newEmail()), 401, 'unauthenticated');
  expectError(await transfer(f.buyer.token, 'tkt_doesnotexist', newEmail()), 404, 'not_found');
  expectError(await getTicket(f.buyer.token, k.id), 404, 'not_found');
});

test('ADD-2.4.4 non-holder gets 404 before any 400 on a bad body', async () => {
  const f = await transferFixture(1);
  expectError(await transfer(f.t.outsider.token, f.tickets[0].id, 'not-an-email'), 404, 'not_found');
});

test('ADD-2.4.5 to_email invalid or same as holder (any case) is 400 validation_error, ticket unchanged', async () => {
  const f = await transferFixture(1);
  const k = f.tickets[0];
  const bad: unknown[] = [undefined, null, '', 'plain', 'a@', '@b.co', 'a b@c.co', 42, ['a@b.co'], { e: 'a@b.co' }, f.buyer.email, f.buyer.email.toUpperCase()];
  for (const v of bad) expectError(await transfer(f.buyer.token, k.id, v), 400, 'validation_error');
  const r = await api('POST', `/tickets/${k.id}/transfer`, { token: f.buyer.token, raw: '{bad json', contentType: 'application/json' });
  expectError(r, 400, 'validation_error');
  assert.equal(ticketDb(k.id), `valid|${f.buyer.email}|0`);
});

test('ADD-2.4.6 recipient needs no account and may be a mixed-case address', async () => {
  const f = await transferFixture(1);
  const to = `Mixed.${uniq()}@Test.Example`;
  const r = await transfer(f.buyer.token, f.tickets[0].id, to);
  expectStatus(r, 200);
  assert.equal(r.body.ticket.holder_email.toLowerCase(), to.toLowerCase());
  const later = await register({ email: to.toLowerCase() }); // registers afterwards and is the holder, ignoring case
  expectStatus(await getTicket(later.token, f.tickets[0].id), 200);
  assert.equal((await meTickets(later.token)).length, 1);
});

test('ADD-2.4.7 void ticket is 409 ticket_void; checked-in ticket is 409 ticket_checked_in', async () => {
  const f = await transferFixture(2);
  const [a, b] = f.tickets;
  expectStatus(await refund(f.t.owner.token, f.t.org.id, f.order.id, [a.id]), 201);
  expectError(await transfer(f.buyer.token, a.id, newEmail()), 409, 'ticket_void');
  expectStatus(await checkIn(f.t.staff.token, f.t.org.id, f.event.id, b.code), 200);
  expectError(await transfer(f.buyer.token, b.id, newEmail()), 409, 'ticket_checked_in');
  assert.equal(ticketDb(a.id).split('|')[2], '0');
  assert.equal(ticketDb(b.id).split('|')[2], '0');
});

test('ADD-2.4.8 transfer_closed: event started, cancelled or not published', async () => {
  const f = await transferFixture(1);
  startEventInPast(f.event.id);
  expectError(await transfer(f.buyer.token, f.tickets[0].id, newEmail()), 409, 'transfer_closed');

  const c = await transferFixture(1);
  expectStatus(await cancelEvent(c.t.owner.token, c.t.org.id, c.event.id), 200);
  expectError(await transfer(c.buyer.token, c.tickets[0].id, newEmail()), 409, 'transfer_closed'); // beats ticket_void

  const d = await transferFixture(1);
  psql(`update events set status='draft' where id='${d.event.id}'`);
  expectError(await transfer(d.buyer.token, d.tickets[0].id, newEmail()), 409, 'transfer_closed');
});

test('ADD-2.4.9 a ticket transfers at most 3 times; the fourth is 409 transfer_limit_reached', async () => {
  const f = await transferFixture(1);
  const id = f.tickets[0].id;
  let holder = f.buyer;
  for (let n = 1; n <= 3; n++) {
    const next = await register();
    const r = await transfer(holder.token, id, next.email);
    expectStatus(r, 200);
    assert.equal(r.body.ticket.transfer_count, n);
    holder = next;
  }
  expectError(await transfer(holder.token, id, newEmail()), 409, 'transfer_limit_reached');
  assert.equal(ticketDb(id), `valid|${holder.email}|3`);
  expectStatus(await getTicket(holder.token, id), 200);
});

test('ADD-2.4.10 the old code stops working at once (404); the new code checks in', async () => {
  const f = await transferFixture(1);
  const k = f.tickets[0];
  const r = await transfer(f.buyer.token, k.id, newEmail());
  expectError(await checkIn(f.t.staff.token, f.t.org.id, f.event.id, k.code), 404, 'not_found');
  expectStatus(await checkIn(f.t.staff.token, f.t.org.id, f.event.id, codeOf(k.id)), 200);
  assert.equal(ticketDb(k.id).split('|')[0], 'checked_in');
});

test('ADD-2.4.11 /me/tickets follows the holder: new holder sees it, previous holder does not', async () => {
  const f = await transferFixture(2);
  const rcpt = await register();
  expectStatus(await transfer(f.buyer.token, f.tickets[0].id, rcpt.email), 200);
  const theirs = await meTickets(rcpt.token);
  assert.deepEqual(theirs.map((k) => k.id), [f.tickets[0].id]);
  assert.ok(typeof theirs[0].code === 'string');
  const mine = await meTickets(f.buyer.token);
  assert.deepEqual(mine.map((k) => k.id), [f.tickets[1].id]);
});

test('ADD-2.4.12 buyer sees the transferred ticket in the order without a code, with the new holder_email', async () => {
  const f = await transferFixture(2);
  const rcpt = await register();
  const r = await transfer(f.buyer.token, f.tickets[0].id, rcpt.email);
  expectStatus(r, 200);
  const g = await getOrder(f.buyer.token, f.order.id);
  expectStatus(g, 200);
  assert.equal(g.body.tickets.length, 2, 'the buyer still sees every ticket of the order');
  const moved = g.body.tickets.find((k: any) => k.id === f.tickets[0].id);
  const kept = g.body.tickets.find((k: any) => k.id === f.tickets[1].id);
  assert.ok(!moved.code, 'no code for a ticket someone else holds');
  assert.equal(moved.holder_email.toLowerCase(), rcpt.email.toLowerCase());
  assert.equal(kept.code, f.tickets[1].code);
  assert.equal(r.body.ticket.code, undefined, 'the transfer response never shows the new code to the old holder');
  assert.ok(!g.text.includes(codeOf(f.tickets[0].id)), 'the new code is nowhere in the buyer view');
  assert.ok(!g.text.includes(f.tickets[0].code), 'nor the old one');
  const orders = await api('GET', '/me/orders?limit=100', { token: f.buyer.token });
  expectStatus(orders, 200);
  assert.ok(!orders.text.includes(codeOf(f.tickets[0].id)), 'no new code in /me/orders');
  const mo = orders.body.items.find((o: any) => o.id === f.order.id);
  if (Array.isArray(mo.tickets)) {
    const m2 = mo.tickets.find((k: any) => k.id === f.tickets[0].id);
    assert.ok(!m2.code);
    assert.equal(m2.holder_email.toLowerCase(), rcpt.email.toLowerCase());
  }
});

test('ADD-2.4.13 org owner and staff see the current holder and the new code in attendees and CSV export', async () => {
  const f = await transferFixture(1);
  const to = newEmail();
  const r = await transfer(f.buyer.token, f.tickets[0].id, to);
  for (const who of [f.t.owner, f.t.staff]) {
    const a = await attendees(who.token, f.t.org.id, f.event.id, 'limit=100');
    expectStatus(a, 200);
    const row = a.body.items.find((x: any) => x.id === f.tickets[0].id || x.ticket_id === f.tickets[0].id);
    assert.equal(row.holder_email.toLowerCase(), to.toLowerCase());
    assert.equal(row.code, codeOf(f.tickets[0].id));
  }
  const csv = parseCsv((await exportCsv(f.t.owner.token, f.t.org.id, f.event.id)).text);
  const ei = csv[0]!.indexOf('email');
  assert.equal(csv[1]![ei]!.toLowerCase(), to.toLowerCase());
  expectError(await getTicket(f.t.owner.token, f.tickets[0].id), 404, 'not_found'); // GET stays holder only
});

test('ADD-2.4.14 ticket.transferred outbox row: ticket without code, from_email, to_email', async () => {
  const f = await transferFixture(1);
  subscribe(f.t.org.id, "'ticket.transferred'");
  const to = newEmail();
  const r = await transfer(f.buyer.token, f.tickets[0].id, to);
  expectStatus(r, 200);
  const rows = transferredOutbox(f.t.org.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].from_email.toLowerCase(), f.buyer.email.toLowerCase());
  assert.equal(rows[0].to_email.toLowerCase(), to.toLowerCase());
  assert.equal(rows[0].ticket.id, f.tickets[0].id);
  assert.ok(!('code' in rows[0].ticket), 'webhook data never carries the code');
  assert.equal(rows[0].ticket.transfer_count, 1);
  expectError(await transfer(f.buyer.token, f.tickets[0].id, newEmail()), 404, 'not_found'); // no longer the holder
  expectError(await transfer(f.t.outsider.token, f.tickets[0].id, newEmail()), 404, 'not_found');
  assert.equal(transferredOutbox(f.t.org.id).length, 1, 'failed transfers emit nothing');
});

test('ADD-2.4.15 a transferred ticket keeps its seat; refund goes to the buyer and voids it for the new holder', async () => {
  const f = await seatedEvent(4);
  const b = await register();
  const rcpt = await register();
  const paid = await paySeats(b.token, f.event.id, f.tt.id, ['A1', 'A2']);
  const k = paid.tickets.find((x: any) => x.seat === 'A2');
  const r = await transfer(b.token, k.id, rcpt.email);
  expectStatus(r, 200);
  assert.equal(r.body.ticket.seat, 'A2');
  assert.equal((await getTicket(rcpt.token, k.id)).body.ticket.seat, 'A2');
  expectStatus(await refund(f.t.owner.token, f.t.org.id, paid.order.id, [k.id]), 201);
  const g = await getTicket(rcpt.token, k.id);
  expectStatus(g, 200);
  assert.equal(g.body.ticket.status, 'void');
  expectError(await transfer(rcpt.token, k.id, newEmail()), 409, 'ticket_void');
});

test('ADD-2.4.16 transferring one ticket leaves its order siblings with the buyer', async () => {
  const f = await transferFixture(3);
  expectStatus(await transfer(f.buyer.token, f.tickets[1].id, newEmail()), 200);
  const mine = await meTickets(f.buyer.token);
  assert.deepEqual(mine.map((k) => k.id).sort(), [f.tickets[0].id, f.tickets[2].id].sort());
  expectStatus(await transfer(f.buyer.token, f.tickets[0].id, newEmail()), 200);
  assert.equal(ticketDb(f.tickets[2].id), `valid|${f.buyer.email}|0`);
});
