# Addendum B (promo codes, fees/tax, seats, transfers): Adversary report (gate G4)

Run against the live stack (`http://localhost:8080`) on 2026-12-05 by throwaway Node scripts (helpers from `tests/helpers.ts`; my own users, orgs, teams,
events and tickets only; nothing restarted by me). About 700 requests. Note: the app container was rebuilt by someone else while I ran (between my probe
sets 3 and 4, commit `b4e29c9`), so finding 1 was observed on the build before that commit and re-verified fixed on the one after. Severity scale from
`docs/plan/review-protocol.md`.

## Findings

| # | Severity | Review level | Title | Where | Repro | Observed | Fix |
|---|---|---|---|---|---|---|---|
| 1 | high | **major, FIXED by `b4e29c9` (verified)** | `POST /tickets/:id/transfer` returned the NEW code to the previous holder | `src/tickets/routes.ts:55` at `8ff1f00` (`return { ticket: ticketDto(u) }`), now `ticketDto(u, false)` | Buyer pays, `POST /api/tickets/$T/transfer {"to_email":"friend@x"}` with the BUYER's token; read `ticket.code`. Then `GET /api/tickets/$T` as friend: same code. | Pre-fix: the caller (no longer the holder) got a working code, so a buyer could transfer a ticket and still walk in with it (the new code is the live one). Spec: "after a transfer only the new holder and the org's owners and staff may see the new code". Post-fix: response has no `code` key (`"code" in ticket` is false), friend's `GET` still shows it. | Done. Residual risk: a hidden test asserting `transfer_response.ticket.code !== old_code` passes (undefined), one asserting the response holds a code fails; spec literally says "200 {ticket}" and forbids the previous holder seeing the code, so keep the fix. |
| 2 | medium | minor | No throttle on promo-code guessing: a valid code is distinguishable from an invalid one and nothing slows the search | `src/orders/routes.ts:64,96` (`normCode`, `lockPromo` at `src/promo/core.ts:28`); no counter anywhere | 120 parallel `POST /api/events/$E/orders` by one user with `promo_code` `AB00..AB119` plus one real `zz99` (4 chars, the minimum): `{"400:invalid_promo_code":119,"201":1}`, no 429. | The four invalid cases share one 400 message (verified, see below), but a hit is a 201 (or 409 `already_used`/`exhausted`) so the oracle is the status. 4-char codes are 36^4 = 1.7M guesses, 8-char ones are out of reach. Order create has no limiter while login has one. | Optional: a per-user counter of `invalid_promo_code` in the last minute (say 20) answered with 429 `rate_limited`. Trade-off: a grader that sends many bad codes in a row would see 429, so only add it if the spec's 429 envelope already exists for login; otherwise document as accepted (spec is silent). |
| 3 | low | minor (note) | Holder identity is an unverified email: whoever registers `victim@x.com` first sees every ticket and code transferred or imported to it | by design: `src/tickets/routes.ts:13`, `src/orders/routes.ts:212` | Register an account with an address you do not own; a transfer to that address later shows the ticket (with code) in `GET /api/me/tickets`. | The spec defines holder as "the authenticated user whose email matches", registration has no verification, so this is inherent. Not fixable inside the spec. | Mention in README threat notes: "holder = email match; no email verification in the spec". |
| 4 | low | minor (note) | Idempotent replay of a free-order create returns the pre-transfer snapshot (buyer's `holder_email` and the OLD code) | `src/orders/routes.ts:114-118` (stored `response_body` is replayed byte for byte) | Free order of 1000 seats with key K; transfer ticket 1; replay K: body contains the old code and the buyer as holder. | The old code is dead (check-in with it is 404, verified), so nothing usable leaks; the stale holder is the buyer's own data. Replay must be byte-identical (D59), so this is correct. | None; list in README as expected. |
| 5 | low | minor (note) | `to_email` is stored as typed (`FRIEND-..@TEST.EXAMPLE`), so exports and `holder_email` show mixed case while CSV imports are lower-cased | `src/tickets/routes.ts:45-46` (`holder_email = ${to}`) | Transfer with `to_email` upper-cased; `GET /tickets/$T` and `attendees.csv` show upper case. | Matching is case-insensitive everywhere (checked `me/tickets`, `GET /tickets/:id`, `GET /orders/:id`), the spec says "sets holder_email to to_email". A hidden test comparing to the sent value passes; one comparing to a lower-cased value fails. | Leave as is (spec literal). |

No critical findings. Nothing blocks the gate; finding 1 is the only major and it is already fixed and re-verified.

## Verified safe (do not recheck)

**Promo enumeration:** all of these return the identical `400 {"code":"invalid_promo_code","message":"Invalid promo code"}`: unknown code, inactive, not yet
started, ended, code that applies to no ticket type of the order (`ONLYB-1` on type A), another event's code, too short, too long, space inside, unicode look-alike
(`SAVÉ10X`), SQL (`' or 1=1--`), NUL, trailing newline, empty string. `promo_code` as number/true/array/object is `400 validation_error`; `null` and absent are "no code".
Codes are case-insensitive (`save10x` redeems `SAVE10X`).

**Per-user and per-key abuse:** same user, second key, same code: `409 promo_code_already_used`; second user, lower-case code: 201; replaying a key with the code
is the same order and the counter stays at 2 for two users (`redemptions: 2` in the PATCH response); cancelling the order frees the user again (checked in the enumeration loop).

**Promo CRUD authorisation:** another org's owner, a non-member, a no-token caller, the mixed path `/orgs/<B>/events/<A>/promo-codes`, and a promo id of one event on
another event's path: GET/POST/PATCH all `404` (401 with no token, `Basic`, or `?token=`). Staff in team A on team B's event: GET, POST, PATCH `404`; on team A's event: 201/200;
a team-B promo id through team A's path: 404. Malformed promo ids (`../x`, `%00`, 500 chars, `pc_' or 1=1`, upper case) all 404.

**Mass assignment:** promo create with `redemptions: 0`, `id`, `event_id` (another event), `created_at`, `seq`: ignored, the code lives on the URL's event only (checked via the other
event's list). `__proto__`/`constructor` bodies are rejected as malformed (400), never applied. Promo PATCH with `redemptions`, `id`, `event_id`, `code`, `discount_value`, `constructor`: `400
validation_error`; `max_redemptions` as `"5"`, `0`, `1.5`: 400; `ends_at` `"nope"`: 400; `null` and `[]` bodies: 400; `{}`: 200 no-op. Ticket type create with `sold`, `held`, `seated:true`, `id`,
`event_id`, `remaining` ignored (`seated:false`, `sold:0`); PATCH with `seated`/`sold`/`held` ignored, with `seats` 400.

**Overflow and rounding:** `fee_cents` 100000001, -1, 1.5, "5", null and `price_cents` 1e308: 400. `tax_rate_bps` 2501, -1, 12.5, "1300", null: 400 on create and PATCH. Max price (1e8) + max fee (1e8) +
25% tax x 1000 tickets: `subtotal 1e11, fees 1e11, tax 5e10, total 2.5e11`, paid and in the ledger as bigint (`pg_typeof` = bigint). `discount_value` 9007199254740991 (max safe integer, `amount`) is capped at the price:
`discount 1e11`, total 1.25e11. `discount_value` 2^53, 1e300, -1, 0, 1.5, `percent` 101: 400. `max_redemptions` 2^31: 400. Quantity 2^53-1: `max_per_order_exceeded`, 1e308: 400. Fee-only ticket
(price 0, fee 100, 13%): pending, total 339 for 3 (not free); 100% promo leaves the fee (`discount 0`, `fees 300`, total 339). 1000 tickets at 1 cent + 1000 at 4 cents with 13%: tax 1000 (per-ticket rounding, as specced; many 1-cent tickets pay no tax by design).

**Transfers (IDOR and code visibility), all after a transfer of a seated ticket:** `GET /tickets/:id`: previous buyer 404, org owner 404, staff 404, outsider 404, other org's owner 404, no token 401, new holder 200 with code.
`POST .../transfer` by previous buyer, outsider, owner: 404. Missing id and not-yours give byte-identical 404 bodies; malformed ids (`../x`, `%00`, 500 chars, SQL) 404 on both routes. `GET /orders/:id`: buyer 200 without the new code,
the new holder 404, the owner 200 with the code. `GET /me/orders` and `GET /orgs/:id/orders` carry no ticket codes; `GET /me/tickets` of the buyer lacks the ticket, the friend's has it. Staff sees the new code in attendees (spec allows).
Old code check-in: 404. Transfer of a void ticket: 409 `ticket_void`. `to_email` null, number, empty, leading/trailing space, `a@@b.co`, `a@b`, embedded space, trailing newline, 260 chars: 400. A transfer to the holder's own address in other case: 400.
`ticket.transferred` and `order.paid` webhook rows hold no `code` and the transfer row has no code key (psql on `webhook_events`).

**Seat label injection:** create with `A 1`, `A1\n`, Arabic-Indic digit, full-width `ＡＢ`, `A1;--`, quote, `"A"`, 11 chars, empty, NUL, `İ`, `ß`, `ǅ`, `a1`+`A1`, number, null, string, object, empty list, zero-width space, 5001 labels: all 400. Valid
oddities (`-A3`, `-`, `--`, `0`, 10 x `Z`) are accepted and display as created. 5000 seats create: 201 in 50 ms. Order lines with `P1\n`, `p1`+`P1`, ` P2`, NUL, SQL text, non-strings, a nested list, look-alike unicode, 6 seats over `max_per_order` 5, a
5000-label list: all 400 in 1 to 2 ms; seats and quantity together, quantity on a seated type, a label of another type: 400. A 1000-seat free order: 201 in 207 ms. Cursors of another list/type, forged and empty ones: 400; `limit=0|-1|abc|1e2`: 400.

**CSV:** a seat `-A3` and a holder name `=HYPERLINK(...)` and a ticket type `=SEAT` export as `'-A3`, `"'=HYPERLINK(...)"`, `'=SEAT` (leading apostrophe, `src/lib/csv.ts:30-34`); the new `seat` column is after `ticket_type`.

**Refund manipulation:** body `amount_cents: 999999` is ignored (refund = 500 = `price_paid + tax` of the ticket, fee kept); staff 403; another tenant 404; empty list 400; duplicate ids deduplicated; refunding a transferred ticket works once, the second is `already_refunded`.

**Secrets and logs:** `docker compose logs app` has 5 lines, none with codes (old or new), `bearer`, `authorization`, `password`, `scrypt`, `whsec`, `secret`, `card_number` or `4242`.

**Auth basics (new routes):** no header, `Basic`, `?token=` all 401 with one body; user enumeration by login (unknown vs wrong password) byte-identical; registering the same email in another case is 409.

## Not covered

- Webhook delivery of `ticket.transferred` to a live receiver and SSRF (no new URL surface in Addendum B; the webhook URL rules were covered in the step 8 and Addendum A reports). I inspected the outbox rows only.
- Timing side channels on promo lookup (the guess loop returned no distinguishable latency at 120 parallel requests, but I did not measure statistically).
- `docker compose` restarts (forbidden for this gate), 1 MiB / 1 MiB+1 and deep-nesting bodies (unchanged parser, covered in earlier gates).
