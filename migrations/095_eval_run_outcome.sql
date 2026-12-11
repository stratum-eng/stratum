-- What an AI review run came to (SI-114): reviewed and passed or failed, an
-- advisory verdict that would have passed or blocked, or no verdict at all,
-- with the files that went unreviewed. JSON, written for `llm` rows only:
-- {"kind": "passed"|"failed"|"would_pass"|"would_block"|"incomplete",
--  "advisory": bool, "unreviewed": [path, ...]}.
--
-- Nullable: NULL on other evaluators and on rows from before this migration,
-- which the change page and the pull request comment still read from the
-- reason text.
ALTER TABLE eval_runs ADD COLUMN outcome TEXT;
