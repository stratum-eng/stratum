-- Parts of a large diff or a git bundle sent to a workspace commit in pieces
-- (SI-138 part 2). An agent sends each part with its sha256, then finishes the
-- upload with `stratum_commit` (`upload` and `parts`), which reads the parts in
-- order, checks the whole against its sha256 and commits it.
--
-- One row per part; the upload is the set of rows with one upload_id.
-- upload_id: `upl_` and 32 hex digits, made by the server on the first part.
-- part: 1-based part number. A part sent again with the same sha256 is a
--   no-op; with a different one it is refused.
-- owner: who started the upload, `user:<id>` or `agent:<id>`. Only that
--   caller, on the same project and workspace, can add to or finish it.
-- kind: 'diff' (text of `git diff --binary`) or 'bundle' (base64 of a git bundle).
-- sha256: of this part's data exactly as sent.
-- bytes: UTF-8 length of data.
-- created_at: ISO 8601. An upload expires an hour after its first part; the
--   hourly sweep deletes expired rows, and a finished upload is deleted at once.
CREATE TABLE IF NOT EXISTS commit_upload_parts (
  upload_id TEXT NOT NULL,
  part INTEGER NOT NULL,
  owner TEXT NOT NULL,
  project_id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (upload_id, part)
);

CREATE INDEX IF NOT EXISTS idx_commit_upload_parts_created_at
  ON commit_upload_parts (created_at);
