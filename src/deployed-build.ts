import { BUILD_COMMIT } from "./generated/build-commit";
import { STRATUM_VERSION } from "./version";

/**
 * What this Worker is running, as `GET /api/health` and `stratum_whoami` report
 * it (SI-81). Public: none of it is account data.
 *
 * - `version`: the release (`STRATUM_VERSION`).
 * - `commit`: the commit it was built from, or null when the build did not know
 *   (a local `wrangler dev`, or a deploy that set neither `STRATUM_BUILD_COMMIT`
 *   nor `GITHUB_SHA`).
 * - `versionId`, `deployedAt`: the Worker Version and when it was uploaded, from
 *   the version metadata binding; null where that binding is not configured.
 */
export interface DeployedBuild {
  version: string;
  commit: string | null;
  versionId: string | null;
  deployedAt: string | null;
}

export function deployedBuild(env: { CF_VERSION_METADATA?: WorkerVersionMetadata }): DeployedBuild {
  const metadata = env.CF_VERSION_METADATA;
  return {
    version: STRATUM_VERSION,
    commit: BUILD_COMMIT,
    versionId: metadata?.id || null,
    deployedAt: metadata?.timestamp || null,
  };
}
