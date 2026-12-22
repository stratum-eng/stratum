/**
 * Clone-free commit (SI-46 spike, ADR 014). PROTOTYPE: nothing in production
 * calls this module.
 *
 * Builds a commit on top of a base commit without cloning the repository:
 * 1. the base tree is read folder by folder through a tree reader (the
 *    Artifacts binding's native `readTree`), and only the folders on a changed
 *    path are read;
 * 2. the new blobs, the rewritten trees up to the root and one commit are
 *    encoded locally as real git objects (`git-objects.ts`);
 * 3. they go into a version 2 packfile of whole objects (no deltas, so the
 *    pack never depends on the remote holding a delta base), and into a
 *    receive-pack v1 request whose one command is `<old> <new> <ref>`: the
 *    remote moves the ref only if it still holds the old oid. The old oid is
 *    required; there is no way to build a request without it.
 *
 * Size budgets are enforced while building, not after, so a large change is
 * refused before it fills a 128 MB isolate: the raw bytes of the written files
 * are summed before anything is read or encoded, the object count is checked
 * as each blob and tree is made, and the pack's running size is checked as
 * each object is deflated into it.
 *
 * It never handles a token and never talks to the network: the caller sends
 * the request body. Paths are checked as a commit's are (`pathProblem`): no
 * `..`, no leading `/`, no empty or `.` segment, nothing inside `.git`.
 */
import { deflate } from "pako";
import { ARTIFACTS_FILE_LIMIT_BYTES, formatFileBytes } from "../services/import-size-check";
import { ARTIFACTS_PUSH_LIMIT_BYTES, ARTIFACTS_PUSH_OBJECT_LIMIT } from "../services/push-limits";
import type { ArtifactsTreeEntry } from "../types";
import { pathProblem } from "../utils/commit-paths";
import { AppError, ExternalServiceError } from "../utils/errors";
import { encodePktLine, FLUSH_PKT, ZERO_OID } from "../utils/git-protocol";
import { err, ok, type Result } from "../utils/result";
import { blobObject, commitObject, type GitObject, hashObject } from "./git-objects";

/** What the builder needs from a repository: one folder's entries by tree id. */
export interface TreeReader {
  readTree(hash: string): Promise<ArtifactsTreeEntry[] | null>;
}

/** A write (with an optional file mode) or a delete of one file. */
export type FileChange =
  { content: Uint8Array | string; mode?: "100644" | "100755" } | { delete: true };

export interface CloneFreeCommitInput {
  /** The commit the ref holds now, and its root tree. */
  base: { commit: string; tree: string };
  /** Full ref name, such as `refs/heads/main`. */
  ref: string;
  /** Repository-relative path → change. A Map, so no path can collide with an object key. */
  changes: ReadonlyMap<string, FileChange>;
  message: string;
  author?: { name: string; email: string };
  /** Unix seconds. */
  timestamp: number;
  /** Most `readTree` calls the build may make. */
  maxTreeReads?: number;
  /** Largest request body, in bytes (default 32 MiB, never above Artifacts' 64 MiB). */
  maxRequestBytes?: number;
  /** Most objects in the push, the commit included (never above Artifacts' 50,000). */
  maxObjects?: number;
}

export interface CloneFreeCommit {
  ref: string;
  oldOid: string;
  commit: string;
  tree: string;
  objects: { blobs: number; trees: number; commits: number; total: number };
  treeReads: number;
  pack: Uint8Array;
  /** The whole receive-pack v1 request: command, flush-pkt, pack. */
  requestBody: Uint8Array;
}

/** Default cap on folder reads, the native diff's (`MAX_DIFF_TREE_READS`). */
export const DEFAULT_MAX_TREE_READS = 2000;
/** Deepest path accepted, as for a bundle (`commit-bundle.ts`). */
export const MAX_PATH_DEPTH = 64;
/**
 * Default cap on one request body (ADR 014): half of Artifacts' 64 MiB push
 * limit, because the blobs, the pack and the request are held in memory at
 * once in a 128 MB isolate.
 */
export const DEFAULT_MAX_REQUEST_BYTES = 32 * 1024 * 1024;
/**
 * Allowance per written file in the estimate made before encoding: a pack
 * entry header (at most 10 bytes for these sizes) and zlib's 6-byte wrapper,
 * rounded up.
 */
const OBJECT_ALLOWANCE_BYTES = 32;
/** Pack header (12 bytes) and SHA-1 trailer (20 bytes). */
const PACK_FRAME_BYTES = 32;

const OID_RE = /^[0-9a-f]{40}$/;
const MODE_RE = /^[0-7]{5,6}$/;
const encoder = new TextEncoder();

class BuildError extends Error {
  constructor(readonly appError: AppError) {
    super(appError.message);
  }
}

const refuse = (message: string): never => {
  throw new BuildError(new AppError(message, "INVALID_INPUT", 422));
};

const tooLarge = (message: string) => new AppError(message, "PUSH_TOO_LARGE", 413);

/** UTF-8 length of a string without encoding it. */
function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

/** Whether `ref` is a branch ref git would accept (`git check-ref-format`, the parts that matter here). */
export function isBranchRef(ref: string): boolean {
  if (!ref.startsWith("refs/heads/")) return false;
  const name = ref.slice("refs/heads/".length);
  if (name.length === 0 || name.length > 255) return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) return false;
  return (
    name
      .split("/")
      .every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock")) &&
    !name.includes("..") &&
    !name.endsWith(".")
  );
}

/** One tree entry as written: git's mode string (`40000` for a folder), name, oid. */
export interface GitTreeEntry {
  mode: string;
  name: string;
  oid: string;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/**
 * Git's tree order: names compared as bytes, with a folder's name compared as
 * if it ended in `/`. So `foo.txt` sorts before the folder `foo` (`.` is 0x2e,
 * `/` is 0x2f), though a plain string sort puts `foo` first.
 */
export function gitTreeOrder(a: GitTreeEntry, b: GitTreeEntry): number {
  const key = (e: GitTreeEntry) => encoder.encode(e.mode === "40000" ? `${e.name}/` : e.name);
  return compareBytes(key(a), key(b));
}

function hexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(20);
  for (let i = 0; i < 20; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Encode a tree object in git's entry order. */
export function encodeGitTree(entries: GitTreeEntry[]): Promise<GitObject> {
  const sorted = [...entries].sort(gitTreeOrder);
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const e of sorted) {
    if (!MODE_RE.test(e.mode) || !OID_RE.test(e.oid)) refuse(`bad tree entry ${e.name}`);
    const head = encoder.encode(`${e.mode} ${e.name}\0`);
    parts.push(head, hexBytes(e.oid));
    total += head.length + 20;
  }
  const content = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    content.set(p, at);
    at += p.length;
  }
  return hashObject("tree", content);
}

type Node = { files: Map<string, FileChange>; dirs: Map<string, Node> };
const newNode = (): Node => ({ files: new Map(), dirs: new Map() });

function pathTree(changes: ReadonlyMap<string, FileChange>): Node {
  if (changes.size === 0) refuse("a commit needs at least one change");
  const root = newNode();
  for (const [path, change] of changes) {
    const problem = pathProblem(path, "file");
    if (problem) refuse(problem);
    const parts = path.split("/");
    if (parts.some((p) => p === "." || p.includes("\0"))) {
      refuse(`file path ${JSON.stringify(path)} has a '.' segment or a NUL byte`);
    }
    if (parts.length > MAX_PATH_DEPTH) refuse(`file path ${JSON.stringify(path)} is too deep`);
    let node = root;
    for (const dir of parts.slice(0, -1)) {
      const written = node.files.get(dir);
      if (written && !("delete" in written)) {
        refuse(`${JSON.stringify(path)} needs a folder where another change writes a file`);
      }
      let next = node.dirs.get(dir);
      if (!next) {
        next = newNode();
        node.dirs.set(dir, next);
      }
      node = next;
    }
    const name = parts[parts.length - 1] as string;
    if (node.dirs.has(name) && !("delete" in change)) {
      refuse(`${JSON.stringify(path)} is written as a file and also used as a folder`);
    }
    node.files.set(name, change);
  }
  return root;
}

type Built = {
  objects: Map<string, { type: "blob" | "tree"; object: GitObject }>;
  reads: number;
  /** Most objects in the push, the commit included. */
  maxObjects: number;
  /** Set once a budget is passed, so sibling folders built in parallel stop too. */
  stopped?: BuildError;
};

function stop(built: Built, error: AppError): never {
  built.stopped ??= new BuildError(error);
  throw built.stopped;
}

/**
 * A budget option as a whole number from 1 up to the Artifacts limit. NaN,
 * infinities, fractions and non-positive values are refused rather than
 * clamped, since `Math.min(NaN, limit)` is NaN and every `>` check against it
 * is false.
 */
function budget(name: string, value: number, limit: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    refuse(`${name} must be a whole number of at least 1`);
  }
  return Math.min(value, limit);
}

/** Add a new object, refusing as soon as the push (with its commit) passes the object limit. */
function addObject(built: Built, type: "blob" | "tree", object: GitObject): void {
  // A sibling folder may have tripped a budget while this one was awaiting its
  // encode: keep nothing more once the build has stopped.
  if (built.stopped) throw built.stopped;
  if (built.objects.has(object.oid)) return;
  built.objects.set(object.oid, { type, object });
  if (built.objects.size + 1 > built.maxObjects) {
    stop(built, tooLarge(`the push is over ${built.maxObjects} objects`));
  }
}

async function rewrite(
  reader: TreeReader,
  node: Node,
  baseHash: string | null,
  prefix: string,
  built: Built,
  maxReads: number,
): Promise<string | null> {
  if (built.stopped) throw built.stopped;
  const entries = new Map<string, { mode: string; oid: string; type: string }>();
  if (baseHash !== null) {
    built.reads++;
    if (built.reads > maxReads) {
      stop(
        built,
        new AppError(`the change touches more than ${maxReads} folders`, "TOO_MANY_TREES", 413),
      );
    }
    let listed: ArtifactsTreeEntry[] | null;
    try {
      listed = await reader.readTree(baseHash);
    } catch (error) {
      throw new BuildError(
        new ExternalServiceError(
          "Artifacts",
          `reading tree ${baseHash} failed`,
          error instanceof Error ? error : undefined,
        ),
      );
    }
    if (listed === null) {
      throw new BuildError(
        new ExternalServiceError("Artifacts", `tree ${baseHash} under ${prefix || "/"} is missing`),
      );
    }
    for (const e of listed) {
      const mode = e.mode === "040000" ? "40000" : e.mode;
      if (
        !MODE_RE.test(mode) ||
        !OID_RE.test(e.hash) ||
        e.name.length === 0 ||
        /[/\0]/.test(e.name)
      ) {
        throw new BuildError(
          new ExternalServiceError("Artifacts", `tree ${baseHash} has a malformed entry`),
        );
      }
      entries.set(e.name, { mode, oid: e.hash, type: e.type });
    }
  }

  if (built.stopped) throw built.stopped;
  for (const [name, change] of node.files) {
    if (built.stopped) throw built.stopped;
    const path = `${prefix}${name}`;
    const existing = entries.get(name);
    if ("delete" in change) {
      if (!existing || existing.type === "tree") refuse(`cannot delete ${path}: no such file`);
      entries.delete(name);
      continue;
    }
    if (existing?.type === "tree") refuse(`cannot write ${path}: it is a folder`);
    if (existing?.type === "gitlink") refuse(`cannot write ${path}: it is a submodule`);
    const bytes =
      typeof change.content === "string" ? encoder.encode(change.content) : change.content;
    if (bytes.length > ARTIFACTS_FILE_LIMIT_BYTES) {
      throw new BuildError(
        new AppError(`${path} is over the per-file limit`, "FILE_TOO_LARGE", 413),
      );
    }
    const keepMode = existing && (existing.mode === "100644" || existing.mode === "100755");
    const mode = change.mode ?? (keepMode ? (existing?.mode as string) : "100644");
    const blob = await blobObject(bytes);
    if (existing?.oid !== blob.oid) addObject(built, "blob", blob);
    entries.set(name, { mode, oid: blob.oid, type: "blob" });
  }

  const children = [...node.dirs].map(async ([name, child]) => {
    const existing = entries.get(name);
    const path = `${prefix}${name}`;
    if (existing && existing.type !== "tree") {
      refuse(`cannot write under ${path}: it is a file (delete it in the same commit)`);
    }
    const oid = await rewrite(reader, child, existing?.oid ?? null, `${path}/`, built, maxReads);
    return { name, oid };
  });
  for (const { name, oid } of await Promise.all(children)) {
    if (oid === null) entries.delete(name);
    else entries.set(name, { mode: "40000", oid, type: "tree" });
  }

  if (built.stopped) throw built.stopped;
  // Git stores no empty folders; only the root may be empty.
  if (entries.size === 0 && prefix !== "") return null;
  const tree = await encodeGitTree(
    [...entries].map(([name, e]) => ({ mode: e.mode, name, oid: e.oid })),
  );
  if (tree.oid !== baseHash) addObject(built, "tree", tree);
  return tree.oid;
}

const PACK_TYPE = { commit: 1, tree: 2, blob: 3 } as const;

function objectContent(object: GitObject): Uint8Array {
  const nul = object.bytes.indexOf(0);
  return object.bytes.subarray(nul + 1);
}

function packHeader(type: number, size: number): Uint8Array {
  const out: number[] = [];
  let byte = (type << 4) | (size & 0x0f);
  let rest = Math.floor(size / 16);
  while (rest > 0) {
    out.push(byte | 0x80);
    byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
  }
  out.push(byte);
  return Uint8Array.from(out);
}

/**
 * A version 2 packfile of whole (undeltified, zlib-deflated) objects, with its
 * SHA-1 trailer. Throws a PUSH_TOO_LARGE `AppError` as soon as the deflated
 * objects so far would make the pack longer than `maxBytes`, before the
 * remaining objects are deflated or the pack is joined.
 */
export async function buildPack(
  objects: { type: keyof typeof PACK_TYPE; object: GitObject }[],
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const header = new Uint8Array(12);
  header.set([0x50, 0x41, 0x43, 0x4b]);
  const view = new DataView(header.buffer);
  view.setUint32(4, 2);
  view.setUint32(8, objects.length);
  parts.push(header);
  let length = header.length;
  for (const { type, object } of objects) {
    const content = objectContent(object);
    const head = packHeader(PACK_TYPE[type], content.length);
    const body = deflate(content);
    length += head.length + body.length;
    if (length + 20 > maxBytes) {
      throw tooLarge(`the pack is over ${formatFileBytes(maxBytes)}`);
    }
    parts.push(head, body);
  }
  const pack = new Uint8Array(length + 20);
  let at = 0;
  for (const p of parts) {
    pack.set(p, at);
    at += p.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", pack.subarray(0, length)));
  pack.set(digest, length);
  return pack;
}

/**
 * A receive-pack v1 request: one `<old> <new> <ref>` command with
 * `report-status`, a flush-pkt, then the pack. `oldOid` must be a real commit
 * id: the remote updates the ref only while it still holds that id.
 */
export function receivePackRequest(
  command: { oldOid: string; newOid: string; ref: string },
  pack: Uint8Array,
): Uint8Array {
  const { oldOid, newOid, ref } = command;
  if (!OID_RE.test(oldOid) || oldOid === ZERO_OID) {
    throw new Error("a clone-free push needs the old oid the ref holds now");
  }
  if (!OID_RE.test(newOid) || newOid === ZERO_OID) throw new Error("bad new oid");
  if (!isBranchRef(ref)) throw new Error(`not a branch ref: ${ref}`);
  const line = encodePktLine(`${oldOid} ${newOid} ${ref}\0report-status\n`);
  const body = new Uint8Array(line.length + FLUSH_PKT.length + pack.length);
  body.set(line, 0);
  body.set(FLUSH_PKT, line.length);
  body.set(pack, line.length + FLUSH_PKT.length);
  return body;
}

/**
 * Build a commit on `input.base` from `input.changes`, its pack and its
 * receive-pack request, reading only the base folders on changed paths.
 */
export async function buildCloneFreeCommit(
  reader: TreeReader,
  input: CloneFreeCommitInput,
): Promise<Result<CloneFreeCommit, AppError>> {
  try {
    if (!OID_RE.test(input.base.commit) || input.base.commit === ZERO_OID) {
      refuse("the base commit must be the 40-character oid the ref holds now");
    }
    if (!OID_RE.test(input.base.tree)) refuse("the base tree must be a 40-character oid");
    if (!isBranchRef(input.ref)) refuse(`not a branch ref: ${input.ref}`);
    const maxBytes = budget(
      "maxRequestBytes",
      input.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES,
      ARTIFACTS_PUSH_LIMIT_BYTES,
    );
    const maxObjects = budget(
      "maxObjects",
      input.maxObjects ?? ARTIFACTS_PUSH_OBJECT_LIMIT,
      ARTIFACTS_PUSH_OBJECT_LIMIT,
    );
    const root = pathTree(input.changes);
    // Everything before the pack: the command pkt-line and the flush-pkt.
    const commandBytes =
      encodePktLine(`${ZERO_OID} ${ZERO_OID} ${input.ref}\0report-status\n`).length +
      FLUSH_PKT.length;
    // Before reading or encoding anything: the written files' raw bytes alone
    // must fit. This may refuse a push whose deflated pack would fit; that is
    // intended, since the raw bytes are what the isolate holds while the blobs
    // are built (ADR 014 caps blob bytes, not pack bytes).
    let estimate = commandBytes + PACK_FRAME_BYTES;
    let writes = 0;
    for (const change of input.changes.values()) {
      if ("delete" in change) continue;
      writes++;
      const size =
        typeof change.content === "string" ? utf8Length(change.content) : change.content.length;
      estimate += size + OBJECT_ALLOWANCE_BYTES;
    }
    if (estimate > maxBytes) {
      return err(
        tooLarge(
          `the ${writes} written files come to about ${formatFileBytes(estimate)}, ` +
            `over the ${formatFileBytes(maxBytes)} limit for one push; push in parts with git`,
        ),
      );
    }
    const built: Built = { objects: new Map(), reads: 0, maxObjects };
    const tree =
      (await rewrite(
        reader,
        root,
        input.base.tree,
        "",
        built,
        input.maxTreeReads ?? DEFAULT_MAX_TREE_READS,
      )) ?? "";
    if (tree === input.base.tree) {
      return err(new AppError("the changes leave the tree as it is", "NOTHING_TO_COMMIT", 422));
    }
    const commit = await commitObject({
      tree,
      parents: [input.base.commit],
      message: input.message,
      timestamp: input.timestamp,
      ...(input.author ? { author: input.author } : {}),
    });
    const listed = [...built.objects.values()];
    const blobs = listed.filter((o) => o.type === "blob").length;
    const trees = listed.length - blobs;
    const total = listed.length + 1;
    const order = { commit: 0, tree: 1, blob: 2 } as const;
    // The pack's running size is checked as each object is deflated, so an
    // oversized push stops before the rest is deflated or the request is built.
    const pack = await buildPack(
      [{ type: "commit" as const, object: commit }, ...listed].sort(
        (a, b) => order[a.type] - order[b.type] || (a.object.oid < b.object.oid ? -1 : 1),
      ),
      maxBytes - commandBytes,
    );
    const requestBody = receivePackRequest(
      { oldOid: input.base.commit, newOid: commit.oid, ref: input.ref },
      pack,
    );
    if (requestBody.length > maxBytes) {
      return err(tooLarge(`the push is over ${formatFileBytes(maxBytes)}`));
    }
    return ok({
      ref: input.ref,
      oldOid: input.base.commit,
      commit: commit.oid,
      tree,
      objects: { blobs, trees, commits: 1, total },
      treeReads: built.reads,
      pack,
      requestBody,
    });
  } catch (error) {
    if (error instanceof BuildError) return err(error.appError);
    if (error instanceof AppError && error.code === "PUSH_TOO_LARGE") return err(error);
    throw error;
  }
}
