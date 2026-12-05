-- Process-wide secrets generated at first boot (cursor HMAC key). Never exposed.
CREATE TABLE IF NOT EXISTS app_config (
  key        text PRIMARY KEY,
  value      bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE app_config IS 'process-wide secrets generated at first boot (cursor HMAC key); never exposed';
