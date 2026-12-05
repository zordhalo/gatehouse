// Addendum B section 1: promo codes. CRUD, team rules, using a code, release rules, idempotency. Fresh tenant per test.
// IDs follow docs/research/addendum-02/05-spec-lawyer.md section 4 (P = CRUD, U = use, M = team rules).
// Routes and fields do not exist until Addendum B lands: failures here before then are expected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addMember, api, cancelEvent, CARD_DECLINE, createEvent, expectError, expectStatus, listAll, payOrder, psql, publishedEvent,
  refund, register, setupTenant, uniq,
} from './helpers.ts';
import { mkMember, mkTeam } from './teams-visibility-helpers.ts';
import {
  cancelOrderHttp, createPromo, createTicketTypeRaw, dbRedemptions, expireNow, fixture, getOrder, line, listPromos, mkPromo, noServerError,
  orderWithPromo, patchEvent, patchPromo, patchTicketType, pricedEvent, promoPath, redemptions, sleep, users, buyAndPay, type F,
} from './addendum-b-helpers.ts';

const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const HOUR = 3_600_000;
const body = (extra: Record<string, unknown> = {}) => ({ code: `V${uniq().toUpperCase()}`, discount_type: 'percent', discount_value: 10, ...extra });
const without = (b: Record<string, unknown>, k: string) => { const c = { ...b }; delete c[k]; return c; };
const bad = async (f: F, b: unknown, label: string) => {
  const r = await createPromo(f.owner, f.orgId, f.event.id, b);
  assert.equal(r.status, 400, `${label}: expected 400, got ${r.status} ${r.text.slice(0, 200)}`);
  expectError(r, 400, 'validation_error');
};
const ok = async (f: F, b: unknown, label: string) => {
  const r = await createPromo(f.owner, f.orgId, f.event.id, b);
  assert.equal(r.status, 201, `${label}: expected 201, got ${r.status} ${r.text.slice(0, 200)}`);
  return r.body.promo_code;
};
const invalidCode = (r: any) => expectError(r, 400, 'invalid_promo_code');

// ======================= CRUD =======================

test('ADD-2.P01/P02/P03/P04 create: 201 shape, upper-case, owner and staff, case-insensitive uniqueness per event', async () => {
  const f = await fixture();
  const r = await createPromo(f.owner, f.orgId, f.event.id, { code: 'save10', discount_type: 'percent', discount_value: 10 });
  expectStatus(r, 201);
  const p = r.body.promo_code;
  assert.equal(p.code, 'SAVE10', 'returned in upper case');
  assert.equal(p.redemptions, 0);
  assert.equal(p.active, true);
  assert.equal(p.discount_type, 'percent');
  assert.equal(p.discount_value, 10);
  assert.equal(p.max_redemptions, null);
  assert.equal(typeof p.id, 'string');
  assert.match(p.created_at, /Z$/);
  // staff can create too
  expectStatus(await createPromo(f.t.staff.token, f.orgId, f.event.id, { code: 'FIVEOFF', discount_type: 'amount', discount_value: 500 }), 201);
  // same code in any case: 409 promo_code_taken
  for (const c of ['SaVe10', 'SAVE10', 'save10']) expectError(await createPromo(f.owner, f.orgId, f.event.id, { code: c, discount_type: 'percent', discount_value: 5 }), 409, 'promo_code_taken');
  // the same code on another event is fine
  const e2 = await pricedEvent(f.owner, f.orgId);
  expectStatus(await createPromo(f.owner, f.orgId, e2.event.id, { code: 'SAVE10', discount_type: 'percent', discount_value: 10 }), 201);
});

test('ADD-2.P06/P07/P08 code rules: 4 to 32 of letters, digits, hyphens', async () => {
  const f = await fixture();
  for (const code of ['abc', 'a'.repeat(33), '']) await bad(f, body({ code }), `code length ${code.length}`);
  for (const code of ['AB CD', 'AB_CD', 'ÀBCD', 'AB.CD', 'AB+CD', ' ABCD', 1234, null, true, ['ABCD']]) await bad(f, body({ code }), `code ${JSON.stringify(code)}`);
  await bad(f, without(body(), 'code'), 'code missing');
  const four = await ok(f, body({ code: 'a1-b' }), 'four chars');
  assert.equal(four.code, 'A1-B');
  const long = await ok(f, body({ code: `x-${'9'.repeat(30)}` }), '32 chars');
  assert.equal(long.code.length, 32);
  await ok(f, body({ code: '----' }), 'hyphens only');
});

test('ADD-2.P09-P14 discount_type, discount_value, max_redemptions validation', async () => {
  const f = await fixture();
  for (const t of ['fixed', 'PERCENT', 1, null, true]) await bad(f, body({ discount_type: t }), `type ${JSON.stringify(t)}`);
  await bad(f, without(body(), 'discount_type'), 'type missing');
  await bad(f, without(body(), 'discount_value'), 'value missing');
  for (const v of [0, 101, -5, 1.5, '10', null]) await bad(f, body({ discount_type: 'percent', discount_value: v }), `percent ${JSON.stringify(v)}`);
  for (const v of [1, 100]) await ok(f, body({ discount_type: 'percent', discount_value: v }), `percent ${v}`);
  for (const v of [0, -1, 1.5, '5', null]) await bad(f, body({ discount_type: 'amount', discount_value: v }), `amount ${JSON.stringify(v)}`);
  for (const v of [1, 100_000_000]) await ok(f, body({ discount_type: 'amount', discount_value: v }), `amount ${v}`);
  for (const m of [0, -1, 1.5, '3', true]) await bad(f, body({ max_redemptions: m }), `max_redemptions ${JSON.stringify(m)}`);
  assert.equal((await ok(f, body({ max_redemptions: null }), 'max null')).max_redemptions, null);
  assert.equal((await ok(f, body(), 'max omitted')).max_redemptions, null);
  assert.equal((await ok(f, body({ max_redemptions: 7 }), 'max 7')).max_redemptions, 7);
});

test('ADD-2.P16/P17/P18 ticket_type_ids: own types only, empty or omitted means all', async () => {
  const f = await fixture();
  const e2 = await pricedEvent(f.owner, f.orgId);
  const other = await fixture(); // another org entirely
  await bad(f, body({ ticket_type_ids: [e2.tt.id] }), "another event's type (same org)");
  await bad(f, body({ ticket_type_ids: [other.tt.id] }), 'type of another org');
  await bad(f, body({ ticket_type_ids: ['tt_doesnotexist'] }), 'unknown id');
  await bad(f, body({ ticket_type_ids: [f.tt.id, e2.tt.id] }), 'mixed own and foreign');
  await bad(f, body({ ticket_type_ids: 'x' }), 'not an array');
  await bad(f, body({ ticket_type_ids: [1] }), 'array of numbers');
  assert.deepEqual((await ok(f, body(), 'omitted')).ticket_type_ids, []);
  assert.deepEqual((await ok(f, body({ ticket_type_ids: [] }), 'empty')).ticket_type_ids, []);
  assert.deepEqual((await ok(f, body({ ticket_type_ids: [f.tt.id] }), 'one own')).ticket_type_ids, [f.tt.id]);
});

test('ADD-2.P19/P20/P21 starts_at, ends_at, active', async () => {
  const f = await fixture();
  const s = iso(HOUR), e = iso(2 * HOUR);
  await bad(f, body({ starts_at: e, ends_at: s }), 'ends before starts');
  await bad(f, body({ starts_at: s, ends_at: s }), 'ends equal starts');
  for (const v of ['tomorrow', 12345, '', true]) await bad(f, body({ starts_at: v }), `starts_at ${JSON.stringify(v)}`);
  for (const v of ['tomorrow', 12345, '']) await bad(f, body({ ends_at: v }), `ends_at ${JSON.stringify(v)}`);
  const p = await ok(f, body({ starts_at: s, ends_at: e }), 'window');
  assert.match(p.starts_at, /Z$/);
  assert.match(p.ends_at, /Z$/);
  assert.equal(Date.parse(p.starts_at), Date.parse(s));
  assert.equal(Date.parse(p.ends_at), Date.parse(e));
  const open = await ok(f, body(), 'no window');
  assert.equal(open.starts_at, null);
  assert.equal(open.ends_at, null);
  assert.equal((await ok(f, body({ active: false }), 'inactive')).active, false);
  for (const v of ['no', 1, null]) await bad(f, body({ active: v }), `active ${JSON.stringify(v)}`);
  // body must be a JSON object
  for (const raw of [[], 'x', 5]) await bad(f, raw, `body ${JSON.stringify(raw)}`);
});

test('ADD-2.P22/P23/P24/P25 access and precedence: 401 > 404 > 400 > 409', async () => {
  const f = await fixture();
  const buyer = await register();
  const g = (token: string | undefined) => createPromo(token, f.orgId, f.event.id, body());
  expectError(await g(undefined), 401, 'unauthenticated');
  expectError(await g(f.t.outsider.token), 404, 'not_found');
  expectError(await g(buyer.token), 404, 'not_found');
  for (const ev of [`ev_${uniq()}`, 'not-an-id', ''].filter(Boolean)) expectError(await createPromo(f.owner, f.orgId, ev, body()), 404, 'not_found');
  const org2 = await fixture();
  expectError(await createPromo(f.owner, f.orgId, org2.event.id, body()), 404, 'not_found'); // event of another org
  expectError(await createPromo(org2.owner, f.orgId, f.event.id, body()), 404, 'not_found'); // owner of another org
  // 404 beats 400
  expectError(await createPromo(f.t.outsider.token, f.orgId, f.event.id, { code: 'x' }), 404, 'not_found');
  // 400 beats 409
  const taken = await mkPromo(f.owner, f.orgId, f.event.id, { code: 'TAKEN1' });
  expectError(await createPromo(f.owner, f.orgId, f.event.id, { code: taken.code, discount_type: 'percent', discount_value: 0 }), 400, 'validation_error');
});

test('ADD-2.P26/P27 draft events accept codes, cancelled events are 409 event_cancelled', async () => {
  const t = await setupTenant();
  const draft = await createEvent(t.owner.token, t.org.id);
  expectStatus(await createPromo(t.owner.token, t.org.id, draft.id, body()), 201);
  const { event } = await publishedEvent(t.owner.token, t.org.id);
  const pc = await mkPromo(t.owner.token, t.org.id, event.id);
  expectStatus(await cancelEvent(t.owner.token, t.org.id, event.id), 200);
  expectError(await createPromo(t.owner.token, t.org.id, event.id, body()), 409, 'event_cancelled');
  expectError(await patchPromo(t.owner.token, t.org.id, event.id, pc.id, { active: false }), 409, 'event_cancelled');
});

test('ADD-2.P28/P29/P30 list: paginated oldest first, redemptions shown, pagination contract, access', async () => {
  const f = await fixture();
  const buyer = await register();
  const a = await mkPromo(f.owner, f.orgId, f.event.id, { code: 'LIST-A' });
  const b = await mkPromo(f.owner, f.orgId, f.event.id, { code: 'LIST-B' });
  const c = await mkPromo(f.owner, f.orgId, f.event.id, { code: 'LIST-C' });
  const e2 = await pricedEvent(f.owner, f.orgId);
  await mkPromo(f.owner, f.orgId, e2.event.id, { code: 'LIST-OTHER' });
  expectStatus(await orderWithPromo(buyer.token, f.event.id, line(f.tt.id), 'list-b'), 201);
  const r = await listPromos(f.owner, f.orgId, f.event.id);
  expectStatus(r, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['items', 'next_cursor']);
  assert.deepEqual(r.body.items.map((x: any) => x.code), ['LIST-A', 'LIST-B', 'LIST-C']);
  assert.deepEqual(r.body.items.map((x: any) => x.redemptions), [0, 1, 0]);
  assert.equal(r.body.next_cursor, null);
  const p1 = await listPromos(f.owner, f.orgId, f.event.id, 'limit=2');
  assert.deepEqual(p1.body.items.map((x: any) => x.id), [a.id, b.id]);
  assert.ok(p1.body.next_cursor);
  const p2 = await listPromos(f.t.staff.token, f.orgId, f.event.id, `limit=2&cursor=${encodeURIComponent(p1.body.next_cursor)}`);
  expectStatus(p2, 200);
  assert.deepEqual(p2.body.items.map((x: any) => x.id), [c.id]);
  assert.equal(p2.body.next_cursor, null);
  for (const q of ['limit=0', 'limit=-1', 'limit=abc', 'cursor=forged']) expectError(await listPromos(f.owner, f.orgId, f.event.id, q), 400, 'validation_error');
  const big = await listPromos(f.owner, f.orgId, f.event.id, 'limit=1000');
  expectStatus(big, 200);
  assert.equal(big.body.items.length, 3);
  expectError(await listPromos(undefined, f.orgId, f.event.id), 401, 'unauthenticated');
  expectError(await listPromos(f.t.outsider.token, f.orgId, f.event.id), 404, 'not_found');
  expectError(await listPromos(buyer.token, f.orgId, f.event.id), 404, 'not_found');
  assert.equal((await listPromos(f.owner, f.orgId, `ev_${uniq()}`)).status, 404);
});

test('ADD-2.P31/P32 PATCH: max_redemptions, ends_at, active one by one and together; {} is a no-op', async () => {
  const f = await fixture();
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { code: 'PATCH-ME', discount_type: 'amount', discount_value: 250 });
  const patch = (b: unknown) => patchPromo(f.owner, f.orgId, f.event.id, p.id, b);
  let r = await patch({ max_redemptions: 5 });
  expectStatus(r, 200);
  assert.equal(r.body.promo_code.max_redemptions, 5);
  const end = iso(3 * HOUR);
  r = await patch({ ends_at: end });
  expectStatus(r, 200);
  assert.equal(Date.parse(r.body.promo_code.ends_at), Date.parse(end));
  assert.equal(r.body.promo_code.max_redemptions, 5, 'other fields untouched');
  r = await patch({ active: false });
  expectStatus(r, 200);
  assert.equal(r.body.promo_code.active, false);
  r = await patch({ max_redemptions: 9, ends_at: iso(4 * HOUR), active: true });
  expectStatus(r, 200);
  assert.deepEqual([r.body.promo_code.max_redemptions, r.body.promo_code.active], [9, true]);
  const before = r.body.promo_code;
  r = await patch({});
  expectStatus(r, 200);
  assert.deepEqual(r.body.promo_code, before);
  // untouched by all of the above
  for (const k of ['id', 'code', 'discount_type', 'discount_value', 'redemptions']) assert.deepEqual(r.body.promo_code[k], p[k], k);
  // staff may PATCH too
  expectStatus(await patchPromo(f.t.staff.token, f.orgId, f.event.id, p.id, { active: false }), 200);
});

test('ADD-2.P33 PATCH: any other field is 400 and changes nothing', async () => {
  const f = await fixture();
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { code: 'FROZEN', max_redemptions: 4 });
  const bads: Record<string, unknown>[] = [
    { code: 'NEW1' }, { discount_value: 5 }, { discount_type: 'amount' }, { ticket_type_ids: [] }, { starts_at: iso(HOUR) }, { foo: 1 },
    { redemptions: 0 }, { id: 'pc_x' }, { created_at: iso(0) }, { active: true, code: 'X' }, { max_redemptions: 6, discount_value: 99 },
  ];
  for (const b of bads) expectError(await patchPromo(f.owner, f.orgId, f.event.id, p.id, b), 400, 'validation_error');
  const [cur] = (await listAll(promoPath(f.orgId, f.event.id), f.owner)).filter((x) => x.id === p.id);
  assert.deepEqual(cur, p);
});

test('ADD-2.P34/P35/P36 PATCH max_redemptions: below used is 409, equal is fine, null clears; ends_at rules', async () => {
  const f = await fixture();
  const [u1, u2] = await users(2);
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { code: 'BELOW-USED', max_redemptions: 5, starts_at: iso(-HOUR), ends_at: iso(HOUR) });
  expectStatus(await orderWithPromo(u1!.token, f.event.id, line(f.tt.id), p.code), 201);
  expectStatus(await orderWithPromo(u2!.token, f.event.id, line(f.tt.id), p.code), 201);
  const patch = (b: unknown) => patchPromo(f.owner, f.orgId, f.event.id, p.id, b);
  expectError(await patch({ max_redemptions: 1 }), 409, 'max_redemptions_below_used');
  assert.equal(await redemptions(f.owner, f.orgId, f.event.id, p.id), 2, 'counter unchanged by the failed PATCH');
  expectError(await patch({ max_redemptions: 0 }), 400, 'validation_error'); // 400 beats 409
  expectError(await patch({ max_redemptions: 1.5 }), 400, 'validation_error');
  let r = await patch({ max_redemptions: 2 });
  expectStatus(r, 200);
  assert.equal(r.body.promo_code.max_redemptions, 2);
  const u3 = await register();
  expectError(await orderWithPromo(u3.token, f.event.id, line(f.tt.id), p.code), 409, 'promo_code_exhausted');
  r = await patch({ max_redemptions: null });
  expectStatus(r, 200);
  assert.equal(r.body.promo_code.max_redemptions, null);
  expectStatus(await orderWithPromo(u3.token, f.event.id, line(f.tt.id), p.code), 201);
  // ends_at must stay after starts_at; null clears the end
  expectError(await patch({ ends_at: iso(-2 * HOUR) }), 400, 'validation_error');
  r = await patch({ ends_at: null });
  expectStatus(r, 200);
  assert.equal(r.body.promo_code.ends_at, null);
});

test('ADD-2.P37/P38 PATCH tenant and access: unknown, other event, other org, staff in another team, attendee, anonymous', async () => {
  const f = await fixture();
  const p = await mkPromo(f.owner, f.orgId, f.event.id);
  const e2 = await pricedEvent(f.owner, f.orgId);
  const p2 = await mkPromo(f.owner, f.orgId, e2.event.id);
  const org2 = await fixture();
  const p3 = await mkPromo(org2.owner, org2.orgId, org2.event.id);
  const buyer = await register();
  const patch = (token: string | undefined, org: string, ev: string, id: string) => patchPromo(token, org, ev, id, { active: false });
  expectError(await patch(f.owner, f.orgId, f.event.id, `pc_${uniq()}`), 404, 'not_found');
  expectError(await patch(f.owner, f.orgId, f.event.id, 'garbage'), 404, 'not_found');
  expectError(await patch(f.owner, f.orgId, f.event.id, p2.id), 404, 'not_found'); // promo of another event of this org
  expectError(await patch(f.owner, f.orgId, f.event.id, p3.id), 404, 'not_found'); // promo of another org
  expectError(await patch(f.owner, f.orgId, org2.event.id, p3.id), 404, 'not_found'); // other org's event through my org
  expectError(await patch(undefined, f.orgId, f.event.id, p.id), 401, 'unauthenticated');
  expectError(await patch(f.t.outsider.token, f.orgId, f.event.id, p.id), 404, 'not_found');
  expectError(await patch(buyer.token, f.orgId, f.event.id, p.id), 404, 'not_found');
  assert.equal((await listAll(promoPath(f.orgId, f.event.id), f.owner)).find((x) => x.id === p.id).active, true, 'nothing changed');
});

test('ADD-2.P39 there is no delete route: the code stays listed and usable', async () => {
  const f = await fixture();
  const p = await mkPromo(f.owner, f.orgId, f.event.id);
  const buyer = await register();
  const r = await api('DELETE', promoPath(f.orgId, f.event.id, p.id), { token: f.owner });
  assert.ok(r.status >= 400 && r.status < 500, `DELETE must not succeed: ${r.status} ${r.text.slice(0, 120)}`);
  assert.ok((await listAll(promoPath(f.orgId, f.event.id), f.owner)).some((x) => x.id === p.id));
  expectStatus(await orderWithPromo(buyer.token, f.event.id, line(f.tt.id), p.code), 201);
});

test('ADD-2.P40 an inactive code does not work; reactivating it does', async () => {
  const f = await fixture();
  const buyer = await register();
  const p = await mkPromo(f.owner, f.orgId, f.event.id);
  expectStatus(await patchPromo(f.owner, f.orgId, f.event.id, p.id, { active: false }), 200);
  invalidCode(await orderWithPromo(buyer.token, f.event.id, line(f.tt.id), p.code));
  expectStatus(await patchPromo(f.owner, f.orgId, f.event.id, p.id, { active: true }), 200);
  expectStatus(await orderWithPromo(buyer.token, f.event.id, line(f.tt.id), p.code), 201);
});

// ======================= team rules (M) =======================

async function teamFx() {
  const t = await setupTenant();
  const o = t.owner.token, orgId = t.org.id as string;
  const A = await mkTeam(o, orgId, 'Team A');
  const B = await mkTeam(o, orgId, 'Team B');
  await mkMember(o, orgId, A.id, t.staff.user.id, 'member'); // staff is now S*: covers A only
  const covered = await pricedEvent(o, orgId, { ev: { team_id: A.id } });
  const hidden = await pricedEvent(o, orgId, { ev: { team_id: B.id } });
  const pHidden = await mkPromo(o, orgId, hidden.event.id);
  return { t, o, orgId, staff: t.staff.token as string, A, B, covered, hidden, pHidden };
}

test('ADD-2.M01/M02/M03/P22 staff in a team that does not cover the event gets 404 on every new organizer route', async () => {
  const f = await teamFx();
  const { orgId, staff, hidden, pHidden } = f;
  expectError(await createPromo(staff, orgId, hidden.event.id, body()), 404, 'not_found');
  expectError(await listPromos(staff, orgId, hidden.event.id), 404, 'not_found');
  expectError(await patchPromo(staff, orgId, hidden.event.id, pHidden.id, { active: false }), 404, 'not_found');
  expectError(await createTicketTypeRaw(staff, orgId, hidden.event.id, { name: 'X', price_cents: 100, quantity: 5, fee_cents: 10 }), 404, 'not_found');
  expectError(await patchTicketType(staff, orgId, hidden.event.id, hidden.tt.id, { fee_cents: 10 }), 404, 'not_found');
  expectError(await patchEvent(staff, orgId, hidden.event.id, { tax_rate_bps: 500 }), 404, 'not_found');
  // 404 beats 400 for the same staff
  expectError(await createPromo(staff, orgId, hidden.event.id, { code: 'x' }), 404, 'not_found');
  // nothing changed
  const d = await api('GET', `/events/${hidden.event.id}`);
  assert.equal(d.body.event.tax_rate_bps, 0);
  assert.equal(d.body.ticket_types[0].fee_cents, 0);
  assert.equal((await listAll(promoPath(orgId, hidden.event.id), f.o)).length, 1);
});

test('ADD-2.M04/M05/M06/M10 team member covering the event, staff in no team, and a former member all succeed', async () => {
  const f = await teamFx();
  const { orgId, staff, covered } = f;
  const pc = await createPromo(staff, orgId, covered.event.id, body());
  expectStatus(pc, 201);
  expectStatus(await patchPromo(staff, orgId, covered.event.id, pc.body.promo_code.id, { max_redemptions: 3 }), 200);
  expectStatus(await listPromos(staff, orgId, covered.event.id), 200);
  expectStatus(await patchTicketType(staff, orgId, covered.event.id, covered.tt.id, { fee_cents: 75 }), 200);
  const ev = await patchEvent(staff, orgId, covered.event.id, { tax_rate_bps: 1300 });
  expectStatus(ev, 200);
  assert.equal(ev.body.event.tax_rate_bps, 1300);
  // staff in no team can use every event
  const free = await register();
  expectStatus(await addMember(f.o, orgId, free.email, 'staff'), 201);
  expectStatus(await createPromo(free.token, orgId, f.hidden.event.id, body()), 201);
  // removing the staff member from their last team lifts the restriction
  expectStatus(await api('DELETE', `/orgs/${orgId}/teams/${f.A.id}/members/${f.t.staff.user.id}`, { token: f.o }), 204);
  expectStatus(await createPromo(staff, orgId, f.hidden.event.id, body()), 201);
  // a team lead of the event's team needs nothing more than staff
  const lead = await register();
  expectStatus(await addMember(f.o, orgId, lead.email, 'staff'), 201);
  await mkMember(f.o, orgId, f.B.id, lead.user.id, 'lead');
  expectStatus(await createPromo(lead.token, orgId, f.hidden.event.id, body()), 201);
});

test('ADD-2.M07/M08/M11 promo routes of another org, a hidden event id with a covered promo id, and attendees are 404', async () => {
  const f = await teamFx();
  const buyer = await register();
  const org2 = await fixture();
  expectError(await createPromo(f.o, f.orgId, org2.event.id, body()), 404, 'not_found');
  const pCovered = await mkPromo(f.o, f.orgId, f.covered.event.id);
  expectError(await patchPromo(f.staff, f.orgId, f.hidden.event.id, pCovered.id, { active: false }), 404, 'not_found');
  expectError(await createPromo(buyer.token, f.orgId, f.covered.event.id, body()), 404, 'not_found');
  expectError(await createTicketTypeRaw(buyer.token, f.orgId, f.covered.event.id, { name: 'X', price_cents: 1, quantity: 1 }), 404, 'not_found');
});

test('ADD-2.M12 public ordering ignores team rules: staff in another team can still buy on a hidden event, with a code', async () => {
  const f = await teamFx();
  const r = await orderWithPromo(f.staff, f.hidden.event.id, line(f.hidden.tt.id), f.pHidden.code);
  expectStatus(r, 201);
});

// ======================= using a code =======================

test('ADD-2.U01/U03/P01 order with a code: discount is floor(price x value / 100), case-insensitive code, one redemption for 3 tickets', async () => {
  const f = await fixture({ price: 1000 });
  const buyer = await register();
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { code: 'Save-10', discount_type: 'percent', discount_value: 10 });
  const r = await orderWithPromo(buyer.token, f.event.id, line(f.tt.id, 3), 'sAvE-10');
  expectStatus(r, 201);
  const o = r.body.order;
  assert.deepEqual([o.subtotal_cents, o.discount_cents, o.fees_cents, o.tax_cents, o.total_cents], [3000, 300, 0, 0, 2700]);
  assert.equal(o.status, 'pending');
  assert.equal(await redemptions(f.owner, f.orgId, f.event.id, p.id), 1);
  assert.equal(dbRedemptions(p.id), 1);
});

test('ADD-2.U04/U30 invalid_promo_code: unknown, inactive, before start, after end, wrong ticket type, other event all share one message', async () => {
  const f = await fixture();
  const e2 = await pricedEvent(f.owner, f.orgId);
  const buyer = await register();
  const typeOnly = await api('POST', `/orgs/${f.orgId}/events/${f.event.id}/ticket-types`, { token: f.owner, body: { name: 'VIP', price_cents: 5000, quantity: 10 } });
  expectStatus(typeOnly, 201);
  const vip = typeOnly.body.ticket_type;
  const inactive = await mkPromo(f.owner, f.orgId, f.event.id, { code: 'INACT-1', active: false });
  const early = await mkPromo(f.owner, f.orgId, f.event.id, { code: 'EARLY-1', starts_at: iso(HOUR), ends_at: iso(2 * HOUR) });
  const late = await mkPromo(f.owner, f.orgId, f.event.id, { code: 'LATE-1', starts_at: iso(-2 * HOUR), ends_at: iso(-HOUR) });
  const scoped = await mkPromo(f.owner, f.orgId, f.event.id, { code: 'VIPONLY', ticket_type_ids: [vip.id] });
  const elsewhere = await mkPromo(f.owner, f.orgId, e2.event.id, { code: 'ELSEWHERE' });
  const cases: [string, string][] = [
    ['unknown', 'NOPE-NOPE'], ['inactive', inactive.code], ['before starts_at', early.code], ['after ends_at', late.code],
    ['not applicable', scoped.code], ['code of another event', elsewhere.code],
  ];
  const msgs: string[] = [];
  for (const [label, code] of cases) {
    const r = await orderWithPromo(buyer.token, f.event.id, line(f.tt.id), code);
    assert.equal(r.status, 400, `${label}: ${r.text.slice(0, 200)}`);
    invalidCode(r);
    msgs.push(r.body.error.message);
  }
  assert.equal(new Set(msgs).size, 1, `all cases must share one message, got ${JSON.stringify(msgs)}`);
  // no order was created, no redemption consumed, no key burnt
  assert.equal((await listAll('/me/orders', buyer.token)).length, 0);
  for (const p of [inactive, early, late, scoped, elsewhere]) assert.equal(dbRedemptions(p.id), 0);
  // a scoped code works when the order contains an eligible type
  expectStatus(await orderWithPromo(buyer.token, f.event.id, [{ ticket_type_id: vip.id, quantity: 1 }], scoped.code), 201);
});

test('ADD-2.U07/U08 promo_code value types: wrong type 400, null is no code, empty string is invalid_promo_code', async () => {
  const f = await fixture();
  const buyer = await register();
  await mkPromo(f.owner, f.orgId, f.event.id);
  for (const v of [123, [], {}, true, 'x'.repeat(65)]) {
    const r = await orderWithPromo(buyer.token, f.event.id, line(f.tt.id), v);
    assert.equal(r.status, 400, `promo_code ${JSON.stringify(v).slice(0, 20)}: ${r.text.slice(0, 160)}`);
  }
  const n = await orderWithPromo(buyer.token, f.event.id, line(f.tt.id), null);
  expectStatus(n, 201);
  assert.equal(n.body.order.discount_cents, 0);
  assert.equal(n.body.order.total_cents, 1000);
  invalidCode(await orderWithPromo(buyer.token, f.event.id, line(f.tt.id), ''));
});

test('ADD-2.U09 reached max_redemptions: 409 promo_code_exhausted for the next user', async () => {
  const f = await fixture();
  const [a, b] = await users(2);
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { max_redemptions: 1 });
  expectStatus(await orderWithPromo(a!.token, f.event.id, line(f.tt.id), p.code), 201);
  expectError(await orderWithPromo(b!.token, f.event.id, line(f.tt.id), p.code), 409, 'promo_code_exhausted');
  assert.equal(dbRedemptions(p.id), 1);
  assert.equal((await listAll('/me/orders', b!.token)).length, 0);
});

test('ADD-2.U10/U11/U15 one redemption per user: second order is 409 while the first is pending and after it was paid', async () => {
  const f = await fixture();
  const a = await register();
  const p = await mkPromo(f.owner, f.orgId, f.event.id);
  const first = await orderWithPromo(a.token, f.event.id, line(f.tt.id), p.code);
  expectStatus(first, 201);
  expectError(await orderWithPromo(a.token, f.event.id, line(f.tt.id), p.code), 409, 'promo_code_already_used'); // pending
  expectStatus(await payOrder(a.token, first.body.order.id), 200);
  expectError(await orderWithPromo(a.token, f.event.id, line(f.tt.id), p.code), 409, 'promo_code_already_used'); // paid
  assert.equal(dbRedemptions(p.id), 1);
  // without a code the same user can still buy
  expectStatus(await orderWithPromo(a.token, f.event.id, line(f.tt.id)), 201);
  // when the code is also exhausted for this user the spec does not rank the two 409s: either is acceptable
  const q = await mkPromo(f.owner, f.orgId, f.event.id, { max_redemptions: 1 });
  expectStatus(await orderWithPromo(a.token, f.event.id, line(f.tt.id), q.code), 201);
  const r = await orderWithPromo(a.token, f.event.id, line(f.tt.id), q.code);
  assert.equal(r.status, 409);
  assert.ok(['promo_code_already_used', 'promo_code_exhausted'].includes(r.body.error.code), r.text);
});

test('ADD-2.U12 cancelling a pending order releases the redemption and the user can use the code again', async () => {
  const f = await fixture();
  const a = await register();
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { max_redemptions: 1 });
  const o = await orderWithPromo(a.token, f.event.id, line(f.tt.id), p.code);
  expectStatus(o, 201);
  assert.equal(await redemptions(f.owner, f.orgId, f.event.id, p.id), 1);
  expectStatus(await cancelOrderHttp(a.token, o.body.order.id), 200);
  assert.equal(await redemptions(f.owner, f.orgId, f.event.id, p.id), 0);
  assert.equal(dbRedemptions(p.id), 0);
  expectStatus(await orderWithPromo(a.token, f.event.id, line(f.tt.id), p.code), 201);
  assert.equal(dbRedemptions(p.id), 1);
});

test('ADD-2.U13 an expired hold releases the redemption by itself, frees capacity for others, and the user can reuse the code', async () => {
  const f = await fixture();
  const [a, b] = await users(2);
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { max_redemptions: 1 });
  const o = await orderWithPromo(a!.token, f.event.id, line(f.tt.id), p.code);
  expectStatus(o, 201);
  expectError(await orderWithPromo(b!.token, f.event.id, line(f.tt.id), p.code), 409, 'promo_code_exhausted');
  psql(`update orders set expires_at = clock_timestamp() - interval '2 seconds' where id='${o.body.order.id}'`);
  // no GET of the order: only the sweeper (or the list route's own sweep) may free it
  const deadline = Date.now() + 8000;
  while (dbRedemptions(p.id) !== 0 && Date.now() < deadline) { await listPromos(f.owner, f.orgId, f.event.id); await sleep(200); }
  assert.equal(dbRedemptions(p.id), 0, 'redemption not released after expiry');
  assert.equal((await getOrder(a!.token, o.body.order.id)).body.order.status, 'expired');
  expectStatus(await orderWithPromo(b!.token, f.event.id, line(f.tt.id), p.code), 201); // capacity is back
  const f2 = await fixture();
  const c = await register();
  const q = await mkPromo(f2.owner, f2.orgId, f2.event.id);
  const o2 = await orderWithPromo(c.token, f2.event.id, line(f2.tt.id), q.code);
  expectStatus(o2, 201);
  await expireNow(c.token, o2.body.order.id);
  expectStatus(await orderWithPromo(c.token, f2.event.id, line(f2.tt.id), q.code), 201); // same user, same code
});

test('ADD-2.U14/U19 the redemption counts from creation: still 1 after a declined payment and after a successful one', async () => {
  const f = await fixture();
  const a = await register();
  const p = await mkPromo(f.owner, f.orgId, f.event.id);
  const o = await orderWithPromo(a.token, f.event.id, line(f.tt.id), p.code);
  expectStatus(o, 201);
  expectError(await payOrder(a.token, o.body.order.id, CARD_DECLINE), 402, 'payment_declined');
  assert.equal(dbRedemptions(p.id), 1);
  assert.equal((await getOrder(a.token, o.body.order.id)).body.order.status, 'pending');
  expectStatus(await payOrder(a.token, o.body.order.id), 200);
  assert.equal(await redemptions(f.owner, f.orgId, f.event.id, p.id), 1);
});

test('ADD-2.U16 refunds never release a redemption: partial and full, second order is 409, a capped code stays exhausted', async () => {
  const f = await fixture();
  const [a, b] = await users(2);
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { max_redemptions: 1 });
  const paid = await buyAndPay(a!.token, f.event.id, line(f.tt.id, 2), p.code);
  expectStatus(await refund(f.owner, f.orgId, paid.order.id, [paid.tickets[0].id]), 201);
  assert.equal(dbRedemptions(p.id), 1);
  const full = await refund(f.owner, f.orgId, paid.order.id, [paid.tickets[1].id]);
  expectStatus(full, 201);
  assert.equal(full.body.order.status, 'refunded');
  assert.equal(await redemptions(f.owner, f.orgId, f.event.id, p.id), 1);
  expectError(await orderWithPromo(a!.token, f.event.id, line(f.tt.id), p.code), 409, 'promo_code_already_used');
  expectError(await orderWithPromo(b!.token, f.event.id, line(f.tt.id), p.code), 409, 'promo_code_exhausted');
});

test('ADD-2.U17/R16 cancelling the event releases pending redemptions and keeps paid ones', async () => {
  const f = await fixture();
  const [a, b] = await users(2);
  const p = await mkPromo(f.owner, f.orgId, f.event.id);
  expectStatus(await orderWithPromo(a!.token, f.event.id, line(f.tt.id), p.code), 201); // stays pending
  await buyAndPay(b!.token, f.event.id, line(f.tt.id), p.code);
  assert.equal(dbRedemptions(p.id), 2);
  expectStatus(await cancelEvent(f.owner, f.orgId, f.event.id), 200);
  assert.equal(dbRedemptions(p.id), 1, 'pending order cancelled: released; paid order refunded: kept');
});

test('ADD-2.U18 a failed order does not consume the code or the key: sold_out leaves the counter alone and the key reusable', async () => {
  const f = await fixture({ quantity: 1 });
  const [a, b] = await users(2);
  const p = await mkPromo(f.owner, f.orgId, f.event.id);
  expectStatus(await orderWithPromo(a!.token, f.event.id, line(f.tt.id)), 201); // takes the only ticket
  const key = `k-${uniq()}`;
  expectError(await orderWithPromo(b!.token, f.event.id, line(f.tt.id), p.code, key), 409, 'sold_out');
  assert.equal(dbRedemptions(p.id), 0);
  expectStatus(await patchTicketType(f.owner, f.orgId, f.event.id, f.tt.id, { quantity: 5 }), 200);
  expectStatus(await orderWithPromo(b!.token, f.event.id, line(f.tt.id), p.code, key), 201);
  assert.equal(dbRedemptions(p.id), 1);
});

test('ADD-2.U05/U06 only eligible ticket types are discounted; an order with no eligible type is invalid_promo_code', async () => {
  const f = await fixture({ price: 1000 });
  const t2 = await createTicketTypeRaw(f.owner, f.orgId, f.event.id, { name: 'Other', price_cents: 2000, quantity: 50, max_per_order: 10 });
  expectStatus(t2, 201);
  const ttB = t2.body.ticket_type;
  const t3 = await createTicketTypeRaw(f.owner, f.orgId, f.event.id, { name: 'Third', price_cents: 300, quantity: 50, max_per_order: 10 });
  const ttC = t3.body.ticket_type;
  const buyer = await register();
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { discount_value: 50, ticket_type_ids: [f.tt.id] });
  const r = await orderWithPromo(buyer.token, f.event.id, [{ ticket_type_id: f.tt.id, quantity: 2 }, { ticket_type_id: ttB.id, quantity: 1 }], p.code);
  expectStatus(r, 201);
  assert.deepEqual([r.body.order.subtotal_cents, r.body.order.discount_cents, r.body.order.total_cents], [4000, 1000, 3000]);
  assert.equal(dbRedemptions(p.id), 1, 'one redemption for a mixed order');
  const b2 = await register();
  invalidCode(await orderWithPromo(b2.token, f.event.id, [{ ticket_type_id: ttB.id, quantity: 1 }, { ticket_type_id: ttC.id, quantity: 1 }], p.code));
});

test('ADD-2.U23/U24/U25 idempotency: replay is not a second redemption, a different or added or removed code is idempotency_conflict', async () => {
  const f = await fixture();
  const a = await register();
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { code: 'IDEM-1', max_redemptions: 1 });
  const q = await mkPromo(f.owner, f.orgId, f.event.id, { code: 'IDEM-2' });
  const k = `k-${uniq()}`;
  const r1 = await orderWithPromo(a.token, f.event.id, line(f.tt.id), p.code, k);
  expectStatus(r1, 201);
  const r2 = await orderWithPromo(a.token, f.event.id, line(f.tt.id), p.code, k);
  expectStatus(r2, 201); // a replay, not already_used or exhausted although the cap is 1
  assert.equal(r2.text, r1.text, 'replay is byte-identical');
  assert.equal(dbRedemptions(p.id), 1);
  expectError(await orderWithPromo(a.token, f.event.id, line(f.tt.id), q.code, k), 409, 'idempotency_conflict'); // different code
  expectError(await orderWithPromo(a.token, f.event.id, line(f.tt.id), undefined, k), 409, 'idempotency_conflict'); // code removed
  const k2 = `k-${uniq()}`;
  const b = await register();
  expectStatus(await orderWithPromo(b.token, f.event.id, line(f.tt.id), undefined, k2), 201);
  expectError(await orderWithPromo(b.token, f.event.id, line(f.tt.id), q.code, k2), 409, 'idempotency_conflict'); // code added
  assert.equal(dbRedemptions(q.id), 0);
  // the same code in another case is the same code: a replay (assumption: the hash uses the normalised code)
  const c = await register();
  const k3 = `k-${uniq()}`;
  const s1 = await orderWithPromo(c.token, f.event.id, line(f.tt.id), 'idem-2', k3);
  expectStatus(s1, 201);
  const s2 = await orderWithPromo(c.token, f.event.id, line(f.tt.id), 'IDEM-2', k3);
  expectStatus(s2, 201);
  assert.equal(s2.text, s1.text);
});

test('ADD-2.U29 invalid code and an over-limit quantity: the 400 for the code wins over nothing but is still a 400', async () => {
  const f = await fixture({ max_per_order: 2 });
  const a = await register();
  const r = await orderWithPromo(a.token, f.event.id, line(f.tt.id, 5), 'NO-SUCH-CODE');
  assert.equal(r.status, 400, r.text);
  assert.ok(['invalid_promo_code', 'max_per_order_exceeded'].includes(r.body.error.code), r.text);
});

test('ADD-2.U28 the window is checked when the order is created: a code expiring before payment does not block payment', async () => {
  const f = await fixture();
  const a = await register();
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { starts_at: iso(-HOUR), ends_at: iso(HOUR) });
  const o = await orderWithPromo(a.token, f.event.id, line(f.tt.id), p.code);
  expectStatus(o, 201);
  expectStatus(await patchPromo(f.owner, f.orgId, f.event.id, p.id, { active: false }), 200); // deactivated while the order is pending
  expectStatus(await payOrder(a.token, o.body.order.id), 200);
  assert.equal(dbRedemptions(p.id), 1);
});

test('ADD-2.U31 waitlist promotion never uses a code: full price, no redemption', async () => {
  const f = await fixture({ price: 1000, quantity: 1 });
  const [a, w] = await users(2);
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { discount_value: 50 });
  const held = await orderWithPromo(a!.token, f.event.id, line(f.tt.id), p.code);
  expectStatus(held, 201);
  assert.equal(held.body.order.total_cents, 500);
  expectStatus(await api('POST', `/events/${f.event.id}/ticket-types/${f.tt.id}/waitlist`, { token: w!.token }), 201);
  expectStatus(await cancelOrderHttp(a!.token, held.body.order.id), 200);
  const mine = (await listAll('/me/orders', w!.token)).filter((x) => x.status === 'pending');
  assert.equal(mine.length, 1, 'waitlist head got a pending order');
  assert.equal(mine[0].total_cents, 1000, 'full price');
  assert.equal(mine[0].discount_cents, 0);
  assert.equal(dbRedemptions(p.id), 0, 'the promotion consumed nothing; the first order redemption was released');
  assert.equal(psql(`select count(*) from orders where user_id='${w!.user.id}' and promo_code_id is not null`), '0');
});

test('ADD-2.P41 no 5xx and the cap holds when a PATCH lowers max_redemptions between sequential redemptions', async () => {
  const f = await fixture();
  const us = await users(4);
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { max_redemptions: 4 });
  for (const u of us.slice(0, 2)) expectStatus(await orderWithPromo(u.token, f.event.id, line(f.tt.id), p.code), 201);
  expectStatus(await patchPromo(f.owner, f.orgId, f.event.id, p.id, { max_redemptions: 2 }), 200);
  const rs = [await orderWithPromo(us[2]!.token, f.event.id, line(f.tt.id), p.code), await orderWithPromo(us[3]!.token, f.event.id, line(f.tt.id), p.code)];
  noServerError(rs);
  for (const r of rs) expectError(r, 409, 'promo_code_exhausted');
  assert.equal(dbRedemptions(p.id), 2);
});
