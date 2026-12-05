# 01. Data model and concurrency design

Audience: coding agents. Postgres 17, `pg` driver, plain SQL, one Fastify process. Everything here is a decision, not a menu.

## 0. Ground rules (read first)

1. **READ COMMITTED everywhere** (the Postgres default). No SERIALIZABLE, so no serialization-failure retry loops. Correctness comes from (a) row locks taken in one global order, (b) conditional UPDATEs, (c) DB CHECK / UNIQUE constraints as a hard backstop. After a lock wait, `SELECT ... FOR UPDATE` and `UPDATE ... WHERE` re-read the latest committed row version, so check-after-lock is safe.
2. **Counters, not counts.** `ticket_types.sold` and `.held` are maintained in the same transaction as every state change. `remaining = quantity - sold - held` is O(1). A `CHECK (sold + held <= quantity)` makes overselling impossible even if app code is wrong (the txn aborts with 23514).
3. **DB clock only.** Every time comparison uses `clock_timestamp()` in SQL (not `now()`, which is frozen at txn start; not JS `Date`). One clock, no skew.
4. **Global lock order** (never violate, every transaction takes locks in this order, ids ascending inside a level):

   `idempotency key row` -> `events` -> `orders` -> `ticket_types` -> `tickets` / `waitlist_entries` / everything else (inserts only)

   Per-feature locks: `orgs` row (membership changes), `users`-level advisory lock (login throttle). Those never nest with the chain above.
5. **Transactional outbox** for webhooks; ledger writes in the same txn as the state change they record.
6. **Keep txns short.** No bcrypt, no HTTP, no DNS, no JSON canonicalization, no file parsing inside a txn. Do them before `BEGIN`.
7. Use the txn client for *everything* inside a txn. Never call `pool.query` while holding a client (pool-exhaustion deadlock, see section 4).

## 1. Schema (DDL)

Apply at boot inside `pg_advisory_lock(727001)`, all `IF NOT EXISTS`, then open `/api/health`. Retry the initial PG connection for up to ~50s (compose `depends_on: condition: service_healthy` too). Named volume for PG data (`down -v` resets).

**IDs:** opaque, DB-generated: `prefix || replace(gen_random_uuid()::text,'-','')` (122 random bits, CSPRNG, no pgcrypto needed). Bulk inserts (tickets) need no app round trip. **Ticket codes:** two concatenated v4 UUIDs = 244 random bits. **Session tokens:** `crypto.randomBytes(32).toString('base64url')` in the app, only `sha256` stored. Ids are random so they cannot be paginated on; every list table has `seq bigint GENERATED ALWAYS AS IDENTITY` as the keyset column.

```sql
-- ============ identity ============
CREATE TABLE users (
  id            text PRIMARY KEY DEFAULT ('usr_' || replace(gen_random_uuid()::text,'-','')),
  seq           bigint GENERATED ALWAYS AS IDENTITY,
  email         text NOT NULL,
  email_norm    text GENERATED ALWAYS AS (lower(email)) STORED UNIQUE,   -- 23505 -> email_taken
  name          text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash bytea PRIMARY KEY,                       -- sha256(token); lookup is one PK probe
  user_id    text NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,                    -- created_at + 24h, set in SQL: now() + interval '24 hours'
  revoked_at timestamptz
);
CREATE INDEX sessions_user_idx ON sessions(user_id);
CREATE INDEX sessions_expires_idx ON sessions(expires_at);   -- prune job

CREATE TABLE login_failures (
  email_norm text NOT NULL,                           -- lower(email) as typed, whether or not a user exists
  at         timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX login_failures_idx ON login_failures(email_norm, at);

-- ============ tenancy ============
CREATE TABLE orgs (
  id         text PRIMARY KEY DEFAULT ('org_' || replace(gen_random_uuid()::text,'-','')),
  seq        bigint GENERATED ALWAYS AS IDENTITY,
  name       text NOT NULL,
  slug       text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{3,40}$'),  -- 23505 -> slug_taken
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  org_id     text NOT NULL REFERENCES orgs(id),
  user_id    text NOT NULL REFERENCES users(id),
  role       text NOT NULL CHECK (role IN ('owner','staff')),
  seq        bigint GENERATED ALWAYS AS IDENTITY,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)                       -- 23505 -> already_member
);
CREATE INDEX memberships_org_seq  ON memberships(org_id, seq);    -- members list
CREATE INDEX memberships_user_seq ON memberships(user_id, seq);   -- GET /api/orgs

-- ============ events / inventory ============
CREATE TABLE events (
  id           text PRIMARY KEY DEFAULT ('evt_' || replace(gen_random_uuid()::text,'-','')),
  seq          bigint GENERATED ALWAYS AS IDENTITY,
  org_id       text NOT NULL REFERENCES orgs(id),
  title        text NOT NULL,
  description  text NOT NULL DEFAULT '',
  timezone     text NOT NULL,
  starts_local timestamp NOT NULL,                    -- wall clock as sent
  ends_local   timestamp NOT NULL,
  starts_at    timestamptz NOT NULL,                  -- computed IN THE APP (luxon): gap -> invalid_local_time, overlap -> earlier
  ends_at      timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','cancelled')),
  has_cover    boolean NOT NULL DEFAULT false,
  published_at timestamptz, cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX events_org_seq       ON events(org_id, seq);                              -- org list (all statuses)
CREATE INDEX events_pub_seq       ON events(seq) WHERE status = 'published';           -- public list
CREATE INDEX events_pub_org_seq   ON events(org_id, seq) WHERE status = 'published';   -- public list ?org=slug

CREATE TABLE event_covers (                           -- keep blobs out of the hot events table
  event_id     text PRIMARY KEY REFERENCES events(id),
  content_type text NOT NULL CHECK (content_type IN ('image/png','image/jpeg')),
  bytes        bytea NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ticket_types (
  id            text PRIMARY KEY DEFAULT ('tt_' || replace(gen_random_uuid()::text,'-','')),
  seq           bigint GENERATED ALWAYS AS IDENTITY,
  event_id      text NOT NULL REFERENCES events(id),
  name          text NOT NULL,
  price_cents   bigint NOT NULL CHECK (price_cents BETWEEN 0 AND 100000000),
  quantity      integer NOT NULL CHECK (quantity BETWEEN 1 AND 1000000),
  max_per_order integer NOT NULL DEFAULT 10 CHECK (max_per_order BETWEEN 1 AND 1000),
  sales_start   timestamptz,
  sales_end     timestamptz,
  sold          integer NOT NULL DEFAULT 0,           -- tickets not void (valid + checked_in), incl. comp/import
  held          integer NOT NULL DEFAULT 0,           -- units in PENDING orders
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tt_no_oversell CHECK (sold >= 0 AND held >= 0 AND sold + held <= quantity)   -- THE backstop
);
CREATE INDEX ticket_types_event_seq ON ticket_types(event_id, seq);
-- CSV import resolves by name: no unique constraint on (event_id, name) (spec silent). On duplicate names use the oldest (lowest seq).

-- ============ orders ============
CREATE TABLE orders (
  id           text PRIMARY KEY DEFAULT ('ord_' || replace(gen_random_uuid()::text,'-','')),
  seq          bigint GENERATED ALWAYS AS IDENTITY,
  user_id      text NOT NULL REFERENCES users(id),
  event_id     text NOT NULL REFERENCES events(id),
  org_id       text NOT NULL REFERENCES orgs(id),     -- denormalised for the org order list
  status       text NOT NULL CHECK (status IN ('pending','paid','cancelled','expired','partially_refunded','refunded')),
  total_cents  bigint NOT NULL CHECK (total_cents >= 0),
  expires_at   timestamptz NOT NULL,
  card_last4   char(4),
  source       text NOT NULL DEFAULT 'api' CHECK (source IN ('api','waitlist')),
  idempotency_key text,
  paid_at      timestamptz,                           -- set iff order was ever paid (free orders too); never cleared
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_user_seq   ON orders(user_id, seq);
CREATE INDEX orders_org_seq    ON orders(org_id, seq);
CREATE INDEX orders_event      ON orders(event_id);
CREATE INDEX orders_expiry     ON orders(expires_at) WHERE status = 'pending';            -- sweeper
CREATE INDEX orders_ev_expiry  ON orders(event_id, expires_at) WHERE status = 'pending';  -- lazy per-event sweep

CREATE TABLE order_items (                            -- lines already merged per ticket type
  id             text PRIMARY KEY DEFAULT ('oi_' || replace(gen_random_uuid()::text,'-','')),
  order_id       text NOT NULL REFERENCES orders(id),
  ticket_type_id text NOT NULL REFERENCES ticket_types(id),
  quantity       integer NOT NULL CHECK (quantity > 0),
  unit_price_cents bigint NOT NULL,                   -- price snapshot (PATCH price later must not change refunds)
  UNIQUE (order_id, ticket_type_id)
);

CREATE TABLE refunds (
  id           text PRIMARY KEY DEFAULT ('ref_' || replace(gen_random_uuid()::text,'-','')),
  order_id     text NOT NULL REFERENCES orders(id),
  org_id       text NOT NULL REFERENCES orgs(id),
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refunds_order ON refunds(order_id);

CREATE TABLE tickets (
  id             text PRIMARY KEY DEFAULT ('tkt_' || replace(gen_random_uuid()::text,'-','')),
  seq            bigint GENERATED ALWAYS AS IDENTITY,
  event_id       text NOT NULL REFERENCES events(id),
  ticket_type_id text NOT NULL REFERENCES ticket_types(id),
  order_id       text REFERENCES orders(id),          -- NULL for CSV-import comp tickets
  order_item_id  text REFERENCES order_items(id),
  unit_no        integer,                             -- 1..quantity within the order item
  holder_email   text NOT NULL,
  holder_name    text NOT NULL DEFAULT '',
  code           text NOT NULL UNIQUE DEFAULT replace(gen_random_uuid()::text || gen_random_uuid()::text,'-',''),
  price_cents    bigint NOT NULL DEFAULT 0 CHECK (price_cents >= 0),   -- snapshot; refund amount = sum of these
  status         text NOT NULL DEFAULT 'valid' CHECK (status IN ('valid','void','checked_in')),
  source         text NOT NULL DEFAULT 'purchase' CHECK (source IN ('purchase','import')),
  checked_in_at  timestamptz,
  voided_at      timestamptz,
  void_reason    text CHECK (void_reason IN ('refund','event_cancelled')),
  refund_id      text REFERENCES refunds(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'void') = (void_reason IS NOT NULL)),
  UNIQUE (order_item_id, unit_no)                     -- second line of defence against double issue
);
CREATE INDEX tickets_event_seq   ON tickets(event_id, seq);                 -- attendees list, CSV export
CREATE INDEX tickets_order       ON tickets(order_id);
CREATE INDEX tickets_holder_seq  ON tickets(lower(holder_email), seq);      -- GET /me/tickets
-- check-in uses UNIQUE(code). ?q= is a bounded scan inside tickets_event_seq (<=10k rows/event), no trigram needed.

-- ============ ledger (append-only) ============
CREATE TABLE ledger (
  id           text PRIMARY KEY DEFAULT ('led_' || replace(gen_random_uuid()::text,'-','')),
  seq          bigint GENERATED ALWAYS AS IDENTITY,
  org_id       text NOT NULL REFERENCES orgs(id),
  order_id     text NOT NULL REFERENCES orders(id),
  type         text NOT NULL CHECK (type IN ('payment','refund')),
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  refund_id    text REFERENCES refunds(id),           -- NULL for payment and for event-cancel refunds
  reason       text NOT NULL CHECK (reason IN ('purchase','refund','event_cancelled')),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_org_seq ON ledger(org_id, seq);
CREATE INDEX ledger_org_sum ON ledger(org_id, type) INCLUDE (amount_cents);          -- index-only summary
CREATE UNIQUE INDEX ledger_one_payment_per_order ON ledger(order_id) WHERE type = 'payment';  -- can never charge twice

CREATE FUNCTION ledger_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'ledger is append-only' USING ERRCODE = '23000'; END $$;
CREATE TRIGGER ledger_no_update_delete BEFORE UPDATE OR DELETE ON ledger
  FOR EACH ROW EXECUTE FUNCTION ledger_append_only();
CREATE TRIGGER ledger_no_truncate BEFORE TRUNCATE ON ledger
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_append_only();

-- ============ waitlist ============
CREATE TABLE waitlist_entries (
  id             text PRIMARY KEY DEFAULT ('wl_' || replace(gen_random_uuid()::text,'-','')),
  seq            bigint GENERATED ALWAYS AS IDENTITY,   -- queue order (not created_at: ties)
  ticket_type_id text NOT NULL REFERENCES ticket_types(id),
  user_id        text NOT NULL REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ticket_type_id, user_id)                      -- 23505 -> already_on_waitlist
);
CREATE INDEX waitlist_tt_seq ON waitlist_entries(ticket_type_id, seq);
-- position = count(*) WHERE ticket_type_id=$1 AND seq <= mine.seq

-- ============ idempotency (orders AND refunds) ============
CREATE TABLE idempotency_keys (
  user_id         text NOT NULL REFERENCES users(id),
  scope           text NOT NULL CHECK (scope IN ('order','refund')),
  key             text NOT NULL,
  request_hash    bytea NOT NULL,                       -- sha256(canonical request incl. path ids)
  response_status integer,                              -- NULL only while owner txn is open (invisible to others)
  response_body   jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, scope, key)
);
CREATE INDEX idempotency_created ON idempotency_keys(created_at);   -- prune rows older than 48h

-- ============ webhooks (transactional outbox) ============
CREATE TABLE webhooks (
  id         text PRIMARY KEY DEFAULT ('wh_' || replace(gen_random_uuid()::text,'-','')),
  seq        bigint GENERATED ALWAYS AS IDENTITY,
  org_id     text NOT NULL REFERENCES orgs(id),
  url        text NOT NULL,
  events     text[] NOT NULL,                           -- subset of the 5 event types
  secret     text NOT NULL,                             -- needed to sign; never returned after create, never logged
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhooks_org_seq ON webhooks(org_id, seq);

CREATE TABLE webhook_events (                           -- ONE row per triggering action; its id is the payload "id"
  id         text PRIMARY KEY DEFAULT ('whe_' || replace(gen_random_uuid()::text,'-','')),
  org_id     text NOT NULL REFERENCES orgs(id),
  type       text NOT NULL,
  data       jsonb NOT NULL,                            -- built at emit time, NO ticket codes
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE webhook_deliveries (                       -- one logical delivery per (event, webhook)
  id              text PRIMARY KEY DEFAULT ('whd_' || replace(gen_random_uuid()::text,'-','')),
  event_id        text NOT NULL REFERENCES webhook_events(id),
  webhook_id      text NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  state           text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','delivered','failed')),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  locked_until    timestamptz,                          -- lease; crash => lease expires => retried
  UNIQUE (event_id, webhook_id)                         -- exactly-once logical delivery
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries(next_attempt_at) WHERE state = 'pending';

CREATE TABLE webhook_delivery_attempts (                -- what GET .../deliveries lists
  id          text PRIMARY KEY DEFAULT ('wha_' || replace(gen_random_uuid()::text,'-','')),
  seq         bigint GENERATED ALWAYS AS IDENTITY,
  delivery_id text NOT NULL REFERENCES webhook_deliveries(id) ON DELETE CASCADE,
  webhook_id  text NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event_id    text NOT NULL,
  attempt_no  integer NOT NULL,
  status_code integer,                                  -- NULL: no response / blocked / timeout
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_attempts_wh_seq ON webhook_delivery_attempts(webhook_id, seq);
```

**Pagination (all lists):** `WHERE <scope> AND seq > $cursor ORDER BY seq LIMIT $limit+1`; `next_cursor` = encoded seq of the last returned row iff the extra row exists. Cursor = `base64url("c1:" + seq)`; anything not matching `^c1:\d{1,18}$` after decode -> 400. Validate `limit` (int >=1, cap 100) before the query. Fetch child rows for a page with one `= ANY($ids)` query (no N+1; N+1 is the #1 p95 killer).

**Node-postgres:** `types.setTypeParser(20, Number)` (int8/count -> number; max total ~1e14 < 2^53) and `setTypeParser(1700, Number)` if you ever return numeric. timestamptz parses to `Date`; `toISOString()` gives the required `Z` format. Pool: `max: 20`, `connectionTimeoutMillis: 20000`, connection `options: '-c lock_timeout=8000 -c statement_timeout=20000 -c idle_in_transaction_session_timeout=20000'`.

## 2. Transaction helper

```ts
// retries ONLY on deadlock_detected (40P01) / serialization_failure (40001); all our txns are safely re-runnable.
async function tx<T>(fn: (c: PoolClient) => Promise<T>, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const r = await fn(c);          // fn may RETURN an error-result and we still COMMIT (lazy expiry, see (d))
      await c.query('COMMIT');
      return r;
    } catch (e: any) {
      await c.query('ROLLBACK').catch(() => {});
      if ((e.code === '40P01' || e.code === '40001') && i < tries) continue;
      throw e;
    } finally { c.release(); }
  }
}
```
Domain errors that must roll back are thrown (`throw new HttpError(409,'sold_out')`); domain errors that must keep side effects (lazy expiry) are returned as values and the route maps them.

`emit(c, orgId, type, data)` (outbox, call inside the business txn):
```sql
WITH ev AS (INSERT INTO webhook_events(org_id,type,data) VALUES ($1,$2,$3) RETURNING id)
INSERT INTO webhook_deliveries(event_id, webhook_id)
SELECT ev.id, w.id FROM ev, webhooks w WHERE w.org_id = $1 AND $2 = ANY(w.events);
```

## 3. The races

Shared building blocks used below.

**`idemStart(c, userId, scope, key, hash)`** MUST be the first statement of the txn (so a waiter holds no other lock):
```sql
INSERT INTO idempotency_keys(user_id,scope,key,request_hash) VALUES ($1,$2,$3,$4)
ON CONFLICT DO NOTHING RETURNING 1;
```
- Row returned: we own the key. Do the work, then `UPDATE idempotency_keys SET response_status=$s, response_body=$b WHERE (user_id,scope,key)=(...)` as the **last statement** before COMMIT.
- No row: someone else's *committed* row exists (a concurrent owner makes our INSERT block on the unique index until it commits or rolls back). `SELECT request_hash,response_status,response_body`; if hash differs -> 409 `idempotency_conflict`; else return the stored status+body verbatim; ROLLBACK (nothing to do).
- If the owner **rolls back** (any failure: sold_out, validation, 5xx) its key row disappears, so a waiter's INSERT succeeds and it becomes the owner. This is exactly "failed requests do not consume the key", with zero extra code. Never store failures.
- **Hash** (computed before `BEGIN`): canonical JSON of `{event_id, items}` where items = merge by `ticket_type_id` (sum quantity), sort by id, then sha256. For refunds: `{order_id, ticket_ids: sorted unique}`. Include path ids so the same key on another event/order conflicts. Same-key concurrency of 50 requests is safe: one owner, 49 blocked on one index entry, each holding one pool connection (fine, see pitfalls).
- Body-shape and header validation (400) happen before the txn, so a malformed request never touches the table.

### (a) Order creation, all-or-nothing, no oversell

Pre-txn (no locks, 401/404/403/400 precedence): auth -> event exists and `published` else 404 -> `Idempotency-Key` + body validation, lines merged, `ticket_type_id` belongs to event (immutable fact) -> 400, merged qty > `max_per_order` -> 400 `max_per_order_exceeded` -> hash. Before `BEGIN`, run `sweepEvent(eventId)` (see (e)) so overdue holds are released first.

```ts
tx(async c => {
  // 0 idemStart(...)  (first statement)
  // 1 event share-lock: blocks only cancel/patch/publish, not other buyers
  const ev = (await c.query(
    `SELECT id, org_id, status, starts_at, (clock_timestamp() >= starts_at) AS started
       FROM events WHERE id=$1 FOR SHARE`, [eventId])).rows[0];
  if (!ev || ev.status !== 'published') throw new HttpError(404,'not_found');
  // 2 lock ALL involved ticket types in id order, read fresh values
  const tts = (await c.query(
    `SELECT id, price_cents, quantity, sold, held, max_per_order,
            (sales_start IS NULL OR clock_timestamp() >= sales_start)
        AND (sales_end   IS NULL OR clock_timestamp() <  sales_end) AS in_window
       FROM ticket_types WHERE id = ANY($1) ORDER BY id FOR UPDATE`, [ids])).rows;
  // 3 validate (409s): started || !in_window  -> sales_closed ; any (quantity-sold-held) < n -> sold_out
  // 4 write
  //   total = sum(n*price)
  //   total > 0 : INSERT orders(status='pending', expires_at = clock_timestamp() + make_interval(secs=>$HOLD));
  //               UPDATE ticket_types tt SET held = held + v.n FROM unnest($ids,$ns) v(id,n)
  //                  WHERE tt.id=v.id AND tt.quantity-tt.sold-tt.held >= v.n;   -- rowcount MUST equal lines.length else sold_out
  //   total = 0 : INSERT orders(status='paid', paid_at=now(), expires_at=now()), UPDATE ... SET sold = sold + n (same guard),
  //               INSERT tickets (see pay), NO ledger row, emit('order.paid')
  //   INSERT order_items (unit_price snapshot)
  // 5 idem response UPDATE; COMMIT
});
```
Why this is safe: the `FOR UPDATE ... ORDER BY id` lock sequence is the same for every creator, so creators never deadlock with each other. The conditional UPDATE re-checks the arithmetic (belt), the CHECK constraint is the braces. A txn that throws rolls back every hold: all-or-nothing is free. Sales-closed is checked before sold-out (both 409). Event started => `sales_closed` even when sold out.

Precedence caveat: `max_per_order` is checked pre-txn against a non-locked read; a concurrent PATCH of `max_per_order` can race it. Accept (document in DECISIONS).

### (b) Idempotency: see `idemStart` above
Covers concurrent same key (one order), replay (same status + body, i.e. `201`), different body (409), failed requests (rollback frees the key). 24h: never prune before 48h.

### (c) Double pay
```ts
// pre-txn: load order (plain SELECT) -> 404 (not buyer and not org member) / 403 (org member, not buyer);
//          then card validation -> 400 invalid_card (400 outranks 409). Never log the card; keep only last4.
tx(async c => {
  const o = (await c.query(`SELECT * FROM orders WHERE id=$1 FOR UPDATE`,[id])).rows[0];   // serialises all payers
  if (o.status !== 'pending') return {err: 409 invalid_order_state};                         // 2nd payer lands here
  if (expired(o))  { await expireLocked(c, o); return {err: 409 invalid_order_state}; }      // (d), COMMIT the expiry
  if (card === '4000000000000002') return {err: 402 payment_declined};                       // nothing written, order stays pending
  // success path, all in this txn:
  //   UPDATE orders SET status='paid', paid_at=clock_timestamp(), card_last4=$4
  //   UPDATE ticket_types tt SET held=held-v.n, sold=sold+v.n FROM unnest(...) v WHERE tt.id=v.id   -- ids ascending (order_items ORDER BY ticket_type_id)
  //   INSERT INTO tickets(event_id,ticket_type_id,order_id,order_item_id,unit_no,holder_email,holder_name,price_cents)
  //     SELECT o.event_id, oi.ticket_type_id, o.id, oi.id, g, u.email, u.name, oi.unit_price_cents
  //       FROM order_items oi, generate_series(1, oi.quantity) g, users u WHERE oi.order_id=$1 AND u.id=o.user_id
  //   INSERT INTO ledger(org_id,order_id,type,amount_cents,reason) VALUES (...,'payment',o.total_cents,'purchase')
  //   emit('order.paid', {order})
});
```
Three independent barriers: the order row lock, the status check, and `ledger_one_payment_per_order` + `UNIQUE(order_item_id, unit_no)` (a bug would abort the txn instead of double charging). Pay is not idempotency-keyed; the second concurrent pay returns 409.

### (d) Pay or cancel after `expires_at`
Expiry is decided from the DB clock *after* the order row lock: `expired = o.status='pending' AND o.expires_at <= clock_timestamp()` (select it as a boolean column in the lock query). If true, run `expireLocked` in the same txn (status -> `expired`, release inventory, promote waitlist), **COMMIT**, then respond 409 `invalid_order_state`. So a late pay/cancel both reports 409 and leaves the system consistent immediately, never waiting for the sweeper. Cancel of a non-pending order: 409 `invalid_order_state`. `GET /orders/:id` does a lazy `expireIfDue(id)` first (cheap guard `status='pending' AND expires_at<=clock_timestamp()` then the txn).

### (e) Expiry sweeper, lazy expiry, inventory release, waitlist promotion
Single function, used by sweeper, lazy paths, cancel, refund, quantity increase:

```ts
// call with the order row ALREADY locked FOR UPDATE and status checked
async function releaseOrderLocked(c, order, newStatus /* 'expired' | 'cancelled' */) {
  // UPDATE orders SET status=newStatus, updated_at=now() WHERE id=$1
  // items ORDER BY ticket_type_id ASC:
  //   UPDATE ticket_types SET held = held - $n WHERE id=$tt          (locks tt, ascending)
  // for each tt in the same ascending order: await promote(c, tt.id, event)
}
```
`promote(c, ttId)`: **requires the ticket_types row lock already held** (every caller holds it from the UPDATE above, ids ascending). It is the only place waitlist rows are consumed.
```ts
async function promote(c, ttId, ev) {
  if (ev.status !== 'published' || ev.started) return;      // no promotions after start / cancel (DECISIONS)
  for (;;) {
    const tt = (await c.query(`SELECT price_cents, quantity-sold-held AS rem FROM ticket_types WHERE id=$1`,[ttId])).rows[0];
    if (tt.rem <= 0) return;
    const w = await c.query(
      `DELETE FROM waitlist_entries WHERE id = (SELECT id FROM waitlist_entries WHERE ticket_type_id=$1 ORDER BY seq LIMIT 1) RETURNING user_id`,[ttId]);
    if (!w.rowCount) return;                                // nobody waiting -> unit goes back on public sale
    // new order for 1 ticket for w.user_id, source='waitlist':
    //   price > 0: status 'pending', expires_at = clock_timestamp()+HOLD, held += 1
    //   price = 0: status 'paid' (+ sold += 1, 1 ticket, no ledger, emit order.paid)
    // emit('waitlist.promoted', {order, ticket_type_id})
  }
}
```
The `rem`-driven loop gives "one promotion per released unit" and self-heals. Because the tt lock is held, a concurrent buyer can never snatch a released unit ahead of the queue: they block on the tt row, and when they get it `remaining` is already 0 if anyone was waiting. Invariant: **waitlist non-empty => remaining = 0** (also true after a quantity increase, because `PATCH quantity` calls `promote` for the added units; ticket type must be locked there).

The `DELETE ... (SELECT ... LIMIT 1)` is only race-free because `leave` also takes the tt lock (see (j)); otherwise LIMIT+concurrent delete under READ COMMITTED can return zero rows while others still wait.

**Sweeper** (`setTimeout` chain every 500 ms, never `setInterval`):
```sql
SELECT id FROM orders WHERE status='pending' AND expires_at <= clock_timestamp() ORDER BY expires_at LIMIT 50   -- plain read, uses orders_expiry
```
then for each id its **own txn**: `SELECT ... FROM orders WHERE id=$1 AND status='pending' AND expires_at <= clock_timestamp() FOR UPDATE SKIP LOCKED` (nothing returned -> someone else got it, skip) -> `releaseOrderLocked(.., 'expired')`. One order per txn keeps lock sets tiny; the lock order stays order -> tt. Each promotion can add an order with a fresh `expires_at`, which the loop naturally picks up later.
**`sweepEvent(eventId)`**: same, filtered by `event_id` via `orders_ev_expiry`; called (outside any txn) at the start of: create order, waitlist join, `GET` event detail (public and org), `GET` ticket types. Returns instantly when nothing is overdue. Result: `remaining` is correct at the moment a client looks, even if the 500 ms tick has not run.

### (f) Refunds: idempotent, partial, validated, all-or-nothing
Pre-txn: auth/membership (404 non-member, 403 staff), `ticket_ids` non-empty array of strings (dedupe; empty -> 400), key header, hash.
```ts
tx(async c => {
  // 0 idemStart(user, 'refund', key, hash)
  // 1 order (org-scoped): SELECT o.* FROM orders o WHERE o.id=$1 AND o.org_id=$2 FOR UPDATE   -> none: 404
  //     (events lock not needed; event-cancel locks event->orders so it queues behind us)
  // 2 status IN ('paid','partially_refunded') else 409 invalid_order_state
  // 3 SELECT id,status,price_cents,ticket_type_id FROM tickets WHERE id = ANY($ids) ORDER BY id FOR UPDATE
  //     rows.length != ids.length  OR any order_id != this order -> 400 validation_error
  //     any status='void' -> 409 already_refunded ; else any 'checked_in' -> 409 ticket_checked_in   (void wins if mixed)
  // 4 UPDATE tickets SET status='void', voided_at=clock_timestamp(), void_reason='refund', refund_id=$r WHERE id = ANY($ids)
  // 5 INSERT refunds(id=$r, amount = sum(price_cents)) ; INSERT ledger(type='refund', amount, refund_id, reason='refund')
  // 6 UPDATE ticket_types SET sold = sold - k   per tt, ids ascending ; then promote() each tt  (released units)
  // 7 UPDATE orders SET status = CASE WHEN (SELECT count(*) FROM tickets WHERE order_id=$1 AND status<>'void')=0
  //                                   THEN 'refunded' ELSE 'partially_refunded' END
  // 8 emit('order.refunded', {order, refund}) ; idem response UPDATE (201 {refund, order})
});
```
Concurrent refunds of the same ticket: the order lock serialises them; the loser sees `void` -> 409 `already_refunded` and, being a failure, rolls back and does not consume its key. Same key twice: replay. Different keys, same ticket: exactly one wins. Concurrent refund vs check-in: check-in only locks the ticket row; whoever gets the ticket lock first wins, the other sees the new status (`ticket_checked_in` or `ticket_void`). Zero-price tickets inside a paid order refund for 0 and still write a (0) ledger row so "each refund writes one entry" holds.

### (g) Event cancellation
```ts
tx(async c => {
  // 1 SELECT * FROM events WHERE id=$1 AND org_id=$2 FOR UPDATE            (blocks creators/waitlist-joiners: they hold FOR SHARE)
  //   status='cancelled' -> 409 event_cancelled
  // 2 UPDATE events SET status='cancelled', cancelled_at=now()
  // 3 SELECT id FROM orders WHERE event_id=$1 AND status IN ('pending','paid','partially_refunded') ORDER BY id FOR UPDATE
  //     (in-flight pay/refund finish first; they never wait on us while holding a tt lock we need, because we lock ALL orders
  //      before ANY ticket type)
  // 4 SELECT id FROM ticket_types WHERE event_id=$1 ORDER BY id FOR UPDATE
  // 5 UPDATE orders SET status='cancelled' WHERE event_id=$1 AND status='pending'  ; UPDATE ticket_types SET held = 0 WHERE event_id=$1
  // 6 WITH v AS (UPDATE tickets SET status='void', voided_at=clock_timestamp(), void_reason='event_cancelled'
  //                WHERE event_id=$1 AND status<>'void' RETURNING order_id, price_cents)
  //   INSERT INTO ledger(org_id,order_id,type,amount_cents,reason)
  //     SELECT $org, v.order_id, 'refund', sum(v.price_cents), 'event_cancelled'
  //       FROM v WHERE v.order_id IS NOT NULL
  //        AND EXISTS (SELECT 1 FROM ledger l WHERE l.order_id=v.order_id AND l.type='payment')
  //      GROUP BY v.order_id
  //   RETURNING order_id                                         -- these are the orders that got order.refunded
  //   (checked-in tickets are voided too; import tickets (order_id NULL) are voided, no ledger)
  // 7 UPDATE orders SET status='refunded' WHERE event_id=$1 AND status IN ('paid','partially_refunded')
  //   UPDATE ticket_types SET sold = 0 WHERE event_id=$1
  // 8 DELETE FROM waitlist_entries WHERE ticket_type_id IN (SELECT id FROM ticket_types WHERE event_id=$1)
  // 9 emit('order.refunded') per order from step 6, then emit('event.cancelled'). Bulk: build payload rows in the app from one
  //   SELECT of those orders, insert with a single unnest() statement + one fan-out INSERT per type.
});
```
Free paid orders (total 0) become `refunded` without ledger/webhook (nothing was paid). `sum(price_cents)` per order equals total minus earlier partial refunds, so the invariant in section 5 holds by construction. No promotion happens (event cancelled, waitlist cleared). A concurrent order creator either finished before step 1 (its pending order is cancelled in step 5) or blocks on `FOR SHARE` and then sees `status='cancelled'` -> 404.

### (h) `last_owner` when two owners demote each other
Per-org mutex = the `orgs` row. Authorization (caller is owner) is decided from a plain read **before** locking, on purpose: if re-checked after the lock, the second demoter would be a staff and get 403 instead of the required 409 `last_owner`.
```ts
// pre-lock: caller must be owner (else 403/404). role value validated (400).
tx(async c => {
  await c.query(`SELECT 1 FROM orgs WHERE id=$1 FOR UPDATE`, [orgId]);          // serialises ALL membership mutations in this org
  const m = (await c.query(`SELECT role FROM memberships WHERE org_id=$1 AND user_id=$2`,[orgId,target])).rows[0];
  if (!m) throw 404;
  const losingOwner = m.role==='owner' && (op==='delete' || newRole!=='owner');
  if (losingOwner) {
    const n = (await c.query(`SELECT count(*)::int n FROM memberships WHERE org_id=$1 AND role='owner'`,[orgId])).rows[0].n;
    if (n <= 1) throw new HttpError(409,'last_owner');
  }
  // UPDATE / DELETE membership
});
```
A demotes B and B demotes A concurrently: first gets the lock, sees 2 owners, demotes (200); the second then sees only the survivor as owner, target is that owner, `n=1` -> 409 `last_owner`. Add-member inserts rely on the PK (`23505` -> `already_member`, any role) and run under the same org lock only if you want strict ordering (not required).

### (i) Double check-in
```sql
UPDATE tickets SET status='checked_in', checked_in_at=clock_timestamp()
 WHERE code=$1 AND event_id=$2 AND status='valid' RETURNING *;
```
(`event_id` is the path event, org ownership of that event is verified before.) Two scanners: the second blocks on the row lock, re-evaluates `status='valid'`, matches zero rows. Exactly one 200. On zero rows run `SELECT status FROM tickets WHERE code=$1 AND event_id=$2`: none -> 404, `checked_in` -> 409 `already_checked_in`, `void` -> 409 `ticket_void`. No txn needed beyond the single statement; emit `ticket.checked_in` in the same statement's txn (use `tx` so the outbox row is atomic with it).

### (j) Waitlist join, positions, promotion
- **Join**: `sweepEvent` first, then `tx`: event `FOR SHARE` (not published -> 404; cancelled/draft -> 404; `started` -> 409 `sales_closed`), ticket type `FOR UPDATE` (must belong to the event, else 404), `remaining > 0` -> 409 `not_sold_out`, `INSERT INTO waitlist_entries` (`23505` -> 409 `already_on_waitlist`), return `position`. Holding the tt lock makes "is it sold out?" atomic with release+promotion, so nobody joins a list that should have been served.
- **Leave**: `tx`: `SELECT 1 FROM ticket_types WHERE id=$1 FOR UPDATE` (mutual exclusion with `promote`), `DELETE ... WHERE ticket_type_id=$1 AND user_id=$2`, zero rows -> 404.
- **Position** (`/waitlist/me`, join response): `SELECT count(*)::int FROM waitlist_entries WHERE ticket_type_id=$1 AND seq <= (SELECT seq FROM waitlist_entries WHERE ticket_type_id=$1 AND user_id=$2)`; no row -> 404. Everyone behind moves up automatically since position is derived, never stored.
- **Promotion**: inside `promote()` in (e). A free ticket type's promotion creates a `paid` order and its ticket directly. `waitlist.promoted` is emitted in that txn.

### (k) CSV import: all-or-nothing vs remaining
Before `BEGIN` (no locks): size > 1,048,576 bytes or > 1,000 data rows -> 413 (enforce while streaming; abort the stream, do not buffer unbounded); parse (UTF-8 BOM tolerant, header `email,name,ticket_type`), per-row syntax validation -> `errors[]` with 1-based data row index. Then:
```ts
tx(async c => {
  // 1 event FOR SHARE for this org  (404 if wrong org; cancelled -> 409 event_cancelled)
  // 2 SELECT id,name,quantity,sold,held FROM ticket_types WHERE event_id=$1 ORDER BY id FOR UPDATE   -- lock the event's types, fresh
  // 3 resolve ticket_type name -> id with the FRESH rows (unknown name -> errors[] row, skipped, not a failure)
  // 4 need[tt] = count of remaining valid rows ; if any need[tt] > quantity-sold-held -> throw 409 sold_out  (ROLLBACK: nothing created)
  // 5 UPDATE ticket_types SET sold = sold + need  (guarded by the same arithmetic, ascending ids)
  // 6 one INSERT INTO tickets(event_id,ticket_type_id,holder_email,holder_name,price_cents,source) SELECT ... FROM unnest($1::text[],$2::text[],$3::text[])  -- price 0, order_id NULL, source 'import'
  // return { imported: n, errors }
});
```
No ledger rows, no orders. Imported tickets consume inventory (`sold`), so they count toward `remaining`, and a concurrent buyer/import can never both win the last unit (same tt locks). Export is `SELECT ... FROM tickets WHERE event_id=$1 ORDER BY seq` streamed (cursor/`pg-query-stream`, or chunked by seq), prefix cells starting with `= + - @ \t \r` with `'` and quote per RFC 4180.

### (l) Lowering `quantity` below sold+held
```sql
-- inside tx, event FOR SHARE first (cancelled -> 409 event_cancelled), then:
UPDATE ticket_types SET quantity = COALESCE($q, quantity), name = COALESCE($n,name), ... , updated...
 WHERE id=$1 AND event_id=$2 AND sold + held <= COALESCE($q, quantity)
RETURNING *;
```
Zero rows: `SELECT 1 FROM ticket_types WHERE id=$1 AND event_id=$2`; exists -> 409 `quantity_below_sold`, else 404. The UPDATE needs the same row lock as creators, so no buyer slips in between check and write; the CHECK constraint is the backstop. Order of 400s vs 409: validate field ranges first. If `quantity` increased and `remaining` became > 0 with waitlist non-empty: call `promote()` in the same txn.

### Other concurrency
- **Register**: INSERT, catch `23505` on `email_norm` -> 409 `email_taken`. **Org create**: txn {INSERT orgs, INSERT owner membership}; `23505` -> `slug_taken`.
- **Login throttle**: argon2/bcrypt verify runs **outside** any txn and any lock. Then `tx`: `SELECT pg_advisory_xact_lock(hashtextextended($email_norm,0))`; `SELECT count(*) FROM login_failures WHERE email_norm=$1 AND at > clock_timestamp() - interval '60 seconds'`; if `>= 10` -> 429 `rate_limited` (even with correct password; do not record an extra failure). On wrong password or unknown email insert one `login_failures` row and return 401 with the identical body. Always run a dummy hash compare when the email is unknown (timing). Decision to write in DECISIONS: the 11th attempt is the first 429 (threshold `>= 10` prior failures in window). Prune failures older than 1h in the sweeper.
- **Auth**: `SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()` (one PK probe). Logout: `UPDATE sessions SET revoked_at=now() WHERE token_hash=$1`.
- **Publish**: `tx`: event `FOR UPDATE`; cancelled -> 409; published -> 200 no-op; `EXISTS ticket_types` else 409 `no_ticket_types`; set published. **Event PATCH**: `FOR UPDATE` on the event (waits for in-flight buyers who hold `FOR SHARE`, so a start-time change is serialised against orders). **Ticket type create/patch**: event `FOR SHARE` then (patch) tt as in (l).

### Webhook delivery worker (restart-safe)
Poll every 250 ms; claim:
```sql
UPDATE webhook_deliveries d SET locked_until = clock_timestamp() + interval '30 seconds'
 WHERE d.id IN (SELECT id FROM webhook_deliveries
                 WHERE state='pending' AND next_attempt_at <= clock_timestamp()
                   AND (locked_until IS NULL OR locked_until < clock_timestamp())
                 ORDER BY next_attempt_at LIMIT 10 FOR UPDATE SKIP LOCKED)
RETURNING d.*;
```
Then (no txn, no connection held) build body `{id: event.id, type, created_at, data}` once from `webhook_events`, `timestamp = unix seconds` per attempt, sign `HMAC-SHA256(secret, ts + "." + rawBody)`, resolve DNS and re-check the private-address block at delivery (connect to the resolved IP, `redirect: 'manual'`, 5 s timeout). Record: `INSERT INTO webhook_delivery_attempts(...)`; success (2xx) -> `state='delivered'`; failure -> `attempts = attempts+1`; if `attempts >= 5` -> `state='failed'` else `next_attempt_at = clock_timestamp() + make_interval(secs => $BASE * power(2, attempts-1))` (attempts already incremented), `locked_until=NULL`. A crash mid-attempt leaves `pending` with an expiring lease: it is retried (at-least-once on the wire, exactly one logical delivery in the DB). Ignore FK errors if the webhook was deleted meanwhile.

## 4. Ledger invariants

How they are guaranteed (all by construction, in the same txn as the state change):
- **gross** = `sum(payment)`: the only INSERT of a `payment` row is in `pay`, in the same txn that sets `orders.status='paid'`/`paid_at`, amount = `orders.total_cents`. `ledger_one_payment_per_order` + the order row lock + the status check => at most one per order, no matter the retries. Free orders (total 0) never get a row and are not "paid" for gross purposes (their total is 0 anyway).
- **refunded** = `sum(refund)`: the only INSERTs of `refund` rows are in `refund` (amount = sum of `price_cents` of the tickets flipped to `void` in that very txn, taken from the locked rows) and in `cancelEvent` (amount = sum of price of tickets flipped by the `UPDATE ... RETURNING` in the same statement). A ticket flips to `void` at most once (its row lock + `status<>'void'` guard), so its price is counted at most once.
- **Append-only**: `BEFORE UPDATE OR DELETE` row trigger and `BEFORE TRUNCATE` statement trigger raise; no FK uses `ON DELETE CASCADE` into `ledger`; no app code path updates it. Optional hardening (only if cheap): app connects as a role granted `SELECT, INSERT` only on `ledger` (`REVOKE UPDATE, DELETE, TRUNCATE`), migrations run as the owner.
- **Summary** is always org-wide: `SELECT coalesce(sum(amount_cents) FILTER (WHERE type='payment'),0) gross, coalesce(sum(amount_cents) FILTER (WHERE type='refund'),0) refunded FROM ledger WHERE org_id=$1` (index-only via `ledger_org_sum`); `net = gross - refunded` computed in SQL from those two numbers; independent of the page returned. Run the page query and the summary in one `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` if you want them mutually consistent under load (optional).

Audit queries to keep as `scripts/check-invariants.sql` and call from the load test (all must return zero rows / true):
```sql
-- gross == total of every order ever paid with a price
SELECT o.org_id, l.g, p.t FROM
 (SELECT org_id, sum(amount_cents) g FROM ledger WHERE type='payment' GROUP BY org_id) l
 FULL JOIN (SELECT org_id, sum(total_cents) t FROM orders WHERE paid_at IS NOT NULL AND total_cents>0 GROUP BY org_id) p USING (org_id)
 JOIN (SELECT DISTINCT org_id FROM orders) o USING (org_id) WHERE coalesce(l.g,0) <> coalesce(p.t,0);
-- refunded == price of every ticket voided by refund/cancel on a paid order
SELECT l.org_id FROM (SELECT org_id, sum(amount_cents) r FROM ledger WHERE type='refund' GROUP BY org_id) l
 FULL JOIN (SELECT o.org_id, sum(t.price_cents) r FROM tickets t JOIN orders o ON o.id=t.order_id
             WHERE t.status='void' AND o.paid_at IS NOT NULL AND o.total_cents>0 GROUP BY o.org_id) t USING (org_id)
 WHERE coalesce(l.r,0) <> coalesce(t.r,0);
-- counters match reality
SELECT tt.id FROM ticket_types tt
 WHERE tt.sold <> (SELECT count(*) FROM tickets t WHERE t.ticket_type_id=tt.id AND t.status<>'void')
    OR tt.held <> coalesce((SELECT sum(oi.quantity) FROM order_items oi JOIN orders o ON o.id=oi.order_id
                             WHERE oi.ticket_type_id=tt.id AND o.status='pending'),0);
```

## 5. Pitfalls checklist

1. **Deadlocks**: only from violating the lock order in section 0. Rules: ticket types always `ORDER BY id`; orders before ticket types; events before orders; never lock an order while holding a tt; `idemStart` first; one order per sweeper txn; event-cancel locks *all* orders then *all* tts. `40P01` is retried by `tx` as a safety net, not as the design. A `FOR UPDATE ... ORDER BY id` locks in sorted order because LockRows sits above the Sort; do not put it under a join/subquery that reorders.
2. **LIMIT 1 + FOR UPDATE under READ COMMITTED** can return zero rows if the candidate row was deleted while waiting. Avoided by locking the tt first so no concurrent waitlist DELETE exists. Never use `SELECT count(*) ...; INSERT` check-then-act without a lock/constraint.
3. **No SERIALIZABLE / REPEATABLE READ for writers**, so no 40001 storms. If you ever add it, wrap in `tx` retry.
4. **Pool exhaustion**: 50 clients vs pool 20 is fine because requests queue on `pool.connect()` (timeout 20 s). It deadlocks ONLY if code holds a client and asks for a second one (a helper that calls `pool.query` inside a txn, or a nested `tx`). Pass the client down; ESLint-ban `pool.query` in files that import `tx`. 50 same-idempotency-key requests each hold one connection while blocked on the unique index; the owner already has its connection, so it always progresses. Never hold a connection across bcrypt/argon2, DNS, outbound HTTP, multipart parsing, or `await sleep`. Use `lock_timeout` and `idle_in_transaction_session_timeout` so a bug fails fast instead of wedging the pool. Hash passwords with `crypto.scrypt` (async, libuv threadpool; set `UV_THREADPOOL_SIZE=8`) or argon2 with moderate cost; 50 concurrent logins/registers must not starve the event loop.
5. **Hot row**: all buyers of one ticket type serialise on its row (~2-5 ms each, so 50 concurrent is ~100-250 ms worst case, inside the 500 ms p95). Keep that txn to ~6 statements; do not add `count(*)` scans, webhooks or JSON work to it. Pipelining statements is fine but not required.
6. **`now()` is txn start**: use `clock_timestamp()` for expiry and window checks, otherwise a txn that waited on a lock sees stale time.
7. **bigint/int8 returned as strings** by `pg`: register the type parser; `count(*)` too. Cast `::int` where small.
8. **NUL bytes** (`\u0000`) in any string make Postgres throw `22021` -> 500. Reject in validation. Also bound every string length (title, name, email 254, description 10k) and every id format `^[a-z]+_[0-9a-f]{32}$` before querying (a malformed id must give 404, not `22P02`). Integer ranges before SQL (else `22003` -> 500). Map any unexpected PG error to a generic 500 body with no SQL text; never log request bodies (card numbers, passwords, secrets).
9. **Keyset with identity `seq`**: values are assigned at insert, not commit, so a row can appear behind a reader's cursor under heavy concurrent inserts. Acceptable here (tests page after writes settle); do not "fix" it with offsets.
10. **Idempotent replay must return the stored body**, not a re-render (the order may have been paid since). Store `response_body` exactly as sent. Do not store 4xx/5xx. `Idempotency-Key` for the same user in a different scope (order vs refund) is independent.
11. **Lazy expiry in GET** performs a write; guard with the indexed `status='pending' AND expires_at<=clock_timestamp()` read so the common case is one cheap read. List endpoints may show a stale `pending` for up to 500 ms; single-order `GET`, pay, cancel, create, event detail never do.
12. **Waitlist invariant** (non-empty => remaining 0) breaks if any path changes inventory without calling `promote`: cancel, expire, refund, quantity increase. Release always goes through `releaseOrderLocked`/the refund path. Event-cancel and sales-closed skip promotion on purpose.
13. **Sweeper ticks must not overlap** (`setTimeout` chain, await the whole tick), and must catch every error (an unhandled rejection kills the process). Same for the webhook worker. Start both only after migrations.
14. **Docker/boot**: health returns 200 only after migrations and the first successful `SELECT 1`; retry PG connect; `restart: unless-stopped`; one named volume; graceful `SIGTERM` closes the pool.
15. **Payload size**: set Fastify `bodyLimit` (e.g. 1 MiB + multipart headroom for CSV, 5 MiB + headroom for covers, JSON routes tighter) so oversize returns 413 `payload_too_large` rather than a crash; multipart limits `fileSize` = cap+1 and check the `truncated` flag. Auth in `onRequest` so 401/404/403 outrank 413/400 where the body is not parsed yet.
16. **Test the concurrency claims** with a script, not by reading code: 200 parallel buys of the last 5 units (exactly 5 succeed, `sold+held = quantity`), 50 parallel same-key orders (one order id), 50 parallel pays of one order (one 200, one ledger row), 50 parallel check-ins (one 200), mixed buy/refund/cancel-event storm followed by `scripts/check-invariants.sql`.
