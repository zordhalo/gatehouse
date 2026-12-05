-- One row per attempt number: a re-recorded attempt (crash between POST and record) can never duplicate.
ALTER TABLE webhook_delivery_attempts ADD CONSTRAINT webhook_attempt_once UNIQUE (delivery_id, attempt_no);
ALTER TABLE webhook_delivery_attempts DROP COLUMN error; -- never stored: an error text would be a port-scan oracle
CREATE INDEX webhook_deliveries_leased ON webhook_deliveries(locked_until) WHERE state = 'pending' AND locked_until IS NOT NULL;
