-- SI-228: whether the last evaluation of a change ran with no policy file on
-- the base branch (neither .stratum/policy.yaml nor stratum.config.json), so
-- only the default gates ran. NULL on rows evaluated before this column.
ALTER TABLE changes ADD COLUMN policy_absent INTEGER;
