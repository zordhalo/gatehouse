-- Replays must be byte-identical; jsonb reorders keys. No-op on databases created after 004 was fixed.
ALTER TABLE idempotency_keys ALTER COLUMN response_body TYPE text USING response_body::text;
