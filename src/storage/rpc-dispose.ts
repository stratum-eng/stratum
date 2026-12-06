import type { ArtifactsNamespace } from "../types";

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
    // Disposal is a courtesy to the runtime; failing it must not fail the call.
  }
}

/**
 * Forks the Artifacts repo `repoName` as `forkName` and answers the fork's
 * remote. The repo handle from `get` and the `fork` result are both RPC
 * objects, released here once the remote is read, so neither workspace route
 * leaves the runtime warning that a stub was garbage-collected undisposed.
 * Throws whatever `get` or `fork` throws.
 */
export async function forkArtifactsRepo(
  artifacts: ArtifactsNamespace,
  repoName: string,
  forkName: string,
): Promise<{ remote: string }> {
  const repo = await artifacts.get(repoName);
  try {
    const forked = await repo.fork(forkName);
    try {
      return { remote: forked.remote };
    } finally {
      disposeRpc(forked);
    }
  } finally {
    disposeRpc(repo);
  }
}
