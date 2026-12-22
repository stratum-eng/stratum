/**
 * Finished workspaces (SI-242): a workspace whose change merged more than a
 * week ago, with nothing pushed to it since, is deleted by the daily sweep
 * instead of waiting out the 30 days every workspace gets.
 *
 * This only decides. The delete is the sweep's own (`runTtlSweep`), the same
 * marked, re-checked path an expired workspace takes, so a change opened from
 * the workspace while it is being deleted still keeps it.
 *
 * Kept, and left to the 30-day rule:
 * - a workspace in a project whose "Delete finished workspaces" setting is off;
 * - one whose newest change isn't merged, or merged within the last 7 days.
 *   A rejected change has no recorded time of rejection, so its workspace is
 *   not deleted early;
 * - one with commits after the change's last evaluated commit, or whose tip
 *   can't be read: someone may still be working there.
 * A workspace with any open change never reaches this: the sweep keeps it first.
 */
import { lazyRepoToken, readRepoRefs } from "../storage/repo-refs";
import { type Env, type ProjectEntry, type WorkspaceEntry, projectDefaultBranch } from "../types";
import type { Logger } from "../utils/logger";

/** How long after its change merged a workspace is kept. */
export const FINISHED_WORKSPACE_KEEP_DAYS = 7;

/** Why a workspace was kept rather than deleted early. */
export type FinishedWorkspaceSkip =
  | "setting_off"
  | "not_merged"
  | "merged_recently"
  | "newer_commits"
  | "tip_unreadable";

export type FinishedWorkspaceVerdict =
  | { delete: true }
  | { delete: false; reason: FinishedWorkspaceSkip };

/** The project's setting; on unless a project admin turned it off. */
export function deletesFinishedWorkspaces(project: Pick<ProjectEntry, "deleteFinishedWorkspaces">) {
  return project.deleteFinishedWorkspaces !== false;
}

/** Reads the workspace's tip; null when it can't be read. */
export type ReadWorkspaceTip = (
  env: Pick<Env, "ARTIFACTS">,
  remote: string,
  branch: string,
  logger: Logger,
) => Promise<string | null>;

/** The default {@link ReadWorkspaceTip}: the branch's tip from the workspace repo's refs. */
export const readWorkspaceTip: ReadWorkspaceTip = async (env, remote, branch, logger) => {
  // `listRefs` needs no token (SI-348); one is minted only for the handshake fallback.
  const token = lazyRepoToken(env.ARTIFACTS, remote, "read", logger);
  const refs = await readRepoRefs(remote, token, logger, { artifacts: env.ARTIFACTS });
  if (!refs.success) return null;
  return refs.data.branches[branch] ?? null;
};

/**
 * Whether the sweep may delete `workspace` now because its change is finished.
 * Errs toward keeping: anything it can't read keeps the workspace.
 */
export async function finishedWorkspaceVerdict(
  env: Pick<Env, "DB" | "ARTIFACTS">,
  workspace: WorkspaceEntry,
  project: ProjectEntry,
  logger: Logger,
  now: Date = new Date(),
  deps: { readTip: ReadWorkspaceTip } = { readTip: readWorkspaceTip },
): Promise<FinishedWorkspaceVerdict> {
  if (!deletesFinishedWorkspaces(project)) return { delete: false, reason: "setting_off" };

  const latest = await env.DB.prepare(
    `SELECT status, merged_at, evaluated_sha FROM changes
      WHERE workspace = ? AND project_id = ? AND status != 'external'
      ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(workspace.name, project.id)
    .first<{
      status: string;
      merged_at: string | null;
      evaluated_sha: string | null;
    }>();
  if (latest === null || latest.status !== "merged" || latest.merged_at === null) {
    return { delete: false, reason: "not_merged" };
  }
  const mergedAt = Date.parse(latest.merged_at);
  const cutoff = now.getTime() - FINISHED_WORKSPACE_KEEP_DAYS * 24 * 60 * 60 * 1000;
  if (Number.isNaN(mergedAt) || mergedAt > cutoff) {
    return { delete: false, reason: "merged_recently" };
  }

  // Only the commit the gates last evaluated counts: with none recorded, the
  // workspace is kept, whatever else the change row holds.
  const evaluated = latest.evaluated_sha;
  if (evaluated === null) return { delete: false, reason: "tip_unreadable" };
  let tip: string | null;
  try {
    tip = await deps.readTip(env, workspace.remote, projectDefaultBranch(project), logger);
  } catch {
    tip = null;
  }
  if (tip === null) return { delete: false, reason: "tip_unreadable" };
  if (tip !== evaluated) return { delete: false, reason: "newer_commits" };
  return { delete: true };
}
