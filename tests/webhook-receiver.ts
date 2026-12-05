// Step 08 test support: a webhook receiver on the host (reachable from the app container as host.docker.internal)
// plus the small fixtures the webhook test files share. Black-box: nothing here imports from src/.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { api, buyTicket, expectStatus, listAll, paidOrder, publishedEvent, register, setupTenant, type Actor } from './helpers.ts';

/** Delivery/retry/once tests only work on the test stack (WEBHOOK_ALLOWED_HOSTS, 1 s retry base, 3 s holds). */
export const TEST_STACK = process.env.WEBHOOK_TEST_STACK === '1';
export const SKIP: string | false = TEST_STACK ? false : 'needs the test stack: run with WEBHOOK_TEST_STACK=1 against docker-compose.test.yml (npm run stack:test)';
export const warnIfSkipped = (file: string) => { if (SKIP) console.warn(`SKIPPING ${file}: ${SKIP}`); };

export const ALL_EVENTS = ['order.paid', 'order.refunded', 'ticket.checked_in', 'waitlist.promoted', 'event.cancelled'];
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type Behavior = {
  /** Status for every hit once failFirst is used up. Default 200. */
  status?: number;
  /** The first N hits get 500. */
  failFirst?: number;
  /** Wait this long before replying. */
  delayMs?: number;
  /** Reply with a redirect to this URL (or path on this receiver). Wins over status. */
  redirectTo?: string;
  redirectStatus?: number;
  /** Reply 200 with a body this big, filled with a fake secret. */
  bigBodyBytes?: number;
};
export type RecordedHit = { method: string; path: string; headers: http.IncomingHttpHeaders; raw: string; json: any; at: number };
export type WebhookReceiver = {
  port: number;
  /** Absolute URL for a path, as the app container sees it. */
  url(path: string): string;
  set(path: string, b: Behavior): void;
  readonly hits: RecordedHit[];
  hitsFor(path: string): RecordedHit[];
  waitFor(path: string, n: number, timeoutMs?: number): Promise<RecordedHit[]>;
  close(): Promise<void>;
};

export async function startWebhookReceiver(host = 'host.docker.internal'): Promise<WebhookReceiver> {
  const hits: RecordedHit[] = [];
  const behaviors = new Map<string, Behavior>();
  const served = new Map<string, number>();
  let self = '';
  const timers = new Set<NodeJS.Timeout>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = (req.url ?? '/').split('?')[0]!;
      const raw = Buffer.concat(chunks).toString('utf8');
      let json: any = null;
      try { json = JSON.parse(raw); } catch { /* keep raw */ }
      hits.push({ method: req.method ?? '', path, headers: req.headers, raw, json, at: Date.now() });
      const b = behaviors.get(path) ?? {};
      const n = (served.get(path) ?? 0) + 1;
      served.set(path, n);
      const reply = () => {
        if (res.destroyed) return;
        if (b.redirectTo) {
          const loc = b.redirectTo.startsWith('/') ? self + b.redirectTo : b.redirectTo;
          res.writeHead(b.redirectStatus ?? 302, { location: loc }).end();
        } else if (n <= (b.failFirst ?? 0)) res.writeHead(500).end();
        else if (b.bigBodyBytes) res.writeHead(b.status ?? 200, { 'content-type': 'text/plain' }).end('whsec_FAKESECRETFAKESECRET'.repeat(Math.ceil(b.bigBodyBytes / 26)).slice(0, b.bigBodyBytes));
        else res.writeHead(b.status ?? 200).end();
      };
      if (b.delayMs) {
        const t = setTimeout(() => { timers.delete(t); reply(); }, b.delayMs);
        timers.add(t);
      } else reply();
    });
  });
  await new Promise<void>((r) => server.listen(0, '0.0.0.0', r));
  const port = (server.address() as AddressInfo).port;
  self = `http://${host}:${port}`;
  const hitsFor = (path: string) => hits.filter((h) => h.path === path);
  return {
    port,
    url: (path) => self + path,
    set: (path, b) => { behaviors.set(path, b); },
    hits,
    hitsFor,
    async waitFor(path, n, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      while (hitsFor(path).length < n && Date.now() < deadline) await sleep(25);
      const got = hitsFor(path);
      if (got.length < n) throw new Error(`receiver ${path}: got ${got.length}/${n} hits within ${timeoutMs} ms`);
      return got;
    },
    close: () => new Promise<void>((r) => { for (const t of timers) clearTimeout(t); server.closeAllConnections(); server.close(() => r()); }),
  };
}

// ---- API wrappers ----
export const hooksPath = (orgId: string, id?: string) => `/orgs/${orgId}/webhooks${id ? `/${id}` : ''}`;
export const createWebhook = (token: string | undefined, orgId: string, body: unknown) => api('POST', hooksPath(orgId), { token, body });
export const listWebhooks = (token: string | undefined, orgId: string, qs = '') => api('GET', hooksPath(orgId) + qs, { token });
export const deleteWebhook = (token: string | undefined, orgId: string, id: string) => api('DELETE', hooksPath(orgId, id), { token });
export const deliveriesRes = (token: string | undefined, orgId: string, id: string, qs = '') => api('GET', `${hooksPath(orgId, id)}/deliveries${qs}`, { token });
export const deliveriesOf = (token: string, orgId: string, id: string): Promise<any[]> => listAll(`${hooksPath(orgId, id)}/deliveries`, token);

/** Register a webhook and return {webhook, secret}. */
export async function addHook(token: string, orgId: string, url: string, events: string[] = ALL_EVENTS) {
  const r = await createWebhook(token, orgId, { url, events });
  expectStatus(r, 201);
  assert.match(r.body.secret, /^whsec_/);
  return { webhook: r.body.webhook as any, secret: r.body.secret as string };
}

/** Poll the deliveries list until `pred` holds. */
export async function waitDeliveries(token: string, orgId: string, id: string, pred: (rows: any[]) => boolean, ms = 15_000): Promise<any[]> {
  const deadline = Date.now() + ms;
  let rows: any[] = [];
  for (;;) {
    rows = await deliveriesOf(token, orgId, id);
    if (pred(rows)) return rows;
    if (Date.now() > deadline) throw new Error(`deliveries never satisfied the predicate: ${JSON.stringify(rows)}`);
    await sleep(100);
  }
}

// ---- fixtures ----
export const line = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];

/** Fresh tenant with one published event and one ticket type (big enough that nothing sells out by accident). */
export async function orgFixture(tt: Record<string, unknown> = {}, ev: Record<string, unknown> = {}) {
  const t = await setupTenant();
  const { event, tt: ticketType } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 1000, quantity: 200, max_per_order: 50, ...tt }, ev);
  return { t, event, tt: ticketType };
}
export type OrgFixture = Awaited<ReturnType<typeof orgFixture>>;

/** A new buyer buys and pays `qty` tickets. */
export async function buyAndPay(f: OrgFixture, qty = 1, name = 'Buyer') {
  const buyer = await register({ name });
  const paid = await paidOrder(buyer.token, f.event.id, line(f.tt.id, qty));
  return { buyer, order: paid.order, tickets: paid.tickets as any[] };
}

/** n distinct buyers each hold a pending order of 1 ticket (created in parallel). */
export async function pendingOrders(f: OrgFixture, n: number): Promise<{ buyer: Actor; order: any }[]> {
  const buyers = await Promise.all(Array.from({ length: n }, () => register()));
  return Promise.all(buyers.map(async (buyer) => {
    const r = await buyTicket(buyer.token, f.event.id, line(f.tt.id));
    expectStatus(r, 201);
    assert.equal(r.body.order.status, 'pending');
    return { buyer, order: r.body.order };
  }));
}

/** True if any object key anywhere in the value is named `code`. */
export function hasCodeKey(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasCodeKey);
  if (v && typeof v === 'object') return Object.entries(v).some(([k, x]) => k === 'code' || hasCodeKey(x));
  return false;
}
