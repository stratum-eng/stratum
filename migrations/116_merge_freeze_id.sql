-- SI-300: each merge freeze gets its own id, so lifting the freeze an admin
-- read removes exactly that freeze. Before this, a lift matched on who froze
-- and when, to the millisecond, and a refreeze by the same admin in the same
-- millisecond was removed with it.
--
-- freeze_id: a fresh random id written by every freeze, including one that
-- replaces the reason of a freeze already on. NULL on a row written before
-- this migration; a lift of such a row matches it the old way.

ALTER TABLE project_merge_freezes ADD COLUMN freeze_id TEXT;
