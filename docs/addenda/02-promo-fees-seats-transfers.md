Received 14:00 ET (2026-12-05). Raw text below, verbatim.

# Addendum B: Promo codes, transfers, reserved seats and fees

Dec 5, 2026 · @Pierre

Four changes: organizers can sell with promo codes, charge fees and tax, and sell reserved seats, and ticket holders can pass their tickets on to someone else. This addendum is part of the scored spec. The original spec and Addendum A still apply unless this addendum changes them.

Team rules from Addendum A apply to every new organizer route below: staff in teams can only use them for events they cover.

## 1. Promo codes

### Endpoints

| Method and path | Who | Body | Success |
| --- | --- | --- | --- |
| `POST /api/orgs/{orgId}/events/{eventId}/promo-codes` | Owner, staff | See below | `201 {promo_code}` |
| `GET /api/orgs/{orgId}/events/{eventId}/promo-codes` | Owner, staff | (none) | `200` paginated list of promo codes |
| `PATCH /api/orgs/{orgId}/events/{eventId}/promo-codes/{promoId}` | Owner, staff | `max_redemptions`, `ends_at`, `active` (any of them) | `200 {promo_code}` |

### Fields

| Field | Rules |
| --- | --- |
| `code` | Required. 4 to 32 characters: letters, digits and hyphens. Matched without regard to case, and returned in upper case. Unique within the event, otherwise 409 `promo_code_taken`. |
| `discount_type` | Required. `percent` or `amount`. |
| `discount_value` | Required integer. 1 to 100 for `percent`, at least 1 (cents) for `amount`. |
| `max_redemptions` | Optional integer of at least 1. Null means unlimited. |
| `ticket_type_ids` | Optional list of this event's ticket types. The code only discounts those. Omitted or empty means every ticket type of the event. Another event's ticket type returns 400. |
| `starts_at`, `ends_at` | Optional UTC timestamps. The code only works between them. `ends_at` must be after `starts_at`. |
| `active` | Defaults to `true`. An inactive code doesn't work. |

Responses also include `id`, `redemptions` (the current count, see below) and `created_at`.

### Editing

- Only `max_redemptions`, `ends_at` and `active` can change. Any other field returns 400.
- Lowering `max_redemptions` below the current `redemptions` returns 409 `max_redemptions_below_used`.
- Promo codes can't be deleted. Set `active` to `false` instead.

### Using a code

- `POST /api/events/{eventId}/orders` accepts an optional `promo_code` in the body. One code per order.
- A code that doesn't exist for this event, is inactive, is outside its time window, or doesn't apply to any ticket type in the order returns 400 `invalid_promo_code`. All four cases use the same message.
- A code that has reached `max_redemptions` returns 409 `promo_code_exhausted`.
- Each user can redeem a given code only once. A second order by the same user with the same code returns 409 `promo_code_already_used`, as long as their first order is `pending` or was paid.
- Each order with a code counts as one redemption, however many tickets it has. The redemption counts from the moment the order is created.
- If the order expires or is cancelled before it is paid, the redemption is released: the count goes down by one, and the user can use the code again. Refunds never release a redemption.
- `max_redemptions` must never be exceeded, and a user must never redeem a code twice, even when many orders with the same code arrive at once.
- The promo code is part of the body for idempotency. The same key with a different code, or with a code where there was none, returns 409 `idempotency_conflict`. A replay doesn't count as another redemption.
- Waitlist promotions never use promo codes.

## 2. Fees and tax

### New fields

| On | Field | Rules |
| --- | --- | --- |
| Ticket type | `fee_cents` | Service fee per ticket. Integer from 0 to 100,000,000. Defaults to 0. Settable on create and `PATCH`. |
| Event | `tax_rate_bps` | Tax rate in basis points (1 bp = 0.01%, so 1,300 is 13%). Integer from 0 to 2,500. Defaults to 0. Settable on create and `PATCH`. |

### What a ticket costs

Each ticket is priced when its order is created, and stores these values, which never change afterwards:

| Field | Value |
| --- | --- |
| `price_paid_cents` | The ticket type's `price_cents`, minus any promo discount |
| `fee_cents` | The ticket type's `fee_cents`. Promo codes never discount fees. |
| `tax_cents` | `(price_paid_cents + fee_cents) × tax_rate_bps / 10,000`, rounded to the nearest cent, with halves rounded up |

- A promo discount per ticket is `floor(price_cents × discount_value / 100)` for `percent`, and `min(discount_value, price_cents)` for `amount`. It only applies to tickets of eligible ticket types.
- Orders return `subtotal_cents` (ticket prices before discount), `discount_cents`, `fees_cents`, `tax_cents` and `total_cents`, where `total_cents = subtotal_cents - discount_cents + fees_cents + tax_cents`. Each is the sum over the order's tickets.
- An order is free only when its `total_cents` is 0. A ticket with price 0 but a fee is not free.
- Changing a ticket type's price or fee, or an event's tax rate, never changes orders that already exist.
- Public ticket type responses include `fee_cents`, and public event responses include `tax_rate_bps`, so buyers can see the full price before ordering.
- Tickets issued by CSV import cost nothing: price, fee and tax are all 0.

### Refunds

- A refund returns each ticket's `price_paid_cents + tax_cents`. **Fees are not refunded.**
- **Cancelling an event** refunds everything paid, fees included: `price_paid_cents + fee_cents + tax_cents` for each ticket.
- Each void ticket records `refunded_cents`, the amount paid back for it.
- A refund's `amount_cents` is the sum of its tickets' `refunded_cents`.

### Ledger

- A `payment` entry is the order's `total_cents`.
- `summary` gains `fees_cents` and `tax_cents`: the fees and tax that have been charged and not refunded.
- The ledger rules now read: `gross_cents` equals the total of every order that was ever paid, and `refunded_cents` equals the sum of `refunded_cents` over every void ticket. `net_cents = gross_cents - refunded_cents` as before.

## 3. Reserved seats

### Seated ticket types

- A ticket type can be **seated**. Create it with `seats`: a list of 1 to 5,000 seat labels, instead of `quantity`. Its `quantity` is the number of seats.
- Labels are 1 to 10 characters: letters, digits and hyphens, such as `A12` or `BAL-3`. They are unique within the ticket type, and orders match them, ignoring case. Responses use the label as it was created.
- Sending both `seats` and `quantity`, or neither, returns 400.
- Seats can't be changed after the ticket type is created. `PATCH` with `seats` or `quantity` on a seated ticket type returns 400.
- Ticket type responses include `seated: true` or `false`. For seated types, `remaining` is the number of available seats.

### Seat map

| Method and path | Who | Body | Success |
| --- | --- | --- | --- |
| `GET /api/events/{eventId}/ticket-types/{ttId}/seats` | Anyone, for published events | (none) | `200` paginated list of `{label, status}` in the order they were created |

`status` is `available`, `held` (in a pending order) or `sold`. Seats freed by a refund, expiry or cancellation are `available` again, unless the waitlist takes them first.

### Buying seats

- An order line for a seated ticket type sends `seats: ["A1", "A2"]` instead of `quantity`. Its quantity is the number of seats.
- Sending `quantity` for a seated type, `seats` for an unseated one, an unknown label, or the same seat twice in one order returns 400 `validation_error`.
- If any requested seat isn't available, nothing is held and the response is 409 `seat_unavailable`.
- `max_per_order` counts seats.
- For idempotency, the order of seats in a line doesn't make a body different.
- Each ticket of a seated type has a `seat` label. Tickets of unseated types have `seat: null`.
- A seat is never held or sold twice. When orders asking for overlapping seats arrive at the same moment, each seat goes to at most one of them, and every request gets a normal response, never a 500 or a timeout.

### Seats and other features

- **Waitlist:** works as before. A freed seat goes to the first person in line, as a `pending` order for that seat.
- **CSV import:** rows for a seated ticket type are invalid and reported in `errors`.
- **Transfers:** a transferred ticket keeps its seat.
- **Check-in, attendee lists and CSV exports** show each ticket's `seat`. The export gains a `seat` column after `ticket_type`.

## 4. Ticket transfers

### Endpoints

| Method and path | Who | Body | Success |
| --- | --- | --- | --- |
| `POST /api/tickets/{ticketId}/transfer` | The ticket's current holder | `to_email` | `200 {ticket}` |
| `GET /api/tickets/{ticketId}` | The ticket's current holder | (none) | `200 {ticket}` |

The current holder is the authenticated user whose email matches the ticket's `holder_email`, ignoring case. Anyone else gets 404 on both routes, including the buyer once the ticket has been passed on.

### Rules

- Only a `valid` ticket can be transferred. A void ticket returns 409 `ticket_void`. A checked-in ticket returns 409 `ticket_checked_in`.
- Transfers are allowed only while the event is published and hasn't started. Otherwise 409 `transfer_closed`.
- `to_email` must be a valid email, and different from the current holder's email, otherwise 400. The recipient doesn't need an account.
- A ticket can be transferred at most 3 times. The fourth attempt returns 409 `transfer_limit_reached`.
- A transfer sets `holder_email` to `to_email`, issues a **new** `code`, and adds 1 to the ticket's `transfer_count`. The ticket keeps its `id`, its order, its seat and everything it cost.
- The old code stops working at once. Checking in with it returns 404, like any unknown code.
- The new holder sees the ticket in `GET /api/me/tickets`. The previous holder no longer does.
- A transfer fires a `ticket.transferred` webhook. Its `data` holds the ticket without its code, plus `from_email` and `to_email`.

### Who sees the code

- Ticket codes let people in, so after a transfer only the new holder and the org's owners and staff may see the new code.
- `GET /api/orders/{orderId}` and `GET /api/me/orders` still show the buyer every ticket of their order, but without `code` for tickets someone else now holds. Their `holder_email` is shown.
- Attendee lists and CSV exports show the current holder.

### Races

The tests run transfers at the same moment as check-ins, refunds and other transfers of the same ticket. In every case, exactly one action wins, and the others fail as if it had already happened:

- Transfer and check-in with the old code: either the ticket is checked in and the transfer gets 409 `ticket_checked_in`, or the ticket is transferred and the check-in gets 404.
- Transfer and refund: either the ticket is void and the transfer gets 409 `ticket_void`, or the ticket is transferred and then refunded.
- Two transfers of the same ticket: exactly one succeeds. The other gets 404, because its caller is no longer the holder.

### Refunds of transferred tickets

- Refunds still go to the order's buyer, and work as before. A transferred ticket that is refunded becomes `void` for its new holder.

## New webhook event type

`ticket.transferred`

## New error codes

| Status | Codes |
| --- | --- |
| 400 | `invalid_promo_code` |
| 409 | `promo_code_taken`, `promo_code_exhausted`, `promo_code_already_used`, `max_redemptions_below_used`, `seat_unavailable`, `transfer_closed`, `transfer_limit_reached` |

---

# Analysis (builder, 14:05 ET)

## What we have today (commit c378bdb, Addendum A merged)
- Orders price tickets at `price_cents` only; `total_cents = Σ qty × price`; "free" = total 0; tickets store `price_cents`.
- Refunds return `price_cents` per ticket; event cancel returns the same; ledger summary `{gross, refunded, net}`; invariants I4/I7/I8 assume price-only money.
- Inventory = `sold`/`held` counters per ticket type (D58); no seats; promote() gives 1 unit to the head of line.
- Tickets: `code` rotates never; holder = `holder_email` (set at issue); `/me/tickets` matches it; buyer sees codes of all their order's tickets.
- Idempotency hash = event + merged lines (D59). Webhook types: 5 (CHECK-free text[], route enum in `src/webhooks/routes.ts`).
- Team rules (Addendum A) enforced through `orgEvent()` — every new organizer route under an event gets them for free if it uses it.

## Gap table
| # | Addendum B rule | Kind | Touches | Flags |
|---|---|---|---|---|
| 1 | Promo code CRUD (POST/GET/PATCH, no delete), team rules | NEW route | new `src/promo/`, migration | [S] |
| 2 | `promo_code` on order create; invalid/exhausted/already-used; per-user once; release on expire/cancel (not refund); part of idempotency body | CHANGED rule | `orders/routes.ts` create, `core.ts` release paths (`releaseOrderLocked`, `expireDue`), event cancel | [C][S] |
| 3 | `fee_cents` on ticket types, `tax_rate_bps` on events (create/PATCH/public DTO) | NEW field | events routes + DTO, migration | |
| 4 | Per-ticket `price_paid_cents`, `fee_cents`, `tax_cents` frozen at order creation; order `subtotal/discount/fees/tax/total` | CHANGED rule | `insertOrderLines`, `orderDto`, `ticketDto`, `issueTickets`, order_items | [C] |
| 5 | Free = total 0 (a fee makes a 0-price ticket non-free) | CHANGED rule | `insertOrderLines` free path, waitlist free promotion | |
| 6 | Refund returns price_paid + tax (no fee); cancel returns all incl. fee; `refunded_cents` per void ticket; refund amount = Σ | CHANGED rule | `refunds/routes.ts`, `events/cancel.ts`, migration | [C] |
| 7 | Ledger payment = total; summary + `fees_cents`, `tax_cents`; new gross/refunded definitions | CHANGED rule | ledger route (owner + lead variants), invariants | [C] |
| 8 | Seated ticket types (`seats` list, `seated`, labels), seat map route | NEW field + route | events routes, new seats table, public route | |
| 9 | Order lines with `seats`; 409 `seat_unavailable`; never double-held; no 500/timeout under overlap; max_per_order counts seats; hash ignores seat order | CHANGED rule | `parseItems`, create, `insertOrderLines`, pay (`issueTickets` seat per ticket) | [C] |
| 10 | Seat release on expiry/cancel/refund; waitlist takes a freed seat | CHANGED rule | `releaseOrderLocked`, `expireDue`, refund, `promote()` | [C] |
| 11 | CSV import rejects seated rows; check-in/attendees/export show `seat` (export column after `ticket_type`) | CHANGED rule | `attendees/routes.ts` | |
| 12 | Transfers: POST transfer + GET ticket (holder only, else 404), rules, limit 3, new code, `ticket.transferred` webhook | NEW route + webhook | new `src/tickets/` route, migration, webhooks enum | [C][S] |
| 13 | Code visibility: buyer sees no code for transferred-away tickets; `/me/tickets` follows holder | CHANGED rule | `ticketDto` call sites in orders routes | [S] |
| 14 | Races: transfer vs check-in / refund / transfer — exactly one wins | NEW rule | tickets row lock + guarded updates | [C] |
| 15 | 8 new error codes | NEW error code | `src/errors.ts` | |

## First read of the risk
- **The money path is the single biggest risk**: items 4-7 rewrite how every order, refund, cancel and ledger amount is computed, and the hidden tests will check exact cents (tax rounding half-up per ticket). It also changes existing tests' expectations only where fee/tax/promo are non-zero (defaults 0 keep today's numbers), so the regression suite is a strong safety net.
- **`src/orders/core.ts` is touched by 3 features** (pricing, promo release, seats claim/release/promote): one owner for that file, features land in sequence on it.
- **Seats** are a second inventory dimension: keep `sold`/`held` counters as the source of truth for counts (quantity = seat count) and add seat rows locked after the ticket type row, so the existing lock order and invariants still hold.
- **Transfers** are nearly independent (new route, tickets row lock), the safest to parallelise.

Research notes: `docs/research/addendum-02/` (pricing + ledger, promo codes, seats, transfers, spec lawyer + test matrix). Plan: `docs/plan/step-B1-promo-fees-seats-transfers.md`.
