/**
 * Small helpers for reading a repository through the Artifacts binding's
 * native read API, for the evaluation path (`native-diff.ts`, `loadPolicy`).
 *
 * Like `withArtifactsRepo` in `artifacts-reads.ts`, with two differences that
 * matter on a path every evaluation takes: the stub is released however the
 * read ends, and a method that throws synchronously (or is missing) cannot leave
 * the other half of the read unawaited, so nothing rejects unhandled.
 */
import type { ArtifactsListRefsResult, ArtifactsNamespace, ArtifactsRepo } from "../types";
import { type AppError, ExternalServiceError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";
// From its own module, not git-ops: git-ops reads refs through this one (SI-348).
import { artifactsRepoNameFromRemote } from "./artifacts-remote";
import type { AdvertisedRefs } from "./git-ops";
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

/** Refs asked for per `listRefs` page: the binding's maximum. */
export const LIST_REFS_PAGE_SIZE = 100;

/**
 * Most `listRefs` pages one listing reads (50,000 refs). A repository past it,
 * or a binding that keeps answering with a cursor, is listed by the handshake
 * instead of looping.
 */
export const MAX_LIST_REFS_PAGES = 500;

/**
 * Every ref under `prefix` through the binding's `listRefs` (SI-348), folded
 * into the shape the git ref handshake gives: branch and tag names to oids,
 * plus each annotated tag's peeled commit. Pages until the cursor is gone,
 * following it even after a short page.
 *
 * Throws when the method is missing (a `TypeError`, as the runtime's own
 * "does not implement the method" is), when a page fails, or when the listing
 * runs past {@link MAX_LIST_REFS_PAGES}; the caller then uses the handshake.
 * No error names a ref: ref names of a private repository stay out of the logs.
 */
export async function listRefsNative(
  repo: ArtifactsRepo,
  prefix = "refs/",
): Promise<AdvertisedRefs> {
  if (typeof repo.listRefs !== "function") {
    throw new TypeError('The RPC receiver does not implement the method "listRefs".');
  }
  const branches: Record<string, string> = {};
  const tags: Record<string, string> = {};
  const peeledTags: Record<string, string> = {};
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= MAX_LIST_REFS_PAGES) {
      throw new Error(`listRefs: more than ${MAX_LIST_REFS_PAGES} pages`);
    }
    const result: ArtifactsListRefsResult = await repo.listRefs({
      prefix,
      limit: LIST_REFS_PAGE_SIZE,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    if (!result || !Array.isArray(result.refs)) {
      throw new Error("listRefs: the binding answered without a refs list");
    }
    for (const ref of result.refs) {
      // Sorted by the full name, so `refs/heads/x` and `refs/tags/x` never
      // collide; the kind is checked against the name rather than trusted.
      if (typeof ref?.name !== "string" || typeof ref.hash !== "string") continue;
      if (ref.name.startsWith("refs/heads/")) {
        branches[ref.name.slice("refs/heads/".length)] = ref.hash;
      } else if (ref.name.startsWith("refs/tags/")) {
        const name = ref.name.slice("refs/tags/".length);
        tags[name] = ref.hash;
        if (typeof ref.peeledHash === "string" && ref.peeledHash !== "") {
          peeledTags[name] = ref.peeledHash;
        }
      }
    }
    const next = result.cursor;
    if (next === undefined || next === null || next === "") break;
    // A cursor the binding already gave would page forever.
    if (seen.has(next)) throw new Error("listRefs: the binding repeated a cursor");
    seen.add(next);
    cursor = next;
  }
  return { branches, tags, peeledTags, native: true };
}

/**
 * {@link listRefsNative} against the repo behind `remote`, through
 * {@link readNatively}: one handle, released however the listing ends, and the
 * repo confirmed to be the one the remote names. An error Result means "use the
 * handshake"; see `readRepoRefs` in `git-ops.ts`.
 */
export async function readRefsNative(
  artifacts: ArtifactsNamespace,
  remote: string,
  logger: Logger,
  prefix = "refs/",
): Promise<Result<AdvertisedRefs, AppError>> {
  return readNatively("list-refs", artifacts, remote, logger, (repo) =>
    listRefsNative(repo, prefix),
  );
}

/**
 * Whether a failed {@link readRefsNative} means the runtime has no `listRefs`
 * yet (an older runtime, the local simulator) or Artifacts could not serve it
 * just now, rather than a read that went wrong.
 */
export function isListRefsUnavailable(error: unknown): boolean {
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (cause instanceof TypeError || error instanceof TypeError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /does not implement|is not a function|UPSTREAM_UNAVAILABLE/i.test(message);
}

/**
 * A repo token, or a way to mint one the first time it is needed (SI-348).
 *
 * A path that may end on a `listRefs` read takes the minter, so a token is
 * minted only when the path reaches a clone, a push or the ref handshake.
 */
export type RepoToken = string | (() => Promise<Result<string, AppError>>);

/** The token itself, minted now when `token` is a minter. */
export async function repoTokenValue(token: RepoToken): Promise<Result<string, AppError>> {
  return typeof token === "string" ? ok(token) : token();
}

/** Logged when the refs are read by the handshake because `listRefs` could not be used. */
export const LIST_REFS_FALLBACK_MESSAGE = "listRefs unavailable, using ref handshake";

/**
 * A repository's branches and tags. With `artifacts` and an Artifacts remote,
 * from `listRefs` (SI-348): no token, no git request, not a counted Artifacts
 * operation. Otherwise, or when that fails, from `handshake` (the git ref
 * handshake), for which a minter passed as `token` is minted then. That keeps
 * the handshake for remotes that are not Artifacts ones (self-hosters), for a
 * runtime or the local simulator without `listRefs`, and for a failed listing.
 *
 * Reads only, and checks nothing about who is asking: callers keep their own
 * authorization checks. Nothing logged here names a ref.
 */
export async function readRefsPreferNative(
  remote: string,
  token: RepoToken,
  logger: Logger,
  artifacts: ArtifactsNamespace | undefined,
  handshake: (token: string) => Promise<Result<AdvertisedRefs, AppError>>,
): Promise<Result<AdvertisedRefs, AppError>> {
  if (artifacts && artifactsRepoNameFromRemote(remote) !== null) {
    const native = await readRefsNative(artifacts, remote, logger);
    if (native.success) return native;
    if (isListRefsUnavailable(native.error)) {
      logger.info(LIST_REFS_FALLBACK_MESSAGE, { remote });
    } else {
      logger.warn(LIST_REFS_FALLBACK_MESSAGE, { remote, error: native.error.message });
    }
  }
  const value = await repoTokenValue(token);
  if (!value.success) return err(value.error);
  return handshake(value.data);
}
