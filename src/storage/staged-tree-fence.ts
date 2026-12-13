/**
 * Whether a commit's staged trees can be kept, checked by the writer after its
 * own writes (SI-197).
 *
 * A delete marks itself in D1 before it sweeps the `REPO_OBJECTS` bucket: a
 * workspace delete writes a `workspace_deletions` row (SI-147), a project
 * delete a `deletion_jobs` row, and an account delete sets the owner's
 * `deleting_at`. D1 has a single primary and R2 lists are strongly
 * consistent, so for a writer that puts its trees and then reads these marks,
 * one of two things holds: the read sees the mark and the writer deletes what
 * it wrote, or the mark was written after the read, so after the put, and the
 * delete's sweep lists the tree and deletes it. Either way no tree outlives
 * the delete.
 *
 * Unlike the windowed checks the open-change guard uses, every mark here
 * counts whatever its age: a staged tree only speeds up a merge, so dropping
 * one for a delete that was later refused costs nothing but speed.
 */

import type { Env } from "../types";
import { durableObjectNamespace } from "../utils/durable-objects";

/** The parts of a project the check reads. */
export interface FencedProject {
  id: string;
  ownerType?: string;
  ownerId?: string;
}

/**
 * True when the workspace (by its KV key and creation time) or its project is
 * deleted or being deleted, or the project's owning user is. Throws on a
 * failed read; the caller treats that as deleted.
 */
export async function stagedTreeOwnerGone(
  db: D1Database,
  project: FencedProject,
  workspaceKey: string,
  workspaceCreatedAt: string,
): Promise<boolean> {
  const marked = await db
    .prepare(
      `SELECT 1 AS gone WHERE
         EXISTS (SELECT 1 FROM workspace_deletions
                  WHERE workspace_key = ? AND workspace_created_at = ?)
         OR EXISTS (SELECT 1 FROM deletion_jobs WHERE kind = 'project' AND target_id = ?)`,
    )
    .bind(workspaceKey, workspaceCreatedAt || "", project.id)
    .first<{ gone: number }>();
  if (marked !== null) return true;
  if (project.ownerType !== "user" || !project.ownerId) return false;
  // A user-owned project goes with its owner's account. The users row is
  // marked `deleting_at` before the cascade and deleted at its end, so a
  // missing row counts as deleted too.
  const owner = await db
    .prepare("SELECT deleting_at FROM users WHERE id = ?")
    .bind(project.ownerId)
    .first<{ deleting_at: string | null }>();
  return owner === null || owner.deleting_at !== null;
}

/**
 * Drop a workspace's tree from its project's RepoDO hot index (ADR 004), the
 * copy of the staged tree a merge reads before R2. A workspace delete calls
 * this alongside `deleteStagedTrees`; a project delete purges the whole
 * DO instead. No-op without the binding.
 */
export async function forgetHotIndexTree(
  env: Pick<Env, "REPO_DO" | "DO_JURISDICTION">,
  projectId: string,
  workspace: string,
): Promise<void> {
  const repoDo = durableObjectNamespace(env, "REPO_DO");
  if (!repoDo) return;
  const stub = repoDo.get(repoDo.idFromName(projectId)) as unknown as {
    gcStagedTrees(workspaces: string[]): Promise<void>;
  };
  await stub.gcStagedTrees([workspace]);
}
