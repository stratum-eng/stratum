import { execFileSync } from "node:child_process";

/** Staged content of a file (the index version, not the working tree). */
export function getStagedContent(path: string): string {
  return execFileSync("git", ["show", `:${path}`], { encoding: "utf-8" });
}

/** What a set of staged changes asks a workspace commit to do. */
export interface StagedChanges {
  /** Paths whose staged contents are written. */
  write: string[];
  /** Paths staged for deletion. */
  delete: string[];
  /** Old path → new path, for renames staged with unchanged contents. */
  rename: Record<string, string>;
}

/**
 * Read `git diff --cached --name-status -z -M` output into the three kinds of
 * change the commit API takes (SI-110).
 *
 * `-z` keeps paths with spaces, tabs or quotes intact. A rename with changed
 * contents (similarity under 100) becomes a delete of the old path and a write
 * of the new one: the commit API refuses a path that is both renamed and
 * written, and a write already carries the new bytes. A copy writes the new
 * path. An unmerged path is an error, since there is no single staged version
 * to send.
 */
export function parseStagedNameStatus(output: string): StagedChanges {
  const fields = output.split("\0");
  const changes: StagedChanges = { write: [], delete: [], rename: {} };
  let i = 0;
  while (i < fields.length) {
    const status = fields[i++];
    if (!status) continue;
    const kind = status[0];
    if (kind === "R" || kind === "C") {
      const from = fields[i++];
      const to = fields[i++];
      if (from === undefined || to === undefined) {
        throw new Error(`unexpected git diff output after '${status}'`);
      }
      if (kind === "C") {
        changes.write.push(to);
      } else if (status === "R100") {
        changes.rename[from] = to;
      } else {
        changes.delete.push(from);
        changes.write.push(to);
      }
      continue;
    }
    const path = fields[i++];
    if (path === undefined) throw new Error(`unexpected git diff output after '${status}'`);
    if (kind === "D") changes.delete.push(path);
    else if (kind === "A" || kind === "M" || kind === "T") changes.write.push(path);
    else if (kind === "U") throw new Error(`${path} has an unresolved merge conflict`);
    else throw new Error(`unsupported staged change '${status}' for ${path}`);
  }
  return changes;
}

/** The staged changes in the local git repository, by kind. */
export function getStagedChanges(): StagedChanges {
  const output = execFileSync("git", ["diff", "--cached", "--name-status", "-z", "-M"], {
    encoding: "utf-8",
  });
  return parseStagedNameStatus(output);
}
