-- Invitations an organization's admin sends to a teammate by email (SI-239).
--
-- While sign-up is invite-only, an open invite here admits its email through
-- the gate, as a row in signup_invites does, and the new account joins the
-- org with the role given. Only the named email is admitted, only into that
-- org, and never as an instance administrator.
--
-- email: lowercased address; matched only against an address the sign-up
--   flow verified (a magic link, or the provider's verified email).
-- role: the org role the person joins with.
-- expires_at: an invite admits no one after this (14 days from sending).
-- accepted_at / accepted_user_id: set when the invite was used: by a new
--   account at sign-up, or by an existing account it was added to directly.
-- withdrawn_at: set when an org admin or the instance administrator
--   withdrew it. A withdrawn invite admits no one.
-- An invite is open while accepted_at and withdrawn_at are null and
-- expires_at is in the future. An org may hold one open-or-expired unused
-- invite per email; sending again to an expired one withdraws it first.
CREATE TABLE IF NOT EXISTS org_invites (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('member', 'admin')),
  invited_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  accepted_user_id TEXT,
  withdrawn_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_org_invites_email ON org_invites (email);

CREATE INDEX IF NOT EXISTS idx_org_invites_org ON org_invites (org_id, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_org_invites_unused
  ON org_invites (org_id, email) WHERE accepted_at IS NULL AND withdrawn_at IS NULL;
