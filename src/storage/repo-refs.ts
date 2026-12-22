/**
 * Ref reads and the repo token they may need, for code outside `git-ops.ts`
 * (SI-348): the push mirror, the resync, the deploy-lag and workspace sweeps,
 * the restore check and the routes.
 *
 * Kept apart from `git-ops.ts`, and calling its `freshRepoToken` and
 * `readAdvertisedRefs` through their exports, so the token is minted and the
 * handshake made by the one implementation each, and a test that replaces
 * either one replaces it here too. `git-ops.ts` itself reads refs through
 * `readRefsPreferNative` directly.
 */
import type { ArtifactsNamespace } from "../types";
import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import type { Result } from "../utils/result";
import {
  type AdvertisedRefs,
  freshRepoToken,
  type HttpClient,
  readAdvertisedRefs,
} from "./git-ops";
import { type RepoToken, readRefsPreferNative } from "./native-reads";

export { type RepoToken, repoTokenValue } from "./native-reads";

/**
 * `freshRepoToken`, deferred to the first call and minted at most once: later
 * calls get the same answer, a failure included.
 */
export function lazyRepoToken(
  artifacts: ArtifactsNamespace,
  remote: string,
  scope: "read" | "write",
  logger: Logger,
): () => Promise<Result<string, AppError>> {
  let minted: Promise<Result<string, AppError>> | undefined;
  return () => {
    minted ??= freshRepoToken(artifacts, remote, scope, logger);
    return minted;
  };
}

/**
 * A repository's branches and tags: from `listRefs` for an Artifacts remote
 * when `artifacts` is given, otherwise (or when that fails) from the git ref
 * handshake. See `readRefsPreferNative`.
 */
export async function readRepoRefs(
  remote: string,
  token: RepoToken,
  logger: Logger,
  opts: { artifacts?: ArtifactsNamespace; httpClient?: HttpClient } = {},
): Promise<Result<AdvertisedRefs, AppError>> {
  const { httpClient } = opts;
  return readRefsPreferNative(remote, token, logger, opts.artifacts, (value) =>
    httpClient === undefined
      ? readAdvertisedRefs(remote, value, logger)
      : readAdvertisedRefs(remote, value, logger, httpClient),
  );
}
