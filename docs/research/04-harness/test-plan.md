# Test plan

## Decisions
- **Runner: `node:test`** (+ `node:assert/strict`). Zero install, built into Node, parallel files, `--test-concurrency`. vitest adds a dependency and a transform for no gain on black-box HTTP tests. Use Node >= 22.18 (native TS type stripping, no flag) or Node 24; otherwise `node --import tsx --test`. Decide once with `node -v`, put it in the `npm test` script, move on.
- **Black-box only.** Tests use global `fetch` against `http://localhost:8080/api` (override with `BASE_URL`). No imports from `src/`. Same view as the hidden suite, and judges can read them as docs.
- **No DB reset between tests.** Every test makes its own users/orgs with random suffixes (`crypto.randomUUID()`), so files run in parallel and the stack never needs `down -v` mid-run.
- Only add a DB peek (`docker compose exec db psql`) for things the API cannot show: ledger trigger blocks UPDATE, hashes not plaintext, token stored hashed. Keep those in `tests/db.test.ts`, optional.

```
tests/
  helpers/api.ts        http(), register(), org(), event(), publish(), buy()...
  helpers/receiver.ts   webhook receiver (node:http) + signature check
  auth.test.ts orgs.test.ts events.test.ts orders.test.ts idempotency.test.ts
  refunds-ledger.test.ts waitlist.test.ts checkin.test.ts csv.test.ts cover.test.ts
  webhooks.test.ts security.test.ts errors.test.ts pagination.test.ts
  conc/*.test.ts        concurrency suite (npm run test:conc)
  load/seed.ts load/run.ts
```
Scripts: `"test": "node --test --test-concurrency=4 tests/*.test.ts"`, `"test:conc": "node --test tests/conc/*.test.ts"`, `"load": "node tests/load/run.ts"`.
Name every test `"<checklist-id> description"` (e.g. `"OR6 all-or-nothing sold_out"`), so grep maps checklist to proof.

## helpers/api.ts (write first, 15 minutes, everything depends on it)
```ts
export const BASE = process.env.BASE_URL ?? 'http://localhost:8080/api';
export type R<T = any> = { status: number; body: T; headers: Headers };
export async function http(method: string, path: string, o: { token?: string; body?: unknown;
  headers?: Record<string,string>; raw?: BodyInit; idem?: string } = {}): Promise<R> {
  const h: Record<string,string> = { ...(o.headers ?? {}) };
  if (o.token) h.authorization = `Bearer ${o.token}`;
  if (o.idem) h['idempotency-key'] = o.idem;
  let body: BodyInit | undefined = o.raw;
  if (o.body !== undefined) { body = JSON.stringify(o.body); h['content-type'] = 'application/json'; }
  const res = await fetch(BASE + path, { method, headers: h, body });
  const text = await res.text();
  let parsed: any = text; try { parsed = text ? JSON.parse(text) : null } catch {}
  return { status: res.status, body: parsed, headers: res.headers };
}
export const uid = () => crypto.randomUUID().replace(/-/g, '').slice(0, 12);
export async function register(p: { email?: string; password?: string; name?: string } = {}) {
  const email = p.email ?? `u${uid()}@test.example`;
  const r = await http('POST', '/auth/register', { body: { email, password: p.password ?? 'correct-horse-9', name: p.name ?? 'Test User' } });
  assert.equal(r.status, 201); return { email, token: r.body.token as string, user: r.body.user, password: p.password ?? 'correct-horse-9' };
}
export async function org(owner: { token: string }) { /* POST /orgs slug `o-${uid()}` -> {id, slug} */ }
export async function addMember(owner, orgId, email, role: 'owner'|'staff') {}
export async function event(token, orgId, o = {}) { /* draft, starts 2027-06-01T10:00 America/Toronto, far future */ }
export async function ticketType(token, orgId, eventId, o = {}) { /* default price 1000, qty 10 */ }
export async function publishedEvent(token, orgId, tt = {}) { /* event + tt + publish -> {event, tt} */ }
export async function buy(token, eventId, items, idem = `k-${uid()}`) { return http('POST', `/events/${eventId}/orders`, { token, idem, body: { items } }) }
export const PAY_OK = '4242424242424242', PAY_DECLINE = '4000000000000002';
export const pay = (token, orderId, card = PAY_OK) => http('POST', `/orders/${orderId}/pay`, { token, body: { card_number: card } });
export const expectErr = (r: R, status: number, code: string) => { assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body?.error?.code, code); assert.equal(typeof r.body.error.message, 'string'); };
export async function all(path, token) { /* follow next_cursor, return flat items */ }
```
Rules for helpers: every helper asserts its own success status so a setup failure points at itself; keep fixtures far-future dates; `expectErr` is used for EVERY negative assertion so we always verify the envelope.

Short order expiry for expiry/waitlist tests: add a separate compose profile `docker-compose.test.yml` override with `ORDER_HOLD_SECONDS=3 WEBHOOK_RETRY_BASE_SECONDS=1 WEBHOOK_ALLOWED_HOSTS=host.docker.internal,localhost`. Tests that need it live in `tests/slow/` and run with `npm run test:slow` against that stack. Tell the hidden suite's assumptions apart: they likely set their own env.

## helpers/receiver.ts (webhook receiver)
```ts
import http from 'node:http'; import crypto from 'node:crypto';
export function receiver(opts: { failFirst?: number; status?: number; delayMs?: number } = {}) {
  const hits: { at: number; headers: http.IncomingHttpHeaders; raw: string; json: any }[] = [];
  let fails = opts.failFirst ?? 0;
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => raw += c);
    req.on('end', () => {
      hits.push({ at: Date.now(), headers: req.headers, raw, json: safe(raw) });
      const respond = () => { if (fails-- > 0) { res.statusCode = 500; } else res.statusCode = opts.status ?? 200; res.end('ok'); };
      opts.delayMs ? setTimeout(respond, opts.delayMs) : respond();
    });
  });
  return new Promise<{ url: string; hits: typeof hits; close(): void; waitFor(n: number, ms?: number): Promise<void> }>(r =>
    server.listen(0, '0.0.0.0', () => { const port = (server.address() as any).port;
      r({ url: `http://host.docker.internal:${port}/hook`, hits, close: () => server.close(),
          waitFor: async (n, ms = 15000) => { const t = Date.now(); while (hits.length < n) { if (Date.now() - t > ms) throw new Error(`got ${hits.length}/${n} hooks`); await sleep(50); } } }); }));
}
export const verifySig = (secret: string, h: any, raw: string) =>
  h['x-gatehouse-signature'] === 'sha256=' + crypto.createHmac('sha256', secret).update(`${h['x-gatehouse-timestamp']}.${raw}`).digest('hex');
```
Networking: api runs in docker, receiver runs on the host. Add `extra_hosts: ["host.docker.internal:host-gateway"]` to the api service (needed on Linux) and set `WEBHOOK_ALLOWED_HOSTS=host.docker.internal` in the test override. Never put that value in the default compose file's non-test defaults beyond what the spec says (default is empty).

Webhook tests: signature valid (W13); `id` identical across retries (W11); retry timing with `failFirst:2` -> 3 hits with gaps >= base*1, base*2 (W16); 6th attempt never happens when always 500 (W16); redirect 302 counts as failure and is not followed, assert second server never hit (W15); delay 6s -> failure (W15); deliveries list shows `status_code` null for timeouts (W9); no `code` anywhere in raw body (W12); registering `http://127.0.0.1`, `http://169.254.169.254`, `http://[::1]`, `http://localhost`, `http://0x7f.1`, `ftp://x`, a hostname resolving to 127.0.0.1 (`localtest.me`) all 400 (W3,W4); restart mid-retry: `docker compose restart api`, delivery continues, still one logical delivery (W17-W18).

## Concurrency tests (tests/conc/, the 15 scoring points plus oversell = most expensive bug)
Pattern: `const rs = await Promise.all(Array.from({length: N}, () => fn()))`, then assert on status histogram AND on server state read back afterwards. N = 50 to 100, node `fetch` keeps-alive (set `undici` Agent `connections: 100` if sockets throttle).
1. **Oversell** (OR11): tt quantity 5, 40 distinct buyers each order qty 1 (and a variant: 10 buyers qty 2, each own idem key). Expect exactly 5 units 201 total, rest 409 `sold_out`; GET event `remaining` = 0; sum of order item quantities held = 5. Repeat 3 rounds with random quantities.
2. **All-or-nothing under contention** (OR6, OR12): two ttA (qty 3) and ttB (qty 3); concurrent orders [A1,B1], [B1,A1] x30. No deadlock (all return within 10s), sold units <= 3 per tt, failed orders hold nothing.
3. **Idempotency parallel** (ID8): same key + same body x30 -> exactly one distinct order id across all 201s, `remaining` dropped by one order only. Same key different bodies x20 -> one winner, others 409 `idempotency_conflict` or replay of winner.
4. **Parallel pay** (PAY5): one pending order, pay x30 -> exactly one 200, rest 409 `invalid_order_state`; one ticket set; ledger gross == total (read `/ledger` summary).
5. **Pay vs cancel vs expiry** (PAY10): pay x1 and cancel x1 concurrently x30 orders: each order ends either paid or cancelled, never both; if paid, ledger has payment; if cancelled, none.
6. **Parallel check-in** (CI2): one ticket code, 30 scanners -> exactly one 200, rest 409 `already_checked_in`; webhook receiver sees exactly one `ticket.checked_in`.
7. **Refund races** (RF11-12): same ticket refunded x20 with different idem keys -> one 201 rest 409 `already_refunded`; refund vs check-in same ticket -> one outcome only, ledger consistent; same key x20 -> one refund, same response.
8. **Ledger balance** (LG5-6, N10): 60 buyers randomly buy/pay on 3 events while owner refunds random tickets and cancels one event mid-run. After quiesce assert: `gross == sum(total_cents of every order that reached paid)` (collect from responses), `refunded == sum(price of every ticket now void due to refund/cancel)` (compute from attendees CSV + order lists), `net == gross - refunded`, summary identical across pages with `limit=1`.
9. **Owner demotion** (O15-16): two owners demote/remove each other x20 rounds -> org always has >= 1 owner; at least one `last_owner` 409 when both land.
10. **Waitlist promotion** (WL9-WL14): tt qty 2 sold out, 5 on waitlist in order; cancel both orders concurrently + a public buyer racing -> exactly 2 promoted (positions 1,2) not the public buyer; remaining list positions shift 1..3; chain: promoted order expires (short hold env) -> next promoted.
11. **Register/slug/member duplicates** (A4, O2, O10): parallel same email/slug/add-member -> exactly one success.
12. **Login rate limit** (A10): 15 parallel wrong passwords for one email -> >= 5 get 429; afterwards correct password still 429; other emails unaffected.
13. **CSV import vs buy** (CSV6): import 5 rows while 5 buyers race for the last 5 units -> total issued <= quantity.
14. **Webhook exactly-once** (W17): one trigger with 3 subscribed webhooks, receiver count per webhook == 1 even under 20 concurrent pays across 20 orders (hits == 20 per hook, unique ids).

## Per-section functional tests (fast checklist)
Table-driven where possible: validation matrices (`[body, expectedCode]` arrays) for register, org, event, ticket type, order, refund, card; precedence matrix (G14): one test per pair, e.g. unauthenticated+bad-id -> 401, non-member+bad body -> 404, staff+bad body -> 403, bad body+state conflict -> 400, e.g. paying with invalid card on a non-pending order -> 400.
IDOR sweep (`security.test.ts`): two tenants A, B; loop over every route template with A's ids and B's token -> assert 404 (never 403, never 200). Generate the list from the checklist so a new route cannot be forgotten.
Security: SQLi strings in `q`, slug, email, names; `%` `_` literal search; huge strings (1 MB name) -> 4xx; invalid JSON, arrays where objects expected, `null` body; null byte; CSV `=cmd|' /C calc'!A0` name appears neutralised in export; polyglot upload named `.png` with HTML content -> 400; GIF -> 400; 5 MB+1 -> 413; token reuse after logout; token from tampered string; secrets absent from `docker compose logs api` after a run (grep for card number, password, webhook secret, bearer token).

## Load test (tests/load/)
**Tool: autocannon** (`npm i -D autocannon`; pure node, no binary, programmatic API, prints p97.5 and exposes percentiles). k6 needs a separate binary install: skip. autocannon reports latency percentiles p50/p90/p97_5/p99; we need p95, so use the programmatic API with `histogram` via `hdr-histogram-js` (bundled): `result.latency` has `p97_5`; for exact p95 record per-request latencies using `client.on('response', (client, statusCode, resBytes, responseTime) => ...)` and compute p95 ourselves. Report PASS/FAIL against 500 ms.

`seed.ts` (via API, concurrency 50, about 90 s): 1 owner + 1 org; 100 events (publish each, 1 tt price 1000 qty 1000, max_per_order 10); 40 buyer users; 5,000 paid orders of 2 tickets each = 10,000 tickets and 5,000 `payment` ledger entries (50 per event). Write ids to `tests/load/seed.json` (owner token, orgId, eventIds, a sample orderId, buyer token, a ticket tt id for order creation). Needs `ORDER_HOLD_SECONDS` large; no sold-out. Also mix in some refunds (100) to make ledger realistic.

`run.ts`: for each route, 50 connections, 15 s, default `limit`:
| Route | Notes |
| --- | --- |
| `GET /events` | public |
| `GET /events/{id}` | rotate ids |
| `GET /orders/{id}` | buyer token, rotate order ids |
| `GET /orgs/{org}/orders` | owner |
| `GET /orgs/{org}/events/{id}/attendees` | event with ~100 tickets and also an event with 10k tickets variant |
| `GET /orgs/{org}/ledger` | summary over 5k |
| `POST /events/{id}/orders` | fresh `Idempotency-Key` per request via `setupClient`/`requests[].setupRequest`; qty 1 on a huge-quantity tt; after run, cancel is not needed |
Output table: route, req/s, p50, p95, p99, errors, non-2xx, PASS/FAIL. Fail the run on any non-2xx other than expected. Run before the first optimisation pass at ~15:00 and again at ~17:30. Typical fixes if red: indexes (`orders(event_id,created_at,id)`, `tickets(event_id,created_at,id)`, `ledger(org_id,created_at,id)`, `events(status,created_at)`), keyset pagination, summary via `SUM` on index or a maintained `org_ledger_totals` row updated in the same tx, pool `max` >= 40, avoid N+1 (batch tickets with `= ANY($1)`), JSON through `fastify` response schemas for serialisation speed.

## Order of work (time boxed)
1. 11:15 helpers + auth/org tests with first routes (red then green per section).
2. Build section by section: tests first for [C] and [S] rows, plain tests for the rest.
3. 14:00 concurrency suite complete; 15:00 load run 1; 17:30 load run 2.
4. 18:00 freeze features; 18:15 clean `down -v && up` and full suite; 18:30 docs; push; email by 18:45.
