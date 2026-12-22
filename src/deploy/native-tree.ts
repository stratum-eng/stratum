/**
 * The deploy runner's tree, read natively and only as far as it is used
 * (SI-44).
 *
 * A post-merge deploy used to clone the whole repository into the Worker
 * (`readRepoFiles`) and hold every file in memory, though it reads only three
 * things from it: the policy file, the CI file (for a `deploy:` pipeline,
 * which the CI executor checks out for itself) and the files under each
 * `deploys:` entry's `dir`. A repository over about 100 MB could not deploy at
 * all, however small the directory it publishes.
 *
 * This reads those three things through the Artifacts binding at the pinned
 * commit. Each `dir` is listed with the binding's recursive tree listing
 * (SI-349), or walked folder by folder where the listing cannot serve, and
 * read under the deploy limits (`src/deploy/limits.ts`): the read stops as soon
 * as a limit is crossed, and the failure is recorded on
 * the tree for that `dir`, so a large repository never reaches memory and the
 * deploy that would have published it fails with a reason, as it did before.
 */
import {
  type ListedTreeEntry,
  TreeTooLargeError,
  isSafeTreePath,
  listTreeNative,
  readNatively,
} from "../storage/native-reads";
import type { ArtifactsNamespace, ArtifactsRepo } from "../types";
import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import type { Result } from "../utils/result";
import { MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES } from "./limits";

/**
 * A deploy tree: repo-relative path → raw bytes, holding only the files the
 * runner reads, plus the deploy limit each `dir` crossed while it was read.
 *
 * A `Map` so every consumer of the clone-read tree takes it unchanged.
 */
export class DeployTree extends Map<string, Uint8Array> {
  /** Keyed by {@link deployDirKey}: why that `dir` cannot be published. */
  readonly limitFailures = new Map<string, string>();
  /** Bytes read into this tree so far, across every `dir`. */
  bytesRead = 0;
  /**
   * Set when a config file is over {@link MAX_CONFIG_BYTES}: no deploy can be
   * configured from it, so no `dir` is read and the run fails with this reason
   * rather than cloning the repository to try again.
   */
  configFailure?: string;
}

/** Largest config file (policy or CI file) read into the tree. */
export const MAX_CONFIG_BYTES = 1024 * 1024;

const configTooBig = (path: string, size: number) =>
  `${path} is ${size} bytes, over the ${MAX_CONFIG_BYTES}-byte limit for a config file`;

/**
 * Most bytes read into one deploy tree, across all its `dir`s. Each `dir` is
 * held to {@link MAX_TOTAL_BYTES} on its own, but a policy may declare up to 16
 * deploys, and they are all read before any runs: without a bound on the sum,
 * 16 different directories just under the limit would not fit in the Worker.
 */
export const MAX_TREE_BYTES = 2 * MAX_TOTAL_BYTES;

/** The key a `dir` is recorded under: trailing slashes dropped, "" for the whole tree. */
export function deployDirKey(dir: string | undefined): string {
  return (dir ?? "").replace(/\/+$/, "");
}

/** The deploy limit `dir` crossed while it was read, if any. */
export function deployLimitFailure(
  files: ReadonlyMap<string, Uint8Array>,
  dir: string | undefined,
): string | undefined {
  return files instanceof DeployTree ? files.limitFailures.get(deployDirKey(dir)) : undefined;
}

/**
 * Most directories under one `dir`, the `dir` itself included. Listing reads
 * each directory once, so this bounds the walk the way {@link MAX_FILES} bounds
 * the files, even for a `dir` that nests directories with few files in them.
 */
export const MAX_DIRS = MAX_FILES;

const tooManyFiles = (dir: string) =>
  `too many files: more than ${MAX_FILES} under ${where(dir)}, over the ${MAX_FILES}-file deploy limit`;
const tooManyDirs = (dir: string) =>
  `too many directories: more than ${MAX_DIRS} under ${where(dir)}, over the ${MAX_DIRS}-directory deploy limit`;
const where = (dir: string) => (dir === "" ? "the repository" : `"${dir}"`);

/** Blob reads kept in flight at once. */
const READ_CONCURRENCY = 8;

type Leaf = { path: string; hash: string; size?: number };

/**
 * The listing's cap for one `dir`: one more entry than {@link MAX_FILES} files
 * and {@link MAX_DIRS} folders could hold, so a listing that reaches it has
 * crossed one of the two and is not read further.
 */
const MAX_DIR_ENTRIES = MAX_FILES + MAX_DIRS;

/** Which deploy limit a listing cut short by {@link TreeTooLargeError} crossed. */
function overLimitOf(error: TreeTooLargeError, dir: string): string {
  if (error.reason === "folders") return tooManyDirs(dir);
  let files = 0;
  let folders = 1;
  for (const entry of error.partial) {
    if (entry.type === "tree") folders++;
    else if (entry.type !== "gitlink") files++;
  }
  if (files <= MAX_FILES && folders > MAX_DIRS) return tooManyDirs(dir);
  return tooManyFiles(dir);
}

/**
 * The files under `dir` at commit `commitSha`, as repo-relative paths, listed
 * with `listTreeNative` (SI-349): the recursive listing, or the folder walk
 * where the listing cannot serve. A `dir` that does not resolve to a folder has
 * no files, and the deploy's own `dir` check then says so. A `dir` over
 * {@link MAX_FILES} files or {@link MAX_DIRS} folders is answered with the
 * limit it crossed, as soon as the listing shows it.
 */
async function listDir(
  repo: ArtifactsRepo,
  commitSha: string,
  rootTree: string,
  dir: string,
): Promise<{ leaves: Leaf[]; overLimit: string | null }> {
  // A `dir` no tree path can spell ("./x", "a//b", ".git") names no folder:
  // no files, as a walk of it found none.
  if (dir !== "" && !isSafeTreePath(dir)) return { leaves: [], overLimit: null };
  let entries: ListedTreeEntry[];
  try {
    const listing = await listTreeNative(repo, {
      commitHash: commitSha,
      rootTree,
      path: dir,
      maxEntries: MAX_DIR_ENTRIES,
      maxWalkTrees: MAX_DIRS,
    });
    if (listing === null) return { leaves: [], overLimit: null };
    entries = listing.entries;
  } catch (error) {
    if (error instanceof TreeTooLargeError)
      return { leaves: [], overLimit: overLimitOf(error, dir) };
    throw error;
  }

  const prefix = dir === "" ? "" : `${dir}/`;
  const leaves: Leaf[] = [];
  // `dir` itself counts, as it always has.
  let dirsFound = 1;
  for (const entry of entries) {
    if (entry.type === "tree") {
      if (++dirsFound > MAX_DIRS) return { leaves: [], overLimit: tooManyDirs(dir) };
    } else if (entry.type !== "gitlink") {
      // A submodule (gitlink) has no content here, as in a clone's checkout.
      leaves.push({
        path: `${prefix}${entry.path}`,
        hash: entry.hash,
        ...(entry.size !== undefined ? { size: entry.size } : {}),
      });
      if (leaves.length > MAX_FILES) return { leaves: [], overLimit: tooManyFiles(dir) };
    }
  }
  return { leaves, overLimit: null };
}

const fileTooBig = (rel: string, size: number) =>
  `"${rel}" is ${size} bytes, over the ${MAX_FILE_BYTES}-byte per-file deploy limit`;
const DEPLOY_TOO_BIG = `deploy is more than ${MAX_TOTAL_BYTES} bytes, over the ${MAX_TOTAL_BYTES}-byte total limit`;
const TREE_TOO_BIG = `the deploys at this commit publish more than ${MAX_TREE_BYTES} bytes together, over the ${MAX_TREE_BYTES}-byte limit for one merge`;

/**
 * Reads the files under `dir` into `tree`, under the deploy limits. Returns the
 * reason the limits refuse it, or null when every file was read.
 *
 * Each blob's size is checked before its bytes are read, so a file over the
 * per-file limit is never pulled into memory. The reasons use the same words as
 * `enforceLimits`, which still runs on what is published.
 */
async function readDir(
  repo: ArtifactsRepo,
  commitSha: string,
  rootTree: string,
  dir: string,
  tree: DeployTree,
): Promise<string | null> {
  const { leaves, overLimit } = await listDir(repo, commitSha, rootTree, dir);
  if (overLimit !== null) return overLimit;
  const prefix = dir === "" ? "" : `${dir}/`;
  // A file the listing sized over the per-file limit is refused before any
  // blob is read (SI-349). That includes every file over Artifacts' own 32 MiB
  // per-file limit, which a blob read would fail on rather than answer.
  const oversized = leaves.find((leaf) => leaf.size !== undefined && leaf.size > MAX_FILE_BYTES);
  if (oversized?.size !== undefined) {
    return fileTooBig(oversized.path.slice(prefix.length), oversized.size);
  }
  let totalBytes = 0;
  for (let start = 0; start < leaves.length; start += READ_CONCURRENCY) {
    const batch = leaves.slice(start, start + READ_CONCURRENCY);
    const blobs = await Promise.all(batch.map((leaf) => repo.readBlob(leaf.hash)));
    let batchNewBytes = 0;
    for (const [index, blob] of blobs.entries()) {
      const leaf = batch[index] as Leaf;
      if (blob === null) throw new Error(`blob for ${leaf.path} is missing`);
      if (blob.size > MAX_FILE_BYTES) {
        return fileTooBig(leaf.path.slice(prefix.length), blob.size);
      }
      totalBytes += blob.size;
      if (totalBytes > MAX_TOTAL_BYTES) {
        return DEPLOY_TOO_BIG;
      }
      if (!tree.has(leaf.path)) batchNewBytes += blob.size;
      if (tree.bytesRead + batchNewBytes > MAX_TREE_BYTES) {
        return TREE_TOO_BIG;
      }
    }
    const contents = await Promise.all(
      blobs.map(async (blob) => new Uint8Array(await (blob as Blob).arrayBuffer())),
    );
    tree.bytesRead += batchNewBytes;
    for (const [index, bytes] of contents.entries()) tree.set((batch[index] as Leaf).path, bytes);
  }
  return null;
}

/**
 * The deploy tree at `commitSha`, read natively: the files at `configPaths`,
 * then the files under each `dir` that `dirsFor` finds in them.
 *
 * Fails, so the caller clones instead, when the binding fails, the commit is
 * not in the repository, or a tree or blob it names is missing. A `dir` over
 * the deploy limits is not a failure: it is recorded on the tree, and so is a
 * config file over {@link MAX_CONFIG_BYTES} (as `configFailure`).
 */
export async function readDeployTreeNative(
  artifacts: ArtifactsNamespace,
  remote: string,
  commitSha: string,
  configPaths: readonly string[],
  dirsFor: (config: ReadonlyMap<string, Uint8Array>) => readonly (string | undefined)[],
  logger: Logger,
): Promise<Result<DeployTree, AppError>> {
  return readNatively("deploy-tree", artifacts, remote, logger, async (repo) => {
    const commit = await repo.readCommit(commitSha);
    if (!commit || commit.hash !== commitSha) throw new Error(`commit ${commitSha} is missing`);

    const tree = new DeployTree();
    for (const path of configPaths) {
      const blob = await repo.readFile({ ref: commitSha, path });
      if (blob === null) continue;
      if (blob.size > MAX_CONFIG_BYTES) {
        tree.configFailure = configTooBig(path, blob.size);
        return tree;
      }
      tree.set(path, new Uint8Array(await blob.arrayBuffer()));
    }

    const dirs = [...new Set(dirsFor(tree).map(deployDirKey))];
    for (const dir of dirs) {
      const failure = await readDir(repo, commitSha, commit.treeHash, dir, tree);
      if (failure !== null) tree.limitFailures.set(dir, failure);
    }
    logger.info("Read the deploy tree natively", {
      remote,
      commitSha,
      fileCount: tree.size,
      dirs: dirs.length,
      overLimit: tree.limitFailures.size,
    });
    return tree;
  });
}

/**
 * The same deploy tree, built from a tree already read in full (the clone
 * fallback): the files at `configPaths`, then the files under each `dir` that
 * `dirsFor` finds, held to exactly the limits {@link readDeployTreeNative}
 * applies, so a deploy is judged the same way whichever read produced it. The
 * files no deploy publishes are dropped, so the clone's tree can be freed.
 */
export function deployTreeFromFiles(
  files: ReadonlyMap<string, Uint8Array>,
  configPaths: readonly string[],
  dirsFor: (config: ReadonlyMap<string, Uint8Array>) => readonly (string | undefined)[],
): DeployTree {
  const tree = new DeployTree();
  for (const path of configPaths) {
    const bytes = files.get(path);
    if (bytes === undefined) continue;
    if (bytes.byteLength > MAX_CONFIG_BYTES) {
      tree.configFailure = configTooBig(path, bytes.byteLength);
      return tree;
    }
    tree.set(path, bytes);
  }
  const paths = [...files.keys()];
  for (const dir of new Set(dirsFor(tree).map(deployDirKey))) {
    const failure = takeDir(files, paths, dir, tree);
    if (failure !== null) tree.limitFailures.set(dir, failure);
  }
  return tree;
}

/** {@link readDir} for a tree already in memory: the same limits, the same reasons. */
function takeDir(
  files: ReadonlyMap<string, Uint8Array>,
  paths: readonly string[],
  dir: string,
  tree: DeployTree,
): string | null {
  const prefix = dir === "" ? "" : `${dir}/`;
  const leaves = paths.filter((path) => path.startsWith(prefix));
  if (leaves.length > MAX_FILES) return tooManyFiles(dir);
  const dirs = new Set<string>([prefix]);
  for (const path of leaves) {
    for (let at = path.indexOf("/", prefix.length); at !== -1; at = path.indexOf("/", at + 1)) {
      dirs.add(path.slice(0, at + 1));
    }
  }
  if (dirs.size > MAX_DIRS) return tooManyDirs(dir);

  let totalBytes = 0;
  let newBytes = 0;
  for (const path of leaves) {
    const size = (files.get(path) as Uint8Array).byteLength;
    if (size > MAX_FILE_BYTES) return fileTooBig(path.slice(prefix.length), size);
    totalBytes += size;
    if (totalBytes > MAX_TOTAL_BYTES) return DEPLOY_TOO_BIG;
    if (!tree.has(path)) newBytes += size;
    if (tree.bytesRead + newBytes > MAX_TREE_BYTES) return TREE_TOO_BIG;
  }
  tree.bytesRead += newBytes;
  for (const path of leaves) tree.set(path, files.get(path) as Uint8Array);
  return null;
}
