-- Identity and tenancy. Ids default in the database; RETURNING hands them back.
CREATE TABLE users (
  id            text PRIMARY KEY DEFAULT ('usr_' || replace(gen_random_uuid()::text, '-', '')),
  seq           bigint GENERATED ALWAYS AS IDENTITY,
  email         text NOT NULL CHECK (char_length(email) <= 254),
  email_norm    text GENERATED ALWAYS AS (lower(email)) STORED,
  name          text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT users_email_norm_key UNIQUE (email_norm)
);

CREATE TABLE sessions (
  token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  user_id    text NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_user_idx ON sessions(user_id);
CREATE INDEX sessions_expires_idx ON sessions(expires_at);

-- Failed logins only; successes and 429s are never recorded.
CREATE TABLE login_attempts (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email_norm text NOT NULL,
  at         timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX login_attempts_idx ON login_attempts(email_norm, at);

CREATE TABLE orgs (
  id         text PRIMARY KEY DEFAULT ('org_' || replace(gen_random_uuid()::text, '-', '')),
  seq        bigint GENERATED ALWAYS AS IDENTITY,
  name       text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  slug       text NOT NULL CHECK (slug ~ '^[a-z0-9-]{3,40}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT orgs_slug_key UNIQUE (slug)
);

CREATE TABLE memberships (
  org_id     text NOT NULL REFERENCES orgs(id),
  user_id    text NOT NULL REFERENCES users(id),
  role       text NOT NULL CHECK (role IN ('owner', 'staff')),
  seq        bigint GENERATED ALWAYS AS IDENTITY,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX memberships_org_seq ON memberships(org_id, seq);
CREATE INDEX memberships_user_seq ON memberships(user_id, seq);
