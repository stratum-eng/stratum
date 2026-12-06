/**
 * Small helpers for reading a repository through the Artifacts binding's
 * native read API, for the evaluation path (`native-diff.ts`, `loadPolicy`).
 *
 * Like `withArtifactsRepo` in `artifacts-reads.ts`, with two differences that
 * matter on a path every evaluation takes: the stub is released however the
 * read ends, and a method that throws synchronously (or is missing) cannot leave
 * the other half of the read unawaited, so nothing rejects unhandled.
 */
import type { ArtifactsNamespace, ArtifactsRepo } from "../types";
import { type AppError, ExternalServiceError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";
import { artifactsRepoNameFromRemote } from "./git-ops";

/**
 * Releases an RPC stub. `Symbol.dispose` is looked up at runtime because this
 * repo's `lib` (ES2022) does not type it; a runtime without it has nothing to
 * release.
 */
export function disposeRpc(stub: unknown): void {
  const dispose = (Symbol as unknown as { dispose?: symbol }).dispose;
  if (dispose === undefined || typeof stub !== "object" || stub === null) return;
  const release = (stub as Record<symbol, unknown>)[dispose];
  if (typeof release !== "function") return;
  try {
    release.call(stub);
  } catch {
    // Disposal is a courtesy to the runtime; failing it must not fail the read.
  }
}

/** Compares remotes the way a Git client would treat them as the same repo. */
function normalizeRemote(remote: string): string {
  return remote
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .toLowerCase();
}

/**
 * Runs `use` against the Artifacts repo behind `remote`, then releases the
 * stub. Never throws: any failure, including a method the runtime lacks, is an
 * error Result, which callers read as "fall back to cloning".
 */
export async function withNativeRepo<T>(
  artifacts: ArtifactsNamespace,
  remote: string,
  logger: Logger,
  use: (repo: ArtifactsRepo) => Promise<T>,
): Promise<Result<T, AppError>> {
  let repo: ArtifactsRepo | undefined;
  try {
    const name = artifactsRepoNameFromRemote(remote);
    if (!name) throw new Error(`could not derive a repo name from ${remote}`);
    repo = await artifacts.get(name);
    const handle = repo;
    // The binding is bound to one namespace and the name is only the remote's
    // last segment: confirm the repo is the one the remote names, alongside
    // the read so it adds no latency.
    const [data, info] = await Promise.all([
      Promise.resolve().then(() => use(handle)),
      Promise.resolve().then(() => handle.info()),
    ]);
    if (normalizeRemote(info.remote) !== normalizeRemote(remote)) {
      throw new Error(`binding resolved ${name} to ${info.remote}, not ${remote}`);
    }
    return ok(data);
  } catch (error) {
    logger.warn("Artifacts native read failed", {
      remote,
      error: error instanceof Error ? error.message : String(error),
    });
    return err(
      new ExternalServiceError(
        "Artifacts",
        `Native repository read failed: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error : undefined,
      ),
    );
  } finally {
    disposeRpc(repo);
  }
}

/**
 * Several files' text from one commit of `branch`: the branch is resolved once
 * and every file is read at that commit, so they all come from the same
 * revision. A path that does not resolve to a file maps to null.
 *
 * Fails (and the caller clones instead) when the binding fails or the branch
 * has no commits: an empty repository or a branch that does not resolve is
 * something the clone path reports in its own way, and callers tell "the file
 * is not there" apart from "nothing could be read".
 */
export async function readFilesAtBranchNative(
  artifacts: ArtifactsNamespace,
  remote: string,
  paths: readonly string[],
  logger: Logger,
  branch = "main",
): Promise<Result<{ commit: string; files: Map<string, string | null> }, AppError>> {
  return withNativeRepo(artifacts, remote, logger, async (repo) => {
    const [head] = await repo.log({ ref: branch, limit: 1 });
    if (!head) throw new Error(`no commits on ${branch}`);
    const texts = await Promise.all(
      paths.map(async (path) => {
        const blob = await repo.readFile({ ref: head.hash, path });
        if (blob === null) return null;
        return new TextDecoder().decode(new Uint8Array(await blob.arrayBuffer()));
      }),
    );
    return {
      commit: head.hash,
      files: new Map(paths.map((path, index) => [path, texts[index] ?? null])),
    };
  });
}
