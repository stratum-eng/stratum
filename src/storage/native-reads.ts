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
import { type NativeReadHelper, fallbackReason, recordNativeRead } from "./native-read-meter";
import { disposeRpc } from "./rpc-dispose";

export { disposeRpc };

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
 * error Result, which callers read as "fall back to cloning". The read is
 * counted as "other"; {@link readNatively} names the helper it is for.
 */
export async function withNativeRepo<T>(
  artifacts: ArtifactsNamespace,
  remote: string,
  logger: Logger,
  use: (repo: ArtifactsRepo) => Promise<T>,
): Promise<Result<T, AppError>> {
  return readNatively("other", artifacts, remote, logger, use);
}

/**
 * {@link withNativeRepo}, counted under `helper`: as read natively, or as
 * fallen back with its reason (SI-257), so the clone fallbacks can be removed
 * once they stop happening (SI-137).
 */
export async function readNatively<T>(
  helper: NativeReadHelper,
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
    recordNativeRead(helper, "native");
    return ok(data);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordNativeRead(helper, "fallback", fallbackReason(message));
    logger.warn("Artifacts native read failed", {
      remote,
      helper,
      error: message,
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
  return readNatively("files-at-branch", artifacts, remote, logger, async (repo) => {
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

/** Files read at once by {@link nativeReviewFiles}, so a review never floods the binding. */
const REVIEW_READ_BATCH = 16;
/** Directories walked to list a review's files, at most: a monorepo beyond it gets no callers. */
const MAX_REVIEW_TREES = 5_000;
/** Larger blobs are never decoded for review context (or searched for uses of a change). */
const MAX_REVIEW_FILE_BYTES = 512 * 1024;

/**
 * A review's file source (SI-34): files at one commit of `remote`, read through
 * the Artifacts binding, and the list of every file there (walked tree by
 * tree), for finding the code that uses what a change touches. A path that is not a file there, or is too large to
 * be context, maps to null; a binding or read that fails rejects, so the
 * review goes on with the diff alone rather than with context that silently
 * lacks a file.
 */
export function nativeReviewFiles(
  artifacts: ArtifactsNamespace,
  remote: string,
  ref: string,
  logger: Logger,
): {
  readFiles(paths: readonly string[]): Promise<Map<string, string | null>>;
  listFiles(): Promise<string[]>;
} {
  return {
    async listFiles() {
      const result = await readNatively("review-file", artifacts, remote, logger, async (repo) => {
        const commit = await repo.readCommit(ref);
        if (!commit) throw new Error(`commit ${ref} is missing`);
        const paths: string[] = [];
        let level: { hash: string; prefix: string }[] = [{ hash: commit.treeHash, prefix: "" }];
        let trees = 0;
        while (level.length > 0) {
          const next: { hash: string; prefix: string }[] = [];
          for (let start = 0; start < level.length; start += REVIEW_READ_BATCH) {
            const batch = level.slice(start, start + REVIEW_READ_BATCH);
            trees += batch.length;
            if (trees > MAX_REVIEW_TREES)
              throw new Error(`more than ${MAX_REVIEW_TREES} directories`);
            const entries = await Promise.all(batch.map((tree) => repo.readTree(tree.hash)));
            entries.forEach((list, index) => {
              const prefix = batch[index]?.prefix ?? "";
              if (!list) throw new Error(`tree under ${prefix || "/"} is missing`);
              for (const entry of list) {
                const path = `${prefix}${entry.name}`;
                if (entry.type === "tree") next.push({ hash: entry.hash, prefix: `${path}/` });
                else if (entry.type === "blob" || entry.type === "exec") paths.push(path);
              }
            });
          }
          level = next;
        }
        return paths;
      });
      if (!result.success) throw result.error;
      return result.data;
    },
    async readFiles(paths) {
      const result = await readNatively("review-tree", artifacts, remote, logger, async (repo) => {
        const texts: (string | null)[] = [];
        for (let start = 0; start < paths.length; start += REVIEW_READ_BATCH) {
          const batch = await Promise.all(
            paths.slice(start, start + REVIEW_READ_BATCH).map(async (path) => {
              // A path that is not a file is null; a read that throws is the
              // binding failing, and fails the whole source (see above).
              const blob = await repo.readFile({ ref, path });
              if (blob === null || blob.size > MAX_REVIEW_FILE_BYTES) return null;
              return new TextDecoder().decode(new Uint8Array(await blob.arrayBuffer()));
            }),
          );
          texts.push(...batch);
        }
        return texts;
      });
      if (!result.success) throw result.error;
      return new Map(paths.map((path, index) => [path, result.data[index] ?? null]));
    },
  };
}
