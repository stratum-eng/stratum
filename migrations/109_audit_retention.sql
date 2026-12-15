-- Audit log retention and IP scrub on erasure (SI-180).
--
-- Migration 055 made audit_log append-only and 069 allowed three erasure
-- rewrites. This adds the two exceptions SI-180 needs, and nothing else:
--
--   1. DELETE of rows past the retention window, so an operator who sets
--      AUDIT_LOG_RETENTION_DAYS gets old rows removed by the daily
--      housekeeping job (`purgeExpiredAuditLog` in src/storage/audit-retention.ts).
--   2. D. An UPDATE that removes `ip` and `path` from the detail of an
--      `org.ip_access_denied` row whose actor is an account being erased, or
--      one of that account's agents (`scrubErasedUserIps` in
--      src/storage/deletion.ts).
--
--   3. An AFTER INSERT trigger that applies rule D to a refused-address row
--      written for an account already being erased (a request that passed
--      authentication just before the account was marked), so no such row
--      can slip in between the cascade's scrub and its actor rewrite.
--
-- A trigger cannot read the Worker's environment, so the purge first writes its
-- cutoff (a bare date, YYYY-MM-DD) into `audit_log_purge`, deletes, and clears
-- it again, all in one batch. The delete trigger allows a row to go only when
-- it is older than that cutoff AND older than a fixed 90-day floor: a bug or a
-- stray cutoff can never remove the last 90 days of history. With no cutoff
-- row, or a NULL cutoff, COALESCE makes the comparison false and every DELETE
-- aborts, as before. (Without COALESCE a NULL would make the WHEN not true and
-- the trigger would silently not fire, the same trap 055 records for updates.)
--
-- Rows are written with ISO 8601 times (2026-12-13T03:00:00.000Z), which sort
-- after the bare date of the same day, so a row goes once its whole day is
-- past the cutoff, the same rule as SI-181's retention purge.

CREATE TABLE IF NOT EXISTS audit_log_purge (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  purge_before TEXT
);

DROP TRIGGER IF EXISTS audit_log_no_delete;

CREATE TRIGGER audit_log_no_delete
BEFORE DELETE ON audit_log
WHEN NOT (
  OLD.created_at < COALESCE((SELECT purge_before FROM audit_log_purge WHERE id = 1), '')
  AND OLD.created_at < date('now', '-90 days')
)
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

-- 069's update trigger, with rule D added. A, B and C are unchanged.
DROP TRIGGER IF EXISTS audit_log_no_update;

CREATE TRIGGER audit_log_no_update
BEFORE UPDATE ON audit_log
WHEN NOT (
  -- Columns no erasure ever touches.
  NEW.id IS OLD.id
  AND NEW.action IS OLD.action
  AND NEW.actor_type IS OLD.actor_type
  AND NEW.created_at IS OLD.created_at
  AND NEW.org_id IS OLD.org_id
  AND NEW.project_id IS OLD.project_id
  AND (
    -- A. actor_id anonymization (055's rule, verbatim).
    (
      NEW.actor_id IS 'deleted-user'
      AND OLD.actor_id IS NOT NULL
      AND OLD.actor_id IS NOT 'deleted-user'
      AND NEW.subject IS OLD.subject
      AND NEW.detail IS OLD.detail
    )
    -- B. subject erasure.
    OR (
      NEW.subject IS 'deleted-user'
      AND NEW.actor_id IS OLD.actor_id
      AND NEW.detail IS OLD.detail
      AND OLD.subject IS NOT NULL
      AND OLD.subject IS NOT ''
      AND EXISTS (
        SELECT 1 FROM users
        WHERE deleting_at IS NOT NULL
          AND (users.id IS OLD.subject OR users.email IS OLD.subject)
      )
    )
    -- C. detail erasure, one identifier per statement.
    OR (
      NEW.actor_id IS OLD.actor_id
      AND NEW.subject IS OLD.subject
      AND NEW.detail IS NOT OLD.detail
      AND EXISTS (
        SELECT 1 FROM (
          SELECT id AS v FROM users WHERE deleting_at IS NOT NULL
          UNION
          SELECT email AS v FROM users WHERE deleting_at IS NOT NULL
        ) AS erased
        WHERE erased.v IS NOT 'deleted-user'
          AND erased.v IS NOT ''
          AND instr(OLD.detail, json_quote(erased.v)) > 0
          AND NEW.detail IS replace(OLD.detail, json_quote(erased.v), json_quote('deleted-user'))
      )
    )
    -- D. IP and path removed from a refused-address entry of an account being
    --    erased (SI-180). Only these two keys go; every other column and key
    --    stays as it was.
    OR (
      OLD.action IS 'org.ip_access_denied'
      AND NEW.actor_id IS OLD.actor_id
      AND NEW.subject IS OLD.subject
      AND NEW.detail IS NOT OLD.detail
      AND json_valid(OLD.detail)
      AND NEW.detail IS json_remove(OLD.detail, '$.ip', '$.path')
      AND OLD.actor_id IS NOT NULL
      AND (
        EXISTS (
          SELECT 1 FROM users
          WHERE users.deleting_at IS NOT NULL AND users.id IS OLD.actor_id
        )
        OR EXISTS (
          SELECT 1 FROM agents JOIN users ON users.id = agents.owner_id
          WHERE users.deleting_at IS NOT NULL AND agents.id IS OLD.actor_id
        )
      )
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

-- Rule D at write time: a refused-address row for an account (or its agent)
-- that is already being erased loses its IP and path as it is written. The
-- UPDATE goes through audit_log_no_update above, which allows exactly it.
CREATE TRIGGER IF NOT EXISTS audit_log_scrub_erased_ip
AFTER INSERT ON audit_log
WHEN NEW.action IS 'org.ip_access_denied'
  AND NEW.actor_id IS NOT NULL
  AND json_valid(NEW.detail)
  AND (json_type(NEW.detail, '$.ip') IS NOT NULL OR json_type(NEW.detail, '$.path') IS NOT NULL)
  AND (
    EXISTS (
      SELECT 1 FROM users WHERE users.deleting_at IS NOT NULL AND users.id IS NEW.actor_id
    )
    OR EXISTS (
      SELECT 1 FROM agents JOIN users ON users.id = agents.owner_id
      WHERE users.deleting_at IS NOT NULL AND agents.id IS NEW.actor_id
    )
  )
BEGIN
  UPDATE audit_log SET detail = json_remove(detail, '$.ip', '$.path') WHERE id = NEW.id;
END;
