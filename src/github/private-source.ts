/**
 * Private GitHub repositories as a project's source (SI-226).
 *
 * A public repository is imported and synced anonymously, as it always was. A
 * private one is read only with a GitHub App installation token that:
 *
 * - is minted per operation and never stored, logged or put in a URL;
 * - can reach only that one repository, with `contents: read` (issues use their
 *   own `issues: read` token, see `issue-import-credential.ts`);
 * - comes from an installation linked to the project's owner, the importing
 *   account or an org it imports into ({@link resolveGitHubToken} checks the
 *   link and that the installation covers the repository before minting).
 *
 * The instance PAT is never used for a private source: it reaches every
 * repository its owner can, so it cannot stand in for the owner's own grant.
 * The git URL the token is sent to is built here from the parsed owner and
 * repository, never taken from the project's stored source URL.
 */

import git from "isomorphic-git";
import { freshRepoToken, pushBranchFastForward } from "../storage/git-ops";
import type { GitHubPrincipal } from "../storage/github-installations";
import { projectPrincipal } from "../storage/github-installations";
import { MemoryFS } from "../storage/memory-fs";
import type { ArtifactsNamespace, ProjectEntry } from "../types";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, fromPromise, ok, type Result } from "../utils/result";
import { type GitHubAuthEnv, resolveGitHubToken } from "./app-auth";
import {
  fetchGitHubBranch,
  type GitHubRemote,
  type GitHubRepoRef,
  openGitHubRemote,
  parseGitHubRepo,
} from "./remote";
import { resolveGitHubRepo } from "./sync";

/** The code every refusal to reach a private source carries. */
export const PRIVATE_SOURCE_REFUSED = "GITHUB_PRIVATE_REPO_NOT_LINKED";

/**
 * What a person is told when a private repository can't be reached: the fix,
 * not the reason, since the reason (not installed, not linked, not covered)
 * would tell a caller which private repositories exist.
 */
export const PRIVATE_SOURCE_MESSAGE =
  "This GitHub repository is private, or Stratum can't see it. Install the Stratum GitHub App on it, link the installation at /github/app/setup, then import again.";

/** Refusal codes from `resolveGitHubToken` that mean "no grant", not "try again". */
const NO_GRANT = new Set([
  "GITHUB_APP_NOT_CONFIGURED",
  "GITHUB_APP_NOT_INSTALLED",
  "GITHUB_APP_NOT_AUTHORIZED",
  "GITHUB_APP_PERMISSION_DENIED",
]);

function refusal(): AppError {
  return new AppError(PRIVATE_SOURCE_MESSAGE, PRIVATE_SOURCE_REFUSED, 403);
}

/** Maps a token or remote failure: a missing grant becomes the fix-it refusal. */
function mapFailure(error: AppError): AppError {
  return NO_GRANT.has(error.code) ? refusal() : error;
}

/** Whether this project's source is a private GitHub repository (SI-226). */
export function hasPrivateSource(project: ProjectEntry): boolean {
  return project.sourcePrivate === true && resolveGitHubRepo(project) !== null;
}

/**
 * Checks, before a private import is created, that `principal` may read
 * `repo` through the App: an installation linked to it covers the repository.
 * Mints a narrowed token to prove it and drops it at once.
 */
export async function checkPrivateSourceAccess(
  env: GitHubAuthEnv,
  repo: GitHubRepoRef,
  principal: GitHubPrincipal,
  logger: Logger,
): Promise<Result<void, AppError>> {
  const token = await resolveGitHubToken(
    env,
    {
      owner: repo.owner,
      repo: repo.repo,
      principal,
      repoScope: { permissions: { contents: "read" } },
    },
    logger,
  );
  if (!token.success) {
    logger.info("Private GitHub source refused", {
      owner: repo.owner,
      repo: repo.repo,
      code: token.error.code,
    });
    return err(mapFailure(token.error));
  }
  return ok(undefined);
}

/**
 * Decides, before an import creates anything, whether its source is a private
 * GitHub repository that `principal` may read through the App. Single import
 * and bulk import both ask here (SI-379), so they take the same repositories.
 *
 * `sourceVisibility` is what the provider said about the repository. A 404 is
 * checked like a private repository: a private repository looks missing to a
 * credential that can't see it. Anything that isn't a github.com repository, or
 * that the provider called public, is a public source and is cloned anonymously
 * as before.
 *
 * @returns `{ sourcePrivate: true }` for a private repository an installation
 *   linked to `principal` covers; `{ sourcePrivate: false }` for a public
 *   source; an error with code {@link PRIVATE_SOURCE_REFUSED} (403) when no
 *   linked installation covers it, or another error when the check could not
 *   be made
 */
export async function resolveImportSourceAccess(
  env: GitHubAuthEnv,
  url: unknown,
  sourceVisibility: "private" | "public" | "not_found" | undefined,
  principal: GitHubPrincipal,
  logger: Logger,
): Promise<Result<{ sourcePrivate: boolean }, AppError>> {
  const githubSource = typeof url === "string" ? parseGitHubRepo(url) : null;
  if (!githubSource || (sourceVisibility !== "private" && sourceVisibility !== "not_found")) {
    return ok({ sourcePrivate: false });
  }
  const access = await checkPrivateSourceAccess(env, githubSource, principal, logger);
  if (!access.success) return err(access.error);
  return ok({ sourcePrivate: true });
}

/**
 * The read-only remote for a project's private source: its GitHub URL and a
 * token for that repository alone. Never log or store the token.
 */
export async function openPrivateSource(
  env: GitHubAuthEnv,
  project: ProjectEntry,
  logger: Logger,
): Promise<Result<GitHubRemote, AppError>> {
  // Strictly re-parsed: the token goes to the URL built from these names.
  const resolved = resolveGitHubRepo(project);
  const repo = resolved ? parseGitHubRepo(`${resolved.owner}/${resolved.repo}`) : null;
  if (!repo) return err(refusal());
  const remote = await openGitHubRemote(env, project, repo, "read", logger);
  if (!remote.success) {
    logger.info("Private GitHub source unavailable", {
      owner: repo.owner,
      repo: repo.repo,
      principalType: projectPrincipal(project).type,
      code: remote.error.code,
    });
    return err(mapFailure(remote.error));
  }
  return remote;
}

/**
 * Credentials for a provider API read of the project's source: the narrowed
 * token for a private GitHub source, and none (anonymous, as before) for any
 * other project or when the token can't be had.
 */
export async function privateSourceAuth(
  env: GitHubAuthEnv,
  project: ProjectEntry,
  logger: Logger,
): Promise<{ token: string } | undefined> {
  if (!hasPrivateSource(project)) return undefined;
  const source = await openPrivateSource(env, project, logger);
  return source.success ? { token: source.data.token } : undefined;
}

/** Budget for the whole fetch of a private source's branch. */
const PRIVATE_FETCH_TIMEOUT_MS = 120_000;
/** Budget for the push into the project's Artifacts repository. */
const PRIVATE_PUSH_TIMEOUT_MS = 120_000;

/**
 * The first import of a private source into the project's (empty) Artifacts
 * repository: fetch `branch` from GitHub with the narrowed token, then push it.
 *
 * Artifacts' own import only reads public remotes, so the clone happens here.
 * `depth` is tried first; if Artifacts refuses the shallow history, the branch
 * is fetched again in full and pushed once more.
 */
export async function importPrivateSource(
  artifacts: ArtifactsNamespace,
  artifactsRemote: string,
  source: GitHubRemote,
  branch: string,
  depth: number,
  logger: Logger,
): Promise<Result<{ remote: string }, AppError>> {
  /** One fetch-and-push; `push` failures are the ones a full history may fix. */
  const attempt = async (
    window: number | undefined,
  ): Promise<{ pushed: true } | { pushed: false; stage: "fetch" | "push"; error: AppError }> => {
    const fs = new MemoryFS().toNodeFS();
    const dir = "/";
    const init = await fromPromise(git.init({ fs, dir, defaultBranch: branch }));
    if (!init.success) {
      return { pushed: false, stage: "fetch", error: importFailed("Could not prepare the import") };
    }
    const fetched = await fetchGitHubBranch(
      fs,
      dir,
      source,
      branch,
      { ...(window !== undefined ? { depth: window } : {}), timeoutMs: PRIVATE_FETCH_TIMEOUT_MS },
      logger,
    );
    if (!fetched.success) return { pushed: false, stage: "fetch", error: fetched.error };
    const wrote = await fromPromise(
      git.writeRef({ fs, dir, ref: `refs/heads/${branch}`, value: fetched.data.tip, force: true }),
    );
    if (!wrote.success) {
      return { pushed: false, stage: "fetch", error: importFailed("Could not prepare the import") };
    }
    const token = await freshRepoToken(artifacts, artifactsRemote, "write", logger);
    if (!token.success) return { pushed: false, stage: "fetch", error: token.error };
    const pushed = await pushBranchFastForward(
      artifactsRemote,
      token.data,
      fs,
      dir,
      branch,
      logger,
      PRIVATE_PUSH_TIMEOUT_MS,
    );
    if (!pushed.success) return { pushed: false, stage: "push", error: pushed.error };
    if (pushed.data.status === "rejected") {
      return {
        pushed: false,
        stage: "push",
        error: importFailed(`Artifacts refused the import: ${pushed.data.detail}`),
      };
    }
    return { pushed: true };
  };

  const shallow = depth > 0 ? depth : undefined;
  const first = await attempt(shallow);
  if (first.pushed) return ok({ remote: artifactsRemote });
  // A timed-out push may still land; trying again on top of it would race it.
  const retryable =
    shallow !== undefined && first.stage === "push" && first.error.code !== "PUSH_TIMEOUT";
  if (!retryable) return err(first.error);
  // A shallow history can be refused where the full one is accepted.
  logger.warn("Shallow push of a private import refused; retrying with full history", {
    owner: source.owner,
    repo: source.repo,
    branch,
  });
  const full = await attempt(undefined);
  return full.pushed ? ok({ remote: artifactsRemote }) : err(full.error);
}

function importFailed(message: string): AppError {
  return new AppError(message, "IMPORT_FAILED", 502);
}
