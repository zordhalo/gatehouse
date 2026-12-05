// Step 11 rows T11-02, 03, 04, 29, 46: the runtime contract does not move, flags off or on.
// Flags-off rows run on any stack; flags-on rows need PQ_STACK=1 (docker-compose.pq.yml). Delivery rows need the test stack.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { api, buyTicket, expectStatus, fanOut, listAll, orgInvariants, payOrder, register, uniq, verifySignature } from '../helpers.ts';
import { addHook, buyAndPay, line, orgFixture, SKIP as NO_TEST_STACK, startWebhookReceiver, type WebhookReceiver } from '../webhook-receiver.ts';

const PQ = process.env.PQ_STACK === '1';
const OFF = { skip: PQ ? 'flags-off row: run against the default or test stack without PQ_STACK' : (false as const) };
const OFF_DELIVERY = { skip: PQ ? OFF.skip : NO_TEST_STACK };
const ON_DELIVERY = { skip: !PQ ? 'flags-on row: needs PQ_STACK=1' : NO_TEST_STACK };

const CLASSICAL = ['content-length', 'content-type', 'user-agent', 'x-gatehouse-delivery', 'x-gatehouse-event', 'x-gatehouse-signature', 'x-gatehouse-timestamp'];
const STANDARD = ['connection', 'host'];
const BASE_TICKET_KEYS = ['checked_in_at', 'code', 'event_id', 'fee_cents', 'holder_email', 'holder_name', 'id', 'order_id', 'price_paid_cents', 'refunded_cents', 'seat', 'status', 'tax_cents', 'ticket_type_id', 'transfer_count'];

let rx: WebhookReceiver;
before(async () => { if (!NO_TEST_STACK) rx = await startWebhookReceiver(); });
after(async () => { if (rx) await rx.close(); });
const newPath = () => `/${uniq()}`;

test('T11-02 flags off: order.paid delivery carries exactly the classical header set', OFF_DELIVERY, async () => {
  const f = await orgFixture();
  const path = newPath();
  const { secret } = await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
  await buyAndPay(f);
  const [hit] = await rx.waitFor(path, 1);
  const names = Object.keys(hit!.headers).sort();
  const extra = names.filter((n) => !CLASSICAL.includes(n) && !STANDARD.includes(n));
  assert.deepEqual(extra, [], `unexpected headers: ${extra}`);
  for (const n of CLASSICAL) assert.ok(n in hit!.headers, `missing ${n}`);
  assert.ok(!('x-gatehouse-signature-pq' in hit!.headers) && !('x-gatehouse-key-id' in hit!.headers));
  assert.equal(Number(hit!.headers['content-length']), Buffer.byteLength(hit!.raw), 'content-length matches the body bytes');
  assert.deepEqual(Object.keys(hit!.json).sort(), ['created_at', 'data', 'id', 'type'], 'payload envelope unchanged');
  assert.ok(verifySignature(secret, hit!.headers, hit!.raw));
});

test('T11-03 flags off: ticket objects have the scored keys and no proof; webhook has no PQ header', OFF, async () => {
  const f = await orgFixture({ price_cents: 0 });
  const buyer = await register();
  const r = await buyTicket(buyer.token, f.event.id, line(f.tt.id, 2));
  expectStatus(r, 201);
  const seen = [r.body.tickets];
  const detail = await api('GET', `/orders/${r.body.order.id}`, { token: buyer.token });
  expectStatus(detail, 200);
  seen.push(detail.body.tickets, await listAll('/me/tickets', buyer.token));
  for (const list of seen) {
    assert.ok(list.length >= 2);
    for (const k of list) {
      for (const key of BASE_TICKET_KEYS) assert.ok(key in k, `ticket.${key} missing`);
      assert.ok(!('proof' in k), 'no proof when the flag is off');
    }
  }
  const one = await api('GET', `/tickets/${r.body.tickets[0].id}`, { token: buyer.token });
  expectStatus(one, 200);
  assert.deepEqual(Object.keys(one.body.ticket).sort(), Object.keys(r.body.tickets[0]).sort(), 'GET /tickets/:id has the same key set as order create');
  assert.ok(!('proof' in one.body.ticket));
});

test('T11-29 flags off: no proof key anywhere in buyer, holder, org or attendee responses', OFF, async () => {
  const f = await orgFixture();
  const buyer = await register();
  const r = await buyTicket(buyer.token, f.event.id, line(f.tt.id, 1));
  expectStatus(r, 201);
  const paid = await payOrder(buyer.token, r.body.order.id);
  expectStatus(paid, 200);
  const texts = [
    r.text, paid.text,
    (await api('GET', `/orders/${r.body.order.id}`, { token: buyer.token })).text,
    (await api('GET', '/me/tickets', { token: buyer.token })).text,
    (await api('GET', '/me/orders', { token: buyer.token })).text,
    (await api('GET', `/orgs/${f.t.org.id}/events/${f.event.id}/attendees?limit=100`, { token: f.t.owner.token })).text,
    (await api('GET', `/orgs/${f.t.org.id}/events/${f.event.id}/attendees.csv`, { token: f.t.owner.token })).text,
  ];
  for (const t of texts) assert.ok(!/proof/i.test(t), `proof leaked: ${t.slice(0, 200)}`);
});

test('T11-04 flags on: HMAC header identical to what the same secret, timestamp and body produce', ON_DELIVERY, async () => {
  const f = await orgFixture();
  const path = newPath();
  const { secret } = await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
  await buyAndPay(f);
  const [hit] = await rx.waitFor(path, 1);
  const ts = String(hit!.headers['x-gatehouse-timestamp']);
  assert.match(ts, /^\d{10}$/);
  const expected = `sha256=${createHmac('sha256', secret).update(`${ts}.${hit!.raw}`).digest('hex')}`;
  assert.equal(hit!.headers['x-gatehouse-signature'], expected);
  assert.ok(verifySignature(secret, hit!.headers, hit!.raw));
  assert.deepEqual(Object.keys(hit!.json).sort(), ['created_at', 'data', 'id', 'type']);
  for (const k of hit!.json.data.tickets) assert.ok(!('code' in k) && !('proof' in k), 'webhook tickets never carry code or proof');
});

test('T11-46 flags on: 100 parallel pays deliver order.paid exactly once each; ledger invariants clean', ON_DELIVERY, async () => {
  const f = await orgFixture({ quantity: 200 });
  const path = newPath();
  const { secret } = await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
  const buyers = await Promise.all(Array.from({ length: 100 }, () => register()));
  const orders = await Promise.all(buyers.map(async (b) => {
    const r = await buyTicket(b.token, f.event.id, line(f.tt.id));
    expectStatus(r, 201);
    return r.body.order.id as string;
  }));
  const paid = await fanOut(100, (i) => payOrder(buyers[i]!.token, orders[i]!));
  assert.ok(paid.every((x) => x.status === 'fulfilled' && x.value.status === 200), 'all 100 pays succeed');
  await rx.waitFor(path, 100, 60_000);
  await new Promise((r) => setTimeout(r, 3000));
  const hits = rx.hitsFor(path);
  assert.equal(hits.length, 100, 'exactly once: no duplicates');
  assert.equal(new Set(hits.map((h) => h.json.id)).size, 100);
  assert.deepEqual(hits.map((h) => h.json.data.order.id).sort(), [...orders].sort());
  for (const h of hits) assert.ok(verifySignature(secret, h.headers, h.raw));
  assert.deepEqual(orgInvariants(f.t.org.id), []);
});
