-- Orders, items, refunds, tickets, ledger, idempotency keys, waitlist, webhook outbox.
CREATE TABLE orders (
  id              text PRIMARY KEY DEFAULT ('ord_' || replace(gen_random_uuid()::text, '-', '')),
  seq             bigint GENERATED ALWAYS AS IDENTITY,
  user_id         text NOT NULL REFERENCES users(id),
  event_id        text NOT NULL REFERENCES events(id),
  org_id          text NOT NULL REFERENCES orgs(id),
  status          text NOT NULL CHECK (status IN ('pending', 'paid', 'cancelled', 'expired', 'partially_refunded', 'refunded')),
  total_cents     bigint NOT NULL CHECK (total_cents >= 0),
  expires_at      timestamptz NOT NULL,
  card_last4      char(4),
  source          text NOT NULL DEFAULT 'api' CHECK (source IN ('api', 'waitlist')),
  idempotency_key text,
  paid_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at      timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX orders_user_seq ON orders(user_id, seq);
CREATE INDEX orders_org_seq ON orders(org_id, seq);
CREATE INDEX orders_event ON orders(event_id);
CREATE INDEX orders_expiry ON orders(expires_at) WHERE status = 'pending';
CREATE INDEX orders_ev_expiry ON orders(event_id, expires_at) WHERE status = 'pending';

CREATE TABLE order_items (
  id               text PRIMARY KEY DEFAULT ('oi_' || replace(gen_random_uuid()::text, '-', '')),
  order_id         text NOT NULL REFERENCES orders(id),
  ticket_type_id   text NOT NULL REFERENCES ticket_types(id),
  quantity         integer NOT NULL CHECK (quantity > 0),
  unit_price_cents bigint NOT NULL,
  UNIQUE (order_id, ticket_type_id)
);

CREATE TABLE refunds (
  id           text PRIMARY KEY DEFAULT ('rf_' || replace(gen_random_uuid()::text, '-', '')),
  order_id     text NOT NULL REFERENCES orders(id),
  org_id       text NOT NULL REFERENCES orgs(id),
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX refunds_order ON refunds(order_id);

CREATE TABLE tickets (
  id             text PRIMARY KEY DEFAULT ('tkt_' || replace(gen_random_uuid()::text, '-', '')),
  seq            bigint GENERATED ALWAYS AS IDENTITY,
  event_id       text NOT NULL REFERENCES events(id),
  ticket_type_id text NOT NULL REFERENCES ticket_types(id),
  order_id       text REFERENCES orders(id),
  order_item_id  text REFERENCES order_items(id),
  unit_no        integer,
  holder_email   text NOT NULL,
  holder_name    text NOT NULL DEFAULT '',
  code           text NOT NULL UNIQUE DEFAULT replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  price_cents    bigint NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  status         text NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'void', 'checked_in')),
  source         text NOT NULL DEFAULT 'purchase' CHECK (source IN ('purchase', 'import')),
  checked_in_at  timestamptz,
  voided_at      timestamptz,
  void_reason    text CHECK (void_reason IN ('refund', 'event_cancelled')),
  refund_id      text REFERENCES refunds(id),
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((status = 'void') = (void_reason IS NOT NULL)),
  UNIQUE (order_item_id, unit_no)
);
CREATE INDEX tickets_event_seq ON tickets(event_id, seq);
CREATE INDEX tickets_order ON tickets(order_id);
CREATE INDEX tickets_holder_seq ON tickets(lower(holder_email), seq);

CREATE TABLE ledger (
  id           text PRIMARY KEY DEFAULT ('led_' || replace(gen_random_uuid()::text, '-', '')),
  seq          bigint GENERATED ALWAYS AS IDENTITY,
  org_id       text NOT NULL REFERENCES orgs(id),
  order_id     text NOT NULL REFERENCES orders(id),
  type         text NOT NULL CHECK (type IN ('payment', 'refund')),
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  refund_id    text REFERENCES refunds(id),
  reason       text NOT NULL CHECK (reason IN ('purchase', 'refund', 'event_cancelled')),
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ledger_org_seq ON ledger(org_id, seq);
CREATE INDEX ledger_org_sum ON ledger(org_id, type) INCLUDE (amount_cents);
CREATE UNIQUE INDEX ledger_one_payment_per_order ON ledger(order_id) WHERE type = 'payment';

CREATE TABLE idempotency_keys (
  user_id         text NOT NULL REFERENCES users(id),
  scope           text NOT NULL CHECK (scope IN ('order', 'refund')),
  key             text NOT NULL,
  request_hash    bytea NOT NULL,
  response_status integer,
  response_body   text,  -- text, not jsonb: replays must be byte-identical (jsonb reorders keys)
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, scope, key)
);
CREATE INDEX idempotency_created ON idempotency_keys(created_at);

CREATE TABLE waitlist_entries (
  id             text PRIMARY KEY DEFAULT ('wl_' || replace(gen_random_uuid()::text, '-', '')),
  seq            bigint GENERATED ALWAYS AS IDENTITY,
  ticket_type_id text NOT NULL REFERENCES ticket_types(id),
  user_id        text NOT NULL REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (ticket_type_id, user_id)
);
CREATE INDEX waitlist_tt_seq ON waitlist_entries(ticket_type_id, seq);

CREATE TABLE webhooks (
  id         text PRIMARY KEY DEFAULT ('wh_' || replace(gen_random_uuid()::text, '-', '')),
  seq        bigint GENERATED ALWAYS AS IDENTITY,
  org_id     text NOT NULL REFERENCES orgs(id),
  url        text NOT NULL,
  events     text[] NOT NULL,
  secret     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX webhooks_org_seq ON webhooks(org_id, seq);

CREATE TABLE webhook_events (
  id         text PRIMARY KEY DEFAULT ('whe_' || replace(gen_random_uuid()::text, '-', '')),
  org_id     text NOT NULL REFERENCES orgs(id),
  type       text NOT NULL,
  data       jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE webhook_deliveries (
  id              text PRIMARY KEY DEFAULT ('whd_' || replace(gen_random_uuid()::text, '-', '')),
  event_id        text NOT NULL REFERENCES webhook_events(id),
  webhook_id      text NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  state           text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'failed')),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  locked_until    timestamptz,
  UNIQUE (event_id, webhook_id)
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries(next_attempt_at) WHERE state = 'pending';

CREATE TABLE webhook_delivery_attempts (
  id          text PRIMARY KEY DEFAULT ('wha_' || replace(gen_random_uuid()::text, '-', '')),
  seq         bigint GENERATED ALWAYS AS IDENTITY,
  delivery_id text NOT NULL REFERENCES webhook_deliveries(id) ON DELETE CASCADE,
  webhook_id  text NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event_id    text NOT NULL,
  attempt_no  integer NOT NULL,
  status_code integer,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX webhook_attempts_wh_seq ON webhook_delivery_attempts(webhook_id, seq);
