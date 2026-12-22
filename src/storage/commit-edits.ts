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
import { err, fromPromise, ok, type Result } from "../utils/result";
import { MAX_FILE_BYTES, type NodeFS } from "./git-ops";
import { readPathToken } from "./git-quoted-path";
import { applyHunks, HunkBudget, HunkError, parseHunks, quoteLine } from "./hunks";

export interface CommitEdits {
  /** Repo-relative paths of tracked files to remove. */
  delete?: readonly string[];
  /** Old path → new path, for tracked files. */
  rename?: Record<string, string>;
}

export interface IndexEntry {
  oid: string;
  mode: number;
}

/** What the index holds at, and around, a set of paths. */
export interface IndexLookup {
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
export async function lookUpIndex(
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

/**
 * Set the file modes a commit asks for (SI-110), after its deletes and
 * renames are staged and before `commitAndPush` writes and commits.
 *
 * A path the commit writes or patches is written into the working tree here
 * with the asked-for mode; `commitAndPush` then writes the same contents over
 * it, which keeps the mode, and stages it. Any other path must be a file in
 * the index (an untouched tracked file, or a rename target the edits just
 * staged), and its index entry is re-pointed at the same blob with the new
 * mode, so its bytes never pass through a string. Refused with nothing
 * changed: a mode for a path that is neither written nor a tracked file.
 */
export async function applyCommitModes(
  fs: NodeFS,
  dir: string,
  writes: Record<string, string>,
  modes: Record<string, string>,
  logger: Logger,
): Promise<Result<void, AppError>> {
  const paths = Object.keys(modes);
  if (paths.length === 0) return ok(undefined);

  const indexPaths = paths.filter((path) => !Object.hasOwn(writes, path));
  const lookup = await fromPromise(lookUpIndex(fs, dir, indexPaths));
  if (!lookup.success) {
    logger.error("Failed to read the index for file modes", lookup.error);
    return err(new ExternalServiceError("Git", "Failed to read the index", lookup.error));
  }
  for (const path of indexPaths) {
    if (!lookup.data.files.has(path)) {
      return invalid(
        `${path} is not a file in the workspace or in this commit, so it cannot be given a mode`,
      );
    }
  }

  const base = dir.endsWith("/") ? dir : `${dir}/`;
  for (const path of paths) {
    const mode = Number.parseInt(modes[path] as string, 8);
    const contents = writes[path];
    if (contents !== undefined) {
      try {
        await fs.promises.writeFile(`${base}${path}`, contents, { mode: mode & 0o777 });
      } catch (error) {
        logger.error(
          "Failed to set a file mode in the working tree",
          error instanceof Error ? error : undefined,
          {
            path,
          },
        );
        return err(new AppError(`Failed to set the mode of ${path}`, "FS_ERROR", 500));
      }
      continue;
    }
    const entry = lookup.data.files.get(path) as IndexEntry;
    if (entry.mode === mode) continue;
    const staged = await fromPromise(
      git.updateIndex({ fs, dir, filepath: path, oid: entry.oid, mode }),
    );
    if (!staged.success) {
      logger.error("Failed to stage a file mode", staged.error, { path });
      return err(
        new ExternalServiceError("Git", `Failed to set the mode of ${path}`, staged.error),
      );
    }
  }
  return ok(undefined);
}

/**
 * The file name a patch header gives, without git's `a/` or `b/` prefix, or
 * null when the header names none (a bare hunk) or names `/dev/null`.
 */
function headerName(name: string | undefined): string | null {
  if (name === undefined || name === "") return null;
  // Quoted the way git quotes a path with unusual characters (spaces are
  // not among them, so a bare name runs to the tab before any timestamp).
  const bare = readPathToken(name, 0, "\t").path;
  if (bare === "/dev/null") return null;
  return bare.startsWith("a/") || bare.startsWith("b/") ? bare.slice(2) : bare;
}

/**
 * Apply a commit's patch entries to the tracked files they name, and return
 * each file's new full contents for `commitAndPush` to write (SI-110).
 *
 * Each entry is a unified diff for one existing text file, like one file's
 * section of `git diff`: its hunks are required, its `---`/`+++` headers are
 * optional and, when present, must name the same path. The base is the file
 * as the workspace has it now, read from the index. Refused, with nothing
 * changed: a path that is not a tracked file, a file that is not text, a
 * patch that is not one well-formed file diff, a patch whose context does not
 * match the file (no fuzz: a hunk may move to where its context is, as with
 * `git apply`, but never applies against lines it does not quote), and a
 * result over the per-file size cap.
 */
export async function applyCommitPatches(
  fs: NodeFS,
  dir: string,
  patches: Record<string, string>,
  logger: Logger,
): Promise<Result<Record<string, string>, AppError>> {
  const paths = Object.keys(patches);
  if (paths.length === 0) return ok({});

  const lookup = await fromPromise(lookUpIndex(fs, dir, paths));
  if (!lookup.success) {
    logger.error("Failed to read the index for patches", lookup.error);
    return err(new ExternalServiceError("Git", "Failed to read the index", lookup.error));
  }
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const results: Record<string, string> = {};
  const budget = new HunkBudget();
  for (const path of paths) {
    const entry = lookup.data.files.get(path);
    if (!entry) {
      return invalid(
        `${path} is not a file in the workspace, so it cannot be patched; send new files in files`,
      );
    }
    const blob = await fromPromise(git.readBlob({ fs, dir, oid: entry.oid }));
    if (!blob.success) {
      logger.error("Failed to read a file to patch", blob.error, { path });
      return err(new ExternalServiceError("Git", `Failed to read ${path}`, blob.error));
    }
    let base: string;
    try {
      if (blob.data.blob.includes(0)) throw new Error("NUL byte");
      base = decoder.decode(blob.data.blob);
    } catch {
      return invalid(`${path} is not a UTF-8 text file, so it cannot be patched`);
    }

    const patchText = patches[path] as string;
    let patched: string;
    try {
      patched = applyPatchEntry(path, base, patchText, budget);
    } catch (error) {
      if (error instanceof HunkError) return invalid(error.message);
      throw error;
    }
    if (new TextEncoder().encode(patched).byteLength > MAX_FILE_BYTES) {
      return invalid(`patching ${path} would make it larger than the ${MAX_FILE_BYTES}-byte limit`);
    }
    results[path] = patched;
  }
  return ok(results);
}

/**
 * Apply one `patch` entry (one file's section of a unified diff, headers
 * optional) to `base`. Throws a HunkError that names the hunk and line on any
 * problem (SI-138), in place of the diff library's bare parser messages.
 */
function applyPatchEntry(
  path: string,
  base: string,
  patchText: string,
  budget: HunkBudget,
): string {
  const lines = patchText.split("\n");
  // The empty string after the final newline is not a line of the patch.
  if (patchText.endsWith("\n")) lines.pop();
  let i = 0;
  // Optional headers before the first hunk, as `git diff` prints them.
  while (i < lines.length && !(lines[i] as string).startsWith("@@")) {
    const line = lines[i] as string;
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      let name: string | null;
      try {
        name = headerName(line.slice(4));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new HunkError(
          `the patch for ${path}, line ${i + 1}: its header's path cannot be read: ${reason}`,
        );
      }
      if (name !== null && name !== path) {
        throw new HunkError(`the patch for ${path} names another file (${name}) in its header`);
      }
    } else if (
      line !== "" &&
      !line.startsWith("diff --git ") &&
      !line.startsWith("Index: ") &&
      !/^=+$/.test(line) &&
      !line.startsWith("index ") &&
      !line.startsWith("old mode ") &&
      !line.startsWith("new mode ")
    ) {
      throw new HunkError(
        `the patch for ${path}, line ${i + 1}: expected a header or the first "@@" hunk header, but found ${quoteLine(line)}. It must hold hunks for exactly one file (one file's section of git diff)`,
      );
    }
    i++;
  }
  const { hunks, next } = parseHunks(path, lines, i);
  if (hunks.length === 0) {
    throw new HunkError(
      `the patch for ${path} has no hunks: it must hold hunks for exactly one file (one file's section of git diff)`,
    );
  }
  for (let k = next; k < lines.length; k++) {
    const line = lines[k] as string;
    if (line === "") continue;
    if (line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("Index: ")) {
      throw new HunkError(
        `the patch for ${path} must hold hunks for exactly one file; line ${k + 1} starts another file. Send one entry per file, or the whole diff as diff`,
      );
    }
    throw new HunkError(
      `the patch for ${path}, line ${k + 1}: unexpected ${quoteLine(line)} after the last hunk. Likely cause: a hunk with more lines than its header counts`,
    );
  }
  return applyHunks(path, base, hunks, budget);
}
