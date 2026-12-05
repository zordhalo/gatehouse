-- Cover images live in the database: no file paths, so no traversal surface, and backups are one dump.
CREATE TABLE event_covers (
  event_id     text PRIMARY KEY REFERENCES events(id),
  content_type text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg')),
  bytes        bytea NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);
