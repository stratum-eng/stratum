/**
 * GitHub Bridge Storage
 * Storage functions for GitHub integration
 */

import { resolveInboundProject } from "../github/repo-authorization";
import type { Env, ProjectEntry } from "../types";
import { AppError, NotFoundError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";

/**
 * The Stratum project an inbound GitHub event for `owner/repo` belongs to.
 *
 * Only a project authorized for the repo can receive its events — its owner
 * linked to the event's GitHub App installation, or bound to the repo's owner
 * by the operator — and only the repo's canonical project (migration 060). A
 * project merely naming the repo in its source URL gets nothing. See
 * `resolveInboundProject` in src/github/repo-authorization.ts.
 *
 * @param env - Environment with KV, DB and the owner bindings
 * @param owner - GitHub owner from the event
 * @param repo - GitHub repo from the event
 * @param installationId - The event's `installation.id`, if it came through the app
 * @param logger - Request logger
 * @returns The project, or NOT_FOUND when no authorized project exists
 */
export async function getProjectByGitHubRepo(
  env: Pick<Env, "STATE" | "DB" | "GITHUB_ALLOWED_OWNERS" | "GITHUB_APP_ALLOWED_OWNERS">,
  owner: string,
  repo: string,
  installationId: number | undefined,
  logger: Logger,
): Promise<Result<ProjectEntry, AppError>> {
  logger.debug("Routing GitHub event to a project", { owner, repo, installationId });
  try {
    const resolved = await resolveInboundProject(env, owner, repo, installationId, logger);
    if (!resolved.success) return err(resolved.error);
    if (!resolved.data) return err(new NotFoundError("Project", `${owner}/${repo}`));
    return ok(resolved.data);
  } catch (error) {
    logger.error(
      "Failed to route GitHub event to a project",
      error instanceof Error ? error : undefined,
      { owner, repo },
    );
    return err(new AppError("Failed to lookup project", "STORAGE_ERROR", 500));
  }
}
