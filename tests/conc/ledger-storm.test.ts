// Step 05 concurrency rows T05-48..49: buy, pay, refund and cancel all at once; the ledger must still add up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, buyTicket, cancelEvent, createEvent, createTicketType, expectStatus, fanOut, ledger, listAll, orgInvariants, payOrder, publishEvent,
  refund, register, setupTenant, type Res,
} from '../helpers.ts';

const PRICE = 500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rnd = (n: number) => Math.floor(Math.random() * n);

async function setup(events = 3) {
  const t = await setupTenant();
  const evs: { event: any; tt: any }[] = [];
  for (let i = 0; i < events; i++) {
    const event = await createEvent(t.owner.token, t.org.id, { title: `Storm ${i}` });
    const tt = await createTicketType(t.owner.token, t.org.id, event.id, { price_cents: PRICE, quantity: 500, max_per_order: 5 });
    await publishEvent(t.owner.token, t.org.id, event.id);
    evs.push({ event, tt });
  }
  const bs = (await fanOut(60, () => register())).map((x) => (x as PromiseFulfilledResult<Awaited<ReturnType<typeof register>>>).value);
  return { t, evs, bs };
}

/** `buyerCount` buyers buy and pay on random events while 4 refund workers and one cancel run. Resolves after everything quiesces. */
async function storm(s: Awaited<ReturnType<typeof setup>>, buyerCount: number, whileRunning?: () => Promise<void>) {
  const { t, evs, bs } = s;
  const wins: { orderId: string; total: number }[] = [];
  const paidTickets: { orderId: string; ticketId: string }[] = [];
  const statuses: Res[] = [];
  let buyersDone = 0;
  const cancelled = evs[2]!.event.id;
  const buyer = async (i: number) => {
    await sleep(rnd(300));
    const { event, tt } = evs[i % evs.length]!;
    const qty = 1 + (i % 3);
    const o = await buyTicket(bs[i]!.token, event.id, [{ ticket_type_id: tt.id, quantity: qty }]);
    statuses.push(o);
    if (o.status === 201) {
      const p = await payOrder(bs[i]!.token, o.body.order.id);
      statuses.push(p);
      if (p.status === 200) {
        wins.push({ orderId: o.body.order.id, total: o.body.order.total_cents });
        for (const k of p.body.tickets) paidTickets.push({ orderId: o.body.order.id, ticketId: k.id });
      }
    }
    buyersDone++;
  };
  const tried = new Set<string>();
  const refunder = async () => {
    while (buyersDone < buyerCount) {
      const pool = paidTickets.filter((k) => !tried.has(k.ticketId));
      if (pool.length === 0) { await sleep(10); continue; }
      const k = pool[rnd(pool.length)]!;
      tried.add(k.ticketId);
      statuses.push(await refund(t.owner.token, t.org.id, k.orderId, [k.ticketId]));
      await sleep(rnd(15));
    }
  };
  const canceller = async () => { await sleep(150); statuses.push(await cancelEvent(t.owner.token, t.org.id, cancelled)); };
  await Promise.all([
    ...Array.from({ length: buyerCount }, (_, i) => buyer(i)),
    ...Array.from({ length: 4 }, refunder),
    canceller(),
    whileRunning?.() ?? Promise.resolve(),
  ]);
  for (const r of statuses) assert.ok(r.status < 500, `5xx: ${r.status} ${r.text.slice(0, 200)}`);
  return { wins, cancelled };
}

test('T05-48 storm: gross equals paid totals, refunded equals void tickets on paid orders, net balances', async () => {
  const s = await setup();
  const { wins } = await storm(s, 60);
  assert.ok(wins.length > 10, `storm too weak: only ${wins.length} paid orders`);
  const gross = wins.reduce((a, w) => a + w.total, 0);
  let voidTickets = 0;
  for (const w of wins) {
    const g = await api('GET', `/orders/${w.orderId}`, { token: s.t.owner.token });
    expectStatus(g, 200);
    voidTickets += g.body.tickets.filter((k: any) => k.status === 'void').length;
    const st = g.body.order.status;
    assert.ok(['paid', 'partially_refunded', 'refunded'].includes(st), `paid order ended ${st}`);
  }
  const refunded = voidTickets * PRICE;
  const first = await ledger(s.t.owner.token, s.t.org.id, 'limit=7');
  expectStatus(first, 200);
  assert.deepEqual(first.body.summary, { gross_cents: gross, refunded_cents: refunded, net_cents: gross - refunded, fees_cents: 0, tax_cents: 0 });
  let cursor: string | null = first.body.next_cursor;
  while (cursor) {
    const page = await ledger(s.t.owner.token, s.t.org.id, `limit=7&cursor=${encodeURIComponent(cursor)}`);
    assert.deepEqual(page.body.summary, first.body.summary, 'summary identical on every page');
    cursor = page.body.next_cursor;
  }
  const items = await listAll(`/orgs/${s.t.org.id}/ledger`, s.t.owner.token, 100);
  const byType = (type: string) => items.filter((e) => e.type === type).reduce((a, e) => a + e.amount_cents, 0);
  assert.equal(byType('payment'), gross);
  assert.equal(byType('refund'), refunded);
  assert.deepEqual(orgInvariants(s.t.org.id), [], 'check-invariants.sql reports violations for this org');
});

test('T05-49 100 ledger reads during a storm are all self-consistent', async () => {
  const s = await setup();
  let reads = 0;
  const readers = async () => {
    const worker = async () => {
      for (let i = 0; i < 20; i++) {
        const r = await ledger(s.t.owner.token, s.t.org.id, `limit=${1 + rnd(20)}`);
        expectStatus(r, 200);
        const { gross_cents: g, refunded_cents: f, net_cents: n } = r.body.summary;
        assert.equal(n, g - f, `net != gross - refunded: ${JSON.stringify(r.body.summary)}`);
        assert.ok(g >= f, `gross < refunded: ${JSON.stringify(r.body.summary)}`);
        const pay = r.body.items.filter((e: any) => e.type === 'payment').reduce((a: number, e: any) => a + e.amount_cents, 0);
        const ref = r.body.items.filter((e: any) => e.type === 'refund').reduce((a: number, e: any) => a + e.amount_cents, 0);
        assert.ok(pay <= g && ref <= f, `page items exceed the summary: ${pay}/${g} ${ref}/${f}`);
        reads++;
        await sleep(rnd(10));
      }
    };
    await Promise.all(Array.from({ length: 5 }, worker));
  };
  await storm(s, 40, readers);
  assert.equal(reads, 100);
  assert.deepEqual(orgInvariants(s.t.org.id), [], 'check-invariants.sql reports violations for this org');
});
