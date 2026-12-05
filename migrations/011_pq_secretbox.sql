-- Step 11 (d), branch pq-upgrade only: encrypted webhook secrets. Additive; NULL = plaintext row (created before the flag).
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS secret_enc bytea;
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS secret_key_version integer;
