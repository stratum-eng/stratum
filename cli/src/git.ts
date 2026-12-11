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
  /** Path → "100644" or "100755", for a file whose staged mode the commit must set. */
  mode: Record<string, string>;
}

const REGULAR_MODES = new Set(["100644", "100755"]);

/**
 * The mode a commit has to set for a path git reports as going from `src` to
 * `dst`, or null when the commit's defaults already give it: a new file is
 * not executable, and an existing one keeps its mode. Only regular and
 * executable files have a mode the commit API can set.
 */
function modeToSet(src: string, dst: string): string | null {
  if (!REGULAR_MODES.has(dst)) return null;
  if (src === "000000") return dst === "100755" ? dst : null;
  return dst === src ? null : dst;
}

/**
 * Read `git diff --cached --raw -z -M` output into the kinds of change the
 * commit API takes (SI-110).
 *
 * Each entry is `:<src mode> <dst mode> <src oid> <dst oid> <status>`, then
 * the path, or the source and destination paths for a rename or copy. `-z`
 * keeps paths with spaces, tabs or quotes intact. A rename with changed
 * contents (similarity under 100) becomes a delete of the old path and a write
 * of the new one: the commit API refuses a path that is both renamed and
 * written, and a write already carries the new bytes. A copy writes the new
 * path. A mode change, on its own or with a rename or an edit, is sent as
 * `mode` so the executable bit lands too. An unmerged path is an error, since
 * there is no single staged version to send.
 */
export function parseStagedRaw(output: string): StagedChanges {
  const fields = output.split("\0");
  const changes: StagedChanges = { write: [], delete: [], rename: {}, mode: {} };
  let i = 0;
  while (i < fields.length) {
    const header = fields[i++];
    if (!header) continue;
    const parts = header.replace(/^:/, "").split(" ");
    const [src, dst, , , status] = parts;
    if (parts.length !== 5 || !src || !dst || !status) {
      throw new Error(`unexpected git diff output '${header}'`);
    }
    const kind = status[0];
    if (kind === "R" || kind === "C") {
      const from = fields[i++];
      const to = fields[i++];
      if (from === undefined || to === undefined) {
        throw new Error(`unexpected git diff output after '${status}'`);
      }
      if (kind === "C") {
        changes.write.push(to);
        const mode = modeToSet("000000", dst);
        if (mode) changes.mode[to] = mode;
        continue;
      }
      if (status === "R100") {
        changes.rename[from] = to;
      } else {
        changes.delete.push(from);
        changes.write.push(to);
      }
      const mode = modeToSet(src, dst);
      if (mode) changes.mode[to] = mode;
      continue;
    }
    const path = fields[i++];
    if (path === undefined) throw new Error(`unexpected git diff output after '${status}'`);
    if (kind === "D") {
      changes.delete.push(path);
    } else if (kind === "A" || kind === "M" || kind === "T") {
      changes.write.push(path);
      const mode = modeToSet(src, dst);
      if (mode) changes.mode[path] = mode;
    } else if (kind === "U") {
      throw new Error(`${path} has an unresolved merge conflict`);
    } else {
      throw new Error(`unsupported staged change '${status}' for ${path}`);
    }
  }
  return changes;
}

/** The staged changes in the local git repository, by kind. */
export function getStagedChanges(): StagedChanges {
  const output = execFileSync("git", ["diff", "--cached", "--raw", "-z", "-M"], {
    encoding: "utf-8",
  });
  return parseStagedRaw(output);
}
