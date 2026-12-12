/**
 * What a workspace commit actually changed, read back from the commit itself
 * (SI-110).
 *
 * The commit route answers with this so a caller can check the result against
 * what it meant to send without fetching the workspace again: every path whose
 * blob or mode differs from the commit's parent, with the blob's id, size and
 * mode, and the new tree's id. An agent can compare a blob id with
 * `git hash-object <file>` and the tree id with `git rev-parse HEAD^{tree}`,
 * which catches a write that drifted on the way (SI-57) as well as one that
 * never landed.
 *
 * The walk compares the two trees and descends only into directories whose
 * tree ids differ, so its cost follows the size of the change, not the repo.
 *
 * A path the caller asked to write can come back unchanged, because the
 * workspace already held those exact bytes (a commit sent twice, say). Such a
 * path is listed as "unchanged" with the blob it holds, so the caller can tell
 * it apart from a write that went missing.
 */
import git, { TREE } from "isomorphic-git";
import { ExternalServiceError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, fromPromise, ok } from "../utils/result";
import type { NodeFS } from "./git-ops";

/** One path the commit changed. */
export interface LandedPath {
  path: string;
  change: "added" | "modified" | "deleted" | "unchanged";
  /** The blob id the path holds after the commit; absent for a deletion. */
  oid?: string;
  /** Its size in bytes; absent for a deletion and for a submodule (gitlink). */
  size?: number;
  /** Its mode after the commit ("100644", "100755", "120000", or "160000" for a submodule); absent for a deletion. */
  mode?: string;
}

export interface CommitLanded {
  /** The commit's tree id, to compare with `git rev-parse HEAD^{tree}`. */
  tree: string;
  /** Every changed path, sorted by path. */
  paths: LandedPath[];
}

type Side = { type: string; oid: string; mode: number } | null;

const toMode = (mode: number) => mode.toString(8).padStart(6, "0");

/**
 * Read back what `commit` changed relative to its first parent, or relative to
 * `against` when given. A commit with no parent counts every path as added.
 * Each path in `requested` that the commit left as it was, and that holds a
 * file, is listed as "unchanged".
 *
 * `against` is for a head that did not grow by one commit: a workspace update
 * that fast-forwarded (SI-132) moves the head past several commits at once,
 * and what the caller wants is everything between the old head and the new.
 */
export async function commitLanded(
  fs: NodeFS,
  dir: string,
  commit: string,
  logger: Logger,
  requested: readonly string[] = [],
  against?: string,
): Promise<Result<CommitLanded, ExternalServiceError>> {
  const read = await fromPromise(
    (async () => {
      const { commit: object } = await git.readCommit({ fs, dir, oid: commit });
      const parent = against ?? object.parent[0];
      const paths: LandedPath[] = [];
      const blobs: LandedPath[] = [];
      await git.walk({
        fs,
        dir,
        trees: parent ? [TREE({ ref: parent }), TREE({ ref: commit })] : [TREE({ ref: commit })],
        map: async (filepath, entries) => {
          const [before, after] = parent ? entries : [null, entries[0]];
          const side = async (entry: typeof before): Promise<Side> =>
            entry
              ? { type: await entry.type(), oid: await entry.oid(), mode: await entry.mode() }
              : null;
          const a = await side(before ?? null);
          const b = await side(after ?? null);
          if (filepath === ".") return true;
          // The same id is the same contents all the way down: nothing changed.
          if (a && b && a.oid === b.oid && a.mode === b.mode) return null;
          // Anything but a directory is a path entry: a blob, or a submodule
          // (gitlink, type "commit"), whose id names a commit elsewhere.
          const aFile = a !== null && a.type !== "tree";
          const bFile = b !== null && b.type !== "tree";
          if (bFile && b) {
            const entry: LandedPath = {
              path: filepath,
              change: aFile ? "modified" : "added",
              oid: b.oid,
              mode: toMode(b.mode),
            };
            paths.push(entry);
            if (b.type === "blob") blobs.push(entry);
          } else if (aFile) {
            paths.push({ path: filepath, change: "deleted" });
          }
          // Descend where either side is a directory: a file that became a
          // directory, or the other way round, changes every path below it.
          return a?.type === "tree" || b?.type === "tree" ? true : null;
        },
      });
      const listed = new Set(paths.map((entry) => entry.path));
      for (const path of new Set(requested)) {
        if (listed.has(path)) continue;
        const slash = path.lastIndexOf("/");
        const parentDir = slash === -1 ? "" : path.slice(0, slash);
        const name = path.slice(slash + 1);
        // A missing directory means the path is missing, which the caller
        // should see; any other read failure fails the whole read-back.
        const tree = await git
          .readTree({ fs, dir, oid: commit, ...(parentDir ? { filepath: parentDir } : {}) })
          .catch((error: unknown) => {
            if (error instanceof git.Errors.NotFoundError) return null;
            throw error;
          });
        const found = tree?.tree.find((item) => item.path === name && item.type === "blob");
        if (!found) continue;
        const entry: LandedPath = { path, change: "unchanged", oid: found.oid, mode: found.mode };
        paths.push(entry);
        blobs.push(entry);
      }
      for (const entry of blobs) {
        const { blob } = await git.readBlob({ fs, dir, oid: entry.oid as string });
        entry.size = blob.byteLength;
      }
      paths.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
      return { tree: object.tree, paths };
    })(),
  );
  if (!read.success) {
    logger.error("Failed to read back what a commit changed", read.error, { commit });
    return err(new ExternalServiceError("Git", "Failed to read the commit back", read.error));
  }
  return ok(read.data);
}
