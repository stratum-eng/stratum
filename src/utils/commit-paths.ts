/**
 * Path rules for a workspace commit that writes, deletes and renames files
 * (SI-110).
 *
 * One pure function, called twice: by the commit route before it spends a
 * clone on the request, and by `applyCommitEdits` after the clone, so no
 * caller can skip it (defense in depth, the split S7 #130 set up for
 * traversal).
 *
 * What it refuses, and why:
 * - A path that escapes the repo (`..` segment, leading `/`): the same rule as
 *   `isTraversalPath`, now for delete and rename targets as well as writes.
 * - A path with a `.git` segment, in any case (`.git`, `.GIT`, `a/.git/b`):
 *   the commit runs in a clone, and `.git/` there is the clone's own metadata.
 *   A delete of `.git/HEAD` or a write to `.git/config` would edit the clone
 *   instead of the tree. Git itself rejects such paths in a tree for the same
 *   reason, and matches them case-insensitively.
 * - An empty path or one with an empty segment (`a//b`, trailing `/`): it
 *   names no file.
 * - A file written where another written file needs a directory (`d` and
 *   `d/x` in one commit).
 * - A path named twice: written and deleted, deleted twice, patched and
 *   written, deleted or renamed, renamed from or to a path that is also
 *   written or deleted, two renames to one target, or a rename whose target
 *   is another rename's source. Each of these has an order-dependent
 *   meaning, and a commit API that picks one silently is the drift SI-57
 *   was about. Refusing costs the caller one retry with a clear message;
 *   guessing costs a wrong tree.
 * - A mode that is not a regular or executable file mode, or one for a path
 *   the commit deletes or renames away.
 *
 * Whether a delete or rename source exists, and whether a rename target is
 * free, needs the tree, so `applyCommitEdits` checks those after the clone.
 */
import { isTraversalPath } from "./validation";

export interface CommitPathInput {
  files: Record<string, string>;
  delete: readonly string[];
  /** Old path → new path. */
  rename: Record<string, string>;
  /** Path → unified diff to apply to that tracked file. */
  patch?: Record<string, string>;
  /** Path → file mode the commit leaves it with ("100644" or "100755"). */
  mode?: Record<string, string>;
}

/** The two file modes a commit can set: a regular file and an executable one. */
export const COMMIT_FILE_MODES = ["100644", "100755"] as const;

/** Whether a value is an array whose every entry is a string. */
export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** Whether a repo-relative path names the clone's `.git` directory or anything in it. */
export function isGitDirPath(path: string): boolean {
  return path.split("/").some((segment) => segment.toLowerCase() === ".git");
}

/** Why one path is unusable, or null when it is fine. */
export function pathProblem(path: string, role: string): string | null {
  if (isTraversalPath(path)) {
    return `${role} path ${JSON.stringify(path)} must be repo-relative (no '..' segment or leading '/')`;
  }
  if (path.length === 0 || path.split("/").some((segment) => segment.length === 0)) {
    return `${role} path ${JSON.stringify(path)} is empty or has an empty segment`;
  }
  if (isGitDirPath(path)) {
    return `${role} path ${JSON.stringify(path)} is inside .git, which a commit cannot change`;
  }
  return null;
}

/**
 * The first problem with a commit's paths, as a message a caller (often a
 * model) can act on, or null when the paths are consistent.
 */
export function commitPathProblem(input: CommitPathInput): string | null {
  const written = new Set(Object.keys(input.files));
  for (const path of written) {
    const problem = pathProblem(path, "file");
    if (problem) return problem;
  }

  const deleted = new Set<string>();
  for (const path of input.delete) {
    const problem = pathProblem(path, "delete");
    if (problem) return problem;
    if (deleted.has(path)) return `${JSON.stringify(path)} is listed in delete twice`;
    if (written.has(path)) {
      return `${JSON.stringify(path)} is both written in files and listed in delete; send one`;
    }
    deleted.add(path);
  }

  const sources = new Set(Object.keys(input.rename));
  const targets = new Set<string>();
  for (const [from, to] of Object.entries(input.rename)) {
    const fromProblem = pathProblem(from, "rename source");
    if (fromProblem) return fromProblem;
    const toProblem = pathProblem(to, "rename target");
    if (toProblem) return toProblem;
    if (from === to) return `rename of ${JSON.stringify(from)} names the same path on both sides`;
    for (const path of [from, to]) {
      if (written.has(path)) {
        return `${JSON.stringify(path)} is both renamed and written in files; rename it, then write the new path in a second commit`;
      }
      if (deleted.has(path)) {
        return `${JSON.stringify(path)} is both renamed and listed in delete; send one`;
      }
    }
    if (targets.has(to)) return `two renames name the same target ${JSON.stringify(to)}`;
    if (sources.has(to)) {
      return `rename target ${JSON.stringify(to)} is also renamed away in the same commit; chained and swapped renames are not supported, split them across commits`;
    }
    targets.add(to);
  }

  for (const path of Object.keys(input.patch ?? {})) {
    const problem = pathProblem(path, "patch");
    if (problem) return problem;
    if (written.has(path)) {
      return `${JSON.stringify(path)} is both written in files and patched; send one`;
    }
    if (deleted.has(path)) {
      return `${JSON.stringify(path)} is both patched and listed in delete; send one`;
    }
    if (sources.has(path) || targets.has(path)) {
      return `${JSON.stringify(path)} is both patched and renamed; rename it, then patch the new path in a second commit`;
    }
  }

  // A mode applies to a file the commit leaves in the tree: written, patched,
  // a rename target or an untouched tracked file. A path the commit removes
  // has no mode to set.
  for (const [path, mode] of Object.entries(input.mode ?? {})) {
    const problem = pathProblem(path, "mode");
    if (problem) return problem;
    if (!(COMMIT_FILE_MODES as readonly string[]).includes(mode)) {
      return `mode for ${JSON.stringify(path)} must be "100644" or "100755"`;
    }
    if (deleted.has(path)) {
      return `${JSON.stringify(path)} is both listed in delete and given a mode; send one`;
    }
    if (sources.has(path)) {
      return `${JSON.stringify(path)} is renamed away and given a mode; give the mode to its new path`;
    }
  }

  // A path the commit creates cannot also be a directory of another path it
  // creates (`d` and `d/x`): git cannot hold both, and which one won would
  // depend on the order the writes ran in.
  const created = new Set([...written, ...targets]);
  for (const path of created) {
    const segments = path.split("/");
    for (let depth = 1; depth < segments.length; depth++) {
      const parent = segments.slice(0, depth).join("/");
      if (created.has(parent)) {
        return `${JSON.stringify(parent)} is written as a file and also used as a directory by ${JSON.stringify(path)}`;
      }
    }
  }
  return null;
}
