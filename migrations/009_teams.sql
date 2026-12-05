-- Teams: nested groups inside an org. path = ancestor ids, root first, ending with the team's own id.
CREATE TABLE IF NOT EXISTS teams (
  id             text PRIMARY KEY DEFAULT ('tm_' || replace(gen_random_uuid()::text, '-', '')),
  seq            bigint GENERATED ALWAYS AS IDENTITY,
  org_id         text NOT NULL REFERENCES orgs(id),
  name           text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  parent_team_id text,
  path           text[] NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT teams_org_id_key UNIQUE (org_id, id),
  CONSTRAINT teams_parent_fk FOREIGN KEY (org_id, parent_team_id) REFERENCES teams (org_id, id),
  CONSTRAINT teams_path_depth CHECK (cardinality(path) BETWEEN 1 AND 5),            -- backstop for team_too_deep
  CONSTRAINT teams_path_self CHECK (path[cardinality(path)] = id),
  CONSTRAINT teams_path_root CHECK ((parent_team_id IS NULL) = (cardinality(path) = 1)),
  CONSTRAINT teams_path_parent CHECK (parent_team_id IS NULL OR path[cardinality(path) - 1] = parent_team_id)
);
CREATE INDEX IF NOT EXISTS teams_org_seq ON teams (org_id, seq);                    -- GET /teams pagination
CREATE INDEX IF NOT EXISTS teams_parent ON teams (org_id, parent_team_id);          -- self-FK check on delete, children lookup
CREATE INDEX IF NOT EXISTS teams_path_gin ON teams USING gin (path);                -- @> subtree, && covered set

CREATE TABLE IF NOT EXISTS team_memberships (
  team_id    text NOT NULL,
  user_id    text NOT NULL,
  org_id     text NOT NULL,                                                          -- denormalized: powers both cascades
  role       text NOT NULL CHECK (role IN ('lead', 'member')),
  seq        bigint GENERATED ALWAYS AS IDENTITY,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (team_id, user_id),                                                    -- one role per user per team
  CONSTRAINT team_memberships_team_fk   FOREIGN KEY (org_id, team_id) REFERENCES teams (org_id, id) ON DELETE CASCADE,
  CONSTRAINT team_memberships_member_fk FOREIGN KEY (org_id, user_id) REFERENCES memberships (org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS team_memberships_team_seq ON team_memberships (team_id, seq);   -- GET members pagination
CREATE INDEX IF NOT EXISTS team_memberships_user ON team_memberships (org_id, user_id) INCLUDE (team_id, role); -- scope query (index-only), member-removal cascade

ALTER TABLE events ADD COLUMN IF NOT EXISTS team_id text;                            -- NULL = no team; no backfill needed
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_team_fk' AND conrelid = 'events'::regclass) THEN
    ALTER TABLE events ADD CONSTRAINT events_team_fk FOREIGN KEY (org_id, team_id) REFERENCES teams (org_id, id);
  END IF;
END $$;                                                                              -- MATCH SIMPLE: NULL team_id skips the check
CREATE INDEX IF NOT EXISTS events_org_team_seq ON events (org_id, team_id, seq);     -- "has events?" (delete), events by team

ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS created_by text REFERENCES users(id);
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS lead_scoped boolean NOT NULL DEFAULT false;  -- true when a lead (non-owner) created it
CREATE INDEX IF NOT EXISTS webhooks_org_creator_seq ON webhooks (org_id, created_by, seq); -- a lead lists only their own

-- D89: every webhook that exists today was created by an owner (routes were owner-only), so none is lead-scoped.
UPDATE webhooks SET lead_scoped = false WHERE lead_scoped IS DISTINCT FROM false;
-- Lead-filtered ledger and order lists join through orders.event_id.
CREATE INDEX IF NOT EXISTS ledger_order ON ledger (order_id);
