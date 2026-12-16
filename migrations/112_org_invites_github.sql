-- An org invite can name a GitHub account instead of an email (SI-250).
--
-- org_invites (migration 111) required an email. SQLite can't drop NOT NULL
-- in place, so the table is rebuilt: every row is copied unchanged into a new
-- table with email nullable and two new columns, then the old table is
-- dropped and the new one takes its name. Same columns, same three indexes,
-- plus one for GitHub invites. The table has no foreign keys and none point
-- at it. Code deployed before this migration reads and writes the email
-- columns only and keeps working: its rows always carry an email.
--
-- github_id: GitHub's numeric user id, as text, resolved through GitHub's
--   public API when the invite is sent. Matching is on this id only, so a
--   renamed account still matches and a re-registered login does not.
-- github_login: the login as it was when the invite was sent, for display.
-- Exactly one of email and github_id is set.
CREATE TABLE org_invites_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  email TEXT,
  github_id TEXT,
  github_login TEXT,
  role TEXT NOT NULL CHECK (role IN ('member', 'admin')),
  invited_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  accepted_user_id TEXT,
  withdrawn_at TEXT,
  CHECK ((email IS NULL) != (github_id IS NULL))
);

INSERT INTO org_invites_new (
  id, org_id, email, role, invited_by, created_at, expires_at, accepted_at,
  accepted_user_id, withdrawn_at
)
SELECT id, org_id, email, role, invited_by, created_at, expires_at, accepted_at,
  accepted_user_id, withdrawn_at
FROM org_invites;

DROP TABLE org_invites;

ALTER TABLE org_invites_new RENAME TO org_invites;

CREATE INDEX IF NOT EXISTS idx_org_invites_email ON org_invites (email);

CREATE INDEX IF NOT EXISTS idx_org_invites_org ON org_invites (org_id, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_org_invites_unused
  ON org_invites (org_id, email) WHERE accepted_at IS NULL AND withdrawn_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_org_invites_github ON org_invites (github_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_org_invites_unused_github
  ON org_invites (org_id, github_id) WHERE accepted_at IS NULL AND withdrawn_at IS NULL;
