// Step 11 rows T11-25..28, 30, 31: optional offline ticket proof (PQ_TICKET_PROOF=on). Needs PQ_STACK=1.
// The webhook-exposure subtest additionally needs the test stack (WEBHOOK_TEST_STACK=1).
// Assumption: the proof is signed with the same ML-DSA key that GET /.well-known/gatehouse-webhook-keys publishes.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { api, buyTicket, cancelEvent, expectError, expectStatus, listAll, payOrder, refund, register, uniq } from '../helpers.ts';
import { checkIn } from '../checkin-helpers.ts';
import { joinMany, soldOutTt } from '../waitlist-helpers.ts';
import { addHook, ALL_EVENTS, buyAndPay, line, orgFixture, SKIP as NO_TEST_STACK, sleep, startWebhookReceiver, type WebhookReceiver } from '../webhook-receiver.ts';

const PQ = process.env.PQ_STACK === '1';
const opts = { skip: PQ ? false : 'needs PQ_STACK=1' } as const;
const wopts = { skip: !PQ ? 'needs PQ_STACK=1' : NO_TEST_STACK } as const;
const TCTX = Buffer.from('gatehouse-ticket-v1');
const WCTX = Buffer.from('gatehouse-webhook-v1');
const sha256hex = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const signedString = (id: string, eventId: string, code: string) => `gatehouse-ticket-v1|${id}|${eventId}|${sha256hex(code)}`;

let keys: { kid: string; pub: string }[] = [];
before(async () => { if (PQ) keys = (await api('GET', '/.well-known/gatehouse-webhook-keys')).body.keys; });
const pk = (pub: string) => crypto.createPublicKey({ key: Buffer.from(pub, 'base64url'), format: 'raw-public', asymmetricKeyType: 'ml-dsa-65' } as any);
/** Offline verification: only code, ids, proof and the public key. */
const verifyProof = (t: { id: string; event_id: string; code: string; proof: string }, over: Partial<{ id: string; event_id: string; code: string }> = {}, ctx = TCTX) => {
  const data = Buffer.from(signedString(over.id ?? t.id, over.event_id ?? t.event_id, over.code ?? t.code));
  return keys.some((k) => crypto.verify(null, data, { key: pk(k.pub), context: ctx } as any, Buffer.from(t.proof, 'base64url')));
};
const proven = (t: any) => { assert.equal(typeof t.proof, 'string', `ticket ${t.id} has no proof`); assert.ok(verifyProof(t), `proof for ${t.id} does not verify`); };


/** Buy and pay, then read the tickets from the buyer's order view: proofs live in read views, not in the stored
 *  create/pay bodies (gate A2). Same shape as buyAndPay. */
async function buyPayProven(f: Parameters<typeof buyAndPay>[0], qty = 1) {
  const r = await buyAndPay(f, qty);
  const d = await api('GET', `/orders/${r.order.id}`, { token: r.buyer.token });
  expectStatus(d, 200);
  return { ...r, tickets: d.body.tickets as any[] };
}

let rx: WebhookReceiver;
before(async () => { if (!wopts.skip) rx = await startWebhookReceiver(); });
after(async () => { if (rx) await rx.close(); });

test('T11-25 proof on order detail, /me/tickets and GET /tickets/:id (not create/pay: gate A2); verifies offline', opts, async () => {
  const free = await orgFixture({ price_cents: 0 });
  const b1 = await register();
  const created = await buyTicket(b1.token, free.event.id, line(free.tt.id, 2));
  expectStatus(created, 201);
  assert.equal(created.body.tickets.length, 2);
  // gate A2: create/pay bodies are stored for idempotency replays, so they carry no proofs; the read views do.
  assert.ok(!created.body.tickets.some((t: any) => 'proof' in t), 'no proof in the stored create response');
  (await listAll('/me/tickets', b1.token)).forEach(proven);

  const f = await orgFixture();
  const b2 = await register();
  const o = await buyTicket(b2.token, f.event.id, line(f.tt.id, 2));
  expectStatus(o, 201);
  assert.ok(!(o.body.tickets ?? []).some((t: any) => 'proof' in t), 'pending order has no tickets, so no proof');
  const paid = await payOrder(b2.token, o.body.order.id);
  expectStatus(paid, 200);
  assert.ok(!paid.body.tickets.some((t: any) => 'proof' in t), 'no proof in the pay response (gate A2)');
  const detail = await api('GET', `/orders/${o.body.order.id}`, { token: b2.token });
  expectStatus(detail, 200);
  detail.body.tickets.forEach(proven);
  const mine = await listAll('/me/tickets', b2.token);
  assert.equal(mine.length, 2);
  mine.forEach(proven);
  const one = await api('GET', `/tickets/${paid.body.tickets[0].id}`, { token: b2.token });
  expectStatus(one, 200);
  proven(one.body.ticket);
  assert.ok(verifyProof({ ...detail.body.tickets.find((t: any) => t.id === one.body.ticket.id), proof: one.body.ticket.proof }), 'a proof from one response is valid for the same ticket from another');
});

test('T11-26 proof never appears in attendees, CSV export or the check-in response', opts, async () => {
  const f = await orgFixture();
  const { tickets } = await buyPayProven(f, 2);
  assert.ok(tickets.every((t) => t.proof));
  const att = await api('GET', `/orgs/${f.t.org.id}/events/${f.event.id}/attendees?limit=100`, { token: f.t.owner.token });
  expectStatus(att, 200);
  const csv = await api('GET', `/orgs/${f.t.org.id}/events/${f.event.id}/attendees.csv`, { token: f.t.owner.token });
  expectStatus(csv, 200);
  const ci = await checkIn(f.t.owner.token, f.t.org.id, f.event.id, tickets[0].code);
  expectStatus(ci, 200);
  for (const [name, text] of [['attendees', att.text], ['csv', csv.text], ['check-in', ci.text]] as const) {
    assert.ok(!/proof/i.test(text), `${name} leaked proof`);
    for (const t of tickets) assert.ok(!text.includes(t.proof), `${name} leaked a proof value`);
  }
});

test('T11-26 proof never appears in any of the five webhook payload types', wopts, async () => {
  const path = `/${uniq()}`;
  const f = await orgFixture();
  await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ALL_EVENTS);
  const a = await buyPayProven(f, 2); // order.paid
  expectStatus(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, a.tickets[0].code), 200); // ticket.checked_in
  expectStatus(await refund(f.t.owner.token, f.t.org.id, a.order.id, [a.tickets[1].id]), 201); // order.refunded
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200); // event.cancelled (+ refunds)
  const sold = await soldOutTt(2, { mode: 'paid' }); // waitlist.promoted
  const path2 = `/${uniq()}`;
  await addHook(sold.t.owner.token, sold.t.org.id, rx.url(path2), ALL_EVENTS);
  await joinMany(sold.event.id, sold.tt.id, 1);
  expectStatus(await refund(sold.t.owner.token, sold.t.org.id, sold.orders[0].id, [sold.tickets[0]![0].id]), 201);
  await rx.waitFor(path2, 1);
  await rx.waitFor(path, 4);
  await sleep(1500);
  const hits = [...rx.hitsFor(path), ...rx.hitsFor(path2)];
  const types = new Set(hits.map((h) => h.json?.type));
  for (const t of ALL_EVENTS) assert.ok(types.has(t), `no ${t} delivery captured (got ${[...types]})`);
  for (const h of hits) assert.ok(!/proof/i.test(h.raw), `proof in ${h.json?.type} payload`);
});

test('T11-27 tamper: another code, ticket id or event id fails verification', opts, async () => {
  const f = await orgFixture();
  const { tickets } = await buyPayProven(f, 2);
  const [a, b] = tickets;
  assert.ok(verifyProof(a));
  assert.ok(!verifyProof(a, { code: b.code }), 'other code');
  assert.ok(!verifyProof(a, { id: b.id }), 'other ticket id');
  assert.ok(!verifyProof(a, { event_id: (await orgFixture()).event.id }), 'other event id');
  assert.ok(!verifyProof(a, {}, WCTX), 'webhook context must not verify a ticket proof');
  const flipped = Buffer.from(a.proof, 'base64url'); flipped[50] = flipped[50]! ^ 1;
  assert.ok(!verifyProof({ ...a, proof: flipped.toString('base64url') }), 'flipped proof bit');
});

test('T11-28 the proof does not reveal the code and cannot be used to check in', opts, async () => {
  const f = await orgFixture();
  const { tickets } = await buyPayProven(f, 1);
  const t = tickets[0];
  const raw = Buffer.from(t.proof, 'base64url');
  assert.equal(raw.length, 3309, 'a bare ML-DSA-65 signature');
  assert.ok(!raw.includes(Buffer.from(t.code)), 'code bytes are not inside the proof');
  assert.ok(!t.proof.includes(t.code));
  const s = signedString(t.id, t.event_id, t.code);
  assert.ok(s.includes(sha256hex(t.code)) && !s.includes(t.code), 'signed string holds only sha256(code)');
  for (const guess of [t.proof, sha256hex(t.code), t.id]) {
    const r = await checkIn(f.t.owner.token, f.t.org.id, f.event.id, guess);
    assert.ok(r.status === 404 || r.status === 400, `check-in with a derived value gave ${r.status}`);
  }
  expectStatus(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, t.code), 200); // the real code still works once
});

test('T11-30 void and checked-in tickets still verify offline; online check-in still refuses them', opts, async () => {
  const f = await orgFixture();
  const { order, tickets } = await buyPayProven(f, 2);
  expectStatus(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, tickets[0].code), 200);
  expectError(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, tickets[0].code), 409, 'already_checked_in');
  expectStatus(await refund(f.t.owner.token, f.t.org.id, order.id, [tickets[1].id]), 201);
  expectError(await checkIn(f.t.owner.token, f.t.org.id, f.event.id, tickets[1].code), 409, 'ticket_void');
  assert.ok(verifyProof(tickets[0]), 'checked-in ticket: authenticity only');
  assert.ok(verifyProof(tickets[1]), 'void ticket: authenticity only');
});

test('T11-31 an order of 50 tickets with proofs: 200, every proof verifies, body under 1 MB', opts, async () => {
  const f = await orgFixture({ quantity: 200, max_per_order: 50 });
  const buyer = await register();
  const o = await buyTicket(buyer.token, f.event.id, line(f.tt.id, 50));
  expectStatus(o, 201);
  const t0 = Date.now();
  const paid = await payOrder(buyer.token, o.body.order.id);
  const ms = Date.now() - t0;
  expectStatus(paid, 200);
  assert.equal(paid.body.tickets.length, 50);
  assert.ok(paid.text.length < 1024 * 1024, `body ${paid.text.length} bytes`);
  console.log(`T11-31 pay of 50 tickets with proofs: ${ms} ms, ${paid.text.length} bytes`);
  const d = await api('GET', `/orders/${o.body.order.id}`, { token: buyer.token }); // proofs come from the read view (gate A2)
  expectStatus(d, 200);
  assert.ok(d.text.length < 1024 * 1024, `detail body ${d.text.length} bytes`);
  d.body.tickets.forEach(proven);
  assert.equal((await listAll('/me/tickets', buyer.token)).length, 50);
});
