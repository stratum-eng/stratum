-- Migration 099: tie a cost row to the recording that wrote it (SI-130).
--
-- A recording site that may run twice for the same spend (a reviewer job
-- whose completion fails after its costs were written, then is completed
-- again) passes a key naming that spend, and each of its rows carries the key
-- with the sample's position (`<key>#<index>`). A second recording under the
-- same key writes nothing, so the ledger and the usage aggregate count the
-- spend once.
--
-- NULLABLE, and NULL for every row that is not keyed: every historical row,
-- and every recording site that has no retry that could repeat it. A UNIQUE
-- index treats NULLs as distinct in SQLite, so unkeyed rows never conflict.
-- The key also says where a row came from: a reviewer job's rows start with
-- `reviewer_job:<job id>:<claim>`, so two recordings for one job can be told
-- apart by their claim.
ALTER TABLE cost_records ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_costs_idempotency_key
  ON cost_records(idempotency_key);
