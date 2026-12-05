// Step 05 black-box rows T05-22..29: org ledger and its summary. Every test uses a fresh tenant.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  api, cancelEvent, createTicketType, expectError, expectStatus, fanOut, ledger, listAll, paidOrder, psql, publishedEvent,
  refund, register, setupTenant,
} from './helpers.ts';

const line = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

async function fixture(tt: Record<string, unknown> = {}) {
  const t = await setupTenant();
  const { event, tt: ticketType } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 1000, quantity: 100, ...tt });
  const buyer = await register({ name: 'Buyer' });
  return { t, event, tt: ticketType, buyer };
}
type F = Awaited<ReturnType<typeof fixture>>;
const buy = (f: F, qty = 1) => paidOrder(f.buyer.token, f.event.id, line(f.tt.id, qty));

test('T05-22 ledger access: owner 200, staff 403, non-member 404, attendee 404, no token 401', async () => {
  const f = await fixture();
  await buy(f);
  expectStatus(await ledger(f.t.owner.token, f.t.org.id), 200);
  expectError(await ledger(f.t.staff.token, f.t.org.id), 403, 'forbidden');
  expectError(await ledger(f.t.outsider.token, f.t.org.id), 404, 'not_found');
  expectError(await ledger(f.buyer.token, f.t.org.id), 404, 'not_found');
  expectError(await ledger(undefined, f.t.org.id), 401, 'unauthenticated');
  expectError(await ledger(f.t.owner.token, 'org_does_not_exist'), 404, 'not_found');
});

test('T05-23 entry shape and order: payment then refund, oldest first', async () => {
  const f = await fixture();
  const o = await buy(f, 2);
  const rf = await refund(f.t.owner.token, f.t.org.id, o.order.id, [o.tickets[0].id]);
  expectStatus(rf, 201);
  const r = await ledger(f.t.owner.token, f.t.org.id);
  expectStatus(r, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['items', 'next_cursor', 'summary']);
  assert.deepEqual(Object.keys(r.body.summary).sort(), ['fees_cents', 'gross_cents', 'net_cents', 'refunded_cents', 'tax_cents']);
  assert.equal(r.body.next_cursor, null);
  assert.equal(r.body.items.length, 2);
  const [pay, ref] = r.body.items;
  for (const e of r.body.items) {
    for (const k of ['id', 'order_id', 'type', 'amount_cents', 'created_at']) assert.ok(k in e, `entry lacks ${k}: ${JSON.stringify(e)}`);
    assert.ok(!('code' in e) && !('seq' in e) && !('refund_id' in e) && !('reason' in e), `internal field leaked: ${JSON.stringify(e)}`);
    assert.equal(typeof e.id, 'string');
    assert.match(e.created_at, /Z$/);
    assert.equal(e.order_id, o.order.id);
  }
  assert.deepEqual([pay.type, pay.amount_cents], ['payment', 2000]);
  assert.deepEqual([ref.type, ref.amount_cents], ['refund', 1000]);
  assert.ok(Date.parse(pay.created_at) <= Date.parse(ref.created_at));
  assert.notEqual(pay.id, ref.id);
  assert.deepEqual(r.body.summary, { gross_cents: 2000, refunded_cents: 1000, net_cents: 1000, fees_cents: 0, tax_cents: 0 });
});

test('T05-24 summary is identical on every page and matches independent sums', async () => {
  const f = await fixture();
  const a = await buy(f, 3); // 3000, refund 1000 below
  const b = await buy(f, 2); // 2000, refund all 2000
  await buy(f, 1); // 1000, untouched
  expectStatus(await refund(f.t.owner.token, f.t.org.id, a.order.id, [a.tickets[0].id]), 201);
  expectStatus(await refund(f.t.owner.token, f.t.org.id, b.order.id, b.tickets.map((k: any) => k.id)), 201);
  const expected = { gross_cents: 6000, refunded_cents: 3000, net_cents: 3000, fees_cents: 0, tax_cents: 0 };
  for (const limit of [1, 2, 3, 100]) {
    let cursor: string | null = null;
    let n = 0;
    do {
      const r = await ledger(f.t.owner.token, f.t.org.id, `limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      expectStatus(r, 200);
      assert.deepEqual(r.body.summary, expected, `summary on limit=${limit}`);
      assert.equal(r.body.summary.net_cents, r.body.summary.gross_cents - r.body.summary.refunded_cents);
      n += r.body.items.length;
      cursor = r.body.next_cursor;
    } while (cursor);
    assert.equal(n, 5, `limit=${limit} walks every entry`);
  }
});

test('T05-25 gross keeps refunded and event-cancelled orders; free orders add 0', async () => {
  const f = await fixture();
  const free = await createTicketType(f.t.owner.token, f.t.org.id, f.event.id, { name: 'Free', price_cents: 0, quantity: 10 });
  const a = await buy(f, 2);
  await buy(f, 1);
  await paidOrder(f.buyer.token, f.event.id, line(free.id, 3));
  expectStatus(await refund(f.t.owner.token, f.t.org.id, a.order.id, a.tickets.map((k: any) => k.id)), 201);
  let r = await ledger(f.t.owner.token, f.t.org.id);
  assert.deepEqual(r.body.summary, { gross_cents: 3000, refunded_cents: 2000, net_cents: 1000, fees_cents: 0, tax_cents: 0 });
  assert.equal(r.body.items.length, 3, 'free order has no ledger row');
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  r = await ledger(f.t.owner.token, f.t.org.id);
  assert.deepEqual(r.body.summary, { gross_cents: 3000, refunded_cents: 3000, net_cents: 0, fees_cents: 0, tax_cents: 0 });
});

test('T05-26 pagination: 30 entries by 7, limit edges, bad and foreign cursors', async () => {
  const f = await fixture({ price_cents: 100 });
  const rs = await fanOut(30, () => buy(f, 1));
  assert.ok(rs.every((x) => x.status === 'fulfilled'));
  const all = await listAll(`/orgs/${f.t.org.id}/ledger`, f.t.owner.token, 7);
  assert.equal(all.length, 30);
  assert.equal(new Set(all.map((e) => e.id)).size, 30, 'each entry exactly once');
  const times = all.map((e) => Date.parse(e.created_at));
  assert.deepEqual(times, [...times].sort((x, y) => x - y), 'oldest first');
  const first = await ledger(f.t.owner.token, f.t.org.id, 'limit=7');
  assert.equal(first.body.items.length, 7);
  assert.ok(first.body.next_cursor);
  for (const bad of ['0', '-1', 'abc']) expectError(await ledger(f.t.owner.token, f.t.org.id, `limit=${bad}`), 400, 'validation_error');
  const big = await ledger(f.t.owner.token, f.t.org.id, 'limit=1000');
  expectStatus(big, 200);
  assert.equal(big.body.items.length, 30);
  expectError(await ledger(f.t.owner.token, f.t.org.id, 'cursor=garbage'), 400, 'validation_error');
  const g = await fixture();
  await buy(g, 1); await buy(g, 1);
  const foreign = await ledger(g.t.owner.token, g.t.org.id, 'limit=1');
  assert.ok(foreign.body.next_cursor);
  expectError(await ledger(f.t.owner.token, f.t.org.id, `limit=7&cursor=${encodeURIComponent(foreign.body.next_cursor)}`), 400, 'validation_error');
  const mine = await api('GET', '/me/orders?limit=1', { token: f.buyer.token });
  assert.ok(mine.body.next_cursor);
  expectError(await ledger(f.t.owner.token, f.t.org.id, `cursor=${encodeURIComponent(mine.body.next_cursor)}`), 400, 'validation_error');
});

test('T05-27 DB append-only: UPDATE, DELETE and TRUNCATE are rejected', async () => {
  const f = await fixture();
  const o = await buy(f, 1);
  const id = psql(`select id from ledger where order_id='${o.order.id}'`);
  assert.ok(id);
  // Each statement is wrapped in a rolled-back transaction so a missing trigger can never damage other tests.
  const attempt = (sql: string): string => {
    try {
      execFileSync('docker', ['compose', 'exec', '-T', 'db', 'psql', '-U', 'gatehouse', '-d', 'gatehouse', '-v', 'ON_ERROR_STOP=1', '-tAc', `begin; ${sql}; rollback`], { encoding: 'utf8', stdio: 'pipe' });
    } catch (e: any) {
      return String(e.stderr ?? e.message);
    }
    return '';
  };
  for (const sql of [`update ledger set amount_cents = 1 where id='${id}'`, `delete from ledger where id='${id}'`, 'truncate ledger']) {
    const err = attempt(sql);
    assert.match(err, /ledger is append-only/, `"${sql}" was not rejected: ${err || 'succeeded'}`);
  }
  assert.equal(psql(`select amount_cents from ledger where id='${id}'`), '1000');
});

test('T05-28 empty org ledger', async () => {
  const t = await setupTenant();
  const r = await ledger(t.owner.token, t.org.id);
  expectStatus(r, 200);
  assert.deepEqual(r.body, { items: [], next_cursor: null, summary: { gross_cents: 0, refunded_cents: 0, net_cents: 0, fees_cents: 0, tax_cents: 0 } });
});

test('T05-29 tenants are isolated', async () => {
  const a = await fixture();
  const b = await fixture({ price_cents: 700 });
  const oa = await buy(a, 2);
  const ob = await buy(b, 3);
  const la = await ledger(a.t.owner.token, a.t.org.id);
  const lb = await ledger(b.t.owner.token, b.t.org.id);
  assert.deepEqual(la.body.items.map((e: any) => e.order_id), [oa.order.id]);
  assert.deepEqual(lb.body.items.map((e: any) => e.order_id), [ob.order.id]);
  assert.deepEqual(la.body.summary, { gross_cents: 2000, refunded_cents: 0, net_cents: 2000, fees_cents: 0, tax_cents: 0 });
  assert.deepEqual(lb.body.summary, { gross_cents: 2100, refunded_cents: 0, net_cents: 2100, fees_cents: 0, tax_cents: 0 });
  expectError(await ledger(a.t.owner.token, b.t.org.id), 404, 'not_found');
  expectError(await ledger(b.t.owner.token, a.t.org.id), 404, 'not_found');
  assert.equal(sum(la.body.items.map((e: any) => e.amount_cents)), 2000);
});
