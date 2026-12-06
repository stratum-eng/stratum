-- Migration 090: a change waiting on a person to promote it (SI-54).
--
-- A change that edits GitHub workflows or the project's merge-protection
-- config can only be promoted by a person signed in; an agent's attempt is
-- refused. These columns record that refusal, so the person can be told at
-- once, reminded once a day later, and shown it on the change and the list.
--
-- All of it is about one evaluated revision (`promotion_waiting_sha`): a new
-- evaluation moves on, and a promotion clears it. On `changes` rather than a
-- table of its own so the project cascade, backup and erasure already cover it.
ALTER TABLE changes ADD COLUMN promotion_waiting_since TEXT;
-- 'github_workflows' | 'protected_config'
ALTER TABLE changes ADD COLUMN promotion_waiting_reason TEXT;
ALTER TABLE changes ADD COLUMN promotion_waiting_sha TEXT;
-- The person told: whoever's credential asked (the agent's owner for an agent).
ALTER TABLE changes ADD COLUMN promotion_waiting_user_id TEXT;
-- The change page's address, for the reminder sent from a cron with no request.
ALTER TABLE changes ADD COLUMN promotion_waiting_url TEXT;
ALTER TABLE changes ADD COLUMN promotion_notified_at TEXT;
ALTER TABLE changes ADD COLUMN promotion_reminded_at TEXT;

-- The reminder sweep's query: notified, not yet reminded.
CREATE INDEX IF NOT EXISTS idx_changes_promotion_reminder
  ON changes (promotion_notified_at)
  WHERE promotion_waiting_since IS NOT NULL AND promotion_reminded_at IS NULL;
