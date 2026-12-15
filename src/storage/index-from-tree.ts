/**
 * Write a clone's index from a commit's tree, without checking files out
 * (SI-45).
 *
 * A commit sent as a diff is applied to the index alone: it looks paths up,
 * removes them and points them at new blobs, and the commit is built from
 * what the index then holds. None of that reads the working tree. Checking
 * the whole workspace out only to get an index held every file's contents in
 * the isolate a second time, beside the packed objects. So the route clones
 * with `noCheckout` and writes the index here instead: one entry per file in
 * the tree, with its blob id and mode, and zeroed file stats, since there is
 * no working tree for them to describe.
 *
 * The file is git's index, version 2: the `DIRC` header and entry count, the
 * entries sorted by path bytes, each padded with NULs to a multiple of 8
 * bytes, and the SHA-1 of everything before it as the trailer.
 */
import git from "isomorphic-git";
import type { NodeFS } from "./git-ops";

/** One file of a tree: its path, blob (or submodule commit) id and mode. */
export interface TreeFile {
  path: string;
  oid: string;
  mode: number;
}

/** Every file in the tree of `ref`, the same set an index checked out from it holds. */
export async function treeFiles(fs: NodeFS, dir: string, ref: string): Promise<TreeFile[]> {
  const files: TreeFile[] = [];
  await git.walk({
    fs,
    dir,
    trees: [git.TREE({ ref })],
    map: async (filepath, [entry]) => {
      if (filepath === ".") return true;
      if (!entry) return null;
      const type = await entry.type();
      if (type === "tree") return true;
      // A blob (file or symlink) or a gitlink (a submodule, type "commit").
      files.push({ path: filepath, oid: await entry.oid(), mode: await entry.mode() });
      return null;
    },
  });
  return files;
}

const ENTRY_FIXED_BYTES = 62;
const NAME_MASK = 0xfff;

/** Git orders index entries by the bytes of their path. */
function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/** The bytes of a version 2 index holding `files`, at stage 0, with zeroed stats. */
export async function encodeIndex(files: readonly TreeFile[]): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const entries = files
    .map((file) => ({ ...file, name: encoder.encode(file.path) }))
    .sort((a, b) => compareBytes(a.name, b.name));
  let size = 12;
  for (const entry of entries) {
    // 1 to 8 NULs after the name, so each entry ends on a multiple of 8.
    size += Math.floor((ENTRY_FIXED_BYTES + entry.name.length + 8) / 8) * 8;
  }
  const bytes = new Uint8Array(size + 20);
  const view = new DataView(bytes.buffer);
  bytes.set(encoder.encode("DIRC"), 0);
  view.setUint32(4, 2);
  view.setUint32(8, entries.length);
  let at = 12;
  for (const entry of entries) {
    if (!/^[0-9a-f]{40}$/.test(entry.oid)) {
      throw new Error(`not a SHA-1 object id for ${entry.path}: ${entry.oid}`);
    }
    // ctime, mtime, dev, ino: zero. Then mode, uid and gid (zero) and size (zero).
    view.setUint32(at + 24, entry.mode);
    for (let i = 0; i < 20; i++) {
      bytes[at + 40 + i] = Number.parseInt(entry.oid.slice(i * 2, i * 2 + 2), 16);
    }
    // Flags: stage 0, no assume-valid, the name's length capped at 0xFFF.
    view.setUint16(at + 60, Math.min(entry.name.length, NAME_MASK));
    bytes.set(entry.name, at + ENTRY_FIXED_BYTES);
    at += Math.floor((ENTRY_FIXED_BYTES + entry.name.length + 8) / 8) * 8;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes.subarray(0, size)));
  bytes.set(digest, size);
  return bytes;
}

/**
 * Write the clone's index from the tree of `ref` (by default HEAD), as a
 * checkout would leave it, without writing any file. Answers how many
 * entries it holds.
 */
export async function writeIndexFromTree(fs: NodeFS, dir: string, ref = "HEAD"): Promise<number> {
  const files = await treeFiles(fs, dir, ref);
  const index = await encodeIndex(files);
  await fs.promises.writeFile(`${dir.replace(/\/$/, "")}/.git/index`, index);
  return files.length;
}
