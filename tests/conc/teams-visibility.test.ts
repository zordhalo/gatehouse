// Addendum A (Teams) concurrency, visibility half. Fresh tenant per test, <= 100 requests in flight.
//  - an event is moved between teams while the old lead refunds: never a refund by someone who led neither team at commit
//  - 50 parallel list reads while team memberships change: no 5xx, never a row outside the possible coverage
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, expectStatus, fanOut, histogram, listAll, orgInvariants, paidOrder, psql, publishedEvent, refund, register, type Res } from '../helpers.ts';
import { buildTree, delMember, evIds, extraStaff, line, mkMember, patchEvent, postMember } from '../teams-visibility-helpers.ts';

const settled = (xs: PromiseSettledResult<Res>[]): Res[] => xs.map((x) => { assert.equal(x.status, 'fulfilled', 'request rejected'); return (x as PromiseFulfilledResult<Res>).value; });

type Timed = { res: Res; start: number; end: number };
const timed = async (fn: () => Promise<Res>): Promise<Timed> => { const start = performance.now(); const res = await fn(); return { res, start, end: performance.now() }; };

test('ADD-1.conc-1 event moved Jazz -> Sports while the old lead refunds: no refund by someone who led neither team at commit', async () => {
  const f = await buildTree();
  const o = f.orgId;
  const sl = await extraStaff(f, 'Lead Sports');
  await mkMember(f.owner.token, o, f.teamOf.sports!, sl.user.id, 'lead');
  // 40 orders of one ticket on the Jazz event, bought by one buyer
  const buyer = await register({ name: 'Bulk Buyer' });
  const { event, tt } = await publishedEvent(f.owner.token, o, { price_cents: 500, quantity: 100, max_per_order: 5 }, { team_id: f.teamOf.jazz });
  const orders: { orderId: string; ticketId: string }[] = [];
  for (let chunk = 0; chunk < 4; chunk++) {
    const rs = await Promise.all(Array.from({ length: 10 }, () => paidOrder(buyer.token, event.id, line(tt.id))));
    for (const p of rs) orders.push({ orderId: p.order.id, ticketId: p.tickets[0].id });
  }
  assert.equal(orders.length, 40);

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  type Who = 'music' | 'sports';
  const out: { who: Who; t: Timed; orderId: string }[] = [];
  let move: Timed | undefined;
  const jobs: Promise<void>[] = orders.map((x, i) => (async () => {
    await sleep(i * 4);
    const who: Who = i % 2 === 0 ? 'music' : 'sports';
    const token = who === 'music' ? f.leadMusic.token : sl.token;
    out.push({ who, t: await timed(() => refund(token, o, x.orderId, [x.ticketId])), orderId: x.orderId });
  })());
  jobs.push((async () => { await sleep(80); move = await timed(() => patchEvent(f.owner.token, o, event.id, { team_id: f.teamOf.sports })); })());
  await Promise.all(jobs);

  expectStatus(move!.res, 200);
  const allowed = new Set([201, 404]);
  for (const r of out) assert.ok(allowed.has(r.t.res.status), `${r.who}: unexpected ${r.t.res.status} ${r.t.res.text.slice(0, 160)}`);

  // Monotonic per lead: the Music lead's 201s all precede the commit of the move, the Sports lead's 201s all follow it.
  // A Music 201 that started after any Music 404 finished (or after the PATCH returned) means a refund committed by a non-lead.
  const music = out.filter((r) => r.who === 'music');
  const sports = out.filter((r) => r.who === 'sports');
  const firstMusic404End = Math.min(...music.filter((r) => r.t.res.status === 404).map((r) => r.t.end), Infinity);
  for (const r of music.filter((x) => x.t.res.status === 201)) {
    assert.ok(r.t.start < firstMusic404End, 'Music-lead refund started after a Music-lead 404 (move already visible)');
  }
  for (const r of music.filter((x) => x.t.start > move!.end)) assert.equal(r.t.res.status, 404, 'Music lead refunded after the move returned');
  const firstSports201End = Math.min(...sports.filter((r) => r.t.res.status === 201).map((r) => r.t.end), Infinity);
  for (const r of sports.filter((x) => x.t.res.status === 404)) {
    assert.ok(!(r.t.start > firstSports201End), 'Sports-lead 404 started after a Sports-lead 201 finished');
  }
  for (const r of sports.filter((x) => x.t.start > move!.end)) assert.equal(r.t.res.status, 201, 'Sports lead blocked after the move returned');

  // every 201 left exactly one refund row, every 404 none
  const ok201 = out.filter((r) => r.t.res.status === 201).map((r) => r.orderId).sort();
  const rows = psql(`select order_id from refunds where order_id in (${orders.map((x) => `'${x.orderId}'`).join(',')}) order by order_id`).split('\n').filter(Boolean);
  assert.deepEqual(rows, ok201);
  assert.deepEqual(orgInvariants(o), []);
});

test('ADD-1.conc-2 50 parallel event/order list reads while team memberships change: no 5xx, never a row outside the coverage', async () => {
  const f = await buildTree();
  const o = f.orgId;
  const jazzUser = f.memberJazz;
  // memberJazz covers Jazz (always) and Sports / Music while toggled. Toronto must never show up for them.
  const allowed = new Set(evIds(f, ['none', 'jazz', 'sports', 'music']));
  const mutator = (async () => {
    for (let i = 0; i < 8; i++) {
      const t = i % 2 === 0 ? f.teamOf.sports! : f.teamOf.music!;
      const a = await postMember(f.owner.token, o, t, jazzUser.user.id, 'member');
      assert.ok([201, 409].includes(a.status), `add: ${a.status} ${a.text.slice(0, 120)}`);
      const d = await delMember(f.owner.token, o, t, jazzUser.user.id);
      assert.ok([204, 404].includes(d.status), `remove: ${d.status} ${d.text.slice(0, 120)}`);
    }
  })();
  const reads = fanOut(50, (i) => i % 2 === 0
    ? api('GET', `/orgs/${o}/events?limit=100`, { token: jazzUser.token })
    : api('GET', `/orgs/${o}/orders?limit=100`, { token: jazzUser.token }));
  const [rs] = await Promise.all([reads, mutator]);
  const res = settled(rs);
  assert.deepEqual(histogram(res), { '200': 50 });
  const eventIds = new Set(evIds(f, ['none', 'jazz', 'sports', 'music']));
  for (const [i, r] of res.entries()) {
    for (const it of r.body.items) {
      if (i % 2 === 0) assert.ok(allowed.has(it.id), `event outside coverage leaked: ${it.id}`);
      else assert.ok(eventIds.has(it.event_id), `order of an uncovered event leaked: ${it.id}`);
    }
  }
  // the final state is the original one: only Jazz + no-team
  const last = await listAll(`/orgs/${o}/events`, jazzUser.token);
  assert.deepEqual(last.map((x) => x.id).sort(), evIds(f, ['none', 'jazz']));
  assert.deepEqual(orgInvariants(o), []);
});
