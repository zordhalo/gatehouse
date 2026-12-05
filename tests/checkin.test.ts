// Step 07 black-box rows T07-01..08: check-in. Every test uses a fresh tenant.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, cancelEvent, expectError, expectStatus, paidOrder, psql, publishedEvent, refund, register, setupTenant, createEvent, createTicketType } from './helpers.ts';
import { attendees, checkIn, importTickets, line, outbox, subscribe, ticketRow } from './checkin-helpers.ts';

const TICKET_KEYS = ['checked_in_at', 'code', 'event_id', 'fee_cents', 'holder_email', 'holder_name', 'id', 'order_id', 'price_paid_cents', 'refunded_cents', 'seat', 'status', 'tax_cents', 'ticket_type_id', 'transfer_count']; // + Addendum B fields

async function fixture(tt: Record<string, unknown> = {}, qty = 3) {
  const t = await setupTenant();
  const { event, tt: ticketType } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 1000, quantity: 50, ...tt });
  const buyer = await register({ name: 'Buyer Person' });
  const paid = await paidOrder(buyer.token, event.id, line(ticketType.id, qty));
  return { t, event, tt: ticketType, buyer, order: paid.order, tickets: paid.tickets as any[] };
}

test('T07-01 check in a valid ticket (owner, then staff on another ticket)', async () => {
  const f = await fixture();
  const [a, b] = f.tickets;
  const r = await checkIn(f.t.owner.token, f.t.org.id, f.event.id, a.code);
  expectStatus(r, 200);
  assert.deepEqual(Object.keys(r.body), ['ticket']);
  for (const k of TICKET_KEYS) assert.ok(k in r.body.ticket, `ticket.${k} missing`);
  assert.equal(r.body.ticket.id, a.id);
  assert.equal(r.body.ticket.order_id, f.order.id);
  assert.equal(r.body.ticket.event_id, f.event.id);
  assert.equal(r.body.ticket.ticket_type_id, f.tt.id);
  assert.equal(r.body.ticket.holder_email, f.buyer.email);
  assert.equal(r.body.ticket.code, a.code);
  assert.equal(r.body.ticket.status, 'checked_in');
  assert.match(r.body.ticket.checked_in_at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  const s = await checkIn(f.t.staff.token, f.t.org.id, f.event.id, b.code);
  expectStatus(s, 200);
  assert.equal(s.body.ticket.status, 'checked_in');
  const list = await attendees(f.t.owner.token, f.t.org.id, f.event.id);
  const byId = new Map(list.body.items.map((x: any) => [x.id, x]));
  assert.equal((byId.get(a.id) as any).status, 'checked_in');
  assert.equal((byId.get(a.id) as any).checked_in_at, r.body.ticket.checked_in_at);
  assert.equal((byId.get(b.id) as any).status, 'checked_in');
  assert.equal((byId.get(f.tickets[2].id) as any).status, 'valid');
});

test('T07-02 second check-in of the same code: 409 already_checked_in, checked_in_at unchanged', async () => {
  const f = await fixture();
  const code = f.tickets[0].code;
  const first = await checkIn(f.t.owner.token, f.t.org.id, f.event.id, code);
  expectStatus(first, 200);
  const before = ticketRow(f.tickets[0].id);
  expectError(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, code), 409, 'already_checked_in');
  expectError(await checkIn(f.t.staff.token, f.t.org.id, f.event.id, code), 409, 'already_checked_in');
  assert.equal(ticketRow(f.tickets[0].id), before);
  const row = (await attendees(f.t.owner.token, f.t.org.id, f.event.id)).body.items.find((x: any) => x.id === f.tickets[0].id);
  assert.equal(row.checked_in_at, first.body.ticket.checked_in_at);
});

test('T07-03 void tickets (refunded, voided by event cancel) answer 409 ticket_void', async () => {
  const f = await fixture();
  expectStatus(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.tickets[0].id]), 201);
  expectError(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, f.tickets[0].code), 409, 'ticket_void');
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  expectError(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, f.tickets[1].code), 409, 'ticket_void');
  expectError(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, f.tickets[0].code), 409, 'ticket_void');
});

test('T07-04 unknown code, other event same org, case and padding variants, other org: 404 not_found', async () => {
  const f = await fixture();
  const other = await publishedEvent(f.t.owner.token, f.t.org.id, { price_cents: 0, quantity: 10 });
  const buyer2 = await register();
  const p2 = await paidOrder(buyer2.token, other.event.id, line(other.tt.id, 1));
  const unknown = await checkIn(f.t.owner.token, f.t.org.id, f.event.id, 'no-such-code-' + 'x'.repeat(40));
  expectError(unknown, 404, 'not_found');
  const cross = await checkIn(f.t.owner.token, f.t.org.id, f.event.id, p2.tickets[0].code);
  expectError(cross, 404, 'not_found');
  assert.deepEqual(cross.body, unknown.body, 'unknown and other-event answers must be identical');
  const code = f.tickets[0].code as string;
  expectError(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, code.toUpperCase() === code ? code + 'x' : code.toUpperCase()), 404, 'not_found');
  expectError(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, ` ${code} `), 404, 'not_found');
  expectError(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, code.slice(0, -1)), 404, 'not_found');
  expectError(await checkIn(f.t.outsider.token, f.t.org.id, f.event.id, code), 404, 'not_found');
  // the other ticket was not touched by any of the above
  assert.equal(ticketRow(f.tickets[0].id), 'valid|');
  assert.equal(ticketRow(p2.tickets[0].id), 'valid|');
});

test('T07-05 body matrix: every malformed body is 400 validation_error', async () => {
  const f = await fixture();
  const bad: unknown[] = [undefined, null, 12345, '', 'a'.repeat(129), 'ab\u0000cd', ['x'], { a: 1 }, true];
  for (const code of bad) {
    const r = code === undefined
      ? await api('POST', `/orgs/${f.t.org.id}/events/${f.event.id}/check-in`, { token: f.t.owner.token, body: {} })
      : await checkIn(f.t.owner.token, f.t.org.id, f.event.id, code);
    expectError(r, 400, 'validation_error');
  }
  // body that is not JSON at all
  const r = await api('POST', `/orgs/${f.t.org.id}/events/${f.event.id}/check-in`, { token: f.t.owner.token, raw: 'not json', contentType: 'application/json' });
  expectError(r, 400, 'validation_error');
  // boundary: 128 chars is accepted as a lookup (404, not 400)
  expectError(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, 'a'.repeat(128)), 404, 'not_found');
  expectError(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, 'a'), 404, 'not_found');
});

test('T07-06 access and precedence', async () => {
  const f = await fixture();
  const code = f.tickets[0].code;
  const path = (orgId: string, eventId: string) => `/orgs/${orgId}/events/${eventId}/check-in`;
  expectStatus(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, code), 200);
  expectStatus(await checkIn(f.t.staff.token, f.t.org.id, f.event.id, f.tickets[1].code), 200);
  expectError(await checkIn(f.buyer.token, f.t.org.id, f.event.id, f.tickets[2].code), 404, 'not_found');
  expectError(await checkIn(f.t.outsider.token, f.t.org.id, f.event.id, f.tickets[2].code), 404, 'not_found');
  expectError(await checkIn(undefined, f.t.org.id, f.event.id, f.tickets[2].code), 401, 'unauthenticated');
  // event of another org in the path
  const t2 = await setupTenant();
  const e2 = await publishedEvent(t2.owner.token, t2.org.id);
  expectError(await checkIn(f.t.owner.token, f.t.org.id, e2.event.id, 'x'), 404, 'not_found');
  expectError(await checkIn(t2.owner.token, t2.org.id, f.event.id, f.tickets[2].code), 404, 'not_found');
  // malformed ids
  expectError(await api('POST', path('org_zzz', f.event.id), { token: f.t.owner.token, body: { code: 'x' } }), 404, 'not_found');
  expectError(await api('POST', path(f.t.org.id, 'evt_zzz'), { token: f.t.owner.token, body: { code: 'x' } }), 404, 'not_found');
  // 404 beats 400 for non-members; staff still gets 400
  expectError(await checkIn(f.t.outsider.token, f.t.org.id, f.event.id, 5), 404, 'not_found');
  expectError(await checkIn(f.t.staff.token, f.t.org.id, f.event.id, 5), 400, 'validation_error');
  assert.equal(ticketRow(f.tickets[2].id), 'valid|');
});

test('T07-07 imported comp ticket, free-order ticket and a draft-event import can be checked in', async () => {
  const f = await fixture({ price_cents: 0, quantity: 20 }, 1);
  expectStatus(await checkIn(f.t.staff.token, f.t.org.id, f.event.id, f.tickets[0].code), 200);
  const imp = await importTickets(f.t.owner.token, f.t.org.id, f.event.id, f.tt.name, 2);
  const r = await checkIn(f.t.owner.token, f.t.org.id, f.event.id, imp[0].code);
  expectStatus(r, 200);
  assert.equal(r.body.ticket.order_id, null);
  assert.equal(r.body.ticket.status, 'checked_in');
  // draft event with imported ticket
  const draft = await createEvent(f.t.owner.token, f.t.org.id);
  const dtt = await createTicketType(f.t.owner.token, f.t.org.id, draft.id, { name: 'Draft GA', quantity: 5 });
  const dimp = await importTickets(f.t.owner.token, f.t.org.id, draft.id, dtt.name, 1);
  expectStatus(await checkIn(f.t.owner.token, f.t.org.id, draft.id, dimp[0].code), 200);
});

test('T07-08 ticket.checked_in outbox: one row per check-in, no code in the payload, none on a 409', async () => {
  const f = await fixture();
  subscribe(f.t.org.id);
  const [a, b] = f.tickets;
  assert.equal(outbox(f.t.org.id, 'ticket.checked_in'), 0);
  expectStatus(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, a.code), 200);
  assert.equal(outbox(f.t.org.id, 'ticket.checked_in'), 1);
  expectError(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, a.code), 409, 'already_checked_in');
  expectError(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, 'unknown-code'), 404, 'not_found');
  assert.equal(outbox(f.t.org.id, 'ticket.checked_in'), 1);
  expectStatus(await checkIn(f.t.staff.token, f.t.org.id, f.event.id, b.code), 200);
  assert.equal(outbox(f.t.org.id, 'ticket.checked_in'), 2);
  const data = psql(`select string_agg(data::text, ' ') from webhook_events where org_id='${f.t.org.id}' and type='ticket.checked_in'`);
  for (const k of f.tickets) assert.ok(!data.includes(k.code), 'ticket code leaked into a webhook payload');
  assert.ok(data.includes(a.id), 'payload should identify the ticket by id');
});
