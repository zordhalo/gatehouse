-- Addendum B: fees/tax + per-ticket amounts, promo codes, reserved seats, transfers. One file (D97); additive.
-- Sources: docs/research/addendum-02/01..04 (SQL taken verbatim from each note).

-- ===== Fees, tax, per-ticket amounts, refunded_cents, ledger fee/tax (01 §1) =====
-- Addendum B: fees, tax, per-ticket amounts, refunded_cents, ledger fee/tax components. Additive, re-runnable.

ALTER TABLE ticket_types ADD COLUMN IF NOT EXISTS fee_cents    integer NOT NULL DEFAULT 0;
ALTER TABLE events       ADD COLUMN IF NOT EXISTS tax_rate_bps integer NOT NULL DEFAULT 0;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS unit_discount_cents bigint NOT NULL DEFAULT 0,   -- unit_price_cents stays the list price
  ADD COLUMN IF NOT EXISTS unit_fee_cents      bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS unit_tax_cents      bigint NOT NULL DEFAULT 0;

-- orders: subtotal nullable first so the backfill is guarded by IS NULL (re-run safe), then NOT NULL.
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS subtotal_cents bigint,
  ADD COLUMN IF NOT EXISTS discount_cents bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fees_cents     bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_cents      bigint NOT NULL DEFAULT 0;
UPDATE orders SET subtotal_cents = total_cents WHERE subtotal_cents IS NULL;      -- old orders: no discount, fee or tax
ALTER TABLE orders ALTER COLUMN subtotal_cents SET NOT NULL;

-- tickets: price_paid backfilled from price_cents (old tickets had no promo), then DEFAULT 0 for CSV import rows.
ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS price_paid_cents bigint,
  ADD COLUMN IF NOT EXISTS fee_cents        bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_cents        bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS refunded_cents   bigint NOT NULL DEFAULT 0;
UPDATE tickets SET price_paid_cents = price_cents WHERE price_paid_cents IS NULL;
ALTER TABLE tickets ALTER COLUMN price_paid_cents SET DEFAULT 0, ALTER COLUMN price_paid_cents SET NOT NULL;
-- Old void tickets: a refund or cancel returned exactly price_cents (free orders and imports have price 0, so 0).
-- Guard: new data never has refunded = 0 with price_paid > 0 and fee = tax = 0 on a void ticket, so a re-run is a no-op.
UPDATE tickets SET refunded_cents = price_paid_cents
 WHERE status = 'void' AND refunded_cents = 0 AND price_paid_cents > 0 AND fee_cents = 0 AND tax_cents = 0;

-- ledger: the fee / tax part of each entry (old rows: 0, correct, nothing was ever charged as fee or tax).
ALTER TABLE ledger
  ADD COLUMN IF NOT EXISTS fee_cents bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_cents bigint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS ledger_org_sum2 ON ledger (org_id, type) INCLUDE (amount_cents, fee_cents, tax_cents);
DROP INDEX IF EXISTS ledger_org_sum;                                              -- superseded (same keys, fewer INCLUDEs)

-- Constraints, each added once (NOT EXISTS guard like 009).
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('ticket_types', 'tt_fee_range',        'fee_cents BETWEEN 0 AND 100000000'),
    ('events',       'events_tax_bps_range','tax_rate_bps BETWEEN 0 AND 2500'),
    ('order_items',  'oi_amounts',          'unit_discount_cents BETWEEN 0 AND unit_price_cents AND unit_fee_cents >= 0 AND unit_tax_cents >= 0'),
    ('orders',       'orders_total_parts',  'discount_cents BETWEEN 0 AND subtotal_cents AND fees_cents >= 0 AND tax_cents >= 0
                                             AND total_cents = subtotal_cents - discount_cents + fees_cents + tax_cents'),
    ('tickets',      'tickets_amounts',     'price_paid_cents BETWEEN 0 AND price_cents AND fee_cents >= 0 AND tax_cents >= 0
                                             AND refunded_cents BETWEEN 0 AND price_paid_cents + fee_cents + tax_cents
                                             AND (status = ''void'' OR refunded_cents = 0)'),
    ('ledger',       'ledger_parts',        'fee_cents >= 0 AND tax_cents >= 0 AND fee_cents + tax_cents <= amount_cents')
  ) AS v(tbl, name, expr) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = c.name AND conrelid = c.tbl::regclass) THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%s)', c.tbl, c.name, c.expr);
    END IF;
  END LOOP;
END $$;

-- ===== Promo codes (02 §1) =====
-- Promo codes. Code is stored upper-case, so UNIQUE (event_id, code) IS case-insensitive uniqueness.
CREATE TABLE promo_codes (
  id              text PRIMARY KEY DEFAULT ('pc_' || replace(gen_random_uuid()::text, '-', '')),  -- matches ID_RE
  seq             bigint GENERATED ALWAYS AS IDENTITY,
  event_id        text NOT NULL REFERENCES events(id),     -- org is reached through the event; no org_id to drift
  code            text NOT NULL CHECK (code ~ '^[A-Z0-9-]{4,32}$'),
  discount_type   text NOT NULL CHECK (discount_type IN ('percent', 'amount')),
  discount_value  bigint NOT NULL CHECK (discount_value >= 1),
  max_redemptions integer CHECK (max_redemptions IS NULL OR max_redemptions >= 1),
  redemptions     integer NOT NULL DEFAULT 0 CHECK (redemptions >= 0),
  ticket_type_ids text[] NOT NULL DEFAULT '{}',            -- '{}' = every ticket type of the event (validated in app)
  starts_at       timestamptz,
  ends_at         timestamptz,
  active          boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT promo_percent_range     CHECK (discount_type <> 'percent' OR discount_value <= 100),
  CONSTRAINT promo_window            CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at),
  CONSTRAINT promo_redemptions_le_max CHECK (max_redemptions IS NULL OR redemptions <= max_redemptions),  -- backstop
  CONSTRAINT promo_event_code        UNIQUE (event_id, code),
  UNIQUE (id, event_id)                                     -- target of the composite FK from orders
);
CREATE INDEX promo_codes_event_seq ON promo_codes(event_id, seq);

-- Redemption link. Composite FK: an order can only carry a code of ITS OWN event (MATCH SIMPLE: NULL promo = no check).
ALTER TABLE orders ADD COLUMN promo_code_id text;
ALTER TABLE orders ADD CONSTRAINT orders_promo_fk
  FOREIGN KEY (promo_code_id, event_id) REFERENCES promo_codes(id, event_id);

-- "A user must never redeem a code twice": DB-level guarantee over the LIVE statuses.
CREATE UNIQUE INDEX orders_promo_user_live ON orders(promo_code_id, user_id)
  WHERE promo_code_id IS NOT NULL AND status IN ('pending', 'paid', 'partially_refunded', 'refunded');

-- ===== Reserved seats (03) =====
-- Reserved seats. A seated ticket type has quantity = number of seat rows; sold/held stay the inventory counters.
ALTER TABLE ticket_types ADD COLUMN IF NOT EXISTS seated boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS seats (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,   -- also creation order (the seat map's keyset); never returned
  ticket_type_id text   NOT NULL REFERENCES ticket_types(id),
  label          text   NOT NULL CHECK (label ~ '^[A-Za-z0-9-]{1,10}$'),        -- as created; echoed in responses
  label_norm     text   GENERATED ALWAYS AS (upper(label)) STORED,              -- ASCII only, so locale-proof; orders match on this
  status         text   NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'held', 'sold')),
  order_id       text   REFERENCES orders(id),                                  -- the pending order holding it / the order that sold it
  CONSTRAINT seats_type_label UNIQUE (ticket_type_id, label_norm),              -- case-insensitive uniqueness + lookup index
  CONSTRAINT seats_order_iff_taken CHECK ((status = 'available') = (order_id IS NULL))
);
CREATE INDEX IF NOT EXISTS seats_tt_id ON seats (ticket_type_id, id);           -- seat map pages; promote's "lowest available"
CREATE INDEX IF NOT EXISTS seats_order ON seats (order_id) WHERE order_id IS NOT NULL;  -- release / pay by order

ALTER TABLE tickets ADD COLUMN IF NOT EXISTS seat_id bigint REFERENCES seats(id);
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS seat    text;   -- denormalised label (seats are immutable) so `select *` + ticketDto just works
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tickets_seat_both' AND conrelid = 'tickets'::regclass) THEN
    ALTER TABLE tickets ADD CONSTRAINT tickets_seat_both CHECK ((seat_id IS NULL) = (seat IS NULL));
  END IF;
END $$;
-- The sold-twice backstop: at most one live ticket per seat. Void tickets keep their seat_id for history.
CREATE UNIQUE INDEX IF NOT EXISTS tickets_one_live_per_seat ON tickets (seat_id) WHERE seat_id IS NOT NULL AND status <> 'void';

ALTER TABLE order_items ADD COLUMN IF NOT EXISTS seats text[];  -- labels as created, creation order; NULL for unseated lines

-- ===== Transfers (04 §1) =====
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS transfer_count integer NOT NULL DEFAULT 0
  CONSTRAINT tickets_transfer_count_ck CHECK (transfer_count BETWEEN 0 AND 3);
