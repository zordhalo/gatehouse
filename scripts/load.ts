// Closed-loop load generator: every measured route for N seconds at 50 connections, exact p50/p95/p99.
// Usage: node scripts/load.ts [--route <name>] [--seconds N] [--connections N] [--warmup N]
// Reads scripts/.seed.json (run scripts/seed.ts first). Exits 1 on any p95 >= 500 ms, any 5xx or transport error.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const seed = JSON.parse(readFileSync(new URL('./.seed.json', import.meta.url), 'utf8'));
const BASE: string = process.env.BASE_URL ?? seed.baseUrl;

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const SECONDS = Number(arg('seconds') ?? 15);
const CONNS = Number(arg('connections') ?? 50);
const WARMUP = Number(arg('warmup') ?? 2);
const only = arg('route');
const RUN = randomUUID().slice(0, 8);

type Req = { path: string; method?: string; token?: string; idem?: string; body?: unknown };
type Route = { name: string; build: () => Req; list?: boolean };

const evs: { id: string }[] = seed.events;
const buyers: { token: string; orders: string[] }[] = seed.buyers;
const rr = (n: number) => { let i = 0; return () => i++ % n; };
const evPick = rr(evs.length);
const buyerPick = rr(buyers.length);
const orderPick = rr(10);
let seq = 0;

const routes: Route[] = [
  { name: 'events-list', list: true, build: () => ({ path: '/events' }) },
  { name: 'event-detail', build: () => ({ path: `/events/${evs[evPick()]!.id}` }) },
  { name: 'order-detail', build: () => {
    const b = buyers[buyerPick()]!;
    return { path: `/orders/${b.orders[orderPick() % b.orders.length]}`, token: b.token };
  } },
  { name: 'org-orders', list: true, build: () => ({ path: `/orgs/${seed.orgId}/orders`, token: seed.ownerToken }) },
  { name: 'attendees', list: true, build: () => ({ path: `/orgs/${seed.orgId}/events/${evs[evPick()]!.id}/attendees`, token: seed.ownerToken }) },
  { name: 'ledger', list: true, build: () => ({ path: `/orgs/${seed.orgId}/ledger`, token: seed.ownerToken }) },
  { name: 'order-create', build: () => ({
    path: `/events/${seed.sink.eventId}/orders`, method: 'POST', token: buyers[buyerPick()]!.token,
    idem: `ld-${RUN}-${seq++}`, body: { items: [{ ticket_type_id: seed.sink.ticketTypeId, quantity: 1 }] },
  }) },
];

async function send(r: Req): Promise<Response> {
  const headers: Record<string, string> = {};
  if (r.token) headers.authorization = `Bearer ${r.token}`;
  if (r.idem) headers['idempotency-key'] = r.idem;
  if (r.body !== undefined) headers['content-type'] = 'application/json';
  return fetch(BASE + r.path, {
    method: r.method ?? 'GET', headers, body: r.body === undefined ? undefined : JSON.stringify(r.body),
    redirect: 'manual', signal: AbortSignal.timeout(10_000),
  });
}

/** One request per route before measuring: a fast 200 with an empty list would "pass" otherwise. */
async function preflight(route: Route): Promise<void> {
  const res = await send(route.build());
  const text = await res.text();
  const ok = res.status === (route.name === 'order-create' ? 201 : 200);
  let items = -1;
  if (route.list && ok) items = JSON.parse(text).items?.length ?? -1;
  if (!ok || (route.list && items < 1)) throw new Error(`preflight ${route.name}: ${res.status} items=${items} ${text.slice(0, 200)}`);
}

type Stat = { lat: number[]; non2xx: number; s5xx: number; errors: number };

async function drive(route: Route, seconds: number): Promise<Stat> {
  const st: Stat = { lat: [], non2xx: 0, s5xx: 0, errors: 0 };
  const end = performance.now() + seconds * 1000;
  const worker = async () => {
    while (performance.now() < end) {
      const t = performance.now();
      try {
        const res = await send(route.build());
        await res.arrayBuffer();
        st.lat.push(performance.now() - t);
        if (res.status < 200 || res.status > 299) st.non2xx++;
        if (res.status >= 500) st.s5xx++;
      } catch {
        st.lat.push(performance.now() - t);
        st.non2xx++; st.errors++;
      }
    }
  };
  await Promise.all(Array.from({ length: CONNS }, worker));
  return st;
}

const pct = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]! : NaN;
const f = (n: number) => n.toFixed(1);

const chosen = routes.filter((r) => !only || r.name === only);
if (!chosen.length) { console.error(`unknown route "${only}"; choose from ${routes.map((r) => r.name).join(', ')}`); process.exit(2); }

console.log(`base ${BASE}, ${CONNS} connections, ${SECONDS}s per route (+${WARMUP}s warm-up)\n`);
console.log('| route | requests | p50 ms | p95 ms | p99 ms | non-2xx |');
console.log('| --- | ---: | ---: | ---: | ---: | ---: |');

let failed = false;
for (const route of chosen) {
  await preflight(route);
  if (WARMUP > 0) await drive(route, WARMUP);
  const st = await drive(route, SECONDS);
  const s = st.lat.sort((a, b) => a - b);
  const p95 = pct(s, 0.95);
  const bad = !(p95 < 500) || st.s5xx > 0 || st.errors > 0;
  if (bad) failed = true;
  console.log(`| ${route.name} | ${s.length} | ${f(pct(s, 0.5))} | ${f(p95)} | ${f(pct(s, 0.99))} | ${st.non2xx}${bad ? ' FAIL' : ''} |`);
}
process.exit(failed ? 1 : 0);
