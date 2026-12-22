/**
 * Where the sync-vs-import decision lives.
 *
 * Deliberately its own module rather than a function inside `git-ops`: the
 * three call sites' tests mock `syncFromGitHub`/`importFromGitHub` as module
 * exports, and a helper defined alongside them would call the real
 * implementations through module-local bindings, bypassing those mocks.
 */
import type { GitHubAuthEnv } from "../github/app-auth";
import { hasPrivateSource, importPrivateSource, openPrivateSource } from "../github/private-source";
import { artifactsRepoNameFromRemote, importFromGitHub, syncFromGitHub } from "../storage/git-ops";
import type { ArtifactsNamespace, ProjectEntry } from "../types";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";

/**
 * Who a sync or import reads a private GitHub source for (SI-226). With it, a
 * project whose source is private is read with a narrowed App token; without
 * it, or for any other project, the source is read anonymously as before.
 */
export interface PrivateSourceContext {
  env: GitHubAuthEnv;
  project: ProjectEntry;
}

/** What a sync attempt resolved to: the remote to record, plus any failure. */
export interface SyncOrImportOutcome {
  /**
   * The remote to persist. Unchanged on the incremental path — that is the
   * point of #190, since workspace forks are attached to it — and a NEW repo
   * only when the legacy fallback import ran.
   */
  remote: string;
  error?: AppError;
}

/**
 * Route one project to an incremental sync or the legacy full import.
 *
 * All three sync entry points (the import-queue consumer, the daily cron, and
 * the queue-less route fallback) have to make the same call, and each one
 * getting it independently right is how #190's destructive re-import survived
 * as long as it did. The rule lives here once: a project with a parseable
 * Artifacts remote syncs INCREMENTALLY into its existing repo and keeps that
 * remote; only a project without one — meaning the initial import never
 * finished, so no forks can exist to orphan — may take the import path.
 *
 * `depth` applies to the fallback import only; the incremental fetch uses its
 * own SYNC_FETCH_DEPTH.
 */
export async function syncOrImportProject(
  artifacts: ArtifactsNamespace,
  opts: {
    remote: string;
    artifactsRepoName: string;
    sourceUrl: string;
    branch?: string;
    depth?: number;
    logContext?: Record<string, unknown>;
    privateSource?: PrivateSourceContext;
  },
  logger: Logger,
): Promise<SyncOrImportOutcome> {
  const { remote, artifactsRepoName, branch, depth, logContext, privateSource } = opts;

  // A private source (SI-226) is fetched from the GitHub URL built for the
  // narrowed token, never the stored source URL, so the token can only go to
  // github.com for that one repository.
  if (privateSource && hasPrivateSource(privateSource.project)) {
    const source = await openPrivateSource(privateSource.env, privateSource.project, logger);
    if (!source.success) return { remote, error: source.error };
    if (artifactsRepoNameFromRemote(remote) === null) {
      return {
        remote,
        error: new AppError(
          "The private repository's first import has not finished. Retry the import.",
          "IMPORT_INCOMPLETE",
          409,
        ),
      };
    }
    const syncResult = await syncFromGitHub(
      artifacts,
      remote,
      source.data.url,
      logger,
      branch,
      undefined,
      undefined,
      source.data.token,
    );
    return syncResult.success ? { remote } : { remote, error: syncResult.error };
  }
  const { sourceUrl } = opts;

  if (artifactsRepoNameFromRemote(remote) !== null) {
    const syncResult = await syncFromGitHub(artifacts, remote, sourceUrl, logger, branch);
    return syncResult.success ? { remote } : { remote, error: syncResult.error };
  }

  logger.warn("Project has no Artifacts remote — falling back to full import", logContext ?? {});
  const importResult = await importFromGitHub(
    artifacts,
    artifactsRepoName,
    sourceUrl,
    logger,
    branch,
    depth,
  );
  return importResult.success
    ? { remote: importResult.data.remote }
    : { remote, error: importResult.error };
}

/**
 * The first import of a project's source into its Artifacts repository.
 *
 * A public source goes through Artifacts' own import, as it always has. A
 * private GitHub source (SI-226) can't, since Artifacts only imports public
 * remotes: it is fetched here with a narrowed App token and pushed into the
 * empty repository the import created for the project.
 */
export async function importProjectSource(
  env: GitHubAuthEnv & { ARTIFACTS: ArtifactsNamespace },
  project: ProjectEntry,
  opts: { artifactsRepoName: string; sourceUrl: string; branch: string; depth: number },
  logger: Logger,
): Promise<Result<{ remote: string }, AppError>> {
  const { artifactsRepoName, sourceUrl, branch, depth } = opts;
  if (!hasPrivateSource(project)) {
    const imported = await importFromGitHub(
      env.ARTIFACTS,
      artifactsRepoName,
      sourceUrl,
      logger,
      branch,
      depth,
    );
    return imported.success ? ok({ remote: imported.data.remote }) : imported;
  }
  const source = await openPrivateSource(env, project, logger);
  if (!source.success) return source;
  if (artifactsRepoNameFromRemote(project.remote) === null) {
    return err(new AppError("This project has no repository to import into", "IMPORT_FAILED", 500));
  }
  return importPrivateSource(env.ARTIFACTS, project.remote, source.data, branch, depth, logger);
}
