/**
 * Where a project's accepted changes merge (SI-317): on GitHub, as a promoted
 * pull request (layer mode), or in Stratum itself (forge mode, or a project
 * with no GitHub repository at all).
 *
 * A project linked to GitHub merges there until its push mirror is turned on.
 * From then on GitHub is a read-only copy, every promote is refused with
 * `409 PUSH_MIRROR_ENABLED`, and changes merge in Stratum. Agents read this
 * from `GET /api/changes/:id` and `GET /api/projects/:namespace/:slug` as
 * `mergeIn`, so they stop before a promote that can only be refused.
 */
import type { D1Database } from "@cloudflare/workers-types";
import { resolveGitHubRepo } from "../github/sync";
import { pushMirrorMode } from "../storage/push-mirrors";
import type { ProjectEntry } from "../types";
import type { Logger } from "../utils/logger";

export type MergeIn = "stratum" | "github";

/**
 * Where `project`'s changes merge, or `undefined` when its push mirror could
 * not be read: an unknown answer is left out rather than guessed, because an
 * agent acts on it.
 */
export async function projectMergeIn(
  db: D1Database,
  logger: Logger,
  project: ProjectEntry,
): Promise<MergeIn | undefined> {
  if (resolveGitHubRepo(project) === null) return "stratum";
  const mode = await pushMirrorMode(db, logger, project.id);
  if (mode === "forge") return "stratum";
  if (mode === "layer") return "github";
  return undefined;
}

/**
 * Why a promote was refused in forge mode, and what to do instead: the
 * `409 PUSH_MIRROR_ENABLED` body's `error`. The promote tool's description
 * says the same.
 */
export const PROMOTE_REFUSED_FORGE_MODE =
  "This project mirrors to GitHub, so changes merge in Stratum and are not promoted to GitHub pull requests. Merge the change in Stratum instead: once it is accepted, its required checks have passed and its AI review has finished, a person merges it on the change page, or with stratum_merge_change on a connection that acts as them.";
