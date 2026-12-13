-- Invitations to create an account while sign-up is invite-only (SI-172).
-- With SIGNUP_MODE = "invite-only", a new account is created only for an
-- identity listed here (or, with the beta gate also on, one holding a valid
-- referral code). Existing accounts never need a row: signing in is unchanged.
--
-- email: lowercased address; the sign-up flow must have verified it (magic
--   link, or the provider's verified email).
-- github_login: lowercased GitHub login, matched only on a GitHub sign-up,
--   where the login comes from GitHub itself.
-- Exactly one of the two is set.
-- accepted_at / accepted_user_id: set when an account was created from the
--   invite. An accepted invite admits no one again; an admin removes it and
--   adds a new one to invite the same person a second time.
CREATE TABLE IF NOT EXISTS signup_invites (
  id TEXT PRIMARY KEY,
  email TEXT,
  github_login TEXT,
  note TEXT,
  invited_by TEXT,
  created_at TEXT NOT NULL,
  accepted_at TEXT,
  accepted_user_id TEXT,
  CHECK ((email IS NULL) != (github_login IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_signup_invites_email
  ON signup_invites (email) WHERE email IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_signup_invites_github_login
  ON signup_invites (github_login) WHERE github_login IS NOT NULL;
