import {
  type FinishedWorkspaceSkip,
  finishedWorkspaceVerdict,
  type ReadWorkspaceTip,
} from "../services/workspace-cleanup";
import { TERMINAL_CHANGE_STATUSES } from "../storage/change-evaluation";
import { updateChangeStatus } from "../storage/changes";
import { deleteStagedTrees } from "../storage/git-ops";
import { forgetHotIndexTree } from "../storage/staged-tree-fence";
import { listProjects } from "../storage/state";
import {
  clearWorkspaceDeleting,
  markWorkspaceDeleting,
  purgeOldWorkspaceDeletions,
  WORKSPACE_DELETION_WINDOW_MS,
} from "../storage/workspace-deletions";
import { WORKSPACE_PREFIX } from "../storage/workspace-key";
import type { Env, ProjectEntry, WorkspaceEntry } from "../types";
import type { Logger } from "../utils/logger";
import { createLogger } from "../utils/logger";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The most younger workspaces one sweep checks for a finished change (SI-242).
 * Each check reads the workspace's tip (two subrequests); the rest wait for
 * tomorrow, and a workspace is deleted at 30 days regardless.
 */
export const MAX_FINISHED_WORKSPACE_CHECKS = 100;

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

/**
 * Close changes left open when their workspace was deleted (SI-155).
 *
 * A change opened while its workspace is being deleted is closed by the
 * change route itself (SI-147). When that close fails too, the route answers
 * 500 and names the change, but the change stays open with no workspace. This
 * finds such changes after the fact: an open change whose workspace has a
 * deletion mark from around the time the change was opened, and whose
 * workspace entry is now gone. A delete that kept the workspace puts its entry
 * back, so a change whose entry is still there (or can't be read) is left
 * alone. A promoted change is left alone too, since it has a pull request a
 * person may be acting on; it is logged instead. Returns how many it closed.
 */
export async function closeOrphanedChanges(env: Env, logger: Logger): Promise<number> {
  const placeholders = TERMINAL_CHANGE_STATUSES.map(() => "?").join(", ");
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.project_id, c.workspace, c.status, c.created_at, d.started_at
       FROM changes c
       JOIN workspace_deletions d
         ON d.workspace_key = ? || c.project_id || ':' || c.workspace
      WHERE c.project_id IS NOT NULL
        AND c.status NOT IN (${placeholders})`,
  )
    .bind(WORKSPACE_PREFIX, ...TERMINAL_CHANGE_STATUSES)
    .all<{
      id: string;
      project_id: string;
      workspace: string;
      status: string;
      created_at: string;
      started_at: string;
    }>();

  // A change counts only when it was opened within the mark's window, so an
  // older change from an earlier workspace of the same name is not touched.
  const orphans = new Map<string, { projectId: string; workspace: string; status: string }>();
  for (const row of results ?? []) {
    const opened = Date.parse(row.created_at);
    const started = Date.parse(row.started_at);
    if (Number.isNaN(opened) || Number.isNaN(started)) continue;
    if (Math.abs(opened - started) > WORKSPACE_DELETION_WINDOW_MS) continue;
    orphans.set(row.id, {
      projectId: row.project_id,
      workspace: row.workspace,
      status: row.status,
    });
  }

  let closed = 0;
  for (const [changeId, orphan] of orphans) {
    try {
      const entry = await env.STATE.get(
        `${WORKSPACE_PREFIX}${orphan.projectId}:${orphan.workspace}`,
      );
      if (entry !== null) continue;
      if (orphan.status === "promoted") {
        logger.warn("A promoted change's workspace was deleted; left it open", {
          changeId,
          workspace: orphan.workspace,
        });
        continue;
      }
      const result = await updateChangeStatus(env.DB, logger, changeId, "rejected");
      if (!result.success) {
        logger.warn("Could not close a change whose workspace was deleted", {
          changeId,
          error: result.error.message,
        });
        continue;
      }
      closed++;
      logger.info("Closed a change whose workspace was deleted while it was opened", {
        changeId,
        workspace: orphan.workspace,
      });
    } catch (err) {
      logger.warn("Error checking a change whose workspace was deleted", {
        changeId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return closed;
}

export async function runTtlSweep(
  env: Env,
  logger: Logger = createLogger({ component: "TtlSweep" }),
  deps: { readTip?: ReadWorkspaceTip; now?: Date } = {},
): Promise<{ deleted: number }> {
  logger.info("Starting TTL sweep");
  const now = deps.now ?? new Date();

  // Projects by id, read once, for the early delete of finished workspaces
  // (SI-242). If they can't be read, only the 30-day rule runs this time.
  let projects: Map<string, ProjectEntry> | null = null;
  const listed = await listProjects(env.STATE, logger).catch(() => null);
  if (listed?.success) projects = new Map(listed.data.map((project) => [project.id, project]));
  else logger.warn("Could not list projects; finished workspaces wait for the 30-day rule");
  let finishedChecks = 0;
  let finishedDeleted = 0;
  const kept: Partial<Record<FinishedWorkspaceSkip | "unknown_project" | "check_limit", number>> =
    {};
  const keep = (reason: keyof typeof kept) => {
    kept[reason] = (kept[reason] ?? 0) + 1;
  };

  // Before the marks are purged, they show which changes a delete may have
  // left open with no workspace (SI-155). A failure here only waits for
  // tomorrow's sweep.
  await closeOrphanedChanges(env, logger).catch((err) =>
    logger.warn("Could not look for changes left open by a workspace delete", {
      error: err instanceof Error ? err.message : String(err),
    }),
  );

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
        const expired = now.getTime() - createdAt >= THIRTY_DAYS_MS;

        const workspaceId = key.name.replace(/^workspace:/, "");

        if (await hasLiveChange(env.DB, workspace)) continue;

        // Younger than 30 days: deleted only once its change merged a week ago
        // and nothing was pushed since (SI-242). Through the same path below.
        if (!expired) {
          if (projects === null) continue;
          const project = projects.get(workspace.parent);
          if (project === undefined) {
            keep("unknown_project");
            continue;
          }
          if (finishedChecks >= MAX_FINISHED_WORKSPACE_CHECKS) {
            keep("check_limit");
            continue;
          }
          finishedChecks++;
          const verdict = await finishedWorkspaceVerdict(
            env,
            workspace,
            project,
            logger,
            now,
            deps.readTip !== undefined ? { readTip: deps.readTip } : undefined,
          );
          if (!verdict.delete) {
            keep(verdict.reason);
            continue;
          }
        }

        // The workspace is marked in D1 first (SI-147). A change being opened
        // writes its row and then looks for this mark, and the check below
        // looks for that row after the mark is written, so one of the two
        // always sees the other. A mark that can't be written keeps the
        // workspace until tomorrow's sweep.
        let attemptId: string;
        try {
          attemptId = await markWorkspaceDeleting(env.DB, key.name, workspace.createdAt);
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
          await clearWorkspaceDeleting(env.DB, attemptId);
          throw err;
        }
        // A failed check is treated as a live change: the entry goes back
        // rather than leave the repository with no record to find it by.
        const stillNeeded = await hasLiveChange(env.DB, workspace).catch(() => true);
        if (stillNeeded) {
          await env.STATE.put(key.name, raw);
          await clearWorkspaceDeleting(env.DB, attemptId);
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
            await clearWorkspaceDeleting(env.DB, attemptId);
            logger.warn("Could not delete an expired workspace's repository; kept it", {
              workspaceId,
              workspace: workspace.name,
              error: message,
            });
            continue;
          }
        }
        // Its staged trees (SI-186), best-effort as on an explicit delete.
        const suffix = `:${workspace.name}`;
        if (env.REPO_OBJECTS && workspaceId.endsWith(suffix)) {
          const projectId = workspaceId.slice(0, -suffix.length);
          await deleteStagedTrees(env.REPO_OBJECTS, projectId, workspace.name).catch((err) =>
            logger.warn("Could not delete an expired workspace's staged trees", {
              workspaceId,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
        if (workspaceId.endsWith(suffix)) {
          await forgetHotIndexTree(env, workspaceId.slice(0, -suffix.length), workspace.name).catch(
            (err) =>
              logger.warn("Could not delete an expired workspace's hot-index tree", {
                workspaceId,
                error: err instanceof Error ? err.message : String(err),
              }),
          );
        }
        deleted++;
        if (!expired) finishedDeleted++;
        logger.info(expired ? "Deleted expired workspace" : "Deleted a finished workspace", {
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

  // One line a run: what went, and why the younger workspaces it looked at stayed.
  logger.info("TTL sweep completed", {
    processed,
    deleted,
    finishedDeleted,
    finishedChecks,
    projects: projects?.size ?? null,
    kept,
  });
  return { deleted };
}
