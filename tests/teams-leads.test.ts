// Addendum A (Teams), leads half: refunds by leads, the lead-filtered ledger (rows + summary), lead-owned webhooks and
// fire-time delivery filtering checked through the outbox (psql), so everything runs on the main stack with no receiver.
// Webhook URLs use hooks.slack.com (resolves publicly, passes the SSRF guard). Fresh tenant per test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, expectError, expectStatus, listAll, refund, type Res } from './helpers.ts';
import {
  buildTree, delHook, delMember, extraStaff, getHooks, mkTeam, hookDeliveries, hooksPath, ids, mkHook, mkMember, patchEvent, payNew, paidDeliveredTo, postHook,
  type Key,
} from './teams-visibility-helpers.ts';

const ledgerOf = (token: string, orgId: string, qs = '') => api('GET', `/orgs/${orgId}/ledger${qs ? `?${qs}` : ''}`, { token });
const notFound = (r: Res) => expectError(r, 404, 'not_found');
const forbidden = (r: Res) => expectError(r, 403, 'forbidden');
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

// ======================= refunds =======================

test('ADD-1.147/148/149 a lead refunds orders of events they lead (201), events outside their coverage are 404', async () => {
  const f = await buildTree();
  const o = f.orgId;
  const r = await refund(f.leadMusic.token, o, f.ev.jazz.order.id, [f.ev.jazz.tickets[0].id]);
  expectStatus(r, 201);
  assert.equal(r.body.refund.amount_cents, f.price.jazz);
  assert.match(r.body.refund.id, /^rf_/);
  const own = await refund(f.leadMusic.token, o, f.ev.music.order.id, [f.ev.music.tickets[0].id]);
  expectStatus(own, 201);
  for (const k of ['sports', 'toronto'] as Key[]) notFound(await refund(f.leadMusic.token, o, f.ev[k].order.id, [f.ev[k].tickets[0].id]));
});

test('ADD-1.147b a lead of Toronto refunds anything under Toronto, but not a no-team event (nobody leads it)', async () => {
  const f = await buildTree();
  for (const k of ['toronto', 'music', 'jazz', 'sports'] as Key[]) {
    const r = await refund(f.leadToronto.token, f.orgId, f.ev[k].order.id, [f.ev[k].tickets[0].id]);
    expectStatus(r, 201);
    assert.equal(r.body.refund.amount_cents, f.price[k]);
  }
  forbidden(await refund(f.leadToronto.token, f.orgId, f.ev.none.order.id, [f.ev.none.tickets[0].id]));
  expectStatus(await refund(f.owner.token, f.orgId, f.ev.none.order.id, [f.ev.none.tickets[0].id]), 201);
});

test('ADD-1.151/152 a plain member and staff in no team get 403 on a visible event, 404 on an invisible one', async () => {
  const f = await buildTree();
  forbidden(await refund(f.memberJazz.token, f.orgId, f.ev.jazz.order.id, [f.ev.jazz.tickets[0].id]));
  forbidden(await refund(f.memberJazz.token, f.orgId, f.ev.none.order.id, [f.ev.none.tickets[0].id]));
  notFound(await refund(f.memberJazz.token, f.orgId, f.ev.sports.order.id, [f.ev.sports.tickets[0].id]));
  forbidden(await refund(f.staffNoTeam.token, f.orgId, f.ev.jazz.order.id, [f.ev.jazz.tickets[0].id]));
  // nothing was refunded
  const l = await ledgerOf(f.owner.token, f.orgId);
  assert.equal(l.body.summary.refunded_cents, 0);
});

test('ADD-1.154 refund precedence: 404 invisible, 403 not a lead, both before the 400 on a bad body', async () => {
  const f = await buildTree();
  notFound(await refund(f.leadMusic.token, f.orgId, f.ev.sports.order.id, 'not-an-array'));
  forbidden(await refund(f.leadToronto.token, f.orgId, f.ev.none.order.id, 'not-an-array'));
  expectError(await refund(f.leadMusic.token, f.orgId, f.ev.jazz.order.id, 'not-an-array'), 400, 'validation_error');
});

test('ADD-1.92 a lead removed from their team has no cached authority: refund 404/403 and webhook routes 403 at once', async () => {
  const f = await buildTree();
  expectStatus(await postHook(f.leadMusic.token, f.orgId), 201);
  expectStatus(await delMember(f.owner.token, f.orgId, f.teamOf.music!, f.leadMusic.user.id), 204);
  // now staff in no team: sees the event but leads nothing
  forbidden(await refund(f.leadMusic.token, f.orgId, f.ev.jazz.order.id, [f.ev.jazz.tickets[0].id]));
  forbidden(await postHook(f.leadMusic.token, f.orgId));
  forbidden(await getHooks(f.leadMusic.token, f.orgId));
  forbidden(await ledgerOf(f.leadMusic.token, f.orgId));
});

// ======================= ledger =======================

test('ADD-1.157/158/159 ledger: owner sees all, a lead only entries for led events, summary equals those rows exactly', async () => {
  const f = await buildTree();
  const o = f.orgId;
  const all = await ledgerOf(f.owner.token, o);
  expectStatus(all, 200);
  assert.equal(all.body.items.length, 5);
  assert.equal(all.body.summary.gross_cents, sum(Object.values(f.price)));

  const music = await ledgerOf(f.leadMusic.token, o);
  expectStatus(music, 200);
  assert.deepEqual(ids(music.body.items.map((x: any) => ({ id: x.order_id }))), [f.ev.music.order.id, f.ev.jazz.order.id].sort());
  const rows = await listAll(`/orgs/${o}/ledger`, f.leadMusic.token);
  const gross = sum(rows.filter((x) => x.type === 'payment').map((x) => x.amount_cents));
  const refunded = sum(rows.filter((x) => x.type === 'refund').map((x) => x.amount_cents));
  assert.equal(gross, f.price.music + f.price.jazz);
  assert.deepEqual(music.body.summary, { gross_cents: gross, refunded_cents: refunded, net_cents: gross - refunded, fees_cents: 0, tax_cents: 0 });

  const toronto = await ledgerOf(f.leadToronto.token, o);
  expectStatus(toronto, 200);
  assert.deepEqual(toronto.body.summary, {
    gross_cents: f.price.toronto + f.price.music + f.price.jazz + f.price.sports, refunded_cents: 0,
    net_cents: f.price.toronto + f.price.music + f.price.jazz + f.price.sports, fees_cents: 0, tax_cents: 0,
  });
  assert.ok(!toronto.body.items.some((x: any) => x.order_id === f.ev.none.order.id), 'no-team events are in nobody\'s lead ledger');
});

test('ADD-1.160/161 a refund by the lead shows up in rows and summary; summary is identical on every page', async () => {
  const f = await buildTree();
  const o = f.orgId;
  expectStatus(await refund(f.leadMusic.token, o, f.ev.jazz.order.id, [f.ev.jazz.tickets[0].id]), 201);
  const r = await ledgerOf(f.leadMusic.token, o);
  expectStatus(r, 200);
  assert.deepEqual(r.body.summary, {
    gross_cents: f.price.music + f.price.jazz, refunded_cents: f.price.jazz, net_cents: f.price.music, fees_cents: 0, tax_cents: 0,
  });
  assert.equal(r.body.items.length, 3);
  const seen: any[] = [];
  let cursor: string | null = null;
  const summaries: string[] = [];
  for (let i = 0; i < 10; i++) {
    const p: Res = await ledgerOf(f.leadMusic.token, o, `limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    expectStatus(p, 200);
    summaries.push(JSON.stringify(p.body.summary));
    seen.push(...p.body.items);
    cursor = p.body.next_cursor;
    if (!cursor) break;
  }
  assert.equal(seen.length, 3, 'every led entry once');
  assert.equal(new Set(summaries).size, 1, 'same summary on every page');
  assert.equal(summaries[0], JSON.stringify(r.body.summary));
});

test('ADD-1.162/163 ledger: a lead of an empty team gets an empty page; members and staff in no team get 403', async () => {
  const f = await buildTree();
  const empty = await mkTeam(f.owner.token, f.orgId, 'Empty');
  const lone = await extraStaff(f, 'Lone Lead');
  await mkMember(f.owner.token, f.orgId, empty.id, lone.user.id, 'lead');
  const r = await ledgerOf(lone.token, f.orgId);
  expectStatus(r, 200);
  assert.deepEqual(r.body.items, []);
  assert.deepEqual(r.body.summary, { gross_cents: 0, refunded_cents: 0, net_cents: 0, fees_cents: 0, tax_cents: 0 });
  for (const who of [f.memberJazz, f.memberSports, f.staffNoTeam]) forbidden(await ledgerOf(who.token, f.orgId));
});

test('ADD-1.165 ledger follows the event\'s current team: a moved event leaves one lead\'s ledger and enters another\'s', async () => {
  const f = await buildTree();
  const sl = await extraStaff(f, 'Lead Sports');
  await mkMember(f.owner.token, f.orgId, f.teamOf.sports!, sl.user.id, 'lead');
  const inLedger = async (token: string, k: Key) => (await ledgerOf(token, f.orgId)).body.items.some((x: any) => x.order_id === f.ev[k].order.id);
  assert.equal(await inLedger(sl.token, 'jazz'), false);
  assert.equal(await inLedger(f.leadMusic.token, 'jazz'), true);
  expectStatus(await patchEvent(f.owner.token, f.orgId, f.ev.jazz.event.id, { team_id: f.teamOf.sports }), 200);
  assert.equal(await inLedger(sl.token, 'jazz'), true);
  assert.equal(await inLedger(f.leadMusic.token, 'jazz'), false);
  assert.equal(await inLedger(f.leadToronto.token, 'jazz'), true, 'Toronto still leads the subtree');
});

test('ADD-1.166 disjoint lead summaries plus the no-team events add up to the owner total', async () => {
  const f = await buildTree();
  const sl = await extraStaff(f, 'Lead Sports');
  await mkMember(f.owner.token, f.orgId, f.teamOf.sports!, sl.user.id, 'lead');
  const g = async (t: string) => (await ledgerOf(t, f.orgId)).body.summary.gross_cents as number;
  const total = (await ledgerOf(f.owner.token, f.orgId)).body.summary.gross_cents;
  assert.equal(await g(f.leadMusic.token) + await g(sl.token) + f.price.toronto + f.price.none, total);
});

test('ADD-1.167 replaying the owner\'s ledger cursor as a lead is 400 or a lead-only page', async () => {
  const f = await buildTree();
  const first = await ledgerOf(f.owner.token, f.orgId, 'limit=1');
  const cursor = first.body.next_cursor as string;
  const r = await ledgerOf(f.leadMusic.token, f.orgId, `limit=100&cursor=${encodeURIComponent(cursor)}`);
  if (r.status === 400) return;
  expectStatus(r, 200);
  const allowed = new Set([f.ev.music.order.id, f.ev.jazz.order.id]);
  for (const it of r.body.items) assert.ok(allowed.has(it.order_id), `leaked ledger row of ${it.order_id}`);
});

// ======================= webhooks: CRUD =======================

test('ADD-1.168/169/171 leads create, list and delete their own webhooks only', async () => {
  const f = await buildTree();
  const o = f.orgId;
  const a = await postHook(f.leadToronto.token, o);
  expectStatus(a, 201);
  assert.match(a.body.secret, /^whsec_/);
  const idA = a.body.webhook.id as string;
  const idB = await mkHook(f.leadMusic.token, o);
  const la = await getHooks(f.leadToronto.token, o);
  const lb = await getHooks(f.leadMusic.token, o);
  expectStatus(la, 200);
  assert.deepEqual(ids(la.body.items), [idA]);
  assert.deepEqual(ids(lb.body.items), [idB]);
  // the other lead's webhook: delete and deliveries are 404, nothing changes
  notFound(await delHook(f.leadToronto.token, o, idB));
  notFound(await hookDeliveries(f.leadToronto.token, o, idB));
  notFound(await delHook(f.leadToronto.token, o, 'wh_' + '0'.repeat(32)));
  expectStatus(await hookDeliveries(f.leadToronto.token, o, idA), 200);
  expectStatus(await delHook(f.leadToronto.token, o, idA), 204);
  assert.deepEqual((await getHooks(f.leadToronto.token, o)).body.items, []);
  assert.deepEqual(ids((await getHooks(f.leadMusic.token, o)).body.items), [idB]);
});

test('ADD-1.170/172/177 the owner lists every webhook incl. leads\', can read deliveries and delete a lead\'s webhook', async () => {
  const f = await buildTree();
  const o = f.orgId;
  const own = await mkHook(f.owner.token, o);
  const l1 = await mkHook(f.leadToronto.token, o);
  const l2 = await mkHook(f.leadMusic.token, o);
  const all = await getHooks(f.owner.token, o);
  expectStatus(all, 200);
  assert.deepEqual(ids(all.body.items), [own, l1, l2].sort());
  expectStatus(await hookDeliveries(f.owner.token, o, l1), 200);
  expectStatus(await delHook(f.owner.token, o, l1), 204);
  assert.deepEqual(ids((await getHooks(f.owner.token, o)).body.items), [own, l2].sort());
  // a lead cannot see or delete the owner's webhook either
  notFound(await delHook(f.leadMusic.token, o, own));
  assert.ok(!(await getHooks(f.leadMusic.token, o)).body.items.some((w: any) => w.id === own));
});

test('ADD-1.173/174 members and staff in no team get 403 on all webhook routes, 403 beats 400', async () => {
  const f = await buildTree();
  const o = f.orgId;
  const own = await mkHook(f.owner.token, o);
  for (const who of [f.memberJazz, f.memberSports, f.staffNoTeam]) {
    forbidden(await postHook(who.token, o));
    forbidden(await getHooks(who.token, o));
    forbidden(await delHook(who.token, o, own));
    forbidden(await hookDeliveries(who.token, o, own));
  }
  forbidden(await api('POST', hooksPath(o), { token: f.staffNoTeam.token, body: { url: 'nope', events: [] } }));
  expectStatus(await getHooks(f.owner.token, o), 200);
});

test('ADD-1.175 URL rules still apply to a lead: loopback is 400', async () => {
  const f = await buildTree();
  expectError(await api('POST', hooksPath(f.orgId), { token: f.leadMusic.token, body: { url: 'http://127.0.0.1/', events: ['order.paid'] } }), 400, 'validation_error');
});

// ======================= webhooks: delivery filtering (outbox rows) =======================

test('ADD-1.178-181/190 delivery: a lead webhook gets only events the lead leads, the owner webhook gets all', async () => {
  const f = await buildTree();
  const o = f.orgId;
  const owner = await mkHook(f.owner.token, o);
  const toronto = await mkHook(f.leadToronto.token, o);
  const music = await mkHook(f.leadMusic.token, o);
  const got = async (k: Key) => paidDeliveredTo((await payNew(f, k)).orderId);
  assert.deepEqual(await got('jazz'), [owner, toronto, music].sort(), 'Jazz is led by both leads');
  assert.deepEqual(await got('music'), [owner, toronto, music].sort());
  assert.deepEqual(await got('sports'), [owner, toronto].sort(), 'Music lead does not lead Sports');
  assert.deepEqual(await got('toronto'), [owner, toronto].sort(), 'access never flows up');
  assert.deepEqual(await got('none'), [owner], 'nobody leads a no-team event, the owner webhook still gets it');
});

test('ADD-1.178b a lead of two disjoint teams gets events of both with one webhook; event-type filter still applies', async () => {
  const f = await buildTree();
  const o = f.orgId;
  const two = await extraStaff(f, 'Lead Jazz And Sports');
  await mkMember(f.owner.token, o, f.teamOf.jazz!, two.user.id, 'lead');
  await mkMember(f.owner.token, o, f.teamOf.sports!, two.user.id, 'lead');
  const hook = await mkHook(two.token, o);
  const checkinOnly = await mkHook(two.token, o, ['ticket.checked_in']);
  assert.deepEqual(paidDeliveredTo((await payNew(f, 'jazz')).orderId), [hook]);
  assert.deepEqual(paidDeliveredTo((await payNew(f, 'sports')).orderId), [hook]);
  assert.deepEqual(paidDeliveredTo((await payNew(f, 'music')).orderId), [], 'Music is neither Jazz nor Sports');
  assert.deepEqual(paidDeliveredTo((await payNew(f, 'jazz')).orderId, 'ticket.checked_in'), [], 'no check-in happened and order.paid is filtered by type');
  assert.notEqual(checkinOnly, hook);
});

test('ADD-1.182/183 delivery is decided when the event fires: moving the event moves the deliveries', async () => {
  const f = await buildTree();
  const o = f.orgId;
  const sl = await extraStaff(f, 'Lead Sports');
  await mkMember(f.owner.token, o, f.teamOf.sports!, sl.user.id, 'lead');
  const music = await mkHook(f.leadMusic.token, o);
  const sports = await mkHook(sl.token, o);
  assert.deepEqual(paidDeliveredTo((await payNew(f, 'jazz')).orderId), [music]);
  expectStatus(await patchEvent(f.owner.token, o, f.ev.jazz.event.id, { team_id: f.teamOf.sports }), 200);
  assert.deepEqual(paidDeliveredTo((await payNew(f, 'jazz')).orderId), [sports], 'after the move only the Sports lead is notified');
});

test('ADD-1.184/185/186 a lead removed from their team keeps the webhook but receives nothing until they lead again', async () => {
  const f = await buildTree();
  const o = f.orgId;
  const owner = await mkHook(f.owner.token, o);
  const music = await mkHook(f.leadMusic.token, o);
  assert.deepEqual(paidDeliveredTo((await payNew(f, 'jazz')).orderId), [owner, music].sort());
  expectStatus(await delMember(f.owner.token, o, f.teamOf.music!, f.leadMusic.user.id), 204);
  // the webhook is still there for the owner, but nothing new is queued for it
  assert.ok((await getHooks(f.owner.token, o)).body.items.some((w: any) => w.id === music));
  forbidden(await getHooks(f.leadMusic.token, o));
  const after = await payNew(f, 'jazz');
  assert.deepEqual(paidDeliveredTo(after.orderId), [owner], 'owner webhook only');
  // led again: deliveries resume
  await mkMember(f.owner.token, o, f.teamOf.music!, f.leadMusic.user.id, 'lead');
  assert.deepEqual(paidDeliveredTo((await payNew(f, 'jazz')).orderId), [owner, music].sort());
  assert.deepEqual(ids((await getHooks(f.leadMusic.token, o)).body.items), [music]);
});

test('ADD-1.187 cancelling an event notifies the leads of that event with event.cancelled and order.refunded, not other leads', async () => {
  const f = await buildTree();
  const o = f.orgId;
  const sl = await extraStaff(f, 'Lead Sports');
  await mkMember(f.owner.token, o, f.teamOf.sports!, sl.user.id, 'lead');
  const types = ['order.refunded', 'event.cancelled'];
  const music = await mkHook(f.leadMusic.token, o, types);
  const sports = await mkHook(sl.token, o, types);
  const toronto = await mkHook(f.leadToronto.token, o, types);
  expectStatus(await api('POST', `/orgs/${o}/events/${f.ev.jazz.event.id}/cancel`, { token: f.owner.token }), 200);
  assert.deepEqual(paidDeliveredTo(f.ev.jazz.order.id, 'order.refunded'), [music, toronto].sort());
  assert.deepEqual(paidDeliveredTo(f.ev.jazz.event.id, 'event.cancelled'), [music, toronto].sort());
  assert.ok(!paidDeliveredTo(f.ev.jazz.order.id, 'order.refunded').includes(sports));
});
