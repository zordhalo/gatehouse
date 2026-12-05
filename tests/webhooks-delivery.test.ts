// Step 08 rows T08-19, 26, 28..29, 31, 33..41, 52: what a receiver actually sees. Test stack only (WEBHOOK_TEST_STACK=1).
// One receiver per file on the host; every test uses its own path, its own tenant and its own webhook.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { api, buyTicket, cancelEvent, expectStatus, payOrder, refund, register, uniq, verifySignature } from './helpers.ts';
import { checkIn } from './checkin-helpers.ts';
import { cancelOrderHttp, join, joinMany, patchTt, soldOutTt } from './waitlist-helpers.ts';
import {
  addHook, ALL_EVENTS, buyAndPay, deliveriesOf, hasCodeKey, line, orgFixture, SKIP, sleep, startWebhookReceiver, waitDeliveries, warnIfSkipped,
  type RecordedHit, type WebhookReceiver,
} from './webhook-receiver.ts';

warnIfSkipped('tests/webhooks-delivery.test.ts');
const opts = { skip: SKIP };
let rx: WebhookReceiver;
before(async () => { if (!SKIP) rx = await startWebhookReceiver(); });
after(async () => { if (rx) await rx.close(); });
const newPath = () => `/${uniq()}`;
const typesOf = (hs: RecordedHit[]) => hs.map((h) => h.json?.type);
const TICKET_KEYS = ['checked_in_at', 'event_id', 'fee_cents', 'holder_email', 'holder_name', 'id', 'order_id', 'price_paid_cents', 'refunded_cents', 'seat', 'status', 'tax_cents', 'ticket_type_id', 'transfer_count']; // + Addendum B fields

test('T08-28 order.paid payload: envelope keys, data.order, data.tickets without codes, Z timestamp', opts, async () => {
  const f = await orgFixture();
  const path = newPath();
  await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
  const p = await buyAndPay(f, 2);
  const [hit] = await rx.waitFor(path, 1);
  assert.equal(hit!.method, 'POST');
  assert.deepEqual(Object.keys(hit!.json).sort(), ['created_at', 'data', 'id', 'type']);
  assert.equal(hit!.json.type, 'order.paid');
  assert.equal(typeof hit!.json.id, 'string');
  assert.ok(hit!.json.id.length > 0);
  assert.match(hit!.json.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  assert.equal(hit!.json.data.order.id, p.order.id);
  assert.equal(hit!.json.data.order.status, 'paid');
  assert.equal(hit!.json.data.tickets.length, 2);
  assert.deepEqual(hit!.json.data.tickets.map((k: any) => k.id).sort(), p.tickets.map((k: any) => k.id).sort());
  for (const k of hit!.json.data.tickets) {
    for (const key of TICKET_KEYS) assert.ok(key in k, `ticket.${key} missing`);
    assert.ok(!('code' in k), 'ticket code must not be sent');
  }
  for (const k of p.tickets) assert.ok(!hit!.raw.includes(k.code), 'ticket code leaked into the body');
});

test('T08-29 headers: json content type, integer timestamp near now, sha256= signature that verifies', opts, async () => {
  const f = await orgFixture();
  const path = newPath();
  const { secret } = await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
  await buyAndPay(f);
  const [hit] = await rx.waitFor(path, 1);
  assert.match(String(hit!.headers['content-type']), /application\/json/);
  const ts = String(hit!.headers['x-gatehouse-timestamp']);
  assert.match(ts, /^\d{10}$/);
  assert.ok(Math.abs(Number(ts) - Date.now() / 1000) < 15, `timestamp ${ts} is not near now`);
  assert.match(String(hit!.headers['x-gatehouse-signature']), /^sha256=[0-9a-f]{64}$/);
  assert.ok(verifySignature(secret, hit!.headers, hit!.raw), 'signature must verify against the raw body');
  assert.ok(!verifySignature(secret + 'x', hit!.headers, hit!.raw), 'a wrong secret must not verify');
  assert.ok(!verifySignature(secret, hit!.headers, hit!.raw + ' '), 'a changed body must not verify');
  assert.ok(!verifySignature(secret, { ...hit!.headers, 'x-gatehouse-timestamp': String(Number(ts) + 1) }, hit!.raw), 'a changed timestamp must not verify');
});

test('T08-31 signature covers the raw bytes: emoji, unicode, quotes and backslashes in the holder name', opts, async () => {
  const f = await orgFixture();
  const path = newPath();
  const { secret } = await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
  await buyAndPay(f, 1, 'Zoë "Q" \\ O\'Neil 😀   日本');
  const [hit] = await rx.waitFor(path, 1);
  assert.ok(verifySignature(secret, hit!.headers, hit!.raw), 'signature must verify against the exact string the receiver got');
  assert.ok(hit!.json, 'body must be valid JSON');
});

test('T08-33 two webhooks on one event share the event id; the next event has a different id', opts, async () => {
  const f = await orgFixture();
  const [p1, p2] = [newPath(), newPath()];
  const h1 = await addHook(f.t.owner.token, f.t.org.id, rx.url(p1), ['order.paid']);
  const h2 = await addHook(f.t.owner.token, f.t.org.id, rx.url(p2), ['order.paid']);
  assert.notEqual(h1.secret, h2.secret);
  await buyAndPay(f);
  const [a] = await rx.waitFor(p1, 1);
  const [b] = await rx.waitFor(p2, 1);
  assert.equal(a!.json.id, b!.json.id);
  assert.notEqual(a!.headers['x-gatehouse-signature'], b!.headers['x-gatehouse-signature'], 'each webhook signs with its own secret');
  assert.ok(verifySignature(h1.secret, a!.headers, a!.raw) && verifySignature(h2.secret, b!.headers, b!.raw));
  await buyAndPay(f);
  const [, a2] = await rx.waitFor(p1, 2);
  assert.notEqual(a2!.json.id, a!.json.id);
});

test('T08-26 deliveries list: one row per attempt, oldest first, exact fields, paginated, no body/url/secret', opts, async () => {
  const f = await orgFixture();
  const path = newPath();
  const { webhook, secret } = await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
  await buyAndPay(f);
  await buyAndPay(f);
  const hits = await rx.waitFor(path, 2);
  const rows = await waitDeliveries(f.t.owner.token, f.t.org.id, webhook.id, (r) => r.length >= 2);
  assert.equal(rows.length, 2, 'two successful events: one attempt row each');
  for (const r of rows) {
    assert.deepEqual(Object.keys(r).sort(), ['attempt', 'created_at', 'event_id', 'id', 'status_code', 'type']);
    assert.equal(r.type, 'order.paid');
    assert.equal(r.attempt, 1);
    assert.equal(r.status_code, 200);
    assert.match(r.created_at, /Z$/);
  }
  assert.ok(Date.parse(rows[0].created_at) <= Date.parse(rows[1].created_at), 'oldest first');
  assert.deepEqual(rows.map((r) => r.event_id).sort(), hits.map((h) => h.json.id).sort(), 'event_id is the id the receiver saw');
  const page1 = await api('GET', `/orgs/${f.t.org.id}/webhooks/${webhook.id}/deliveries?limit=1`, { token: f.t.owner.token });
  expectStatus(page1, 200);
  assert.equal(page1.body.items.length, 1);
  assert.ok(page1.body.next_cursor);
  const page2 = await api('GET', `/orgs/${f.t.org.id}/webhooks/${webhook.id}/deliveries?limit=1&cursor=${encodeURIComponent(page1.body.next_cursor)}`, { token: f.t.owner.token });
  expectStatus(page2, 200);
  assert.equal(page2.body.next_cursor, null);
  assert.notEqual(page2.body.items[0].id, page1.body.items[0].id);
  const text = JSON.stringify(rows);
  assert.ok(!text.includes(secret) && !text.includes(rx.url(path)) && !text.includes('"data"'), 'rows must not carry url, body or secret');
});

test('T08-35 order.refunded: data.order and data.refund; one delivery per refund', opts, async () => {
  const f = await orgFixture();
  const path = newPath();
  await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.refunded']);
  const p = await buyAndPay(f, 3);
  const r1 = await refund(f.t.owner.token, f.t.org.id, p.order.id, [p.tickets[0].id]);
  expectStatus(r1, 201);
  const r2 = await refund(f.t.owner.token, f.t.org.id, p.order.id, [p.tickets[1].id]);
  expectStatus(r2, 201);
  const hits = await rx.waitFor(path, 2);
  await sleep(1500);
  assert.equal(rx.hitsFor(path).length, 2, 'exactly one delivery per refund');
  for (const h of hits) {
    assert.equal(h.json.type, 'order.refunded');
    assert.equal(h.json.data.order.id, p.order.id);
    assert.ok(h.json.data.refund && typeof h.json.data.refund.id === 'string');
    assert.ok(!hasCodeKey(h.json));
  }
  assert.deepEqual(hits.map((h) => h.json.data.refund.id).sort(), [r1.body.refund.id, r2.body.refund.id].sort());
  assert.notEqual(hits[0]!.json.id, hits[1]!.json.id);
});

test('T08-36 ticket.checked_in: data.ticket is checked_in, has no code', opts, async () => {
  const f = await orgFixture();
  const path = newPath();
  await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['ticket.checked_in']);
  const p = await buyAndPay(f, 2);
  expectStatus(await checkIn(f.t.staff.token, f.t.org.id, f.event.id, p.tickets[0].code), 200);
  const [hit] = await rx.waitFor(path, 1);
  assert.equal(hit!.json.type, 'ticket.checked_in');
  assert.deepEqual(Object.keys(hit!.json.data), ['ticket']);
  assert.equal(hit!.json.data.ticket.id, p.tickets[0].id);
  assert.equal(hit!.json.data.ticket.status, 'checked_in');
  assert.ok(hit!.json.data.ticket.checked_in_at);
  assert.ok(!('code' in hit!.json.data.ticket));
  assert.ok(!hit!.raw.includes(p.tickets[0].code));
});

test('T08-37a waitlist.promoted: data.order is the pending promoted order, data.ticket_type_id is the type', opts, async () => {
  const sold = await soldOutTt(2, { mode: 'paid' });
  const path = newPath();
  await addHook(sold.t.owner.token, sold.t.org.id, rx.url(path), ['waitlist.promoted', 'order.paid']);
  await joinMany(sold.event.id, sold.tt.id, 1);
  expectStatus(await refund(sold.t.owner.token, sold.t.org.id, sold.orders[0].id, [sold.tickets[0]![0].id]), 201);
  const [hit] = await rx.waitFor(path, 1);
  assert.equal(hit!.json.type, 'waitlist.promoted');
  assert.equal(hit!.json.data.ticket_type_id, sold.tt.id);
  assert.equal(hit!.json.data.order.status, 'pending');
  await sleep(1000);
  assert.deepEqual(typesOf(rx.hitsFor(path)), ['waitlist.promoted'], 'a paid-type promotion is pending: no order.paid, no refund event (not subscribed)');
});

test('T08-37b free ticket type: a free order emits order.paid; a free promotion emits waitlist.promoted and order.paid', opts, async () => {
  const f = await orgFixture({ quantity: 1, price_cents: 0 });
  const path = newPath();
  await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid', 'waitlist.promoted']);
  const first = await buyAndPay(f);
  assert.equal(first.order.status, 'paid');
  const [h1] = await rx.waitFor(path, 1);
  assert.equal(h1!.json.type, 'order.paid');
  assert.equal(h1!.json.data.order.id, first.order.id);
  await joinMany(f.event.id, f.tt.id, 1);
  expectStatus(await patchTt(f.t.owner.token, f.t.org.id, f.event.id, f.tt.id, { quantity: 2 }), 200);
  await rx.waitFor(path, 3);
  await sleep(1000);
  const later = rx.hitsFor(path).slice(1);
  assert.deepEqual(typesOf(later).sort(), ['order.paid', 'waitlist.promoted']);
  const promoted = later.find((h) => h.json.type === 'waitlist.promoted')!;
  const paid = later.find((h) => h.json.type === 'order.paid')!;
  assert.equal(promoted.json.data.ticket_type_id, f.tt.id);
  assert.equal(paid.json.data.order.status, 'paid');
  assert.equal(paid.json.data.order.id, promoted.json.data.order.id);
});

test('T08-38 event cancel with 2 paid orders: two order.refunded arrive before event.cancelled', opts, async () => {
  const f = await orgFixture();
  const path = newPath();
  await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.refunded', 'event.cancelled']);
  const [a, b] = [await buyAndPay(f, 2), await buyAndPay(f, 1)];
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  await rx.waitFor(path, 3);
  await sleep(1500);
  const hits = rx.hitsFor(path);
  assert.equal(hits.length, 3, `expected 3 deliveries, got ${typesOf(hits)}`);
  assert.deepEqual(typesOf(hits), ['order.refunded', 'order.refunded', 'event.cancelled']);
  assert.deepEqual(hits.slice(0, 2).map((h) => h.json.data.order.id).sort(), [a.order.id, b.order.id].sort());
  assert.equal(hits[2]!.json.data.event.id, f.event.id);
  assert.equal(hits[2]!.json.data.event.status, 'cancelled');
});

test('T08-34 no ticket code in any body, all five event types', opts, async () => {
  const f = await orgFixture({ quantity: 3 });
  const path = newPath();
  await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ALL_EVENTS);
  const a = await buyAndPay(f, 2);
  const codes: string[] = a.tickets.map((k: any) => k.code);
  const holder = await register({ name: 'Holder' });
  const pend = await buyTicket(holder.token, f.event.id, line(f.tt.id));
  expectStatus(pend, 201);
  const waiter = await register({ name: 'Waiter' });
  expectStatus(await join(waiter.token, f.event.id, f.tt.id), 201);
  expectStatus(await cancelOrderHttp(holder.token, pend.body.order.id), 200); // promotes the waiter
  expectStatus(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, codes[0]), 200);
  expectStatus(await refund(f.t.owner.token, f.t.org.id, a.order.id, [a.tickets[1].id]), 201);
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  await rx.waitFor(path, 6); // paid, promoted, checked_in, refunded x2 (explicit + cancel), cancelled
  await sleep(1000);
  const hits = rx.hitsFor(path);
  assert.deepEqual([...new Set(typesOf(hits))].sort(), [...ALL_EVENTS].sort(), 'every event type must have been delivered');
  for (const h of hits) {
    assert.ok(!hasCodeKey(h.json), `a "code" key appears in ${h.json.type}: ${h.raw.slice(0, 300)}`);
    for (const c of codes) assert.ok(!h.raw.includes(c), `ticket code in ${h.json.type}`);
  }
});

test('T08-39 subscription filter: an order.paid-only webhook gets nothing for refunds and check-ins', opts, async () => {
  const f = await orgFixture();
  const [only, all] = [newPath(), newPath()];
  await addHook(f.t.owner.token, f.t.org.id, rx.url(only), ['order.paid']);
  await addHook(f.t.owner.token, f.t.org.id, rx.url(all), ALL_EVENTS);
  const p = await buyAndPay(f, 2);
  expectStatus(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, p.tickets[0].code), 200);
  expectStatus(await refund(f.t.owner.token, f.t.org.id, p.order.id, [p.tickets[1].id]), 201);
  await rx.waitFor(all, 3); // the unfiltered sentinel saw all three, so the filtered one had its chance
  await sleep(1000);
  assert.deepEqual(typesOf(rx.hitsFor(all)).sort(), ['order.paid', 'order.refunded', 'ticket.checked_in']);
  assert.deepEqual(typesOf(rx.hitsFor(only)), ['order.paid']);
});

test('T08-40 no backfill for events before registration, and no cross-org delivery', opts, async () => {
  const f = await orgFixture();
  const g = await orgFixture();
  const [mine, theirs] = [newPath(), newPath()];
  await buyAndPay(f); // before the webhook exists
  await addHook(f.t.owner.token, f.t.org.id, rx.url(mine), ['order.paid']);
  await addHook(g.t.owner.token, g.t.org.id, rx.url(theirs), ['order.paid']);
  const later = await buyAndPay(f);
  const other = await buyAndPay(g);
  await rx.waitFor(mine, 1);
  await rx.waitFor(theirs, 1);
  await sleep(1500);
  assert.equal(rx.hitsFor(mine).length, 1, 'no backfill');
  assert.equal(rx.hitsFor(mine)[0]!.json.data.order.id, later.order.id);
  assert.equal(rx.hitsFor(theirs).length, 1, 'no cross-org delivery');
  assert.equal(rx.hitsFor(theirs)[0]!.json.data.order.id, other.order.id);
});

test('T08-41 delivery is asynchronous: pay returns fast and the order is paid while the receiver hangs', opts, async () => {
  const f = await orgFixture();
  const path = newPath();
  rx.set(path, { delayMs: 6000 });
  await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
  const buyer = await register();
  const o = await buyTicket(buyer.token, f.event.id, line(f.tt.id));
  expectStatus(o, 201);
  const t0 = Date.now();
  const p = await payOrder(buyer.token, o.body.order.id);
  const ms = Date.now() - t0;
  expectStatus(p, 200);
  assert.equal(p.body.order.status, 'paid');
  assert.ok(ms < 500, `pay took ${ms} ms with a hanging receiver`);
  const [hit] = await rx.waitFor(path, 1, 10_000);
  assert.equal(hit!.json.data.order.id, o.body.order.id, 'the delivery still happens, later');
  const t1 = Date.now();
  expectStatus(await api('GET', `/orders/${o.body.order.id}`, { token: buyer.token }), 200);
  assert.ok(Date.now() - t1 < 500, 'reads stay fast while a delivery hangs');
});

test('T08-19 unresolvable hostname registers (201); the first attempt row has status_code null', opts, async () => {
  const f = await orgFixture();
  const { webhook } = await addHook(f.t.owner.token, f.t.org.id, `http://nope-${uniq()}.invalid/hook`, ['order.paid']);
  await buyAndPay(f);
  const rows = await waitDeliveries(f.t.owner.token, f.t.org.id, webhook.id, (r) => r.length >= 1);
  assert.equal(rows[0].attempt, 1);
  assert.equal(rows[0].status_code, null, 'no response: null, never 0 and never omitted');
  assert.ok('status_code' in rows[0]);
});

test('T08-52 an allow-listed host that resolves to a private address still delivers', opts, async () => {
  const f = await orgFixture();
  const path = newPath();
  const { webhook } = await addHook(f.t.owner.token, f.t.org.id, `http://HOST.docker.internal:${rx.port}${path}`, ['order.paid']);
  await buyAndPay(f);
  await rx.waitFor(path, 1);
  const rows = await waitDeliveries(f.t.owner.token, f.t.org.id, webhook.id, (r) => r.length >= 1);
  assert.equal(rows[0].status_code, 200);
  assert.equal((await deliveriesOf(f.t.owner.token, f.t.org.id, webhook.id)).length, 1);
});
