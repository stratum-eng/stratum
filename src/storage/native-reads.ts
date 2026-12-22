/**
 * Small helpers for reading a repository through the Artifacts binding's
 * native read API, for the evaluation path (`native-diff.ts`, `loadPolicy`).
 *
 * Like `withArtifactsRepo` in `artifacts-reads.ts`, with two differences that
 * matter on a path every evaluation takes: the stub is released however the
 * read ends, and a method that throws synchronously (or is missing) cannot leave
 * the other half of the read unawaited, so nothing rejects unhandled.
 */
import type {
  ArtifactsListRefsResult,
  ArtifactsNamespace,
  ArtifactsReadTreeListing,
  ArtifactsRepo,
  ArtifactsTreeEntry,
  ArtifactsTreeListingOptions,
} from "../types";
import { AppError, ExternalServiceError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";
// From its own module, not git-ops: git-ops reads refs through this one (SI-348).
import { artifactsRepoNameFromRemote } from "./artifacts-remote";
import type { AdvertisedRefs } from "./git-ops";
import { fallbackReason, type NativeReadHelper, recordNativeRead } from "./native-read-meter";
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
    if (error instanceof TreeTooLargeError) {
      // Read natively and refused for its size: no clone follows (SI-349), so
      // it is not counted as a fallback.
      recordNativeRead(helper, "native");
      logger.warn("Artifacts native read refused a tree too large to read", {
        remote,
        helper,
        reason: error.reason,
      });
      return err(treeTooLargeError());
    }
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
    const [head] = await repo.log({ ref: await toArtifactsRef(repo, branch), limit: 1 });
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

/** A full commit hash (SHA-1 or SHA-256), which every read accepts as it is. */
const FULL_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/**
 * The ref the Artifacts binding's `log`, `readFile` and `readTree` accept for
 * one a caller gave (SI-356). The binding takes a short branch name or a full
 * commit hash, and reads `HEAD`, `refs/heads/<name>` and `refs/tags/<name>`
 * as not found. So:
 *
 * - `refs/heads/x` becomes `x`;
 * - `refs/tags/x` becomes the tag's commit (its peeled hash for an annotated
 *   tag, its target otherwise), read with `listRefs`, which isn't a counted
 *   operation;
 * - `HEAD` becomes `defaultBranch` when given, else the repository's own
 *   default branch from `info()`, else `main`;
 * - a full hash, and anything else, passes through unchanged.
 *
 * A tag the binding doesn't list, or a `listRefs` that fails or is missing,
 * leaves the ref as given, so the read reports it not found as before.
 */
export async function toArtifactsRef(
  repo: Partial<Pick<ArtifactsRepo, "listRefs" | "info">>,
  input: string,
  opts: { defaultBranch?: string } = {},
): Promise<string> {
  const ref = input.trim();
  if (FULL_HASH.test(ref)) return ref;
  if (ref === "HEAD") {
    const given = opts.defaultBranch?.trim();
    if (given) return given;
    try {
      const info = typeof repo.info === "function" ? await repo.info() : null;
      const own = typeof info?.defaultBranch === "string" ? info.defaultBranch.trim() : "";
      if (own) return own.startsWith("refs/heads/") ? own.slice("refs/heads/".length) : own;
    } catch {
      // Fall through to main, as the reads' own default does.
    }
    return "main";
  }
  if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
  if (ref.startsWith("refs/tags/") && ref.length > "refs/tags/".length) {
    if (typeof repo.listRefs !== "function") return ref;
    try {
      // Sorted by name, so the exact tag comes first among those it prefixes.
      const result = await repo.listRefs({ prefix: ref, limit: LIST_REFS_PAGE_SIZE });
      const tag = Array.isArray(result?.refs)
        ? result.refs.find((entry) => entry?.name === ref)
        : undefined;
      const commit =
        typeof tag?.peeledHash === "string" && tag.peeledHash !== "" ? tag.peeledHash : tag?.hash;
      if (typeof commit === "string" && FULL_HASH.test(commit)) return commit;
    } catch {
      // Leave it as given: the read then reports it not found.
    }
    return ref;
  }
  return ref;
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

/** Most entries one tree listing holds (SI-349), the SDK proxy's own limit. */
export const MAX_TREE_ENTRIES = 200_000;

/** Entries asked for per listing page: the binding's maximum. */
export const LIST_TREE_PAGE_SIZE = 1_000;

/** The deepest the binding lists in one read: its maximum. */
export const LIST_TREE_MAX_DEPTH = 64;

/**
 * Most listing pages one listing reads: enough for {@link MAX_TREE_ENTRIES} in
 * full pages, with room for a few short ones. A binding that keeps answering
 * with a cursor past it is refused as too large rather than followed.
 */
export const MAX_LIST_TREE_PAGES = Math.ceil(MAX_TREE_ENTRIES / LIST_TREE_PAGE_SIZE) + 20;

/**
 * Most folders the folder-by-folder walk reads, the listed folder included,
 * when the listing cannot be used (a runtime or the local simulator without
 * it, an `incomplete` page, a tree deeper than {@link LIST_TREE_MAX_DEPTH}).
 * Kept at the 500 binding calls per request the walk was held to before the
 * listing (SI-349), so one request stays well inside the Worker's subrequest
 * limit; past it the read answers TREE_TOO_LARGE rather than cloning.
 */
export const MAX_WALK_TREES = 500;

/** `readTree` calls kept in flight at once by the walk. */
const WALK_CONCURRENCY = 16;

/** Error code for a tree over {@link MAX_TREE_ENTRIES} entries (or the walk's folder cap). */
export const TREE_TOO_LARGE = "ARTIFACTS_TREE_TOO_LARGE";

/** The error a reader answers for a tree too large to read; nothing clones it instead. */
export function treeTooLargeError(): AppError {
  return new AppError(
    `This repository is too large for Stratum to read at once: over ${MAX_TREE_ENTRIES.toLocaleString("en-US")} files and folders, or over ${MAX_WALK_TREES} folders where it has to be read folder by folder.`,
    TREE_TOO_LARGE,
    413,
  );
}

/** One entry of {@link listTreeNative}: `path` is relative to the folder listed. */
export interface ListedTreeEntry {
  path: string;
  mode: string;
  hash: string;
  type: ArtifactsTreeEntry["type"];
  /** Uncompressed bytes, when the listing gave it (never from the walk). */
  size?: number;
}

/**
 * A tree past a cap of {@link listTreeNative}. `partial` holds what was listed
 * before the cap, so a caller that only looks for something (the submodule
 * scan) can still act on what it saw. The message names no path.
 */
export class TreeTooLargeError extends Error {
  readonly code = TREE_TOO_LARGE;
  constructor(
    readonly reason: "entries" | "folders" | "pages",
    readonly partial: readonly ListedTreeEntry[],
  ) {
    super(`tree too large to read: over the ${reason} cap`);
    this.name = "TreeTooLargeError";
  }
}

/**
 * Whether `name` is usable as one segment of a path from a tree: not empty, not
 * `.` or `..`, no slash or NUL, and not `.git` (folded the way Git refuses it on
 * checkout: any case, trailing dots and spaces, or its 8.3 short name).
 */
export function isSafeTreeName(name: string): boolean {
  if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
    return false;
  }
  const folded = name.toLowerCase().replace(/[. ]+$/, "");
  return folded !== ".git" && folded !== "git~1";
}

/** Whether every segment of the relative `path` is {@link isSafeTreeName}, and none leads with `/`. */
export function isSafeTreePath(path: string): boolean {
  if (path === "" || path.length > 4096 || path.startsWith("/")) return false;
  return path.split("/").every(isSafeTreeName);
}

/** A tree path the listing or the walk refused (see {@link isSafeTreePath}); names no path. */
export class UnsafeTreePathError extends Error {
  constructor() {
    super("the tree holds an unsafe path");
    this.name = "UnsafeTreePathError";
  }
}

/** Options for {@link listTreeNative}. */
export interface ListTreeOptions {
  /** The full 40-character commit hash to list at: the listing is pinned to it. */
  commitHash: string;
  /** The folder to list, relative to the root; "" (the default) for the root. */
  path?: string;
  /** The commit's root tree when the caller already has it, so the walk needs no `readCommit`. */
  rootTree?: string;
  /** Entries past which the tree is {@link TreeTooLargeError}; at most {@link MAX_TREE_ENTRIES}. */
  maxEntries?: number;
  /** Folders past which the walk is {@link TreeTooLargeError}; {@link MAX_WALK_TREES} by default. */
  maxWalkTrees?: number;
  /** Where to say, once per isolate, which listing method the runtime has. */
  logger?: Logger;
}

/** What {@link listTreeNative} answers: every entry under the folder, sorted by path. */
export interface TreeListing {
  entries: ListedTreeEntry[];
  /** `listing` when the recursive listing served it, `walk` when the folder walk did. */
  via: "listing" | "walk";
}

/** Which listing method the runtime was found to have, logged once per isolate. */
let listingMethodLogged = false;

/** Lets a test see the once-per-isolate method log again. */
export function resetTreeListingMethodLog(): void {
  listingMethodLogged = false;
}

function logListingMethod(
  logger: Logger | undefined,
  method: "readTreeAtPath" | "readTree" | "none",
): void {
  if (listingMethodLogged || !logger) return;
  listingMethodLogged = true;
  // The method's name only: nothing about the repository.
  logger.info("Artifacts tree listing method", { method });
}

const FULL_COMMIT_HASH = /^[0-9a-f]{40}$/;

type ListingAttempt =
  | { kind: "listed"; entries: ListedTreeEntry[] }
  | { kind: "walk"; why: "unsupported" | "incomplete" | "depth" | "missing" };

function isListingPage(value: unknown): value is {
  entries: unknown[];
  truncated?: unknown;
  incomplete?: unknown;
  cursor?: unknown;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Array.isArray((value as { entries?: unknown }).entries)
  );
}

const ENTRY_TYPES = new Set<string>(["tree", "blob", "symlink", "gitlink", "exec"]);

/**
 * An entry's type, with mode 160000 always a submodule (`gitlink`), whatever
 * type it came with: every reader skips or refuses submodules by type, so the
 * mode must not be able to slip one past them.
 */
function entryType(mode: string, type: ListedTreeEntry["type"]): ListedTreeEntry["type"] {
  return mode === "160000" ? "gitlink" : type;
}

/** One listed entry, checked: a malformed or unsafe one fails the whole listing. */
function checkedEntry(raw: unknown): ListedTreeEntry {
  const entry = raw as Partial<Record<"name" | "path" | "mode" | "hash" | "type", unknown>> & {
    size?: unknown;
  };
  if (
    typeof entry?.path !== "string" ||
    typeof entry.mode !== "string" ||
    typeof entry.hash !== "string" ||
    typeof entry.type !== "string" ||
    !ENTRY_TYPES.has(entry.type)
  ) {
    throw new Error("the tree listing answered a malformed entry");
  }
  if (!isSafeTreePath(entry.path)) throw new UnsafeTreePathError();
  // The name is the path's last segment; one that is not is a corrupt listing.
  if (typeof entry.name === "string" && !entry.path.endsWith(entry.name)) {
    throw new UnsafeTreePathError();
  }
  const listed: ListedTreeEntry = {
    path: entry.path,
    mode: entry.mode,
    hash: entry.hash,
    type: entryType(entry.mode, entry.type as ListedTreeEntry["type"]),
  };
  if (typeof entry.size === "number" && Number.isFinite(entry.size) && entry.size >= 0) {
    listed.size = entry.size;
  }
  return listed;
}

/** The listing through whichever method the runtime has, paged to the end. */
async function listByListing(
  repo: ArtifactsRepo,
  commitHash: string,
  path: string,
  maxEntries: number,
  logger: Logger | undefined,
): Promise<ListingAttempt> {
  let method: "readTreeAtPath" | "readTree";
  let call: ArtifactsReadTreeListing;
  if (typeof repo.readTreeAtPath === "function") {
    method = "readTreeAtPath";
    call = (opts) => (repo.readTreeAtPath as ArtifactsReadTreeListing).call(repo, opts);
  } else if (typeof repo.readTree === "function") {
    // The overload: an older runtime answers it some other way (a throw, an
    // array, null), which the checks below tell apart from a listing.
    method = "readTree";
    call = (opts) => (repo as unknown as { readTree: ArtifactsReadTreeListing }).readTree(opts);
  } else {
    logListingMethod(logger, "none");
    return { kind: "walk", why: "unsupported" };
  }

  const entries: ListedTreeEntry[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= MAX_LIST_TREE_PAGES) throw new TreeTooLargeError("pages", entries);
    const opts: ArtifactsTreeListingOptions = {
      ref: commitHash,
      path,
      recursive: true,
      limit: LIST_TREE_PAGE_SIZE,
      maxDepth: LIST_TREE_MAX_DEPTH,
      ...(cursor !== undefined ? { cursor } : {}),
    };
    let result: unknown;
    try {
      result = await Promise.resolve().then(() => call(opts));
    } catch (error) {
      // A first page that throws is a runtime without the overload (or one
      // that cannot serve it just now): the walk reads it instead. A later
      // page that throws is a listing that failed partway.
      if (page === 0) {
        logListingMethod(logger, "none");
        return { kind: "walk", why: "unsupported" };
      }
      throw error;
    }
    if (result === null || result === undefined) {
      if (page > 0) throw new Error("the tree listing lost its tree between pages");
      // Null is a missing ref or folder, or a file path. An older runtime that
      // read the options as a hash answers null too, so the walk confirms it.
      return { kind: "walk", why: "missing" };
    }
    if (!isListingPage(result)) {
      if (page > 0) throw new Error("the tree listing answered a malformed page");
      logListingMethod(logger, "none");
      return { kind: "walk", why: "unsupported" };
    }
    if (page === 0) logListingMethod(logger, method);
    // A page that skipped a subtree or left out sizes: walk instead.
    if (result.incomplete === true) return { kind: "walk", why: "incomplete" };
    for (const raw of result.entries) {
      entries.push(checkedEntry(raw));
      if (entries.length > maxEntries) throw new TreeTooLargeError("entries", entries);
    }
    const next = result.cursor;
    if (typeof next !== "string" || next === "") {
      // On the last page, truncated means a folder was deeper than maxDepth.
      if (result.truncated === true) return { kind: "walk", why: "depth" };
      return { kind: "listed", entries };
    }
    if (seen.has(next)) throw new Error("the tree listing repeated a cursor");
    seen.add(next);
    cursor = next;
  }
}

/**
 * The folder-by-folder walk: one `readTree(hash)` per folder, as every reader
 * did before SI-349. Null when the commit is missing or `path` is not a folder
 * there, as the listing answers.
 */
async function walkTree(
  repo: ArtifactsRepo,
  commitHash: string,
  path: string,
  rootTree: string | undefined,
  maxEntries: number,
  maxTrees: number,
): Promise<ListedTreeEntry[] | null> {
  let tree = rootTree;
  if (tree === undefined) {
    const commit = await repo.readCommit(commitHash);
    if (!commit || commit.hash !== commitHash) return null;
    tree = commit.treeHash;
  }
  for (const segment of path === "" ? [] : path.split("/")) {
    const entries = await repo.readTree(tree);
    if (!entries) throw new Error("a tree the walk reached is missing");
    const next = entries.find(
      (entry) => entry.name === segment && entryType(entry.mode, entry.type) === "tree",
    );
    if (!next) return null;
    tree = next.hash;
  }

  const listed: ListedTreeEntry[] = [];
  let level: { hash: string; prefix: string }[] = [{ hash: tree, prefix: "" }];
  // Folders found so far, the listed one included: counted as each is found,
  // so a wide folder is refused before its subfolders are queued.
  let found = 1;
  while (level.length > 0) {
    const next: { hash: string; prefix: string }[] = [];
    for (let start = 0; start < level.length; start += WALK_CONCURRENCY) {
      const batch = level.slice(start, start + WALK_CONCURRENCY);
      const listings = await Promise.all(batch.map((item) => repo.readTree(item.hash)));
      for (const [index, entries] of listings.entries()) {
        const prefix = batch[index]?.prefix ?? "";
        // A tree its parent names but the store lacks is a corrupt read, not
        // an empty folder: fail rather than answer a listing with a hole.
        if (!entries) throw new Error("a tree the walk reached is missing");
        for (const entry of entries) {
          if (!isSafeTreeName(entry.name)) throw new UnsafeTreePathError();
          const entryPath = `${prefix}${entry.name}`;
          listed.push({
            path: entryPath,
            mode: entry.mode,
            hash: entry.hash,
            type: entryType(entry.mode, entry.type),
          });
          if (listed.length > maxEntries) throw new TreeTooLargeError("entries", listed);
          // The normalized type: a mode-160000 entry listed as a tree is a
          // submodule, and the walk must not read into it.
          if (entryType(entry.mode, entry.type) === "tree") {
            if (++found > maxTrees) throw new TreeTooLargeError("folders", listed);
            next.push({ hash: entry.hash, prefix: `${entryPath}/` });
          }
        }
      }
    }
    level = next;
  }
  return listed;
}

function byPath(a: ListedTreeEntry, b: ListedTreeEntry): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/**
 * Every entry under `path` at the commit `commitHash`, folders included,
 * sorted by path (SI-349).
 *
 * Read with the binding's recursive tree listing, pinned to the commit and
 * paged with its cursor: about one read per 1,000 entries instead of one per
 * folder. The folder-by-folder walk reads it instead when the runtime has no
 * listing (an older runtime, the local simulator), when a page is
 * `incomplete`, and when a folder is deeper than the listing goes. Both are
 * held to {@link MAX_TREE_ENTRIES} entries (or `maxEntries`), and the walk to
 * {@link MAX_WALK_TREES} folders (or `maxWalkTrees`); past either it throws
 * {@link TreeTooLargeError}, and nothing clones the repository instead.
 *
 * Null when the commit is missing or `path` is not a folder at it. Every path
 * is checked with {@link isSafeTreePath}; one that fails throws
 * {@link UnsafeTreePathError}. Submodules (`gitlink`) are entries like any other,
 * so a scan for them sees every one.
 */
export async function listTreeNative(
  repo: ArtifactsRepo,
  options: ListTreeOptions,
): Promise<TreeListing | null> {
  const { commitHash, rootTree, logger } = options;
  const path = (options.path ?? "").replace(/\/+$/, "");
  if (!FULL_COMMIT_HASH.test(commitHash)) {
    // A branch, HEAD or a tree hash would not pin the listing to one commit.
    throw new Error("listTreeNative needs a full commit hash");
  }
  if (path !== "" && !isSafeTreePath(path)) throw new UnsafeTreePathError();
  const maxEntries = Math.min(options.maxEntries ?? MAX_TREE_ENTRIES, MAX_TREE_ENTRIES);
  const maxTrees = options.maxWalkTrees ?? MAX_WALK_TREES;

  const attempt = await listByListing(repo, commitHash, path, maxEntries, logger);
  if (attempt.kind === "listed") return { entries: attempt.entries.sort(byPath), via: "listing" };
  logger?.debug("Walking the tree folder by folder", { why: attempt.why });
  const walked = await walkTree(repo, commitHash, path, rootTree, maxEntries, maxTrees);
  return walked === null ? null : { entries: walked.sort(byPath), via: "walk" };
}
