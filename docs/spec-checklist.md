# Spec checklist (traceability matrix)

Source: `docs/SPEC.md`. Flags: **[C]** concurrency-sensitive, **[S]** security-sensitive.
Columns to fill while building: Impl (done?) and Test (`file:line`). Tick `[x]` only when a test proves it.
Addenda: append new sections at the bottom as `ADD-n.x`, never renumber.

## G. Global contract
- [ ] G1 `GET /api/health` -> 200 `{"status":"ok"}`, ready < 60s after `docker compose up`
- [ ] G2 Data survives `docker compose restart` (volume for pg)
- [ ] G3 `down -v` then `up` gives clean state (migrations run at boot)
- [ ] G4 Listens on :8080, all routes under `/api`
- [ ] G5 JSON in/out except CSV, image bytes, multipart
- [ ] G6 Money integer cents everywhere
- [ ] G7 Timestamps UTC ISO-8601 with `Z`
- [ ] G8 IDs opaque, unguessable [S]
- [ ] G9 `Authorization: Bearer <token>`
- [ ] G10 Env vars read in `src/config.ts`: `ORDER_HOLD_SECONDS`=600, `WEBHOOK_RETRY_BASE_SECONDS`=2, `WEBHOOK_ALLOWED_HOSTS`="" (defaults set in `docker-compose.yml`)
- [ ] G11 Every non-2xx body is `{"error":{"code","message"}}`
- [ ] G12 Status map: 400 invalid input, 401 auth, 402 payment, 403 forbidden-but-visible, 404 missing-or-invisible, 409 state, 413 too large, 429 rate limited
- [ ] G13 Cross-tenant access is always 404, never 403 [S]
- [ ] G14 Multi-error precedence 401 > 404 > 403 > 400 > 409
- [ ] G15 Codes exactly as table: 400 `validation_error` `invalid_local_time` `invalid_card` `max_per_order_exceeded` `unsupported_media_type`; 401 `unauthenticated`; 402 `payment_declined`; 403 `forbidden`; 404 `not_found`; 409 `email_taken` `slug_taken` `already_member` `last_owner` `no_ticket_types` `event_cancelled` `quantity_below_sold` `sold_out` `sales_closed` `idempotency_conflict` `invalid_order_state` `already_refunded` `ticket_checked_in` `not_sold_out` `already_on_waitlist` `already_checked_in` `ticket_void`; 413 `payload_too_large`; 429 `rate_limited`
- [ ] G16 Any 400 without a specific code is `validation_error`
- [ ] G17 Unknown route / wrong method -> 4xx JSON envelope (404 `not_found` / 405 treated as 404 envelope), never HTML or 500
- [ ] G18 Malformed JSON, wrong types, huge strings, unexpected fields -> 4xx, never 500/crash [S]
- [ ] G19 Body present but content-type not JSON on JSON routes -> 400 `validation_error` (decision)

## P. Pagination (applies to every list route, see L1..L13)
- [ ] P1 `?limit` default 50
- [ ] P2 `limit` > 100 treated as 100
- [ ] P3 `limit` < 1 -> 400 (also 0, negative, non-numeric: decision -> 400)
- [ ] P4 `?cursor` server-issued opaque; forged/garbage -> 400
- [ ] P5 Response `{items, next_cursor: string|null}`; last page `null`
- [ ] P6 Oldest first, stable under equal timestamps (tiebreak id)
- [ ] P7 Paging through all pages yields every item exactly once, also while rows insert [C]
- [ ] P8 Ledger list returns `{items, next_cursor, summary}`

List routes using P: L1 `GET /orgs`, L2 `/orgs/{id}/members`, L3 `/orgs/{id}/events`, L4 `GET /events`, L5 `/me/orders`, L6 `/me/tickets`, L7 `/orgs/{id}/orders`, L8 `/orgs/{id}/ledger`, L9 `.../attendees`, L10 `/orgs/{id}/webhooks`, L11 `.../webhooks/{id}/deliveries`, L12/L13 anything an addendum adds.

## A. Auth (`/api/auth/*`, `/api/me`)
- [ ] A1 `POST /auth/register` {email,password,name} -> 201 `{user, token}`
- [ ] A2 Password length 10..1024 else 400 `validation_error`; missing/non-string fields 400
- [ ] A3 Email format validated 400; name required non-empty (bound length, decision)
- [ ] A4 Duplicate email -> 409 `email_taken`, case-insensitive (`A@x.com` vs `a@x.com`) [C: parallel register same email -> one 201, rest 409; unique index on lower(email)]
- [ ] A5 Password stored as scrypt/argon2/bcrypt only [S]
- [ ] A6 `user` objects never contain password hash or token [S]
- [ ] A7 `POST /auth/login` -> 200 `{user, token}`; email case-insensitive
- [ ] A8 Login failure 401 `unauthenticated`, identical message/shape whether email exists or not [S]
- [ ] A9 Timing parity unknown email vs wrong password (run hash on dummy) [S]
- [ ] A10 >10 failed logins for one email in 60s -> 429 `rate_limited` for that email, even with correct password, until window passes [S][C]
- [ ] A11 Rate limit is per email, not global; unknown emails also counted (no oracle) [S]
- [ ] A12 Tokens expire after 24h (401 after); implement `expires_at` server side
- [ ] A13 `POST /auth/logout` -> 204; that token then 401 on every route [S]
- [ ] A14 Logout without/with bad token -> 401
- [ ] A15 `GET /me` -> 200 `{user}`; no token / bad / expired / logged-out -> 401 `unauthenticated`
- [ ] A16 Tokens unguessable (>=128 bit), stored hashed [S]
- [ ] A17 Auth header malformed (`Basic x`, empty Bearer) -> 401

## O. Orgs and members
- [ ] O1 `POST /orgs` {name,slug} -> 201 `{org}`; creator becomes owner
- [ ] O2 Slug regex `^[a-z0-9-]{3,40}$` else 400; duplicate -> 409 `slug_taken` [C: parallel same slug -> one 201]
- [ ] O3 Name required non-empty, bounded
- [ ] O4 `GET /orgs` -> paginated orgs caller belongs to, each with `role`
- [ ] O5 `GET /orgs/{orgId}` member -> 200 `{org}`; non-member or unknown id -> 404 [S]
- [ ] O6 `GET /orgs/{orgId}/members` member -> paginated `{user, role}` (any role can view)
- [ ] O7 `POST /orgs/{orgId}/members` owner, {email, role} -> 201 `{user, role}`
- [ ] O8 Staff adding member -> 403; non-member -> 404 [S]
- [ ] O9 Email must be an existing user else 404 `not_found`
- [ ] O10 Already member (any role) -> 409 `already_member` [C]
- [ ] O11 `role` must be `owner|staff` else 400
- [ ] O12 `PATCH .../members/{userId}` owner {role} -> 200 `{user, role}`; non-member user -> 404
- [ ] O13 `DELETE .../members/{userId}` owner -> 204; non-member user -> 404
- [ ] O14 Removing or demoting last owner -> 409 `last_owner`
- [ ] O15 Two owners demoting each other simultaneously -> at most one succeeds, org keeps >= 1 owner [C] (lock org row / `FOR UPDATE` on owner rows in tx)
- [ ] O16 Parallel remove of both owners likewise [C]
- [ ] O17 Owner may remove self if another owner exists
- [ ] O18 Responses never leak hashes/tokens [S]
- [ ] O19 Org ids guessable? no, opaque [S]

## E. Events
- [ ] E1 `POST /orgs/{orgId}/events` owner/staff -> 201 `{event}` status `draft`
- [ ] E2 Body: title, description, timezone, starts_at_local, ends_at_local; missing/wrong type -> 400 `validation_error`; bounded lengths
- [ ] E3 `timezone` IANA; unknown -> 400 `validation_error` (validated by shape regex + `Intl.DateTimeFormat`; conversion by Temporal with Intl fallback)
- [ ] E4 Local times are offset-less `YYYY-MM-DDTHH:mm`; offset/`Z` suffix or bad format -> 400 `validation_error` (decision: seconds optional)
- [ ] E5 Nonexistent local time (DST gap, e.g. `2027-03-14T02:30` Toronto) -> 400 `invalid_local_time`
- [ ] E6 Ambiguous local time (fall back) -> earlier occurrence
- [ ] E7 Response includes `starts_at_local`, `ends_at_local`, `starts_at`, `ends_at` (UTC `Z`)
- [ ] E8 `ends_at` must be after `starts_at` else 400 (equal -> 400)
- [ ] E9 `cover_url` in event objects, null when no cover
- [ ] E10 `GET /orgs/{orgId}/events` member, all statuses, paginated; attendee/non-member -> 404 [S]
- [ ] E11 `GET /orgs/{orgId}/events/{eventId}` member -> `{event, ticket_types}` any status; event from another org (same id, wrong org in path) -> 404 [S]
- [ ] E12 `PATCH` owner/staff changes only sent fields; other fields untouched; re-validates tz/local/ends>starts using merged values; empty body ok (decision)
- [ ] E13 PATCH changing timezone alone recomputes UTC from stored local times (decision)
- [ ] E14 `POST .../publish` owner/staff -> 200 `{event}`; needs >= 1 ticket type else 409 `no_ticket_types`
- [ ] E15 Publish already-published -> 200 unchanged (idempotent, no new state)
- [ ] E16 `POST .../cancel` owner only (staff 403) -> 200 `{event}`
- [ ] E17 Edit/publish/cancel of cancelled event, or add/edit its ticket types -> 409 `event_cancelled` (re-cancel too)
- [ ] E18 Precedence on cancelled event: 401/404/403/400 beat 409 (e.g. staff cancel of cancelled event -> 403, invalid body PATCH on cancelled -> 400)
- [ ] E19 Cancel: voids every non-void ticket incl. checked-in [C]
- [ ] E20 Cancel: refunds every paid-for ticket, writes `refund` ledger entries, fires `order.refunded` webhooks [C]
- [ ] E21 Cancel: cancels pending orders (releases hold), clears waitlist (no promotions)
- [ ] E22 Cancel: fires `event.cancelled` webhook
- [ ] E23 Cancel allowed on drafts and on already-started events; permanent
- [ ] E24 Free (price 0) tickets: voided, no refund ledger entry (amount 0 -> no entry; decision)
- [ ] E25 Concurrent buy/pay/refund/check-in during cancel leaves ledger consistent (see LG6) [C]
- [ ] E26 No delete route (DELETE -> 404/405 envelope)
- [ ] E27 Member vs attendee: attendee on `/orgs/{id}/events*` -> 404 [S]

## T. Ticket types
- [ ] T1 `POST .../ticket-types` owner/staff -> 201 `{ticket_type}`
- [ ] T2 `price_cents` int 0..100,000,000 (reject floats, strings, negatives) -> 400
- [ ] T3 `quantity` int 1..1,000,000 -> 400
- [ ] T4 `max_per_order` int 1..1000, default 10
- [ ] T5 `sales_start`/`sales_end` UTC timestamps, each optional; invalid -> 400; end <= start -> 400 (decision)
- [ ] T6 No `sales_end` -> open until event starts; sales ALWAYS close at event start
- [ ] T7 Responses include `remaining` = quantity - sold - held by pending orders (non-expired)
- [ ] T8 `PATCH .../ticket-types/{ttId}` -> 200 `{ticket_type}`; partial
- [ ] T9 Lowering `quantity` below sold+held -> 409 `quantity_below_sold` [C: race with order create; lock tt row]
- [ ] T10 Ticket type of other event/org in path -> 404 [S]
- [ ] T11 Name required; unique per event? (needed for CSV import by name; decision: unique case-insensitive per event, 409? spec has no code -> allow duplicates, import matches first/ambiguous = row error)
- [ ] T12 `remaining` counts expired-but-unswept holds as released (compute with `expires_at > now()`) [C]
- [ ] T13 Refunds/cancel/expiry increase `remaining` immediately

## PU. Public routes
- [ ] PU1 `GET /events` no auth -> paginated published events only
- [ ] PU2 `?org={slug}` filters; unknown slug -> empty list, 200
- [ ] PU3 `GET /events/{eventId}` -> `{event, ticket_types}` published only; draft/cancelled/unknown -> 404
- [ ] PU4 Public responses expose no org-internal data (no drafts, no member info) [S]
- [ ] PU5 Public list p95 < 500ms on 100 events (index on status, starts)
- [ ] PU6 Does a cancelled event vanish from public list? yes (404 on detail, hidden in list)

## OR. Orders
- [ ] OR1 `POST /events/{eventId}/orders` auth; body `items:[{ticket_type_id, quantity}]`; header `Idempotency-Key` -> 201 `{order, tickets}`
- [ ] OR2 Draft/cancelled/unknown event -> 404 (also: a member of the org still 404 on draft via this route)
- [ ] OR3 Validation: items non-empty array, quantity int >= 1 (bounded), ticket_type_id string -> else 400
- [ ] OR4 Ticket type not belonging to this event -> 400 `validation_error`
- [ ] OR5 Same ticket type lines summed; sum > `max_per_order` -> 400 `max_per_order_exceeded`
- [ ] OR6 All-or-nothing: any line unfillable -> nothing held, 409 `sold_out` [C]
- [ ] OR7 Outside sales window or event started -> 409 `sales_closed`
- [ ] OR8 Success holds inventory for `ORDER_HOLD_SECONDS`; response has `expires_at` (UTC Z)
- [ ] OR9 Total 0 -> created `paid` directly, tickets issued, NO ledger entry, no hold
- [ ] OR10 Mixed order with a free and a paid line: total > 0 -> pending (decision)
- [ ] OR11 Never oversell under N parallel creates (qty=K, N>K clients) [C]
- [ ] OR12 Parallel multi-line orders on overlapping ticket types: no deadlock (lock tt rows in id order) [C]
- [ ] OR13 Order object fields: id, user, event, items, total_cents, status, expires_at, (card_last4)
- [ ] OR14 Order creation with pending state does not yet issue paid tickets (tickets list empty or pending tickets; decision, document)
- [ ] OR15 Waitlisted ticket type: public buy only when waitlist empty (see WL13) [C]
- [ ] OR16 Precedence: 401 > 404 event > 400 body/idem key > 409 sold_out/sales_closed. Note `max_per_order_exceeded` 400 beats 409s
- [ ] OR17 `total_cents` = sum(price*qty), integer, bounded no overflow (use bigint)

## ID. Idempotency (orders and refunds)
- [ ] ID1 Header required, 1..255 printable ASCII (0x20..0x7E) else 400 `validation_error`
- [ ] ID2 Scoped per user (same key, two users = independent)
- [ ] ID3 Remembered >= 24h
- [ ] ID4 Same key + same body -> replay original response, same status code, no new order
- [ ] ID5 Body equivalence ignores line order and line splitting (canonicalise: sum per ticket type, sort)
- [ ] ID6 Same key + different body -> 409 `idempotency_conflict`
- [ ] ID7 Failed request (4xx/5xx) does not consume key (do not store failures) [C]
- [ ] ID8 Concurrent same-key requests -> exactly one order, others replay or wait (unique(user,key) + lock) [C]
- [ ] ID9 Replay of a since-paid order returns the ORIGINAL response (pending snapshot), not current state
- [ ] ID10 Replay of a free (paid) order returns 201 same body
- [ ] ID11 Key reuse across different event ids with same items -> conflict (event is part of body identity; decision)
- [ ] ID12 Refund idempotency: same key same body -> same response, never refunds twice [C]; different ticket_ids set same key -> 409 `idempotency_conflict`

## PAY. Payments
- [ ] PAY1 `POST /orders/{orderId}/pay` buyer, {card_number} -> 200 `{order, tickets}`
- [ ] PAY2 `4242424242424242` succeeds; `4000000000000002` -> 402 `payment_declined`, order stays `pending`, hold not released; any other value -> 400 `invalid_card` (non-string, wrong length, spaces: decision -> invalid_card)
- [ ] PAY3 Order not `pending` -> 409 `invalid_order_state`
- [ ] PAY4 Pay after `expires_at` -> 409 `invalid_order_state` even if status row still `pending` [C]
- [ ] PAY5 Double pay (parallel) -> exactly one 200, one ledger `payment`, one set of tickets [C]
- [ ] PAY6 Success: one `payment` ledger entry = order total, one ticket per unit, status `paid`, fires `order.paid`
- [ ] PAY7 Full card number never stored or logged; `card_last4` only [S]
- [ ] PAY8 Declined card repeatable; decline writes no ledger entry
- [ ] PAY9 Pay by non-buyer: member of event's org -> 403; anyone else -> 404 [S]
- [ ] PAY10 Pay vs cancel race, pay vs expiry, pay vs refund-of-event-cancel: one winner, ledger consistent [C]
- [ ] PAY11 Pay on cancelled event's order (cancelled by event cancel) -> 409 `invalid_order_state`
- [ ] PAY12 Precedence: 401, 404 (not buyer, non-member), 403 (member non-buyer), 400 (card invalid), 409 (state). Note: card validity (400) comes before state (409)

## OC. Order cancel, expiry, view
- [ ] OC1 `POST /orders/{id}/cancel` buyer -> 200 `{order}` status `cancelled`; inventory released immediately
- [ ] OC2 Not pending -> 409 `invalid_order_state`; after `expires_at` -> 409 `invalid_order_state`
- [ ] OC3 Cancel by non-buyer: member 403, others 404 [S]
- [ ] OC4 Unpaid past `expires_at` -> `expired`, inventory released; expiry enforced lazily on read AND by a sweeper [C]
- [ ] OC5 `GET /orders/{id}` -> `{order, tickets}`; buyer, or owner/staff of event's org; others 404 [S]
- [ ] OC6 Order status values: pending paid cancelled expired partially_refunded refunded
- [ ] OC7 `GET /me/orders` paginated, caller's orders only
- [ ] OC8 `GET /me/tickets` paginated, tickets where `holder_email` = caller email (case-insensitive) incl. imported tickets
- [ ] OC9 `GET /orgs/{orgId}/orders` owner/staff paginated, orders for org events; attendee/non-member 404 [S]
- [ ] OC10 Expired order shows `expired` immediately on GET after expiry (not stale `pending`) [C]
- [ ] OC11 Released inventory from cancel/expiry goes to waitlist first (WL10)
- [ ] OC12 Tickets: code >= 128 bits CSPRNG, unique, never sequential [S]
- [ ] OC13 `holder_email` defaults to buyer email
- [ ] OC14 Ticket code visible to buyer and org staff only [S]

## RF. Refunds
- [ ] RF1 `POST /orgs/{orgId}/orders/{orderId}/refunds` owner, {ticket_ids}, `Idempotency-Key` -> 201 `{refund, order}`
- [ ] RF2 Staff -> 403; non-member 404; order of another org (path mismatch) 404 [S]
- [ ] RF3 Order must be `paid` or `partially_refunded` else 409 `invalid_order_state`
- [ ] RF4 Amount = sum of those tickets' prices (cents)
- [ ] RF5 Refunded tickets -> `void`; inventory released (-> waitlist first)
- [ ] RF6 Order -> `refunded` if all tickets void, else `partially_refunded`
- [ ] RF7 Ticket from another order -> 400 `validation_error`; empty/non-array/dupe ids -> 400
- [ ] RF8 Ticket already void -> 409 `already_refunded`; checked-in -> 409 `ticket_checked_in`
- [ ] RF9 Any ticket fails -> nothing refunded (atomic)
- [ ] RF10 Idempotent (ID12); one `refund` ledger entry per refund; fires `order.refunded`
- [ ] RF11 Concurrent refunds of same ticket (different keys) -> one 201, other 409 `already_refunded` [C]
- [ ] RF12 Refund vs check-in race on same ticket: one wins [C]
- [ ] RF13 Refund of free-order tickets: amount 0, no ledger entry? (decision; keep ledger balanced)
- [ ] RF14 Precedence on refund: 404 > 403 > 400 (ticket from other order, bad key) > 409
- [ ] RF15 Idempotency-Key required on refund too, same format rules (ID1)

## LG. Ledger
- [ ] LG1 `GET /orgs/{orgId}/ledger` owner only (staff 403, non-member 404) -> `{items, next_cursor, summary}`
- [ ] LG2 Entry: org, order, type `payment|refund`, amount_cents, created_at
- [ ] LG3 `summary` = `{gross_cents, refunded_cents, net_cents}` over the WHOLE org regardless of page/limit
- [ ] LG4 Append-only: no update/delete path; DB trigger blocks it [S]
- [ ] LG5 `gross_cents` = sum of payment entries = total of every order ever paid, whatever status now
- [ ] LG6 `refunded_cents` = total price of every ticket voided by refund or event cancel; checked after concurrent buy+refund [C]
- [ ] LG7 `net = gross - refunded`
- [ ] LG8 Summary computed with an index-backed SUM (5k entries, p95 < 500ms); no full scan per request
- [ ] LG9 Summary and items consistent inside one snapshot (single tx / REPEATABLE READ) [C]
- [ ] LG10 Free orders write no ledger entries

## WL. Waitlist
- [ ] WL1 `POST /events/{eventId}/ticket-types/{ttId}/waitlist` auth -> 201 `{position}`
- [ ] WL2 Needs published, not-started event (else 404 / 409 `sales_closed`), tt of that event (else 404)
- [ ] WL3 `remaining` must be 0 else 409 `not_sold_out`
- [ ] WL4 Already on list -> 409 `already_on_waitlist` [C: parallel join same user]
- [ ] WL5 Position starts at 1, FIFO (created_at, then id)
- [ ] WL6 Positions shift when anyone ahead leaves or is promoted
- [ ] WL7 `DELETE .../waitlist` -> 204; not on list -> 404
- [ ] WL8 `GET .../waitlist/me` -> 200 `{position}`; not on list -> 404
- [ ] WL9 Promotion on inventory release (cancel, expiry, refund, order of event-cancel excluded): first in line gets `pending` order for 1 ticket, hold `ORDER_HOLD_SECONDS`; removed from list; fires `waitlist.promoted` [C]
- [ ] WL10 Each released unit promotes exactly one person; releasing 3 units promotes 3 (or fewer if list shorter)
- [ ] WL11 Free ticket type: promoted order is `paid` (as free order), tickets issued, no ledger
- [ ] WL12 Promoted order expiring/cancelled -> next in line promoted (chain) [C]
- [ ] WL13 Released inventory goes to public sale only when waitlist empty: public order for that tt gets `sold_out` while waitlist non-empty and no remaining [C]
- [ ] WL14 Promotion must not race with new public order stealing the unit [C] (do both under the tt row lock)
- [ ] WL15 Promoted user's order has no Idempotency-Key conflict; order appears in `/me/orders`
- [ ] WL16 Event cancel clears waitlist and does not promote

## CI. Check-in, attendees
- [ ] CI1 `POST .../events/{eventId}/check-in` owner/staff {code} -> 200 `{ticket}` with `status checked_in`, `checked_in_at`
- [ ] CI2 Already checked in -> 409 `already_checked_in`; two scanners same moment -> exactly one 200 [C]
- [ ] CI3 Void ticket -> 409 `ticket_void`
- [ ] CI4 Unknown code or ticket of different event -> 404 `not_found`
- [ ] CI5 Attendee/non-member -> 404/403 per rule (non-member 404, attendee 404) [S]
- [ ] CI6 Code lookup constant-time-ish, indexed, no enumeration oracle [S]
- [ ] CI7 Fires `ticket.checked_in` webhook exactly once (no code in payload)
- [ ] CI8 Check-in on pending/unpaid order tickets impossible (no tickets issued until paid)
- [ ] CI9 Missing/non-string `code` -> 400
- [ ] AT1 `GET .../attendees` owner/staff paginated tickets with holder and status; includes holder name+email, ticket_type, status, checked_in_at
- [ ] AT2 `?q=` case-insensitive substring on holder name OR email; `%` `_` literal [S]
- [ ] AT3 `q` with regex/SQL chars safe; very long q -> 4xx or empty, not 500 [S]
- [ ] AT4 Holder name for buyer tickets = buyer name; for imported = CSV name
- [ ] AT5 Attendee list p95 < 500ms with 10k tickets (indexes on event_id,created_at,id)

## CSV. Import and export
- [ ] CSV1 `POST .../attendees/import` multipart `file` -> 200 `{imported, errors}`
- [ ] CSV2 Header `email,name,ticket_type` (UTF-8, BOM tolerated, CRLF/LF, quoted fields with commas/newlines)
- [ ] CSV3 `ticket_type` = ticket type NAME of this event
- [ ] CSV4 Each valid row -> one complimentary ticket: price 0, no order, no ledger entry, holder = row
- [ ] CSV5 Invalid rows skipped, reported `errors:[{row, reason}]` with `row` 1-based data row; valid rows still imported (bad email, empty name, unknown ticket type, wrong column count)
- [ ] CSV6 Valid rows need more than `remaining` for any tt -> whole import 409 `sold_out`, nothing created [C: under row lock]
- [ ] CSV7 Imported tickets count against `remaining`
- [ ] CSV8 File > 1,048,576 bytes OR > 1,000 data rows -> 413 `payload_too_large` (enforce while streaming)
- [ ] CSV9 Missing `file` field / not multipart -> 400
- [ ] CSV10 Imported tickets get unguessable codes
- [ ] CSV11 Cancelled event import -> 409 `event_cancelled` (decision)
- [ ] CSV12 Duplicate rows (same email) each issue a ticket (decision)
- [ ] CSV13 `GET .../attendees.csv` owner/staff -> 200 `text/csv`
- [ ] CSV14 Columns `ticket_id,email,name,ticket_type,status,checked_in_at`; every ticket, every status
- [ ] CSV15 Formula-injection safe: cells starting `= + - @ \t \r` neutralised; quotes/commas/newlines escaped (RFC 4180) [S]
- [ ] CSV16 Export streams/handles 10k rows quickly

## CV. Cover images
- [ ] CV1 `PUT .../cover` owner/staff multipart `file` -> 200 `{cover_url}`
- [ ] CV2 PNG/JPEG by magic bytes, ignoring filename and Content-Type; else 400 `unsupported_media_type` (GIF, SVG, HTML named .png) [S]
- [ ] CV3 > 5,242,880 bytes -> 413 `payload_too_large` (limit enforced in stream)
- [ ] CV4 `GET /events/{eventId}/cover` public for published events -> 200 bytes with correct Content-Type (`image/png`|`image/jpeg`); draft/cancelled/no cover -> 404
- [ ] CV5 New upload replaces old
- [ ] CV6 `X-Content-Type-Options: nosniff` on image responses [S]
- [ ] CV7 No path traversal: store in DB bytea or random filename [S]
- [ ] CV8 Event objects carry `cover_url` (null if none)
- [ ] CV9 Draft event cover upload allowed for staff; cancelled -> 409 `event_cancelled` (decision)

## W. Webhooks
- [ ] W1 `POST /orgs/{orgId}/webhooks` owner {url, events:[...]} -> 201 `{webhook, secret}`; secret shown only here
- [ ] W2 `events` subset of: order.paid order.refunded ticket.checked_in waitlist.promoted event.cancelled; unknown/empty -> 400
- [ ] W3 URL only http/https else 400
- [ ] W4 Host resolving to loopback/private/link-local/metadata (127/8, 10/8, 172.16/12, 192.168/16, 169.254/16 incl 169.254.169.254, ::1, fc00::/7, fe80::/10, 0.0.0.0, IPv4-mapped IPv6, decimal/hex/octal IP forms, `localhost`) -> 400 at registration [S]
- [ ] W5 Exception: hostname in `WEBHOOK_ALLOWED_HOSTS`, exact match, case-insensitive [S]
- [ ] W6 Same checks at DELIVERY time (DNS rebinding): resolve, then connect to the resolved IP [S]
- [ ] W7 `GET /orgs/{orgId}/webhooks` owner, paginated, no secrets [S]
- [ ] W8 `DELETE .../webhooks/{id}` -> 204; stops future deliveries; foreign id 404
- [ ] W9 `GET .../webhooks/{id}/deliveries` owner paginated attempts `{status_code|null, created_at, ...}`; one row per attempt
- [ ] W10 Staff -> 403, non-member -> 404 [S]
- [ ] W11 Delivery `POST` JSON `{id, type, created_at, data}`; `id` unique per event, SAME on every retry
- [ ] W12 `data` = API-shaped objects (`{"order": {...}}`); ticket codes never included [S]
- [ ] W13 Headers `X-Gatehouse-Timestamp` (Unix s) and `X-Gatehouse-Signature: sha256=<hex>` = HMAC-SHA256(secret, `ts + "." + raw_body`); sign the exact bytes sent
- [ ] W14 Async: never delays/fails the triggering request (outbox row in the same tx, worker delivers)
- [ ] W15 Failure = non-2xx, redirect (not followed), or no response in 5s
- [ ] W16 Up to 5 total attempts; wait `BASE * 2^(attempt-1)` after each failed attempt (2,4,8,16 s by default)
- [ ] W17 Exactly one logical delivery per subscribed webhook per trigger, even under concurrency and app restart [C] (outbox unique(webhook,event), `FOR UPDATE SKIP LOCKED`, persisted next_attempt_at)
- [ ] W18 Pending deliveries resume after restart (worker polls DB)
- [ ] W19 Events fire: `order.paid` on pay (and free orders? decision: yes incl. free + promoted free); `order.refunded` per refund and per cancel-refund; `ticket.checked_in`; `waitlist.promoted`; `event.cancelled`
- [ ] W20 Webhook created after an event does not receive past events
- [ ] W21 Webhook secret >= 128 bit random, stored (needed to sign) but never logged/returned again [S]
- [ ] W22 Response bodies from receivers never echoed/stored beyond status code (no SSRF read-back) [S]
- [ ] W23 Deliveries to unreachable hosts do not block worker (per-delivery timeout, concurrency)

## N. Non-functional and security
- [ ] N1 p95 < 500ms at 50 concurrent clients on: public event list, public event detail, order detail, org order list, attendee list, ledger, order creation. Dataset: 1 org, 100 events, 10k tickets, 5k ledger entries; default limit
- [ ] N2 No secrets in logs or responses (passwords, tokens, webhook secrets, card numbers) [S]
- [ ] N3 No hardcoded credentials in repo; config via compose env [S]
- [ ] N4 Survives malformed input with 4xx (bad JSON, wrong types, huge strings, unexpected fields, null bytes, deep nesting, huge arrays) [S]
- [ ] N5 Body size limit on JSON (e.g. 1 MiB) -> 413 `payload_too_large` [S]
- [ ] N6 Mass assignment: unknown fields ignored/rejected, never set role/org_id/status/price via body [S]
- [ ] N7 IDOR sweep: every `{id}` route with another tenant's id -> 404 [S]
- [ ] N8 Security headers (nosniff, no stack traces, no `X-Powered-By`) [S]
- [ ] N9 Error messages never leak SQL/stack/paths [S]
- [ ] N10 Overselling, double payment, double check-in, ledger balance under load (the 15 point block) [C]
- [ ] N11 DB pool sized for 50+ concurrent; no connection leaks on error paths
- [ ] N12 CORS decision documented (none needed)
- [ ] N13 Unicode/emoji in names, 10k-char strings -> 400 not 500, null byte `\u0000` -> 400 (Postgres rejects) [S]
- [ ] N14 Integer overflow: huge numbers, `1e309`, floats in cents fields -> 400
- [ ] N15 Docker: runs as non-root, pinned images, db port not published (optional)
- [ ] N16 `docker compose up` readiness: api waits for db (healthcheck + depends_on condition)

## Docs and submission (not hidden-test, 10 pts + speed)
- [ ] S1 Public GitHub repo, link emailed to pierresarrailh@gmail.com before 19:00 with name in subject
- [ ] S2 `README.md`: architecture, how to run tests, known limitations
- [ ] S3 `HARNESS.md`: agent setup + where harness files live (files included)
- [ ] S4 `DECISIONS.md`: every judgment call where spec silent
- [ ] S5 First commit after 10:45; last commit <= 19:00 ET (earlier = more speed points, needs >= 80% tests)
- [ ] S6 Own tests in repo and runnable via documented command

## Count by flag (update when rows change)
Concurrency [C]: A4 A10 O2 O10 O15 O16 P7 E19 E20 E25 T9 T12 OR6 OR11 OR12 OR15 ID7 ID8 ID12 PAY4 PAY5 PAY10 OC4 OC10 RF11 RF12 LG6 LG9 WL4 WL9 WL10 WL12 WL13 WL14 CI2 CSV6 W17 N10
Security [S]: see tags above; run the `security-reviewer` agent against W4-W6, A5-A11, CV2, CSV15, AT2, N2-N9, N13.
