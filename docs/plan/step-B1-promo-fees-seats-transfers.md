# Step B1: Addendum B (promo codes, fees and tax, reserved seats, transfers)

← [master](README.md) · [addenda drill](addenda.md) · raw + gap analysis: [`../addenda/02-promo-fees-seats-transfers.md`](../addenda/02-promo-fees-seats-transfers.md)

Research (read the named section, not the whole file): [01 pricing + ledger](../research/addendum-02/01-pricing-ledger.md) ·
[02 promo codes](../research/addendum-02/02-promo-codes.md) · [03 seats](../research/addendum-02/03-seats.md) ·
[04 transfers](../research/addendum-02/04-transfers.md) · [05 spec lawyer + test matrix](../research/addendum-02/05-spec-lawyer.md)

## Goal and shape

Four features, three of which change the money and inventory core. To build in parallel without collisions:
- **New code lives in new modules owned by one agent each** (`src/promo/`, `src/seats/`, `src/tickets/`), exposing small
  functions that take the transaction handle.
- **The core files are owned by the builder only** (`src/orders/core.ts`, `src/orders/routes.ts`, `src/refunds/routes.ts`,
  `src/events/cancel.ts`, `src/events/routes.ts`, `src/attendees/routes.ts`, `src/events/dto.ts`, migration 010), who wires the
  module functions in at fixed call points.
- **Fee, tax and promo default to 0/absent**, so every existing amount assertion still holds; the ~700-test suite is the
  regression net. Only exact key-set tests and summary `deepEqual`s change (01 §7 lists them).

## Time box (received 14:00 ET)

| ET | Phase | Who |
|---|---|---|
| 14:15 to 14:40 | 1. Foundation: migration 010 (all four slices), error codes, ids, `pricing.ts` + unit test, DTO fields, event/ticket-type create+PATCH (fee, tax, seated) | builder |
| 14:15 to 15:15 | 2. Module lanes in parallel (typecheck only, no docker) | agents B-promo, B-seats, B-transfers |
| 14:15 to 15:00 | 2. Tests first in parallel | agents TB1, TB2 |
| 14:40 to 15:40 | 3. Wire modules into the core (order create, pay, release paths, refunds, cancel, ledger, promote, attendees/CSV) | builder |
| 15:40 to 16:10 | 4. Integrate and verify (full, conc, slow, invariants, seeded load on ledger + order-create, fresh boot) | builder |
| 16:10 to 16:50 | 5. Review gate, 2 agents in parallel | G3, G4 |
| 16:50 to 17:10 | 6. Fix blockers/majors, push | builder |

**Cut order if late** (each cut is a commit of its own; a later commit still counts): seats last (most self-contained,
hardest); never cut fees/tax/refund amounts (they change every money assertion) or the promo redemption guarantees.

## Binding decisions (D97+ in DECISIONS.md)

| ID | Decision (source) |
|---|---|
| D97 | One migration `010_addendum_b.sql` holding all four slices' DDL (01 §1, 02 §1, 03 Migration SQL, 04 §1), additive and idempotent, guarded backfill (existing tickets: `price_paid = price`, fee 0, tax 0; void tickets `refunded_cents = price`; ledger rows fee/tax 0). |
| D98 | Per-unit amounts on `order_items` (`unit_price_cents` = list price, plus `unit_discount_cents`, `unit_fee_cents`, `unit_tax_cents`); `issueTickets` copies them to each ticket; orders store `subtotal/discount/fees/tax/total` with a CHECK tying them (01 §0). |
| D99 | Tax per ticket: `round_half_up((price_paid + fee) × bps / 10000)` in integer math (`floor((2·x·bps + 10000) / 20000)`); discount per ticket `floor(price × v / 100)` (percent) or `min(v, price)` (amount), eligible types only; promo never discounts fees (01 §2). |
| D100 | Free = `total_cents = 0` exactly (a fee makes a 0-price ticket non-free). Waitlist promotions price at promotion time with current fee/tax, never with a promo. CSV imports: price, fee, tax all 0. |
| D101 | Refund returns `price_paid + tax` per ticket (fee kept); event cancel returns `price_paid + fee + tax`; each void ticket stores `refunded_cents`; refund `amount_cents = Σ refunded_cents`. Ledger rows gain `fee_cents`/`tax_cents` (the fee/tax part of the entry); `summary.fees_cents = Σ payment.fee − Σ refund.fee`, `tax_cents` likewise ("charged and not refunded": a cancelled event contributes 0). Owner and lead (D92) summaries use the same query shape. |
| D102 | Promo codes: `pc_` ids, code stored upper-case, unique per event; `orders.promo_code_id`; a partial UNIQUE `(promo_code_id, user_id)` over `pending, paid, partially_refunded, refunded` makes "never twice" a DB guarantee; only `cancelled`/`expired` release (refunds never). Redeem = promo row `FOR NO KEY UPDATE` then guarded increment with a CHECK backstop. Global lock order: idempotency row → event → orders → promo → ticket types (asc) → seats → tickets (02 §2). |
| D103 | Order-create error order: pre-lock 400s (body, seats shape, `invalid_promo_code` is checked under lock but is a 400) → `idempotency_conflict` → `max_per_order_exceeded` → `invalid_promo_code` → `sales_closed` → `promo_code_already_used` → `promo_code_exhausted` → `sold_out` → `seat_unavailable` (02 §4). The promo code (upper-cased) is part of the idempotency hash only when present; seat labels sorted and upper-cased; unseated lines keep the old encoding (existing keys stay valid). |
| D104 | Promo PATCH accepts only `max_redemptions`, `ends_at`, `active`; any other key 400; `{}` is a 200 no-op; lowering below `redemptions` 409 `max_redemptions_below_used` (under the row lock). Routes go through `orgEvent()` (team rules, 404 for invisible events). Cancelled event: 409 `event_cancelled` on create/PATCH. |
| D105 | Seats: a `seats` table (status stored, `order_id`), `ticket_types.seated`, `tickets.seat` (label) + `seat_id`; quantity = seat count so `sold`/`held` counters and I1-I3 stay the inventory truth; every seat mutation happens under the ticket type row lock, then a guarded `UPDATE ... WHERE status = 'available'`, then a unique partial index on live tickets (03). A seated line skips the `sold_out` pre-check: unavailable seats are `seat_unavailable`. |
| D106 | Seat map: public, published only (else 404), sweeps overdue holds first, keyset by creation order. Unseated type: 404. `promote()` on a seated type gives the head of line the lowest-id available seat. Event cancel frees all seats. |
| D107 | Transfers: holder = authenticated user whose email equals `holder_email` ignoring case, else 404 (also the buyer after a transfer). Order: 404 (not holder) → 400 (`to_email` invalid or same) → 409 (`transfer_closed` > `ticket_void` > `ticket_checked_in` > `transfer_limit_reached`). One transaction: event `FOR SHARE`, ticket `FOR UPDATE`, re-check all, new code, `transfer_count + 1` (CHECK <= 3), `emit('ticket.transferred', {ticket (no code), from_email, to_email})` (04). |
| D108 | Code visibility: a ticket's `code` is shown only to its current holder (case-insensitive email match) and to org owners/staff who can see the event; `GET /orders/:id` and `/me/orders` show the buyer all tickets but omit `code` on tickets now held by someone else. |

Ambiguities not listed here: take the default in the research note's "Open questions" and record it as a DECISIONS entry.

## File ownership

| Owner | Files |
|---|---|
| builder | `migrations/010_addendum_b.sql`, `src/errors.ts`, `src/lib/ids.ts`, `src/orders/pricing.ts` (+ `.test.ts`), `src/orders/core.ts`, `src/orders/routes.ts`, `src/refunds/routes.ts`, `src/events/cancel.ts`, `src/events/routes.ts`, `src/events/dto.ts`, `src/attendees/routes.ts`, `src/webhooks/routes.ts` (enum), `src/routes/index.ts`, `scripts/check-invariants.sql`, existing tests' key sets, `DECISIONS.md` |
| B-promo | `src/promo/routes.ts`, `src/promo/core.ts` |
| B-seats | `src/seats/core.ts`, `src/seats/routes.ts` |
| B-transfers | `src/tickets/routes.ts` |
| TB1 | `tests/promo*.test.ts`, `tests/pricing.test.ts`, `tests/conc/promo.test.ts`, `tests/addendum-b-helpers.ts` |
| TB2 | `tests/seats.test.ts`, `tests/transfers.test.ts`, `tests/conc/seats.test.ts`, `tests/conc/transfers.test.ts`, `tests/seats-transfers-helpers.ts` |

Every agent: Sonnet, background, never `docker compose up/down/build/restart` or colima, heavy commands alone through the
gate wrapper, never commit, edit only owned files, final message = files + interface + assumptions.

## Module interfaces (agents implement exactly these; the builder calls them)

```ts
// src/promo/core.ts  (all take the transaction handle; the builder calls them inside order create / release paths)
export type Promo = { id: string; discount_type: 'percent' | 'amount'; discount_value: number; ttIds: string[] /* [] = all */ };
export function normCode(raw: unknown): string | null;               // trims? no: validates shape, returns upper-case or null (absent/null)
export async function lockPromo(tx, eventId: string, code: string): Promise<Promo>;   // FOR NO KEY UPDATE; 400 invalid_promo_code if missing/inactive/outside window (DB clock)
export function assertApplies(p: Promo, ttIds: string[]): void;      // 400 invalid_promo_code if no eligible type in the order
export async function redeem(tx, p: Promo, userId: string): Promise<void>; // 409 already_used (live order by user) then 409 exhausted (guarded increment)
export async function releaseFor(tx, orders: { promo_code_id: string | null }[]): Promise<void>; // grouped decrement, promo ids asc
export function promoRoutes(app, ctx): void;                          // CRUD, orgEvent() for team rules, sweepEvent before reads
// src/seats/core.ts
export function parseSeatLabels(raw: unknown): string[];             // 400 shape; dedupe check (same seat twice -> 400)
export async function resolveSeats(q, ttId: string, labels: string[]): Promise<{ id: number; label: string }[]>; // 400 unknown label
export async function createSeats(tx, ttId: string, labels: string[]): Promise<void>; // ticket type create (1..5000, unique ci)
export async function claimSeats(tx, orderId: string, ttId: string, seatIds: number[]): Promise<void>; // 409 seat_unavailable; caller holds tt lock
export async function sellSeats(tx, orderId: string): Promise<{ seat_id: number; label: string; ticket_type_id: string }[]>; // held -> sold, for issueTickets
export async function releaseSeats(tx, orderIds: string[]): Promise<void>; // held -> available (expiry/cancel)
export async function freeTicketSeats(tx, ticketIds: string[]): Promise<void>; // sold -> available (refund)
export async function freeEventSeats(tx, eventId: string): Promise<void>;     // event cancel
export async function nextFreeSeat(tx, ttId: string): Promise<{ id: number; label: string } | null>; // promote
export function seatRoutes(app, ctx): void;                           // GET /api/events/:eventId/ticket-types/:ttId/seats
// src/tickets/routes.ts
export function ticketRoutes(app, ctx): void;                         // POST /api/tickets/:ticketId/transfer, GET /api/tickets/:ticketId
```

## Phase 1: foundation (builder)
1. Migration 010 from the four notes (one file, D97). 2. Error codes (8 new, plus existing reuse). 3. `ids.ts` prefix `pc`.
4. `pricing.ts`: `priceUnit({price, fee, bps, discount})` and `unitDiscount(promo, price, eligible)` with the 01 §2 vectors as a
unit test. 5. DTOs: order (`subtotal_cents`, `discount_cents`, `fees_cents`, `tax_cents`), ticket (`price_paid_cents`,
`fee_cents`, `tax_cents`, `refunded_cents`, `seat`, `transfer_count`), ticket type (`fee_cents`, `seated`), event
(`tax_rate_bps`). 6. Event create/PATCH `tax_rate_bps`; ticket type create/PATCH `fee_cents`; seated create via
`createSeats` (stub until B-seats lands), `seats`+`quantity` rules. 7. `EVENT_TYPES` += `ticket.transferred`.
Typecheck, rebuild, regression (only key-set tests may fail; fix them), commit `feat(addendum-02): foundation`, push.

## Phase 2: lanes (agents; spawned with the plan)
- **B-promo**: 02 §1-§5, §8. Implements the interface + CRUD routes + DTO. Registers nothing (builder adds the route line).
- **B-seats**: 03 Claim/Release/Seat map/Ticket type rules. Interface + seat map route.
- **B-transfers**: 04 in full: routes, transaction, races, `ticketDto` usage with code; emits via `emit(tx, orgId, 'ticket.transferred', data, eventId)`.
- **TB1** (from 05 matrix + 01/02): promo CRUD, use, redemption races [C], fee/tax vectors (half-up per ticket), order totals,
  refund vs cancel amounts, ledger summary fees/tax (owner and lead), idempotency with codes.
- **TB2** (from 05 matrix + 03/04): seated types, seat map, buying, `seat_unavailable`, overlap races [C] (no 500/timeout),
  release paths + waitlist seat, CSV import/export seat column, transfers (routes, rules, limit, races [C], code visibility [S], webhook).

## Phase 3: wiring (builder, in this order, each followed by its tests)
1. Pricing in `insertOrderLines` (+ order totals, free rule), `issueTickets` (per-ticket amounts), pay (ledger fee/tax), `promote()` pricing.
2. Refund and cancel amounts, `refunded_cents`, ledger summary fields (owner + lead), invariants I4/I7/I8 replaced, I4b/I4c/I17 added (01 §5).
3. Promo in order create (lock order D102, errors D103, hash), release in `releaseOrderLocked`/`expireDue`/event cancel.
4. Seats in `parseItems`, create (claim), pay (`sellSeats` → ticket seat), release paths, refund (`freeTicketSeats`), cancel, `promote()` (`nextFreeSeat`); attendees/check-in/CSV `seat`; CSV import rejects seated rows.
5. Code visibility in order views (D108); register promo, seats, tickets routes.

## Phase 4: verify
Full suite + conc + slow (test stack) + invariants; re-seed and `npm run load -- --route ledger` and `order-create` (p95 < 500);
fresh `down -v && up` < 60 s. Commit `feat(addendum-02): ...` per feature as each lands green; push each.

## Phase 5: gate (background, Sonnet)
- **G3** Grader (tests drafted from the addendum alone) + Spec Lawyer (every sentence → code + test; old behaviour still in place).
- **G4** Adversary (promo abuse: brute force codes, reuse across users/keys, negative totals; transfer IDOR and code leaks; seat
  label injection; team rules on promo routes) + Chaos (redemption cap races, seat overlap races, transfer vs check-in/refund/transfer,
  invariants after a seated + promo storm).
Same HARD LIMITS as the Addendum A gate. Reports `docs/reviews/addendum-02-*.md`.

## Exit criteria
- [ ] All ADD-2 tests green; full, conc, slow green; invariants clean (incl. new money and seat invariants).
- [ ] Exact cents: tax half-up per ticket, discounts, totals, refunds (fee kept), cancel (fee returned), ledger summary fees/tax.
- [ ] Redemption cap and once-per-user hold under concurrency; seats never double-held; transfers race outcomes as specified.
- [ ] p95 < 500 ms on ledger and order creation with the new columns; fresh boot healthy.
- [ ] Gate filed, zero open blockers/majors; DECISIONS D97+, README (new sections), HARNESS row, checklist ADD-2 rows; pushed.
