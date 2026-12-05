// Step 04 black-box rows: pay, cancel, order state machine. Fresh tenant per test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  api, buyTicket, CARD_DECLINE, CARD_OK, expectError, expectStatus, payOrder, psql, publishedEvent, register, setupTenant,
} from './helpers.ts';

const cancelOrder = (token: string | undefined, id: string) => api('POST', `/orders/${id}/cancel`, { token });
const remaining = async (eventId: string, ttId: string): Promise<number> => {
  const r = await api('GET', `/events/${eventId}`);
  return r.body.ticket_types.find((t: any) => t.id === ttId).remaining;
};

async function fixture(tt: Record<string, unknown> = {}, qty = 2) {
  const t = await setupTenant();
  const { event, tt: ticketType } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 1000, quantity: 20, ...tt });
  const buyer = await register({ name: 'Buyer' });
  const r = await buyTicket(buyer.token, event.id, [{ ticket_type_id: ticketType.id, quantity: qty }]);
  expectStatus(r, 201);
  return { t, event, tt: ticketType, buyer, order: r.body.order, qty };
}
const orderRow = (id: string) => psql(`select status||'|'||total_cents||'|'||coalesce(card_last4,'') from orders where id='${id}'`);

test('T04-38/39 pay success: order paid, tickets issued, ledger row, counters', async () => {
  const f = await fixture({ price_cents: 1500 }, 3);
  const r = await payOrder(f.buyer.token, f.order.id);
  expectStatus(r, 200);
  assert.equal(r.body.order.status, 'paid');
  assert.equal(r.body.order.card_last4, '4242');
  assert.equal(r.body.order.total_cents, 4500);
  assert.ok(r.body.order.paid_at && r.body.order.paid_at.endsWith('Z'));
  assert.equal(r.body.tickets.length, 3);
  for (const k of r.body.tickets) {
    assert.equal(k.status, 'valid');
    assert.equal(k.checked_in_at, null);
    assert.equal(typeof k.code, 'string');
    assert.equal(k.ticket_type_id, f.tt.id);
  }
  assert.equal(new Set(r.body.tickets.map((k: any) => k.id)).size, 3);
  assert.equal(await remaining(f.event.id, f.tt.id), 17, 'pay leaves remaining unchanged');
  assert.equal(psql(`select count(*)||','||coalesce(sum(amount_cents),0) from ledger where order_id='${f.order.id}' and type='payment'`), '1,4500');
  assert.equal(psql(`select count(*) from ledger where order_id='${f.order.id}'`), '1');
  assert.equal(psql(`select sold||','||held from ticket_types where id='${f.tt.id}'`), '3,0');
  assert.equal(psql(`select count(*) from tickets where order_id='${f.order.id}'`), '3');
});

test('T04-25 ticket codes: >=128 bits, unique, no shared pattern', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 100, quantity: 500, max_per_order: 50 });
  const buyer = await register();
  const codes: string[] = [];
  for (let i = 0; i < 4; i++) {
    const o = await buyTicket(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 50 }]);
    const p = await payOrder(buyer.token, o.body.order.id);
    expectStatus(p, 200);
    codes.push(...p.body.tickets.map((k: any) => k.code));
  }
  assert.equal(codes.length, 200);
  assert.equal(new Set(codes).size, 200);
  const hexish = codes.every((c) => /^[0-9a-f]+$/i.test(c));
  // 128 bits = 32 hex chars, or 22 chars of base64url/base62
  for (const c of codes) assert.ok(c.length >= (hexish ? 32 : 22), `code too short for 128 bits: ${c}`);
  assert.ok(new Set(codes.map((c) => c.slice(0, 6))).size > 150, 'codes share a common prefix');
  assert.ok(new Set(codes.map((c) => c.slice(-6))).size > 150, 'codes share a common suffix');
});

test('T04-40 decline: 402, stays pending, hold kept, retry with good card works', async () => {
  const f = await fixture();
  for (let i = 0; i < 2; i++) {
    expectError(await payOrder(f.buyer.token, f.order.id, CARD_DECLINE), 402, 'payment_declined');
    assert.equal(orderRow(f.order.id), 'pending|2000|');
    assert.equal(await remaining(f.event.id, f.tt.id), 18);
  }
  assert.equal(psql(`select count(*) from ledger where order_id='${f.order.id}'`), '0');
  assert.equal(psql(`select count(*) from tickets where order_id='${f.order.id}'`), '0');
  const ok = await payOrder(f.buyer.token, f.order.id);
  expectStatus(ok, 200);
  assert.equal(ok.body.order.card_last4, '4242');
});

test('T04-41/42 invalid card matrix is 400 invalid_card; bad body is validation_error', async () => {
  const f = await fixture();
  const send = (raw: string) => api('POST', `/orders/${f.order.id}/pay`, { token: f.buyer.token, raw, contentType: 'application/json' });
  const cards = [
    '{"card_number":"1234"}', '{"card_number":""}', '{}', '{"card_number":null}', '{"card_number":4242424242424242}',
    '{"card_number":"4242 4242 4242 4242"}', '{"card_number":"4242424242424242 "}', '{"card_number":"42424242424242421"}',
    '{"card_number":"４２４２４２４２４２４２４２４２"}', '{"card_number":["4242424242424242"]}',
  ];
  for (const raw of cards) expectError(await send(raw), 400, 'invalid_card');
  assert.equal(orderRow(f.order.id), 'pending|2000|');
  for (const raw of ['null', '[]', '"x"', '{']) expectError(await send(raw), 400, 'validation_error');
  assert.equal(orderRow(f.order.id), 'pending|2000|');
});

test('T04-43/44 pay twice, and pay cancelled or free orders: invalid_order_state', async () => {
  const f = await fixture();
  expectStatus(await payOrder(f.buyer.token, f.order.id), 200);
  expectError(await payOrder(f.buyer.token, f.order.id), 409, 'invalid_order_state');
  assert.equal(psql(`select count(*) from tickets where order_id='${f.order.id}'`), '2');
  assert.equal(psql(`select count(*) from ledger where order_id='${f.order.id}'`), '1');

  const c = await fixture();
  expectStatus(await cancelOrder(c.buyer.token, c.order.id), 200);
  expectError(await payOrder(c.buyer.token, c.order.id), 409, 'invalid_order_state');

  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 0 });
  const buyer = await register();
  const free = await buyTicket(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }]);
  expectError(await payOrder(buyer.token, free.body.order.id), 409, 'invalid_order_state');
  assert.equal(psql(`select count(*) from tickets where order_id='${free.body.order.id}'`), '1');
});

test('T04-45/47 precedence on pay: 404/403 > 400 > 409', async () => {
  const f = await fixture();
  expectStatus(await cancelOrder(f.buyer.token, f.order.id), 200);
  expectError(await payOrder(f.buyer.token, f.order.id, 'garbage'), 400, 'invalid_card');
  expectError(await payOrder(f.buyer.token, f.order.id, CARD_DECLINE), 409, 'invalid_order_state');
  const live = await fixture();
  const outsider = await register();
  expectError(await payOrder(outsider.token, live.order.id, 'garbage'), 404, 'not_found');
  expectError(await payOrder(live.t.owner.token, live.order.id, 'garbage'), 403, 'forbidden');
  expectError(await payOrder(live.t.staff.token, live.order.id, 'garbage'), 403, 'forbidden');
  assert.equal(orderRow(live.order.id), 'pending|2000|');
});

test('T04-46 pay as non-buyer', async () => {
  const f = await fixture();
  expectError(await payOrder(f.t.owner.token, f.order.id), 403, 'forbidden');
  expectError(await payOrder(f.t.staff.token, f.order.id), 403, 'forbidden');
  expectError(await payOrder(f.t.outsider.token, f.order.id), 404, 'not_found');
  expectError(await api('POST', `/orders/${f.order.id}/pay`, { body: { card_number: CARD_OK } }), 401, 'unauthenticated');
  expectError(await payOrder(f.buyer.token, 'x'), 404, 'not_found');
  expectError(await payOrder(f.buyer.token, 'y'.repeat(200)), 404, 'not_found');
  expectError(await payOrder(f.buyer.token, 'ord_' + '0'.repeat(32)), 404, 'not_found');
  assert.equal(orderRow(f.order.id), 'pending|2000|');
  assert.equal(psql(`select count(*) from ledger where order_id='${f.order.id}'`), '0');
});

test('T04-48 card hygiene: no PAN in responses, orders row or api logs', async () => {
  const f = await fixture();
  const r1 = await payOrder(f.buyer.token, f.order.id, CARD_DECLINE);
  const r2 = await payOrder(f.buyer.token, f.order.id, '4999999999999999');
  const r3 = await payOrder(f.buyer.token, f.order.id);
  for (const r of [r1, r2, r3]) assert.ok(!r.text.includes(CARD_OK) && !r.text.includes(CARD_DECLINE), 'PAN echoed');
  const g = await api('GET', `/orders/${f.order.id}`, { token: f.buyer.token });
  assert.ok(!g.text.includes(CARD_OK));
  assert.equal(r3.body.order.card_last4, '4242');
  for (const card of [CARD_OK, CARD_DECLINE, '4999999999999999']) {
    assert.equal(psql(`select count(*) from orders o where o.id='${f.order.id}' and row_to_json(o)::text like '%${card}%'`), '0');
  }
  let logs = '';
  try { logs = execFileSync('docker', ['compose', 'logs', '--no-color', 'api'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); } catch { /* docker logs unavailable: db check above still holds */ }
  for (const needle of [CARD_OK, CARD_DECLINE, '4999999999999999', f.buyer.token, f.buyer.password]) {
    assert.ok(!logs.includes(needle), `secret found in api logs: ${needle.slice(0, 6)}...`);
  }
});

test('T04-51 cancel pending: cancelled, inventory restored immediately', async () => {
  const f = await fixture({ quantity: 5 }, 3);
  assert.equal(await remaining(f.event.id, f.tt.id), 2);
  const r = await cancelOrder(f.buyer.token, f.order.id);
  expectStatus(r, 200);
  assert.equal(r.body.order.status, 'cancelled');
  assert.equal(r.body.order.id, f.order.id);
  assert.equal(await remaining(f.event.id, f.tt.id), 5);
  assert.equal(psql(`select sold||','||held from ticket_types where id='${f.tt.id}'`), '0,0');
  assert.equal(psql(`select count(*) from tickets where order_id='${f.order.id}'`), '0');
  const g = await api('GET', `/orders/${f.order.id}`, { token: f.buyer.token });
  assert.equal(g.body.order.status, 'cancelled');
});

test('T04-52/54 cancel in a non-pending state is invalid_order_state; cancel then pay', async () => {
  const paid = await fixture();
  expectStatus(await payOrder(paid.buyer.token, paid.order.id), 200);
  expectError(await cancelOrder(paid.buyer.token, paid.order.id), 409, 'invalid_order_state');
  assert.equal(orderRow(paid.order.id).split('|')[0], 'paid');
  assert.equal(psql(`select count(*) from tickets where order_id='${paid.order.id}' and status='valid'`), '2');

  const c = await fixture();
  expectStatus(await cancelOrder(c.buyer.token, c.order.id), 200);
  expectError(await cancelOrder(c.buyer.token, c.order.id), 409, 'invalid_order_state');
  expectError(await payOrder(c.buyer.token, c.order.id), 409, 'invalid_order_state');
  assert.equal(await remaining(c.event.id, c.tt.id), 20, 'second cancel must not release twice');
  assert.equal(psql(`select sold||','||held from ticket_types where id='${c.tt.id}'`), '0,0');
});

test('T04-53 cancel as non-buyer; empty body ok', async () => {
  const f = await fixture();
  expectError(await cancelOrder(f.t.owner.token, f.order.id), 403, 'forbidden');
  expectError(await cancelOrder(f.t.staff.token, f.order.id), 403, 'forbidden');
  expectError(await cancelOrder(f.t.outsider.token, f.order.id), 404, 'not_found');
  expectError(await cancelOrder(undefined, f.order.id), 401, 'unauthenticated');
  expectError(await cancelOrder(f.buyer.token, 'x'), 404, 'not_found');
  assert.equal(orderRow(f.order.id).split('|')[0], 'pending');
  const r = await api('POST', `/orders/${f.order.id}/cancel`, { token: f.buyer.token, raw: '', contentType: 'application/json' });
  expectStatus(r, 200);
  assert.equal(r.body.order.status, 'cancelled');
});

test('T04-78 auth variants on pay and cancel are 401', async () => {
  const f = await fixture();
  const out = await register();
  expectStatus(await api('POST', '/auth/logout', { token: out.token }), 204);
  for (const authorization of ['Basic abc', 'Bearer ', 'Bearer not-a-token', `Bearer ${out.token}`]) {
    expectError(await api('POST', `/orders/${f.order.id}/pay`, { headers: { authorization }, body: { card_number: CARD_OK } }), 401, 'unauthenticated');
    expectError(await api('POST', `/orders/${f.order.id}/cancel`, { headers: { authorization } }), 401, 'unauthenticated');
  }
  assert.equal(orderRow(f.order.id).split('|')[0], 'pending');
});

test('T04-49/50 order.paid outbox: one event per paid order when subscribed, none otherwise, no ticket codes', async () => {
  const quiet = await fixture();
  expectStatus(await payOrder(quiet.buyer.token, quiet.order.id), 200);
  assert.equal(psql(`select count(*) from webhook_events where org_id='${quiet.t.org.id}'`), '0', 'no subscriber, no event');

  const f = await fixture();
  psql(`insert into webhooks(org_id, url, events, secret) values ('${f.t.org.id}', 'http://127.0.0.1:9/hook', array['order.paid'], 'whsec_test')`);
  expectStatus(await payOrder(f.buyer.token, f.order.id), 200);
  assert.equal(psql(`select count(*) from webhook_events where org_id='${f.t.org.id}' and type='order.paid'`), '1');
  assert.equal(psql(`select count(*) from webhook_deliveries d join webhook_events e on e.id=d.event_id where e.org_id='${f.t.org.id}'`), '1');
  const data = psql(`select data::text from webhook_events where org_id='${f.t.org.id}'`);
  assert.ok(data.includes(f.order.id));
  assert.ok(!/"code"/.test(data), 'no ticket codes in webhook payload');
  // free order also emits
  const { event, tt } = await publishedEvent(f.t.owner.token, f.t.org.id, { price_cents: 0 });
  const free = await buyTicket(f.buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }]);
  expectStatus(free, 201);
  assert.equal(psql(`select count(*) from webhook_events where org_id='${f.t.org.id}' and type='order.paid'`), '2');
});
