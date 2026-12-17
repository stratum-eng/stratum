/**
 * A project's merge freeze (SI-293), migration 114.
 *
 * While a project has a row here, every merge into it is refused with
 * `409 MERGE_FROZEN`, forced or not, whoever asks. It is for the minutes around
 * a cutover or a rollback, when a merge would put the project ahead of the
 * copy someone is about to replace it with. A project admin sets and lifts it
 * (`src/routes/merge-freeze.ts`).
 *
 * Each change to the row goes in one `db.batch` with its audit entry, so the
 * freeze never changes without a record of who changed it.
 */

import type { ProjectEntry } from "../types";
import { AppError } from "../utils/errors";
import { newId } from "../utils/ids";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";
import { auditInsertStatement } from "./audit";
import { getUser } from "./users";

/** The longest reason kept, in characters. A sentence, not a document. */
export const MERGE_FREEZE_REASON_MAX = 200;

export interface MergeFreeze {
  projectId: string;
  /** The admin's own words, or null when they gave none. */
  reason: string | null;
  /** The admin's user id. */
  frozenBy: string;
  frozenAt: string;
  /**
   * This freeze's own id, new on every freeze (SI-300), which a lift matches
   * on. Absent on a freeze written before migration 116.
   */
  freezeId?: string;
}

interface MergeFreezeRow {
  project_id: string;
  reason: string | null;
  frozen_by: string;
  frozen_at: string;
  freeze_id: string | null;
}

function fromRow(row: MergeFreezeRow): MergeFreeze {
  return {
    projectId: row.project_id,
    reason: row.reason,
    frozenBy: row.frozen_by,
    frozenAt: row.frozen_at,
    ...(row.freeze_id ? { freezeId: row.freeze_id } : {}),
  };
}

function storageError(message: string, error: unknown, logger: Logger): AppError {
  logger.error(message, error instanceof Error ? error : undefined);
  return new AppError(message, "DATABASE_ERROR", 500);
}

/**
 * A reason as it is stored: control and bidirectional-formatting characters
 * turned into spaces, runs of whitespace collapsed, trimmed. Empty becomes
 * null. The reason is shown on the change page and in every merge refusal, so
 * nothing in it may break a line in a log or reorder the text around it. The
 * length is checked by the caller, on what this returns.
 */
export function normalizeFreezeReason(raw: string): string | null {
  const cleaned = raw
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
    .replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned === "" ? null : cleaned;
}

/**
 * Reads a project's freeze.
 *
 * @returns The freeze, or null when merges are open. An error is a failed
 *   read, which a merge path must treat as "may be frozen" and refuse.
 */
export async function getMergeFreeze(
  db: D1Database,
  logger: Logger,
  projectId: string,
): Promise<Result<MergeFreeze | null, AppError>> {
  try {
    const row = await db
      .prepare(
        "SELECT project_id, reason, frozen_by, frozen_at, freeze_id FROM project_merge_freezes WHERE project_id = ?",
      )
      .bind(projectId)
      .first<MergeFreezeRow>();
    return ok(row ? fromRow(row) : null);
  } catch (error) {
    return err(storageError("Failed to read the merge freeze", error, logger));
  }
}

/**
 * Freezes merges, or replaces the reason, by-line and time of a freeze that is
 * already on. Audited as `project.merge_frozen` in the same batch.
 */
export async function freezeMerges(
  db: D1Database,
  logger: Logger,
  args: {
    project: Pick<ProjectEntry, "id" | "ownerType" | "ownerId">;
    reason: string | null;
    userId: string;
    /** Whether the project was already frozen, read just before; recorded only. */
    wasFrozen: boolean;
  },
): Promise<Result<MergeFreeze, AppError>> {
  const freeze: MergeFreeze = {
    projectId: args.project.id,
    reason: args.reason,
    frozenBy: args.userId,
    frozenAt: new Date().toISOString(),
    freezeId: newId("frz"),
  };
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO project_merge_freezes (project_id, reason, frozen_by, frozen_at, freeze_id)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (project_id) DO UPDATE SET
             reason = excluded.reason,
             frozen_by = excluded.frozen_by,
             frozen_at = excluded.frozen_at,
             freeze_id = excluded.freeze_id`,
        )
        .bind(freeze.projectId, freeze.reason, freeze.frozenBy, freeze.frozenAt, freeze.freezeId),
      auditInsertStatement(db, {
        action: "project.merge_frozen",
        actorType: "user",
        actorId: args.userId,
        subject: args.project.id,
        project: args.project,
        detail: { reason: freeze.reason, wasFrozen: args.wasFrozen },
      }),
    ]);
    return ok(freeze);
  } catch (error) {
    return err(storageError("Failed to freeze merges", error, logger));
  }
}

/**
 * Lifts a freeze. Audited as `project.merge_unfrozen` in the same batch, with
 * the freeze it ended. Lifting a freeze that is not on writes nothing.
 *
 * @param current - The freeze as read just before, or null when there is none
 */
export async function unfreezeMerges(
  db: D1Database,
  logger: Logger,
  args: {
    project: Pick<ProjectEntry, "id" | "ownerType" | "ownerId">;
    userId: string;
    current: MergeFreeze | null;
  },
): Promise<Result<"lifted" | "changed", AppError>> {
  if (args.current === null) return ok("lifted");
  try {
    // Delete only the freeze that was read, and audit only if that delete
    // removed it: a freeze set again between the read and this write stays,
    // and nothing claims it was lifted. Matched on the freeze's own id, so
    // even a refreeze in the same millisecond stays (SI-300), and on who froze
    // it and when as well: while a deploy rolls out, a Worker from before
    // migration 116 can refreeze without writing a new id, and its new time
    // still tells the two freezes apart. A freeze from before the migration
    // has no id and is matched by who froze it and when.
    const remove = args.current.freezeId
      ? db
          .prepare(
            "DELETE FROM project_merge_freezes WHERE project_id = ? AND freeze_id = ? AND frozen_by = ? AND frozen_at = ?",
          )
          .bind(
            args.project.id,
            args.current.freezeId,
            args.current.frozenBy,
            args.current.frozenAt,
          )
      : db
          .prepare(
            "DELETE FROM project_merge_freezes WHERE project_id = ? AND freeze_id IS NULL AND frozen_by = ? AND frozen_at = ?",
          )
          .bind(args.project.id, args.current.frozenBy, args.current.frozenAt);
    const [deleted] = await db.batch([
      remove,
      auditInsertStatement(
        db,
        {
          action: "project.merge_unfrozen",
          actorType: "user",
          actorId: args.userId,
          subject: args.project.id,
          project: args.project,
          detail: {
            reason: args.current.reason,
            frozenBy: args.current.frozenBy,
            frozenAt: args.current.frozenAt,
          },
        },
        { previousStatementChangedRows: true },
      ),
    ]);
    return ok((deleted?.meta?.changes ?? 0) > 0 ? "lifted" : "changed");
  } catch (error) {
    return err(storageError("Failed to lift the merge freeze", error, logger));
  }
}

/**
 * The refusal a merge path answers while the project is frozen. Its words are
 * the whole of what an agent sees over MCP (the tool surfaces only `error`), so
 * they say what happened and who can undo it.
 */
export function mergeFrozenMessage(freeze: Pick<MergeFreeze, "reason">): string {
  if (freeze.reason === null) {
    return "Merges are frozen on this project. A project admin can lift the freeze.";
  }
  const stop = /[.!?]$/.test(freeze.reason) ? "" : ".";
  return `Merges are frozen on this project: ${freeze.reason}${stop} A project admin can lift the freeze.`;
}

/** A freeze as the API and the pages show it. */
export interface MergeFreezeView {
  frozen: boolean;
  reason: string | null;
  /** The username of the admin who froze merges; null when open, or the account is gone. */
  frozenBy: string | null;
  frozenAt: string | null;
}

/** Open: what {@link toMergeFreezeView} answers for a project with no freeze. */
export const MERGES_OPEN: MergeFreezeView = Object.freeze({
  frozen: false,
  reason: null,
  frozenBy: null,
  frozenAt: null,
});

/**
 * The view of a freeze, with the admin's username in place of their id. A
 * failed or empty lookup leaves `frozenBy` null rather than failing whatever
 * is being shown: the freeze is the fact that matters.
 */
export async function toMergeFreezeView(
  db: D1Database,
  logger: Logger,
  freeze: MergeFreeze | null,
): Promise<MergeFreezeView> {
  if (freeze === null) return MERGES_OPEN;
  let frozenBy: string | null = null;
  try {
    const user = await getUser(db, freeze.frozenBy, logger);
    if (user.success) frozenBy = user.data.username;
  } catch (error) {
    logger.warn("Could not read who froze merges", {
      projectId: freeze.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { frozen: true, reason: freeze.reason, frozenBy, frozenAt: freeze.frozenAt };
}

/** Why a merge backend stopped for the freeze, in the shape its outcome carries. */
export interface FrozenMergeOutcome {
  success: false;
  error: string;
  code: MergeFreezeCode;
}

/** The codes a merge refused by the freeze carries. */
export type MergeFreezeCode = "MERGE_FROZEN" | "MERGE_FREEZE_UNVERIFIABLE";

/**
 * The freeze, asked again by a merge backend at the moment it is about to land
 * a merge: in a Durable Object that serializes merges, a merge can wait its
 * turn for a while after the route checked, and a freeze set in that time has
 * to stop it. Null when merges are open; a failed read stops the merge.
 */
export async function frozenMergeOutcome(
  db: D1Database,
  logger: Logger,
  projectId: string,
): Promise<FrozenMergeOutcome | null> {
  const freeze = await getMergeFreeze(db, logger, projectId);
  if (!freeze.success) {
    return {
      success: false,
      error:
        "Could not check whether merges are frozen on this project; nothing was merged. Try again.",
      code: "MERGE_FREEZE_UNVERIFIABLE",
    };
  }
  if (freeze.data === null) return null;
  logger.info("Merge stopped: merges were frozen while it waited", { projectId });
  return { success: false, error: mergeFrozenMessage(freeze.data), code: "MERGE_FROZEN" };
}
