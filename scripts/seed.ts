// Builds the NFR dataset through the public API: 1 org, 100 published events, 10,000 tickets, 5,000 ledger entries.
// Usage: node scripts/seed.ts   (BASE_URL overrides http://localhost:8080/api). Writes scripts/.seed.json (bearer tokens: gitignored).
import { writeFileSync } from 'node:fs';
import { CARD_OK, api, buyTicket, createEvent, createOrg, createTicketType, expectStatus, payOrder, publishEvent, register, uniq } from '../tests/helpers.ts';

const EVENTS = 100;
const ORDERS = 5000; // x 2 tickets = 10,000 tickets, 5,000 payment ledger entries
const BUYERS = 40;
const CONCURRENCY = 20;

const t0 = Date.now();
const secs = () => ((Date.now() - t0) / 1000).toFixed(1);

/** Run fn over 0..n-1 with at most `limit` in flight; first failure aborts the whole run. */
async function pool(n: number, limit: number, label: string, fn: (i: number) => Promise<void>): Promise<void> {
  let next = 0;
  let done = 0;
  const step = Math.max(1, Math.floor(n / 10));
  const worker = async () => {
    for (let i = next++; i < n; i = next++) {
      await fn(i);
      if (++done % step === 0 || done === n) console.log(`[${secs()}s] ${label}: ${done}/${n}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, n) }, worker));
}

const owner = await register({ name: 'Load Owner' });
const { org, slug } = await createOrg(owner.token, { name: 'Load Org', slug: `load-${uniq()}` });
console.log(`[${secs()}s] org ${org.id} (${slug})`);

const buyers: { token: string; orders: string[] }[] = [];
await pool(BUYERS, 8, 'buyers', async (i) => {
  const b = await register({ name: `Buyer ${String(i + 1).padStart(2, '0')}` });
  buyers[i] = { token: b.token, orders: [] };
});

const events: { id: string; ticketTypeId: string }[] = [];
let sink: { eventId: string; ticketTypeId: string } | undefined;
await pool(EVENTS, CONCURRENCY, 'events', async (i) => {
  const ev = await createEvent(owner.token, org.id, { title: `Load Event ${i}` });
  const tt = await createTicketType(owner.token, org.id, ev.id, { name: 'General', price_cents: 1000, quantity: 100_000, max_per_order: 10 });
  if (i === EVENTS - 1) {
    const s = await createTicketType(owner.token, org.id, ev.id, { name: 'sink', price_cents: 1000, quantity: 1_000_000, max_per_order: 10 });
    sink = { eventId: ev.id, ticketTypeId: s.id };
  }
  await publishEvent(owner.token, org.id, ev.id);
  events[i] = { id: ev.id, ticketTypeId: tt.id };
});

let firstOrder = '';
const perEvent = ORDERS / EVENTS;
await pool(ORDERS, CONCURRENCY, 'orders', async (i) => {
  const ev = events[Math.floor(i / perEvent)]!;
  const buyer = buyers[i % BUYERS]!;
  const o = await buyTicket(buyer.token, ev.id, [{ ticket_type_id: ev.ticketTypeId, quantity: 2 }], `seed-${uniq()}`);
  if (o.status !== 201) throw new Error(`order ${i}: ${o.status} ${o.text}`);
  const p = await payOrder(buyer.token, o.body.order.id, CARD_OK);
  if (p.status !== 200) throw new Error(`pay ${i}: ${p.status} ${p.text}`);
  if (buyer.orders.length < 10) buyer.orders.push(o.body.order.id);
  if (!firstOrder) firstOrder = o.body.order.id;
});

// Verify before anyone measures against it.
const led = await api('GET', `/orgs/${org.id}/ledger?limit=1`, { token: owner.token });
expectStatus(led, 200);
const want = ORDERS * 2000;
if (led.body.summary.gross_cents !== want || led.body.summary.refunded_cents !== 0)
  throw new Error(`ledger summary wrong: ${JSON.stringify(led.body.summary)} (want gross ${want})`);

const seed = {
  baseUrl: process.env.BASE_URL ?? 'http://localhost:8080/api',
  ownerToken: owner.token, orgId: org.id, slug,
  events, sink, buyers, firstOrderId: firstOrder,
};
writeFileSync(new URL('./.seed.json', import.meta.url), JSON.stringify(seed, null, 2));

console.log(`\nDone in ${secs()}s (${Number(secs()) > 180 ? 'OVER' : 'under'} the 3 min budget)`);
console.log(`org id:      ${org.id}`);
console.log(`owner token: ${owner.token}`);
console.log(`event id:    ${events[0]!.id}`);
console.log(`order id:    ${firstOrder}`);
console.log('wrote scripts/.seed.json');
console.log('Next: docker compose exec -T db psql -U gatehouse -d gatehouse -c "VACUUM (ANALYZE)"');
