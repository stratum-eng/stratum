/**
 * Deletes and renames for a workspace commit (SI-110).
 *
 * The commit route clones the workspace, calls `applyCommitEdits` to stage
 * the deletes and renames in the clone's index, then hands the writes to
 * `commitAndPush`, which commits whatever the index holds. So all three kinds
 * of change land in one commit.
 *
 * The work is on the index, which the commit is built from. A rename
 * re-points the index entry at the same blob and mode, so the bytes (binary
 * included) and the executable bit carry over without passing through a
 * string. The working tree follows only so that a write in the same commit
 * can reuse a path a delete or rename just freed.
 */
import git from "isomorphic-git";
import { commitPathProblem } from "../utils/commit-paths";
import { AppError, ExternalServiceError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, fromPromise, ok } from "../utils/result";
import type { NodeFS } from "./git-ops";

export interface CommitEdits {
  /** Repo-relative paths of tracked files to remove. */
  delete?: readonly string[];
  /** Old path → new path, for tracked files. */
  rename?: Record<string, string>;
}

interface IndexEntry {
  oid: string;
  mode: number;
}

/** What the index holds at, and around, a set of paths. */
interface IndexLookup {
  /** The tracked files among the paths, with their blob id and mode. */
  files: Map<string, IndexEntry>;
  /**
   * Paths that cannot become a file: a directory is tracked at the path, or a
   * file is tracked at one of its parent directories.
   */
  blocked: Set<string>;
}

/**
 * Look up a set of paths in the index. The walk only descends into
 * directories on the way to one of the paths, so its cost follows the number
 * of paths, not the size of the repo.
 */
async function lookUpIndex(
  fs: NodeFS,
  dir: string,
  paths: readonly string[],
): Promise<IndexLookup> {
  const wanted = new Set(paths);
  const files = new Map<string, IndexEntry>();
  const blocked = new Set<string>();
  const under = (prefix: string) => [...wanted].filter((path) => path.startsWith(`${prefix}/`));
  await git.walk({
    fs,
    dir,
    trees: [git.STAGE()],
    map: async (filepath, [entry]) => {
      if (filepath === ".") return true;
      if (!entry) return null;
      const type = await entry.type();
      if (type === "tree") {
        if (wanted.has(filepath)) blocked.add(filepath);
        return under(filepath).length > 0 ? true : null;
      }
      // A tracked file at a parent of a wanted path: that path cannot be a file.
      for (const path of under(filepath)) blocked.add(path);
      if (wanted.has(filepath)) {
        files.set(filepath, { oid: await entry.oid(), mode: await entry.mode() });
      }
      return null;
    },
  });
  return { files, blocked };
}

/**
 * Remove a file from a clone's working tree, then any parent directories it
 * leaves empty, so a later write in the same commit can put a file where the
 * directory was. Best-effort: the commit itself is built from the index.
 */
async function removeFromWorkingTree(fs: NodeFS, base: string, path: string): Promise<void> {
  try {
    await fs.promises.unlink(`${base}${path}`);
  } catch {
    return;
  }
  const segments = path.split("/");
  for (let depth = segments.length - 1; depth > 0; depth--) {
    const parent = `${base}${segments.slice(0, depth).join("/")}`;
    try {
      const left = await fs.promises.readdir(parent);
      if (left.length > 0) return;
      await fs.promises.rmdir(parent);
    } catch {
      return;
    }
  }
}

function invalid(message: string): Result<never, AppError> {
  return err(new AppError(message, "INVALID_INPUT", 422));
}

/**
 * Stage a commit's deletes and renames in a clone's index. `files` is the
 * same commit's write map, needed only to check that no path is named twice.
 *
 * Refuses, before changing anything: an inconsistent set of paths (the rules
 * in `commitPathProblem`, run again here so no caller can skip them), a delete
 * or rename source that is not a tracked file, and a rename target that is
 * already tracked or clashes with a tracked directory or file.
 */
export async function applyCommitEdits(
  fs: NodeFS,
  dir: string,
  files: Record<string, string>,
  edits: CommitEdits,
  logger: Logger,
): Promise<Result<void, AppError>> {
  const deletes = edits.delete ?? [];
  const renames = edits.rename ?? {};
  const pathProblem = commitPathProblem({ files, delete: deletes, rename: renames });
  if (pathProblem) return invalid(pathProblem);

  const renameSources = Object.keys(renames);
  const renameTargets = Object.values(renames);
  if (deletes.length === 0 && renameSources.length === 0) return ok(undefined);

  const lookup = await fromPromise(
    lookUpIndex(fs, dir, [...deletes, ...renameSources, ...renameTargets]),
  );
  if (!lookup.success) {
    logger.error("Failed to read the index for deletes and renames", lookup.error);
    return err(new ExternalServiceError("Git", "Failed to read the index", lookup.error));
  }
  const { files: tracked, blocked } = lookup.data;
  for (const path of [...deletes, ...renameSources]) {
    if (!tracked.has(path)) {
      return invalid(`${path} is not a file in the workspace, so it cannot be deleted or renamed`);
    }
  }
  for (const to of renameTargets) {
    if (tracked.has(to) || blocked.has(to)) {
      return invalid(
        `rename target ${to} already exists in the workspace, or clashes with a directory or file there; delete it first or pick another name`,
      );
    }
  }

  const base = dir.endsWith("/") ? dir : `${dir}/`;
  for (const [from, to] of Object.entries(renames)) {
    const entry = tracked.get(from) as IndexEntry;
    const moved = await fromPromise(
      git.updateIndex({ fs, dir, filepath: to, oid: entry.oid, mode: entry.mode, add: true }),
    );
    if (!moved.success) {
      logger.error("Failed to stage rename target", moved.error, { path: to });
      return err(new ExternalServiceError("Git", `Failed to rename ${from} to ${to}`, moved.error));
    }
    const removed = await fromPromise(git.remove({ fs, dir, filepath: from }));
    if (!removed.success) {
      logger.error("Failed to unstage rename source", removed.error, { path: from });
      return err(
        new ExternalServiceError("Git", `Failed to rename ${from} to ${to}`, removed.error),
      );
    }
    await removeFromWorkingTree(fs, base, from);
  }
  for (const path of deletes) {
    const removed = await fromPromise(git.remove({ fs, dir, filepath: path }));
    if (!removed.success) {
      logger.error("Failed to stage deletion", removed.error, { path });
      return err(new ExternalServiceError("Git", `Failed to delete ${path}`, removed.error));
    }
    await removeFromWorkingTree(fs, base, path);
  }
  return ok(undefined);
}
