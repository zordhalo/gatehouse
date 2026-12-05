// Step 07 concurrency rows T07-43..46: check-in races. Fresh tenant per test, <=100 parallel requests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cancelEvent, expectStatus, fanOut, histogram, orgInvariants, paidOrder, psql, publishedEvent, refund, register, setupTenant, type Res,
} from '../helpers.ts';
import { checkIn, line, outbox, subscribe } from '../checkin-helpers.ts';

const settled = (xs: PromiseSettledResult<Res>[]): Res[] => xs.map((x) => { assert.equal(x.status, 'fulfilled', 'request rejected'); return (x as PromiseFulfilledResult<Res>).value; });
const noServerError = (rs: Res[]) => rs.forEach((r) => assert.ok(r.status < 500, `5xx: ${r.status} ${r.text.slice(0, 200)}`));
const clean = (orgId: string) => assert.deepEqual(orgInvariants(orgId), [], 'check-invariants.sql reports violations for this org');
const status = (id: string) => psql(`select status from tickets where id='${id}'`);

async function fixture(qty: number, price = 1000) {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { price_cents: price, quantity: 200, max_per_order: 50 });
  const buyer = await register();
  const paid = await paidOrder(buyer.token, event.id, line(tt.id, qty));
  return { t, event, tt, buyer, order: paid.order, tickets: paid.tickets as any[] };
}

test('T07-43 one code, 30 scanners: exactly one 200, 29 already_checked_in, one outbox row', async () => {
  const f = await fixture(2);
  subscribe(f.t.org.id);
  const code = f.tickets[0].code;
  const rs = settled(await fanOut(30, (i) => checkIn(i % 2 ? f.t.staff.token : f.t.owner.token, f.t.org.id, f.event.id, code)));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '200': 1, '409:already_checked_in': 29 });
  assert.equal(outbox(f.t.org.id, 'ticket.checked_in'), 1);
  assert.equal(status(f.tickets[0].id), 'checked_in');
  assert.equal(status(f.tickets[1].id), 'valid');
  assert.equal(psql(`select count(*) from tickets where id='${f.tickets[0].id}' and checked_in_at is not null`), '1');
  clean(f.t.org.id);
});

test('T07-44 30 codes each scanned twice at once: 30 x 200, 30 x already_checked_in', async () => {
  const f = await fixture(30);
  subscribe(f.t.org.id);
  const rs = settled(await fanOut(60, (i) => checkIn(f.t.staff.token, f.t.org.id, f.event.id, f.tickets[i % 30].code)));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '200': 30, '409:already_checked_in': 30 });
  assert.equal(psql(`select count(*) from tickets where event_id='${f.event.id}' and status='checked_in'`), '30');
  assert.equal(outbox(f.t.org.id, 'ticket.checked_in'), 30);
  clean(f.t.org.id);
});

test('T07-45 check-in vs refund on the same ticket (20 tickets x 2): each ends void XOR checked_in, results agree', async () => {
  const f = await fixture(20);
  const rs = settled(await fanOut(40, (i) => i < 20
    ? checkIn(f.t.staff.token, f.t.org.id, f.event.id, f.tickets[i].code)
    : refund(f.t.owner.token, f.t.org.id, f.order.id, [f.tickets[i - 20].id])));
  noServerError(rs);
  let voids = 0;
  for (let i = 0; i < 20; i++) {
    const ci = rs[i]!;
    const rf = rs[i + 20]!;
    const st = status(f.tickets[i].id);
    assert.ok(st === 'void' || st === 'checked_in', `ticket ${i} ended ${st}`);
    if (st === 'void') {
      voids++;
      assert.equal(rf.status, 201, `refund of void ticket ${i}: ${rf.text.slice(0, 200)}`);
      assert.equal(ci.status, 409, 'check-in lost');
      assert.equal(ci.body.error.code, 'ticket_void');
    } else {
      assert.equal(ci.status, 200, `check-in of checked_in ticket ${i}: ${ci.text.slice(0, 200)}`);
      assert.equal(rf.status, 409);
      assert.equal(rf.body.error.code, 'ticket_checked_in');
    }
  }
  assert.equal(psql(`select coalesce(sum(amount_cents),0) from ledger where order_id='${f.order.id}' and type='refund'`), String(voids * 1000));
  assert.equal(psql(`select sold from ticket_types where id='${f.tt.id}'`), String(20 - voids));
  clean(f.t.org.id);
});

test('T07-46 30 check-ins racing an event cancel: every ticket ends void, refunds cover every paid ticket', async () => {
  const f = await fixture(30);
  const rs = settled(await fanOut(31, (i) => i === 30
    ? cancelEvent(f.t.owner.token, f.t.org.id, f.event.id)
    : checkIn(f.t.staff.token, f.t.org.id, f.event.id, f.tickets[i].code)));
  noServerError(rs);
  expectStatus(rs[30]!, 200);
  const h = histogram(rs.slice(0, 30));
  const wins = h['200'] ?? 0;
  assert.equal(wins + (h['409:ticket_void'] ?? 0), 30, `check-ins are 200 (before the cancel) or ticket_void: ${JSON.stringify(h)}`);
  assert.equal(psql(`select count(*) from tickets where event_id='${f.event.id}' and status='void'`), '30', 'cancel voids checked-in tickets too');
  assert.equal(psql(`select coalesce(sum(amount_cents),0) from ledger where org_id='${f.t.org.id}' and type='refund'`), '30000');
  clean(f.t.org.id);
});
