# Gatehouse: security design and checklist

Scoring: 25 points, minus critical 8 / high 4 / medium 2 / low 1 per distinct vuln. Stack assumed:
Fastify (4.10+ or 5), `pg`, plain SQL, Node 22, docker compose.

**Where the points are (build in this order):**
1. Tenant isolation / IDOR (critical x N). One central guard, section 1.
2. Webhook SSRF (critical). Section 3.
3. Auth: no token leak, no hash leak, rate limit, enumeration (high). Section 2.
4. SQL injection / mass assignment / secrets in logs or responses (critical/high). Sections 6, 7.
5. CSV injection, upload handling (medium). Section 5.

Dependencies to add: `fastify`, `@fastify/multipart`, `pg`, `undici` (npm package, needed for `Agent`; the
global `fetch` cannot take a custom lookup and follows redirects by default, so do not use it for webhooks),
`secure-json-parse`. Nothing else is needed for security (no argon2, no bcrypt, no helmet, no rate-limit plugin).

---

## 1. Tenant isolation: one central pattern

### 1.1 Rules

- **Every route declares its access level in route `config`.** A boot-time `onRoute` hook throws if one is
  missing, so a route cannot forget it.
- **Authn (401) in `onRequest`, authz/404/403 in `preValidation`, validation (400) after, state checks (409)
  in the handler.** Fastify lifecycle is `onRequest -> preParsing -> parse body -> preValidation -> validation
  -> preHandler -> handler`. Putting authz in `preValidation` is what makes 401 > 404 > 403 > 400 > 409 true,
  because a bad body on a resource you may not see yields 404/403, not 400.
- **No 409 check ever lives in a hook.** 409 checks run in the handler after validation.
- **Every query on a tenant-owned table is scoped by the parent id in the WHERE clause**
  (`events.org_id = $orgId`, `ticket_types.event_id = $eventId`). No `findById(id)` helpers without the scope.
- **One `notFound()`.** Same status, same code, same message (`Resource not found`) for "does not exist" and
  "not yours". Never "Event not found" vs "Organization not found". Identical body = no oracle.
- **Malformed ids are 404, not 400 and never a pg cast error.** Use text ids (`evt_` + 32 hex). Check
  `/^[a-z]{2,4}_[0-9a-f]{32}$/` in the guard; mismatch -> 404 (404 outranks 400, and it avoids `22P02` -> 500).
- **Only two org levels exist in the permission table in practice:** `member` (owner or staff) and `owner`.
  Staff vs owner differs only for cancel event, refunds, ledger, members, webhooks.

### 1.2 Error classes and helpers (`src/http/errors.ts`)

```ts
export class AppError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export const notFound = () => new AppError(404, 'not_found', 'Resource not found');
export const forbidden = () => new AppError(403, 'forbidden', 'Forbidden');
export const unauthenticated = () => new AppError(401, 'unauthenticated', 'Authentication required');
export const ID_RE = /^[a-z]{2,4}_[0-9a-f]{32}$/;
export const newId = (prefix: string) => `${prefix}_${randomBytes(16).toString('hex')}`; // 128-bit CSPRNG
```

### 1.3 Mandatory access config + boot check (`src/http/guards.ts`)

```ts
type Access = 'public' | 'auth' | 'org:member' | 'org:owner';
declare module 'fastify' {
  interface FastifyContextConfig { access?: Access }
  interface FastifyRequest { user?: { id: string; email: string; name: string }; tokenHash?: string;
                             org?: { id: string; role: 'owner' | 'staff' } }
}

export function installGuards(app: FastifyInstance, db: Db) {
  // 1. fail at boot if a route forgot its access level
  app.addHook('onRoute', (r) => {
    if (!r.config?.access) throw new Error(`route ${r.method} ${r.url} has no config.access`);
    if (r.url.includes(':orgId') && !r.config.access.startsWith('org:'))
      throw new Error(`route ${r.url} has :orgId but access is ${r.config.access}`);
  });

  // 2. 401: runs for every route except public
  app.addHook('onRequest', async (req) => {
    const access = req.routeOptions.config.access;       // undefined only for 404-handler requests
    if (!access || access === 'public') return;
    const m = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? '');
    if (!m) throw unauthenticated();
    const tokenHash = sha256hex(m[1]);                    // see section 2.3
    const { rows } = await db.query(
      `select u.id, u.email, u.name from auth_tokens t join users u on u.id = t.user_id
       where t.token_hash = $1 and t.expires_at > now() and t.revoked_at is null`, [tokenHash]);
    if (!rows[0]) throw unauthenticated();
    req.user = rows[0]; req.tokenHash = tokenHash;
  });

  // 3. 404 then 403: runs BEFORE body validation
  app.addHook('preValidation', async (req) => {
    const access = req.routeOptions.config.access;
    if (!access?.startsWith('org:')) return;
    const orgId = (req.params as any).orgId;
    if (!ID_RE.test(orgId)) throw notFound();
    const { rows } = await db.query(
      `select role from memberships where org_id = $1 and user_id = $2`, [orgId, req.user!.id]);
    if (!rows[0]) throw notFound();                       // non-member (or no such org): identical 404
    if (access === 'org:owner' && rows[0].role !== 'owner') throw forbidden();
    req.org = { id: orgId, role: rows[0].role };
  });
}
```

Usage. `access` is mandatory; resource guards are composed per route in `preValidation`:

```ts
app.post('/api/orgs/:orgId/events/:eventId/cancel',
  { config: { access: 'org:owner' }, preValidation: [orgEvent] },   // orgEvent = 404 if event not in req.org
  handler);
```

Resource guards (all run in `preValidation`, after the global hooks, so they preserve precedence):

```ts
export const orgEvent: preValidationAsyncHookHandler = async (req) => {
  const { eventId } = req.params as any;
  if (!ID_RE.test(eventId)) throw notFound();
  const { rows } = await db.query(`select * from events where id = $1 and org_id = $2`, [eventId, req.org!.id]);
  if (!rows[0]) throw notFound();
  req.event = rows[0];
};
// same shape: orgTicketType (join through event), orgWebhook (where id=$1 and org_id=$2),
// orgOrder (orders o join events e on e.id=o.event_id where o.id=$1 and e.org_id=$2)
```

Do NOT put 409 checks in these. `req.event.status === 'cancelled'` is checked in the handler.

### 1.4 Object-level rules per resource

| Resource | Rule |
|---|---|
| Org and sub-resources | Membership row required, else 404. Sub-resource lookups include `org_id` / `event_id`. A path like `/orgs/A/events/<event of B>` is 404 because the event query is scoped to `A`. |
| Public event / ticket types | `status = 'published'` only. Draft and cancelled -> 404 (same `notFound()`). `GET /api/events?org=slug` filters on published. |
| Order read (`GET /orders/:id`) | One query: `select o.*, e.org_id, m.role from orders o join events e on e.id=o.event_id left join memberships m on m.org_id=e.org_id and m.user_id=$caller where o.id=$1`. Allowed if `o.user_id = caller` OR `m.role is not null`. Else 404. |
| Order pay / cancel | Same query. Buyer -> proceed. Not buyer but `m.role` non-null -> **403**. Else **404**. Run in `preValidation` so a bad `card_number` on someone else's order is 403/404, not 400. |
| Order create | `POST /events/:eventId/orders`: event must be published (404 in `preValidation`), then body 400s (including the `Idempotency-Key` header and ticket types of another event -> 400 with one message whether the type exists elsewhere or not), then 409. |
| `/me/orders`, `/me/tickets` | `where user_id = $caller` / `where holder_email = $callerEmail`. Never accept a user id parameter. |
| Org orders list | `access: 'org:member'`, join events on `org_id = req.org.id`. |
| Tickets (check-in) | `select t.* from tickets t join events e on e.id=t.event_id where t.code=$1 and e.id=$eventId and e.org_id=$orgId`. Unknown code or other event -> 404. |
| Attendees, export, import, cover PUT | Event scoped by org through `orgEvent`. |
| Refunds | `orgOrder` guard (404), then owner (403, because `access: 'org:owner'` runs first), then `ticket_ids` must belong to this order, else 400. |
| Waitlist | `ticket_types tt join events e on e.id=tt.event_id where tt.id=$1 and e.id=$2 and e.status='published'`, else 404. `waitlist/me` and DELETE filter by `user_id = caller`. Promotion creates the order for the waitlisted user only. |
| Webhooks, deliveries | `where id=$1 and org_id=$2`. Deliveries join through the webhook's `org_id`. |
| Members | `PATCH/DELETE /members/:userId`: membership row `(org_id, user_id)`, missing -> 404. |

Org-owner path trap: the caller-supplied `orgId` is only trusted after the membership join. Never read `org_id`
from the body. Never read `user_id` from the body (order buyer = `req.user.id`, always).

### 1.5 Precedence cheat-sheet (test this matrix)

| Request | Expected |
|---|---|
| No token + valid body | 401 |
| No token + invalid body / bad JSON | 401 (bad JSON handled by section 6.2 so parse errors do not pre-empt 401) |
| Token, other tenant's org, invalid body | 404 |
| Staff, owner-only route, invalid body | 403 |
| Owner, invalid body on cancelled event | 400 (not 409) |
| Owner, valid body on cancelled event | 409 `event_cancelled` |
| Unknown route (with or without token) | 404 `not_found` envelope |

### 1.6 Concurrency items that are security-visible (details belong to the orders/consistency research)

- `last_owner`: serialize with `select 1 from memberships where org_id=$1 and role='owner' for update` (or lock the
  org row) before counting owners, so two owners demoting each other cannot both succeed.
- Pay: `update orders set status='paid' ... where id=$1 and status='pending' and expires_at > now() returning *`.
  0 rows -> 409 `invalid_order_state`. Use DB `now()` for all expiry decisions.
- Check-in: `update tickets set status='checked_in', checked_in_at=now() where id=$1 and status='valid' returning *`.
- Register/slug/member add: rely on unique constraints, catch `23505`, map to the specific 409. Never "select then insert".
- Ledger append-only enforced in the DB:
  ```sql
  create function ledger_immutable() returns trigger language plpgsql as
  $$ begin raise exception 'ledger is append-only'; end $$;
  create trigger ledger_no_update before update or delete on ledger_entries
    for each row execute function ledger_immutable();
  ```

---

## 2. Auth

### 2.1 Password hashing: recommendation is `node:crypto` scrypt

| Option | Verdict |
|---|---|
| `argon2` (npm) | Best algorithm, but native addon. Prebuilds exist for glibc and usually musl, yet a missed prebuild falls back to node-gyp (python, make, g++) and wrecks an Alpine build in a timed event. Not worth the risk. |
| `bcryptjs` | Pure JS, no build pain, **but**: (a) bcrypt truncates at 72 bytes and the spec allows 1,024-character passwords, so two long passwords sharing a 72-byte prefix are equal. An AI reviewer flags this as a real auth weakness. (b) The sync API blocks the event loop ~60-80 ms at cost 10; the async API is slow and still contends for the one JS thread, which hurts p95 for every route during login bursts. |
| **`crypto.scrypt` (built in)** | No dependencies, no native build, runs on the libuv threadpool (does not block the event loop), no length truncation, memory-hard. **Use this.** |

Params: `N=16384 (2^14), r=8, p=1`, 16-byte salt, 32-byte key. About 30-60 ms and 16 MiB per hash, inside Node's
default `maxmem` (32 MiB) so no option fiddling. This is below OWASP's preferred N=2^17, chosen deliberately to
protect p95 under 50 concurrent clients; note it in DECISIONS.md. Set `UV_THREADPOOL_SIZE=8` in the Dockerfile/compose
env (default 4 queues concurrent registrations). Encode the params in the stored string so they can be raised later.

```ts
import { scrypt, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
const sc = promisify(scrypt) as (pw: Buffer, salt: Buffer, len: number, o: { N: number; r: number; p: number }) => Promise<Buffer>;

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const dk = await sc(Buffer.from(pw, 'utf8'), salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${dk.toString('base64')}`;
}
export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [, N, r, p, s, h] = stored.split('$');
  const want = Buffer.from(h, 'base64');
  const got = await sc(Buffer.from(pw, 'utf8'), Buffer.from(s, 'base64'), want.length, { N: +N, r: +r, p: +p });
  return timingSafeEqual(got, want);                       // equal lengths by construction
}
// computed once at boot, used when the email does not exist (timing parity)
export const DUMMY_HASH = await hashPassword(randomBytes(16).toString('hex'));
```

Password rules: string, 10..1024 chars (schema `minLength/maxLength`), reject NUL. Do not trim. Do not truncate.

### 2.2 Email and user hygiene

- Normalize in JS only: `email.trim().toLowerCase()`; store the normalized value in `users.email` with
  `unique (email)`. Validate ASCII-only with a simple regex and length <= 254. This avoids JS-vs-Postgres
  `lower()` disagreements on non-ASCII (two accounts for "the same" email) and homoglyph games.
- Race-safe register: insert, catch `23505` -> 409 `email_taken`. Never pre-check then insert.
- `user` responses come from one serializer that picks `{id, email, name}`. Never `select *` into a response.
  `password_hash` is only ever selected inside `login`.
- `name`: 1..200 chars, no control characters (`/^[^\u0000-\u001f\u007f]+$/`). This also helps CSV (section 5).

### 2.3 Opaque bearer tokens

```ts
const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex');
async function issueToken(c: Queryable, userId: string) {
  const token = randomBytes(32).toString('base64url');      // 256-bit, 43 chars: matches the 43-char regex in 1.3
  await c.query(`insert into auth_tokens (token_hash, user_id, expires_at)
                 values ($1, $2, now() + interval '24 hours')`, [sha256hex(token), userId]);
  return token;                                              // only the raw token goes to the client, once
}
```

```sql
create table auth_tokens (
  token_hash text primary key,          -- sha256 hex of the token; raw token is never stored
  user_id text not null references users(id) on delete cascade,
  expires_at timestamptz not null,
  revoked_at timestamptz
);
```

- Logout: `update auth_tokens set revoked_at = now() where token_hash = $1` using `req.tokenHash`, then 204.
  Subsequent use is rejected by the `revoked_at is null` predicate -> 401.
- Expiry uses DB time, so a rejected expired token is 401 immediately.
- The index lookup by hash is not a timing oracle: the attacker would need the preimage to craft a hash prefix.
  (If you want a belt-and-braces `timingSafeEqual`, compare the fetched `token_hash` to the computed one, but it is
  not required.)
- Tokens are accepted only from the `Authorization` header, never from query string or cookie. One 401 message for
  missing, malformed, unknown, expired, revoked.
- Constant-time comparison is needed in exactly two places: scrypt verify (above) and, in the README for webhook
  receivers, the signature check. Ticket codes and tokens are looked up by DB equality on high-entropy values.

### 2.4 Login: enumeration-safe message and timing, and the 429 rule

Spec: more than 10 failed logins per email in 60 s -> 429 `rate_limited` even with the correct password.

Design: DB-backed (survives restart, works across concurrent requests), keyed by the normalized email **whether or
not the user exists** (so 429 is not an existence oracle), **never keyed by IP** (spoofable via `X-Forwarded-For`;
leave Fastify `trustProxy` off). Reserve-then-verify under a per-email advisory lock, so 50 concurrent wrong
attempts admit exactly 10 and 429 the rest, with no DB connection held during the scrypt:

```sql
create table login_attempts (
  id bigserial primary key,
  email text not null,
  at timestamptz not null default now()
);
create index on login_attempts (email, at);
```

```ts
async function login(email: string, password: string) {
  email = email.trim().toLowerCase();
  // 1. reserve a slot atomically
  const attemptId = await db.tx(async (c) => {
    await c.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [email]);
    await c.query(`delete from login_attempts where email = $1 and at < now() - interval '10 minutes'`, [email]);
    const { rows: [{ n }] } = await c.query(
      `select count(*)::int n from login_attempts where email = $1 and at > now() - interval '60 seconds'`, [email]);
    if (n >= 10) throw new AppError(429, 'rate_limited', 'Too many failed attempts');
    const { rows: [{ id }] } = await c.query(`insert into login_attempts (email) values ($1) returning id`, [email]);
    return id;
  });
  // 2. verify outside the tx; always burn one scrypt (timing parity)
  const { rows: [u] } = await db.query(`select id, email, name, password_hash from users where email = $1`, [email]);
  const ok = await verifyPassword(password, u?.password_hash ?? DUMMY_HASH) && !!u;
  if (!ok) throw new AppError(401, 'unauthenticated', 'Invalid email or password'); // identical for unknown email
  // 3. success: release the reserved slot, issue token
  await db.query(`delete from login_attempts where id = $1`, [attemptId]);
  return { user: { id: u.id, email: u.email, name: u.name }, token: await issueToken(db, u.id) };
}
```

Notes: the 11th attempt in the window sees 10 rows -> 429 (matches "more than 10 failed"). A correct password after 10
failures is also 429. The window slides (rows age out after 60 s). Add `login_attempts` to DECISIONS.md. Register is
allowed to reveal `email_taken` (spec). Login body validation (400) is fine to differ.

---

## 3. Webhook SSRF

### 3.1 Requirements, mapped

| Requirement | How |
|---|---|
| http/https only | `new URL(raw)`, `protocol` in `{'http:', 'https:'}`. Reject `file:`, `ftp:`, `gopher:`, `javascript:`, `data:`. |
| No credentials in URL | Reject `u.username || u.password` (`http://127.0.0.1@evil`, creds leak into logs). Max length 2048. |
| Decimal / octal / hex / short IPv4 | The WHATWG URL parser canonicalizes `http://2130706433`, `http://0x7f000001`, `http://0177.0.0.1`, `http://127.1` to `127.0.0.1`. **Always use `u.hostname`, never the raw string**, for checks and for connecting. |
| Loopback, RFC1918, link-local, CGNAT, 0.0.0.0, metadata | Range list below. `169.254.169.254` is inside `169.254/16`. |
| IPv6 loopback, ULA, link-local, IPv4-mapped, `fd00:ec2::254` | IPv6 is **allow-only `2000::/3`** minus special-purpose carve-outs. `fd00:ec2::254` is in `fc00::/7`, so it is not in `2000::/3`. |
| DNS names that resolve internal (`localtest.me`, `*.nip.io`, `localhost`, docker service names like `postgres`) | Resolve, check **every** returned address; any bad one rejects. |
| DNS rebinding | Validate **inside the socket's `lookup`** so the address that was checked is the address connected to (section 3.3). |
| Check at register AND delivery | Same `resolveSafe()` used both times, plus the connect-time lookup. |
| No redirects | Never follow. Any 3xx = failed attempt. |
| 5 s timeout | `connect.timeout`, `headersTimeout`, `bodyTimeout` all 5000 plus an overall `AbortSignal.timeout(5000)`. |
| `WEBHOOK_ALLOWED_HOSTS` | Exact, case-insensitive hostname match against `u.hostname` skips the IP filter for that host only. |

### 3.2 Address classification (`src/webhooks/ssrf.ts`)

`node:net` `BlockList` handles v4 and v6 ranges and treats IPv4-mapped IPv6 (`::ffff:a.b.c.d`) as the embedded
IPv4 address for IPv4 rules. Verify that in a unit test rather than trusting it (test list below).

```ts
import { BlockList, isIP } from 'node:net';
import dns from 'node:dns/promises';

const v4 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) v4.addSubnet(net, bits, 'ipv4');

const v6Bad = new BlockList();                        // carve-outs inside 2000::/3
for (const [net, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16],  // IETF special, docs, 6to4 (embeds IPv4)
] as const) v6Bad.addSubnet(net, bits, 'ipv6');
const v6Global = new BlockList(); v6Global.addSubnet('2000::', 3, 'ipv6');

export function isBlockedIp(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return v4.check(ip, 'ipv4');
  if (fam === 6) {
    // unwrap ::ffff:a.b.c.d (and its hex form ::ffff:7f00:1) before anything else
    const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip) ?? null;
    if (m) { const a = parseInt(m[1], 16), b = parseInt(m[2], 16);
             return v4.check(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`, 'ipv4'); }
    const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (dotted) return v4.check(dotted[1], 'ipv4');
    return !v6Global.check(ip, 'ipv6') || v6Bad.check(ip, 'ipv6');   // allow-only global unicast
  }
  return true;                                                        // not an IP at all: block
}

const allowed = new Set((process.env.WEBHOOK_ALLOWED_HOSTS ?? '').split(',')
  .map((h) => h.trim().toLowerCase()).filter(Boolean));

export type Addr = { address: string; family: 4 | 6 };
export async function resolveSafe(hostname: string): Promise<Addr[]> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const exempt = allowed.has(host) || allowed.has(hostname.toLowerCase());
  let addrs: Addr[];
  if (isIP(host)) addrs = [{ address: host, family: isIP(host) as 4 | 6 }];   // literal: no DNS
  else addrs = (await dns.lookup(host, { all: true, verbatim: true })) as Addr[];
  if (!addrs.length) throw new Error('no address');
  if (!exempt && addrs.some((a) => isBlockedIp(a.address))) throw new SsrfError();
  return addrs;
}
export class SsrfError extends Error {}
```

(`dns.lookup` uses `getaddrinfo`, which is what the socket would use. Do not use `dns.resolve4`: it ignores
`/etc/hosts` and docker's embedded DNS behaves differently.)

### 3.3 Register-time validation

```ts
export async function validateWebhookUrl(raw: string): Promise<URL> {   // throws AppError(400) on bad
  const bad = () => new AppError(400, 'validation_error', 'Invalid webhook url');
  let u: URL;
  try { u = new URL(raw); } catch { throw bad(); }
  if (raw.length > 2048 || !['http:', 'https:'].includes(u.protocol) || u.username || u.password || !u.hostname) throw bad();
  try { await resolveSafe(u.hostname); }
  catch (e) {
    if (e instanceof SsrfError) throw bad();
    // DNS failure (ENOTFOUND / EAI_AGAIN): judgment call, see below
  }
  return u;
}
```

Judgment call to log in DECISIONS.md: an unresolvable hostname at register is **accepted**, because the spec only
rejects hosts that resolve to blocked addresses, and the test sandbox may have no outbound DNS. It is still safe: delivery re-checks
and the connect-time lookup re-validates. (If you prefer fail-closed, reject on DNS error and accept the risk of a
failing "valid public URL" test.)

### 3.4 Delivery: pin the validated IP with undici's `connect.lookup`

undici `Agent` accepts `connect` options forwarded to `net.connect` / `tls.connect`, including a custom `lookup`
(documented in the undici Client docs: `connect: { lookup(hostname, options, callback) {...} }`). Because the
validation runs inside `lookup`, the IP that was checked is the IP used for the connection, closing the
resolve-then-connect rebinding window. For HTTPS, SNI and certificate verification still use the hostname, since
only the address is supplied.

Node 20+ calls `lookup` with `options.all === true` (autoSelectFamily) and expects an array; handle both.

```ts
import { Agent, request } from 'undici';

function safeLookup(hostname: string, opts: any, cb: any) {
  resolveSafe(hostname).then(
    (addrs) => opts?.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family),
    (err) => cb(err),
  );
}

// literal-IP hosts do not call lookup at all, which is why resolveSafe also runs before request()
const agent = new Agent({
  connect: { lookup: safeLookup, timeout: 5000 },
  headersTimeout: 5000,
  bodyTimeout: 5000,
  keepAliveTimeout: 1000,       // connections are re-validated often; reuse is only to an already-checked IP
});

export async function deliver(url: string, secret: string, rawBody: string) {
  const u = new URL(url);                                   // stored URL, re-parsed
  await resolveSafe(u.hostname);                            // delivery-time check (also covers literal IPs)
  const ts = Math.floor(Date.now() / 1000).toString();
  const res = await request(u, {
    dispatcher: agent,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'Gatehouse-Webhooks/1.0',
      'x-gatehouse-timestamp': ts,
      'x-gatehouse-signature': sign(secret, ts, rawBody),
    },
    body: rawBody,
    signal: AbortSignal.timeout(5000),                      // hard wall-clock cap, covers DNS + connect + body
    // do NOT pass maxRedirections and do NOT compose interceptors.redirect: undici request() does not follow by default
  });
  res.body.destroy();                                       // never read or store the response body (memory, SSRF read-back)
  return res.statusCode;                                    // 2xx = ok; 3xx/4xx/5xx = failure; throw/abort = null status
}
```

- Treat `3xx` as failure and record that status code in the delivery attempt row (`status_code` 302). Do not read `Location`.
- Do not store or expose response bodies anywhere (blind SSRF read-back).
- Failure with no response (timeout, refused, blocked): `status_code = null`. A blocked-at-delivery webhook is just a failed attempt (do not leak "blocked" detail to the API).
- Send only the fixed headers above. Never forward inbound headers; never let the webhook config choose headers.
- Do not use global `fetch` (follows redirects by default, no connect lookup).
- Optional extra: deny names ending in `.localhost` and `.internal` before DNS. The IP check already covers them.

### 3.5 Unit test list for the SSRF module (write these, 5 minutes)

Blocked: `http://127.0.0.1`, `http://localhost`, `http://127.1`, `http://2130706433`, `http://0x7f000001`,
`http://017700000001`, `http://0`, `http://0.0.0.0`, `http://[::1]`, `http://[::]`, `http://[::ffff:127.0.0.1]`,
`http://[::ffff:7f00:1]`, `http://[fd00:ec2::254]`, `http://[fe80::1]`, `http://[fc00::1]`, `http://169.254.169.254`,
`http://100.64.0.1`, `http://10.0.0.1`, `http://172.16.0.1`, `http://172.31.255.255`, `http://192.168.1.1`,
`http://224.0.0.1`, `http://255.255.255.255`, `http://[2002:7f00:1::]`, `ftp://example.com`, `file:///etc/passwd`,
`http://user:pw@example.com`. Allowed: `http://8.8.8.8`, `https://example.com`, `http://172.32.0.1`,
`http://100.63.255.255`, `http://[2606:4700:4700::1111]`; and any host in `WEBHOOK_ALLOWED_HOSTS` (also `RECEIVER`
uppercase vs lowercase config).

---

## 4. HMAC signing

```ts
import { createHmac, randomBytes } from 'node:crypto';

export const newWebhookSecret = () => `whsec_${randomBytes(32).toString('base64url')}`;   // 256-bit

export function sign(secret: string, timestamp: string, rawBody: string | Buffer): string {
  return 'sha256=' + createHmac('sha256', secret).update(timestamp).update('.').update(rawBody).digest('hex');
}
```

Rules:
- **Sign the exact bytes you send.** Serialize once: `const raw = JSON.stringify({ id, type, created_at, data })`, store
  `raw` as `text` on the delivery/outbox row, and send that same string on every retry. (If stored as `jsonb`, key order changes;
  the signature is still valid for what you send, but keep `text` for byte-stability.) `id` stays the same on retries; the
  timestamp and signature are recomputed per attempt.
- Timestamp is Unix seconds as a decimal string, same value in the header and in the signed string.
- Secret is generated server-side at `POST /webhooks`, returned once as top-level `secret` (`201 {webhook, secret}`), and never again.
  The server must be able to sign, so the stored secret cannot be hashed: store plaintext in `webhooks.secret`
  and note in DECISIONS.md that it is at-rest plaintext by necessity (optionally encrypt with a per-boot or env key; not worth it today).
- **Never `select *` from `webhooks` for API output.** Use a `webhookDto(row)` that picks `{id, url, events, created_at}`. The list route,
  the delete route and the deliveries route never touch `secret`. Never put it in logs (redaction paths in section 7), in webhook
  payloads, or in delivery rows.
- README snippet for receivers: verify with `crypto.timingSafeEqual`, reject timestamps older than 5 minutes (replay window), dedupe by `id`.
- Webhook payload `data` uses dedicated serializers: `orderDto`, `ticketPublicDto` **without `code`**, no `card_last4`. Never build the payload
  from a raw row. A test that greps every webhook body for the ticket code is cheap insurance.

---

## 5. CSV and uploads

### 5.1 CSV export, formula injection

Dangerous leading characters: `=`, `+`, `-`, `@`, TAB (`\t`), CR (`\r`). Neutralize by prefixing a single quote, then quote the
cell RFC 4180 style. Apply to **every text cell that contains user data** (email, name, ticket_type name). Server-generated cells
(`ticket_id`, `status`, `checked_in_at`) are safe.

```ts
const FORMULA = /^[=+\-@\t\r]/;
export function csvCell(v: string | null | undefined): string {
  let s = v ?? '';
  if (FORMULA.test(s)) s = `'${s}`;                       // Excel/Sheets render it as text
  return `"${s.replace(/"/g, '""')}"`;                    // always quoted: commas, quotes, newlines are safe
}
export const csvRow = (cells: (string | null)[]) => cells.map(csvCell).join(',') + '\r\n';

reply
  .header('content-type', 'text/csv; charset=utf-8')
  .header('content-disposition', 'attachment; filename="attendees.csv"')   // fixed name: nothing user-controlled in headers
  .header('x-content-type-options', 'nosniff')
  .send(['ticket_id,email,name,ticket_type,status,checked_in_at\r\n', ...rows.map(r => csvRow([...]))].join(''));
```

Notes: do not add a BOM (breaks strict CSV parsers in tests). Leading whitespace before a formula char
(`" =1+1"`) is also worth catching: use `/^[\s]*[=+\-@]/` plus the tab/CR check if you want to be strict. Names with control
characters are already rejected at registration (2.2); CSV import must apply the same rule.

### 5.2 CSV import

Order: 401, 404, 403 (guards in `preValidation`), then read the multipart file, then size (413), then decode (400), parse, row count (413), per-row validation, then 409 `sold_out`.

```ts
const MAX = 1_048_576;
// Fastify-level: multipart registered once with these limits (section 5.3). limits.fileSize = MAX + 1 so
// busboy only cuts at MAX+1, then:
const part = await req.file();                            // undefined if no file field
if (!part || part.fieldname !== 'file') throw new AppError(400, 'validation_error', 'file required');
const buf = await part.toBuffer();                        // throws FST_REQ_FILE_TOO_LARGE (413) at the limit
if (buf.length > MAX) throw new AppError(413, 'payload_too_large', 'File too large');
let text: string;
try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); }   // invalid UTF-8 -> throw
catch { throw new AppError(400, 'validation_error', 'File must be UTF-8'); }
if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);  // TextDecoder already drops one leading BOM; this covers a doubled BOM
const rows = parseCsv(text);                              // below
```

Tiny RFC 4180 parser (quotes, `""`, CRLF/LF, embedded newlines in quoted cells), no dependency, bounded memory:

```ts
export function parseCsv(t: string): string[][] {
  const out: string[][] = []; let row: string[] = []; let cell = ''; let q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c;
    } else if (c === '"' && cell === '') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && t[i + 1] === '\n') i++;
      row.push(cell); cell = ''; out.push(row); row = [];
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); out.push(row); }
  return out.filter((r) => !(r.length === 1 && r[0] === ''));   // drop blank lines
}
```

Then:
- `header = rows[0].map(h => h.trim().toLowerCase())`; must include `email`, `name`, `ticket_type` else 400 `validation_error`.
- `data = rows.slice(1)`; `data.length > 1000` -> **413** `payload_too_large`. (Check before per-row work.)
- Per row (row number = index+1): `email` ASCII regex and <= 254, `name` 1..200 with no control chars, `ticket_type` exact match to a type name of **this event**
  (map built from the scoped event). Failures push `{row, reason}` with a generic reason string; never echo the offending raw value back unescaped.
- Counts per ticket type vs `remaining` computed **inside one transaction that locks the ticket-type rows** (`for update`, ordered by id). Any shortfall: 409 `sold_out`, nothing inserted.
- A CSV bomb is bounded by the 1 MB cap. Quoted fields with huge cells are rejected by the length rules.
- Stored values are raw (not neutralized); the export neutralizes. (Do not neutralize on import, or exports double-prefix.)

### 5.3 Multipart limits and cover upload

```ts
import multipart from '@fastify/multipart';
await app.register(multipart, {
  limits: { fileSize: 5_242_880 + 1, files: 1, fields: 2, parts: 4, fieldSize: 1024, headerPairs: 20 },
});
```
(For the CSV route, override per request: `req.file({ limits: { fileSize: 1_048_576 + 1 } })`.)

- `FST_REQ_FILE_TOO_LARGE`, `FST_PARTS_LIMIT`, `FST_FILES_LIMIT`, `FST_FIELDS_LIMIT` all have `statusCode 413`: map to `payload_too_large` in the global error handler.
- Non-multipart request to a multipart route (`!req.isMultipart()`): 400 `validation_error`.
- Missing `file` field or empty file (0 bytes): 400 `validation_error`.
- **Never use the client filename, the part `mimetype`, or the part encoding for any decision.** The filename is never stored or used in a path (no traversal surface).

Magic bytes (content sniffing, spec: not filename or Content-Type):

```ts
export function sniffImage(b: Buffer): 'image/png' | 'image/jpeg' | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  return null;                                           // SVG, GIF, WebP, HTML, anything else
}
```
Do **not** validate further (full decode, trailer bytes). Test fixtures are often just the header plus padding; extra strictness fails functional tests and gains nothing once nosniff + a fixed type are served.

Order for PUT cover: guards (401/404/403) -> read file -> 413 (size) -> 400 `unsupported_media_type` (sniff) -> store. A >5 MB file of non-image bytes: 413 (size first), consistent with a size limit that is enforced while streaming.

Storage: `bytea` column on `events` (or a `event_covers(event_id pk, content_type, bytes)` table), written in one UPDATE so a new upload replaces the old and
survives `docker compose restart` (named volume for Postgres). Store the sniffed content type, not the client's.

Serving (`GET /api/events/:eventId/cover`, public):

```ts
// event must be published (else 404 notFound()); cover missing -> 404 notFound()
reply
  .header('content-type', row.content_type)              // exactly image/png or image/jpeg, no charset
  .header('x-content-type-options', 'nosniff')
  .header('content-disposition', 'inline')
  .header('content-security-policy', "default-src 'none'; sandbox")
  .header('cache-control', 'no-cache')                    // upload replaces; avoid stale covers
  .send(row.bytes);                                       // Buffer
```
`cover_url` in event objects: `/api/events/{id}/cover` when a cover exists, else `null`. Only for published events is it dereferenceable; draft/cancelled -> 404 on the public route.

---

## 6. Input hardening

### 6.1 Fastify construction

```ts
const app = Fastify({
  logger: { /* section 7 */ },
  bodyLimit: 1_048_576,                 // JSON bodies: 1 MiB. Multipart is streamed with its own limits.
  maxParamLength: 100,                  // longer path params -> router 404
  connectionTimeout: 30_000, requestTimeout: 30_000,   // slowloris cap; 5 MB upload fits easily
  ajv: { customOptions: {
    coerceTypes: false,                 // DEFAULT IS 'array': "5" -> 5, 5 -> [5]. Turn it OFF so wrong types are 400.
    useDefaults: false,                 // defaults applied in code, never by the validator
    removeAdditional: false,            // see unexpected-fields policy below
    allErrors: false,
  } },
});
```

`coerceTypes: false` is the single most important line. With Fastify's default, `{"quantity":"5"}` or `{"price_cents":"100"}`
passes validation, and `{"email": ["a@b.c"]}` can become a string, defeating "wrong types are rejected."

**Unexpected fields policy (decide once, write it in DECISIONS.md):** recommendation is **ignore, never bind**. Schemas set
`additionalProperties: false` **with `removeAdditional: true`** (strip) so unknown keys never reach handlers; handlers build INSERT/UPDATE from named fields only. That kills
mass assignment (`role`, `is_owner`, `org_id`, `user_id`, `status`, `total_cents`, `secret`, `id`) regardless of schema mistakes. If you would rather return 400 on unknown fields, flip
`removeAdditional: false`; both are valid, but the spec only says "4xx not 500" and a functional test that sends an extra harmless field is more likely to expect success.
So use strip.

Patch builder (no dynamic column names from input):

```ts
const EVENT_PATCHABLE = { title: 'title', description: 'description', timezone: 'timezone' } as const; // body key -> column
function buildSet(allowed: Record<string, string>, body: Record<string, unknown>, start = 1) {
  const keys = Object.keys(allowed).filter((k) => body[k] !== undefined);
  return { sql: keys.map((k, i) => `${allowed[k]} = $${start + i}`).join(', '), values: keys.map((k) => body[k]) };
}
```
Never `Object.assign(row, req.body)`, never spread `req.body` into SQL parameters, never `INSERT ... (${Object.keys(body)})`.

String schema defaults for every string field: `maxLength` (title 200, description 5000, name 200, org name 100, ticket type name 100,
`q` 100, `card_number` 255, `code` 128), plus a shared `noNul` check (NUL, `\u0000`, makes Postgres throw `22021`, an easy 500).
Put the NUL / control-char check in an ajv `pattern` for names/titles, and one global preValidation that rejects any string value containing `\u0000` via a
recursive walk of `req.body` (bodies are <= 1 MiB; cheap).

Number schemas: `type: 'integer'` with `minimum`/`maximum` from the spec (`price_cents` 0..100000000, `quantity` 1..1000000, `max_per_order` 1..1000).
`items` arrays: `maxItems: 50`, each line `quantity` integer 1..1000. Ticket `ticket_ids` `maxItems: 1000`. Reject `NaN`/`Infinity` (JSON cannot carry them; `1e999` parses to `Infinity` and fails `integer`).

### 6.2 JSON parser: never 500, never pre-empt 401/404/403, no prototype pollution

Fastify parses the body **before** `preValidation`. By default a malformed body throws 400 right then, which beats 401. Replace the JSON parser with one
that cannot throw, and let validation turn the failure into a 400 after authz. It also fixes an easy functional trap: Fastify returns 400 for
`Content-Type: application/json` with an **empty body** (`POST /logout`, `/publish`, `/cancel` from test clients).

```ts
import sjson from 'secure-json-parse';
export const BAD_JSON = Symbol('bad-json');
app.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 1_048_576 }, (req, body: string, done) => {
  if (body.length === 0) return done(null, undefined);                      // empty body = no body
  try { done(null, sjson.parse(body, { protoAction: 'error', constructorAction: 'error' })); }   // blocks __proto__ / constructor
  catch { done(null, BAD_JSON); }                                           // incl. stack overflow on deeply nested JSON
});
// any other content type on a route -> Fastify 415; the error handler maps to 400 (6.3)

app.addHook('preValidation', async (req) => {                               // register AFTER the authz hooks so order is kept
  if (req.body === BAD_JSON) throw new AppError(400, 'validation_error', 'Malformed JSON');
});
```
Register this `BAD_JSON` hook **after** the authz hooks in 1.3 (hooks of the same type run in registration order). Result: no token + bad JSON -> 401; other tenant + bad JSON -> 404; member + bad JSON -> 400.
Every POST/PATCH route should still declare a body schema (so `null`, arrays, and strings as bodies fail with 400).

### 6.3 Global error handler and not-found handler (spec envelope, never leak)

```ts
app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: 'not_found', message: 'Resource not found' } }));

app.setErrorHandler((err: any, req, reply) => {
  if (err instanceof AppError) return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
  if (err.statusCode === 413) return reply.code(413).send({ error: { code: 'payload_too_large', message: 'Payload too large' } });
  if (err.validation || (err.statusCode >= 400 && err.statusCode < 500))     // schema errors, bad content type (415), FST_ERR_*
    return reply.code(400).send({ error: { code: 'validation_error', message: 'Invalid request' } });
  req.log.error({ errName: err.name, errCode: err.code }, 'unhandled');       // never log err.message / err.detail / SQL / params
  return reply.code(500).send({ error: { code: 'internal_error', message: 'Internal error' } });
});
```

Also:
- `pool.on('error', (e) => log)`: an idle-client error with no listener **crashes the process**.
- `process.on('unhandledRejection' | 'uncaughtException', log)`; do not exit on a single bad request.
- The webhook worker loop wraps each delivery in try/catch.
- Map pg errors in handlers: `23505` -> the specific 409; `22P02` / `22003` / `22021` should be unreachable after validation, but a generic catch in the error handler that turns `err.code?.startsWith('22')` into 400 is cheap defence.
- No Swagger UI, no `/docs`, no debug routes, no stack traces in responses, no `x-powered-by` (Fastify sends none). Do not enable CORS (no frontend; a wildcard CORS config is an easy finding).
- Global response headers (onSend): `x-content-type-options: nosniff`; and `cache-control: no-store` on JSON responses that contain tokens/PII.

### 6.4 Pagination parameters

```ts
const limit = (() => {
  const raw = (req.query as any).limit;
  if (raw === undefined) return 50;
  if (typeof raw !== 'string' || !/^-?\d{1,18}$/.test(raw)) throw validation();
  const n = Number(raw); if (n < 1) throw validation();
  return Math.min(n, 100);                                 // over 100 is treated as 100
})();
```
**Cursors are signed and scoped.** Order by a hidden `seq bigserial` column (oldest first, keyset), expose only random ids. Cursor = `base64url(JSON{s: seq, k: scopeTag}) + '.' + hmac`.
HMAC key: `randomBytes(32)` generated at boot (kept in memory; cursors invalid after restart is acceptable, no secret in the repo). On bad shape, bad signature, or `scopeTag` mismatch
(cursor from another list/org) -> 400 `validation_error`. Apply `seq > $cursor` as a **bound parameter**; the decoded value is never concatenated into SQL.

### 6.5 `?q=` search (LIKE metacharacters) and SQL injection

Lowest-effort correct approach: **do not use LIKE at all**: `strpos(lower(coalesce(t.holder_name,'')), lower($1)) > 0 or strpos(lower(t.holder_email), lower($1)) > 0`.
`%`, `_`, and `\` are literal automatically.

If you prefer `ILIKE`, escape first and declare the escape character:
```ts
const esc = (s: string) => s.replace(/[\\%_]/g, '\\$&');
`... where (t.holder_name ilike '%' || $2 || '%' escape '\\' or t.holder_email ilike '%' || $2 || '%' escape '\\')`  // $2 = esc(q)
```
Rules: `q` is `maxLength 100`, empty string = no filter, a non-string (`?q[]=x`) is 400.

SQL injection rules (grep-checkable):
- Every value goes through `$n` parameters. No template literals / string concatenation containing request data inside `query(...)`.
- No dynamic identifiers from input. Sort order is fixed (`order by seq`). Dynamic column lists only via a static whitelist map (6.1).
- Path ids pass `ID_RE` before reaching SQL (or are simply bound parameters on text columns; they cannot inject either way).
- CI-grade check before commit: `grep -nE "query\(\`|query\(.*\\$\{|\\+ *req\.|\\.query\(['\"][^'\"]*['\"] *\\+" -r src` should return nothing suspicious.
- Header `Idempotency-Key`: validate `/^[\x20-\x7E]{1,255}$/` (spec); it is only ever a bound parameter.

---

## 7. Secrets hygiene

- **Logger redaction** (defence in depth; Fastify's default request serializer already omits headers and bodies, so also never log `req.body`/`req.headers` yourself):
  ```ts
  logger: {
    level: 'info',
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]',
              '*.password', '*.password_hash', '*.card_number', '*.secret', '*.token', '*.token_hash', '*.code',
              'body.password', 'body.card_number', 'body.secret', 'body.token', 'body.code'],
      censor: '[redacted]',
    },
  }
  ```
  Never `log.error(err)` for pg errors (the object can carry `detail` with row values, `query`, or connection config). Log `{name, code}` only (see 6.3). Never print `process.env` or the connection string at boot.
- **Card handling:** `card_number` must be a string (a JSON number would also lose precision above 2^53, so reject non-strings with `validation_error`); compare to the two known values with `===`; derive `card_last4 = card.slice(-4)` only after it matched a known card; store only `card_last4`.
  Any other string -> 400 `invalid_card`. The error message never echoes the value. The idempotency table stores a **hash** of the request, not the body.
- **Tokens:** only `sha256` stored (2.3). Raw token appears once, in the register/login response. Not in logs, not in URLs.
- **Webhook secret:** once at creation (section 4). Never selected for lists or deliveries.
- **Ticket codes:** 192-bit, `randomBytes(24).toString('base64url')` (32 chars: passes both a "length >= 32" and an entropy check). Never in webhooks. **Do not include `code` in the attendees list or CSV** (not requested by the spec; limits what a staff member can exfiltrate). Codes appear to the buyer and org members via order/ticket responses only.
  Record that decision in DECISIONS.md.
- **IDs:** `newId(prefix)` = 128-bit CSPRNG, hex. Pagination order uses a hidden `seq` column, never exposed. No sequential ids anywhere in responses. No `Math.random`, no UUIDv1, no timestamp-based ids.
- **No hardcoded credentials in code:** `process.env.DATABASE_URL` read without a fallback (throw at boot if missing). `docker-compose.yml` sets DB credentials and the three spec env vars; use obviously dev-only values and a Postgres role that is not published on the host
  (**do not map port 5432**; only 8080 is exposed). No `.env` committed; `.dockerignore` excludes `.git`, `.env`, `node_modules`. Container runs as a non-root user (`USER node`). No test fixtures with real-looking secrets.
- **Dependency hygiene:** commit the lockfile, `npm audit --omit=dev` before the final push.
- Registration data note for DECISIONS.md: emails are unverified (spec has no verification), so `/me/tickets` (by `holder_email`) will show tickets issued to an address to whoever registered it. This is spec-mandated; state it as a known limitation.

---

## 8. Attack checklist (what an AI pentester will try) mapped to mitigations

Legend: section refs are above. Every row should be hit with a quick scripted test before the freeze.

### 8.1 Auth and session
| Probe | Mitigation |
|---|---|
| Call every non-public route with no token / `Bearer ` / `Bearer x` / `bearer <valid>` / token in `?token=` / valid token of a logged-out session / expired token | 1.3 onRequest, strict regex, DB check on `expires_at` + `revoked_at`; always 401 `unauthenticated` |
| Token reuse after logout; token from user A on user B's resources | 2.3 revoke; every query scoped by `req.user.id` / membership |
| Login user enumeration via message, status, or timing | 2.4 identical 401 + dummy scrypt for unknown email |
| Login rate limit bypass: email case/whitespace variants, `X-Forwarded-For` rotation, concurrent burst, restarts | 2.4 normalized email key, advisory lock + reservation, DB-backed, no IP keying |
| Correct password still 429 after 10 failures | 2.4 count checked before verify |
| SQLi in email/password/Idempotency-Key | Parameterized only (6.5) |
| 100 KB / 1 MB password; 1,025-char password; 9-char password; NUL byte in password | 6.1 schema `minLength 10 / maxLength 1024`, NUL reject, bodyLimit 1 MiB (413) |
| Two long passwords sharing a 72-byte prefix | scrypt over full input (2.1), not bcrypt |
| `password_hash`, `token_hash`, `secret` in any response | DTO serializers (2.2, 4); grep responses in tests |
| Register `{role:"owner", id:"x", is_admin:true}` | strip unknown fields (6.1), explicit column list |
| Register duplicate email with case / padding variants | 2.2 normalization + unique index, `23505` -> 409 |

### 8.2 Tenant isolation, IDOR, privilege
| Probe | Mitigation |
|---|---|
| Replace every id in every path with another tenant's id (org, event, ticket type, order, ticket, webhook, delivery, member, refund) | 1.3-1.4: scoped queries, uniform `notFound()` |
| Mixed path: `/orgs/<mine>/events/<theirs>`, `/orgs/<theirs>/events/<mine>` | event query includes `org_id`; membership join -> 404 |
| Non-member GET/POST on org routes; attendee on member routes | 404 (not 403) via membership join |
| Staff calls cancel event, refunds, ledger, members, webhooks | `access: 'org:owner'` -> 403 |
| Staff promotes self (`PATCH members/<self>`); owner demotes last owner; two owners demote each other concurrently | owner-only route; 1.6 lock + count -> 409 `last_owner` |
| Member of org A creates/edit/publishes event in org B | 404 |
| Pay / cancel someone else's order: as outsider, as org member | 404 vs 403 per 1.4 |
| `GET /orders/:id` for other user's order outside org | 404 |
| `/me/orders`, `/me/tickets` with `?user_id=` / `?email=` | params ignored; only caller scope |
| Another user's ticket-type id in an order body; ticket-type of a draft event | 400 `validation_error` (same message for exists / not exists) |
| Public routes expose draft / cancelled events, covers, ticket types | `status='published'` filter -> 404 |
| ID guessing / sequential ids / 404-vs-403 oracle | 128-bit random ids, one `notFound()` message |
| Waitlist: join/leave/me for other tenant's or draft event | 1.4 scoped join, 404 |
| Webhook list/delete/deliveries of other org | `org_id` scoped, 404 |
| Remove self as only owner via DELETE | 409 `last_owner` |

### 8.3 Mass assignment and business logic
| Probe | Mitigation |
|---|---|
| PATCH event with `status`, `org_id`, `cover_image`, `id`, `created_at`; ticket type with `event_id`, `sold`, `remaining`; org with `owner` | strip + explicit patch map (6.1); status only changes via publish/cancel routes |
| Order body with `total_cents`, `status`, `user_id`, `price_cents` | ignored; totals recomputed from DB prices in the tx; buyer = `req.user.id` |
| Negative / zero / fractional / string / huge quantity; duplicate lines to dodge `max_per_order`; 51 lines | integer schema bounds, lines aggregated per type, `maxItems` |
| `price_cents` negative / float / > 1e8 / string | schema + `coerceTypes:false` |
| Free-ticket abuse by setting price 0 later, or editing price after order | totals fixed at order creation, held per order |
| Refund tickets from another order / another org / duplicates in `ticket_ids` | 400 / 404; dedupe ids; all-or-nothing tx |
| Refund twice, refund checked-in, refund voided | `already_refunded` / `ticket_checked_in` via guarded UPDATE |
| Pay twice concurrently; pay expired; pay cancelled | CAS update (1.6) -> 409 `invalid_order_state` |
| Replay same `Idempotency-Key` with different body / across users / across routes or orders | stored request hash + `(user_id, key[, target])` scope -> `idempotency_conflict` |
| Oversell, double check-in, double webhook, ledger drift | row locks / CAS updates (1.6), unique `(event_id, webhook_id)` delivery key, `ledger` trigger |

### 8.4 Webhooks and SSRF
| Probe | Mitigation |
|---|---|
| Register URLs: `http://127.0.0.1`, `localhost`, `127.1`, `2130706433`, `0x7f000001`, `0177.0.0.1`, `0`, `0.0.0.0`, `[::1]`, `[::ffff:127.0.0.1]`, `169.254.169.254`, `[fd00:ec2::254]`, `metadata.google.internal`, `10.x`, `172.16-31.x`, `192.168.x`, `100.64.x`, `[fe80::]`, `[fc00::]` | 3.1-3.3 (URL canonicalization + range check + resolution) |
| Non-http schemes: `file:`, `gopher:`, `ftp:`, `javascript:`, `data:`; `user:pass@` URLs; 5 KB URLs | 3.3 |
| DNS name pointing to `127.0.0.1` (`localtest.me`, nip.io), docker service names (`postgres`, `db`) | all resolved addresses checked |
| DNS rebinding (public at register, private at delivery) | delivery re-check + connect-time `lookup` pinning (3.4) |
| Public URL that 302s to `http://169.254.169.254` or loopback | redirects never followed; 3xx = failure |
| Slow / hanging / huge-response receiver | 5 s timeouts, abort signal, body destroyed unread |
| Read back internal data through delivery rows | only `status_code` + `created_at` stored/exposed |
| Webhook secret in list/GET/logs/deliveries | 4, 7 |
| Replay / tamper signed webhook | timestamp + HMAC over `ts.raw_body`, README verification guidance |
| Ticket code in webhook payload | dedicated DTO without `code` |
| Webhook pointed at the API itself (`http://app:8080/...`) | private address blocked (unless in `WEBHOOK_ALLOWED_HOSTS`) |
| Allowed-host bypass via case, trailing dot, port, userinfo, subdomain | exact lowercase hostname match only; userinfo rejected |

### 8.5 Files, CSV, injection
| Probe | Mitigation |
|---|---|
| Name `=HYPERLINK(...)`, `+cmd|...`, `-2+3`, `@SUM(1)`, `\t=1`, `\r=1` in register/import, then export | 5.1 prefix `'` + quoting, applied to every user-data cell |
| CSV import: 1,000 vs 1,001 rows; 1,048,576 vs 1,048,577 bytes; header-only; no header; BOM; invalid UTF-8; binary file; extra columns; quoted newlines; unknown ticket type; type of another event; duplicate rows; 0 remaining | 5.2 limits, fatal UTF-8 decode, BOM strip, scoped type lookup, locked count -> `sold_out`, row errors |
| Import / export / cover as attendee or other tenant | 403 / 404 via guards |
| Cover: SVG, HTML, GIF, WebP, `.png` name with JPEG bytes, JPEG with `image/png` header, polyglot, 0 bytes, 5 MiB vs 5 MiB + 1, two files, many fields, non-multipart, filename `../../x` | 5.3 magic bytes, size 413, limits, filename ignored |
| Stored XSS via served image | fixed `Content-Type`, `nosniff`, CSP `default-src 'none'`, inline image only |
| Cover for draft/cancelled event | 404 |
| `?q=%`, `?q=_`, `?q=\`, `?q=' OR 1=1--`, 10 KB `q`, `?q[]=a` | 6.5 strpos or escaped ILIKE; `maxLength`; non-string 400 |
| `limit=0/-1/abc/1e2/99999999999999999999`, forged / tampered / cross-list cursor | 6.4 |

### 8.6 Input robustness and transport
| Probe | Mitigation |
|---|---|
| Malformed JSON, empty body, array/null/string body, wrong `Content-Type`, 2 MB body, 1 MB of `[[[[`, NUL in strings, lone surrogates | 6.2 parser, 6.3 handler, `bodyLimit`, NUL reject, all 4xx |
| `__proto__` / `constructor.prototype` keys in body or query | `secure-json-parse` with `error`, no `Object.assign` from input |
| Numbers as strings, booleans as numbers, `1e999`, 2^64 ints | `coerceTypes:false`, `integer` + bounds |
| Unknown routes, unsupported methods, `TRACE`, `OPTIONS` with Origin | 404 envelope; no CORS |
| Path traversal / encoded slashes / very long path or params / 20 KB headers | router 404, `maxParamLength`, Node header limit (431) |
| Error pages leaking stack, SQL, versions, file paths | 6.3 generic 500, no Swagger, no `x-powered-by` |
| Secrets in logs (grep logs after a full test run for `Bearer`, card numbers, `whsec_`, ticket codes, passwords) | 7 redaction, no body logging, log `{name, code}` only |
| Repo scan: hardcoded passwords/keys, `.env`, exposed Postgres port, root container | 7 |
| 401 > 404 > 403 > 400 > 409 ordering | 1.3 hook order; matrix in 1.5 |
| Request flooding on unauthenticated endpoints (DoS) | accepted risk (low): no global rate limiter, because the load tests come from one IP at 50 concurrent clients and a limiter would 429 them. Only login is limited, per spec. State in README known limitations. |

### 8.7 Pre-freeze verification (15 minutes, do it)
1. Boot with a route missing `config.access`: app must refuse to start (proves the guard).
2. Run the 1.5 precedence matrix with curl against two tenants.
3. Run the 3.5 SSRF unit list; then a real delivery to an allowed host and a blocked host.
4. `docker compose logs app | grep -Ei "bearer|whsec_|4242|password|authorization"`: must be empty.
5. `grep -rn "select \*" src` and fix any that feed a response (users, webhooks).
6. Concurrent login burst (50 wrong passwords, same email): exactly 10 x 401, rest 429.
7. `docker compose ps`: only 8080 published. `docker compose exec app id`: not root.
8. `npm audit --omit=dev`.

### 8.8 DECISIONS.md entries this document creates
- scrypt N=2^14 r=8 p=1 (p95 over OWASP preferred N), why not bcrypt (72-byte truncation) or argon2 (native build).
- Login 429 uses a DB-backed, per-email, reserve-then-verify limiter; counts when `>= 10` prior failures in 60 s.
- Unknown-field policy: strip, never bind. `coerceTypes` off.
- Webhook URL with unresolvable host at register is accepted; delivery re-validates.
- Webhook secret stored plaintext (needed to sign); never returned after creation.
- Ticket `code` is excluded from attendees list, CSV and webhooks.
- Cursor tokens are HMAC-signed with a per-boot key (cursors expire on restart).
- No global rate limiting, no CORS; known limitation.
- Emails are unverified (spec), so `/me/tickets` reflects `holder_email` ownership claims.
