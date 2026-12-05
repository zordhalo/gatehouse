// Step 07 black-box rows T07-09..15: attendee list, search, pagination, access. Fresh tenant per test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, expectError, expectStatus, listAll, paidOrder, publishedEvent, refund, register, setupTenant, uniq } from './helpers.ts';
import { HEADER, attendees, csvRows, importCsv, line, makeCsv, ok } from './checkin-helpers.ts';

async function base(tt: Record<string, unknown> = {}) {
  const t = await setupTenant();
  const { event, tt: ticketType } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 500, quantity: 400, max_per_order: 50, ...tt });
  return { t, event, tt: ticketType };
}
type F = Awaited<ReturnType<typeof base>>;
const imp = (f: F, rows: string[][]) => importCsv(f.t.owner.token, f.t.org.id, f.event.id, makeCsv([HEADER, ...rows]));
const q = async (f: F, query: string) => {
  const r = await attendees(f.t.owner.token, f.t.org.id, f.event.id, `q=${encodeURIComponent(query)}&limit=100`);
  expectStatus(r, 200);
  return r.body.items.map((x: any) => x.holder_name as string).sort();
};

test('T07-09 attendee list: every status incl. void, oldest first, buyer name vs CSV name, item fields', async () => {
  const f = await base();
  const buyer = await register({ name: 'Buyer Person' });
  const paid = await paidOrder(buyer.token, f.event.id, line(f.tt.id, 3));
  expectStatus(await refund(f.t.owner.token, f.t.org.id, paid.order.id, [paid.tickets[1].id]), 201);
  ok(await imp(f, [[`imp-${uniq()}@test.example`, 'Csv Person', f.tt.name], [`imp2-${uniq()}@test.example`, 'Second Csv', f.tt.name]]));
  const r = await attendees(f.t.owner.token, f.t.org.id, f.event.id);
  expectStatus(r, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['items', 'next_cursor']);
  assert.equal(r.body.next_cursor, null);
  assert.equal(r.body.items.length, 5);
  assert.deepEqual(r.body.items.slice(0, 3).map((x: any) => x.id), paid.tickets.map((x: any) => x.id), 'oldest first, purchases then imports');
  const keys = ['checked_in_at', 'code', 'created_at', 'holder_email', 'holder_name', 'id', 'order_id', 'seat', 'status', 'ticket_type', 'ticket_type_id'];
  for (const it of r.body.items) assert.deepEqual(Object.keys(it).sort(), keys);
  const [a, v, , c1, c2] = r.body.items;
  assert.equal(a.holder_name, 'Buyer Person');
  assert.equal(a.holder_email, buyer.email);
  assert.equal(a.order_id, paid.order.id);
  assert.equal(a.ticket_type, f.tt.name);
  assert.equal(a.ticket_type_id, f.tt.id);
  assert.equal(a.status, 'valid');
  assert.equal(a.checked_in_at, null);
  assert.match(a.created_at, /Z$/);
  assert.equal(v.status, 'void', 'void tickets are listed');
  assert.equal(c1.holder_name, 'Csv Person');
  assert.equal(c1.order_id, null);
  assert.equal(c2.holder_name, 'Second Csv');
  assert.ok(typeof c1.code === 'string' && c1.code.length >= 32);
});

test('T07-10 pagination over 120 tickets and bad limit/cursor values', async () => {
  const f = await base();
  ok(await imp(f, csvRows(f.tt.name, 120, 'pg')));
  const p1 = await attendees(f.t.owner.token, f.t.org.id, f.event.id);
  expectStatus(p1, 200);
  assert.equal(p1.body.items.length, 50);
  assert.ok(p1.body.next_cursor);
  const p2 = await attendees(f.t.owner.token, f.t.org.id, f.event.id, `cursor=${encodeURIComponent(p1.body.next_cursor)}`);
  const p3 = await attendees(f.t.owner.token, f.t.org.id, f.event.id, `cursor=${encodeURIComponent(p2.body.next_cursor)}`);
  assert.deepEqual([p2.body.items.length, p3.body.items.length, p3.body.next_cursor], [50, 20, null]);
  const all = [...p1.body.items, ...p2.body.items, ...p3.body.items].map((x: any) => x.id);
  assert.equal(new Set(all).size, 120, 'every ticket exactly once');
  assert.equal((await listAll(`/orgs/${f.t.org.id}/events/${f.event.id}/attendees`, f.t.owner.token, 7)).length, 120);
  for (const bad of ['0', '-1', 'abc', '1.5']) {
    expectError(await attendees(f.t.owner.token, f.t.org.id, f.event.id, `limit=${bad}`), 400, 'validation_error');
  }
  const big = await attendees(f.t.owner.token, f.t.org.id, f.event.id, 'limit=1000');
  expectStatus(big, 200);
  assert.equal(big.body.items.length, 100, 'limit over 100 clamps to 100');
  expectError(await attendees(f.t.owner.token, f.t.org.id, f.event.id, 'cursor=garbage'), 400, 'validation_error');
  const g = await base();
  ok(await imp(g, csvRows(g.tt.name, 5, 'other')));
  const foreign = await attendees(g.t.owner.token, g.t.org.id, g.event.id, 'limit=1');
  expectError(await attendees(f.t.owner.token, f.t.org.id, f.event.id, `limit=1&cursor=${encodeURIComponent(foreign.body.next_cursor)}`), 400, 'validation_error');
});

test('T07-11 ?q= is a case-insensitive substring on name and email; empty q returns all', async () => {
  const f = await base();
  const u = uniq();
  ok(await imp(f, [
    [`alice-${u}@test.example`, 'Alice Wonder', f.tt.name],
    ['carol@zzz.example', 'Carol Danvers', f.tt.name],
    ['dave@test.example', 'DAVE Grohl', f.tt.name],
  ]));
  assert.deepEqual(await q(f, 'alice'), ['Alice Wonder']);
  assert.deepEqual(await q(f, 'ALICE'), ['Alice Wonder']);
  assert.deepEqual(await q(f, 'wond'), ['Alice Wonder']);
  assert.deepEqual(await q(f, 'grohl'), ['DAVE Grohl']);
  assert.deepEqual(await q(f, 'GROHL'), ['DAVE Grohl']);
  assert.deepEqual(await q(f, 'zzz.EXAMPLE'), ['Carol Danvers']);
  assert.deepEqual(await q(f, `alice-${u}`), ['Alice Wonder'], 'imported holders match by email');
  assert.deepEqual(await q(f, 'nobody-matches-this'), []);
  assert.equal((await q(f, '')).length, 3);
  assert.equal((await q(f, 'e')).length, 3);
  // purchase holders match too (name = buyer's name)
  const buyer = await register({ name: 'Zelda Buyer' });
  await paidOrder(buyer.token, f.event.id, line(f.tt.id, 1));
  assert.deepEqual(await q(f, 'zelda'), ['Zelda Buyer']);
  assert.deepEqual(await q(f, buyer.email.toUpperCase()), ['Zelda Buyer']);
});

test('T07-12 LIKE metacharacters in q are literal', async () => {
  const f = await base();
  const u = uniq();
  const rows = ['100% Real', 'a_b', 'axb', 'back\\slash'].map((n, i) => [`m${i}-${u}@test.example`, n, f.tt.name]);
  ok(await imp(f, rows));
  assert.deepEqual(await q(f, '%'), ['100% Real']);
  assert.deepEqual(await q(f, '_'), ['a_b']);
  assert.deepEqual(await q(f, 'a_b'), ['a_b']);
  assert.deepEqual(await q(f, '\\'), ['back\\slash']);
  assert.deepEqual(await q(f, '%%'), []);
  assert.deepEqual(await q(f, 'a%b'), []);
  assert.deepEqual(await q(f, '100%'), ['100% Real']);
  assert.equal((await q(f, '')).length, 4);
});

test('T07-13 hostile q: no 500, injection strings match nothing, over-long/repeated/array q is 400, unicode folds', async () => {
  const f = await base();
  const u = uniq();
  ok(await imp(f, [
    [`e1-${u}@test.example`, 'Éva Longoria', f.tt.name],
    [`e2-${u}@test.example`, 'élan Vital', f.tt.name],
    [`e3-${u}@test.example`, '😀 Party', f.tt.name],
    [`e4-${u}@test.example`, '田中太郎', f.tt.name],
  ]));
  assert.deepEqual(await q(f, "' OR 1=1--"), []);
  assert.deepEqual(await q(f, '"; DROP TABLE tickets;--'), []);
  assert.deepEqual(await q(f, "') OR ('1'='1"), []);
  assert.equal((await q(f, '')).length, 4, 'table still intact');
  assert.deepEqual(await q(f, 'é'), ['Éva Longoria', 'élan Vital'].sort());
  assert.deepEqual(await q(f, 'É'), ['Éva Longoria', 'élan Vital'].sort());
  assert.deepEqual(await q(f, '😀'), ['😀 Party']);
  assert.deepEqual(await q(f, '田中'), ['田中太郎']);
  const path = (qs: string) => attendees(f.t.owner.token, f.t.org.id, f.event.id, qs);
  expectStatus(await path(`q=${'a'.repeat(100)}`), 200);
  expectError(await path(`q=${'a'.repeat(101)}`), 400, 'validation_error');
  expectError(await path('q=a&q=b'), 400, 'validation_error');
  expectError(await path('q[]=x'), 400, 'validation_error');
  const nul = await path('q=%00');
  assert.ok(nul.status < 500, `NUL in q must not 500, got ${nul.status}`);
  const big = await path(`q=${'z'.repeat(100_000)}`);
  assert.ok(big.status === 400 || big.status === 414 || big.status === 431, `100 KB q: ${big.status}`);
});

test('T07-14 a cursor issued for one q is 400 for another q (and for no q)', async () => {
  const f = await base();
  ok(await imp(f, csvRows(f.tt.name, 6, 'aa')));
  const first = await attendees(f.t.owner.token, f.t.org.id, f.event.id, 'q=aa&limit=2');
  expectStatus(first, 200);
  assert.ok(first.body.next_cursor);
  const cur = encodeURIComponent(first.body.next_cursor);
  expectStatus(await attendees(f.t.owner.token, f.t.org.id, f.event.id, `q=aa&limit=2&cursor=${cur}`), 200);
  expectError(await attendees(f.t.owner.token, f.t.org.id, f.event.id, `q=bb&limit=2&cursor=${cur}`), 400, 'validation_error');
  expectError(await attendees(f.t.owner.token, f.t.org.id, f.event.id, `limit=2&cursor=${cur}`), 400, 'validation_error');
});

test('T07-15 attendees access matrix', async () => {
  const f = await base();
  const buyer = await register();
  await paidOrder(buyer.token, f.event.id, line(f.tt.id, 1));
  expectStatus(await attendees(f.t.owner.token, f.t.org.id, f.event.id), 200);
  expectStatus(await attendees(f.t.staff.token, f.t.org.id, f.event.id), 200);
  expectError(await attendees(buyer.token, f.t.org.id, f.event.id), 404, 'not_found');
  expectError(await attendees(f.t.outsider.token, f.t.org.id, f.event.id), 404, 'not_found');
  expectError(await attendees(undefined, f.t.org.id, f.event.id), 401, 'unauthenticated');
  const t2 = await setupTenant();
  expectError(await attendees(t2.owner.token, t2.org.id, f.event.id), 404, 'not_found');
  expectError(await attendees(f.t.owner.token, f.t.org.id, 'evt_nope'), 404, 'not_found');
  expectError(await api('GET', `/orgs/${f.t.org.id}/events/${f.event.id}/attendees?limit=0`, { token: f.t.outsider.token }), 404, 'not_found');
});
