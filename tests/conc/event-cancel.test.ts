// Step 05 concurrency rows T05-46, 47, 50 (51 needs a container restart and is skipped). Fresh tenant per test, <=100 parallel requests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, buyTicket, cancelEvent, expectStatus, fanOut, histogram, ledger, orgInvariants, payOrder, paidOrder, psql, publishedEvent, refund,
  register, setupTenant, type Res,
} from '../helpers.ts';

const line = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];
const settled = (xs: PromiseSettledResult<Res>[]): Res[] => xs.map((x) => { assert.equal(x.status, 'fulfilled', 'request rejected'); return (x as PromiseFulfilledResult<Res>).value; });
const noServerError = (rs: Res[]) => rs.forEach((r) => assert.ok(r.status < 500, `5xx: ${r.status} ${r.text.slice(0, 200)}`));
const clean = (orgId: string) => assert.deepEqual(orgInvariants(orgId), [], 'check-invariants.sql reports violations for this org');
const buyers = async (n: number) => settled(await fanOut(n, () => register().then((a) => ({ status: 201, body: a, text: '', headers: new Headers() }) as Res)))
  .map((r) => r.body as Awaited<ReturnType<typeof register>>);

test('T05-46 25 refunds race one cancel: only 201/409, every ticket voided and refunded exactly once', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 1000, quantity: 100, max_per_order: 50 });
  const buyer = await register();
  const paid = await paidOrder(buyer.token, event.id, line(tt.id, 25));
  const rs = settled(await fanOut(26, (i) => (i === 25
    ? cancelEvent(t.owner.token, t.org.id, event.id)
    : refund(t.owner.token, t.org.id, paid.order.id, [paid.tickets[i].id]))));
  noServerError(rs);
  const cancel = rs[25]!;
  expectStatus(cancel, 200);
  for (const r of rs.slice(0, 25)) {
    assert.ok(r.status === 201 || r.status === 409, `unexpected ${r.status} ${r.text.slice(0, 200)}`);
  }
  assert.equal(psql(`select count(*) from tickets where order_id='${paid.order.id}' and status='void'`), '25');
  assert.equal(psql(`select status from orders where id='${paid.order.id}'`), 'refunded');
  assert.equal(psql(`select count(*)||','||coalesce(sum(amount_cents),0) from ledger where order_id='${paid.order.id}' and type='refund'`).split(',')[1], '25000', 'each ticket refunded exactly once');
  assert.equal(psql(`select sum(amount_cents) from refunds where order_id='${paid.order.id}'`), '25000');
  const l = await ledger(t.owner.token, t.org.id);
  assert.deepEqual(l.body.summary, { gross_cents: 25000, refunded_cents: 25000, net_cents: 0, fees_cents: 0, tax_cents: 0 });
  assert.equal(psql(`select sold||','||held from ticket_types where id='${tt.id}'`), '0,0');
  clean(t.org.id);
});

test('T05-47 30 pays race one cancel: each order ends refunded or cancelled, gross equals the pays that won', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 700, quantity: 100 });
  const bs = await buyers(30);
  const created = settled(await fanOut(30, (i) => buyTicket(bs[i]!.token, event.id, line(tt.id, 1 + (i % 3)))));
  created.forEach((r) => expectStatus(r, 201));
  const rs = settled(await fanOut(31, (i) => (i === 30
    ? cancelEvent(t.owner.token, t.org.id, event.id)
    : payOrder(bs[i]!.token, created[i]!.body.order.id))));
  noServerError(rs);
  expectStatus(rs[30]!, 200);
  const pays = rs.slice(0, 30);
  let gross = 0;
  pays.forEach((r, i) => {
    const order = created[i]!.body.order;
    const status = psql(`select status from orders where id='${order.id}'`);
    if (r.status === 200) {
      gross += order.total_cents;
      assert.equal(status, 'refunded', 'pay won, then cancel refunded it');
    } else {
      assert.equal(r.status, 409, `unexpected ${r.status} ${r.text.slice(0, 200)}`);
      assert.equal(r.body.error.code, 'invalid_order_state');
      assert.equal(status, 'cancelled');
    }
  });
  const l = await ledger(t.owner.token, t.org.id);
  assert.deepEqual(l.body.summary, { gross_cents: gross, refunded_cents: gross, net_cents: 0, fees_cents: 0, tax_cents: 0 });
  assert.equal(psql(`select sold||','||held from ticket_types where id='${tt.id}'`), '0,0');
  clean(t.org.id);
});

test('T05-50 40 order creates race one cancel: 201 (then cancelled) or 404, nothing left pending or held', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 500, quantity: 100 });
  const bs = await buyers(40);
  const rs = settled(await fanOut(41, (i) => (i === 40
    ? cancelEvent(t.owner.token, t.org.id, event.id)
    : buyTicket(bs[i]!.token, event.id, line(tt.id, 1)))));
  noServerError(rs);
  expectStatus(rs[40]!, 200);
  const h = histogram(rs.slice(0, 40));
  assert.deepEqual(Object.keys(h).sort(), ['201', '404:not_found'].filter((k) => h[k]), JSON.stringify(h));
  for (const r of rs.slice(0, 40)) {
    if (r.status === 201) assert.equal(psql(`select status from orders where id='${r.body.order.id}'`), 'cancelled');
  }
  assert.equal(psql(`select count(*) from orders where event_id='${event.id}' and status='pending'`), '0');
  assert.equal(psql(`select sold||','||held from ticket_types where id='${tt.id}'`), '0,0');
  assert.equal((await api('GET', `/events/${event.id}`)).status, 404);
  clean(t.org.id);
});

// Restarting the api container is not allowed from this suite's runner; needs a manual or CI-only run.
test.skip('T05-51 docker compose restart api while cancelling an event with 2,000 orders', () => {});
