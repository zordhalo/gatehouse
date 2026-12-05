# Spec checklist (traceability matrix)

Source: `docs/SPEC.md`. Flags: **[C]** concurrency-sensitive, **[S]** security-sensitive.
Columns to fill while building: Impl (done?) and Test (`file:line`). Tick `[x]` only when a test proves it.
Addenda: append new sections at the bottom as `ADD-n.x`, never renumber. A row changed by an addendum is edited in place and marked `(changed by ADD-n)`.

Status after step 8: 273 of 289 base rows ticked, each with the tests that prove it (`file:line`). Unticked base rows say why (manual-only, cut, or waiting for step 9 or 10). Tests marked `T08-*` that need the webhook receiver run on the test stack (see README). Addendum A (teams): 45 of 46 `ADD-1` rows ticked. Addendum B (promo, fees and tax, seats, transfers): 83 of 84 `ADD-2` rows ticked. Unticked rows say why.

## G. Global contract
- [x] G1 `GET /api/health` -> 200 `{"status":"ok"}`, ready < 60s after `docker compose up` -- tests: tests/health.test.ts:9
- [ ] G2 Data survives `docker compose restart` (volume for pg) -- manual only (docs/STATUS.md, 12:10: restart and db restart checked by hand); tests/slow/expiry.test.ts:127 covers an api restart mid-hold, no test restarts the db
- [ ] G3 `down -v` then `up` gives clean state (migrations run at boot) -- manual only (docs/STATUS.md, 12:10); tests/health.test.ts:67 checks migrations ran once, not a `down -v` cycle
- [x] G4 Listens on :8080, all routes under `/api` -- tests: tests/health.test.ts:9
- [x] G5 JSON in/out except CSV, image bytes, multipart -- tests: tests/health.test.ts:9, src/app.test.ts:81
- [x] G6 Money integer cents everywhere -- tests: tests/ticket-types.test.ts:44
- [x] G7 Timestamps UTC ISO-8601 with `Z` -- tests: tests/events.test.ts:29
- [x] G8 IDs opaque, unguessable [S] -- tests: tests/orders.test.ts:27
- [x] G9 `Authorization: Bearer <token>` -- tests: src/app.test.ts:171, tests/auth.test.ts:271
- [ ] G10 Env vars read in `src/config.ts`: `ORDER_HOLD_SECONDS`=600, `WEBHOOK_RETRY_BASE_SECONDS`=2, `WEBHOOK_ALLOWED_HOSTS`="" (defaults set in `docker-compose.yml`) -- `src/config.ts` and `docker-compose.yml` reviewed by hand; no config unit test (T01 `src/config.test.ts` was not written); tests/harness.test.ts:55 covers the test override only
- [x] G11 Every non-2xx body is `{"error":{"code","message"}}` -- tests: src/app.test.ts:58, src/app.test.ts:67, tests/helpers.test.ts:69
- [x] G12 Status map: 400 invalid input, 401 auth, 402 payment, 403 forbidden-but-visible, 404 missing-or-invisible, 409 state, 413 too large, 429 rate limited -- tests: src/app.test.ts:126, tests/health.test.ts:21
- [x] G13 Cross-tenant access is always 404, never 403 [S] -- tests: tests/orgs.test.ts:170
- [x] G14 Multi-error precedence 401 > 404 > 403 > 400 > 409 -- tests: tests/orgs.test.ts:87, tests/members.test.ts:121, tests/members.test.ts:148
- [x] G15 Codes exactly as table: 400 `validation_error` `invalid_local_time` `invalid_card` `max_per_order_exceeded` `unsupported_media_type`; 401 `unauthenticated`; 402 `payment_declined`; 403 `forbidden`; 404 `not_found`; 409 `email_taken` `slug_taken` `already_member` `last_owner` `no_ticket_types` `event_cancelled` `quantity_below_sold` `sold_out` `sales_closed` `idempotency_conflict` `invalid_order_state` `already_refunded` `ticket_checked_in` `not_sold_out` `already_on_waitlist` `already_checked_in` `ticket_void`; 413 `payload_too_large`; 429 `rate_limited` -- tests: src/app.test.ts:58
- [x] G16 Any 400 without a specific code is `validation_error` -- tests: src/app.test.ts:81
- [x] G17 Unknown route / wrong method -> 4xx JSON envelope (404 `not_found` / 405 treated as 404 envelope), never HTML or 500 -- tests: tests/health.test.ts:21
- [x] G18 Malformed JSON, wrong types, huge strings, unexpected fields -> 4xx, never 500/crash [S] -- tests: tests/auth.test.ts:116, tests/auth.test.ts:142, tests/events.test.ts:314
- [x] G19 Body present but content-type not JSON on JSON routes -> 400 `validation_error` (decision) -- tests: tests/auth.test.ts:142

## P. Pagination (applies to every list route, see L1..L13)
- [x] P1 `?limit` default 50 -- tests: src/http/pagination.test.ts:9
- [x] P2 `limit` > 100 treated as 100 -- tests: src/http/pagination.test.ts:9
- [x] P3 `limit` < 1 -> 400 (also 0, negative, non-numeric: decision -> 400) -- tests: src/http/pagination.test.ts:9
- [x] P4 `?cursor` server-issued opaque; forged/garbage -> 400 -- tests: src/http/pagination.test.ts:16
- [x] P5 Response `{items, next_cursor: string|null}`; last page `null` -- tests: src/http/pagination.test.ts:27
- [x] P6 Oldest first, stable under equal timestamps (tiebreak id) -- tests: src/http/pagination.test.ts:27
- [x] P7 Paging through all pages yields every item exactly once, also while rows insert [C] -- tests: src/http/pagination.test.ts:27
- [x] P8 Ledger list returns `{items, next_cursor, summary}` -- tests: tests/ledger.test.ts:97

List routes using P: L1 `GET /orgs`, L2 `/orgs/{id}/members`, L3 `/orgs/{id}/events`, L4 `GET /events`, L5 `/me/orders`, L6 `/me/tickets`, L7 `/orgs/{id}/orders`, L8 `/orgs/{id}/ledger`, L9 `.../attendees`, L10 `/orgs/{id}/webhooks`, L11 `.../webhooks/{id}/deliveries`, L12/L13 anything an addendum adds.

## A. Auth (`/api/auth/*`, `/api/me`)
- [x] A1 `POST /auth/register` {email,password,name} -> 201 `{user, token}` -- tests: tests/auth.test.ts:35, tests/conc/orders.test.ts:48, tests/csv-export.test.ts:57
- [x] A2 Password length 10..1024 else 400 `validation_error`; missing/non-string fields 400 -- tests: tests/auth.test.ts:69, tests/auth.test.ts:87
- [x] A3 Email format validated 400; name required non-empty (bound length, decision) -- tests: tests/auth.test.ts:87, tests/auth.test.ts:97, tests/auth.test.ts:106
- [x] A4 Duplicate email -> 409 `email_taken`, case-insensitive (`A@x.com` vs `a@x.com`) [C: parallel register same email -> one 201, rest 409; unique index on lower(email)] -- tests: tests/auth.test.ts:125, tests/conc/auth.test.ts:15
- [x] A5 Password stored as scrypt/argon2/bcrypt only [S] -- tests: tests/auth.test.ts:200, tests/auth.test.ts:325
- [x] A6 `user` objects never contain password hash or token [S] -- tests: tests/auth.test.ts:48
- [x] A7 `POST /auth/login` -> 200 `{user, token}`; email case-insensitive -- tests: tests/auth.test.ts:134, tests/auth.test.ts:156, tests/auth.test.ts:167
- [x] A8 Login failure 401 `unauthenticated`, identical message/shape whether email exists or not [S] -- tests: tests/auth.test.ts:174, tests/auth.test.ts:182
- [ ] A9 Timing parity unknown email vs wrong password (run hash on dummy) [S] -- no test: the timing-statistics test (T02-15) was cut; the dummy-hash path is in `src/auth/routes.ts` (D48)
- [x] A10 >10 failed logins for one email in 60s -> 429 `rate_limited` for that email, even with correct password, until window passes [S][C] -- tests: tests/auth.test.ts:207, tests/auth.test.ts:213, tests/auth.test.ts:245
- [x] A11 Rate limit is per email, not global; unknown emails also counted (no oracle) [S] -- tests: tests/auth.test.ts:221, tests/auth.test.ts:239
- [x] A12 Tokens expire after 24h (401 after); implement `expires_at` server side -- tests: tests/auth.test.ts:307
- [x] A13 `POST /auth/logout` -> 204; that token then 401 on every route [S] -- tests: tests/auth.test.ts:295
- [x] A14 Logout without/with bad token -> 401 -- tests: tests/auth.test.ts:271, tests/auth.test.ts:295
- [x] A15 `GET /me` -> 200 `{user}`; no token / bad / expired / logged-out -> 401 `unauthenticated` -- tests: tests/auth.test.ts:263, tests/auth.test.ts:271, tests/orgs.test.ts:87
- [x] A16 Tokens unguessable (>=128 bit), stored hashed [S] -- tests: tests/auth.test.ts:325, tests/auth.test.ts:338
- [x] A17 Auth header malformed (`Basic x`, empty Bearer) -> 401 -- tests: tests/auth.test.ts:271

## O. Orgs and members
- [x] O1 `POST /orgs` {name,slug} -> 201 `{org}`; creator becomes owner -- tests: tests/orgs.test.ts:29
- [x] O2 Slug regex `^[a-z0-9-]{3,40}$` else 400; duplicate -> 409 `slug_taken` [C: parallel same slug -> one 201] -- tests: tests/orgs.test.ts:47, tests/orgs.test.ts:62, tests/conc/members.test.ts:54
- [x] O3 Name required non-empty, bounded -- tests: tests/orgs.test.ts:72
- [x] O4 `GET /orgs` -> paginated orgs caller belongs to, each with `role` -- tests: tests/orgs.test.ts:104, tests/orgs.test.ts:118, tests/orgs.test.ts:146
- [x] O5 `GET /orgs/{orgId}` member -> 200 `{org}`; non-member or unknown id -> 404 [S] -- tests: tests/orgs.test.ts:170, tests/members.test.ts:35
- [x] O6 `GET /orgs/{orgId}/members` member -> paginated `{user, role}` (any role can view) -- tests: tests/orgs.test.ts:118, tests/orgs.test.ts:146, tests/members.test.ts:17
- [x] O7 `POST /orgs/{orgId}/members` owner, {email, role} -> 201 `{user, role}` -- tests: tests/members.test.ts:58
- [x] O8 Staff adding member -> 403; non-member -> 404 [S] -- tests: tests/members.test.ts:35, tests/members.test.ts:78
- [x] O9 Email must be an existing user else 404 `not_found` -- tests: tests/members.test.ts:88
- [x] O10 Already member (any role) -> 409 `already_member` [C] -- tests: tests/members.test.ts:109, tests/conc/members.test.ts:46
- [x] O11 `role` must be `owner|staff` else 400 -- tests: tests/members.test.ts:88
- [x] O12 `PATCH .../members/{userId}` owner {role} -> 200 `{user, role}`; non-member user -> 404 -- tests: tests/members.test.ts:132, tests/members.test.ts:148
- [x] O13 `DELETE .../members/{userId}` owner -> 204; non-member user -> 404 -- tests: tests/members.test.ts:179
- [x] O14 Removing or demoting last owner -> 409 `last_owner` -- tests: tests/members.test.ts:166, tests/members.test.ts:194
- [x] O15 Two owners demoting each other simultaneously -> at most one succeeds, org keeps >= 1 owner [C] (lock org row / `FOR UPDATE` on owner rows in tx) -- tests: tests/conc/members.test.ts:9
- [x] O16 Parallel remove of both owners likewise [C] -- tests: tests/conc/members.test.ts:28
- [x] O17 Owner may remove self if another owner exists -- tests: tests/members.test.ts:179
- [x] O18 Responses never leak hashes/tokens [S] -- tests: tests/auth.test.ts:48, tests/members.test.ts:17
- [x] O19 Org ids guessable? no, opaque [S] -- tests: src/lib/ids.test.ts:6

## E. Events
- [x] E1 `POST /orgs/{orgId}/events` owner/staff -> 201 `{event}` status `draft` -- tests: tests/events.test.ts:29, tests/events.test.ts:153, tests/events.test.ts:170
- [x] E2 Body: title, description, timezone, starts_at_local, ends_at_local; missing/wrong type -> 400 `validation_error`; bounded lengths (changed by ADD-2) -- tests: tests/events.test.ts:50, tests/pricing.test.ts:31
- [x] E3 `timezone` IANA; unknown -> 400 `validation_error` (validated by shape regex + `Intl.DateTimeFormat`; conversion by Temporal with Intl fallback) -- tests: src/lib/time.test.ts:23, tests/events.test.ts:73
- [x] E4 Local times are offset-less `YYYY-MM-DDTHH:mm`; offset/`Z` suffix or bad format -> 400 `validation_error` (decision: seconds optional) -- tests: src/lib/time.test.ts:29, tests/events.test.ts:85
- [x] E5 Nonexistent local time (DST gap, e.g. `2027-03-14T02:30` Toronto) -> 400 `invalid_local_time` -- tests: src/lib/time.test.ts:7, tests/events.test.ts:96, tests/events.test.ts:285
- [x] E6 Ambiguous local time (fall back) -> earlier occurrence -- tests: src/lib/time.test.ts:7, tests/events.test.ts:108
- [x] E7 Response includes `starts_at_local`, `ends_at_local`, `starts_at`, `ends_at` (UTC `Z`) -- tests: tests/events.test.ts:29, tests/events.test.ts:108, tests/events.test.ts:125
- [x] E8 `ends_at` must be after `starts_at` else 400 (equal -> 400) -- tests: tests/events.test.ts:144, tests/events.test.ts:300
- [x] E9 `cover_url` in event objects, null when no cover -- tests: tests/events.test.ts:29
- [x] E10 `GET /orgs/{orgId}/events` member, all statuses, paginated; attendee/non-member -> 404 [S] (changed by ADD-1) -- tests: tests/events.test.ts:181
- [x] E11 `GET /orgs/{orgId}/events/{eventId}` member -> `{event, ticket_types}` any status; event from another org (same id, wrong org in path) -> 404 [S] (changed by ADD-1) -- tests: tests/events.test.ts:214, tests/events.test.ts:241
- [x] E12 `PATCH` owner/staff changes only sent fields; other fields untouched; re-validates tz/local/ends>starts using merged values; empty body ok (decision) -- tests: tests/events.test.ts:264, tests/events.test.ts:300, tests/events.test.ts:314
- [x] E13 PATCH changing timezone alone recomputes UTC from stored local times (decision) -- tests: tests/events.test.ts:285, tests/conc/events.test.ts:45, tests/conc/events.test.ts:63
- [x] E14 `POST .../publish` owner/staff -> 200 `{event}`; needs >= 1 ticket type else 409 `no_ticket_types` -- tests: tests/events.test.ts:342, tests/conc/events.test.ts:22, tests/conc/events.test.ts:33
- [x] E15 Publish already-published -> 200 unchanged (idempotent, no new state) -- tests: tests/events.test.ts:342, tests/conc/events.test.ts:22
- [x] E16 `POST .../cancel` owner only (staff 403) -> 200 `{event}` -- tests: tests/events.test.ts:379, tests/conc/events.test.ts:75
- [x] E17 Edit/publish/cancel of cancelled event, or add/edit its ticket types -> 409 `event_cancelled` (re-cancel too) -- tests: tests/events.test.ts:360, tests/ticket-types.test.ts:118, tests/conc/events.test.ts:75
- [x] E18 Precedence on cancelled event: 401/404/403/400 beat 409 (e.g. staff cancel of cancelled event -> 403, invalid body PATCH on cancelled -> 400) -- tests: tests/events.test.ts:379, tests/events.test.ts:401, tests/conc/events.test.ts:96
- [x] E19 Cancel: voids every non-void ticket incl. checked-in [C] -- tests: tests/event-cancel.test.ts:35, tests/event-cancel.test.ts:63, tests/conc/checkin.test.ts:75
- [x] E20 Cancel: refunds every paid-for ticket, writes `refund` ledger entries, fires `order.refunded` webhooks [C] (changed by ADD-2) -- tests: tests/event-cancel.test.ts:35, tests/pricing.test.ts:408
- [x] E21 Cancel: cancels pending orders (releases hold), clears waitlist (no promotions) -- tests: tests/event-cancel.test.ts:76, tests/event-cancel.test.ts:91
- [x] E22 Cancel: fires `event.cancelled` webhook -- tests: tests/event-cancel.test.ts:104
- [x] E23 Cancel allowed on drafts and on already-started events; permanent -- tests: tests/events.test.ts:379, tests/events.test.ts:425, tests/event-cancel.test.ts:125
- [x] E24 Free (price 0) tickets: voided, no refund ledger entry (amount 0 -> no entry; decision) -- tests: tests/event-cancel.test.ts:168
- [x] E25 Concurrent buy/pay/refund/check-in during cancel leaves ledger consistent (see LG6) [C] -- tests: tests/conc/event-cancel.test.ts:16, tests/conc/event-cancel.test.ts:71, tests/conc/csv-cover.test.ts:55
- [x] E26 No delete route (DELETE -> 404/405 envelope) -- tests: tests/events.test.ts:415
- [x] E27 Member vs attendee: attendee on `/orgs/{id}/events*` -> 404 [S] -- tests: tests/events.test.ts:241, tests/attendees.test.ts:156

## T. Ticket types
- [x] T1 `POST .../ticket-types` owner/staff -> 201 `{ticket_type}` (changed by ADD-2) -- tests: tests/ticket-types.test.ts:25, tests/ticket-types.test.ts:71, tests/ticket-types.test.ts:118, tests/seats.test.ts:14, tests/pricing.test.ts:31
- [x] T2 `price_cents` int 0..100,000,000 (reject floats, strings, negatives) -> 400 -- tests: tests/ticket-types.test.ts:44
- [x] T3 `quantity` int 1..1,000,000 -> 400 (changed by ADD-2) -- tests: tests/ticket-types.test.ts:52, tests/seats.test.ts:37
- [x] T4 `max_per_order` int 1..1000, default 10 -- tests: tests/ticket-types.test.ts:25, tests/ticket-types.test.ts:60
- [x] T5 `sales_start`/`sales_end` UTC timestamps, each optional; invalid -> 400; end <= start -> 400 (decision) -- tests: src/lib/time.test.ts:29, tests/ticket-types.test.ts:84, tests/ticket-types.test.ts:171
- [x] T6 No `sales_end` -> open until event starts; sales ALWAYS close at event start -- tests: tests/ticket-types.test.ts:84, tests/ticket-types.test.ts:109
- [x] T7 Responses include `remaining` = quantity - sold - held by pending orders (non-expired) (changed by ADD-2) -- tests: tests/ticket-types.test.ts:25, tests/ticket-types.test.ts:232, tests/seats.test.ts:14
- [x] T8 `PATCH .../ticket-types/{ttId}` -> 200 `{ticket_type}`; partial -- tests: tests/ticket-types.test.ts:133, tests/ticket-types.test.ts:232
- [x] T9 Lowering `quantity` below sold+held -> 409 `quantity_below_sold` [C: race with order create; lock tt row] -- tests: tests/ticket-types.test.ts:185, tests/ticket-types.test.ts:250, tests/conc/events.test.ts:118
- [x] T10 Ticket type of other event/org in path -> 404 [S] -- tests: tests/ticket-types.test.ts:205
- [x] T11 Name required; unique per event? (needed for CSV import by name; decision: unique case-insensitive per event, 409? spec has no code -> allow duplicates, import matches first/ambiguous = row error) -- tests: tests/ticket-types.test.ts:71
- [x] T12 `remaining` counts expired-but-unswept holds as released (compute with `expires_at > now()`) [C] -- tests: tests/slow/expiry.test.ts:28
- [x] T13 Refunds/cancel/expiry increase `remaining` immediately -- tests: tests/slow/expiry.test.ts:28

## PU. Public routes
- [x] PU1 `GET /events` no auth -> paginated published events only -- tests: tests/public-events.test.ts:15, tests/public-events.test.ts:33, tests/public-events.test.ts:89
- [x] PU2 `?org={slug}` filters; unknown slug -> empty list, 200 -- tests: tests/public-events.test.ts:49
- [x] PU3 `GET /events/{eventId}` -> `{event, ticket_types}` published only; draft/cancelled/unknown -> 404 (changed by ADD-2) -- tests: tests/public-events.test.ts:127, tests/pricing.test.ts:59
- [x] PU4 Public responses expose no org-internal data (no drafts, no member info) [S] -- tests: tests/public-events.test.ts:33, tests/public-events.test.ts:148
- [ ] PU5 Public list p95 < 500ms on 100 events (index on status, starts) -- open: step 9 (load)
- [x] PU6 Does a cancelled event vanish from public list? yes (404 on detail, hidden in list) -- tests: tests/public-events.test.ts:15, tests/public-events.test.ts:162, tests/conc/events.test.ts:133

## OR. Orders
- [x] OR1 `POST /events/{eventId}/orders` auth; body `items:[{ticket_type_id, quantity}]`; header `Idempotency-Key` -> 201 `{order, tickets}` -- tests: tests/orders.test.ts:27
- [x] OR2 Draft/cancelled/unknown event -> 404 (also: a member of the org still 404 on draft via this route) -- tests: tests/orders.test.ts:100
- [x] OR3 Validation: items non-empty array, quantity int >= 1 (bounded), ticket_type_id string -> else 400 -- tests: tests/orders.test.ts:219
- [x] OR4 Ticket type not belonging to this event -> 400 `validation_error` -- tests: tests/orders.test.ts:143
- [x] OR5 Same ticket type lines summed; sum > `max_per_order` -> 400 `max_per_order_exceeded` -- tests: tests/orders.test.ts:159
- [x] OR6 All-or-nothing: any line unfillable -> nothing held, 409 `sold_out` [C] -- tests: tests/orders.test.ts:202
- [x] OR7 Outside sales window or event started -> 409 `sales_closed` -- tests: tests/orders.test.ts:188
- [x] OR8 Success holds inventory for `ORDER_HOLD_SECONDS`; response has `expires_at` (UTC Z) -- tests: tests/orders.test.ts:27
- [x] OR9 Total 0 -> created `paid` directly, tickets issued, NO ledger entry, no hold (changed by ADD-2) -- tests: tests/orders.test.ts:70, tests/pricing.test.ts:208
- [x] OR10 Mixed order with a free and a paid line: total > 0 -> pending (decision) -- tests: tests/orders.test.ts:85
- [x] OR11 Never oversell under N parallel creates (qty=K, N>K clients) [C] -- tests: tests/conc/orders.test.ts:18
- [x] OR12 Parallel multi-line orders on overlapping ticket types: no deadlock (lock tt rows in id order) [C] -- tests: tests/conc/orders.test.ts:48
- [x] OR13 Order object fields: id, user, event, items, total_cents, status, expires_at, (card_last4) (changed by ADD-2) -- tests: tests/orders.test.ts:27, tests/pricing.test.ts:261
- [x] OR14 Order creation with pending state does not yet issue paid tickets (tickets list empty or pending tickets; decision, document) -- tests: tests/orders.test.ts:27
- [x] OR15 Waitlisted ticket type: public buy only when waitlist empty (see WL13) [C] -- tests: tests/waitlist-promotion.test.ts:81
- [x] OR16 Precedence: 401 > 404 event > 400 body/idem key > 409 sold_out/sales_closed. Note `max_per_order_exceeded` 400 beats 409s -- tests: tests/orders.test.ts:170
- [x] OR17 `total_cents` = sum(price*qty), integer, bounded no overflow (use bigint) (changed by ADD-2) -- tests: tests/orders.test.ts:281, tests/pricing.test.ts:226

## ID. Idempotency (orders and refunds)
- [x] ID1 Header required, 1..255 printable ASCII (0x20..0x7E) else 400 `validation_error` -- tests: tests/orders.test.ts:301, tests/refunds.test.ts:240
- [x] ID2 Scoped per user (same key, two users = independent) -- tests: tests/orders.test.ts:395
- [x] ID3 Remembered >= 24h -- tests: tests/orders.test.ts:427
- [x] ID4 Same key + same body -> replay original response, same status code, no new order -- tests: tests/orders.test.ts:318
- [x] ID5 Body equivalence ignores line order and line splitting (canonicalise: sum per ticket type, sort) (changed by ADD-2) -- tests: tests/orders.test.ts:356, tests/seats.test.ts:192, tests/promo.test.ts:558
- [x] ID6 Same key + different body -> 409 `idempotency_conflict` -- tests: tests/orders.test.ts:374
- [x] ID7 Failed request (4xx/5xx) does not consume key (do not store failures) [C] -- tests: tests/orders.test.ts:407, tests/conc/orders.test.ts:107, tests/refunds.test.ts:281
- [x] ID8 Concurrent same-key requests -> exactly one order, others replay or wait (unique(user,key) + lock) [C] -- tests: tests/conc/orders.test.ts:76
- [x] ID9 Replay of a since-paid order returns the ORIGINAL response (pending snapshot), not current state -- tests: tests/orders.test.ts:318
- [x] ID10 Replay of a free (paid) order returns 201 same body -- tests: tests/orders.test.ts:318
- [x] ID11 Key reuse across different event ids with same items -> conflict (event is part of body identity; decision) -- tests: tests/orders.test.ts:374
- [x] ID12 Refund idempotency: same key same body -> same response, never refunds twice [C]; different ticket_ids set same key -> 409 `idempotency_conflict` -- tests: tests/refunds.test.ts:254, tests/refunds.test.ts:269, tests/conc/refunds.test.ts:45

## PAY. Payments
- [x] PAY1 `POST /orders/{orderId}/pay` buyer, {card_number} -> 200 `{order, tickets}` -- tests: tests/payments.test.ts:25
- [x] PAY2 `4242424242424242` succeeds; `4000000000000002` -> 402 `payment_declined`, order stays `pending`, hold not released; any other value -> 400 `invalid_card` (non-string, wrong length, spaces: decision -> invalid_card) -- tests: tests/payments.test.ts:25, tests/payments.test.ts:68, tests/payments.test.ts:82
- [x] PAY3 Order not `pending` -> 409 `invalid_order_state` -- tests: tests/payments.test.ts:96
- [x] PAY4 Pay after `expires_at` -> 409 `invalid_order_state` even if status row still `pending` [C] -- tests: tests/slow/expiry.test.ts:87, tests/slow/expiry.test.ts:56
- [x] PAY5 Double pay (parallel) -> exactly one 200, one ledger `payment`, one set of tickets [C] -- tests: tests/conc/orders.test.ts:133
- [x] PAY6 Success: one `payment` ledger entry = order total, one ticket per unit, status `paid`, fires `order.paid` (changed by ADD-2) -- tests: tests/payments.test.ts:25, tests/pricing.test.ts:374
- [x] PAY7 Full card number never stored or logged; `card_last4` only [S] -- tests: tests/payments.test.ts:141
- [x] PAY8 Declined card repeatable; decline writes no ledger entry -- tests: tests/payments.test.ts:68
- [x] PAY9 Pay by non-buyer: member of event's org -> 403; anyone else -> 404 [S] (changed by ADD-1) -- tests: tests/payments.test.ts:128
- [x] PAY10 Pay vs cancel race, pay vs expiry, pay vs refund-of-event-cancel: one winner, ledger consistent [C] -- tests: tests/conc/orders.test.ts:144, tests/conc/event-cancel.test.ts:40
- [x] PAY11 Pay on cancelled event's order (cancelled by event cancel) -> 409 `invalid_order_state` -- tests: tests/payments.test.ts:96, tests/event-cancel.test.ts:152
- [x] PAY12 Precedence: 401, 404 (not buyer, non-member), 403 (member non-buyer), 400 (card invalid), 409 (state). Note: card validity (400) comes before state (409) -- tests: tests/payments.test.ts:115

## OC. Order cancel, expiry, view
- [x] OC1 `POST /orders/{id}/cancel` buyer -> 200 `{order}` status `cancelled`; inventory released immediately -- tests: tests/payments.test.ts:160
- [x] OC2 Not pending -> 409 `invalid_order_state`; after `expires_at` -> 409 `invalid_order_state` -- tests: tests/payments.test.ts:174, tests/slow/expiry.test.ts:56
- [x] OC3 Cancel by non-buyer: member 403, others 404 [S] (changed by ADD-1) -- tests: tests/payments.test.ts:189
- [x] OC4 Unpaid past `expires_at` -> `expired`, inventory released; expiry enforced lazily on read AND by a sweeper [C] -- tests: tests/slow/expiry.test.ts:87, tests/slow/expiry.test.ts:28
- [x] OC5 `GET /orders/{id}` -> `{order, tickets}`; buyer, or owner/staff of event's org; others 404 [S] (changed by ADD-1) -- tests: tests/order-reads.test.ts:20, tests/order-reads.test.ts:43
- [x] OC6 Order status values: pending paid cancelled expired partially_refunded refunded -- tests: tests/orders.test.ts:27, tests/refunds.test.ts:62
- [x] OC7 `GET /me/orders` paginated, caller's orders only (changed by ADD-2) -- tests: tests/order-reads.test.ts:63, tests/pricing.test.ts:261
- [x] OC8 `GET /me/tickets` paginated, tickets where `holder_email` = caller email (case-insensitive) incl. imported tickets -- tests: tests/order-reads.test.ts:94
- [x] OC9 `GET /orgs/{orgId}/orders` owner/staff paginated, orders for org events; attendee/non-member 404 [S] (changed by ADD-1) -- tests: tests/order-reads.test.ts:113
- [x] OC10 Expired order shows `expired` immediately on GET after expiry (not stale `pending`) [C] -- tests: tests/conc/orders.test.ts:180, tests/slow/expiry.test.ts:28
- [x] OC11 Released inventory from cancel/expiry goes to waitlist first (WL10) -- tests: tests/waitlist-promotion.test.ts:21, tests/slow/waitlist-chain.test.ts:27
- [x] OC12 Tickets: code >= 128 bits CSPRNG, unique, never sequential [S] -- tests: tests/payments.test.ts:48
- [x] OC13 `holder_email` defaults to buyer email -- tests: tests/orders.test.ts:27, tests/orders.test.ts:55
- [x] OC14 Ticket code visible to buyer and org staff only [S] (changed by ADD-2) -- tests: tests/order-reads.test.ts:43, tests/transfers.test.ts:144, tests/transfers.test.ts:171

## RF. Refunds
- [x] RF1 `POST /orgs/{orgId}/orders/{orderId}/refunds` owner, {ticket_ids}, `Idempotency-Key` -> 201 `{refund, order}` (changed by ADD-1) -- tests: tests/refunds.test.ts:29
- [x] RF2 Staff -> 403; non-member 404; order of another org (path mismatch) 404 [S] (changed by ADD-1) -- tests: tests/refunds.test.ts:220
- [x] RF3 Order must be `paid` or `partially_refunded` else 409 `invalid_order_state` -- tests: tests/refunds.test.ts:125
- [x] RF4 Amount = sum of those tickets' prices (cents) (changed by ADD-2) -- tests: tests/refunds.test.ts:72, tests/pricing.test.ts:374, tests/pricing.test.ts:442
- [x] RF5 Refunded tickets -> `void`; inventory released (-> waitlist first) -- tests: tests/refunds.test.ts:291, tests/waitlist-promotion.test.ts:38
- [x] RF6 Order -> `refunded` if all tickets void, else `partially_refunded` -- tests: tests/refunds.test.ts:52, tests/refunds.test.ts:62
- [x] RF7 Ticket from another order -> 400 `validation_error`; empty/non-array/dupe ids -> 400 -- tests: tests/refunds.test.ts:143, tests/refunds.test.ts:178
- [x] RF8 Ticket already void -> 409 `already_refunded`; checked-in -> 409 `ticket_checked_in` -- tests: tests/refunds.test.ts:196
- [x] RF9 Any ticket fails -> nothing refunded (atomic) -- tests: tests/refunds.test.ts:143, tests/refunds.test.ts:208, tests/conc/refunds.test.ts:58
- [x] RF10 Idempotent (ID12); one `refund` ledger entry per refund; fires `order.refunded` -- tests: tests/refunds.test.ts:254, tests/refunds.test.ts:305, tests/conc/refunds.test.ts:45
- [x] RF11 Concurrent refunds of same ticket (different keys) -> one 201, other 409 `already_refunded` [C] -- tests: tests/conc/refunds.test.ts:22
- [x] RF12 Refund vs check-in race on same ticket: one wins [C] -- tests: tests/conc/checkin.test.ts:47
- [x] RF13 Refund of free-order tickets: amount 0, no ledger entry? (decision; keep ledger balanced) -- tests: tests/refunds.test.ts:90, tests/refunds.test.ts:111
- [x] RF14 Precedence on refund: 404 > 403 > 400 (ticket from other order, bad key) > 409 -- tests: tests/refunds.test.ts:170, tests/refunds.test.ts:220
- [x] RF15 Idempotency-Key required on refund too, same format rules (ID1) -- tests: tests/refunds.test.ts:240

## LG. Ledger
- [x] LG1 `GET /orgs/{orgId}/ledger` owner only (staff 403, non-member 404) -> `{items, next_cursor, summary}` (changed by ADD-1) -- tests: tests/ledger.test.ts:22
- [x] LG2 Entry: org, order, type `payment|refund`, amount_cents, created_at -- tests: tests/ledger.test.ts:33
- [x] LG3 `summary` = `{gross_cents, refunded_cents, net_cents, fees_cents, tax_cents}` over the WHOLE org regardless of page/limit (changed by ADD-1) (changed by ADD-2) -- tests: tests/ledger.test.ts:59, tests/pricing.test.ts:566, tests/pricing.test.ts:509
- [x] LG4 Append-only: no update/delete path; DB trigger blocks it [S] -- tests: tests/ledger.test.ts:124
- [x] LG5 `gross_cents` = sum of payment entries = total of every order ever paid, whatever status now -- tests: tests/ledger.test.ts:82, tests/conc/ledger-storm.test.ts:72
- [x] LG6 `refunded_cents` = total price of every ticket voided by refund or event cancel; checked after concurrent buy+refund [C] (changed by ADD-2) -- tests: tests/conc/ledger-storm.test.ts:72, tests/pricing.test.ts:454, tests/pricing.test.ts:509
- [x] LG7 `net = gross - refunded` -- tests: tests/ledger.test.ts:59
- [ ] LG8 Summary computed with an index-backed SUM (5k entries, p95 < 500ms); no full scan per request -- open: step 9 (load)
- [x] LG9 Summary and items consistent inside one snapshot (single tx / REPEATABLE READ) [C] -- tests: tests/conc/ledger-storm.test.ts:102
- [x] LG10 Free orders write no ledger entries -- tests: tests/orders.test.ts:70, tests/refunds.test.ts:111, tests/ledger.test.ts:82

## WL. Waitlist
- [x] WL1 `POST /events/{eventId}/ticket-types/{ttId}/waitlist` auth -> 201 `{position}` -- tests: tests/waitlist.test.ts:11
- [x] WL2 Needs published, not-started event (else 404 / 409 `sales_closed`), tt of that event (else 404) -- tests: tests/waitlist.test.ts:57, tests/waitlist.test.ts:85, tests/waitlist-promotion.test.ts:197
- [x] WL3 `remaining` must be 0 else 409 `not_sold_out` -- tests: tests/waitlist.test.ts:22, tests/waitlist.test.ts:37
- [x] WL4 Already on list -> 409 `already_on_waitlist` [C: parallel join same user] -- tests: tests/waitlist.test.ts:48, tests/conc/waitlist.test.ts:45
- [x] WL5 Position starts at 1, FIFO (created_at, then id) -- tests: tests/waitlist.test.ts:11, tests/conc/waitlist.test.ts:29
- [x] WL6 Positions shift when anyone ahead leaves or is promoted -- tests: tests/waitlist.test.ts:121
- [x] WL7 `DELETE .../waitlist` -> 204; not on list -> 404 -- tests: tests/waitlist.test.ts:130
- [x] WL8 `GET .../waitlist/me` -> 200 `{position}`; not on list -> 404 -- tests: tests/waitlist.test.ts:145
- [x] WL9 Promotion on inventory release (cancel, expiry, refund, order of event-cancel excluded): first in line gets `pending` order for 1 ticket, hold `ORDER_HOLD_SECONDS`; removed from list; fires `waitlist.promoted` [C] -- tests: tests/slow/waitlist-chain.test.ts:27, tests/waitlist-promotion.test.ts:21, tests/slow/waitlist-chain.test.ts:40
- [x] WL10 Each released unit promotes exactly one person; releasing 3 units promotes 3 (or fewer if list shorter) -- tests: tests/waitlist-promotion.test.ts:49, tests/waitlist-promotion.test.ts:61, tests/waitlist-promotion.test.ts:81
- [x] WL11 Free ticket type: promoted order is `paid` (as free order), tickets issued, no ledger -- tests: tests/waitlist-promotion.test.ts:97
- [x] WL12 Promoted order expiring/cancelled -> next in line promoted (chain) [C] -- tests: tests/waitlist-promotion.test.ts:131, tests/slow/waitlist-chain.test.ts:49
- [x] WL13 Released inventory goes to public sale only when waitlist empty: public order for that tt gets `sold_out` while waitlist non-empty and no remaining [C] -- tests: tests/waitlist-promotion.test.ts:162, tests/waitlist-promotion.test.ts:173
- [x] WL14 Promotion must not race with new public order stealing the unit [C] (do both under the tt row lock) -- tests: tests/conc/waitlist.test.ts:56
- [x] WL15 Promoted user's order has no Idempotency-Key conflict; order appears in `/me/orders` -- tests: tests/waitlist-promotion.test.ts:116, tests/waitlist-promotion.test.ts:145
- [x] WL16 Event cancel clears waitlist and does not promote -- tests: tests/waitlist-promotion.test.ts:184

## CI. Check-in, attendees
- [x] CI1 `POST .../events/{eventId}/check-in` owner/staff {code} -> 200 `{ticket}` with `status checked_in`, `checked_in_at` (changed by ADD-2) -- tests: tests/checkin.test.ts:17, tests/seats.test.ts:303
- [x] CI2 Already checked in -> 409 `already_checked_in`; two scanners same moment -> exactly one 200 [C] -- tests: tests/checkin.test.ts:43, tests/conc/checkin.test.ts:22
- [x] CI3 Void ticket -> 409 `ticket_void` -- tests: tests/checkin.test.ts:56
- [x] CI4 Unknown code or ticket of different event -> 404 `not_found` -- tests: tests/checkin.test.ts:65
- [x] CI5 Attendee/non-member -> 404/403 per rule (non-member 404, attendee 404) [S] -- tests: tests/checkin.test.ts:102
- [x] CI6 Code lookup constant-time-ish, indexed, no enumeration oracle [S] -- tests: tests/checkin.test.ts:65
- [x] CI7 Fires `ticket.checked_in` webhook exactly once (no code in payload) -- tests: tests/checkin.test.ts:140
- [x] CI8 Check-in on pending/unpaid order tickets impossible (no tickets issued until paid) -- tests: tests/orders.test.ts:27, tests/orders.test.ts:55, tests/checkin.test.ts:125
- [x] CI9 Missing/non-string `code` -> 400 -- tests: tests/checkin.test.ts:85
- [x] AT1 `GET .../attendees` owner/staff paginated tickets with holder and status; includes holder name+email, ticket_type, status, checked_in_at (changed by ADD-2) -- tests: tests/attendees.test.ts:20, tests/transfers.test.ts:171, tests/seats.test.ts:303
- [x] AT2 `?q=` case-insensitive substring on holder name OR email; `%` `_` literal [S] -- tests: tests/attendees.test.ts:76, tests/attendees.test.ts:101
- [x] AT3 `q` with regex/SQL chars safe; very long q -> 4xx or empty, not 500 [S] -- tests: tests/attendees.test.ts:116
- [x] AT4 Holder name for buyer tickets = buyer name; for imported = CSV name -- tests: tests/attendees.test.ts:20
- [ ] AT5 Attendee list p95 < 500ms with 10k tickets (indexes on event_id,created_at,id) -- open: step 9 (load)

## CSV. Import and export
- [x] CSV1 `POST .../attendees/import` multipart `file` -> 200 `{imported, errors}` -- tests: tests/csv-import.test.ts:22, tests/csv-import.test.ts:230
- [x] CSV2 Header `email,name,ticket_type` (UTF-8, BOM tolerated, CRLF/LF, quoted fields with commas/newlines) -- tests: tests/csv-import.test.ts:40
- [x] CSV3 `ticket_type` = ticket type NAME of this event -- tests: tests/csv-import.test.ts:22
- [x] CSV4 Each valid row -> one complimentary ticket: price 0, no order, no ledger entry, holder = row -- tests: tests/csv-import.test.ts:22
- [x] CSV5 Invalid rows skipped, reported `errors:[{row, reason}]` with `row` 1-based data row; valid rows still imported (bad email, empty name, unknown ticket type, wrong column count) -- tests: tests/csv-import.test.ts:70, tests/csv-import.test.ts:94
- [x] CSV6 Valid rows need more than `remaining` for any tt -> whole import 409 `sold_out`, nothing created [C: under row lock] -- tests: tests/csv-import.test.ts:131, tests/conc/csv-cover.test.ts:23
- [x] CSV7 Imported tickets count against `remaining` -- tests: tests/csv-import.test.ts:148
- [x] CSV8 File > 1,048,576 bytes OR > 1,000 data rows -> 413 `payload_too_large` (enforce while streaming) -- tests: tests/csv-import.test.ts:165
- [x] CSV9 Missing `file` field / not multipart -> 400 -- tests: tests/csv-import.test.ts:189
- [x] CSV10 Imported tickets get unguessable codes -- tests: tests/csv-import.test.ts:22
- [x] CSV11 Cancelled event import -> 409 `event_cancelled` (decision) -- tests: tests/csv-import.test.ts:216
- [x] CSV12 Duplicate rows (same email) each issue a ticket (decision) -- tests: tests/csv-import.test.ts:248
- [x] CSV13 `GET .../attendees.csv` owner/staff -> 200 `text/csv` -- tests: tests/csv-export.test.ts:26
- [x] CSV14 Columns `ticket_id,email,name,ticket_type,seat,status,checked_in_at`; every ticket, every status (changed by ADD-2) -- tests: tests/csv-export.test.ts:26, tests/seats.test.ts:320
- [x] CSV15 Formula-injection safe: cells starting `= + - @ \t \r` neutralised; quotes/commas/newlines escaped (RFC 4180) [S] -- tests: tests/csv-export.test.ts:57, tests/csv-export.test.ts:96
- [x] CSV16 Export streams/handles 10k rows quickly -- tests: tests/csv-export.test.ts:125

## CV. Cover images
- [x] CV1 `PUT .../cover` owner/staff multipart `file` -> 200 `{cover_url}` -- tests: tests/cover.test.ts:19
- [x] CV2 PNG/JPEG by magic bytes, ignoring filename and Content-Type; else 400 `unsupported_media_type` (GIF, SVG, HTML named .png) [S] -- tests: tests/cover.test.ts:49
- [x] CV3 > 5,242,880 bytes -> 413 `payload_too_large` (limit enforced in stream) -- tests: tests/cover.test.ts:86
- [x] CV4 `GET /events/{eventId}/cover` public for published events -> 200 bytes with correct Content-Type (`image/png`|`image/jpeg`); draft/cancelled/no cover -> 404 -- tests: tests/cover.test.ts:19, tests/cover.test.ts:113
- [x] CV5 New upload replaces old -- tests: tests/cover.test.ts:99
- [x] CV6 `X-Content-Type-Options: nosniff` on image responses [S] -- tests: tests/cover.test.ts:19
- [x] CV7 No path traversal: store in DB bytea or random filename [S] -- tests: tests/cover.test.ts:157
- [x] CV8 Event objects carry `cover_url` (null if none) -- tests: tests/cover.test.ts:19
- [x] CV9 Draft event cover upload allowed for staff; cancelled -> 409 `event_cancelled` (decision) -- tests: tests/cover.test.ts:134

## W. Webhooks
- [x] W1 `POST /orgs/{orgId}/webhooks` owner {url, events:[...]} -> 201 `{webhook, secret}`; secret shown only here (changed by ADD-1) -- tests: tests/webhooks.test.ts:20
- [x] W2 `events` subset of: order.paid order.refunded ticket.checked_in waitlist.promoted event.cancelled ticket.transferred; unknown/empty -> 400 (changed by ADD-2) -- tests: tests/webhooks.test.ts:112, tests/transfers.test.ts:188, docs/reviews/addendum-02-grader.test.ts:1190
- [x] W3 URL only http/https else 400 -- tests: tests/webhooks.test.ts:157
- [x] W4 Host resolving to loopback/private/link-local/metadata (127/8, 10/8, 172.16/12, 192.168/16, 169.254/16 incl 169.254.169.254, ::1, fc00::/7, fe80::/10, 0.0.0.0, IPv4-mapped IPv6, decimal/hex/octal IP forms, `localhost`) -> 400 at registration [S] -- tests: tests/webhooks.test.ts:186, src/webhooks/ssrf.test.ts:5, tests/webhooks.test.ts:189, tests/webhooks.test.ts:192
- [x] W5 Exception: hostname in `WEBHOOK_ALLOWED_HOSTS`, exact match, case-insensitive [S] -- tests: tests/webhooks.test.ts:213, tests/webhooks-delivery.test.ts:297
- [x] W6 Same checks at DELIVERY time (DNS rebinding): resolve, then connect to the resolved IP [S] -- tests: tests/webhooks-delivery.test.ts:297, src/webhooks/ssrf.test.ts:29
- [x] W7 `GET /orgs/{orgId}/webhooks` owner, paginated, no secrets [S] (changed by ADD-1) -- tests: tests/webhooks.test.ts:36, tests/webhooks.test.ts:218
- [x] W8 `DELETE .../webhooks/{id}` -> 204; stops future deliveries; foreign id 404 (changed by ADD-1) -- tests: tests/webhooks.test.ts:281
- [x] W9 `GET .../webhooks/{id}/deliveries` owner paginated attempts `{status_code|null, created_at, ...}`; one row per attempt (changed by ADD-1) -- tests: tests/webhooks-delivery.test.ts:89
- [x] W10 Staff -> 403, non-member -> 404 [S] (changed by ADD-1) -- tests: tests/webhooks.test.ts:65, tests/webhooks.test.ts:75
- [x] W11 Delivery `POST` JSON `{id, type, created_at, data}`; `id` unique per event, SAME on every retry -- tests: tests/webhooks-delivery.test.ts:22
- [x] W12 `data` = API-shaped objects (`{"order": {...}}`); ticket codes never included [S] -- tests: tests/webhooks-delivery.test.ts:22, tests/webhooks-delivery.test.ts:209
- [x] W13 Headers `X-Gatehouse-Timestamp` (Unix s) and `X-Gatehouse-Signature: sha256=<hex>` = HMAC-SHA256(secret, `ts + "." + raw_body`); sign the exact bytes sent -- tests: tests/webhooks-delivery.test.ts:45
- [x] W14 Async: never delays/fails the triggering request (outbox row in the same tx, worker delivers) -- tests: tests/webhooks-delivery.test.ts:266
- [x] W15 Failure = non-2xx, redirect (not followed), or no response in 5s -- tests: tests/slow/webhooks-retry.test.ts:69
- [x] W16 Up to 5 total attempts; wait `BASE * 2^(attempt-1)` after each failed attempt (2,4,8,16 s by default) -- tests: tests/slow/webhooks-retry.test.ts:33
- [x] W17 Exactly one logical delivery per subscribed webhook per trigger, even under concurrency and app restart [C] (outbox unique(webhook,event), `FOR UPDATE SKIP LOCKED`, persisted next_attempt_at) (changed by ADD-1) -- tests: tests/conc/webhooks-once.test.ts:20
- [ ] W18 Pending deliveries resume after restart (worker polls DB) -- no test: restart-survival rows T08-55/56 were not written (outbox and boot recovery are in `src/webhooks/worker.ts`, D78); T05-51 is skipped for the same reason
- [x] W19 Events fire: `order.paid` on pay (and free orders? decision: yes incl. free + promoted free); `order.refunded` per refund and per cancel-refund; `ticket.checked_in`; `waitlist.promoted`; `event.cancelled` -- tests: tests/payments.test.ts:213, tests/orders.test.ts:70, tests/refunds.test.ts:305
- [x] W20 Webhook created after an event does not receive past events -- tests: tests/payments.test.ts:213, tests/webhooks-delivery.test.ts:248
- [x] W21 Webhook secret >= 128 bit random, stored (needed to sign) but never logged/returned again [S] -- tests: tests/webhooks.test.ts:36
- [x] W22 Response bodies from receivers never echoed/stored beyond status code (no SSRF read-back) [S] -- tests: tests/slow/webhooks-retry.test.ts:167
- [x] W23 Deliveries to unreachable hosts do not block worker (per-delivery timeout, concurrency) -- tests: tests/slow/webhooks-retry.test.ts:124

## N. Non-functional and security
- [ ] N1 p95 < 500ms at 50 concurrent clients on: public event list, public event detail, order detail, org order list, attendee list, ledger, order creation. Dataset: 1 org, 100 events, 10k tickets, 5k ledger entries; default limit -- open: step 9 (load), p95 table goes in README `<!-- P95_TABLE -->`
- [x] N2 No secrets in logs or responses (passwords, tokens, webhook secrets, card numbers) [S] -- tests: tests/auth.test.ts:48, tests/webhooks.test.ts:36
- [x] N3 No hardcoded credentials in repo; config via compose env [S] -- tests: tests/harness.test.ts:101
- [x] N4 Survives malformed input with 4xx (bad JSON, wrong types, huge strings, unexpected fields, null bytes, deep nesting, huge arrays) [S] -- tests: tests/health.test.ts:31, tests/orders.test.ts:249
- [x] N5 Body size limit on JSON (e.g. 1 MiB) -> 413 `payload_too_large` [S] -- tests: src/app.test.ts:107
- [x] N6 Mass assignment: unknown fields ignored/rejected, never set role/org_id/status/price via body [S] -- tests: src/app.test.ts:117, tests/orders.test.ts:267
- [x] N7 IDOR sweep: every `{id}` route with another tenant's id -> 404 [S] -- tests: tests/order-reads.test.ts:135, tests/ledger.test.ts:152
- [x] N8 Security headers (nosniff, no stack traces, no `X-Powered-By`) [S] -- tests: src/app.test.ts:139, tests/health.test.ts:9
- [x] N9 Error messages never leak SQL/stack/paths [S] -- tests: src/app.test.ts:67
- [x] N10 Overselling, double payment, double check-in, ledger balance under load (the 15 point block) [C] -- tests: tests/conc/ledger-storm.test.ts:72
- [x] N11 DB pool sized for 50+ concurrent; no connection leaks on error paths -- tests: tests/health.test.ts:60
- [x] N12 CORS decision documented (none needed) -- tests: tests/health.test.ts:21
- [x] N13 Unicode/emoji in names, 10k-char strings -> 400 not 500, null byte `\u0000` -> 400 (Postgres rejects) [S] -- tests: tests/csv-export.test.ts:96
- [x] N14 Integer overflow: huge numbers, `1e309`, floats in cents fields -> 400 -- tests: tests/orders.test.ts:281
- [ ] N15 Docker: runs as non-root, pinned images, db port not published (optional) -- manual only (docs/STATUS.md, 12:10: uid 1000, only 8080 published)
- [ ] N16 `docker compose up` readiness: api waits for db (healthcheck + depends_on condition) -- manual only: compose `depends_on: condition: service_healthy` and the db healthcheck, boot checked by hand

## Docs and submission (not hidden-test, 10 pts + speed)
- [ ] S1 Public GitHub repo, link emailed to pierresarrailh@gmail.com before 19:00 with name in subject -- open: freeze checklist (plan step 10)
- [ ] S2 `README.md`: architecture, how to run tests, known limitations -- open: README is being finished in step 10
- [ ] S3 `HARNESS.md`: agent setup + where harness files live (files included) -- open: HARNESS.md is being finished in step 10
- [ ] S4 `DECISIONS.md`: every judgment call where spec silent -- open: DECISIONS.md consolidation in step 10
- [ ] S5 First commit after 10:45; last commit <= 19:00 ET (earlier = more speed points, needs >= 80% tests) -- open: checked at freeze with git log
- [x] S6 Own tests in repo and runnable via documented command -- tests: tests/harness.test.ts:18

## Count by flag (update when rows change)
Concurrency [C]: A4 A10 O2 O10 O15 O16 P7 E19 E20 E25 T9 T12 OR6 OR11 OR12 OR15 ID7 ID8 ID12 PAY4 PAY5 PAY10 OC4 OC10 RF11 RF12 LG6 LG9 WL4 WL9 WL10 WL12 WL13 WL14 CI2 CSV6 W17 N10
Security [S]: see tags above; run the `security-reviewer` agent against W4-W6, A5-A11, CV2, CSV15, AT2, N2-N9, N13.

## ADD-1. Addendum A: Teams (received 12:59 ET)
Source: `docs/addenda/01-teams.md`. Classification and flags: `docs/research/addendum-01/03-spec-lawyer.md` section 1 (row numbers C1 to C46 match). Contradictions with the base spec and DECISIONS are in its section 2: the addendum wins, and the base rows it changes are marked `(changed by ADD-1)` above. Precedence stays 401 > 404 > 403 > 400 > 409. Tick a row only when a test named `ADD-1.x ...` proves it.
Kinds: NEW route, CHANGED rule, NEW error code, NEW rule, CLARIFICATION.
- [x] ADD-1.1 `POST /orgs/{orgId}/teams`, body `name`, optional `parent_team_id`, `201 {team}` [S] (NEW route) -- tests: tests/teams.test.ts:20, tests/teams.test.ts:52, docs/reviews/addendum-01-grader.test.ts:42
- [x] ADD-1.2 `GET /orgs/{orgId}/teams`, any org member, paginated, items `id`, `name`, `parent_team_id` [S] (NEW route) -- tests: tests/teams.test.ts:150, tests/teams.test.ts:166, tests/teams.test.ts:183
- [x] ADD-1.3 `PATCH /orgs/{orgId}/teams/{teamId}`, org owner, `name`/`parent_team_id` either or both, `200 {team}` [C][S] (NEW route) -- tests: tests/teams.test.ts:39, tests/teams.test.ts:200, tests/teams.test.ts:259
- [x] ADD-1.4 `DELETE /orgs/{orgId}/teams/{teamId}`, org owner, `204` [C] (NEW route) -- tests: tests/teams.test.ts:291, tests/teams.test.ts:302, tests/conc/teams.test.ts:85
- [x] ADD-1.5 `GET .../teams/{teamId}/members`, any org member, paginated `{user, role}` [S] (NEW route) -- tests: tests/teams.test.ts:468, tests/teams.test.ts:482, tests/teams.test.ts:490
- [x] ADD-1.6 `POST .../teams/{teamId}/members`, `user_id`, `role` (`lead`/`member`), `201 {team_id, user, role}` [C][S] (NEW route) -- tests: tests/teams.test.ts:356, tests/teams.test.ts:385, tests/conc/teams.test.ts:199
- [x] ADD-1.7 `DELETE .../teams/{teamId}/members/{userId}`, `204` [C][S] (NEW route) -- tests: tests/teams.test.ts:512, tests/teams.test.ts:522, tests/teams.test.ts:560
- [x] ADD-1.8 Events gain optional `team_id`, settable on create and update, returned on every event object; null = no team [S] (CHANGED rule (event schema, create/PATCH, every DTO incl. public and webhook)) -- tests: tests/teams-visibility.test.ts:27, tests/teams-visibility.test.ts:56, tests/teams-visibility.test.ts:121
- [x] ADD-1.9 Definition: subtree = team + descendants (CLARIFICATION) -- tests: tests/teams.test.ts:84, tests/teams-visibility.test.ts:300, tests/teams-leads.test.ts:247
- [x] ADD-1.10 Definition: user **covers** an event if it has no team, or its team is in the subtree of a team the user belongs to [S] (CLARIFICATION (core predicate)) -- tests: tests/teams-visibility.test.ts:213, tests/teams-visibility.test.ts:266, tests/teams-visibility.test.ts:300
- [x] ADD-1.11 Definition: user **leads** an event if its team is in the subtree of a team where they are `lead`; nobody leads a no-team event [S] (CLARIFICATION (core predicate)) -- tests: tests/teams-leads.test.ts:19, tests/teams-leads.test.ts:31, tests/teams-visibility.test.ts:136
- [x] ADD-1.12 Rule 1: must already be an org member to join a team, otherwise 404 [S] (CHANGED rule (404 on missing org membership)) -- tests: tests/teams.test.ts:375, tests/conc/teams.test.ts:225, docs/reviews/addendum-01-grader.test.ts:198
- [x] ADD-1.13 Rule 2: owners keep full access; owners may belong to teams, nothing changes [S] (CLARIFICATION) -- tests: tests/teams-visibility.test.ts:317, tests/teams.test.ts:576, docs/reviews/addendum-01-grader.test.ts:470
- [x] ADD-1.14 Rule 3: staff in no team keep current access to every event [S] (CLARIFICATION) -- tests: tests/teams-visibility.test.ts:99, tests/teams-visibility.test.ts:317, tests/teams-visibility.test.ts:102
- [x] ADD-1.15 Rule 4: staff in at least one team can only see and manage events they cover [S] (CHANGED rule (events, ticket types, orders, attendees, ...)) -- tests: tests/teams-visibility.test.ts:266, tests/teams-visibility.test.ts:351, tests/teams-visibility.test.ts:378
- [x] ADD-1.16 Rule 5: a lead can additionally refund, view ledger, manage webhooks, only for events they lead [S] (CHANGED rule (3 owner-only permissions)) -- tests: tests/teams-leads.test.ts:19, tests/teams-leads.test.ts:73, tests/teams-leads.test.ts:168
- [x] ADD-1.17 Rule 6: a `member` has staff access limited by rule 4 (CLARIFICATION) -- tests: tests/teams-leads.test.ts:42, tests/teams-visibility.test.ts:300, docs/reviews/addendum-01-grader.test.ts:495
- [x] ADD-1.18 Rule 7: access never flows up or sideways [S] (CLARIFICATION) -- tests: tests/teams-visibility.test.ts:300, tests/teams-leads.test.ts:31, docs/reviews/addendum-01-grader.test.ts:623
- [x] ADD-1.19 Rule 8: invisible events are 404 (not 403) on every route that takes an event or something inside it [S] (CHANGED rule (404 over 403, incl. owner-only routes for staff)) -- tests: tests/teams-visibility.test.ts:266, tests/teams-visibility.test.ts:278, tests/teams-visibility.test.ts:294
- [x] ADD-1.20 Rule 8: event lists, attendee lists, order lists, ledger, CSV exports filtered by the same rule [S] (CHANGED rule (list filtering)) -- tests: tests/teams-visibility.test.ts:351, tests/teams-visibility.test.ts:378, tests/teams-visibility.test.ts:406
- [x] ADD-1.21 Rule 9: public routes and buyers' own orders/tickets unaffected [S] (CLARIFICATION) -- tests: tests/teams-visibility.test.ts:436, tests/teams-visibility.test.ts:460, docs/reviews/addendum-01-grader.test.ts:453
- [x] ADD-1.22 Only org owners create root teams; a lead of a team or any ancestor creates child teams under it [S] (NEW rule (403 matrix)) -- tests: tests/teams.test.ts:78, tests/teams.test.ts:84, tests/teams.test.ts:92
- [x] ADD-1.23 Owners add/remove team members anywhere (NEW rule) -- tests: tests/teams.test.ts:356, tests/teams.test.ts:512, tests/teams.test.ts:576
- [x] ADD-1.24 Lead adds/removes members and leads in any team in their subtree [S] (NEW rule) -- tests: tests/teams.test.ts:412, tests/teams.test.ts:429, tests/teams.test.ts:522
- [x] ADD-1.25 Lead can only add users who are already in a team of that subtree [S] (NEW rule) -- tests: tests/teams.test.ts:412, tests/teams.test.ts:418, docs/reviews/addendum-01-grader.test.ts:235
- [x] ADD-1.26 Only an owner can add a user to their first team or remove them from their last; a lead gets 403, also removing themselves [C][S] (NEW rule) -- tests: tests/teams.test.ts:418, tests/teams.test.ts:530, tests/conc/teams.test.ts:183
- [x] ADD-1.27 User in several teams, one role each; adding an existing member -> 409 `already_member`, whatever the role [C] (NEW rule (error reuse)) -- tests: tests/teams.test.ts:385, tests/teams.test.ts:403, tests/conc/teams.test.ts:199
- [x] ADD-1.28 Removing a user who isn't in the team -> 404 (NEW rule) -- tests: tests/teams.test.ts:560, docs/reviews/addendum-01-grader.test.ts:222
- [x] ADD-1.29 Removing a user from the org removes them from all teams [C] (CHANGED rule (org member DELETE)) -- tests: tests/teams.test.ts:596, tests/conc/teams.test.ts:225, docs/reviews/addendum-01-grader.test.ts:271
- [x] ADD-1.30 Deleting a team removes its memberships [C][S] (NEW rule) -- tests: tests/teams.test.ts:291, tests/teams.test.ts:346, tests/conc/teams.test.ts:131
- [x] ADD-1.31 Leaving the last team -> rule 3 applies again (intended); org removal doesn't count [S] (CLARIFICATION) -- tests: tests/teams.test.ts:346, tests/teams.test.ts:512, tests/teams-visibility.test.ts:326
- [x] ADD-1.32 Staff without the right to manage a team -> 403; teams of other orgs -> 404 [S] (NEW rule) -- tests: tests/teams.test.ts:242, tests/teams.test.ts:335, tests/teams.test.ts:633
- [x] ADD-1.33 Event `team_id` must be a team of the same org, otherwise 404 [S] (NEW rule) -- tests: tests/teams-visibility.test.ts:70, tests/teams-visibility.test.ts:182, docs/reviews/addendum-01-grader.test.ts:318
- [x] ADD-1.34 On create: staff in teams: no team or any team whose events they would cover; staff in no team: any team of the org [S] (NEW rule) -- tests: tests/teams-visibility.test.ts:84, tests/teams-visibility.test.ts:93, tests/teams-visibility.test.ts:99
- [x] ADD-1.35 Changing `team_id` needs owner, or leading the current AND new team; leads can't move to no team; others 403 if they can see the event [S] (NEW rule) -- tests: tests/teams-visibility.test.ts:121, tests/teams-visibility.test.ts:136, tests/teams-visibility.test.ts:146
- [x] ADD-1.36 Lead can refund orders for events they lead via the existing refund route [S] (CHANGED rule) -- tests: tests/teams-leads.test.ts:19, tests/teams-leads.test.ts:54, tests/teams-leads.test.ts:99
- [x] ADD-1.37 Lead can view the ledger; only entries for events they lead; `summary` covers the same entries [S] (CHANGED rule (summary no longer "whole org")) -- tests: tests/teams-leads.test.ts:73, tests/teams-leads.test.ts:99, tests/teams-leads.test.ts:137
- [x] ADD-1.38 Lead can create, list, delete webhooks via existing routes; own only [S] (CHANGED rule) -- tests: tests/teams-leads.test.ts:168, tests/teams-leads.test.ts:195, tests/teams-leads.test.ts:212
- [x] ADD-1.39 A lead's webhook only receives events for events the lead leads **when the event fires** [C][S] (CHANGED rule (`emit()`)) -- tests: tests/teams-leads.test.ts:233, tests/teams-leads.test.ts:247, tests/teams-leads.test.ts:262
- [x] ADD-1.40 Owner-created webhooks receive everything, as before (CLARIFICATION) -- tests: tests/teams-leads.test.ts:233, tests/teams-webhook-owner.test.ts:9, tests/teams-leads.test.ts:195
- [x] ADD-1.41 A lead whose membership is removed keeps their webhooks, which receive nothing until they lead events again [S] (CLARIFICATION) -- tests: tests/teams-leads.test.ts:274, tests/teams-leads.test.ts:60, docs/reviews/addendum-01-grader.test.ts:590
- [x] ADD-1.42 Root team = level 1; max 5 levels; creating/moving so any team is deeper -> 400 `team_too_deep` [C] (NEW error code) -- tests: tests/teams.test.ts:135, tests/teams.test.ts:266, tests/conc/teams.test.ts:68
- [x] ADD-1.43 Parent that is the team itself or a descendant -> 400 `team_cycle` [C] (NEW error code) -- tests: tests/teams.test.ts:259, tests/teams.test.ts:276, tests/conc/teams.test.ts:18
- [x] ADD-1.44 Deleting a team with child teams or events -> 409 `team_not_empty` [C] (NEW error code) -- tests: tests/teams.test.ts:302, tests/teams.test.ts:310, tests/conc/teams.test.ts:85
- [x] ADD-1.45 Code table: 400 `team_too_deep`, `team_cycle`; 409 `team_not_empty`, `already_member` (NEW error codes (3 new, 1 reused)) -- tests: tests/teams.test.ts:135, tests/teams.test.ts:259, tests/teams.test.ts:302
- [ ] ADD-1.46 "everything in the original spec still applies unless this addendum changes it" (CLARIFICATION (meta)) -- meta statement, no dedicated test; the base rows marked (changed by ADD-1) carry the proof (tests/teams-visibility.test.ts:436, :460)

Count by flag, ADD-1 rows: see the [C] and [S] tags above.

## ADD-2. Addendum B: promo codes, fees and tax, reserved seats, transfers (received 14:00 ET)
Source: `docs/addenda/02-promo-fees-seats-transfers.md`. Classification and flags: `docs/research/addendum-02/05-spec-lawyer.md` section 1 (X1..X4, P1..P25, F1..F19, S1..S18, T1..T18 match; ids here are prefixed `ADD-2.`). Contradictions with the base spec and DECISIONS are in its section 2: the addendum wins, and the base rows it changes are marked `(changed by ADD-2)` above.
Kinds: NEW route, CHANGED rule, NEW error, NEW webhook event, NEW rule, CLARIFICATION. Flags: **[C]** concurrency, **[S]** security.

- [x] ADD-2.X1 Team rule applies to every new organizer route (promo routes, ticket type fields, event `tax_rate_bps`): staff in teams only for events they cover [S] (CHANGED rule) -- tests: tests/promo.test.ts:301, tests/promo.test.ts:319, tests/promo.test.ts:344
- [ ] ADD-2.X2 Original spec and Addendum A still apply unless this addendum changes it (CLARIFICATION) -- meta statement, no dedicated test; the base rows marked (changed by ADD-2) carry the proof
- [x] ADD-2.X3 New webhook event type `ticket.transferred` (NEW webhook event) -- tests: tests/transfers.test.ts:188, docs/reviews/addendum-02-grader.test.ts:1190
- [x] ADD-2.X4 New codes: 400 `invalid_promo_code`; 409 `promo_code_taken` `promo_code_exhausted` `promo_code_already_used` `max_redemptions_below_used` `seat_unavailable` `transfer_closed` `transfer_limit_reached` (8 codes) (NEW error codes) -- tests: docs/reviews/addendum-02-grader.test.ts:1280, tests/promo.test.ts:376, tests/seats.test.ts:152
- [x] ADD-2.P1 `POST /orgs/{orgId}/events/{eventId}/promo-codes` owner/staff -> 201 `{promo_code}` [S] (NEW route) -- tests: tests/promo.test.ts:34, tests/promo.test.ts:319, docs/reviews/addendum-02-grader.test.ts:86
- [x] ADD-2.P2 `GET` same path, owner/staff, 200 paginated list [S] (NEW route) -- tests: tests/promo.test.ts:148, tests/promo.test.ts:301
- [x] ADD-2.P3 `PATCH .../promo-codes/{promoId}` any of `max_redemptions`, `ends_at`, `active` -> 200 `{promo_code}` [C][S] (NEW route) -- tests: tests/promo.test.ts:180, tests/promo.test.ts:208, tests/conc/promo.test.ts:94
- [x] ADD-2.P4 `code` required, 4 to 32 chars letters digits hyphens, matched case-insensitively, returned upper case (NEW rule) -- tests: tests/promo.test.ts:34, tests/promo.test.ts:56
- [x] ADD-2.P5 `code` unique within the event else 409 `promo_code_taken` [C] (NEW error) -- tests: tests/promo.test.ts:34, tests/conc/promo.test.ts:85, docs/reviews/addendum-02-grader.test.ts:105
- [x] ADD-2.P6 `discount_type` required, `percent` or `amount` (NEW rule) -- tests: tests/promo.test.ts:68
- [x] ADD-2.P7 `discount_value` required integer; 1..100 for percent, >= 1 for amount (NEW rule) -- tests: tests/promo.test.ts:68, docs/reviews/addendum-02-grader.test.ts:124
- [x] ADD-2.P8 `max_redemptions` optional integer >= 1, null = unlimited (NEW rule) -- tests: tests/promo.test.ts:68, tests/promo.test.ts:220
- [x] ADD-2.P9 `ticket_type_ids` optional; only those types discounted; omitted or empty = all; other event's type is 400 [S] (NEW rule) -- tests: tests/promo.test.ts:83, tests/promo.test.ts:541
- [x] ADD-2.P10 `starts_at`, `ends_at` optional UTC; code works only between; `ends_at` after `starts_at` (NEW rule) -- tests: tests/promo.test.ts:98, tests/promo.test.ts:376, tests/promo.test.ts:595
- [x] ADD-2.P11 `active` defaults true; inactive code does not work (NEW rule) -- tests: tests/promo.test.ts:98, tests/promo.test.ts:277
- [x] ADD-2.P12 Responses include `id`, `redemptions`, `created_at` (NEW rule) -- tests: tests/promo.test.ts:34, tests/promo.test.ts:148, docs/reviews/addendum-02-grader.test.ts:86
- [x] ADD-2.P13 Only `max_redemptions`, `ends_at`, `active` can change; any other field is 400 (overrides D10 for this route) [S] (CHANGED rule) -- tests: tests/promo.test.ts:208, docs/reviews/addendum-02-grader.test.ts:156
- [x] ADD-2.P14 Lowering `max_redemptions` below `redemptions` -> 409 `max_redemptions_below_used` [C] (NEW error) -- tests: tests/promo.test.ts:220, tests/conc/promo.test.ts:94
- [x] ADD-2.P15 Promo codes cannot be deleted; set `active` false (NEW rule) -- tests: tests/promo.test.ts:267, docs/reviews/addendum-02-grader.test.ts:177
- [x] ADD-2.P16 `POST /events/{eventId}/orders` accepts optional `promo_code`; one code per order [C] (CHANGED rule) -- tests: tests/promo.test.ts:363, tests/promo.test.ts:407
- [x] ADD-2.P17 Nonexistent, inactive, outside window, or applying to no ticket type in the order -> 400 `invalid_promo_code`, same message for all four [S] (NEW error) -- tests: tests/promo.test.ts:376, tests/promo.test.ts:407, docs/reviews/addendum-02-grader.test.ts:269
- [x] ADD-2.P18 At `max_redemptions` -> 409 `promo_code_exhausted` [C] (NEW error) -- tests: tests/promo.test.ts:422, tests/conc/promo.test.ts:16
- [x] ADD-2.P19 A user redeems a code once; second order is 409 `promo_code_already_used` while the first is pending or was paid [C] (NEW error) -- tests: tests/promo.test.ts:432, tests/conc/promo.test.ts:47, tests/conc/promo.test.ts:59
- [x] ADD-2.P20 One redemption per order regardless of ticket count; counts from order creation [C] (NEW rule) -- tests: tests/promo.test.ts:363, tests/promo.test.ts:489
- [x] ADD-2.P21 Order expires or is cancelled before paid: redemption counts down by one, user may reuse [C] (CHANGED rule) -- tests: tests/promo.test.ts:452, tests/promo.test.ts:466, tests/promo.test.ts:517
- [x] ADD-2.P22 Refunds never release a redemption (NEW rule) -- tests: tests/promo.test.ts:502, docs/reviews/addendum-02-grader.test.ts:368
- [x] ADD-2.P23 `max_redemptions` never exceeded and a user never redeems twice, under concurrency [C] (NEW rule) -- tests: tests/conc/promo.test.ts:16, tests/conc/promo.test.ts:47, tests/conc/promo.test.ts:94
- [x] ADD-2.P24 Promo code is part of the idempotency body; different code or code vs none -> 409 `idempotency_conflict`; replay is not another redemption [C] (CHANGED rule) -- tests: tests/promo.test.ts:558, tests/conc/promo.test.ts:71, docs/reviews/addendum-02-grader.test.ts:385
- [x] ADD-2.P25 Waitlist promotions never use promo codes (CLARIFICATION) -- tests: tests/promo.test.ts:606, docs/reviews/addendum-02-grader.test.ts:408, tests/pricing.test.ts:349
- [x] ADD-2.F1 Ticket type `fee_cents` integer 0..100,000,000, default 0, settable on create and PATCH (CHANGED rule) -- tests: tests/pricing.test.ts:31, tests/pricing.test.ts:59, docs/reviews/addendum-02-grader.test.ts:470
- [x] ADD-2.F2 Event `tax_rate_bps` integer 0..2,500, default 0, settable on create and PATCH (CHANGED rule) -- tests: tests/pricing.test.ts:31, tests/pricing.test.ts:59, tests/pricing.test.ts:571
- [x] ADD-2.F3 Each ticket priced at order creation; stores `price_paid_cents`, `fee_cents`, `tax_cents`, never changed later [C] (CHANGED rule) -- tests: tests/pricing.test.ts:285, tests/pricing.test.ts:302, tests/pricing.test.ts:571
- [x] ADD-2.F4 `price_paid_cents` = type `price_cents` minus promo discount (NEW rule) -- tests: tests/pricing.test.ts:81, tests/pricing.test.ts:145, tests/pricing.test.ts:226
- [x] ADD-2.F5 `fee_cents` = type fee; promo never discounts fees (NEW rule) -- tests: tests/pricing.test.ts:178, tests/pricing.test.ts:242, docs/reviews/addendum-02-grader.test.ts:295
- [x] ADD-2.F6 `tax_cents` = `(price_paid + fee) * bps / 10,000`, nearest cent, halves up (NEW rule) -- tests: tests/pricing.test.ts:81, tests/pricing.test.ts:118, tests/pricing.test.ts:126
- [x] ADD-2.F7 Discount per ticket: `floor(price * value / 100)` percent; `min(value, price)` amount; eligible types only (NEW rule) -- tests: tests/pricing.test.ts:145, tests/promo.test.ts:363, docs/reviews/addendum-02-grader.test.ts:1333
- [x] ADD-2.F8 Orders return `subtotal_cents`, `discount_cents`, `fees_cents`, `tax_cents`, `total_cents`; `total = subtotal - discount + fees + tax` (CHANGED rule) -- tests: tests/pricing.test.ts:261, tests/pricing.test.ts:226, tests/pricing.test.ts:81
- [x] ADD-2.F9 Order is free only when `total_cents` is 0; price 0 with a fee is not free [C] (CHANGED rule) -- tests: tests/pricing.test.ts:208, tests/pricing.test.ts:178, docs/reviews/addendum-02-grader.test.ts:551
- [x] ADD-2.F10 Changing price, fee or tax rate never changes existing orders [C] (NEW rule) -- tests: tests/pricing.test.ts:302, tests/pricing.test.ts:324, docs/reviews/addendum-02-grader.test.ts:586
- [x] ADD-2.F11 Public ticket type responses include `fee_cents`; public event responses include `tax_rate_bps` (CHANGED rule) -- tests: tests/pricing.test.ts:59, docs/reviews/addendum-02-grader.test.ts:470
- [x] ADD-2.F12 CSV-imported tickets cost nothing: price, fee, tax all 0 (CLARIFICATION) -- tests: tests/pricing.test.ts:335, docs/reviews/addendum-02-grader.test.ts:610
- [x] ADD-2.F13 Refund returns each ticket's `price_paid_cents + tax_cents`; fees not refunded [C] (CHANGED rule) -- tests: tests/pricing.test.ts:374, tests/pricing.test.ts:395, tests/pricing.test.ts:442
- [x] ADD-2.F14 Event cancel refunds `price_paid + fee + tax` per ticket [C] (CHANGED rule) -- tests: tests/pricing.test.ts:408, tests/pricing.test.ts:424, tests/pricing.test.ts:498
- [x] ADD-2.F15 Each void ticket records `refunded_cents` (CHANGED rule) -- tests: tests/pricing.test.ts:285, tests/pricing.test.ts:454, docs/reviews/addendum-02-grader.test.ts:627
- [x] ADD-2.F16 Refund `amount_cents` = sum of its tickets' `refunded_cents` (CHANGED rule) -- tests: tests/pricing.test.ts:395, tests/pricing.test.ts:454, docs/reviews/addendum-02-grader.test.ts:654
- [x] ADD-2.F17 `payment` ledger entry is the order's `total_cents` (CHANGED rule) -- tests: tests/pricing.test.ts:374, tests/pricing.test.ts:509, docs/reviews/addendum-02-grader.test.ts:713
- [x] ADD-2.F18 `summary` gains `fees_cents` and `tax_cents`: charged and not refunded [C][S] (CHANGED rule) -- tests: tests/pricing.test.ts:374, tests/pricing.test.ts:537, tests/pricing.test.ts:566
- [x] ADD-2.F19 `gross_cents` = total of every order ever paid; `refunded_cents` = sum of `refunded_cents` over void tickets; `net = gross - refunded` [C] (CHANGED rule) -- tests: tests/pricing.test.ts:509, docs/reviews/addendum-02-grader.test.ts:713, tests/conc/promo.test.ts:158
- [x] ADD-2.S1 Seated ticket type created with `seats` (1..5,000 labels) instead of `quantity`; `quantity` = seat count (CHANGED rule) -- tests: tests/seats.test.ts:14, tests/seats.test.ts:49, docs/reviews/addendum-02-grader.test.ts:750
- [x] ADD-2.S2 Labels 1..10 chars letters digits hyphens; unique within the type; orders match ignoring case; responses keep created case (NEW rule) -- tests: tests/seats.test.ts:37, tests/seats.test.ts:57, tests/seats.test.ts:182
- [x] ADD-2.S3 Both `seats` and `quantity`, or neither -> 400 (NEW rule) -- tests: tests/seats.test.ts:30
- [x] ADD-2.S4 Seats cannot change after create; PATCH with `seats` or `quantity` on a seated type -> 400 (CHANGED rule) -- tests: tests/seats.test.ts:64, docs/reviews/addendum-02-grader.test.ts:806
- [x] ADD-2.S5 Ticket type responses include `seated`; for seated types `remaining` = available seats (CHANGED rule) -- tests: tests/seats.test.ts:14, tests/seats.test.ts:24, docs/reviews/addendum-02-grader.test.ts:1414
- [x] ADD-2.S6 `GET /events/{eventId}/ticket-types/{ttId}/seats` anyone, published events, paginated `{label, status}` in creation order (NEW route) -- tests: tests/seats.test.ts:76, tests/seats.test.ts:86, tests/seats.test.ts:101
- [x] ADD-2.S7 Seat `status` is `available`, `held`, `sold`; freed seats are `available` unless the waitlist takes them first [C] (NEW rule) -- tests: tests/seats.test.ts:113, tests/seats.test.ts:275, docs/reviews/addendum-02-grader.test.ts:817
- [x] ADD-2.S8 Order line for a seated type sends `seats: [...]` instead of `quantity` (CHANGED rule) -- tests: tests/seats.test.ts:113, tests/seats.test.ts:175, docs/reviews/addendum-02-grader.test.ts:836
- [x] ADD-2.S9 `quantity` for seated, `seats` for unseated, unknown label, same seat twice -> 400 `validation_error` (NEW rule) -- tests: tests/seats.test.ts:133, docs/reviews/addendum-02-grader.test.ts:859
- [x] ADD-2.S10 Any requested seat unavailable: nothing held, 409 `seat_unavailable` [C] (NEW error) -- tests: tests/seats.test.ts:152, tests/seats.test.ts:167, docs/reviews/addendum-02-grader.test.ts:877
- [x] ADD-2.S11 `max_per_order` counts seats (CHANGED rule) -- tests: tests/seats.test.ts:175, docs/reviews/addendum-02-grader.test.ts:892
- [x] ADD-2.S12 For idempotency, seat order in a line does not make a body different [C] (CHANGED rule) -- tests: tests/seats.test.ts:192, tests/conc/seats.test.ts:45, docs/reviews/addendum-02-grader.test.ts:1352
- [x] ADD-2.S13 Each ticket has `seat` label; unseated tickets `seat: null` (CHANGED rule) -- tests: tests/seats.test.ts:113, tests/seats.test.ts:205, docs/reviews/addendum-02-grader.test.ts:836
- [x] ADD-2.S14 A seat is never held or sold twice; overlapping concurrent orders get a normal response, never a 500 or timeout [C] (NEW rule) -- tests: tests/conc/seats.test.ts:12, tests/conc/seats.test.ts:34, tests/conc/seats.test.ts:103
- [x] ADD-2.S15 Waitlist works as before; a freed seat goes to the first in line as a pending order for that seat [C] (CHANGED rule) -- tests: tests/seats.test.ts:275, docs/reviews/addendum-02-grader.test.ts:933
- [x] ADD-2.S16 CSV import: rows for a seated type are invalid, reported in `errors` (CHANGED rule) -- tests: tests/seats.test.ts:291, docs/reviews/addendum-02-grader.test.ts:951
- [x] ADD-2.S17 Transferred ticket keeps its seat (CLARIFICATION) -- tests: tests/transfers.test.ts:206, docs/reviews/addendum-02-grader.test.ts:1233
- [x] ADD-2.S18 Check-in, attendee lists and CSV show `seat`; export gains `seat` column after `ticket_type` (CHANGED rule) -- tests: tests/seats.test.ts:303, tests/seats.test.ts:320, docs/reviews/addendum-02-grader.test.ts:967
- [x] ADD-2.T1 `POST /tickets/{ticketId}/transfer` current holder, `{to_email}`, 200 `{ticket}` [C][S] (NEW route) -- tests: tests/transfers.test.ts:30, tests/transfers.test.ts:62, tests/transfers.test.ts:72
- [x] ADD-2.T2 `GET /tickets/{ticketId}` current holder, 200 `{ticket}` [S] (NEW route) -- tests: tests/transfers.test.ts:15, tests/transfers.test.ts:47, docs/reviews/addendum-02-grader.test.ts:1039
- [x] ADD-2.T3 Holder = user whose email matches `holder_email` ignoring case; anyone else, incl. the buyer after transfer, gets 404 on both routes [S] (NEW rule) -- tests: tests/transfers.test.ts:47, tests/transfers.test.ts:15, docs/reviews/addendum-02-grader.test.ts:1086
- [x] ADD-2.T4 Only a `valid` ticket: void -> 409 `ticket_void`, checked-in -> 409 `ticket_checked_in` [C] (NEW rule) -- tests: tests/transfers.test.ts:83, docs/reviews/addendum-02-grader.test.ts:1097
- [x] ADD-2.T5 Only while the event is published and not started, else 409 `transfer_closed` [C] (NEW error) -- tests: tests/transfers.test.ts:94, docs/reviews/addendum-02-grader.test.ts:1109
- [x] ADD-2.T6 `to_email` valid and different from the holder's email, else 400 (NEW rule) -- tests: tests/transfers.test.ts:62, docs/reviews/addendum-02-grader.test.ts:1074
- [x] ADD-2.T7 At most 3 transfers; the 4th is 409 `transfer_limit_reached` [C] (NEW error) -- tests: tests/transfers.test.ts:108, docs/reviews/addendum-02-grader.test.ts:1119
- [x] ADD-2.T8 Transfer sets `holder_email`, issues a new `code`, adds 1 to `transfer_count`; keeps id, order, seat, price [C] (NEW rule) -- tests: tests/transfers.test.ts:30, tests/transfers.test.ts:206, tests/transfers.test.ts:223
- [x] ADD-2.T9 Old code stops working at once; check-in with it is 404 [C] (NEW rule) -- tests: tests/transfers.test.ts:124, docs/reviews/addendum-02-grader.test.ts:1136, tests/conc/transfers.test.ts:12
- [x] ADD-2.T10 New holder sees it in `/me/tickets`, previous holder does not (CHANGED rule) -- tests: tests/transfers.test.ts:133, docs/reviews/addendum-02-grader.test.ts:1136
- [x] ADD-2.T11 Webhook `ticket.transferred`, `data` = ticket without code + `from_email` + `to_email` (NEW webhook event) -- tests: tests/transfers.test.ts:188, docs/reviews/addendum-02-grader.test.ts:1190
- [x] ADD-2.T12 After a transfer only the new holder and org owners and staff may see the new code [S] (NEW rule) -- tests: tests/transfers.test.ts:171, tests/transfers.test.ts:144, docs/reviews/addendum-02-grader.test.ts:1152
- [x] ADD-2.T13 `GET /orders/{id}` and `GET /me/orders` show the buyer every ticket but without `code` for tickets someone else holds; `holder_email` shown [S] (CHANGED rule) -- tests: tests/transfers.test.ts:144, docs/reviews/addendum-02-grader.test.ts:1293
- [x] ADD-2.T14 Attendee lists and CSV show the current holder (CHANGED rule) -- tests: tests/transfers.test.ts:171, docs/reviews/addendum-02-grader.test.ts:1152
- [x] ADD-2.T15 Race: transfer vs check-in with old code: exactly one wins [C] (NEW rule) -- tests: tests/conc/transfers.test.ts:12, tests/conc/transfers.test.ts:80, docs/reviews/addendum-02-grader.test.ts:1254
- [x] ADD-2.T16 Race: transfer vs refund: void + 409 `ticket_void`, or transferred then refunded [C] (NEW rule) -- tests: tests/conc/transfers.test.ts:41, docs/reviews/addendum-02-grader.test.ts:1266
- [x] ADD-2.T17 Race: two transfers of one ticket: exactly one succeeds, the other 404 [C] (NEW rule) -- tests: tests/conc/transfers.test.ts:59, tests/conc/transfers.test.ts:70, docs/reviews/addendum-02-grader.test.ts:1245
- [x] ADD-2.T18 Refunds still go to the order's buyer; refunded transferred ticket is `void` for its new holder (CLARIFICATION) -- tests: tests/transfers.test.ts:206, docs/reviews/addendum-02-grader.test.ts:1217

