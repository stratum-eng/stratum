/**
 * Land a git bundle on a workspace branch, fast-forward only (SI-138 part 2).
 *
 * A bundle (`git bundle create x.bundle <workspace head>..HEAD`) carries an
 * agent's own commits, so history is kept and binary-heavy changes travel as
 * git packs them. It is checked before anything changes:
 * - the header is read strictly (v2 or v3, SHA-1 only, no partial bundles);
 * - the pack is walked object by object with every object's inflated size
 *   capped, and its checksum verified, before git reads it;
 * - every prerequisite must already be in the workspace, and the tip must
 *   descend from the workspace head;
 * - every new tree is checked: names follow the same path rules as a commit
 *   (no `.git` in any spelling, no `..`), and new symlinks and submodules are
 *   refused, so nothing writes outside the repository.
 * Refs in the bundle other than the one landed are ignored.
 */

import git from "isomorphic-git";
import { Inflate } from "pako";
import { pathProblem } from "../utils/commit-paths";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, fromPromise, ok, type Result } from "../utils/result";
import { MAX_FILE_BYTES, type NodeFS } from "./git-ops";

/** The most a bundle's objects may hold once inflated, all together. */
export const MAX_BUNDLE_OBJECT_BYTES = 32 * 1024 * 1024;
/** The most objects one bundle's pack may hold. */
export const MAX_BUNDLE_OBJECTS = 50_000;
/** The most new commits one bundle may land. */
export const MAX_BUNDLE_COMMITS = 1_000;
/** The most paths one bundle may change, as for any commit. */
export const MAX_BUNDLE_PATHS = 2_000;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_TREE_DEPTH = 64;

export interface BundleRef {
  name: string;
  oid: string;
}

export interface ParsedBundle {
  prerequisites: string[];
  refs: BundleRef[];
  pack: Uint8Array;
}

export interface BundleSummary {
  ref: string;
  /** The workspace head the bundle landed on. */
  head: string;
  tip: string;
  commits: number;
  changed: string[];
}

function invalid(message: string): Result<never, AppError> {
  return err(new AppError(message, "INVALID_INPUT", 422));
}

class BundleError extends Error {}

const OID = /^[0-9a-f]{40}$/;

/**
 * Read a bundle's header and find its pack. Throws a BundleError naming what
 * is wrong.
 */
export function parseBundle(bytes: Uint8Array): ParsedBundle {
  const limit = Math.min(bytes.length, MAX_HEADER_BYTES);
  let end = -1;
  for (let i = 0; i + 1 < limit; i++) {
    if (bytes[i] === 0x0a && bytes[i + 1] === 0x0a) {
      end = i;
      break;
    }
  }
  if (end < 0) {
    throw new BundleError("this is not a git bundle: no end to its header was found");
  }
  const lines = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true })
    .decode(bytes.subarray(0, end))
    .split("\n");
  const signature = lines.shift();
  if (signature !== "# v2 git bundle" && signature !== "# v3 git bundle") {
    throw new BundleError(
      `this is not a git bundle: it starts ${JSON.stringify((signature ?? "").slice(0, 40))}, not "# v2 git bundle" or "# v3 git bundle"`,
    );
  }
  const prerequisites: string[] = [];
  const refs: BundleRef[] = [];
  for (const line of lines) {
    if (line.startsWith("@")) {
      if (signature !== "# v3 git bundle") throw new BundleError("a v2 bundle has no capabilities");
      if (line === "@object-format=sha1") continue;
      throw new BundleError(
        `the bundle needs ${JSON.stringify(line.slice(1))}, which this server does not take (SHA-1 bundles without filters only)`,
      );
    }
    if (line.startsWith("-")) {
      const oid = line.slice(1, 41);
      if (!OID.test(oid) || (line.length > 41 && line[41] !== " ")) {
        throw new BundleError(
          `a prerequisite line is malformed: ${JSON.stringify(line.slice(0, 60))}`,
        );
      }
      prerequisites.push(oid);
      continue;
    }
    const oid = line.slice(0, 40);
    const name = line.slice(41);
    if (
      !OID.test(oid) ||
      line[40] !== " " ||
      !name ||
      name.length > 255 ||
      hasControlOrSpace(name)
    ) {
      throw new BundleError(`a ref line is malformed: ${JSON.stringify(line.slice(0, 80))}`);
    }
    refs.push({ name, oid });
  }
  if (refs.length === 0) throw new BundleError("the bundle names no ref to land");
  return { prerequisites, refs, pack: bytes.subarray(end + 2) };
}

function readUint32(bytes: Uint8Array, at: number): number {
  return (
    (bytes[at] as number) * 0x1000000 +
    (((bytes[at + 1] as number) << 16) |
      ((bytes[at + 2] as number) << 8) |
      (bytes[at + 3] as number))
  );
}

/** Inflate one zlib stream at `offset`, refusing more than `limit` bytes out. */
function inflateAt(
  pack: Uint8Array,
  offset: number,
  stop: number,
  limit: number,
  keep: number,
): { consumed: number; size: number; head: Uint8Array } {
  const inflater = new Inflate({ chunkSize: 16 * 1024 });
  let size = 0;
  const head = new Uint8Array(keep);
  let kept = 0;
  inflater.onData = (chunk: Uint8Array) => {
    if (kept < keep) {
      const take = Math.min(keep - kept, chunk.length);
      head.set(chunk.subarray(0, take), kept);
      kept += take;
    }
    size += chunk.length;
    if (size > limit) {
      throw new BundleError(
        `an object at byte ${offset} of the pack inflates past its declared size`,
      );
    }
  };
  inflater.onEnd = () => {};
  const input = pack.subarray(offset, stop);
  inflater.push(input, false);
  if (inflater.err) {
    throw new BundleError(`the object at byte ${offset} of the pack is corrupt (${inflater.msg})`);
  }
  if (!inflater.ended) throw new BundleError(`the pack ends inside the object at byte ${offset}`);
  return { consumed: input.length - inflater.strm.avail_in, size, head: head.subarray(0, kept) };
}

function readDeltaVarint(bytes: Uint8Array, at: number): { value: number; next: number } {
  let value = 0;
  let scale = 1;
  let i = at;
  while (true) {
    if (i >= bytes.length) throw new BundleError("a delta's header is truncated");
    const byte = bytes[i++] as number;
    value += (byte & 0x7f) * scale;
    if (value > MAX_FILE_BYTES * 4)
      throw new BundleError("a delta declares an object that is too large");
    if ((byte & 0x80) === 0) return { value, next: i };
    scale *= 128;
  }
}

/**
 * Walk the pack before git reads it: object count, every object's inflated
 * size against the per-file cap and the bundle total, and the pack checksum.
 * Throws a BundleError naming what is wrong.
 */
export async function scanPack(pack: Uint8Array): Promise<{ objects: number; checksum: string }> {
  if (pack.length < 32) throw new BundleError("the bundle's pack is truncated");
  if (pack[0] !== 0x50 || pack[1] !== 0x41 || pack[2] !== 0x43 || pack[3] !== 0x4b) {
    throw new BundleError("the bundle's pack does not start with PACK");
  }
  const version = readUint32(pack, 4);
  if (version !== 2 && version !== 3) {
    throw new BundleError(`the pack is version ${version}; only versions 2 and 3 are read`);
  }
  const count = readUint32(pack, 8);
  if (count > MAX_BUNDLE_OBJECTS) {
    throw new BundleError(`the pack holds ${count} objects, over the ${MAX_BUNDLE_OBJECTS} limit`);
  }
  const stop = pack.length - 20;
  const starts = new Set<number>();
  let at = 12;
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (at >= stop) throw new BundleError(`the pack ends after ${n} of its ${count} objects`);
    const start = at;
    starts.add(start);
    let byte = pack[at++] as number;
    if (at > stop) throw new BundleError(`the pack ends after ${n} of its ${count} objects`);
    const type = (byte >> 4) & 7;
    let size = byte & 0x0f;
    let scale = 16;
    while (byte & 0x80) {
      if (at >= stop) throw new BundleError(`the object at byte ${start} of the pack is truncated`);
      byte = pack[at++] as number;
      size += (byte & 0x7f) * scale;
      scale *= 128;
      if (size > MAX_FILE_BYTES * 4) {
        throw new BundleError(`the object at byte ${start} of the pack is too large`);
      }
    }
    if (type === 6) {
      if (at >= stop) throw new BundleError(`the object at byte ${start} of the pack is truncated`);
      byte = pack[at++] as number;
      let back = byte & 0x7f;
      while (byte & 0x80) {
        if (at >= stop)
          throw new BundleError(`the object at byte ${start} of the pack is truncated`);
        byte = pack[at++] as number;
        back = (back + 1) * 128 + (byte & 0x7f);
      }
      const base = start - back;
      if (back <= 0 || !starts.has(base)) {
        throw new BundleError(
          `the delta at byte ${start} of the pack points at no object before it`,
        );
      }
    } else if (type === 7) {
      at += 20;
    } else if (type < 1 || type > 4) {
      throw new BundleError(`the object at byte ${start} of the pack has an unknown type ${type}`);
    }
    const isDelta = type === 6 || type === 7;
    if (size > (isDelta ? MAX_FILE_BYTES * 4 : MAX_FILE_BYTES)) {
      throw new BundleError(
        isDelta
          ? `a delta in the pack is ${size} bytes, far over what a ${MAX_FILE_BYTES}-byte file needs`
          : `an object in the pack is ${size} bytes, over the ${MAX_FILE_BYTES}-byte per-file limit`,
      );
    }
    // Everything inflated counts toward the bundle's budget, a delta's own
    // instructions included, so no bundle makes the scan inflate more than it.
    if (total + size > MAX_BUNDLE_OBJECT_BYTES) {
      throw new BundleError(
        `the bundle's objects come to more than ${MAX_BUNDLE_OBJECT_BYTES} bytes, over the limit for one commit`,
      );
    }
    const inflated = inflateAt(pack, at, stop, size, isDelta ? 20 : 0);
    if (inflated.size !== size) {
      throw new BundleError(
        `the object at byte ${start} of the pack inflates to ${inflated.size} bytes, not the ${size} its header declares`,
      );
    }
    let result = size;
    if (isDelta) {
      const source = readDeltaVarint(inflated.head, 0);
      result = readDeltaVarint(inflated.head, source.next).value;
      if (result > MAX_FILE_BYTES) {
        throw new BundleError(
          `an object in the pack is ${result} bytes, over the ${MAX_FILE_BYTES}-byte per-file limit`,
        );
      }
    }
    total += isDelta ? size + result : result;
    if (total > MAX_BUNDLE_OBJECT_BYTES) {
      throw new BundleError(
        `the bundle's objects come to more than ${MAX_BUNDLE_OBJECT_BYTES} bytes, over the limit for one commit`,
      );
    }
    at += inflated.consumed;
  }
  if (at !== stop) throw new BundleError("the pack has data after its last object");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", pack.subarray(0, stop)));
  const trailer = pack.subarray(stop);
  if (!digest.every((b, i) => b === trailer[i])) {
    throw new BundleError("the pack's checksum does not match: the bundle changed on the way");
  }
  const checksum = Array.from(trailer, (b) => b.toString(16).padStart(2, "0")).join("");
  return { objects: count, checksum };
}

function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasControlOrSpace(text: string): boolean {
  return hasControl(text) || text.includes(" ");
}

/** Why one tree entry name is unusable, or null. */
function nameProblem(name: string): string | null {
  if (name === "" || name === "." || name === ".." || name.includes("/") || hasControl(name)) {
    return `a tree in the bundle has an entry named ${JSON.stringify(name)}`;
  }
  const folded = name.toLowerCase().replace(/[. ]+$/, "");
  if (folded === ".git" || folded === "git~1") {
    return `a tree in the bundle has an entry named ${JSON.stringify(name)}, which a commit cannot write`;
  }
  return null;
}

/**
 * Pick the ref to land: `wanted` when given, else the only ref, else HEAD.
 */
function chooseRef(refs: readonly BundleRef[], wanted?: string): Result<BundleRef, AppError> {
  if (wanted !== undefined) {
    const found = refs.find((ref) => ref.name === wanted);
    if (!found) {
      return invalid(
        `the bundle has no ref ${JSON.stringify(wanted)}; it has ${refs.map((r) => r.name).join(", ")}`,
      );
    }
    return ok(found);
  }
  if (refs.length === 1) return ok(refs[0] as BundleRef);
  const head = refs.find((ref) => ref.name === "HEAD");
  if (head) return ok(head);
  return invalid(
    `the bundle has ${refs.length} refs (${refs.map((r) => r.name).join(", ")}); name the one to land as ref`,
  );
}

/**
 * Apply a bundle to a clone: index its pack, check the tip and every new tree,
 * and move `branch` to the tip. The caller pushes. Nothing changes the branch
 * unless every check passes.
 */
export async function applyBundle(
  fs: NodeFS,
  dir: string,
  input: {
    bundle: ParsedBundle;
    branch: string;
    ref?: string;
    /** The pack checksum from an earlier {@link scanPack}, to skip a second scan. */
    checksum?: string;
  },
  logger: Logger,
): Promise<Result<BundleSummary, AppError>> {
  const { bundle } = input;
  const chosen = chooseRef(bundle.refs, input.ref);
  if (!chosen.success) return chosen;
  const resolved = await fromPromise(
    git.resolveRef({ fs, dir, ref: `refs/heads/${input.branch}` }),
  );
  if (!resolved.success) {
    logger.error("Failed to read the workspace head for a bundle", resolved.error);
    return err(new AppError("Failed to read the workspace head", "GIT_ERROR", 500));
  }
  const head = resolved.data;
  const tip = chosen.data.oid;
  if (tip === head) {
    return invalid(
      `the bundle adds nothing: its ${chosen.data.name} is the workspace head ${head}`,
    );
  }
  for (const oid of bundle.prerequisites) {
    const have = await fromPromise(git.readCommit({ fs, dir, oid }));
    if (!have.success) {
      return invalid(
        `the bundle needs commit ${oid}, which the workspace does not have. Make the bundle on top of the workspace head: git bundle create <file> ${head}..HEAD`,
      );
    }
    // Present in the clone is not enough: a commit held off the workspace's
    // history is not something this bundle may build on.
    if (oid === head) continue;
    const inHistory = await fromPromise(
      git.isDescendent({ fs, dir, oid: head, ancestor: oid, depth: -1 }),
    );
    if (!inHistory.success || !inHistory.data) {
      return invalid(
        `the bundle needs commit ${oid}, which is neither the workspace head nor in its history. Make the bundle on top of the workspace head: git bundle create <file> ${head}..HEAD`,
      );
    }
  }

  let checksum = input.checksum;
  if (checksum === undefined) {
    try {
      ({ checksum } = await scanPack(bundle.pack));
    } catch (error) {
      if (error instanceof BundleError) return invalid(error.message);
      throw error;
    }
  }
  const packDir = `${dir.replace(/\/$/, "")}/.git/objects/pack`;
  const packPath = `.git/objects/pack/pack-${checksum}.pack`;
  const packFile = `${dir.replace(/\/$/, "")}/${packPath}`;
  // The pack's name is its checksum, so a pack already there is this very
  // pack: leave it, and never remove it on a refusal.
  const alreadyHeld = await fs.promises.stat(packFile).then(
    () => true,
    () => false,
  );
  const wrote = await fromPromise(
    (async () => {
      if (alreadyHeld) return;
      await fs.promises.mkdir(packDir).catch(() => undefined);
      await fs.promises.writeFile(packFile, bundle.pack);
    })(),
  );
  if (!wrote.success) {
    logger.error("Failed to write a bundle's pack", wrote.error);
    return err(new AppError("Failed to write the bundle's pack", "FS_ERROR", 500));
  }
  const removePack = async () => {
    if (alreadyHeld) return;
    const base = `${dir.replace(/\/$/, "")}/.git/objects/pack/pack-${checksum}`;
    await Promise.all(
      [".pack", ".idx"].map((ext) => fs.promises.unlink(`${base}${ext}`).catch(() => undefined)),
    );
  };
  const indexed = await fromPromise(git.indexPack({ fs, dir, filepath: packPath }));
  if (!indexed.success) {
    await removePack();
    const reason = indexed.error instanceof Error ? indexed.error.message : String(indexed.error);
    return invalid(
      `the bundle's pack could not be read (${reason}). Make the bundle on top of the workspace head: git bundle create <file> ${head}..HEAD`,
    );
  }
  // From here on a refusal also removes the pack, so a refused bundle leaves
  // nothing behind in the clone.
  const landed = await landIndexed(fs, dir, {
    fresh: new Set(indexed.data.oids),
    head,
    tip,
    name: chosen.data.name,
    branch: input.branch,
    logger,
  });
  if (!landed.success) await removePack();
  return landed;
}

async function landIndexed(
  fs: NodeFS,
  dir: string,
  input: {
    fresh: ReadonlySet<string>;
    head: string;
    tip: string;
    name: string;
    branch: string;
    logger: Logger;
  },
): Promise<Result<BundleSummary, AppError>> {
  const { fresh, head, tip, name, logger } = input;
  // The tip must come in the bundle: an object the clone already held is not
  // something this bundle may point the branch at.
  if (!fresh.has(tip)) {
    return invalid(`the bundle's ${name} (${tip}) is not a commit the bundle carries`);
  }
  const tipCommit = await fromPromise(git.readCommit({ fs, dir, oid: tip }));
  if (!tipCommit.success) {
    return invalid(`the bundle's ${name} (${tip}) is not a commit the bundle carries`);
  }
  const forward = await fromPromise(
    git.isDescendent({ fs, dir, oid: tip, ancestor: head, depth: MAX_BUNDLE_COMMITS + 1 }),
  );
  if (!forward.success || !forward.data) {
    return invalid(
      `the bundle's ${name} (${tip}) does not build on the workspace head ${head}, so it cannot land as a fast-forward. Make the bundle on top of the workspace head: git bundle create <file> ${head}..HEAD`,
    );
  }
  const headCommit = await fromPromise(git.readCommit({ fs, dir, oid: head }));
  if (!headCommit.success) {
    logger.error("Failed to read the workspace head commit for a bundle", headCommit.error);
    return err(new AppError("Failed to read the workspace head", "GIT_ERROR", 500));
  }
  const headTree = headCommit.data.commit.tree;

  // Every commit the bundle adds. Each must come in the bundle, or be in the
  // workspace's own history: a commit the clone holds for any other reason is
  // refused, so nothing reaches the branch without the checks below.
  const commits: string[] = [];
  const queue = [tip];
  const seen = new Set<string>();
  const checked = new Set<string>();
  while (queue.length > 0) {
    const oid = queue.pop() as string;
    if (seen.has(oid) || oid === head) continue;
    seen.add(oid);
    if (!fresh.has(oid)) {
      const old = await fromPromise(
        git.isDescendent({ fs, dir, oid: head, ancestor: oid, depth: -1 }),
      );
      if (old.success && old.data) continue;
      return invalid(
        `the bundle builds on commit ${oid}, which is neither in the bundle nor in the workspace's history. Make the bundle on top of the workspace head: git bundle create <file> ${head}..HEAD`,
      );
    }
    commits.push(oid);
    if (commits.length > MAX_BUNDLE_COMMITS) {
      return invalid(`the bundle adds more than ${MAX_BUNDLE_COMMITS} commits; split it`);
    }
    const read = await fromPromise(git.readCommit({ fs, dir, oid }));
    if (!read.success) return invalid(`commit ${oid} in the bundle could not be read`);
    queue.push(...read.data.commit.parent);
    const problem = await checkTree(fs, dir, read.data.commit.tree, headTree, "", checked, 0);
    if (problem) return invalid(problem);
  }

  const changed = await changedPaths(fs, dir, head, tip);
  if (!changed.success) return changed;

  // Move the branch only if it still points where the checks started; the
  // push after this is a plain fast-forward, so the workspace refuses it too
  // if a commit landed there meanwhile.
  const still = await fromPromise(git.resolveRef({ fs, dir, ref: `refs/heads/${input.branch}` }));
  if (!still.success || still.data !== head) {
    return err(
      new AppError(
        "The workspace moved while the bundle was being checked; make the bundle on the new head and send it again",
        "CONFLICT",
        409,
      ),
    );
  }
  const moved = await fromPromise(
    git.writeRef({ fs, dir, ref: `refs/heads/${input.branch}`, value: tip, force: true }),
  );
  if (!moved.success) {
    logger.error("Failed to move the workspace branch to a bundle's tip", moved.error);
    return err(new AppError("Failed to move the branch to the bundle's tip", "GIT_ERROR", 500));
  }
  return ok({ ref: name, head, tip, commits: commits.length, changed: changed.data });
}

/**
 * The first problem in a tree, compared with the workspace head's tree at the
 * same path (`base`), or null. Only what differs from the head is checked: an
 * entry the head holds unchanged (same name, mode and id) is already in the
 * workspace. Everything else is checked whatever objects the bundle carried,
 * so a symlink or unsafe tree the clone already held can't come in through a
 * new tree that points at it.
 */
async function checkTree(
  fs: NodeFS,
  dir: string,
  oid: string,
  base: string | undefined,
  prefix: string,
  done: Set<string>,
  depth: number,
): Promise<string | null> {
  if (oid === base) return null;
  const key = `${prefix}\0${oid}`;
  if (done.has(key)) return null;
  done.add(key);
  if (depth > MAX_TREE_DEPTH)
    return `a tree in the bundle nests more than ${MAX_TREE_DEPTH} levels deep`;
  // Read the raw tree, not git.readTree, which refuses some names itself: the
  // refusal here names the entry.
  const entries = await readRawTree(fs, dir, oid);
  if (typeof entries === "string") return entries;
  const before = new Map<string, RawEntry>();
  if (base !== undefined) {
    const old = await readRawTree(fs, dir, base);
    if (typeof old !== "string") for (const entry of old) before.set(entry.path, entry);
  }
  for (const entry of entries) {
    const was = before.get(entry.path);
    if (was && was.mode === entry.mode && was.oid === entry.oid) continue;
    const named = nameProblem(entry.path);
    if (named) return prefix ? `${named} (under ${prefix})` : named;
    const path = prefix ? `${prefix}/${entry.path}` : entry.path;
    const problem = pathProblem(path, "bundle");
    if (problem) return problem;
    if (!entry.canonical) {
      return `the bundle has ${JSON.stringify(path)} with mode ${entry.mode}, which git does not write; refused`;
    }
    if (entry.mode === "120000") {
      return `the bundle adds a symlink at ${JSON.stringify(path)}; symlinks are refused`;
    }
    if (entry.mode === "160000") {
      return `the bundle has a submodule at ${JSON.stringify(path)}; submodules are refused, send a diff instead`;
    }
    if (entry.type === "tree") {
      const under = was?.type === "tree" ? was.oid : undefined;
      const deeper = await checkTree(fs, dir, entry.oid, under, path, done, depth + 1);
      if (deeper) return deeper;
    }
  }
  return null;
}

type RawEntry = {
  mode: string;
  path: string;
  oid: string;
  type: "tree" | "blob" | "commit";
  /** Whether the mode is spelled as git writes it. */
  canonical: boolean;
};

/** The tree-entry modes git writes, spelled as it writes them. */
const CANONICAL_MODES = new Set(["40000", "100644", "100755", "120000", "160000"]);

/** A tree's raw entries, or why it can't be read. */
async function readRawTree(fs: NodeFS, dir: string, oid: string): Promise<RawEntry[] | string> {
  const read = await fromPromise(git.readObject({ fs, dir, oid, format: "content" }));
  if (!read.success || read.data.type !== "tree")
    return `a tree in the bundle (${oid}) could not be read`;
  const entries = parseRawTree(read.data.object as Uint8Array);
  if (entries === null) return `a tree in the bundle (${oid}) is malformed`;
  return entries;
}

/** A raw tree object's entries, or null when it is malformed. */
function parseRawTree(bytes: Uint8Array): RawEntry[] | null {
  const entries: RawEntry[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  let at = 0;
  while (at < bytes.length) {
    const space = bytes.indexOf(0x20, at);
    if (space < 0) return null;
    const nul = bytes.indexOf(0, space + 1);
    if (nul < 0 || nul + 21 > bytes.length) return null;
    const raw = decoder.decode(bytes.subarray(at, space));
    // Only the modes git itself writes count: `0120000` names a symlink to
    // git too, so a mode spelled any other way is kept as written, marked as
    // not canonical, and refused when it is new.
    const canonical = CANONICAL_MODES.has(raw);
    const mode = raw === "40000" ? "040000" : raw;
    const path = decoder.decode(bytes.subarray(space + 1, nul));
    const oid = Array.from(bytes.subarray(nul + 1, nul + 21), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    const type = mode === "040000" ? "tree" : mode === "160000" ? "commit" : "blob";
    entries.push({ mode, path, oid, type, canonical });
    at = nul + 21;
  }
  return entries;
}

/** The file paths that differ between two commits' trees. */
async function changedPaths(
  fs: NodeFS,
  dir: string,
  from: string,
  to: string,
): Promise<Result<string[], AppError>> {
  const paths: string[] = [];
  let over = false;
  const walked = await fromPromise(
    git.walk({
      fs,
      dir,
      trees: [git.TREE({ ref: from }), git.TREE({ ref: to })],
      map: async (filepath, entries) => {
        if (over) return null;
        const [a, b] = entries ?? [];
        const [aOid, bOid] = await Promise.all([a?.oid(), b?.oid()]);
        if (filepath !== "." && aOid === bOid) {
          const [aMode, bMode] = await Promise.all([a?.mode(), b?.mode()]);
          if (aMode === bMode) return null;
        }
        const [aType, bType] = await Promise.all([a?.type(), b?.type()]);
        if (filepath !== "." && (aType === "blob" || bType === "blob")) {
          paths.push(filepath);
          if (paths.length > MAX_BUNDLE_PATHS) over = true;
        }
        return filepath;
      },
    }),
  );
  if (!walked.success) {
    return err(
      new AppError("Failed to compare the bundle with the workspace head", "GIT_ERROR", 500),
    );
  }
  if (over)
    return invalid(
      `the bundle changes more than ${MAX_BUNDLE_PATHS} paths, over the limit for one commit`,
    );
  return ok(paths);
}

/** Read a bundle from base64 text, or throw a BundleError. */
export function decodeBundleBase64(text: string): Uint8Array {
  const compact = text.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    throw new BundleError("the bundle is not valid base64; send `base64 -w0 <file>` output");
  }
  const binary = atob(compact);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function isBundleError(error: unknown): error is Error {
  return error instanceof BundleError;
}
