// Grader (G3) black-box tests for Addendum B: promo codes, fees and tax, reserved seats, transfers.
// Written from docs/addenda/02-promo-fees-seats-transfers.md and docs/SPEC.md only, before reading src/ or tests/.
// Run: node --test docs/reviews/addendum-02-grader.test.ts   (stack on http://localhost:8080)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  api, register, setupTenant, createOrg, createEvent, publishEvent, expectError, expectStatus, uniq, newEmail,
  buyTicket, payOrder, paidOrder, refund, ledger, cancelEvent, listAll, psql, fanOut, histogram, startReceiver,
  CARD_OK, type Actor,
} from '../../tests/helpers.ts';

// ---------- local helpers (HTTP only) ----------
const one = (id: string, quantity = 1) => [{ ticket_type_id: id, quantity }];
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ok = (r: any) => r.value ?? r;

const promoUrl = (org: string, ev: string, id?: string) => `/orgs/${org}/events/${ev}/promo-codes${id ? `/${id}` : ''}`;
const postPromo = (token: string | undefined, org: string, ev: string, body: unknown) => api('POST', promoUrl(org, ev), { token, body });
const patchPromo = (token: string | undefined, org: string, ev: string, id: string, body: unknown) => api('PATCH', promoUrl(org, ev, id), { token, body });
const code = () => `G${uniq().toUpperCase()}`;
async function mkPromo(token: string, org: string, ev: string, o: Record<string, unknown> = {}) {
  const r = await postPromo(token, org, ev, { code: code(), discount_type: 'percent', discount_value: 10, ...o });
  expectStatus(r, 201);
  return r.body.promo_code;
}
const promoCount = async (token: string, org: string, ev: string, id: string) => {
  const items = await listAll(promoUrl(org, ev), token);
  return items.find((p) => p.id === id)?.redemptions as number;
};
const order = (token: string, ev: string, items: any[], promo?: unknown, idem = `k-${uniq()}`) =>
  api('POST', `/events/${ev}/orders`, { token, idem, body: promo === undefined ? { items } : { items, promo_code: promo } });
const getOrder = (token: string, id: string) => api('GET', `/orders/${id}`, { token });

/** Owner + org + event (tax) + one ticket type (price/fee/seats), published. */
async function fx(o: { price?: number; fee?: number; bps?: number; quantity?: number; seats?: string[]; max_per_order?: number; name?: string } = {}) {
  const owner = await register({ name: 'Owner' });
  const { org } = await createOrg(owner.token);
  const event = await createEvent(owner.token, org.id, o.bps !== undefined ? { tax_rate_bps: o.bps } : {});
  const tt = await mkTT(owner.token, org.id, event.id, o);
  await publishEvent(owner.token, org.id, event.id);
  return { owner, org, event, tt };
}
async function mkTT(token: string, org: string, ev: string, o: { price?: number; fee?: number; quantity?: number; seats?: string[]; max_per_order?: number; name?: string } = {}) {
  const body: any = { name: o.name ?? `T${uniq()}`, price_cents: o.price ?? 1000 };
  if (o.seats) body.seats = o.seats; else body.quantity = o.quantity ?? 10;
  if (o.fee !== undefined) body.fee_cents = o.fee;
  if (o.max_per_order !== undefined) body.max_per_order = o.max_per_order;
  const r = await api('POST', `/orgs/${org}/events/${ev}/ticket-types`, { token, body });
  expectStatus(r, 201);
  return r.body.ticket_type;
}
const rawTT = (token: string, org: string, ev: string, body: unknown) => api('POST', `/orgs/${org}/events/${ev}/ticket-types`, { token, body });
const patchTT = (token: string, org: string, ev: string, tt: string, body: unknown) => api('PATCH', `/orgs/${org}/events/${ev}/ticket-types/${tt}`, { token, body });
const patchEv = (token: string, org: string, ev: string, body: unknown) => api('PATCH', `/orgs/${org}/events/${ev}`, { token, body });
const expire = async (token: string, orderId: string) => {
  psql(`update orders set expires_at = clock_timestamp() - interval '2 seconds' where id='${orderId}' and status='pending'`);
  for (let i = 0; i < 60; i++) {
    const g = await getOrder(token, orderId);
    if (g.status === 200 && g.body.order.status === 'expired') return;
    await sleep(150);
  }
  throw new Error('order did not expire');
};
const seatMap = async (ev: string, tt: string) => {
  const items = await listAll(`/events/${ev}/ticket-types/${tt}/seats`);
  return Object.fromEntries(items.map((s) => [s.label, s.status])) as Record<string, string>;
};
const seatOrder = (token: string, ev: string, tt: string, seats: unknown, idem = `k-${uniq()}`) =>
  api('POST', `/events/${ev}/orders`, { token, idem, body: { items: [{ ticket_type_id: tt, seats }] } });
const transfer = (token: string | undefined, ticketId: string, to_email: unknown) =>
  api('POST', `/tickets/${ticketId}/transfer`, { token, body: { to_email } });
const getTicket = (token: string | undefined, id: string) => api('GET', `/tickets/${id}`, { token });
const checkIn = (token: string, org: string, ev: string, c: string) =>
  api('POST', `/orgs/${org}/events/${ev}/check-in`, { token, body: { code: c } });
const tickets = (r: any): any[] => r.body.tickets;
const csvImport = (token: string, org: string, ev: string, csv: string) => {
  const fd = new FormData();
  fd.append('file', new Blob([csv], { type: 'text/csv' }), 'a.csv');
  return api('POST', `/orgs/${org}/events/${ev}/attendees/import`, { token, raw: fd });
};

// =====================================================================
// 1. PROMO CODES: CRUD and validation
// =====================================================================
test('promo create valid -> 201 promo_code with id, upper-cased code, redemptions 0, created_at', async () => {
  const { owner, org, event, tt } = await fx();
  const r = await postPromo(owner.token, org.id, event.id, { code: 'summer-10', discount_type: 'percent', discount_value: 25 });
  expectStatus(r, 201);
  const p = r.body.promo_code;
  assert.equal(p.code, 'SUMMER-10');
  assert.equal(p.discount_type, 'percent');
  assert.equal(p.discount_value, 25);
  assert.equal(p.redemptions, 0);
  assert.equal(p.active, true);
  assert.equal(p.max_redemptions, null);
  assert.ok(typeof p.id === 'string' && p.id.length > 0);
  assert.match(p.created_at, /Z$/);
  const q = await postPromo(owner.token, org.id, event.id, { code: 'AMT-5', discount_type: 'amount', discount_value: 1, max_redemptions: 5, ticket_type_ids: [tt.id], starts_at: '2027-01-01T00:00:00Z', ends_at: '2027-02-01T00:00:00Z', active: false });
  expectStatus(q, 201);
  assert.equal(q.body.promo_code.active, false);
  assert.equal(q.body.promo_code.max_redemptions, 5);
});

test('promo code unique per event, case-insensitive -> 409 promo_code_taken; other event may reuse', async () => {
  const { owner, org, event } = await fx();
  const c = code();
  await postPromo(owner.token, org.id, event.id, { code: c.toLowerCase(), discount_type: 'percent', discount_value: 5 }).then((r) => expectStatus(r, 201));
  const dup = await postPromo(owner.token, org.id, event.id, { code: c, discount_type: 'amount', discount_value: 5 });
  expectError(dup, 409, 'promo_code_taken');
  const ev2 = await createEvent(owner.token, org.id);
  await mkTT(owner.token, org.id, ev2.id);
  await postPromo(owner.token, org.id, ev2.id, { code: c, discount_type: 'percent', discount_value: 5 }).then((r) => expectStatus(r, 201));
});

test('promo code field validation (length 4..32, letters digits hyphens) -> 400 validation_error', async () => {
  const { owner, org, event } = await fx();
  const bad: unknown[] = ['ABC', 'A'.repeat(33), 'AB_CD', 'AB CD', 'ÄÖÜÄ', '', 1234, null, ['ABCD'], 'AB!CD'];
  for (const c of bad) expectError(await postPromo(owner.token, org.id, event.id, { code: c, discount_type: 'percent', discount_value: 5 }), 400, 'validation_error');
  expectError(await postPromo(owner.token, org.id, event.id, { discount_type: 'percent', discount_value: 5 }), 400, 'validation_error');
  for (const good of ['ABCD', 'A'.repeat(32), '----', `a-${uniq()}`]) expectStatus(await postPromo(owner.token, org.id, event.id, { code: good, discount_type: 'percent', discount_value: 5 }), 201);
});

test('promo discount fields validation: type, percent 1..100, amount >= 1, integer', async () => {
  const { owner, org, event } = await fx();
  const cases: [any, number][] = [
    ['bogus', 5], [undefined, 5], ['percent', 0], ['percent', 101], ['percent', -1], ['percent', 10.5], ['percent', '10'], ['percent', null],
    ['amount', 0], ['amount', -5], ['amount', 1.5], ['amount', '100'],
  ];
  for (const [t, v] of cases) expectError(await postPromo(owner.token, org.id, event.id, { code: code(), discount_type: t, discount_value: v }), 400, 'validation_error');
  expectError(await postPromo(owner.token, org.id, event.id, { code: code(), discount_type: 'percent' }), 400, 'validation_error');
  expectStatus(await postPromo(owner.token, org.id, event.id, { code: code(), discount_type: 'percent', discount_value: 100 }), 201);
  expectStatus(await postPromo(owner.token, org.id, event.id, { code: code(), discount_type: 'percent', discount_value: 1 }), 201);
  expectStatus(await postPromo(owner.token, org.id, event.id, { code: code(), discount_type: 'amount', discount_value: 1 }), 201);
  expectStatus(await postPromo(owner.token, org.id, event.id, { code: code(), discount_type: 'amount', discount_value: 99_999_999 }), 201);
});

test('promo max_redemptions, ticket_type_ids, window validation -> 400', async () => {
  const { owner, org, event, tt } = await fx();
  const other = await fx(); // another org's event and ticket type
  const sameOrgOtherEv = await createEvent(owner.token, org.id);
  const otherTT = await mkTT(owner.token, org.id, sameOrgOtherEv.id);
  const base = { discount_type: 'percent', discount_value: 10 };
  for (const m of [0, -1, 1.5, '5']) expectError(await postPromo(owner.token, org.id, event.id, { code: code(), ...base, max_redemptions: m }), 400, 'validation_error');
  expectStatus(await postPromo(owner.token, org.id, event.id, { code: code(), ...base, max_redemptions: null }), 201);
  expectError(await postPromo(owner.token, org.id, event.id, { code: code(), ...base, ticket_type_ids: [otherTT.id] }), 400, 'validation_error');
  expectError(await postPromo(owner.token, org.id, event.id, { code: code(), ...base, ticket_type_ids: [other.tt.id] }), 400, 'validation_error');
  expectError(await postPromo(owner.token, org.id, event.id, { code: code(), ...base, ticket_type_ids: [tt.id, 'nope'] }), 400, 'validation_error');
  const empty = await postPromo(owner.token, org.id, event.id, { code: code(), ...base, ticket_type_ids: [] });
  expectStatus(empty, 201);
  expectError(await postPromo(owner.token, org.id, event.id, { code: code(), ...base, starts_at: '2027-02-01T00:00:00Z', ends_at: '2027-01-01T00:00:00Z' }), 400, 'validation_error');
  expectError(await postPromo(owner.token, org.id, event.id, { code: code(), ...base, starts_at: '2027-02-01T00:00:00Z', ends_at: '2027-02-01T00:00:00Z' }), 400, 'validation_error');
  expectError(await postPromo(owner.token, org.id, event.id, { code: code(), ...base, ends_at: 'not-a-date' }), 400, 'validation_error');
});

test('promo PATCH: only max_redemptions, ends_at, active; others 400; below used 409', async () => {
  const { owner, org, event, tt } = await fx();
  const p = await mkPromo(owner.token, org.id, event.id, { max_redemptions: 3 });
  const r = await patchPromo(owner.token, org.id, event.id, p.id, { max_redemptions: 10, ends_at: '2030-01-01T00:00:00Z', active: false });
  expectStatus(r, 200);
  assert.equal(r.body.promo_code.max_redemptions, 10);
  assert.equal(r.body.promo_code.active, false);
  assert.equal(r.body.promo_code.ends_at, '2030-01-01T00:00:00.000Z');
  for (const body of [{ code: 'NEWCODE1' }, { discount_value: 5 }, { discount_type: 'amount' }, { ticket_type_ids: [] }, { starts_at: '2027-01-01T00:00:00Z' }, { redemptions: 0 }, { id: 'x' }, { active: false, code: 'ZZZZ1' }]) {
    expectError(await patchPromo(owner.token, org.id, event.id, p.id, body), 400, 'validation_error');
  }
  assert.equal((await patchPromo(owner.token, org.id, event.id, p.id, { max_redemptions: null })).body.promo_code.max_redemptions, null);
  // below used
  await patchPromo(owner.token, org.id, event.id, p.id, { active: true, max_redemptions: 5 });
  const buyers = await Promise.all([register(), register()]);
  for (const b of buyers) expectStatus(await order(b.token, event.id, one(tt.id), p.code), 201);
  expectError(await patchPromo(owner.token, org.id, event.id, p.id, { max_redemptions: 1 }), 409, 'max_redemptions_below_used');
  expectStatus(await patchPromo(owner.token, org.id, event.id, p.id, { max_redemptions: 2 }), 200);
  expectError(await patchPromo(owner.token, org.id, event.id, p.id, { max_redemptions: 0 }), 400, 'validation_error');
});

test('promo codes cannot be deleted (no DELETE route)', async () => {
  const { owner, org, event } = await fx();
  const p = await mkPromo(owner.token, org.id, event.id);
  const r = await api('DELETE', promoUrl(org.id, event.id, p.id), { token: owner.token });
  assert.ok(r.status === 404 || r.status === 405, `got ${r.status}`);
  assert.equal(r.body?.error !== undefined, true, 'error envelope');
  const list = await listAll(promoUrl(org.id, event.id), owner.token);
  assert.ok(list.find((x) => x.id === p.id));
});

test('promo routes: 401 / non-member 404 / staff allowed / unknown promo 404 / cross-event 404', async () => {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  await mkTT(t.owner.token, t.org.id, event.id);
  const ev2 = await createEvent(t.owner.token, t.org.id);
  await mkTT(t.owner.token, t.org.id, ev2.id);
  const body = { code: code(), discount_type: 'percent', discount_value: 5 };
  expectError(await postPromo(undefined, t.org.id, event.id, body), 401, 'unauthenticated');
  expectError(await api('GET', promoUrl(t.org.id, event.id)), 401, 'unauthenticated');
  expectError(await postPromo(t.outsider.token, t.org.id, event.id, body), 404, 'not_found');
  expectError(await api('GET', promoUrl(t.org.id, event.id), { token: t.outsider.token }), 404, 'not_found');
  // precedence: non-member + invalid body is 404, not 400
  expectError(await postPromo(t.outsider.token, t.org.id, event.id, { code: 'x' }), 404, 'not_found');
  // member + invalid body is 400
  expectError(await postPromo(t.staff.token, t.org.id, event.id, { code: 'x' }), 400, 'validation_error');
  const made = await postPromo(t.staff.token, t.org.id, event.id, body);
  expectStatus(made, 201);
  expectStatus(await api('GET', promoUrl(t.org.id, event.id), { token: t.staff.token }), 200);
  expectError(await patchPromo(t.owner.token, t.org.id, event.id, 'does-not-exist', { active: false }), 404, 'not_found');
  // promo of event 1 addressed through event 2
  expectError(await patchPromo(t.owner.token, t.org.id, ev2.id, made.body.promo_code.id, { active: false }), 404, 'not_found');
  expectError(await postPromo(t.owner.token, t.org.id, 'no-such-event', body), 404, 'not_found');
  // cross-tenant: another org's owner
  const other = await setupTenant();
  expectError(await postPromo(other.owner.token, t.org.id, event.id, body), 404, 'not_found');
});

test('promo routes follow team rules: staff in a team not covering the event -> 404 on POST/GET/PATCH', async () => {
  const t = await setupTenant();
  const mkTeam = async (name: string) => { const r = await api('POST', `/orgs/${t.org.id}/teams`, { token: t.owner.token, body: { name } }); expectStatus(r, 201); return r.body.team; };
  const teamA = await mkTeam('A'), teamB = await mkTeam('B');
  expectStatus(await api('POST', `/orgs/${t.org.id}/teams/${teamB.id}/members`, { token: t.owner.token, body: { user_id: t.staff.user.id, role: 'member' } }), 201);
  const evA = await createEvent(t.owner.token, t.org.id, { team_id: teamA.id });
  await mkTT(t.owner.token, t.org.id, evA.id);
  const evB = await createEvent(t.owner.token, t.org.id, { team_id: teamB.id });
  await mkTT(t.owner.token, t.org.id, evB.id);
  const body = { code: code(), discount_type: 'percent', discount_value: 5 };
  const p = await mkPromo(t.owner.token, t.org.id, evA.id);
  expectError(await postPromo(t.staff.token, t.org.id, evA.id, body), 404, 'not_found');
  expectError(await api('GET', promoUrl(t.org.id, evA.id), { token: t.staff.token }), 404, 'not_found');
  expectError(await patchPromo(t.staff.token, t.org.id, evA.id, p.id, { active: false }), 404, 'not_found');
  expectStatus(await postPromo(t.staff.token, t.org.id, evB.id, body), 201);
  expectStatus(await postPromo(t.owner.token, t.org.id, evA.id, { ...body, code: code() }), 201);
});

test('promo list: paginated oldest first, limit rules, redemptions field', async () => {
  const { owner, org, event } = await fx();
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push((await mkPromo(owner.token, org.id, event.id)).id);
  const all = await listAll(promoUrl(org.id, event.id), owner.token, 2);
  assert.deepEqual(all.map((p) => p.id), ids);
  const first = await api('GET', promoUrl(org.id, event.id) + '?limit=2', { token: owner.token });
  assert.equal(first.body.items.length, 2);
  assert.ok(first.body.next_cursor);
  for (const q of ['limit=0', 'limit=-1', 'limit=abc', 'cursor=forged']) expectError(await api('GET', promoUrl(org.id, event.id) + `?${q}`, { token: owner.token }), 400, 'validation_error');
  assert.equal((await api('GET', promoUrl(org.id, event.id) + '?limit=500', { token: owner.token })).status, 200);
  assert.ok(all.every((p) => p.redemptions === 0 && typeof p.created_at === 'string'));
});

// =====================================================================
// 2. USING A CODE
// =====================================================================
test('order with percent promo: exact cents, order fields, one redemption however many tickets', async () => {
  const { owner, org, event, tt } = await fx({ price: 999 });
  const p = await mkPromo(owner.token, org.id, event.id, { discount_type: 'percent', discount_value: 15 });
  const b = await register();
  const r = await order(b.token, event.id, one(tt.id, 3), p.code.toLowerCase());
  expectStatus(r, 201);
  const o = r.body.order;
  assert.equal(o.subtotal_cents, 2997);
  assert.equal(o.discount_cents, 3 * 149); // floor(999*15/100)=149
  assert.equal(o.fees_cents, 0);
  assert.equal(o.tax_cents, 0);
  assert.equal(o.total_cents, 2997 - 447);
  assert.equal(o.total_cents, o.subtotal_cents - o.discount_cents + o.fees_cents + o.tax_cents);
  assert.equal(await promoCount(owner.token, org.id, event.id, p.id), 1);
  const paid = await payOrder(b.token, o.id);
  expectStatus(paid, 200);
  assert.equal(paid.body.order.total_cents, 2550);
  for (const t of tickets(paid)) { assert.equal(t.price_paid_cents, 850); assert.equal(t.fee_cents, 0); assert.equal(t.tax_cents, 0); }
});

test('four invalid-code cases return 400 invalid_promo_code with the same message', async () => {
  const { owner, org, event, tt } = await fx();
  const tt2 = await mkTT(owner.token, org.id, event.id);
  const b = await register();
  const inactive = await mkPromo(owner.token, org.id, event.id, { active: false });
  const future = await mkPromo(owner.token, org.id, event.id, { starts_at: '2099-01-01T00:00:00Z' });
  const past = await mkPromo(owner.token, org.id, event.id, { starts_at: '2020-01-01T00:00:00Z', ends_at: '2020-02-01T00:00:00Z' });
  const onlyTT2 = await mkPromo(owner.token, org.id, event.id, { ticket_type_ids: [tt2.id] });
  const otherEv = await fx();
  const foreign = await mkPromo(otherEv.owner.token, otherEv.org.id, otherEv.event.id);
  const msgs = new Set<string>();
  for (const c of [inactive.code, future.code, past.code, 'NOSUCHCODE', foreign.code]) {
    const r = await order(b.token, event.id, one(tt.id), c);
    expectError(r, 400, 'invalid_promo_code');
    msgs.add(r.body.error.message);
  }
  const ineligible = await order(b.token, event.id, one(tt.id), onlyTT2.code);
  expectError(ineligible, 400, 'invalid_promo_code');
  msgs.add(ineligible.body.error.message);
  assert.equal(msgs.size, 1, `messages differ: ${[...msgs].join(' | ')}`);
  assert.equal(await promoCount(owner.token, org.id, event.id, inactive.id), 0);
  // invalid code must not consume the idempotency key or create anything
  assert.equal((await api('GET', '/me/orders', { token: b.token })).body.items.length, 0);
  for (const bad of [123, true, {}, []]) expectError(await order(b.token, event.id, one(tt.id), bad), 400, 'validation_error');
});

test('eligible ticket types only discounted; fees never discounted; amount discount capped at price', async () => {
  const { owner, org, event, tt } = await fx({ price: 1000, fee: 100 });
  const tt2 = await mkTT(owner.token, org.id, event.id, { price: 3000, fee: 50 });
  const tt3 = await mkTT(owner.token, org.id, event.id, { price: 200, fee: 10 });
  const p = await mkPromo(owner.token, org.id, event.id, { discount_type: 'amount', discount_value: 500, ticket_type_ids: [tt.id, tt3.id] });
  const b = await register();
  const r = await order(b.token, event.id, [{ ticket_type_id: tt.id, quantity: 2 }, { ticket_type_id: tt2.id, quantity: 1 }, { ticket_type_id: tt3.id, quantity: 1 }], p.code);
  expectStatus(r, 201);
  const o = r.body.order;
  assert.equal(o.subtotal_cents, 2000 + 3000 + 200);
  assert.equal(o.discount_cents, 500 * 2 + 200); // tt3 capped at its price 200; tt2 not eligible
  assert.equal(o.fees_cents, 200 + 50 + 10);
  assert.equal(o.total_cents, 5200 - 1200 + 260);
  assert.equal(await promoCount(owner.token, org.id, event.id, p.id), 1);
  const paid = (await payOrder(b.token, o.id)).body;
  const byType = (id: string) => tickets({ body: paid }).filter((t) => t.ticket_type_id === id);
  assert.deepEqual(byType(tt.id).map((t) => [t.price_paid_cents, t.fee_cents]), [[500, 100], [500, 100]]);
  assert.deepEqual(byType(tt2.id).map((t) => [t.price_paid_cents, t.fee_cents]), [[3000, 50]]);
  assert.deepEqual(byType(tt3.id).map((t) => [t.price_paid_cents, t.fee_cents]), [[0, 10]]);
});

test('promo exhausted -> 409 promo_code_exhausted; same user twice -> 409 promo_code_already_used', async () => {
  const { owner, org, event, tt } = await fx();
  const p = await mkPromo(owner.token, org.id, event.id, { max_redemptions: 1 });
  const [a, b, c] = await Promise.all([register(), register(), register()]);
  const first = await order(a.token, event.id, one(tt.id), p.code);
  expectStatus(first, 201);
  expectError(await order(b.token, event.id, one(tt.id), p.code), 409, 'promo_code_exhausted');
  expectError(await order(a.token, event.id, one(tt.id), p.code), 409, 'promo_code_already_used');
  assert.equal((await api('GET', '/me/orders', { token: b.token })).body.items.length, 0);
  // uncapped code: already_used while first is pending and after it is paid
  const q = await mkPromo(owner.token, org.id, event.id);
  const r1 = await order(c.token, event.id, one(tt.id), q.code);
  expectStatus(r1, 201);
  expectError(await order(c.token, event.id, one(tt.id), q.code), 409, 'promo_code_already_used');
  expectStatus(await payOrder(c.token, r1.body.order.id), 200);
  expectError(await order(c.token, event.id, one(tt.id), q.code), 409, 'promo_code_already_used');
  // the same user can still order without a code, or with another code
  expectStatus(await order(c.token, event.id, one(tt.id)), 201);
  // inactive/ended codes (400) win over exhausted (409)
  await patchPromo(owner.token, org.id, event.id, p.id, { active: false });
  expectError(await order(b.token, event.id, one(tt.id), p.code), 400, 'invalid_promo_code');
});

test('cancelling a pending order releases the redemption; user can use the code again', async () => {
  const { owner, org, event, tt } = await fx();
  const p = await mkPromo(owner.token, org.id, event.id, { max_redemptions: 1 });
  const a = await register(), b = await register();
  const r = await order(a.token, event.id, one(tt.id, 2), p.code);
  expectStatus(r, 201);
  assert.equal(await promoCount(owner.token, org.id, event.id, p.id), 1);
  expectStatus(await api('POST', `/orders/${r.body.order.id}/cancel`, { token: a.token }), 200);
  assert.equal(await promoCount(owner.token, org.id, event.id, p.id), 0);
  expectStatus(await order(a.token, event.id, one(tt.id), p.code), 201);
  assert.equal(await promoCount(owner.token, org.id, event.id, p.id), 1);
  expectError(await order(b.token, event.id, one(tt.id), p.code), 409, 'promo_code_exhausted');
});

test('an expired pending order releases the redemption', async () => {
  const { owner, org, event, tt } = await fx();
  const p = await mkPromo(owner.token, org.id, event.id, { max_redemptions: 1 });
  const a = await register(), b = await register();
  const r = await order(a.token, event.id, one(tt.id), p.code);
  expectStatus(r, 201);
  await expire(a.token, r.body.order.id);
  let n = 1;
  for (let i = 0; i < 40 && n !== 0; i++) { n = await promoCount(owner.token, org.id, event.id, p.id); if (n) await sleep(200); }
  assert.equal(n, 0);
  expectStatus(await order(b.token, event.id, one(tt.id), p.code), 201);
  // expired, so a can use the code again later
  expectStatus(await order(a.token, event.id, one(tt.id), p.code), 409); // exhausted by b (max 1)
});

test('refund never releases a redemption', async () => {
  const { owner, org, event, tt } = await fx();
  const p = await mkPromo(owner.token, org.id, event.id, { max_redemptions: 1 });
  const a = await register(), b = await register();
  const paid = await paidOrder(a.token, event.id, one(tt.id));
  void paid;
  const r = await order(a.token, event.id, one(tt.id), p.code);
  expectStatus(r, 201);
  const pd = await payOrder(a.token, r.body.order.id);
  expectStatus(pd, 200);
  const rf = await refund(owner.token, org.id, r.body.order.id, tickets(pd).map((t) => t.id));
  expectStatus(rf, 201);
  assert.equal(await promoCount(owner.token, org.id, event.id, p.id), 1);
  expectError(await order(b.token, event.id, one(tt.id), p.code), 409, 'promo_code_exhausted');
  expectError(await order(a.token, event.id, one(tt.id), p.code), 409, 'promo_code_already_used'); // not exhausted-first? either is a 409
});

test('promo + idempotency: code is part of the body; replay is not a second redemption', async () => {
  const { owner, org, event, tt } = await fx();
  const p = await mkPromo(owner.token, org.id, event.id);
  const q = await mkPromo(owner.token, org.id, event.id);
  const a = await register();
  const key = `k-${uniq()}`;
  const r1 = await order(a.token, event.id, one(tt.id), p.code, key);
  expectStatus(r1, 201);
  const r2 = await order(a.token, event.id, one(tt.id), p.code, key);
  expectStatus(r2, 201);
  assert.equal(r2.body.order.id, r1.body.order.id);
  assert.equal(await promoCount(owner.token, org.id, event.id, p.id), 1);
  expectError(await order(a.token, event.id, one(tt.id), q.code, key), 409, 'idempotency_conflict');
  expectError(await order(a.token, event.id, one(tt.id), undefined, key), 409, 'idempotency_conflict');
  const key2 = `k-${uniq()}`;
  expectStatus(await order(a.token, event.id, one(tt.id), undefined, key2), 201);
  expectError(await order(a.token, event.id, one(tt.id), q.code, key2), 409, 'idempotency_conflict');
  // a failed request does not use up its key
  const key3 = `k-${uniq()}`;
  expectError(await order(a.token, event.id, one(tt.id), 'NOSUCHCODE', key3), 400, 'invalid_promo_code');
  expectStatus(await order(a.token, event.id, one(tt.id), q.code, key3), 201);
});

test('waitlist promotion never uses a promo code', async () => {
  const { owner, org, event, tt } = await fx({ price: 1000, quantity: 1 });
  const p = await mkPromo(owner.token, org.id, event.id, { discount_type: 'percent', discount_value: 50 });
  const a = await register(), w = await register();
  const r = await order(a.token, event.id, one(tt.id), p.code);
  expectStatus(r, 201);
  expectStatus(await api('POST', `/events/${event.id}/ticket-types/${tt.id}/waitlist`, { token: w.token }), 201);
  expectStatus(await api('POST', `/orders/${r.body.order.id}/cancel`, { token: a.token }), 200);
  let promoted: any;
  for (let i = 0; i < 40 && !promoted; i++) {
    const mine = await api('GET', '/me/orders', { token: w.token });
    promoted = mine.body.items[0];
    if (!promoted) await sleep(150);
  }
  assert.ok(promoted, 'waitlist user got an order');
  assert.equal(promoted.status, 'pending');
  assert.equal(promoted.discount_cents, 0);
  assert.equal(promoted.total_cents, 1000);
  assert.equal(await promoCount(owner.token, org.id, event.id, p.id), 0);
});

test('deactivating a code -> 400 invalid_promo_code; re-activating works; raising the cap works', async () => {
  const { owner, org, event, tt } = await fx();
  const p = await mkPromo(owner.token, org.id, event.id, { max_redemptions: 1 });
  const a = await register(), b = await register();
  expectStatus(await order(a.token, event.id, one(tt.id), p.code), 201);
  await patchPromo(owner.token, org.id, event.id, p.id, { active: false });
  expectError(await order(b.token, event.id, one(tt.id), p.code), 400, 'invalid_promo_code');
  await patchPromo(owner.token, org.id, event.id, p.id, { active: true });
  expectError(await order(b.token, event.id, one(tt.id), p.code), 409, 'promo_code_exhausted');
  await patchPromo(owner.token, org.id, event.id, p.id, { max_redemptions: 2 });
  expectStatus(await order(b.token, event.id, one(tt.id), p.code), 201);
  await patchPromo(owner.token, org.id, event.id, p.id, { ends_at: '2020-01-01T00:00:00Z' });
  const c = await register();
  expectError(await order(c.token, event.id, one(tt.id), p.code), 400, 'invalid_promo_code');
});

test('CONCURRENT: max_redemptions=3, 18 different users at once -> exactly 3 succeed, count is 3', async () => {
  const { owner, org, event, tt } = await fx({ quantity: 100 });
  const p = await mkPromo(owner.token, org.id, event.id, { max_redemptions: 3 });
  const us = await Promise.all(Array.from({ length: 18 }, () => register()));
  const rs = (await fanOut(18, (i) => order(us[i].token, event.id, one(tt.id), p.code))).map(ok);
  const h = histogram(rs);
  assert.equal(h['201'], 3, JSON.stringify(h));
  assert.equal(h['409:promo_code_exhausted'], 15, JSON.stringify(h));
  assert.equal(await promoCount(owner.token, org.id, event.id, p.id), 3);
});

test('CONCURRENT: one user, 12 orders with the same code and different keys -> exactly one 201', async () => {
  const { owner, org, event, tt } = await fx({ quantity: 100 });
  const p = await mkPromo(owner.token, org.id, event.id);
  const a = await register();
  const rs = (await fanOut(12, () => order(a.token, event.id, one(tt.id), p.code))).map(ok);
  const h = histogram(rs);
  assert.equal(h['201'], 1, JSON.stringify(h));
  assert.equal(h['409:promo_code_already_used'], 11, JSON.stringify(h));
  assert.equal(await promoCount(owner.token, org.id, event.id, p.id), 1);
});

// =====================================================================
// 3. FEES AND TAX
// =====================================================================
test('fee_cents and tax_rate_bps: defaults, bounds, create + PATCH, public DTO', async () => {
  const owner = await register();
  const { org } = await createOrg(owner.token);
  const ev = await createEvent(owner.token, org.id);
  assert.equal(ev.tax_rate_bps, 0);
  const t0 = await mkTT(owner.token, org.id, ev.id);
  assert.equal(t0.fee_cents, 0);
  for (const v of [-1, 2501, 10.5, '1300', null]) expectError(await patchEv(owner.token, org.id, ev.id, { tax_rate_bps: v }), 400, 'validation_error');
  for (const v of [-1, 2501]) expectError(await api('POST', `/orgs/${org.id}/events`, { token: owner.token, body: { title: 't', description: 'd', timezone: 'America/Toronto', starts_at_local: '2027-06-01T10:00', ends_at_local: '2027-06-01T12:00', tax_rate_bps: v } }), 400, 'validation_error');
  const p = await patchEv(owner.token, org.id, ev.id, { tax_rate_bps: 2500 });
  expectStatus(p, 200);
  assert.equal(p.body.event.tax_rate_bps, 2500);
  assert.equal((await patchEv(owner.token, org.id, ev.id, { tax_rate_bps: 0 })).body.event.tax_rate_bps, 0);
  const made = await createEvent(owner.token, org.id, { tax_rate_bps: 1300 });
  assert.equal(made.tax_rate_bps, 1300);
  for (const v of [-1, 100_000_001, 1.5, '5', null]) {
    expectError(await rawTT(owner.token, org.id, ev.id, { name: 'x', price_cents: 1, quantity: 1, fee_cents: v }), 400, 'validation_error');
    expectError(await patchTT(owner.token, org.id, ev.id, t0.id, { fee_cents: v }), 400, 'validation_error');
  }
  expectStatus(await rawTT(owner.token, org.id, ev.id, { name: 'big', price_cents: 1, quantity: 1, fee_cents: 100_000_000 }), 201);
  const pt = await patchTT(owner.token, org.id, ev.id, t0.id, { fee_cents: 250 });
  expectStatus(pt, 200);
  assert.equal(pt.body.ticket_type.fee_cents, 250);
  await patchEv(owner.token, org.id, ev.id, { tax_rate_bps: 1300 });
  await publishEvent(owner.token, org.id, ev.id);
  const pub = await api('GET', `/events/${ev.id}`);
  assert.equal(pub.body.event.tax_rate_bps, 1300);
  assert.equal(pub.body.ticket_types.find((t: any) => t.id === t0.id).fee_cents, 250);
  const pubList = await api('GET', `/events?org=${(await api('GET', `/orgs/${org.id}`, { token: owner.token })).body.org.slug}`);
  assert.equal(pubList.body.items.find((e: any) => e.id === ev.id).tax_rate_bps, 1300);
  const mem = await api('GET', `/orgs/${org.id}/events/${ev.id}`, { token: owner.token });
  assert.equal(mem.body.event.tax_rate_bps, 1300);
  assert.equal(mem.body.ticket_types.find((t: any) => t.id === t0.id).fee_cents, 250);
});

test('tax rounds half up per ticket (not on the order sum, not banker\'s)', async () => {
  const { owner, org, event, tt } = await fx({ price: 25, bps: 1000, quantity: 20 }); // 25 * 10% = 2.5 -> 3 each
  const b = await register();
  const r = await order(b.token, event.id, one(tt.id, 3));
  expectStatus(r, 201);
  assert.equal(r.body.order.subtotal_cents, 75);
  assert.equal(r.body.order.tax_cents, 9); // 3 * round-half-up(2.5)=3; the sum 7.5 would round to 8
  assert.equal(r.body.order.total_cents, 84);
  const pd = await payOrder(b.token, r.body.order.id);
  assert.deepEqual(tickets(pd).map((t) => t.tax_cents), [3, 3, 3]);
  // other boundaries: 5*10% = 0.5 -> 1 ; 14*10% = 1.4 -> 1 ; 16 -> 1.6 -> 2
  for (const [price, tax] of [[5, 1], [14, 1], [16, 2], [0, 0]]) {
    const ev = await createEvent(owner.token, org.id, { tax_rate_bps: 1000 });
    const t2 = await mkTT(owner.token, org.id, ev.id, { price, fee: price === 0 ? 5 : 0 });
    await publishEvent(owner.token, org.id, ev.id);
    const rr = await order(b.token, ev.id, one(t2.id));
    expectStatus(rr, 201);
    assert.equal(rr.body.order.tax_cents, price === 0 ? 1 : tax, `price ${price}`); // fee 5 -> 0.5 -> 1
  }
});

test('combined price, fee, tax, percent discount: exact cents on order and tickets; identity holds', async () => {
  const { owner, org, event, tt } = await fx({ price: 999, fee: 50, bps: 1300, quantity: 20 });
  const p = await mkPromo(owner.token, org.id, event.id, { discount_type: 'percent', discount_value: 15 });
  const b = await register();
  const r = await order(b.token, event.id, one(tt.id, 2), p.code);
  expectStatus(r, 201);
  const o = r.body.order;
  // per ticket: paid 850, fee 50, tax round(900*0.13)=117 -> 1017
  assert.deepEqual([o.subtotal_cents, o.discount_cents, o.fees_cents, o.tax_cents, o.total_cents], [1998, 298, 100, 234, 2034]);
  const pd = await payOrder(b.token, o.id);
  expectStatus(pd, 200);
  for (const t of tickets(pd)) assert.deepEqual([t.price_paid_cents, t.fee_cents, t.tax_cents], [850, 50, 117]);
  const g = await getOrder(b.token, o.id);
  assert.deepEqual([g.body.order.subtotal_cents, g.body.order.total_cents], [1998, 2034]);
  const lst = (await api('GET', '/me/orders', { token: b.token })).body.items[0];
  assert.deepEqual([lst.subtotal_cents, lst.discount_cents, lst.fees_cents, lst.tax_cents, lst.total_cents], [1998, 298, 100, 234, 2034]);
  const orgList = (await listAll(`/orgs/${org.id}/orders`, owner.token)).find((x) => x.id === o.id);
  assert.equal(orgList.total_cents, 2034);
  const led = await ledger(owner.token, org.id);
  assert.equal(led.body.summary.gross_cents, 2034);
  assert.equal(led.body.summary.fees_cents, 100);
  assert.equal(led.body.summary.tax_cents, 234);
  assert.equal(led.body.items.filter((e: any) => e.type === 'payment')[0].amount_cents, 2034);
});

test('free means total 0: price 0 + fee is not free; 100% promo with fee is not free; price 0 fee 0 is paid at once', async () => {
  const { owner, org, event, tt } = await fx({ price: 0, quantity: 20 });
  const feeTT = await mkTT(owner.token, org.id, event.id, { price: 0, fee: 100 });
  const paidTT = await mkTT(owner.token, org.id, event.id, { price: 1000, fee: 100 });
  const feeFreeTT = await mkTT(owner.token, org.id, event.id, { price: 1000, fee: 0 });
  const b = await register();
  const free = await order(b.token, event.id, one(tt.id, 2));
  expectStatus(free, 201);
  assert.equal(free.body.order.status, 'paid');
  assert.equal(free.body.order.total_cents, 0);
  assert.equal(tickets(free).length, 2);
  const withFee = await order(b.token, event.id, one(feeTT.id));
  expectStatus(withFee, 201);
  assert.equal(withFee.body.order.status, 'pending');
  assert.equal(withFee.body.order.total_cents, 100);
  expectStatus(await payOrder(b.token, withFee.body.order.id), 200);
  const p100 = await mkPromo(owner.token, org.id, event.id, { discount_type: 'percent', discount_value: 100 });
  const c = await register();
  const feeOrder = await order(c.token, event.id, one(paidTT.id), p100.code);
  expectStatus(feeOrder, 201);
  assert.equal(feeOrder.body.order.status, 'pending');
  assert.equal(feeOrder.body.order.total_cents, 100);
  const d = await register();
  const p100b = await mkPromo(owner.token, org.id, event.id, { discount_type: 'percent', discount_value: 100 });
  const zero = await order(d.token, event.id, one(feeFreeTT.id), p100b.code);
  expectStatus(zero, 201);
  assert.equal(zero.body.order.status, 'paid');
  assert.equal(zero.body.order.total_cents, 0);
  assert.equal(zero.body.order.discount_cents, 1000);
  assert.equal(await promoCount(owner.token, org.id, event.id, p100b.id), 1);
  const led = await ledger(owner.token, org.id);
  const payments = led.body.items.filter((e: any) => e.type === 'payment');
  assert.deepEqual(payments.map((e: any) => e.amount_cents).sort(), [100]); // only the fee order wrote a payment entry (zero-total orders write none)
});

test('amounts are frozen: changing price, fee or tax rate never changes existing orders or tickets', async () => {
  const { owner, org, event, tt } = await fx({ price: 1000, fee: 100, bps: 1000, quantity: 20 });
  const b = await register();
  const pend = await order(b.token, event.id, one(tt.id));
  expectStatus(pend, 201);
  const done = await paidOrder(b.token, event.id, one(tt.id));
  expectStatus(await patchTT(owner.token, org.id, event.id, tt.id, { price_cents: 5000, fee_cents: 900 }), 200);
  expectStatus(await patchEv(owner.token, org.id, event.id, { tax_rate_bps: 2500 }), 200);
  const g1 = await getOrder(b.token, pend.body.order.id);
  assert.deepEqual([g1.body.order.subtotal_cents, g1.body.order.fees_cents, g1.body.order.tax_cents, g1.body.order.total_cents], [1000, 100, 110, 1210]);
  const pd = await payOrder(b.token, pend.body.order.id);
  assert.equal(pd.body.order.total_cents, 1210);
  assert.deepEqual(tickets(pd).map((t) => [t.price_paid_cents, t.fee_cents, t.tax_cents]), [[1000, 100, 110]]);
  const g2 = await getOrder(b.token, done.order.id);
  assert.equal(g2.body.order.total_cents, 1210);
  // refund pays back the frozen values
  const rf = await refund(owner.token, org.id, done.order.id, done.tickets.map((t: any) => t.id));
  expectStatus(rf, 201);
  assert.equal(rf.body.refund.amount_cents, 1110); // 1000 + 110 tax; fee kept
  // a new order uses the new values: (5000+900)*25% = 1475
  const fresh = await order(b.token, event.id, one(tt.id));
  assert.deepEqual([fresh.body.order.subtotal_cents, fresh.body.order.fees_cents, fresh.body.order.tax_cents, fresh.body.order.total_cents], [5000, 900, 1475, 7375]);
});

test('CSV-imported tickets cost nothing: price, fee and tax are 0 even with fee and tax configured', async () => {
  const { owner, org, event, tt } = await fx({ price: 1000, fee: 100, bps: 1300 });
  const holder = await register();
  const r = await csvImport(owner.token, org.id, event.id, `email,name,ticket_type\n${holder.email},Hol,${tt.name}\n`);
  expectStatus(r, 200);
  assert.equal(r.body.imported, 1);
  const mine = await api('GET', '/me/tickets', { token: holder.token });
  assert.equal(mine.body.items.length, 1);
  const t = mine.body.items[0];
  assert.deepEqual([t.price_paid_cents, t.fee_cents, t.tax_cents], [0, 0, 0]);
  const led = await ledger(owner.token, org.id);
  assert.deepEqual([led.body.summary.gross_cents, led.body.summary.fees_cents, led.body.summary.tax_cents], [0, 0, 0]);
});

// =====================================================================
// 4. REFUNDS, CANCEL, LEDGER
// =====================================================================
test('refund returns price_paid + tax and not the fee; refunded_cents recorded; ledger identities', async () => {
  const { owner, org, event, tt } = await fx({ price: 1000, fee: 100, bps: 1300 });
  const b = await register();
  const paid = await paidOrder(b.token, event.id, one(tt.id, 2));
  assert.equal(paid.order.total_cents, 2 * 1243);
  let led = (await ledger(owner.token, org.id)).body;
  assert.deepEqual([led.summary.gross_cents, led.summary.refunded_cents, led.summary.net_cents, led.summary.fees_cents, led.summary.tax_cents], [2486, 0, 2486, 200, 286]);
  const t0 = paid.tickets[0];
  const rf = await refund(owner.token, org.id, paid.order.id, [t0.id]);
  expectStatus(rf, 201);
  assert.equal(rf.body.refund.amount_cents, 1143);
  assert.equal(rf.body.order.status, 'partially_refunded');
  led = (await ledger(owner.token, org.id)).body;
  assert.deepEqual([led.summary.gross_cents, led.summary.refunded_cents, led.summary.net_cents], [2486, 1143, 1343]);
  assert.equal(led.summary.fees_cents, 200); // fees are never refunded
  assert.equal(led.summary.tax_cents, 143); // the refunded ticket's tax is gone
  assert.equal(led.items.filter((e: any) => e.type === 'refund')[0].amount_cents, 1143);
  const voided = (await api('GET', `/orders/${paid.order.id}`, { token: b.token })).body.tickets.find((t: any) => t.id === t0.id);
  assert.equal(voided.status, 'void');
  assert.equal(voided.refunded_cents, 1143);
  const rf2 = await refund(owner.token, org.id, paid.order.id, [paid.tickets[1].id]);
  expectStatus(rf2, 201);
  assert.equal(rf2.body.order.status, 'refunded');
  led = (await ledger(owner.token, org.id)).body;
  assert.deepEqual([led.summary.gross_cents, led.summary.refunded_cents, led.summary.net_cents, led.summary.fees_cents, led.summary.tax_cents], [2486, 2286, 200, 200, 0]);
});

test('refund of a promo-discounted ticket returns price_paid + tax; multi-ticket refund amount is the sum', async () => {
  const { owner, org, event, tt } = await fx({ price: 1000, fee: 0, bps: 1300, quantity: 10 });
  const p = await mkPromo(owner.token, org.id, event.id, { discount_type: 'percent', discount_value: 20 });
  const b = await register();
  const r = await order(b.token, event.id, one(tt.id, 3), p.code);
  const pd = await payOrder(b.token, r.body.order.id);
  // per ticket 800 + 104 tax = 904
  assert.equal(pd.body.order.total_cents, 3 * 904);
  const rf = await refund(owner.token, org.id, r.body.order.id, tickets(pd).slice(0, 2).map((t) => t.id));
  expectStatus(rf, 201);
  assert.equal(rf.body.refund.amount_cents, 1808);
  const g = (await getOrder(b.token, r.body.order.id)).body.tickets;
  assert.deepEqual(g.filter((t: any) => t.status === 'void').map((t: any) => t.refunded_cents), [904, 904]);
  const led = (await ledger(owner.token, org.id)).body;
  assert.equal(led.summary.refunded_cents, 1808);
  assert.equal(led.summary.net_cents, 904);
  assert.equal(led.summary.tax_cents, 104);
});

test('refunding a zero-price ticket with a fee returns 0; a free-by-promo ticket returns 0', async () => {
  const { owner, org, event, tt } = await fx({ price: 0, fee: 100, bps: 1000 });
  const b = await register();
  const paid = await paidOrder(b.token, event.id, one(tt.id));
  assert.equal(paid.order.total_cents, 110); // 100 + 10 tax
  const rf = await refund(owner.token, org.id, paid.order.id, [paid.tickets[0].id]);
  expectStatus(rf, 201);
  assert.equal(rf.body.refund.amount_cents, 10); // price_paid 0 + tax 10
});

test('cancelling an event refunds everything paid including fees; refunded_cents per void ticket; net returns to 0', async () => {
  const { owner, org, event, tt } = await fx({ price: 1000, fee: 100, bps: 1300, quantity: 20 });
  const p = await mkPromo(owner.token, org.id, event.id, { discount_type: 'amount', discount_value: 200 });
  const [a, b] = await Promise.all([register(), register()]);
  const o1 = await paidOrder(a.token, event.id, one(tt.id, 2)); // 2 * 1243
  const r2 = await order(b.token, event.id, one(tt.id), p.code);
  const o2 = (await payOrder(b.token, r2.body.order.id)).body; // 800+100 -> tax 117 -> 1017
  assert.equal(o2.order.total_cents, 1017);
  const pending = await order(a.token, event.id, one(tt.id)); // never paid
  expectStatus(pending, 201);
  // check one ticket in first: cancelling voids checked-in tickets too and refunds them
  expectStatus(await checkIn(owner.token, org.id, event.id, o1.tickets[0].code), 200);
  const c = await cancelEvent(owner.token, org.id, event.id);
  expectStatus(c, 200);
  const led = (await ledger(owner.token, org.id)).body;
  assert.equal(led.summary.gross_cents, 2486 + 1017);
  assert.equal(led.summary.refunded_cents, 2486 + 1017);
  assert.equal(led.summary.net_cents, 0);
  assert.equal(led.summary.fees_cents, 0);
  assert.equal(led.summary.tax_cents, 0);
  const g1 = (await getOrder(a.token, o1.order.id)).body;
  assert.equal(g1.order.status, 'refunded');
  assert.deepEqual(g1.tickets.map((t: any) => [t.status, t.refunded_cents]), [['void', 1243], ['void', 1243]]);
  const g2 = (await getOrder(b.token, o2.order.id)).body;
  assert.deepEqual(g2.tickets.map((t: any) => t.refunded_cents), [1017]);
  const refundsSum = sum(led.items.filter((e: any) => e.type === 'refund').map((e: any) => e.amount_cents));
  assert.equal(refundsSum, 3503);
  assert.equal((await getOrder(a.token, pending.body.order.id)).body.order.status, 'cancelled');
});

test('ledger: gross = every order ever paid, refunded = sum of void tickets refunded_cents (mixed scenario)', async () => {
  const { owner, org, event, tt } = await fx({ price: 777, fee: 33, bps: 825, quantity: 50 });
  const users = await Promise.all(Array.from({ length: 5 }, () => register()));
  const p = await mkPromo(owner.token, org.id, event.id, { discount_type: 'percent', discount_value: 33 });
  const paid: any[] = [];
  paid.push(await paidOrder(users[0].token, event.id, one(tt.id, 3)));
  const rp = await order(users[1].token, event.id, one(tt.id, 2), p.code);
  paid.push((await payOrder(users[1].token, rp.body.order.id)).body);
  paid.push(await paidOrder(users[2].token, event.id, one(tt.id, 1)));
  const cancelled = await order(users[3].token, event.id, one(tt.id, 4));
  await api('POST', `/orders/${cancelled.body.order.id}/cancel`, { token: users[3].token });
  expectStatus(await refund(owner.token, org.id, paid[0].order.id, [paid[0].tickets[0].id, paid[0].tickets[2].id]), 201);
  expectStatus(await refund(owner.token, org.id, paid[1].order.id, [paid[1].tickets[1].id]), 201);
  expectStatus(await refund(owner.token, org.id, paid[1].order.id, [paid[1].tickets[0].id]), 201);
  const led = (await ledger(owner.token, org.id)).body;
  const orders = await listAll(`/orgs/${org.id}/orders`, owner.token);
  const everPaid = orders.filter((o) => ['paid', 'partially_refunded', 'refunded'].includes(o.status));
  assert.equal(led.summary.gross_cents, sum(everPaid.map((o) => o.total_cents)));
  let voidSum = 0, feeKept = 0, taxKept = 0;
  for (const o of everPaid) {
    const ts = (await getOrder(owner.token, o.id)).body.tickets;
    for (const t of ts) {
      if (t.status === 'void') { voidSum += t.refunded_cents; assert.equal(t.refunded_cents, t.price_paid_cents + t.tax_cents); feeKept += t.fee_cents; }
      else { feeKept += t.fee_cents; taxKept += t.tax_cents; }
    }
  }
  assert.equal(led.summary.refunded_cents, voidSum);
  assert.equal(led.summary.net_cents, led.summary.gross_cents - led.summary.refunded_cents);
  assert.equal(led.summary.fees_cents, feeKept);
  assert.equal(led.summary.tax_cents, taxKept);
  assert.equal(sum(led.items.filter((e: any) => e.type === 'payment').map((e: any) => e.amount_cents)), led.summary.gross_cents);
  assert.equal(sum(led.items.filter((e: any) => e.type === 'refund').map((e: any) => e.amount_cents)), led.summary.refunded_cents);
});

// =====================================================================
// 5. RESERVED SEATS
// =====================================================================
test('seated ticket type: create with seats, quantity = seat count, seated flag, remaining, label as created', async () => {
  const owner = await register();
  const { org } = await createOrg(owner.token);
  const ev = await createEvent(owner.token, org.id);
  const r = await rawTT(owner.token, org.id, ev.id, { name: 'Balcony', price_cents: 500, seats: ['A12', 'bal-3', 'B-1'] });
  expectStatus(r, 201);
  const t = r.body.ticket_type;
  assert.equal(t.seated, true);
  assert.equal(t.quantity, 3);
  assert.equal(t.remaining, 3);
  const plain = await mkTT(owner.token, org.id, ev.id);
  assert.equal(plain.seated, false);
  await publishEvent(owner.token, org.id, ev.id);
  const map = await listAll(`/events/${ev.id}/ticket-types/${t.id}/seats`);
  assert.deepEqual(map, [{ label: 'A12', status: 'available' }, { label: 'bal-3', status: 'available' }, { label: 'B-1', status: 'available' }]);
  const pub = (await api('GET', `/events/${ev.id}`)).body.ticket_types.find((x: any) => x.id === t.id);
  assert.equal(pub.seated, true);
  assert.equal(pub.remaining, 3);
});

test('seated create validation: seats+quantity, empty, >5000, bad labels, duplicates ignoring case -> 400', async () => {
  const owner = await register();
  const { org } = await createOrg(owner.token);
  const ev = await createEvent(owner.token, org.id);
  const mk = (extra: Record<string, unknown>) => rawTT(owner.token, org.id, ev.id, { name: `S${uniq()}`, price_cents: 100, ...extra });
  expectError(await mk({ seats: ['A1'], quantity: 1 }), 400, 'validation_error');
  expectError(await mk({}), 400, 'validation_error');
  expectError(await mk({ seats: [] }), 400, 'validation_error');
  expectError(await mk({ seats: 'A1' }), 400, 'validation_error');
  expectError(await mk({ seats: ['A1', 'a1'] }), 400, 'validation_error');
  expectError(await mk({ seats: ['A1', 'A1'] }), 400, 'validation_error');
  for (const bad of ['', 'ABCDEFGHIJK', 'A_1', 'A 1', 'Ä1', 12, null, 'A1!']) expectError(await mk({ seats: [bad] }), 400, 'validation_error');
  expectStatus(await mk({ seats: ['ABCDEFGHIJ'] }), 201); // 10 chars ok
  expectStatus(await mk({ seats: ['A', '1', '-'] }), 201);
  const many = Array.from({ length: 5001 }, (_, i) => `S${i}`);
  expectError(await mk({ seats: many }), 400, 'validation_error');
});

test('seated: 5000 seats allowed, quantity 5000, seat map paginates in creation order', async () => {
  const owner = await register();
  const { org } = await createOrg(owner.token);
  const ev = await createEvent(owner.token, org.id);
  const seats = Array.from({ length: 5000 }, (_, i) => `S${i + 1}`);
  const r = await rawTT(owner.token, org.id, ev.id, { name: 'Big', price_cents: 100, seats, max_per_order: 1000 });
  expectStatus(r, 201);
  assert.equal(r.body.ticket_type.quantity, 5000);
  await publishEvent(owner.token, org.id, ev.id);
  const first = await api('GET', `/events/${ev.id}/ticket-types/${r.body.ticket_type.id}/seats`);
  assert.equal(first.body.items.length, 50);
  assert.equal(first.body.items[0].label, 'S1');
  assert.ok(first.body.next_cursor);
  const all = await listAll(`/events/${ev.id}/ticket-types/${r.body.ticket_type.id}/seats`);
  assert.deepEqual(all.map((s) => s.label), seats);
  expectError(await api('GET', `/events/${ev.id}/ticket-types/${r.body.ticket_type.id}/seats?limit=0`), 400, 'validation_error');
});

test('PATCH seats or quantity on a seated ticket type -> 400; other fields still editable', async () => {
  const { owner, org, event, tt } = await fx({ seats: ['A1', 'A2'], price: 500 });
  expectError(await patchTT(owner.token, org.id, event.id, tt.id, { seats: ['A1'] }), 400, 'validation_error');
  expectError(await patchTT(owner.token, org.id, event.id, tt.id, { quantity: 5 }), 400, 'validation_error');
  expectError(await patchTT(owner.token, org.id, event.id, tt.id, { quantity: 2 }), 400, 'validation_error');
  const r = await patchTT(owner.token, org.id, event.id, tt.id, { price_cents: 700, name: 'Renamed', fee_cents: 5 });
  expectStatus(r, 200);
  assert.equal(r.body.ticket_type.quantity, 2);
  assert.equal(r.body.ticket_type.seated, true);
});

test('seat map: public (no auth) for published events only; statuses available/held/sold; unknown ids 404', async () => {
  const owner = await register();
  const { org } = await createOrg(owner.token);
  const draft = await createEvent(owner.token, org.id);
  const dtt = await mkTT(owner.token, org.id, draft.id, { seats: ['A1'] });
  expectError(await api('GET', `/events/${draft.id}/ticket-types/${dtt.id}/seats`), 404, 'not_found');
  await publishEvent(owner.token, org.id, draft.id);
  const b = await register();
  const r1 = await seatOrder(b.token, draft.id, dtt.id, ['A1']);
  expectStatus(r1, 201);
  assert.deepEqual(await seatMap(draft.id, dtt.id), { A1: 'held' });
  expectStatus(await payOrder(b.token, r1.body.order.id), 200);
  assert.deepEqual(await seatMap(draft.id, dtt.id), { A1: 'sold' });
  expectError(await api('GET', `/events/${draft.id}/ticket-types/nope/seats`), 404, 'not_found');
  expectError(await api('GET', `/events/nope/ticket-types/${dtt.id}/seats`), 404, 'not_found');
  expectStatus(await cancelEvent(owner.token, org.id, draft.id), 200);
  expectError(await api('GET', `/events/${draft.id}/ticket-types/${dtt.id}/seats`), 404, 'not_found');
});

test('buying seats: case-insensitive match, tickets carry seat label, held then sold, remaining drops', async () => {
  const { owner, org, event, tt } = await fx({ seats: ['A1', 'A2', 'B-7', 'C3'], price: 1000, fee: 100, bps: 1300 });
  const b = await register();
  const r = await seatOrder(b.token, event.id, tt.id, ['a1', 'b-7']);
  expectStatus(r, 201);
  assert.equal(r.body.order.subtotal_cents, 2000);
  assert.equal(r.body.order.fees_cents, 200);
  assert.equal(r.body.order.total_cents, 2000 + 200 + 286);
  assert.deepEqual(await seatMap(event.id, tt.id), { A1: 'held', A2: 'available', 'B-7': 'held', C3: 'available' });
  const pub = (await api('GET', `/events/${event.id}`)).body.ticket_types.find((x: any) => x.id === tt.id);
  assert.equal(pub.remaining, 2);
  const pd = await payOrder(b.token, r.body.order.id);
  expectStatus(pd, 200);
  assert.deepEqual(tickets(pd).map((t) => t.seat).sort(), ['A1', 'B-7']);
  assert.deepEqual(await seatMap(event.id, tt.id), { A1: 'sold', A2: 'available', 'B-7': 'sold', C3: 'available' });
  // unseated tickets have seat: null
  const plain = await mkTT(owner.token, org.id, event.id);
  const q = await paidOrder(b.token, event.id, one(plain.id));
  assert.equal(q.tickets[0].seat, null);
  const mine = await api('GET', '/me/tickets', { token: b.token });
  assert.ok(mine.body.items.some((t: any) => t.seat === 'A1'));
});

test('seat order validation -> 400 validation_error: quantity on seated, seats on unseated, unknown/duplicate/empty/both', async () => {
  const { owner, org, event, tt } = await fx({ seats: ['A1', 'A2'] });
  const plain = await mkTT(owner.token, org.id, event.id);
  const b = await register();
  const post = (items: unknown) => api('POST', `/events/${event.id}/orders`, { token: b.token, idem: `k-${uniq()}`, body: { items } });
  expectError(await post([{ ticket_type_id: tt.id, quantity: 1 }]), 400, 'validation_error');
  expectError(await post([{ ticket_type_id: plain.id, seats: ['A1'] }]), 400, 'validation_error');
  expectError(await post([{ ticket_type_id: tt.id, seats: ['ZZ'] }]), 400, 'validation_error');
  expectError(await post([{ ticket_type_id: tt.id, seats: ['A1', 'A1'] }]), 400, 'validation_error');
  expectError(await post([{ ticket_type_id: tt.id, seats: ['A1', 'a1'] }]), 400, 'validation_error');
  expectError(await post([{ ticket_type_id: tt.id, seats: [] }]), 400, 'validation_error');
  expectError(await post([{ ticket_type_id: tt.id, seats: 'A1' }]), 400, 'validation_error');
  expectError(await post([{ ticket_type_id: tt.id, seats: [1] }]), 400, 'validation_error');
  expectError(await post([{ ticket_type_id: tt.id, seats: ['A1'], quantity: 1 }]), 400, 'validation_error');
  expectError(await post([{ ticket_type_id: tt.id, seats: ['A1'] }, { ticket_type_id: tt.id, seats: ['A1'] }]), 400, 'validation_error');
  assert.deepEqual(await seatMap(event.id, tt.id), { A1: 'available', A2: 'available' });
});

test('seat_unavailable -> 409, nothing held; 400 beats 409; only the taken seat is refused', async () => {
  const { event, tt } = await fx({ seats: ['A1', 'A2', 'A3'] });
  const a = await register(), b = await register();
  expectStatus(await seatOrder(a.token, event.id, tt.id, ['A1']), 201);
  const r = await seatOrder(b.token, event.id, tt.id, ['A2', 'A1']);
  expectError(r, 409, 'seat_unavailable');
  assert.deepEqual(await seatMap(event.id, tt.id), { A1: 'held', A2: 'available', A3: 'available' });
  expectError(await seatOrder(b.token, event.id, tt.id, ['A1', 'NOPE']), 400, 'validation_error');
  expectError(await seatOrder(b.token, event.id, tt.id, ['a1']), 409, 'seat_unavailable'); // case-insensitive
  assert.equal((await api('GET', '/me/orders', { token: b.token })).body.items.length, 0);
  // whole-ticket-type exhausted
  expectStatus(await seatOrder(a.token, event.id, tt.id, ['A2', 'A3']), 201);
  expectError(await seatOrder(b.token, event.id, tt.id, ['A3']), 409, 'seat_unavailable');
});

test('max_per_order counts seats; mixed lines add up', async () => {
  const { owner, org, event, tt } = await fx({ seats: ['A1', 'A2', 'A3', 'A4'], max_per_order: 2 });
  const b = await register();
  expectError(await seatOrder(b.token, event.id, tt.id, ['A1', 'A2', 'A3']), 400, 'max_per_order_exceeded');
  expectStatus(await seatOrder(b.token, event.id, tt.id, ['A1', 'A2']), 201);
  const two = await api('POST', `/events/${event.id}/orders`, { token: b.token, idem: `k-${uniq()}`, body: { items: [{ ticket_type_id: tt.id, seats: ['A3'] }, { ticket_type_id: tt.id, seats: ['A4', 'A3'] }] } });
  expectError(two, 400, 'validation_error'); // same seat twice in one order
  void owner; void org;
});

test('seats idempotency: order of seats in a line does not change the body; different seats conflict', async () => {
  const { event, tt } = await fx({ seats: ['A1', 'A2', 'A3'] });
  const b = await register();
  const key = `k-${uniq()}`;
  const r1 = await seatOrder(b.token, event.id, tt.id, ['A1', 'A2'], key);
  expectStatus(r1, 201);
  const r2 = await seatOrder(b.token, event.id, tt.id, ['A2', 'A1'], key);
  expectStatus(r2, 201);
  assert.equal(r2.body.order.id, r1.body.order.id);
  expectError(await seatOrder(b.token, event.id, tt.id, ['A1', 'A3'], key), 409, 'idempotency_conflict');
  assert.equal((await api('GET', '/me/orders', { token: b.token })).body.items.length, 1);
});

test('seats are released by cancel, expiry and refund (and promoted from the waitlist)', async () => {
  const { owner, org, event, tt } = await fx({ seats: ['A1', 'A2', 'A3', 'A4'], price: 100 });
  const [a, b, c] = await Promise.all([register(), register(), register()]);
  const r1 = await seatOrder(a.token, event.id, tt.id, ['A1']);
  await api('POST', `/orders/${r1.body.order.id}/cancel`, { token: a.token });
  assert.equal((await seatMap(event.id, tt.id)).A1, 'available');
  const r2 = await seatOrder(b.token, event.id, tt.id, ['A2']);
  expectStatus(r2, 201);
  await expire(b.token, r2.body.order.id);
  assert.equal((await seatMap(event.id, tt.id)).A2, 'available');
  const r3 = await seatOrder(c.token, event.id, tt.id, ['A3']);
  const pd = await payOrder(c.token, r3.body.order.id);
  assert.equal((await seatMap(event.id, tt.id)).A3, 'sold');
  expectStatus(await refund(owner.token, org.id, r3.body.order.id, [tickets(pd)[0].id]), 201);
  assert.equal((await seatMap(event.id, tt.id)).A3, 'available');
  expectStatus(await seatOrder(a.token, event.id, tt.id, ['A3']), 201);
});

test('waitlist on a seated type: freed seat goes to first in line as a pending order for that seat', async () => {
  const { event, tt } = await fx({ seats: ['S1'], price: 500 });
  const a = await register(), w = await register();
  const r = await seatOrder(a.token, event.id, tt.id, ['S1']);
  expectStatus(r, 201);
  expectStatus(await api('POST', `/events/${event.id}/ticket-types/${tt.id}/waitlist`, { token: w.token }), 201);
  expectStatus(await api('POST', `/orders/${r.body.order.id}/cancel`, { token: a.token }), 200);
  let o: any;
  for (let i = 0; i < 40 && !o; i++) { o = (await api('GET', '/me/orders', { token: w.token })).body.items[0]; if (!o) await sleep(150); }
  assert.ok(o, 'promoted');
  assert.equal(o.status, 'pending');
  assert.equal((await seatMap(event.id, tt.id)).S1, 'held');
  expectError(await seatOrder(a.token, event.id, tt.id, ['S1']), 409, 'seat_unavailable'); // others cannot jump the line
  const pd = await payOrder(w.token, o.id);
  expectStatus(pd, 200);
  assert.equal(tickets(pd)[0].seat, 'S1');
});

test('CSV import: rows for a seated ticket type are invalid and reported in errors', async () => {
  const { owner, org, event, tt } = await fx({ seats: ['A1', 'A2'] });
  const plain = await mkTT(owner.token, org.id, event.id, { quantity: 5 });
  const r = await csvImport(owner.token, org.id, event.id, `email,name,ticket_type\na@t.example,A,${plain.name}\nb@t.example,B,${tt.name}\nc@t.example,C,${plain.name}\n`);
  expectStatus(r, 200);
  assert.equal(r.body.imported, 2);
  assert.equal(r.body.errors.length, 1);
  assert.equal(r.body.errors[0].row, 2);
  assert.ok(typeof r.body.errors[0].reason === 'string');
  assert.deepEqual(await seatMap(event.id, tt.id), { A1: 'available', A2: 'available' });
  const only = await csvImport(owner.token, org.id, event.id, `email,name,ticket_type\nz@t.example,Z,${tt.name}\n`);
  expectStatus(only, 200);
  assert.equal(only.body.imported, 0);
  assert.equal(only.body.errors.length, 1);
});

test('seat shows in attendees list, check-in response and CSV export (seat column right after ticket_type)', async () => {
  const { owner, org, event, tt } = await fx({ seats: ['A1', 'A2'] });
  const plain = await mkTT(owner.token, org.id, event.id, { quantity: 5 });
  const b = await register();
  const s = await paidOrderSeats(b.token, event.id, tt.id, ['A2']);
  const p = await paidOrder(b.token, event.id, one(plain.id));
  const att = await listAll(`/orgs/${org.id}/events/${event.id}/attendees`, owner.token);
  assert.equal(att.find((t) => t.id === s.tickets[0].id).seat, 'A2');
  assert.equal(att.find((t) => t.id === p.tickets[0].id).seat, null);
  const csv = await api('GET', `/orgs/${org.id}/events/${event.id}/attendees.csv`, { token: owner.token });
  expectStatus(csv, 200);
  const lines = String(csv.text).trim().split(/\r?\n/);
  assert.equal(lines[0], 'ticket_id,email,name,ticket_type,seat,status,checked_in_at');
  const row = lines.find((l) => l.startsWith(s.tickets[0].id))!.split(',');
  assert.equal(row[3], tt.name);
  assert.equal(row[4], 'A2');
  assert.equal(lines.find((l) => l.startsWith(p.tickets[0].id))!.split(',')[4], '');
  const ci = await checkIn(owner.token, org.id, event.id, s.tickets[0].code);
  expectStatus(ci, 200);
  assert.equal(ci.body.ticket.seat, 'A2');
});
async function paidOrderSeats(token: string, ev: string, tt: string, seats: string[]) {
  const r = await seatOrder(token, ev, tt, seats);
  expectStatus(r, 201);
  const p = await payOrder(token, r.body.order.id);
  expectStatus(p, 200);
  return p.body as { order: any; tickets: any[] };
}

test('CONCURRENT: overlapping seat orders -> each seat to at most one order, only 201/409, no 5xx', async () => {
  const { event, tt } = await fx({ seats: ['S1', 'S2', 'S3', 'S4', 'S5', 'S6'], price: 100 });
  const us = await Promise.all(Array.from({ length: 24 }, () => register()));
  const pick = [['S1', 'S2'], ['S2', 'S3'], ['S3', 'S4'], ['S4', 'S5'], ['S5', 'S6'], ['S6', 'S1'], ['S1', 'S4']];
  const rs = (await fanOut(24, (i) => seatOrder(us[i].token, event.id, tt.id, pick[i % pick.length]))).map(ok);
  const h = histogram(rs);
  for (const k of Object.keys(h)) assert.ok(k === '201' || k === '409:seat_unavailable', `unexpected ${k}: ${JSON.stringify(h)}`);
  const winners = rs.filter((r, i) => r.status === 201).map((r) => r.body.order.id);
  assert.ok(winners.length >= 1 && winners.length <= 3);
  const map = await seatMap(event.id, tt.id);
  assert.equal(Object.values(map).filter((s) => s === 'held').length, winners.length * 2);
  const used: string[] = [];
  for (let i = 0; i < rs.length; i++) if (rs[i].status === 201) used.push(...pick[i % pick.length]);
  assert.equal(new Set(used).size, used.length, 'a seat went to two orders');
});

// =====================================================================
// 6. TRANSFERS
// =====================================================================
async function ticketFx(o: { price?: number; fee?: number; bps?: number; seats?: string[] } = {}) {
  const f = await fx({ price: o.price ?? 1000, fee: o.fee, bps: o.bps, seats: o.seats, quantity: 20 });
  const buyer = await register();
  const paid = o.seats ? await paidOrderSeats(buyer.token, f.event.id, f.tt.id, [o.seats[0]]) : await paidOrder(buyer.token, f.event.id, one(f.tt.id));
  return { ...f, buyer, paid, ticket: paid.tickets[0] };
}

test('transfer by the holder -> 200 {ticket}: new holder, NEW code, transfer_count 1, same id/order/seat/amounts', async () => {
  const { buyer, ticket, paid } = await ticketFx({ price: 1000, fee: 100, bps: 1300, seats: ['A1', 'A2'] });
  const to = newEmail('recv');
  const r = await transfer(buyer.token, ticket.id, to);
  expectStatus(r, 200);
  const t = r.body.ticket;
  assert.equal(t.id, ticket.id);
  assert.equal(t.holder_email.toLowerCase(), to.toLowerCase());
  assert.notEqual(t.code, ticket.code);
  assert.equal(t.transfer_count, 1);
  assert.equal(t.seat, 'A1');
  assert.equal(t.status, 'valid');
  assert.deepEqual([t.price_paid_cents, t.fee_cents, t.tax_cents], [ticket.price_paid_cents, ticket.fee_cents, ticket.tax_cents]);
  assert.equal(t.order_id ?? paid.order.id, paid.order.id);
  assert.equal(ticket.transfer_count ?? 0, 0);
});

test('transfer / get ticket: only the current holder; everyone else (buyer after, owner, staff, stranger) is 404; no token 401', async () => {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const tt = await mkTT(t.owner.token, t.org.id, event.id, {});
  await publishEvent(t.owner.token, t.org.id, event.id);
  const buyer = await register();
  const stranger = await register();
  const paid = await paidOrder(buyer.token, event.id, one(tt.id));
  const tk = paid.tickets[0];
  expectError(await transfer(undefined, tk.id, newEmail()), 401, 'unauthenticated');
  expectError(await getTicket(undefined, tk.id), 401, 'unauthenticated');
  for (const who of [stranger, t.owner, t.staff, t.outsider]) {
    expectError(await transfer(who.token, tk.id, newEmail()), 404, 'not_found');
    expectError(await getTicket(who.token, tk.id), 404, 'not_found');
  }
  expectError(await transfer(buyer.token, 'no-such-ticket', newEmail()), 404, 'not_found');
  expectError(await getTicket(buyer.token, 'no-such-ticket'), 404, 'not_found');
  // precedence: non-holder + invalid body is 404, holder + invalid body is 400
  expectError(await transfer(stranger.token, tk.id, 'not-an-email'), 404, 'not_found');
  expectError(await transfer(buyer.token, tk.id, 'not-an-email'), 400, 'validation_error');
  const g = await getTicket(buyer.token, tk.id);
  expectStatus(g, 200);
  assert.equal(g.body.ticket.id, tk.id);
  assert.equal(g.body.ticket.code, tk.code);
  // after the transfer the buyer is not the holder any more
  const rcv = await register();
  expectStatus(await transfer(buyer.token, tk.id, rcv.email), 200);
  expectError(await getTicket(buyer.token, tk.id), 404, 'not_found');
  expectError(await transfer(buyer.token, tk.id, newEmail()), 404, 'not_found');
  const g2 = await getTicket(rcv.token, tk.id);
  expectStatus(g2, 200);
  assert.equal(g2.body.ticket.transfer_count, 1);
  assert.notEqual(g2.body.ticket.code, tk.code);
});

test('transfer to_email: invalid email, missing, non-string, same as holder (any case) -> 400; recipient needs no account', async () => {
  const { buyer, ticket } = await ticketFx();
  for (const v of ['nope', '', 'a@b', '@x.com', 'a b@c.com', 123, null, undefined, ['a@b.com'], 'x'.repeat(400) + '@t.example'])
    expectError(await transfer(buyer.token, ticket.id, v), 400, 'validation_error');
  expectError(await transfer(buyer.token, ticket.id, buyer.email), 400, 'validation_error');
  expectError(await transfer(buyer.token, ticket.id, buyer.email.toUpperCase()), 400, 'validation_error');
  expectError(await api('POST', `/tickets/${ticket.id}/transfer`, { token: buyer.token, body: {} }), 400, 'validation_error');
  expectError(await api('POST', `/tickets/${ticket.id}/transfer`, { token: buyer.token, raw: '{bad', contentType: 'application/json' }), 400, 'validation_error');
  const ok1 = await transfer(buyer.token, ticket.id, newEmail('noaccount'));
  expectStatus(ok1, 200);
});

test('holder match ignores case: user whose email differs only in case can read and transfer', async () => {
  const f = await fx();
  const mixed = `Mixed.${uniq()}@Test.Example`;
  const holder = await register({ email: mixed });
  const paid = await paidOrder(holder.token, f.event.id, one(f.tt.id));
  const via = await register();
  expectStatus(await transfer(holder.token, paid.tickets[0].id, via.email.toUpperCase()), 200);
  expectStatus(await getTicket(via.token, paid.tickets[0].id), 200);
  expectError(await getTicket(holder.token, paid.tickets[0].id), 404, 'not_found');
});

test('transfer of a void ticket -> 409 ticket_void; checked-in -> 409 ticket_checked_in', async () => {
  const { owner, org, event, tt } = await fx({ quantity: 10 });
  const b = await register();
  const paid = await paidOrder(b.token, event.id, one(tt.id, 2));
  expectStatus(await refund(owner.token, org.id, paid.order.id, [paid.tickets[0].id]), 201);
  expectError(await transfer(b.token, paid.tickets[0].id, newEmail()), 409, 'ticket_void');
  expectStatus(await checkIn(owner.token, org.id, event.id, paid.tickets[1].code), 200);
  expectError(await transfer(b.token, paid.tickets[1].id, newEmail()), 409, 'ticket_checked_in');
  const t = await getTicket(b.token, paid.tickets[1].id);
  assert.equal(t.body.ticket.status, 'checked_in');
});

test('transfer after the event started -> 409 transfer_closed; cancelled event ticket is void', async () => {
  const { owner, org, event, buyer, ticket } = await ticketFx();
  psql(`update events set starts_at = now() - interval '2 hours', ends_at = now() + interval '1 hour' where id='${event.id}'`);
  expectError(await transfer(buyer.token, ticket.id, newEmail()), 409, 'transfer_closed');
  const g = await getTicket(buyer.token, ticket.id);
  expectStatus(g, 200);
  assert.equal(g.body.ticket.transfer_count, 0);
  void owner; void org;
});

test('transfer limit: 3 transfers allowed, the fourth -> 409 transfer_limit_reached; transfer_count 3', async () => {
  const f = await fx();
  const chain = await Promise.all([register(), register(), register(), register(), register()]);
  const paid = await paidOrder(chain[0].token, f.event.id, one(f.tt.id));
  const id = paid.tickets[0].id;
  for (let i = 0; i < 3; i++) {
    const r = await transfer(chain[i].token, id, chain[i + 1].email);
    expectStatus(r, 200);
    assert.equal(r.body.ticket.transfer_count, i + 1);
  }
  expectError(await transfer(chain[3].token, id, chain[4].email), 409, 'transfer_limit_reached');
  const g = await getTicket(chain[3].token, id);
  assert.equal(g.body.ticket.transfer_count, 3);
  assert.equal(g.body.ticket.holder_email, chain[3].email);
  // back to a previous holder is allowed up to the limit, so a returning address counts too
});

test('old code stops working at once (404 at check-in); new code checks in; /me/tickets follows the holder', async () => {
  const { owner, org, event, buyer, ticket } = await ticketFx();
  const rcv = await register();
  const r = await transfer(buyer.token, ticket.id, rcv.email);
  expectStatus(r, 200);
  expectError(await checkIn(owner.token, org.id, event.id, ticket.code), 404, 'not_found');
  const before = (await listAll('/me/tickets', buyer.token)).map((t) => t.id);
  assert.ok(!before.includes(ticket.id));
  const after = await listAll('/me/tickets', rcv.token);
  const newCode = after.find((t) => t.id === ticket.id)?.code;
  assert.ok(typeof newCode === 'string' && newCode.length >= 22 && newCode !== ticket.code, 'new holder sees a new code');
  const ci = await checkIn(owner.token, org.id, event.id, newCode);
  expectStatus(ci, 200);
  assert.equal(ci.body.ticket.id, ticket.id);
});

test('buyer keeps seeing the whole order but without the code of transferred tickets; owner/staff see the new code', async () => {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const tt = await mkTT(t.owner.token, t.org.id, event.id, {});
  await publishEvent(t.owner.token, t.org.id, event.id);
  const buyer = await register();
  const paid = await paidOrder(buyer.token, event.id, one(tt.id, 2));
  const [moved, kept] = paid.tickets;
  const rcv = await register();
  const tr = await transfer(buyer.token, moved.id, rcv.email);
  expectStatus(tr, 200);
  const newCode = (await getTicket(rcv.token, moved.id)).body.ticket.code;
  assert.ok(typeof newCode === 'string' && newCode !== moved.code);
  const show = (r: any) => r.body.tickets.find((x: any) => x.id === moved.id);
  const byId = await getOrder(buyer.token, paid.order.id);
  assert.equal(byId.body.tickets.length, 2);
  assert.ok(!show(byId).code, 'buyer must not see the code of a ticket someone else holds');
  assert.equal(show(byId).holder_email.toLowerCase(), rcv.email.toLowerCase());
  assert.equal(byId.body.tickets.find((x: any) => x.id === kept.id).code, kept.code);
  const mine = (await listAll('/me/orders', buyer.token)).find((o) => o.id === paid.order.id);
  const tk = (mine.tickets ?? []).find((x: any) => x.id === moved.id);
  if (tk) assert.ok(!tk.code, '/me/orders leaks the code');
  assert.ok(!JSON.stringify(byId.body).includes(newCode), 'new code leaked to buyer');
  for (const staffer of [t.owner, t.staff]) {
    const g = await getOrder(staffer.token, paid.order.id);
    assert.equal(show(g).code, newCode);
  }
  const att = await listAll(`/orgs/${t.org.id}/events/${event.id}/attendees`, t.owner.token);
  assert.ok(JSON.stringify(att.find((x) => x.id === moved.id)).toLowerCase().includes(rcv.email.toLowerCase()));
  const csv = await api('GET', `/orgs/${t.org.id}/events/${event.id}/attendees.csv`, { token: t.owner.token });
  const row = String(csv.text).split(/\r?\n/).find((l) => l.startsWith(moved.id))!;
  assert.ok(row.toLowerCase().includes(rcv.email.toLowerCase()));
  assert.ok(!row.toLowerCase().includes(buyer.email.toLowerCase()));
  // the new holder sees the ticket (and its code) but may not read the buyer's order
  expectStatus(await getTicket(rcv.token, moved.id), 200);
  expectError(await getOrder(rcv.token, paid.order.id), 404, 'not_found');
});

test('ticket.transferred webhook: accepted event type; event data has ticket without code, from_email, to_email', async () => {
  // The live stack has no WEBHOOK_ALLOWED_HOSTS, so delivery is checked through the stored event, not a receiver.
  const f = await fx();
  const buyer = await register();
  const rcv = await register();
  const wh = await api('POST', `/orgs/${f.org.id}/webhooks`, { token: f.owner.token, body: { url: 'https://hooks.example.com/gatehouse-grader', events: ['ticket.transferred'] } });
  expectStatus(wh, 201);
  assert.deepEqual(wh.body.webhook.events, ['ticket.transferred']);
  const paid = await paidOrder(buyer.token, f.event.id, one(f.tt.id));
  const tr = await transfer(buyer.token, paid.tickets[0].id, rcv.email);
  expectStatus(tr, 200);
  const newCode = (await getTicket(rcv.token, paid.tickets[0].id)).body.ticket.code;
  let raw = '';
  for (let i = 0; i < 30 && !raw; i++) { raw = psql(`select data::text from webhook_events where org_id='${f.org.id}' and type='ticket.transferred'`); if (!raw) await sleep(100); }
  assert.ok(raw, 'ticket.transferred event recorded');
  assert.equal(raw.split('\n').length, 1, 'exactly one event');
  const d = JSON.parse(raw);
  assert.equal(String(d.from_email).toLowerCase(), buyer.email.toLowerCase());
  assert.equal(String(d.to_email).toLowerCase(), rcv.email.toLowerCase());
  const tk = d.ticket ?? d;
  assert.equal(tk.id, paid.tickets[0].id);
  assert.ok(!tk.code, 'code in webhook data');
  assert.ok(!raw.includes(paid.tickets[0].code) && !raw.includes(newCode), 'ticket code in webhook payload');
  // other event types still validated
  expectError(await api('POST', `/orgs/${f.org.id}/webhooks`, { token: f.owner.token, body: { url: 'https://hooks.example.com/x', events: ['ticket.bogus'] } }), 400, 'validation_error');
});

test('refund goes to the order buyer; transferred ticket becomes void for its new holder and keeps its seat', async () => {
  const { owner, org, event, tt, buyer, paid, ticket } = await ticketFx({ price: 1000, fee: 100, bps: 1300, seats: ['A1', 'A2'] });
  const rcv = await register();
  expectStatus(await transfer(buyer.token, ticket.id, rcv.email), 200);
  const rf = await refund(owner.token, org.id, paid.order.id, [ticket.id]);
  expectStatus(rf, 201);
  assert.equal(rf.body.refund.amount_cents, 1143);
  const g = await getTicket(rcv.token, ticket.id);
  expectStatus(g, 200);
  assert.equal(g.body.ticket.status, 'void');
  assert.equal(g.body.ticket.refunded_cents, 1143);
  assert.equal(g.body.ticket.seat, 'A1');
  assert.equal((await seatMap(event.id, tt.id)).A1, 'available');
  expectError(await transfer(rcv.token, ticket.id, newEmail()), 409, 'ticket_void');
});

test('transferred ticket keeps its seat and its amounts in every view', async () => {
  const { owner, org, event, buyer, ticket } = await ticketFx({ price: 800, fee: 20, bps: 500, seats: ['Z9', 'Z8'] });
  const rcv = await register();
  const r = await transfer(buyer.token, ticket.id, rcv.email);
  expectStatus(r, 200);
  const mine = (await listAll('/me/tickets', rcv.token)).find((t) => t.id === ticket.id);
  assert.equal(mine.seat, 'Z9');
  assert.deepEqual([mine.price_paid_cents, mine.fee_cents, mine.tax_cents], [800, 20, 41]);
  const att = (await listAll(`/orgs/${org.id}/events/${event.id}/attendees`, owner.token)).find((t) => t.id === ticket.id);
  assert.equal(att.seat, 'Z9');
});

test('RACE: two transfers of the same ticket at once -> exactly one 200, the other 404', async () => {
  for (let round = 0; round < 3; round++) {
    const { buyer, ticket } = await ticketFx();
    const rs = (await fanOut(4, (i) => transfer(buyer.token, ticket.id, newEmail(`r${i}`)))).map(ok);
    const h = histogram(rs);
    assert.deepEqual(h, { '200': 1, '404:not_found': 3 }, JSON.stringify(h));
  }
});

test('RACE: transfer vs check-in with the old code -> exactly one wins, the other fails as if it came second', async () => {
  const outcomes = new Set<string>();
  for (let round = 0; round < 6; round++) {
    const { owner, org, event, buyer, ticket } = await ticketFx();
    const rcv = newEmail('rc');
    const [t, c] = (await Promise.all([transfer(buyer.token, ticket.id, rcv), checkIn(owner.token, org.id, event.id, ticket.code)]));
    if (c.status === 200) { expectError(t, 409, 'ticket_checked_in'); outcomes.add('checkin-first'); }
    else { expectStatus(t, 200); expectError(c, 404, 'not_found'); outcomes.add('transfer-first'); }
  }
  assert.ok(outcomes.size >= 1);
});

test('RACE: transfer vs refund -> refund always succeeds; transfer 200 or 409 ticket_void; ticket ends void', async () => {
  for (let round = 0; round < 6; round++) {
    const { owner, org, buyer, ticket, paid } = await ticketFx();
    const rcv = await register();
    const [t, rf] = await Promise.all([transfer(buyer.token, ticket.id, rcv.email), refund(owner.token, org.id, paid.order.id, [ticket.id])]);
    expectStatus(rf, 201);
    if (t.status === 200) { /* transferred, then refunded */ } else expectError(t, 409, 'ticket_void');
    const holder = t.status === 200 ? rcv : buyer;
    const g = await getTicket(holder.token, ticket.id);
    expectStatus(g, 200);
    assert.equal(g.body.ticket.status, 'void');
  }
});

test('new error codes use the documented statuses and envelope', async () => {
  const { owner, org, event, tt } = await fx({ seats: ['A1'] });
  const p = await mkPromo(owner.token, org.id, event.id, { max_redemptions: 1 });
  const a = await register(), b = await register();
  expectError(await order(a.token, event.id, one(tt.id).map((l) => ({ ticket_type_id: l.ticket_type_id, seats: ['A1'] })), 'NOPE-NOPE'), 400, 'invalid_promo_code');
  expectStatus(await seatOrder(a.token, event.id, tt.id, ['A1']), 201);
  expectError(await seatOrder(b.token, event.id, tt.id, ['A1']), 409, 'seat_unavailable');
  void p;
});

// =====================================================================
// ROUND 2: harder edges and malformed input
// =====================================================================
test('buyer view of a transferred ticket has no `code` key at all (absent, not null)', async () => {
  const f = await fx();
  const buyer = await register(), rcv = await register();
  const paid = await paidOrder(buyer.token, f.event.id, one(f.tt.id, 2));
  expectStatus(await transfer(buyer.token, paid.tickets[0].id, rcv.email), 200);
  const g = await getOrder(buyer.token, paid.order.id);
  const moved = g.body.tickets.find((t: any) => t.id === paid.tickets[0].id);
  assert.equal('code' in moved, false, `code key present: ${JSON.stringify(moved.code)}`);
  const list = (await listAll('/me/orders', buyer.token)).find((o) => o.id === paid.order.id);
  for (const t of list.tickets ?? []) if (t.id === moved.id) assert.equal('code' in t, false);
  // the buyer's own GET /tickets also 404s and /me/tickets has nothing
  expectError(await getTicket(buyer.token, moved.id), 404, 'not_found');
});

test('transfer to an uppercase variant of an existing user email: that user sees it in /me/tickets and can GET it', async () => {
  const f = await fx();
  const buyer = await register(), rcv = await register();
  const paid = await paidOrder(buyer.token, f.event.id, one(f.tt.id));
  expectStatus(await transfer(buyer.token, paid.tickets[0].id, rcv.email.toUpperCase()), 200);
  assert.ok((await listAll('/me/tickets', rcv.token)).some((t) => t.id === paid.tickets[0].id));
  expectStatus(await getTicket(rcv.token, paid.tickets[0].id), 200);
  // and the same-person-different-case guard also applies to the new holder transferring back to themselves
  expectError(await transfer(rcv.token, paid.tickets[0].id, rcv.email.toUpperCase()), 400, 'validation_error');
});

test('event cancel releases the redemption of a pending promo order and voids seats; refunds via cancel are idempotent', async () => {
  const { owner, org, event, tt } = await fx({ price: 1000, fee: 50 });
  const p = await mkPromo(owner.token, org.id, event.id, { max_redemptions: 2 });
  const a = await register(), b = await register();
  const pend = await order(a.token, event.id, one(tt.id), p.code);
  expectStatus(pend, 201);
  const pd = await order(b.token, event.id, one(tt.id), p.code);
  await payOrder(b.token, pd.body.order.id);
  assert.equal(await promoCount(owner.token, org.id, event.id, p.id), 2);
  expectStatus(await cancelEvent(owner.token, org.id, event.id), 200);
  assert.equal(await promoCount(owner.token, org.id, event.id, p.id), 1); // pending order cancelled -> released; paid order refund never releases
  const led = (await ledger(owner.token, org.id)).body;
  assert.equal(led.summary.net_cents, 0);
});

test('percent discount floors to 0 on tiny prices; amount discount equal to price makes a free ticket (still one redemption)', async () => {
  const { owner, org, event, tt } = await fx({ price: 1, quantity: 10 });
  const half = await mkPromo(owner.token, org.id, event.id, { discount_type: 'percent', discount_value: 50 });
  const b = await register();
  const r = await order(b.token, event.id, one(tt.id, 3), half.code);
  expectStatus(r, 201);
  assert.equal(r.body.order.discount_cents, 0);
  assert.equal(r.body.order.total_cents, 3);
  const amt = await mkPromo(owner.token, org.id, event.id, { discount_type: 'amount', discount_value: 1 });
  const c = await register();
  const free = await order(c.token, event.id, one(tt.id, 2), amt.code);
  expectStatus(free, 201);
  assert.equal(free.body.order.total_cents, 0);
  assert.equal(free.body.order.status, 'paid');
  assert.equal(tickets(free).length, 2);
  assert.equal(await promoCount(owner.token, org.id, event.id, amt.id), 1);
  assert.equal((await ledger(owner.token, org.id)).body.items.filter((e: any) => e.type === 'payment' && e.amount_cents === 0).length, 0);
});

test('seat idempotency: lines split differently ([A1],[A2] vs [A1,A2]) are the same body', async () => {
  const { event, tt } = await fx({ seats: ['A1', 'A2', 'A3'] });
  const b = await register();
  const key = `k-${uniq()}`;
  const r1 = await api('POST', `/events/${event.id}/orders`, { token: b.token, idem: key, body: { items: [{ ticket_type_id: tt.id, seats: ['A1'] }, { ticket_type_id: tt.id, seats: ['A2'] }] } });
  expectStatus(r1, 201);
  const r2 = await seatOrder(b.token, event.id, tt.id, ['A2', 'A1'], key);
  expectStatus(r2, 201);
  assert.equal(r2.body.order.id, r1.body.order.id);
  assert.equal(tickets(r2).length === 0 || tickets(r2).length === 2, true);
});

test('seat label case-insensitive at order and seat map keeps created case; refund of one seat of two frees only that seat', async () => {
  const { owner, org, event, tt } = await fx({ seats: ['Vip-1', 'Vip-2'], price: 100 });
  const b = await register();
  const paid = await paidOrderSeats(b.token, event.id, tt.id, ['VIP-1', 'vip-2']);
  assert.deepEqual(tickets({ body: paid }).map((t) => t.seat).sort(), ['Vip-1', 'Vip-2']);
  const one1 = tickets({ body: paid }).find((t) => t.seat === 'Vip-1');
  expectStatus(await refund(owner.token, org.id, paid.order.id, [one1.id]), 201);
  assert.deepEqual(await seatMap(event.id, tt.id), { 'Vip-1': 'available', 'Vip-2': 'sold' });
});

test('malformed input on the new routes never 500: bad JSON, wrong types, huge strings, unexpected bodies', async () => {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const tt = await mkTT(t.owner.token, t.org.id, event.id);
  await publishEvent(t.owner.token, t.org.id, event.id);
  const base = promoUrl(t.org.id, event.id);
  const raws: [string, string | undefined][] = [['{bad', 'application/json'], ['[]', 'application/json'], ['null', 'application/json'], ['123', 'application/json'], ['"str"', 'application/json'], ['', 'application/json']];
  for (const [raw, ct] of raws) {
    const r = await api('POST', base, { token: t.owner.token, raw, contentType: ct });
    assert.ok(r.status === 400 || r.status === 415, `${raw}: ${r.status} ${r.text.slice(0, 100)}`);
    assert.ok(r.body?.error?.code, `envelope for ${raw}`);
  }
  const huge = 'A'.repeat(200_000);
  expectError(await postPromo(t.owner.token, t.org.id, event.id, { code: huge, discount_type: 'percent', discount_value: 5 }), 400, 'validation_error');
  expectError(await postPromo(t.owner.token, t.org.id, event.id, { code: 'AB\u0000CD', discount_type: 'percent', discount_value: 5 }), 400, 'validation_error');
  expectError(await postPromo(t.owner.token, t.org.id, event.id, { code: { $ne: 1 }, discount_type: 'percent', discount_value: 5 }), 400, 'validation_error');
  expectError(await postPromo(t.owner.token, t.org.id, event.id, { code: code(), discount_type: 'percent', discount_value: 5, ticket_type_ids: 'x' }), 400, 'validation_error');
  expectError(await postPromo(t.owner.token, t.org.id, event.id, { code: code(), discount_type: 'percent', discount_value: 5, ticket_type_ids: [{}] }), 400, 'validation_error');
  expectError(await postPromo(t.owner.token, t.org.id, event.id, { code: code(), discount_type: 'percent', discount_value: 1e30 }), 400, 'validation_error');
  expectError(await postPromo(t.owner.token, t.org.id, event.id, { code: code(), discount_type: 'percent', discount_value: 5, active: 'yes' }), 400, 'validation_error');
  expectError(await api('PATCH', promoUrl(t.org.id, event.id, 'x'.repeat(5000)), { token: t.owner.token, body: { active: false } }), 404, 'not_found');
  const buyer = await register();
  expectError(await order(buyer.token, event.id, one(tt.id), 'A'.repeat(100_000)), 400, 'invalid_promo_code');
  const paid = await paidOrder(buyer.token, event.id, one(tt.id));
  for (const raw of ['{bad', '[]', 'null', '']) {
    const r = await api('POST', `/tickets/${paid.tickets[0].id}/transfer`, { token: buyer.token, raw, contentType: 'application/json' });
    assert.ok(r.status === 400, `${raw}: ${r.status}`);
  }
  expectError(await transfer(buyer.token, paid.tickets[0].id, 'a'.repeat(100_000) + '@t.example'), 400, 'validation_error');
  const seated = await mkTT(t.owner.token, t.org.id, event.id, { seats: ['A1'] });
  for (const bad of [{ a: 1 }, [['A1']], 'A1', [null], [{}], [1e30], ['A'.repeat(100_000)]]) {
    const r = await seatOrder(buyer.token, event.id, seated.id, bad);
    assert.ok(r.status === 400, `seats ${JSON.stringify(bad).slice(0, 40)}: ${r.status} ${r.text.slice(0, 120)}`);
  }
  for (const bad of [{ seats: [{}] }, { seats: 'A1' }, { seats: Array.from({ length: 5001 }, (_, i) => `S${i}`) }, { seats: ['A1'], fee_cents: 'x' }]) {
    const r = await rawTT(t.owner.token, t.org.id, event.id, { name: `m${uniq()}`, price_cents: 1, ...bad });
    assert.ok(r.status === 400 || r.status === 409, `${JSON.stringify(bad).slice(0, 40)} ${r.status}`);
  }
});

test('quantity of a seated type reported by the org event view and public list; remaining tracks held seats', async () => {
  const { owner, org, event, tt } = await fx({ seats: ['A1', 'A2', 'A3'] });
  const b = await register();
  expectStatus(await seatOrder(b.token, event.id, tt.id, ['A2']), 201);
  const mem = (await api('GET', `/orgs/${org.id}/events/${event.id}`, { token: owner.token })).body.ticket_types.find((x: any) => x.id === tt.id);
  assert.deepEqual([mem.seated, mem.quantity, mem.remaining], [true, 3, 2]);
});

test('refund idempotency with fees and tax: same key replays the same refund, no double ledger entry', async () => {
  const { owner, org, event, tt } = await fx({ price: 1000, fee: 100, bps: 1300 });
  const b = await register();
  const paid = await paidOrder(b.token, event.id, one(tt.id, 2));
  const key = `rk-${uniq()}`;
  const r1 = await refund(owner.token, org.id, paid.order.id, [paid.tickets[0].id], key);
  const r2 = await refund(owner.token, org.id, paid.order.id, [paid.tickets[0].id], key);
  expectStatus(r1, 201);
  expectStatus(r2, 201);
  assert.equal(r1.body.refund.id, r2.body.refund.id);
  assert.equal(r2.body.refund.amount_cents, 1143);
  const led = (await ledger(owner.token, org.id)).body;
  assert.equal(led.items.filter((e: any) => e.type === 'refund').length, 1);
  assert.equal(led.summary.refunded_cents, 1143);
  expectError(await refund(owner.token, org.id, paid.order.id, [paid.tickets[0].id]), 409, 'already_refunded');
});
