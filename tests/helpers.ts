// Black-box test helpers for Gatehouse. No imports from src/: tests see only the HTTP contract,
// exactly like the hidden suite. Every helper asserts its own success so setup failures point here.
import assert from 'node:assert/strict';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const BASE = process.env.BASE_URL ?? 'http://localhost:8080/api';
export const HOLD_SECONDS = Number(process.env.ORDER_HOLD_SECONDS ?? 600);
export const PASSWORD = 'correct-horse-battery-9'; // dev-only test fixture
export const CARD_OK = '4242424242424242';
export const CARD_DECLINE = '4000000000000002';

export type Res<T = any> = { status: number; body: T; text: string; headers: Headers };
export type Actor = { email: string; password: string; name: string; token: string; user: any };

export type ApiOpts = {
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  raw?: string | Uint8Array | FormData;
  contentType?: string;
  idem?: string;
};

export async function api(method: string, path: string, o: ApiOpts = {}): Promise<Res> {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (o.token !== undefined) headers.authorization = `Bearer ${o.token}`;
  if (o.idem !== undefined) headers['idempotency-key'] = o.idem;
  let body: any;
  if (o.body !== undefined) {
    body = JSON.stringify(o.body);
    headers['content-type'] = o.contentType ?? 'application/json';
  } else if (o.raw !== undefined) {
    body = o.raw;
    if (o.contentType) headers['content-type'] = o.contentType;
  }
  // No redirects (the hidden suite sees 3xx as-is) and a hard timeout so a hung server fails one test, not the run.
  const res = await fetch(BASE + path, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  let parsed: any = null;
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = text; }
  }
  return { status: res.status, body: parsed, text, headers: res.headers };
}

export const uniq = () => randomUUID().replace(/-/g, '').slice(0, 12);
export const newEmail = (prefix = 'u') => `${prefix}-${uniq()}@test.example`;

/** Assert the spec's error envelope: exactly {"error":{"code","message"}}. */
export function expectError(r: Res, status: number, code: string): void {
  const ctx = `${r.status} ${r.text.slice(0, 300)}`;
  assert.equal(r.status, status, `expected ${status} ${code}, got ${ctx}`);
  assert.ok(r.body && typeof r.body === 'object', `non-JSON error body: ${ctx}`);
  assert.match(r.headers.get('content-type') ?? '', /application\/json/, `content-type: ${ctx}`);
  assert.deepEqual(Object.keys(r.body), ['error'], `extra top-level keys: ${ctx}`);
  assert.ok(r.body.error && typeof r.body.error === 'object', `error is not an object: ${ctx}`);
  assert.deepEqual(Object.keys(r.body.error).sort(), ['code', 'message'], `error must hold exactly code+message: ${ctx}`);
  assert.equal(r.body.error.code, code, `wrong code: ${ctx}`);
  assert.ok(typeof r.body.error.message === 'string' && r.body.error.message.length > 0, `empty message: ${ctx}`);
}

export function expectStatus(r: Res, status: number): void {
  assert.equal(r.status, status, `expected ${status}, got ${r.status} ${r.text.slice(0, 300)}`);
}

export async function register(p: { email?: string; password?: string; name?: string } = {}): Promise<Actor> {
  const email = p.email ?? newEmail();
  const password = p.password ?? PASSWORD;
  const name = p.name ?? 'Test User';
  const r = await api('POST', '/auth/register', { body: { email, password, name } });
  expectStatus(r, 201);
  return { email, password, name, token: r.body.token, user: r.body.user };
}

export const login = (email: string, password: string) =>
  api('POST', '/auth/login', { body: { email, password } });

export async function createOrg(token: string, p: { name?: string; slug?: string } = {}) {
  const slug = p.slug ?? `o-${uniq()}`;
  const r = await api('POST', '/orgs', { token, body: { name: p.name ?? 'Test Org', slug } });
  expectStatus(r, 201);
  return { org: r.body.org, slug };
}

export const addMember = (ownerToken: string, orgId: string, email: string, role: 'owner' | 'staff') =>
  api('POST', `/orgs/${orgId}/members`, { token: ownerToken, body: { email, role } });

export async function createEvent(token: string, orgId: string, o: Record<string, unknown> = {}) {
  const r = await api('POST', `/orgs/${orgId}/events`, {
    token,
    body: {
      title: 'Test Event',
      description: 'An event',
      timezone: 'America/Toronto',
      starts_at_local: '2027-06-01T10:00',
      ends_at_local: '2027-06-01T12:00',
      ...o,
    },
  });
  expectStatus(r, 201);
  return r.body.event;
}

export async function createTicketType(token: string, orgId: string, eventId: string, o: Record<string, unknown> = {}) {
  const r = await api('POST', `/orgs/${orgId}/events/${eventId}/ticket-types`, {
    token,
    body: { name: 'General', price_cents: 1000, quantity: 10, ...o },
  });
  expectStatus(r, 201);
  return r.body.ticket_type;
}

export async function publishEvent(token: string, orgId: string, eventId: string) {
  const r = await api('POST', `/orgs/${orgId}/events/${eventId}/publish`, { token });
  expectStatus(r, 200);
  return r.body.event;
}

/** Draft event + one ticket type + publish. */
export async function publishedEvent(token: string, orgId: string, tt: Record<string, unknown> = {}, ev: Record<string, unknown> = {}) {
  const event = await createEvent(token, orgId, ev);
  const ticketType = await createTicketType(token, orgId, event.id, tt);
  const published = await publishEvent(token, orgId, event.id);
  return { event: published, tt: ticketType };
}

export const buyTicket = (token: string, eventId: string, items: { ticket_type_id: string; quantity: number }[], idem = `k-${uniq()}`) =>
  api('POST', `/events/${eventId}/orders`, { token, idem, body: { items } });

export const payOrder = (token: string, orderId: string, card = CARD_OK) =>
  api('POST', `/orders/${orderId}/pay`, { token, body: { card_number: card } });

/** Follow next_cursor to the end. Throws on a repeated cursor or a runaway loop. */
export async function listAll(path: string, token?: string, limit = 100): Promise<any[]> {
  const items: any[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 1000; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const q = `${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const r = await api('GET', path + q, { token });
    expectStatus(r, 200);
    items.push(...r.body.items);
    cursor = r.body.next_cursor;
    if (cursor === null) return items;
    if (seen.has(cursor)) throw new Error(`listAll: repeated cursor on ${path}`);
    seen.add(cursor);
  }
  throw new Error(`listAll: more than 1000 pages on ${path}`);
}

/** One org with an owner, a staff member, and an outsider who belongs to nothing. */
export async function setupTenant(o: { secondOwner?: boolean } = {}) {
  const owner = await register({ name: 'Owner' });
  const staff = await register({ name: 'Staff' });
  const outsider = await register({ name: 'Outsider' });
  const { org } = await createOrg(owner.token);
  expectStatus(await addMember(owner.token, org.id, staff.email, 'staff'), 201);
  let owner2: Actor | undefined;
  if (o.secondOwner) {
    owner2 = await register({ name: 'Owner Two' });
    expectStatus(await addMember(owner.token, org.id, owner2.email, 'owner'), 201);
  }
  return { owner, owner2, staff, outsider, org };
}

/** Run SQL in the db container (for invariants the API cannot show). */
export function psql(query: string): string {
  return execFileSync('docker', ['compose', 'exec', '-T', 'db', 'psql', '-U', 'gatehouse', '-d', 'gatehouse', '-tAc', query], {
    encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
  }).trim();
}

export async function waitHealthy(ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const r = await api('GET', '/health');
      if (r.status === 200) return;
    } catch { /* not up yet */ }
    await new Promise((res) => setTimeout(res, 250));
  }
  throw new Error(`stack not healthy within ${ms} ms`);
}

/** Fire n calls at once; never throws, returns settled results. */
export const fanOut = <T>(n: number, fn: (i: number) => Promise<T>) =>
  Promise.allSettled(Array.from({ length: n }, (_, i) => fn(i)));

/** Count responses by `status` and `status:code`. Accepts plain responses or fanOut's settled results. */
export function histogram(rs: (Res | PromiseSettledResult<Res>)[]): Record<string, number> {
  const h: Record<string, number> = {};
  for (const x of rs) {
    if ((x as PromiseSettledResult<Res>).status === 'rejected') { h.rejected = (h.rejected ?? 0) + 1; continue; }
    const r: Res = 'value' in x ? x.value : (x as Res);
    const key = r.body?.error?.code ? `${r.status}:${r.body.error.code}` : `${r.status}`;
    h[key] = (h[key] ?? 0) + 1;
  }
  return h;
}

export type Hit = { at: number; headers: http.IncomingHttpHeaders; raw: string; json: any };
export type Receiver = { url: string; port: number; hits: Hit[]; waitFor(n: number, ms?: number): Promise<Hit[]>; close(): Promise<void> };

/** Webhook receiver reachable from the app container at host.docker.internal. */
export async function startReceiver(o: { failFirst?: number; status?: number; delayMs?: number; host?: string } = {}): Promise<Receiver> {
  const hits: Hit[] = [];
  let failures = o.failFirst ?? 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json: any = null;
      try { json = JSON.parse(raw); } catch { /* keep raw */ }
      hits.push({ at: Date.now(), headers: req.headers, raw, json });
      const reply = () => {
        const status = failures > 0 ? (failures--, 500) : (o.status ?? 200);
        res.writeHead(status).end();
      };
      o.delayMs ? setTimeout(reply, o.delayMs) : reply();
    });
  });
  await new Promise<void>((res) => server.listen(0, '0.0.0.0', res));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://${o.host ?? 'host.docker.internal'}:${port}/hook`,
    port,
    hits,
    async waitFor(n, ms = 15_000) {
      const deadline = Date.now() + ms;
      while (hits.length < n && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      if (hits.length < n) throw new Error(`got ${hits.length}/${n} hooks`);
      return hits;
    },
    close: () => new Promise((res) => { server.closeAllConnections(); server.close(() => res()); }),
  };
}

/** Recompute X-Gatehouse-Signature: sha256=hex(HMAC(secret, `${timestamp}.${raw}`)). */
export function verifySignature(secret: string, headers: Record<string, any>, raw: string): boolean {
  const ts = headers['x-gatehouse-timestamp'];
  const sig = headers['x-gatehouse-signature'];
  if (typeof ts !== 'string' || typeof sig !== 'string' || !sig.startsWith('sha256=')) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex'));
  const got = Buffer.from(sig.slice(7));
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** Owner refunds specific tickets of an order. Idempotency key defaults to a fresh one. */
export const refund = (token: string | undefined, orgId: string, orderId: string, ticketIds: unknown, key: string = `rk-${uniq()}`) =>
  api('POST', `/orgs/${orgId}/orders/${orderId}/refunds`, { token, idem: key, body: { ticket_ids: ticketIds } });

/** GET the org ledger; `query` is the raw query string without the leading "?". */
export const ledger = (token: string | undefined, orgId: string, query = '') =>
  api('GET', `/orgs/${orgId}/ledger${query ? `?${query}` : ''}`, { token });

export const cancelEvent = (token: string | undefined, orgId: string, eventId: string) =>
  api('POST', `/orgs/${orgId}/events/${eventId}/cancel`, { token });

/** Buy and pay (free orders arrive already paid). Returns the paid {order, tickets}. */
export async function paidOrder(token: string, eventId: string, items: { ticket_type_id: string; quantity: number }[]) {
  const r = await buyTicket(token, eventId, items);
  expectStatus(r, 201);
  if (r.body.order.status === 'paid') return r.body as { order: any; tickets: any[] };
  const p = await payOrder(token, r.body.order.id);
  expectStatus(p, 200);
  return p.body as { order: any; tickets: any[] };
}

/**
 * Run scripts/check-invariants.sql and return only the violation lines that mention one of this org's ids,
 * so parallel tests and legacy fixtures elsewhere in the database cannot fail this one.
 */
export function orgInvariants(orgId: string): string[] {
  const ids = new Set(psql(`
    select id from events where org_id='${orgId}'
    union all select tt.id from ticket_types tt join events e on e.id = tt.event_id where e.org_id='${orgId}'
    union all select id from orders where org_id='${orgId}'
    union all select id from refunds where org_id='${orgId}'
    union all select id from ledger where org_id='${orgId}'
    union all select k.id from tickets k join events e on e.id = k.event_id where e.org_id='${orgId}'`).split('\n').filter(Boolean));
  const out = execFileSync('docker', ['compose', 'exec', '-T', 'db', 'psql', '-U', 'gatehouse', '-d', 'gatehouse', '-At', '-f', '-'], {
    encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
    input: readFileSync('scripts/check-invariants.sql', 'utf8'),
  });
  return out.split('\n').filter((l) => l.trim() && l.split('|').some((f) => ids.has(f)));
}
