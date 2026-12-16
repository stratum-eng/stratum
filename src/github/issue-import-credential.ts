/**
 * The one place the GitHub issue importer (#421) gets its GitHub credential.
 *
 * It goes through `resolveGitHubToken`, the same rule every other outbound
 * GitHub call uses: the App's installation token when the installation serves
 * the project's owner, else the instance `GITHUB_TOKEN` only under an operator
 * binding for that owner. The importer only reads, so no canonical-project
 * claim is taken — copying issues into Stratum touches nothing on GitHub.
 */

import { projectPrincipal } from "../storage/github-installations";
import type { ProjectEntry } from "../types";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";
import { type GitHubAuthEnv, resolveGitHubToken } from "./app-auth";
import { GitHubClient } from "./client";

/** Why no credential was available: nothing configured, or none may act for this owner. */
export const isIssueImportRefusal = (error: AppError): boolean => error.statusCode === 403;

export async function resolveIssueImportToken(
  env: GitHubAuthEnv,
  project: Pick<ProjectEntry, "ownerType" | "ownerId">,
  repo: { owner: string; repo: string },
  logger: Logger,
): Promise<Result<string, AppError>> {
  const resolved = await resolveGitHubToken(
    env,
    { owner: repo.owner, repo: repo.repo, principal: projectPrincipal(project) },
    logger,
  );
  if (!resolved.success) return resolved;
  return ok(resolved.data.token);
}

const NO_GRANT = new Set([
  "GITHUB_APP_NOT_CONFIGURED",
  "GITHUB_APP_NOT_INSTALLED",
  "GITHUB_APP_NOT_AUTHORIZED",
  "GITHUB_APP_PERMISSION_DENIED",
]);

/** The code of the refusal to read a private repository's issues (SI-226). */
export const PRIVATE_ISSUES_REFUSED = "GITHUB_PRIVATE_ISSUES_NOT_LINKED";
/** The code of a visibility check GitHub didn't answer. */
export const ISSUE_VISIBILITY_UNCHECKED = "GITHUB_VISIBILITY_UNCHECKED";

/**
 * The token an issue import reads `repo` with, decided by its visibility
 * (SI-226).
 *
 * A public repository is read with {@link resolveIssueImportToken}'s
 * credential, as before. A private one only with the GitHub App: a token
 * narrowed to that repository with `issues: read`, from an installation
 * linked to the project's owner. The instance PAT never reads a private
 * repository's issues, since it reaches every repository its owner can.
 *
 * Fails closed: a visibility GitHub doesn't confirm as public is treated as
 * private, and a check that fails is an error, never a public read. A
 * repository the usual credential can't see (a 404), or no usual credential
 * at all, is tried with the App too, since a private repository looks exactly
 * like that to anything but the App.
 */
export async function resolveIssueReadToken(
  env: GitHubAuthEnv,
  project: Pick<ProjectEntry, "ownerType" | "ownerId">,
  repo: { owner: string; repo: string },
  logger: Logger,
): Promise<Result<{ token: string; private: boolean }, AppError>> {
  const base = await resolveIssueImportToken(env, project, repo, logger);
  if (base.success) {
    const visibility = await new GitHubClient(base.data, logger).getRepoVisibility(
      repo.owner,
      repo.repo,
    );
    if (visibility.success && !visibility.private) return ok({ token: base.data, private: false });
    if (!visibility.success && visibility.status !== 404) {
      logger.warn("Could not check GitHub repository visibility", {
        repo: `${repo.owner}/${repo.repo}`,
        status: visibility.status,
      });
      return err(
        new AppError(
          "Could not check the GitHub repository's visibility",
          ISSUE_VISIBILITY_UNCHECKED,
          502,
        ),
      );
    }
  }

  const narrowed = await resolveGitHubToken(
    env,
    {
      owner: repo.owner,
      repo: repo.repo,
      principal: projectPrincipal(project),
      repoScope: { permissions: { issues: "read" } },
    },
    logger,
  );
  if (!narrowed.success) {
    // With no usual credential either, say why that one failed, as before:
    // the App was only a second try.
    if (!base.success) return base;
    // A mint GitHub failed to answer is worth retrying; anything else is a
    // missing grant (no App, not linked, not covering the repository, or
    // without the Issues permission).
    if (!NO_GRANT.has(narrowed.error.code)) return narrowed;
    logger.info("Private repository's issues refused", {
      repo: `${repo.owner}/${repo.repo}`,
      code: narrowed.error.code,
    });
    return err(
      new AppError(
        "A private repository's issues are read only through the Stratum GitHub App, installed on the repository with read access to issues and linked to this project's owner.",
        PRIVATE_ISSUES_REFUSED,
        403,
      ),
    );
  }
  return ok({ token: narrowed.data.token, private: true });
}
