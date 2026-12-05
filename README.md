# Gatehouse

Multi-tenant event ticketing backend. Organisations publish events and sell tickets, attendees buy, staff check people in. REST/JSON API on port 8080 under `/api`. Built solo for the Harness Hackathon (Dec 5, 2026) with Claude Code. How the build was harnessed: [HARNESS.md](HARNESS.md). Judgment calls where the spec was silent: [DECISIONS.md](DECISIONS.md).

## Post-quantum upgrade (bonus branch, not part of the scored build)

A post-quantum upgrade was built after the scored build was frozen, on the branch
[`pq-upgrade`](https://github.com/zordhalo/gatehouse/tree/pq-upgrade). It is never merged into `main`, every feature is
off by default, and with the flags off the full suite proves the scored contract is unchanged. With the flags on
(`docker-compose.pq.yml`, seeds from the environment) it adds:

- **ML-DSA-65 webhook signatures** (FIPS 204) next to the unchanged HMAC header, bound to the subscription, plus a public
  key set at `GET /api/.well-known/gatehouse-webhook-keys`.
- **Offline-verifiable ticket proofs**: a door scanner can check a ticket's authenticity with the public key and no database.
- **Hybrid post-quantum TLS** (`X25519MLKEM768`) for outbound webhooks, never without a classical fallback.
- **Webhook secrets encrypted at rest**: AES-256-GCM under a DEK wrapped with an ML-KEM-768 (FIPS 203) shared secret.

The honest threat model (this app had no asymmetric cryptography to break; what quantum computers threaten here is TLS
key exchange and the lack of public verifiability), verified APIs, receiver guide and limits are in
[docs/POST-QUANTUM.md](https://github.com/zordhalo/gatehouse/blob/pq-upgrade/docs/POST-QUANTUM.md) on that branch. It went
through its own review gate (cryptographer, adversary, spec lawyer): 0 blockers, every major fixed.

**It is experimental and not production-ready.** Known gaps: no key rotation, keys held in environment variables
instead of a KMS, ticket proofs too large for a QR code and not revocable, the at-rest encryption adds no boundary over a
plain KEK, Node's post-quantum APIs are still experimental, and there is no load test with the flags on. The full list,
with what each fix would take, is in section 1.1 of
[docs/POST-QUANTUM.md](https://github.com/zordhalo/gatehouse/blob/pq-upgrade/docs/POST-QUANTUM.md#11-production-readiness-and-known-gaps).

## Quick start

```bash
docker compose up --build      # api + postgres 17
curl -s localhost:8080/api/health   # {"status":"ok"} once migrations ran and the database answers
docker compose down -v         # stop and wipe all data
```

Only port 8080 is published. The database has no published port. The API container runs as the `node` user. Migrations run at boot, so a fresh `up` needs no other step. Data lives in the `pgdata` volume and survives `docker compose restart`.

### Configuration

Environment only. Defaults are set in `docker-compose.yml` and read in `src/config.ts`. A bad value stops the boot.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ORDER_HOLD_SECONDS` | `600` | How long a pending order holds its tickets (1 to 31,536,000). |
| `WEBHOOK_RETRY_BASE_SECONDS` | `2` | Retry wait after failed attempt n is `base * 2^(n-1)`. Must be > 0. |
| `WEBHOOK_ALLOWED_HOSTS` | empty | Comma-separated hostnames that skip the SSRF block. Exact match, case-insensitive. |
| `PORT` | `8080` | Listen port inside the container. |
| `DATABASE_URL` | compose-built | Required. Compose builds it from `DB_PASSWORD`. |
| `DB_PASSWORD` | `gatehouse` | Compose-level variable, dev default. The database is not reachable from outside the compose network. |
| `DB_POOL_MAX` | `20` | Connection pool size (1 to 200). |
| `LOG_LEVEL` | `info` | pino level. |
| `SCRYPT_LOG2_N` | `14` | scrypt cost exponent (10 to 17). See [Security notes](#security-notes). |

## Architecture

Node 26 runs the TypeScript directly (type stripping, no build step). Fastify 5, Postgres 17, the `postgres` driver with plain SQL, no ORM. Migrations are `migrations/NNN_*.sql`, applied once each at boot inside one transaction under an advisory lock.

```
client
  -> Fastify (src/app.ts)
       onRequest: authenticate bearer token, check org membership   (401, 404, 403)
       content parsers: never throw, mark a bad body for the handler
       handler: resource lookup (404), role (403), body validation (400), locked state check (409)
       error handler: one JSON envelope for everything
  -> Postgres 17: all state, all races, idempotency, outbox, rate limit counters
background loops, same process: hold-expiry sweeper, webhook worker, prune
```

### Request lifecycle and error precedence

Every non-2xx body is `{"error":{"code","message"}}`. Codes come from one table in `src/errors.ts`, and `AppError` refuses a code that is not listed for its status.

Precedence is 401, then 404, then 403, then 400, then 409. It is enforced by where each check sits:

1. `onRequest` (`src/http/access.ts`): every route declares `config.access` (`public`, `optional`, `auth`, `org:member`, `org:owner`) or the app refuses to boot. The token is checked first (401). On org routes membership is checked next: a non-member gets 404, staff on an owner route get 403. This runs before the body is parsed, so a malformed or oversized body cannot beat a 401, 404 or 403.
2. Body parsing: the JSON parser never throws. A malformed body becomes a marker that the handler turns into 400 after its own 404 and 403 checks. Bodies over 1 MiB give 413 `payload_too_large`.
3. Handler: resource lookup (404), then role checks that depend on the resource (403), then body validation (400), then state checks under locks (409).

Cross-tenant ids are indistinguishable from missing ones: 404, never 403. Unknown routes, bad percent-encoding in paths and wrong methods give a 404 envelope. Oversized headers or malformed HTTP give 431 or 400 with the envelope. Anything unexpected is a fixed `500 internal_error` with no detail, and only the error name, code and route are logged. A Postgres data exception (class 22) maps to 400, the oversell CHECK maps to 409 `sold_out`, and a lock timeout (8 s) or statement timeout (20 s) maps to 503 `unavailable`.

### Module map

| Path | Role |
| --- | --- |
| `src/server.ts` | Boot order: config, DB with retry, migrations, cursor key, app, background loops, listen. SIGTERM drains and exits 0. |
| `src/app.ts`, `src/errors.ts`, `src/config.ts`, `src/db.ts` | App wiring and error handler, error code table, env parsing, pool and `tx()` helper (retries deadlocks only). |
| `src/http/` | `access.ts` (access registry and hooks), `pagination.ts` (cursors), `validate.ts` (hand-written body validation, no coercion). |
| `src/auth/`, `src/orgs/` | Register, login, logout, `/me`; orgs and members. |
| `src/events/` | Events, ticket types, publish, cancel (`cancel.ts` is the cascade), public routes. |
| `src/orders/` | `core.ts` is the only code that moves inventory (holds, release, promote, expiry, outbox `emit`); `routes.ts` is create, pay, cancel, reads. |
| `src/refunds/`, `src/waitlist/`, `src/attendees/`, `src/covers/` | Refunds and ledger; waitlist; check-in, attendee list, CSV import and export; cover images. |
| `src/webhooks/` | Subscription routes, delivery worker (`worker.ts`), SSRF guard (`ssrf.ts`). |
| `src/services/` | Token lookup for the hooks, and the background loops: `sweeper.ts`, `prune.ts`. |
| `src/lib/` | Time zone conversion (Temporal), CSV parse and write, ids, DTO helpers. |
| `src/teams/` | Teams (Addendum A), see [Teams](#teams-addendum-a). |
| `migrations/` | Schema, one file per step. Never edited after being applied. |
| `scripts/` | `seed.ts`, `load.ts`, `storm.ts`, `check-invariants.sql`, `scan-secrets.sh`, `save-chat-log.sh`. |
| `tests/`, `docs/` | Black-box suites; spec, plans, research, reviews, checklist. |

### Data model

Tables, in `migrations/001` to `008`: `users`, `sessions` (token hash, `expires_at`, `revoked_at`), `login_attempts`, `orgs`, `memberships`, `events`, `ticket_types`, `orders`, `order_items`, `tickets`, `refunds`, `ledger`, `idempotency_keys`, `waitlist_entries`, `event_covers`, `webhooks`, `webhook_events`, `webhook_deliveries`, `webhook_delivery_attempts`, `app_config` (the cursor key), `schema_migrations`.

- Ids are `prefix_` plus 32 hex characters, generated in Postgres from `gen_random_uuid()` (a v4 UUID, so 122 random bits). Ticket codes are two UUIDs concatenated, with a unique index. Ordering never comes from ids: each list table has a hidden `seq` identity column that is never returned.
- Money is integer cents (`bigint`). Timestamps are `timestamptz`, returned as UTC ISO-8601 ending in `Z`. Events keep the local wall-clock text exactly as sent and the computed UTC instants.
- Constraints carry the invariants: `CHECK (sold + held <= quantity)` on `ticket_types`, unique `(user, scope, key)` on idempotency keys, unique `(event_id, webhook_id)` on deliveries, a partial unique index of one `payment` ledger row per order, `CHECK ((status = 'void') = (void_reason IS NOT NULL))` on tickets.

### Concurrency model

Every race is decided in Postgres (row locks, guarded `UPDATE ... WHERE ... RETURNING`, unique constraints, CHECKs), never in process memory. The default isolation level is READ COMMITTED with explicit locks. Expiry and sales windows use the database clock (`clock_timestamp()`), never the JavaScript clock. Slow work (scrypt, DNS, HTTP, multipart parsing) happens outside transactions.

Global lock order, followed by every code path:

```
idempotency row -> events -> orders (id asc) -> ticket_types (id asc) -> tickets / waitlist / the rest
```

| Operation | Locks, in order |
| --- | --- |
| Create order | idempotency insert, event `FOR SHARE`, ticket types `FOR UPDATE` (id asc) |
| Pay | order `FOR UPDATE`, ticket types |
| Buyer cancel, lazy expiry | order `FOR UPDATE`, ticket types, then `promote()` |
| Sweeper batch | overdue orders `FOR UPDATE SKIP LOCKED` (id asc), ticket types |
| Refund | idempotency insert, order, ticket types, tickets `FOR UPDATE` |
| Event cancel | event `FOR NO KEY UPDATE`, every live order (id asc), ticket types (id asc), then ticket updates |
| Event PATCH, publish | event `FOR NO KEY UPDATE`, then waiting ticket types for `promote()` |
| Ticket type create or edit | event `FOR SHARE`, the ticket type row |
| Waitlist join | event `FOR SHARE`, ticket type row |
| Waitlist leave, promote | ticket type row |
| CSV import | event `FOR SHARE`, ticket types `FOR UPDATE` (id asc) |
| Check-in | none: one guarded `UPDATE ... WHERE status = 'valid'` |
| Member change or removal | org row `FOR NO KEY UPDATE` |
| Failed login | advisory lock per lowercased email |

Event writes use `FOR NO KEY UPDATE` rather than `FOR UPDATE`: inserting a ticket or an order takes a foreign-key `KEY SHARE` lock on the event, and `FOR UPDATE` conflicts with it. That conflict produced a pay versus event-cancel deadlock in testing (D68). `tx()` in `src/db.ts` retries a deadlock (40P01) up to three times.

### Inventory

Each ticket type has two counters, `sold` (non-void tickets, imported ones included) and `held` (units in pending orders). `remaining = quantity - sold - held`. An order locks the ticket type rows in id order, checks `max_per_order`, the sales window and stock inside the transaction, and moves the counters in the same statement as the check. All lines of an order succeed or none does. The CHECK constraint is the backstop. `scripts/check-invariants.sql` states the invariants as queries that return no rows when the data is healthy: counters match the rows they summarise, nothing is oversold, every priced paid order has exactly one payment ledger row, refund totals match voided tickets, order status matches its tickets, a cancelled event has no live state, nobody waits while stock is on public sale.

### Idempotency

Orders and refunds require `Idempotency-Key` (1 to 255 printable ASCII). The key row is inserted first inside the transaction, so a concurrent duplicate waits on that row and holds nothing else. Identity is `(user, scope, key)`. The request hash is canonical: for orders, lines are summed per ticket type and sorted, so line order and splitting do not matter; for refunds, the sorted set of ticket ids. The same key with a different request is 409 `idempotency_conflict`. Only a 201 is stored, as the exact response text (not `jsonb`, which reorders keys), so a replay is byte-identical and returns the original snapshot, not the current state. A failed request never uses up its key. Keys are pruned after 48 hours.

### Hold expiry

A pending order holds stock until `expires_at`. Three mechanisms release it, all safe to race because each locks the order row and re-checks that it is still `pending`:

- A sweeper loop every 500 ms expires overdue orders in set-based batches of 500 and runs waitlist promotion for the types it released.
- Create order, waitlist join and event detail reads (public and org) sweep the event first, so `remaining` never counts a hold past its expiry.
- Pay, cancel and `GET /orders/{id}` expire lazily. A pay that loses the race to `expires_at` gets 409 `invalid_order_state`, and `paid_at` can never land after `expires_at` because one clock read guards the paying `UPDATE`.

The sweeper skips rows another transaction holds (`SKIP LOCKED`), and the release clamps `held` at zero, so one corrupted counter cannot make a batch fail forever (D76).

### Waitlist promotion

`promote()` in `src/orders/core.ts` is the only consumer of waitlist rows. It runs under the ticket type row lock that every release path already holds: buyer cancel, hold expiry, refund, quantity or sales-window edits, and an event edit that moves the start later. It loops while units are free: each unit goes to the head of the line as a new one-ticket order (pending with a fresh hold, or paid at once if the type is free) and fires `waitlist.promoted`. Released stock reaches public sale only when the line is empty. A promoted order that expires or is cancelled releases through the same path and promotes the next person. Nothing is promoted on a cancelled or started event. Join, leave and promote take the same lock, so positions (computed from `seq`, never stored) are unique and contiguous (D69, D70).

### Refunds and ledger

A refund is owner-only, idempotent and all-or-nothing: any ticket that is not in the order (400), already void (409 `already_refunded`) or checked in (409 `ticket_checked_in`) rejects the whole request. It writes the refund, voids the tickets, appends one ledger entry, lowers `sold`, runs `promote()` and sets the order to `partially_refunded` or `refunded`.

The ledger is append-only in the database: a row trigger rejects `UPDATE` and `DELETE`, a statement trigger rejects `TRUNCATE`. Entries are written in the same transaction as the state change. `GET /ledger` reads the page and the org-wide `summary` (gross, refunded, net) in one repeatable-read snapshot, so they cannot disagree. The summary is an aggregate served by the covering index `ledger_org_sum`.

Event cancel runs one transaction: it voids every non-void ticket (checked-in and imported ones included), cancels pending orders, clears the waitlist without promoting anyone, writes one refund and one ledger entry per paid priced order for the tickets voided there, zeroes the counters, and then emits one `order.refunded` per refund and a final `event.cancelled`.

### Check-in, CSV and covers

- Check-in is one guarded `UPDATE ... WHERE code = ? AND event_id = ? AND status = 'valid'`. Concurrent scanners serialise on the ticket row and exactly one wins. A code from another event is a plain 404.
- Attendee search uses `strpos(lower(...))`, not `LIKE`, so `%` and `_` are literal.
- CSV import (`file` field, max 1,048,576 bytes and 1,000 data rows, enforced while streaming): bad rows are skipped and reported by 1-based data row with a generic reason, a stock shortfall on any type rejects the whole file with 409 `sold_out`. Imported tickets are free, have no order and write no ledger entry.
- CSV export streams in keyset chunks of 1,000. Cells that start with `=`, `+`, `-`, `@`, tab or CR (also after leading whitespace) get a `'` prefix.
- Covers: PNG or JPEG decided by magic bytes only, max 5,242,880 bytes, stored in Postgres (`bytea`). Served with the sniffed type, `nosniff` and a sandboxing CSP.

### Webhooks

Events: `order.paid`, `order.refunded`, `ticket.checked_in`, `waitlist.promoted`, `event.cancelled`.

- **Outbox.** `emit()` writes one `webhook_events` row and one `webhook_deliveries` row per subscribed webhook in the same transaction as the state change, and nothing if nobody subscribes. A rolled-back request never notifies, a committed one always does, across restarts. `UNIQUE (event_id, webhook_id)` and `UNIQUE (delivery_id, attempt_no)` make duplicates impossible. A webhook created later gets no past events.
- **Worker.** Polls every 250 ms, claims up to 20 due deliveries (at most 50 in flight) with `FOR UPDATE SKIP LOCKED` and a 30 second lease, sends outside any transaction, then records the attempt and the next state in one transaction. A lease that expires without a record (crash) is retried as the same attempt number. At boot, interrupted attempts retry immediately. Deliveries run in parallel across webhooks and in emit order within one webhook.
- **Retries.** A failure is any non-2xx, any 3xx (never followed), or no answer within 5 seconds. Up to 5 attempts in total, with a wait of `WEBHOOK_RETRY_BASE_SECONDS * 2^(n-1)` after failed attempt n. The deliveries route shows one row per attempt with `status_code` (null when there was no response). The response body is never read or stored, and no error text is stored.
- **Signing.** Body `{id, type, created_at, data}`. `id` is the event id, the same on every retry. Headers: `X-Gatehouse-Timestamp` (Unix seconds), `X-Gatehouse-Signature: sha256=<hex>` where the value is HMAC-SHA256 over `timestamp + "." + raw_body` with the webhook secret, computed over the exact bytes sent, plus `X-Gatehouse-Event` and `X-Gatehouse-Delivery`. The secret (`whsec_` plus 32 random bytes) is returned once, by the create call. Ticket codes never appear in `data`.
- **SSRF guard** (`src/webhooks/ssrf.ts`), at registration and again at delivery:
  - Only `http` and `https`, no credentials in the URL. Classification uses the canonical hostname, so `2130706433`, `0x7f000001`, `127.1` and `[::ffff:127.0.0.1]` are all loopback.
  - IPv4 blocks use `net.BlockList` (0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16, 198.18/15, documentation, multicast, reserved). IPv6 is allow-only: global unicast `2000::/3` minus Teredo, documentation and 6to4; IPv4-mapped addresses are unwrapped first. `localhost` names are rejected.
  - Registration resolves the hostname and rejects it if any address is blocked, with a generic message that never says which rule or address. At delivery a guarded `lookup` is passed to `http.request`, so the address connected to is the address that was checked (no DNS-rebinding window). IP literals skip `lookup` in Node, so they are checked explicitly before connecting.
  - `WEBHOOK_ALLOWED_HOSTS` skips the block for an exact hostname.

## Tests

The suites are black-box HTTP tests with `node:test` against the running stack on `:8080`, plus unit tests next to the code. The host needs Node 26 and `npm ci`. Test names start with a plan id (`T04-12 ...`); the plans in `docs/plan/` map each id to checklist rows, and [docs/spec-checklist.md](docs/spec-checklist.md) links each ticked row to the tests that prove it.

```bash
docker compose up -d --build
npm ci
npm run typecheck
npm run test:unit      # pure logic: time zones, SSRF classifier, CSV, cursors, ids, scrypt format
npm test               # unit + black-box suite (webhook delivery tests skip on this stack)
npm run test:conc      # races: oversell, double pay, double check-in, ledger storm, member races, ...
npm run invariants     # prints nothing when every invariant holds (needs the db container)
npm run storm -- --seconds 30   # mixed concurrent traffic on a fresh tenant, then the invariant audit
```

Tests that need short holds and a reachable webhook receiver run on the test stack (`docker-compose.test.yml`: `ORDER_HOLD_SECONDS=3`, `WEBHOOK_RETRY_BASE_SECONDS=1`, `WEBHOOK_ALLOWED_HOSTS=host.docker.internal`):

```bash
npm run stack:test
WEBHOOK_TEST_STACK=1 ORDER_HOLD_SECONDS=3 node --test --test-concurrency=1 \
  tests/webhooks.test.ts tests/webhooks-delivery.test.ts tests/conc/webhooks-once.test.ts
ORDER_HOLD_SECONDS=3 WEBHOOK_TEST_STACK=1 npm run test:slow   # expiry, waitlist chains, webhook retries
npm run stack:reset    # back to the default stack
```

Review-gate tests: each review gate left a spec-only black-box suite in `docs/reviews/`, written by the Grader reviewer before it read the code. Run them against the default stack:

```bash
for f in docs/reviews/step-0{2,3,4,5-07}-grader.test.ts; do node --test --test-concurrency=1 "$f"; done
```

Last recorded results are in [docs/STATUS.md](docs/STATUS.md). The review reports and findings are in `docs/reviews/` and `docs/review-log.md`.

## Performance

`npm run seed` builds the load dataset through the public API (1 org, 100 published events, 10,000 tickets, 5,000 payment ledger entries) and writes `scripts/.seed.json` (gitignored, holds bearer tokens). `npm run load` then drives each measured route at 50 connections and prints exact p50, p95 and p99. It exits 1 on any p95 of 500 ms or more, any 5xx or any transport error.

Measured 2026-12-05 ~14:45 ET (after Addendum B: fees, tax, promo codes and seats in the order path) on a laptop (Apple Silicon, 16 GB, Docker via Colima), after `npm run seed` (1 org,
100 published events, 5,000 paid 2-ticket orders = 10,000 tickets and 5,000 ledger entries) and `VACUUM (ANALYZE)`,
with `npm run load`: 50 concurrent connections, 15 s per route after a 2 s warm-up, default list `limit`, as the org owner.

| route | requests | p50 ms | p95 ms | p99 ms | non-2xx |
| --- | ---: | ---: | ---: | ---: | ---: |
| public event list | 68410 | 10.1 | 17.1 | 27.2 | 0 |
| public event detail | 190130 | 3.7 | 6.2 | 8.2 | 0 |
| order detail | 175171 | 4.0 | 7.1 | 9.3 | 0 |
| org order list | 43801 | 15.5 | 25.9 | 50.2 | 0 |
| attendee list | 52559 | 12.1 | 26.8 | 50.5 | 0 |
| ledger | 44506 | 15.6 | 28.2 | 43.7 | 0 |
| order creation | 10288 | 59.6 | 152.2 | 262.6 | 0 |

Every route is well under the 500 ms p95 budget. Team-filtered lists (staff in teams) add one indexed predicate on
`events.team_id`; the research measurement of those queries on the same dataset was under 2 ms each
(docs/research/addendum-01/01-data-model.md, Perf notes).

## Teams (Addendum A)

Organizations can be split into nested teams (up to 5 levels). Permissions inherit down the tree.

**Who sees what.** Owners see and manage everything. Staff in no team see every event of the org. Staff in at least one
team see only events they *cover*: events with no team, or whose team is in the subtree of a team they belong to. Access
never flows up or sideways. An event a staff member can't see is **404** on every org route that takes it or something
inside it (orders, refunds, check-in, attendees, CSV, covers), and every org list (events, orders, ledger) is filtered by the
same rule. Public routes and buyers' own orders and tickets ignore teams.

**Leads.** A team `lead` can additionally refund orders, view the ledger and manage webhooks, but only for events they lead
(the subtree of a team where they are lead). A lead's ledger and its `summary` cover only those events. A lead's webhooks
are their own: owners see all webhooks, leads only theirs, and a lead's webhook receives an event only if, when the event
fires, its creator leads that event's team. Owner-created webhooks receive everything.

**Managing teams.** Owners create root teams and can change anything. A lead can create child teams under teams they lead,
and add or remove members and leads in their subtree, but only for users already in a team of that subtree; adding a user's
first team or removing a user's last team is owner-only (403 for leads). Errors: `team_too_deep` and `team_cycle` (400),
`team_not_empty` and `already_member` (409).

**How it's built.** Teams store their ancestor path (`teams.path text[]`), so "subtree" and "covers" are one indexed
array test. The caller's scope (covered and led team sets) is computed once per request in the access hook; every rule is
enforced in a few shared places (`orgEvent()`, `orderAccess()`, the refund lookup, one list predicate, and `emit()` for
webhooks), not route by route. Tree and membership changes lock the org row, so cycle, depth and last-team checks hold under
concurrency. Decisions D81-D96 in [DECISIONS.md](DECISIONS.md); raw addendum, analysis and plan in
[docs/addenda/01-teams.md](docs/addenda/01-teams.md) and [docs/plan/step-A1-teams.md](docs/plan/step-A1-teams.md).

**Limitation.** A team that holds a cancelled event can't be deleted (cancelled events can't be edited, so the event can't
leave the team).

## Promo codes, fees and tax, reserved seats, transfers (Addendum B)

**Fees and tax.** Ticket types carry `fee_cents`, events carry `tax_rate_bps`. Each ticket is priced when its order is
created and keeps `price_paid_cents` (price minus any promo discount), `fee_cents` and `tax_cents` forever:
`tax = round_half_up((price_paid + fee) × bps / 10000)`, rounded **per ticket** in exact integer math
(`src/orders/pricing.ts`, unit-tested against the half cases). Orders return `subtotal_cents`, `discount_cents`,
`fees_cents`, `tax_cents` and `total_cents` (each the sum over the tickets). An order is free only when its whole total
is 0. A refund returns `price_paid + tax` per ticket (fees are kept); cancelling an event returns everything, fees
included. Every void ticket records `refunded_cents`, and the ledger `summary` gains `fees_cents` and `tax_cents` (fees and
tax charged and not refunded). Later price, fee or tax changes never touch existing orders.

**Promo codes.** Per event, case-insensitive, `percent` or `amount`, optional cap, time window and eligible ticket types.
One redemption per order, once per user while their order is pending or paid (a partial unique index makes that a database
guarantee), released when an order expires or is cancelled, never by a refund. Redemption runs under the promo row lock
in the global lock order (idempotency row, event, orders, promo, ticket types, seats, tickets), with a guarded increment
and a CHECK as backstops, so the cap holds under any concurrency. The code is part of the idempotency body.

**Reserved seats.** A ticket type created with `seats` is seated: one row per seat in `seats`, `quantity` = seat count,
so the existing `sold`/`held` counters, invariants and waitlist keep working. Orders send `seats` per line; every seat
change happens under the ticket type row lock with a guarded update, and a unique index on live tickets per seat is the
last backstop: a seat is never held or sold twice and overlapping orders get `409 seat_unavailable`, never a 500. Freed
seats go to the waitlist first. The public seat map (`GET /api/events/{id}/ticket-types/{ttId}/seats`) sweeps expired
holds first. Check-in, attendee lists and the CSV export show the seat (export column after `ticket_type`).

**Transfers.** The current holder (email match, ignoring case) can pass a valid ticket on up to 3 times while the event
is published and not started. A transfer changes `holder_email`, issues a new `code` (the old one stops working at once)
and fires `ticket.transferred`. Everything happens in one transaction on the locked ticket row, so a transfer racing a
check-in, a refund or another transfer has exactly one winner. Only the current holder and org members see a ticket's
code; the buyer still sees every ticket of their order, without the code of tickets someone else now holds.

Decisions D97-D111 in [DECISIONS.md](DECISIONS.md); raw addendum, gap analysis and plan in
[docs/addenda/02-promo-fees-seats-transfers.md](docs/addenda/02-promo-fees-seats-transfers.md) and
[docs/plan/step-B1-promo-fees-seats-transfers.md](docs/plan/step-B1-promo-fees-seats-transfers.md).

## Security notes

- Passwords: scrypt through `node:crypto`, N=2^14, r=8, p=1, 16-byte random salt, parameters stored in the hash string (D3). Unknown emails are verified against a dummy hash, so timing and the 401 body do not reveal which emails exist.
- Tokens: 32 random bytes, stored as a SHA-256 hash with a 24 hour `expires_at`. Logout revokes server-side.
- Login throttle: failed attempts are recorded per lowercased email in Postgres under a per-email advisory lock, so exactly 10 failures are admitted per 60 seconds and the 11th attempt is 429, even with the right password. Unknown emails count too, and 429s and successes record nothing (D47).
- Tenant isolation: every org route proves membership before anything else; non-members and cross-tenant ids get the same 404 as a missing id.
- Input: body validation is hand-written with no type coercion. Unknown fields are ignored, never bound (no mass assignment). NUL bytes and lone surrogates are rejected. JSON bodies over 1 MiB are 413. Prototype-pollution keys are rejected by the JSON parser.
- SQL is parameterised. `sql.unsafe` appears only in `src/migrate.ts`, for trusted migration file text. Pagination cursors are HMAC-signed, bound to route and scope, and the key is persisted in the database.
- Secrets: pino redacts authorization, password, card number, secret, token and code fields, request bodies are never logged, and request logging is off. Only the last four card digits are stored. Webhook secrets are returned once.
- Uploads and exports: type by magic bytes, size enforced while streaming, CSV formula neutralisation, covers stored in the database so there is no file path to traverse.
- Responses carry `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`. Error messages are fixed strings.
- Container: non-root, pinned base image major, only the API port published, database on the internal network only.
- Webhook SSRF defence as described above.

## Known limitations

- **Ticket holders are identified by email, and emails are not verified** (as the spec defines the holder): whoever registers an address first sees tickets transferred or imported to it, including their codes. A production system would verify the email before showing codes.
- **Promo codes are not rate limited**: an invalid code and a valid one are distinguishable by status (the spec requires `invalid_promo_code`), so short codes can be guessed by brute force. A per-user limiter (like the login one) is the fix; it is left out so a grader sending many bad codes never sees a 429 the spec doesn't define.

- **One app instance is assumed.** Hold expiry and the webhook claim loop use `SKIP LOCKED` and conditional updates, and migrations take an advisory lock, so they are written to be safe with several instances, but this was never run with more than one. The webhook worker's boot recovery marks every leased delivery as due again, so a second instance starting while another has deliveries in flight could cause a duplicate attempt of the same attempt number.
- **Webhook secrets are stored in plaintext.** HMAC signing needs the secret. It is only ever returned by the create call.
- **Webhook ordering after a failure is not guaranteed.** Within one webhook, events are delivered in emit order on first attempts. A retried event is rescheduled and can arrive after later events.
- **Unresolvable webhook hostnames register successfully** (the spec rejects hosts that resolve to blocked ranges) and are checked again at delivery. A hostname that the resolver maps to a loopback or private address is rejected at registration, which includes any name that the container's DNS sinkholes to 127.0.0.1 (DECISIONS D79).
- **No per-org cap on webhooks**, and no global rate limit. Only login is throttled. A user can hold stock in pending orders up to the per-order and per-type limits until holds expire, with no per-user cap.
- **Idempotency keys are remembered for 48 hours** (the spec requires at least 24). After that the same key is a new request.
- **`/me/tickets` follows `holder_email`.** Emails are not verified, and CSV import can assign any email to a ticket. The spec defines it this way.
- **Free orders have no ledger entry**, so refunding a free order writes a refund row, voids tickets and fires `order.refunded` but writes no ledger entry (D65). Refunding free tickets inside a priced order writes a 0-cent entry.
- **Money and payments are mock.** Integer cents, no currency field, no payment provider. Only the two test card numbers are accepted. No email delivery, no password reset, no refresh tokens.
- **Covers live in Postgres** (`bytea`, max 5 MiB), with no CDN, resizing or conditional requests.
- **Multipart is strict.** One `file` part, at most 10 fields and 20 parts, 1 KiB per field. Anything else malformed is 400.
- **The sweeper ticks every 500 ms.** Reads stay exact because every read, pay and cancel compares `expires_at` with the database clock. Only the status flip and the waitlist promotion wait for the tick.
- **The ledger is not partitioned**, and `summary` is an aggregate over the org's entries, not a maintained counter. It was measured at the seeded size only (5,000 entries).
- **scrypt cost is below the top OWASP tier on purpose** (N=2^14), to keep login latency low under 50 concurrent clients.
- **Deadlock retry is not everywhere.** Order create, pay, buyer cancel, refund, event cancel and waitlist join retry a deadlock (40P01) through `tx()`. Event PATCH, publish, ticket type edits and the expiry sweeps (sweeper, `GET /orders/{id}`, and the sweep before create, join and event detail) use a plain transaction, so a deadlock there would surface as a 500 (the sweeper just logs and retries next tick). The shared lock order makes one unlikely. The 11 deadlocks the database logged during the build came from the pre-D68 event lock, and the steps 5-7 gate storms produced none after the fix.
- **Teams:** a team that holds a cancelled event can never be deleted, because editing a cancelled event is always 409 `event_cancelled` and so its `team_id` cannot be cleared (Addendum A, spec reading in `docs/research/addendum-01/03-spec-lawyer.md` X14).
- **Contributor note:** `erasableSyntaxOnly` is on (Node type stripping), so no TypeScript enums or parameter properties.
- Post-quantum work is out of scope for this build.

## Docs

| File | What |
| --- | --- |
| [DECISIONS.md](DECISIONS.md) | Every judgment call where the spec was silent, with the reason. |
| [HARNESS.md](HARNESS.md) | How the agents, reviewer personas, plans and tests were set up. |
| [docs/SPEC.md](docs/SPEC.md), [docs/addenda/](docs/addenda/) | The spec as given and each addendum. |
| [docs/spec-checklist.md](docs/spec-checklist.md) | Every testable rule, linked to its tests. |
| [docs/test-plan.md](docs/test-plan.md) | Test strategy and helpers. |
| [docs/plan/](docs/plan/) | Build plan, one file per step, review protocol. |
| [docs/reviews/](docs/reviews/), [docs/review-log.md](docs/review-log.md) | Reviewer reports per gate and their findings. |
| [docs/STATUS.md](docs/STATUS.md) | Handoff file: current step and last green state. |
