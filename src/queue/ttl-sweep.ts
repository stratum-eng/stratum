import { TERMINAL_CHANGE_STATUSES } from "../storage/change-evaluation";
import {
  clearWorkspaceDeleting,
  markWorkspaceDeleting,
  purgeOldWorkspaceDeletions,
} from "../storage/workspace-deletions";
import type { Env } from "../types";
import type { WorkspaceEntry } from "../types";
import type { Logger } from "../utils/logger";
import { createLogger } from "../utils/logger";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Whether a change still needs `workspace`. `changes.workspace` holds the bare
 * workspace name, not the `<projectId>:<name>` of the KV key, and a change
 * that is evaluating, accepted or promoted still needs its workspace: only a
 * merged, rejected or reverted change lets it go. A row with no project id
 * (written before the column existed) counts too, so the check errs toward
 * keeping a workspace.
 */
async function hasLiveChange(db: D1Database, workspace: WorkspaceEntry): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) as count FROM changes WHERE workspace = ? AND (project_id = ? OR project_id IS NULL) AND status NOT IN (${TERMINAL_CHANGE_STATUSES.map(() => "?").join(", ")})`,
    )
    .bind(workspace.name, workspace.parent, ...TERMINAL_CHANGE_STATUSES)
    .first<{ count: number }>();
  return (row?.count ?? 0) !== 0;
}

export async function runTtlSweep(
  env: Env,
  logger: Logger = createLogger({ component: "TtlSweep" }),
): Promise<{ deleted: number }> {
  logger.info("Starting TTL sweep");

  // Marks from earlier deletes (SI-147) have lapsed; a failed purge only leaves
  // rows that no longer count.
  await purgeOldWorkspaceDeletions(env.DB).catch((err) =>
    logger.warn("Could not purge old workspace deletion marks", {
      error: err instanceof Error ? err.message : String(err),
    }),
  );

  let deleted = 0;
  let processed = 0;
  let cursor: string | null = null;

  while (true) {
    const listOpts: KVNamespaceListOptions = { prefix: "workspace:" };
    if (cursor !== null) listOpts.cursor = cursor;

    const result: KVNamespaceListResult<unknown> = await env.STATE.list(listOpts);

    for (const key of result.keys) {
      processed++;
      try {
        const raw = await env.STATE.get(key.name);
        if (!raw) continue;

        const workspace = JSON.parse(raw) as WorkspaceEntry;
        const createdAt = new Date(workspace.createdAt).getTime();
        if (Date.now() - createdAt < THIRTY_DAYS_MS) continue;

        const workspaceId = key.name.replace(/^workspace:/, "");

        if (await hasLiveChange(env.DB, workspace)) continue;

        // The workspace is marked in D1 first (SI-147). A change being opened
        // writes its row and then looks for this mark, and the check below
        // looks for that row after the mark is written, so one of the two
        // always sees the other. A mark that can't be written keeps the
        // workspace until tomorrow's sweep.
        try {
          await markWorkspaceDeleting(env.DB, key.name, workspace.createdAt);
        } catch (err) {
          logger.warn("Could not mark an expired workspace for deletion; kept it", {
            workspaceId,
            workspace: workspace.name,
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }

        // Then the KV entry goes: a change is opened from a workspace by
        // reading it, so once it is gone no new change can start from this
        // one. Checking again after that closes the gap between the first
        // check and the delete; a change that slipped in puts the entry back
        // and keeps the repository.
        try {
          await env.STATE.delete(key.name);
        } catch (err) {
          // The entry is still there, so the workspace stays; its mark would
          // only refuse new changes on it until it lapsed.
          await clearWorkspaceDeleting(env.DB, key.name, workspace.createdAt);
          throw err;
        }
        // A failed check is treated as a live change: the entry goes back
        // rather than leave the repository with no record to find it by.
        const stillNeeded = await hasLiveChange(env.DB, workspace).catch(() => true);
        if (stillNeeded) {
          await env.STATE.put(key.name, raw);
          await clearWorkspaceDeleting(env.DB, key.name, workspace.createdAt);
          logger.info("Kept a workspace a change was opened from during the sweep", {
            workspaceId,
            workspace: workspace.name,
          });
          continue;
        }

        try {
          await env.ARTIFACTS.delete(workspace.name);
          logger.debug("Deleted artifact", { workspace: workspace.name });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // A repository that is already gone is what we wanted. Any other
          // failure puts the entry back, so tomorrow's sweep can find the
          // repository and try again instead of leaving it with no record.
          if (!/not[ _-]?found|404|does not exist|no such/i.test(message)) {
            await env.STATE.put(key.name, raw);
            await clearWorkspaceDeleting(env.DB, key.name, workspace.createdAt);
            logger.warn("Could not delete an expired workspace's repository; kept it", {
              workspaceId,
              workspace: workspace.name,
              error: message,
            });
            continue;
          }
        }
        deleted++;
        logger.info("Deleted expired workspace", {
          workspaceId,
          workspace: workspace.name,
          createdAt: workspace.createdAt,
        });
      } catch (err) {
        logger.warn("Error processing workspace during sweep", {
          key: key.name,
          error: err instanceof Error ? err.message : String(err),
        });
        // Per-item error — continue sweep
      }
    }

    if (result.list_complete) break;
    cursor = result.cursor;
  }

  logger.info("TTL sweep completed", { processed, deleted });
  return { deleted };
}
