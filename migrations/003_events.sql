-- Events and ticket types. sold/held carry inventory; the CHECK is the oversell backstop.
CREATE TABLE events (
  id           text PRIMARY KEY DEFAULT ('evt_' || replace(gen_random_uuid()::text, '-', '')),
  seq          bigint GENERATED ALWAYS AS IDENTITY,
  org_id       text NOT NULL REFERENCES orgs(id),
  title        text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  description  text NOT NULL DEFAULT '' CHECK (char_length(description) <= 5000),
  timezone     text NOT NULL,
  starts_local text NOT NULL,  -- text on purpose: echoed exactly as sent
  ends_local   text NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'cancelled')),
  has_cover    boolean NOT NULL DEFAULT false,
  published_at timestamptz,
  cancelled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT events_ends_after_starts CHECK (ends_at > starts_at)
);
CREATE INDEX events_org_seq ON events(org_id, seq);
CREATE INDEX events_pub_seq ON events(seq) WHERE status = 'published';
CREATE INDEX events_pub_org_seq ON events(org_id, seq) WHERE status = 'published';

CREATE TABLE ticket_types (
  id            text PRIMARY KEY DEFAULT ('tt_' || replace(gen_random_uuid()::text, '-', '')),
  seq           bigint GENERATED ALWAYS AS IDENTITY,
  event_id      text NOT NULL REFERENCES events(id),
  name          text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  price_cents   integer NOT NULL CHECK (price_cents BETWEEN 0 AND 100000000),
  quantity      integer NOT NULL CHECK (quantity BETWEEN 1 AND 1000000),
  max_per_order integer NOT NULL DEFAULT 10 CHECK (max_per_order BETWEEN 1 AND 1000),
  sales_start   timestamptz,
  sales_end     timestamptz,
  sold          integer NOT NULL DEFAULT 0,  -- non-void tickets
  held          integer NOT NULL DEFAULT 0,  -- units in pending orders
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT tt_sales_window CHECK (sales_start IS NULL OR sales_end IS NULL OR sales_end > sales_start),
  CONSTRAINT tt_no_oversell CHECK (sold >= 0 AND held >= 0 AND sold + held <= quantity)
);
CREATE INDEX ticket_types_event_seq ON ticket_types(event_id, seq);
