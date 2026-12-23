/**
 * Read-only repository access through the Artifacts binding's native read API
 * (`log`, `readTree`, `readBlob`), instead of cloning with isomorphic-git.
 *
 * A clone downloads a packfile and unpacks it in JavaScript inside the Worker;
 * the repo overview of a modest repository cost 8–45s of wall time that way.
 * The native API resolves refs, trees and blobs on the Artifacts side, so a view
 * is one `log` call, one `readTree` per directory, and one `readBlob` for the
 * README — no packfile ever reaches the Worker.
 *
 * The whole-tree readers list the tree with the binding's recursive listing
 * (`listTreeNative`, SI-349): about one read per 1,000 entries, with the
 * folder-by-folder walk where the listing cannot serve. A tree past
 * `MAX_TREE_ENTRIES` entries is answered with `TREE_TOO_LARGE`, never cloned.
 *
 * Any other failure of the read API is reported as a Result and the caller
 * falls back to cloning: a missing or misbehaving method degrades to the old,
 * slow path, never to a broken page.
 */
import type { KVNamespace } from "@cloudflare/workers-types";
import type {
  ArtifactsCommitMetadata,
  ArtifactsNamespace,
  ArtifactsRepo,
  CommitLogEntry,
} from "../types";
import { AppError, ExternalServiceError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";
import {
  artifactsRepoNameFromRemote,
  getCommitLog,
  listFilesInRepo,
  loadRepoView,
  type RepoView,
  readFileFromRepo,
  type TagDetailCache,
  type TagDetails,
} from "./git-ops";
import {
  isSafeTreePath,
  listTreeNative,
  MAX_TREE_ENTRIES,
  TREE_TOO_LARGE,
  TreeTooLargeError,
  toArtifactsRef,
  treeTooLargeError,
} from "./native-reads";

export { MAX_TREE_ENTRIES, TREE_TOO_LARGE } from "./native-reads";

/**
 * Error code for a read Artifacts refused as over its memory limit (SI-68):
 * a file over its 32 MiB per-file limit, read through the binding.
 */
export const FILE_TOO_LARGE = "ARTIFACTS_FILE_TOO_LARGE";

/**
 * Whether Artifacts refused an operation as over its memory limit. Cloudflare
 * documents this as `MEMORY_LIMIT`, code 10402
 * (https://developers.cloudflare.com/artifacts/api/errors/), for the REST API
 * and the Workers binding alike. Read from the error's own `code` or from the
 * documented name or number in its message; nothing else is matched.
 */
export function isArtifactsMemoryLimit(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  if (code === 10402 || code === "10402" || code === "MEMORY_LIMIT") return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /\bMEMORY_LIMIT\b|\b10402\b/.test(message);
}

/**
 * Releases an RPC stub. `Symbol.dispose` is looked up at runtime because this
 * repo's `lib` (ES2022) does not type it; a runtime without it has nothing to
 * release.
 */
function disposeStub(stub: unknown): void {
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

/**
 * Runs `use` against the Artifacts repo behind `remote`, then disposes the stub.
 * Any throw — including a method the runtime does not support — becomes an
 * error Result.
 */
export async function withArtifactsRepo<T>(
  artifacts: ArtifactsNamespace,
  remote: string,
  logger: Logger,
  use: (repo: ArtifactsRepo) => Promise<T>,
): Promise<Result<T, AppError>> {
  let repo: ArtifactsRepo | undefined;
  try {
    const name = artifactsRepoNameFromRemote(remote);
    if (!name) {
      return err(
        new ExternalServiceError("Artifacts", `Could not derive repo name from remote: ${remote}`),
      );
    }
    repo = await artifacts.get(name);
    const handle = repo;
    // The name is only the last path segment of the remote, and the binding is
    // bound to one namespace: a remote from another namespace would resolve to
    // a same-named repo here and serve its contents. Confirm the repo is the
    // one the remote names, alongside the read so it adds no latency.
    const [data, info] = await Promise.all([use(handle), handle.info()]);
    if (normalizeRemote(info.remote) !== normalizeRemote(remote)) {
      throw new RemoteMismatchError(`binding resolved ${name} to ${info.remote}, not ${remote}`);
    }
    return ok(data);
  } catch (error) {
    logger.warn("Artifacts native read failed", {
      remote,
      error: error instanceof Error ? error.message : String(error),
    });
    if (error instanceof TreeTooLargeError) return err(treeTooLargeError());
    if (isArtifactsMemoryLimit(error)) {
      return err(new AppError("Too large for Stratum's storage to read", FILE_TOO_LARGE, 413));
    }
    return err(
      new ExternalServiceError(
        "Artifacts",
        "Native repository read failed",
        error instanceof Error ? error : undefined,
      ),
    );
  } finally {
    disposeStub(repo);
  }
}

class RemoteMismatchError extends Error {}

/** Compares remotes the way a Git client would treat them as the same repo. */
function normalizeRemote(remote: string): string {
  return remote
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .toLowerCase();
}

/**
 * Full file listings of Git trees, keyed by tree hash.
 *
 * A tree's hash covers everything beneath it, so a listing stored under it is
 * correct forever: a commit whose root tree was listed before (the same tree on
 * another branch, a view read again) costs one cache read and no listing. Since
 * SI-349 only root trees are stored; entries an older walk stored for subtrees
 * are never read again and expire.
 */
export type TreeListingCache = {
  /** The listing stored for `hash`, or null on a miss or any failure. */
  get(hash: string): Promise<string[] | null>;
  /** Best-effort store; never throws. */
  put(hash: string, files: string[]): Promise<void>;
};

const TREE_LISTING_VERSION = 1;
const TREE_LISTING_TTL_SECONDS = 30 * 24 * 60 * 60;
/** Listings bigger than this are not stored; the subtree is re-walked instead. */
export const TREE_LISTING_MAX_BYTES = 1024 * 1024;

/** The key prefix under which {@link kvTreeListingCache} keeps one scope's listings. */
export function treeListingCachePrefix(scope: string): string {
  return `tree_files:v${TREE_LISTING_VERSION}:${encodeURIComponent(scope)}:`;
}

/**
 * A {@link TreeListingCache} in KV, scoped to `scope` (the project id). Scoped
 * rather than shared across repositories even though equal hashes mean equal
 * content: it keeps one project's cached paths from ever being read on another
 * project's behalf, at the cost of not sharing entries between forks.
 */
export function kvTreeListingCache(
  kv: KVNamespace,
  scope: string,
  logger: Logger,
): TreeListingCache {
  const key = (hash: string) => `${treeListingCachePrefix(scope)}${hash}`;
  return {
    async get(hash) {
      try {
        const raw = await kv.get(key(hash));
        if (raw === null) return null;
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed) && parsed.every((p) => typeof p === "string")
          ? (parsed as string[])
          : null;
      } catch (error) {
        logger.warn("Tree listing cache read failed", {
          hash,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    },
    async put(hash, files) {
      const body = JSON.stringify(files);
      if (body.length > TREE_LISTING_MAX_BYTES) return;
      try {
        await kv.put(key(hash), body, { expirationTtl: TREE_LISTING_TTL_SECONDS });
      } catch (error) {
        logger.warn("Tree listing cache write failed", {
          hash,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

const TAG_DETAILS_VERSION = 1;
const TAG_DETAILS_TTL_SECONDS = 30 * 24 * 60 * 60;
/** A tag message longer than this is not stored; that tag is read by cloning. */
const TAG_DETAILS_MAX_BYTES = 64 * 1024;

function parseTagDetails(raw: string): TagDetails | null {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { annotated, targetSha, message, tagger, timestamp } = parsed as Record<string, unknown>;
  if (typeof annotated !== "boolean" || typeof targetSha !== "string") return null;
  if (message !== undefined && typeof message !== "string") return null;
  if (tagger !== undefined && typeof tagger !== "string") return null;
  if (timestamp !== undefined && typeof timestamp !== "number") return null;
  return {
    annotated,
    targetSha,
    ...(message !== undefined ? { message } : {}),
    ...(tagger !== undefined ? { tagger } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}

/** The key prefix under which {@link kvTagDetailCache} keeps one scope's tags. */
export function tagDetailCachePrefix(scope: string): string {
  return `tag_details:v${TAG_DETAILS_VERSION}:${encodeURIComponent(scope)}:`;
}

/**
 * A {@link TagDetailCache} in KV, scoped to `scope` (the project id) for the
 * same reason as {@link kvTreeListingCache}: one project's tag messages are
 * never read on another project's behalf.
 */
export function kvTagDetailCache(kv: KVNamespace, scope: string, logger: Logger): TagDetailCache {
  const key = (oid: string) => `${tagDetailCachePrefix(scope)}${oid}`;
  return {
    async get(oid) {
      try {
        const raw = await kv.get(key(oid));
        return raw === null ? null : parseTagDetails(raw);
      } catch (error) {
        logger.warn("Tag detail cache read failed", {
          oid,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    },
    async put(oid, details) {
      const body = JSON.stringify(details);
      if (new TextEncoder().encode(body).byteLength > TAG_DETAILS_MAX_BYTES) return;
      try {
        await kv.put(key(oid), body, { expirationTtl: TAG_DETAILS_TTL_SECONDS });
      } catch (error) {
        logger.warn("Tag detail cache write failed", {
          oid,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

/**
 * Every file path at commit `head`, matching what a clone's checkout walk
 * yields: blobs, executables and symlinks are leaves, folders are not listed,
 * and submodules (`gitlink`) are skipped (a clone checks them out as empty
 * folders, which contribute no paths). Order is not significant: the file
 * tree sorts its nodes.
 *
 * The root tree is first looked up in `cache`; a miss is listed with
 * `listTreeNative` (SI-349) and its file list queued for storing in `writes`.
 * A tree past `MAX_TREE_ENTRIES` throws `TreeTooLargeError`.
 */
async function listTreeFiles(
  repo: ArtifactsRepo,
  head: { hash: string; treeHash: string },
  cache: TreeListingCache | undefined,
  writes: Promise<void>[],
  logger: Logger,
): Promise<string[]> {
  const cached = cache ? await cache.get(head.treeHash) : null;
  // Checked like a fresh listing: a list written before the entry cap (by the
  // folder walk) is held to it too, and a path that would be refused now is a miss.
  if (cached && cached.length > MAX_TREE_ENTRIES) throw new TreeTooLargeError("entries", []);
  if (cached?.every(isSafeTreePath)) return cached;

  const listing = await listTreeNative(repo, {
    commitHash: head.hash,
    rootTree: head.treeHash,
    logger,
  });
  // The commit `log` just named has no root tree: a corrupt read, not an empty
  // repository. Fail so the caller falls back instead of caching a hole.
  if (listing === null) throw new Error("the head commit's root tree is missing");
  const files = listing.entries
    .filter((entry) => entry.type !== "tree" && entry.type !== "gitlink")
    .map((entry) => entry.path);
  if (cache) writes.push(cache.put(head.treeHash, files));
  return files;
}

/** Options for {@link readRepoViewNative}. */
export type NativeReadOptions = {
  /** Makes the tree walk incremental; see {@link TreeListingCache}. */
  treeCache?: TreeListingCache;
  /** Defers cache writes past the response; without it they are awaited. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** How many commits of history to return. */
  commitDepth?: number;
};

const README_PATH = "README.md";

/**
 * Reads the repo overview (file list, recent commits, README) for `branch` via
 * the native read API. Same shape and semantics as the clone-based
 * `loadRepoView`, so the two are interchangeable. Its commits are
 * {@link walkCommitLogNative}'s: the full history newest first, merged-in
 * commits included, as `git log` lists them (SI-425).
 *
 * A branch with no commits (an empty repository, or a ref that does not
 * resolve) is an error, as it is for the clone path. A tree past
 * `MAX_TREE_ENTRIES` entries is an error with code {@link TREE_TOO_LARGE}
 * (SI-349), which no caller clones for.
 */
export async function readRepoViewNative(
  artifacts: ArtifactsNamespace,
  remote: string,
  logger: Logger,
  branch = "main",
  options: NativeReadOptions = {},
): Promise<Result<RepoView, AppError>> {
  const writes: Promise<void>[] = [];
  const result = await withArtifactsRepo(artifacts, remote, logger, async (repo) => {
    // The same walk as the commit log (SI-425): merged-in commits included.
    const log = await walkCommitLogNative(
      repo,
      await toArtifactsRef(repo, branch),
      options.commitDepth ?? 20,
    );
    const head = log[0];
    // No commits: an empty repository or a branch that does not resolve. The
    // clone path fails here, and the page relies on that — a failed read shows
    // Sync Now, an empty listing does not — so fail too and let the caller fall
    // back to it rather than inventing an empty view.
    if (!head) throw new Error(`no commits on ${branch}`);

    const commits: CommitLogEntry[] = log.map((c) => ({
      sha: c.hash,
      message: c.message.trim(),
      author: `${c.author.name} <${c.author.email}>`,
      timestamp: c.authoredAt,
    }));

    // The README's exact name is only known once the walk lists the root, so
    // fetch the usual spelling alongside the walk instead of after it. A
    // failure here is held, not thrown: it must not abort the walk, and only
    // matters if the repo turns out to have that file.
    const speculativeReadme = repo
      .readFile({ ref: head.hash, path: README_PATH })
      .then((blob) => (blob ? blob.text() : null))
      .catch((error: unknown) => {
        // `readFile` resolves null for a missing file, so a rejection is an
        // unexpected failure — worth a log line, as the clone path gives it.
        logger.warn("Failed to read README for native repo view", {
          remote,
          path: README_PATH,
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      });
    const files = await listTreeFiles(repo, head, options.treeCache, writes, logger);

    const readmePath = files.find((f) => !f.includes("/") && f.toLowerCase() === "readme.md");
    let readme: string | null = null;
    if (readmePath === README_PATH) {
      readme = (await speculativeReadme) ?? null;
    } else if (readmePath) {
      const blob = await repo.readFile({ ref: head.hash, path: readmePath });
      readme = blob ? await blob.text() : null;
    }
    // An existing README that did not read is a transient failure, so the view
    // must not be cached — same rule as the clone path.
    const complete = !readmePath || readme !== null;

    const view: RepoView = { headSha: head.hash, files, commits, readme, complete };
    return view;
  });

  if (writes.length > 0) {
    const stored = Promise.all(writes);
    if (options.waitUntil) options.waitUntil(stored);
    else await stored;
  }
  if (!result.success) return result;
  logger.info("Loaded repo view natively", {
    remote,
    branch,
    fileCount: result.data.files?.length ?? 0,
    commitCount: result.data.commits.length,
  });
  return result;
}

/**
 * The repo overview for `branch`: natively when the read API can serve it,
 * otherwise by cloning (`loadRepoView`). The clone covers a runtime or
 * namespace where the read API fails; `readToken` is only used on that path.
 * A tree too large to list is {@link TREE_TOO_LARGE} and is not cloned
 * (SI-349): a clone of it would not fit in the Worker either.
 */
export async function loadRepoViewPreferNative(
  artifacts: ArtifactsNamespace,
  remote: string,
  readToken: string,
  logger: Logger,
  branch = "main",
  options: NativeReadOptions = {},
): Promise<Result<RepoView, AppError>> {
  const native = await readRepoViewNative(artifacts, remote, logger, branch, options);
  if (native.success || native.error.code === TREE_TOO_LARGE) return native;
  logger.warn("Falling back to a clone for the repo view", {
    remote,
    branch,
    code: native.error.code,
  });
  return loadRepoView(remote, readToken, logger, branch);
}

/**
 * `path`'s text at `branch`, natively, falling back to `readFileFromRepo`'s
 * clone. Keeps its contract: a path that does not resolve to a file is an
 * error with code `FS_ERROR`, which callers read as "not found". A file over
 * Artifacts' memory limit is an error with code {@link FILE_TOO_LARGE}.
 */
export async function readFileFromRepoPreferNative(
  artifacts: ArtifactsNamespace,
  remote: string,
  token: string,
  path: string,
  logger: Logger,
  branch = "main",
): Promise<Result<string, AppError>> {
  const native = await withArtifactsRepo(artifacts, remote, logger, async (repo) => {
    const blob = await repo.readFile({ ref: await toArtifactsRef(repo, branch), path });
    return blob === null ? null : blob.text();
  });
  if (native.success) {
    if (native.data === null) {
      return err(new AppError(`Failed to read file: ${path}`, "FS_ERROR", 404));
    }
    return ok(native.data);
  }
  // Over Artifacts' memory limit (a file over 32 MiB, SI-68): a clone would
  // have to fetch the same file, so it is not tried.
  if (native.error.code === FILE_TOO_LARGE) return err(native.error);
  logger.warn("Falling back to a clone to read a file", { remote, path, branch });
  return readFileFromRepo(remote, token, path, logger, branch);
}

/**
 * A file's raw bytes on `branch`, read natively (SI-127: the raw file route and
 * the file page). A file larger than `maxBytes` comes back as `oversize`, with
 * its size and without its bytes: its size is known before it is read, so a
 * large blob is never pulled into memory to be refused. A missing file is
 * `not-found`. There is deliberately no clone fallback: a clone holds the
 * whole blob in memory before its size can be checked, so a failed native read
 * is an error, and a caller that can afford a clone falls back itself.
 */
export async function readFileBytesNative(
  artifacts: ArtifactsNamespace,
  remote: string,
  path: string,
  logger: Logger,
  branch: string,
  maxBytes: number,
): Promise<
  Result<
    | { kind: "bytes"; data: Uint8Array }
    | { kind: "oversize"; size: number }
    | { kind: "not-found" },
    AppError
  >
> {
  return withArtifactsRepo(artifacts, remote, logger, async (repo) => {
    const blob = await repo.readFile({ ref: await toArtifactsRef(repo, branch), path });
    if (blob === null) return { kind: "not-found" as const };
    if (blob.size > maxBytes) return { kind: "oversize" as const, size: blob.size };
    return { kind: "bytes" as const, data: new Uint8Array(await blob.arrayBuffer()) };
  });
}

/**
 * The most history a native log read returns. The clone path it replaces
 * fetched at most this many commits (its shallow clone depth), so a larger
 * request never returned more; the native API would allow up to 1000.
 */
export const MAX_NATIVE_LOG_DEPTH = 50;

/**
 * The most binding calls one {@link walkCommitLogNative} makes before it gives
 * up and the caller clones instead. A history of ordinary two-parent merges
 * needs at most one call per merge on the page, so 50 commits need at most 50;
 * only many-parent (octopus) merges come near this.
 */
export const MAX_NATIVE_LOG_WALK_CALLS = 2 * MAX_NATIVE_LOG_DEPTH;

/**
 * The commits of `ref`'s history in the order `git log` lists them, natively:
 * every commit reachable from the tip, merged-in commits included, not only the
 * first-parent chain the binding's own `log` follows (SI-425). Returns commits
 * `offset` to `offset + limit` of that list, or `[]` when `ref` does not
 * resolve. `ref` must already be in a form the binding reads (see
 * `toArtifactsRef`).
 *
 * The order is the clone path's (`getCommitLog`, isomorphic-git's `log`),
 * which is `git log`'s default: start at the tip; repeatedly take the waiting
 * commit with the newest committer date, list it, and queue its parents not
 * yet queued, in parent order; between equal dates, the commit queued first
 * goes first. So a merge's side commits are interleaved with the main line by
 * date, and a commit can come before one of its own children whose date is
 * older (a skewed clock).
 *
 * Cost: the first call is the binding's `log` for the tip's first-parent
 * chain, which on a linear history is the whole answer. Each parent the walk
 * queues that no earlier call returned (a merge's second parent, typically) is
 * read with one more `log` from that commit, which brings its own first-parent
 * chain with it. So a page costs one call plus one per merge whose side branch
 * reaches the page. The parents of one commit are read in parallel.
 *
 * `offset + limit` is capped at {@link MAX_NATIVE_LOG_DEPTH}, the clone path's
 * depth: within it, the shallow clone holds every commit the walk lists (the
 * n-th listed commit is at most n - 1 parents from the tip), so the two paths
 * agree; past it the clone could not answer either. A walk that would need more
 * than {@link MAX_NATIVE_LOG_WALK_CALLS} calls, or meets a commit the binding
 * cannot read, throws, and the caller falls back to the clone.
 */
export async function walkCommitLogNative(
  repo: Pick<ArtifactsRepo, "log">,
  ref: string,
  limit: number,
  offset = 0,
): Promise<ArtifactsCommitMetadata[]> {
  const wanted = Math.min(offset + limit, MAX_NATIVE_LOG_DEPTH);
  if (!Number.isInteger(wanted) || !Number.isInteger(offset) || offset < 0 || limit < 1) {
    throw new RangeError(`invalid commit log page: limit ${limit}, offset ${offset}`);
  }
  if (offset >= wanted) return [];

  let calls = 1;
  const tipChain = await repo.log({ ref, limit: wanted });
  const tip = tipChain[0];
  if (!tip) return [];

  /** Every commit a call has returned so far, by hash. */
  const known = new Map<string, ArtifactsCommitMetadata>();
  const remember = (chain: ArtifactsCommitMetadata[]) => {
    for (const commit of chain) if (!known.has(commit.hash)) known.set(commit.hash, commit);
  };
  remember(tipChain);

  const listed: ArtifactsCommitMetadata[] = [];
  /** A commit's metadata: from an earlier call, or one `log` from it. */
  const read = async (hash: string): Promise<ArtifactsCommitMetadata> => {
    const seen = known.get(hash);
    if (seen) return seen;
    calls++;
    if (calls > MAX_NATIVE_LOG_WALK_CALLS) {
      throw new Error(`commit log walk needs more than ${MAX_NATIVE_LOG_WALK_CALLS} reads`);
    }
    // No more than the commits still to list can come from this chain.
    const chain = await repo.log({ ref: hash, limit: wanted - listed.length });
    if (chain[0]?.hash !== hash) throw new Error(`commit ${hash} could not be read`);
    remember(chain);
    return chain[0];
  };

  // `waiting` is kept sorted so its last entry is the next to list: oldest
  // committer date first, and between equal dates the latest queued first.
  const waiting: ArtifactsCommitMetadata[] = [tip];
  const queuedAt = new Map<string, number>([[tip.hash, 0]]);
  while (waiting.length > 0) {
    const commit = waiting.pop() as ArtifactsCommitMetadata;
    listed.push(commit);
    if (listed.length === wanted) break;

    const fresh = commit.parents.filter(
      (hash, i) => !queuedAt.has(hash) && commit.parents.indexOf(hash) === i,
    );
    const parents = await Promise.all(fresh.map(read));
    for (const parent of parents) {
      queuedAt.set(parent.hash, queuedAt.size);
      waiting.push(parent);
    }
    waiting.sort(
      (a, b) =>
        a.committedAt - b.committedAt ||
        (queuedAt.get(b.hash) as number) - (queuedAt.get(a.hash) as number),
    );
  }
  return listed.slice(offset);
}

/**
 * The last `depth` commits of `branch`, natively, falling back to
 * `getCommitLog`'s clone. Both list the full history, merged-in commits
 * included, in `git log`'s order (see {@link walkCommitLogNative}).
 */
export async function getCommitLogPreferNative(
  artifacts: ArtifactsNamespace,
  remote: string,
  token: string,
  logger: Logger,
  depth = 20,
  branch = "main",
): Promise<Result<CommitLogEntry[], AppError>> {
  const native = await withArtifactsRepo(artifacts, remote, logger, async (repo) => {
    const log = await walkCommitLogNative(
      repo,
      await toArtifactsRef(repo, branch),
      Math.min(depth, MAX_NATIVE_LOG_DEPTH),
    );
    return log.map((c) => ({
      sha: c.hash,
      message: c.message.trim(),
      author: `${c.author.name} <${c.author.email}>`,
      timestamp: c.authoredAt,
    }));
  });
  // An empty log means the ref did not resolve (or the repo is empty). The clone
  // path reports that as an error, which some callers rely on, so let it.
  if (native.success && native.data.length > 0) return native;
  if (!native.success)
    logger.warn("Falling back to a clone for the commit log", { remote, branch });
  return getCommitLog(remote, token, logger, depth, branch);
}

/**
 * Every file path at `branch`, natively, falling back to `listFilesInRepo`'s
 * clone when the read API fails. A tree too large to list is an error with code
 * {@link TREE_TOO_LARGE}, not a clone (SI-349).
 */
export async function listFilesInRepoPreferNative(
  artifacts: ArtifactsNamespace,
  remote: string,
  token: string,
  logger: Logger,
  branch = "main",
  options: Pick<NativeReadOptions, "treeCache" | "waitUntil"> = {},
): Promise<Result<string[], AppError>> {
  const writes: Promise<void>[] = [];
  const native = await withArtifactsRepo(artifacts, remote, logger, async (repo) => {
    const [head] = await repo.log({ ref: await toArtifactsRef(repo, branch), limit: 1 });
    if (!head) return null;
    return listTreeFiles(repo, head, options.treeCache, writes, logger);
  });
  if (writes.length > 0) {
    const stored = Promise.all(writes);
    if (options.waitUntil) options.waitUntil(stored);
    else await stored;
  }
  if (native.success && native.data !== null) return ok(native.data);
  if (!native.success && native.error.code === TREE_TOO_LARGE) return native;
  if (!native.success) logger.warn("Falling back to a clone to list files", { remote, branch });
  return listFilesInRepo(remote, token, logger, branch);
}
