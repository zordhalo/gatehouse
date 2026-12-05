// Mixed concurrent storm on a fresh tenant: buy, pay, refund, buyer cancel, check-in, waitlist, event cancel.
// Usage: node scripts/storm.ts [--seconds 30]   (run from the repo root; needs docker compose db for the SQL audit)
// Exits 1 on any 5xx, hang, unexpected 4xx, ledger/oracle mismatch or invariant line for this tenant.
import {
  CARD_OK, HOLD_SECONDS, api, buyTicket, cancelEvent, createEvent, createTicketType, expectStatus, ledger, orgInvariants,
  payOrder, publishEvent, refund, register, setupTenant, uniq,
} from '../tests/helpers.ts';
import type { Res } from '../tests/helpers.ts';

const argv = process.argv.indexOf('--seconds');
const SECONDS = argv > 0 ? Number(process.argv[argv + 1]) : 30;
const BUYERS = 60;
const MAX_INFLIGHT = 150;

const rnd = (n: number) => Math.floor(Math.random() * n);
const pick = <T>(xs: T[]): T => xs[rnd(xs.length)]!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const t = await setupTenant();
const { owner, staff, org } = t;
const buyers: { token: string }[] = [];
{
  let n = 0;
  await Promise.all(Array.from({ length: 8 }, async () => { while (n++ < BUYERS) buyers.push({ token: (await register({ name: `Storm ${n}` })).token }); }));
}

type TT = { id: string; eventId: string; price: number; max: number };
async function makeEvent(title: string, types: { name: string; price_cents: number; quantity: number }[]): Promise<TT[]> {
  const ev = await createEvent(owner.token, org.id, { title });
  const out: TT[] = [];
  for (const spec of types) {
    const tt = await createTicketType(owner.token, org.id, ev.id, { ...spec, max_per_order: 5 });
    out.push({ id: tt.id, eventId: ev.id, price: spec.price_cents, max: spec.quantity });
  }
  await publishEvent(owner.token, org.id, ev.id);
  return out;
}
const evA = await makeEvent('Storm A', [{ name: 'Paid', price_cents: 1000, quantity: 400 }, { name: 'Free', price_cents: 0, quantity: 200 }]);
const evB = await makeEvent('Storm B small', [{ name: 'Tiny', price_cents: 500, quantity: 5 }]);
const evC = await makeEvent('Storm C cancelled', [{ name: 'Doomed', price_cents: 700, quantity: 300 }]);
const allTT = [...evA, ...evB, ...evC];
const tiny = evB[0]!;
const price = new Map(allTT.map((x) => [x.id, x.price]));
const cancelledEventId = evC[0]!.eventId;
let cCancelled = false;

// Oracle and bookkeeping.
const hist: Record<string, number> = {};
const unexpected: string[] = [];
let fiveXX = 0;
let hangs = 0;
let inflight = 0;
let maxInflight = 0;
let paidTotal = 0;
const paidOrders = new Map<string, { eventId: string; total: number; tickets: { id: string; code: string }[] }>();
const paidList: string[] = [];

/** Wrap one call: count it, flag 5xx, hangs and 4xx that are not state conflicts / declines. */
async function call(label: string, fn: () => Promise<Res>, okExtra: number[] = []): Promise<Res | null> {
  inflight++;
  maxInflight = Math.max(maxInflight, inflight);
  try {
    const r = await fn();
    const key = `${label} ${r.status}${r.body?.error?.code ? `:${r.body.error.code}` : ''}`;
    hist[key] = (hist[key] ?? 0) + 1;
    if (r.status >= 500) { fiveXX++; unexpected.push(`${key} ${r.text.slice(0, 200)}`); }
    else if (r.status >= 400 && r.status !== 409 && r.status !== 402 && !okExtra.includes(r.status)) unexpected.push(`${key} ${r.text.slice(0, 200)}`);
    return r;
  } catch (e) {
    hangs++; unexpected.push(`${label} threw ${String(e)}`);
    return null;
  } finally { inflight--; }
}

function recordPaid(body: any, eventId: string) {
  const id = body.order.id;
  if (paidOrders.has(id)) return;
  paidOrders.set(id, { eventId, total: body.order.total_cents, tickets: body.tickets.map((k: any) => ({ id: k.id, code: k.code })) });
  paidList.push(id);
  paidTotal += body.order.total_cents;
}

let stop = false;

async function buyer() {
  while (!stop) {
    const b = pick(buyers);
    const tt = pick(allTT);
    const qty = 1 + rnd(3);
    const items = [{ ticket_type_id: tt.id, quantity: qty }];
    const key = `st-${uniq()}`;
    const doomed = tt.eventId === cancelledEventId;
    let r = await call('order', () => buyTicket(b.token, tt.eventId, items, key), doomed ? [404] : []);
    if (r && r.status === 201 && Math.random() < 0.1) r = await call('order-retry', () => buyTicket(b.token, tt.eventId, items, key)) ?? r;
    if (!r || r.status !== 201) continue;
    if (r.body.order.status === 'paid') { recordPaid(r.body, tt.eventId); continue; }
    const roll = Math.random();
    if (roll < 0.85) {
      const p = await call('pay', () => payOrder(b.token, r!.body.order.id, CARD_OK));
      if (p?.status === 200) recordPaid(p.body, tt.eventId);
    } else if (roll < 0.93) {
      await call('cancel', () => api('POST', `/orders/${r!.body.order.id}/cancel`, { token: b.token }));
    } // else: abandoned, the sweeper expires it
  }
}

async function refunder() {
  while (!stop) {
    if (!paidList.length) { await sleep(20); continue; }
    const id = pick(paidList);
    const o = paidOrders.get(id)!;
    const ids = o.tickets.filter(() => Math.random() < 0.6).map((k) => k.id);
    if (!ids.length) ids.push(pick(o.tickets).id);
    const key = `rk-${uniq()}`;
    await call('refund', () => refund(owner.token, org.id, id, ids, key));
    if (Math.random() < 0.2) await call('refund-replay', () => refund(owner.token, org.id, id, ids, key));
  }
}

async function checker() {
  while (!stop) {
    if (!paidList.length) { await sleep(20); continue; }
    const id = pick(paidList);
    const k = pick(paidOrders.get(id)!.tickets);
    const ev = paidOrders.get(id)!.eventId;
    const who = Math.random() < 0.5 ? owner.token : staff.token;
    const go = () => api('POST', `/orgs/${org.id}/events/${ev}/check-in`, { token: who, body: { code: k.code } });
    await call('check-in', go);
    if (Math.random() < 0.2) await call('check-in-again', go);
  }
}

async function waiter() {
  const base = `/events/${tiny.eventId}/ticket-types/${tiny.id}/waitlist`;
  while (!stop) {
    const b = pick(buyers);
    await call('waitlist-join', () => api('POST', base, { token: b.token }));
    if (Math.random() < 0.25) await call('waitlist-dup', () => api('POST', base, { token: b.token }));
    if (Math.random() < 0.3) await call('waitlist-leave', () => api('DELETE', base, { token: b.token }), [404]);
    await sleep(5);
  }
}

console.log(`storm: ${SECONDS}s, ${BUYERS} buyers, org ${org.id}`);
const t0 = Date.now();
const cancelTimer = setTimeout(async () => {
  const r = await call('event-cancel', () => cancelEvent(owner.token, org.id, cancelledEventId));
  if (r?.status === 200) cCancelled = true;
}, SECONDS * 900);
const workers = [
  ...Array.from({ length: 100 }, buyer),
  ...Array.from({ length: 20 }, refunder),
  ...Array.from({ length: 15 }, checker),
  ...Array.from({ length: 10 }, waiter),
];
await sleep(SECONDS * 1000);
stop = true;
await Promise.all(workers);
clearTimeout(cancelTimer);
if (!cCancelled) await call('event-cancel', () => cancelEvent(owner.token, org.id, cancelledEventId));
console.log(`storm done in ${((Date.now() - t0) / 1000).toFixed(1)}s, max in flight ${maxInflight}, paid orders ${paidList.length}`);
if (maxInflight > MAX_INFLIGHT) unexpected.push(`in-flight cap exceeded: ${maxInflight}`);

// Let the sweeper settle expired holds.
const settle = HOLD_SECONDS <= 30 ? HOLD_SECONDS + 3 : 3;
if (HOLD_SECONDS > 30) console.log(`ORDER_HOLD_SECONDS=${HOLD_SECONDS}: abandoned orders will not have expired, I8 may flag them`);
console.log(`waiting ${settle}s for the sweeper`);
await sleep(settle * 1000);

// Audit 1: voided value from the API (price of every void ticket in every order that was paid).
let voided = 0;
{
  let n = 0;
  await Promise.all(Array.from({ length: 20 }, async () => {
    for (let i = n++; i < paidList.length; i = n++) {
      const r = await call('audit-order', () => api('GET', `/orders/${paidList[i]}`, { token: owner.token }));
      if (r?.status !== 200) continue;
      for (const k of r.body.tickets) if (k.status === 'void') voided += price.get(k.ticket_type_id) ?? NaN;
    }
  }));
}
const problems: string[] = [];
const l1 = await ledger(owner.token, org.id, 'limit=5');
expectStatus(l1, 200);
const s = l1.body.summary;
console.log(`ledger summary ${JSON.stringify(s)}; oracle gross ${paidTotal}, refunded ${voided}`);
if (s.gross_cents !== paidTotal) problems.push(`gross ${s.gross_cents} != paid orders total ${paidTotal}`);
if (s.refunded_cents !== voided) problems.push(`refunded ${s.refunded_cents} != price of void tickets ${voided}`);
if (s.net_cents !== s.gross_cents - s.refunded_cents) problems.push(`net ${s.net_cents} != gross - refunded`);
if (l1.body.next_cursor) {
  const l2 = await ledger(owner.token, org.id, `limit=5&cursor=${encodeURIComponent(l1.body.next_cursor)}`);
  if (JSON.stringify(l2.body.summary) !== JSON.stringify(s)) problems.push(`summary differs on page 2: ${JSON.stringify(l2.body.summary)}`);
}

// Audit 2: SQL invariants, only lines mentioning this tenant's ids.
const lines = orgInvariants(org.id);

console.log('\nresponse histogram:');
for (const [k, v] of Object.entries(hist).sort()) console.log(`  ${String(v).padStart(7)}  ${k}`);
if (unexpected.length) { console.log(`\nunexpected (${unexpected.length}), first 15:`); unexpected.slice(0, 15).forEach((u) => console.log('  ' + u)); }
if (problems.length) { console.log('\nAPI audit failures:'); problems.forEach((p) => console.log('  ' + p)); }
console.log(`\ninvariant lines for this tenant: ${lines.length}`);
lines.slice(0, 50).forEach((l) => console.log('  ' + l));

const bad = fiveXX > 0 || hangs > 0 || unexpected.length > 0 || problems.length > 0 || lines.length > 0;
console.log(bad ? '\nSTORM FAILED' : '\nSTORM OK');
process.exit(bad ? 1 : 0);
