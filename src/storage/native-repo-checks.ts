/**
 * Native-read replacements for the clones that only read (SI-42): the
 * promotion guard's root-entry compare, the import's submodule scan and the
 * tag listing's per-tag details. Each answers from the Artifacts binding's
 * `log`, `readTree`, `readCommit` and `readBlob` (and, for the submodule scan,
 * its recursive tree listing, SI-349) instead of a packfile unpacked in the
 * Worker.
 *
 * Every function here reports failure as a Result and never throws, and every
 * caller falls back to its clone on failure: the read API is part of the
 * Artifacts open beta, and a non-Artifacts remote cannot be read this way at
 * all. Callers log which path ran, so the fallback rate stays visible until the
 * clone paths can be removed.
 */
import type { ArtifactsNamespace, ArtifactsRepo } from "../types";
import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { ok, type Result } from "../utils/result";
import type { SubmoduleContentReport, TagDetails } from "./git-ops";
import {
  type ListedTreeEntry,
  listTreeNative,
  readNatively,
  TreeTooLargeError,
  toArtifactsRef,
} from "./native-reads";

/** What {@link rootEntryDiffersNative} reports, the same shape as `rootEntryDiffers`. */
export interface RootEntryComparison {
  differs: boolean;
  workspaceOid: string;
  workspaceEntryOid: string | null;
  baseOid: string;
}

/**
 * The tip of `branch` in `remote` and the top-level entry `name` of its tree,
 * as `"<mode> <oid>"` (null when the tree has no such entry). Fails when the
 * branch has no commits or its root tree is missing, as the clone does.
 */
async function rootEntryAt(
  artifacts: ArtifactsNamespace,
  remote: string,
  branch: string,
  name: string,
  logger: Logger,
): Promise<Result<{ tip: string; entry: string | null; oid: string | null }, AppError>> {
  return readNatively("root-entry", artifacts, remote, logger, async (repo) => {
    const [head] = await repo.log({ ref: await toArtifactsRef(repo, branch), limit: 1 });
    if (!head) throw new Error(`no commits on ${branch}`);
    const tree = await repo.readTree(head.treeHash);
    if (!tree) throw new Error(`root tree ${head.treeHash} is missing`);
    const entry = tree.find((candidate) => candidate.name === name);
    return {
      tip: head.hash,
      // Both sides are read this same way, so the mode text compares like for
      // like.
      entry: entry ? `${entry.mode} ${entry.hash}` : null,
      oid: entry?.hash ?? null,
    };
  });
}

/**
 * Whether the top-level entry `name` differs between the workspace's tip and
 * the project's, read natively: one `log` and one `readTree` per repository,
 * in place of two tip-only clones. Same contract as `rootEntryDiffers`: equal
 * oids and modes mean nothing beneath `name` differs.
 */
export async function rootEntryDiffersNative(
  artifacts: ArtifactsNamespace,
  baseRemote: string,
  workspaceRemote: string,
  logger: Logger,
  name: string,
  branch = "main",
): Promise<Result<RootEntryComparison, AppError>> {
  const [workspace, base] = await Promise.all([
    rootEntryAt(artifacts, workspaceRemote, branch, name, logger),
    rootEntryAt(artifacts, baseRemote, branch, name, logger),
  ]);
  if (!workspace.success) return workspace;
  if (!base.success) return base;
  return ok({
    differs: workspace.data.entry !== base.data.entry,
    workspaceOid: workspace.data.tip,
    workspaceEntryOid: workspace.data.oid,
    baseOid: base.data.tip,
  });
}

/**
 * Most folders a native submodule scan reads one by one, when it has to walk
 * the tree rather than list it (see `listTreeNative`). The same per-request
 * budget as every other walk; a repository with more folders, or more than
 * `MAX_TREE_ENTRIES` entries, is `TREE_TOO_LARGE` and is not cloned (SI-349).
 */
export const MAX_SUBMODULE_SCAN_TREES = 500;

/** The scan's report on `entries`: every gitlink (sorted), and a root `.gitmodules`. */
function submoduleReport(entries: readonly ListedTreeEntry[]): SubmoduleContentReport {
  const gitlinkPaths: string[] = [];
  let hasGitmodules = false;
  for (const entry of entries) {
    // By mode as well as type, so a submodule can't pass under another type.
    if (entry.type === "gitlink" || entry.mode === "160000") gitlinkPaths.push(entry.path);
    else if (entry.type !== "tree" && entry.path === ".gitmodules") hasGitmodules = true;
  }
  // The clone's walk visits paths in sorted order; sort so the report (and
  // the first paths an error names) does not depend on read order.
  gitlinkPaths.sort();
  return { gitlinkPaths, hasGitmodules };
}

/**
 * The submodule scan of #258 (`scanForSubmoduleContent`), read natively: the
 * whole tree at `branch`'s tip is listed (`listTreeNative`, SI-349), and a
 * `gitlink` entry (mode 160000) anywhere, or a `.gitmodules` file at the root,
 * is reported.
 *
 * Reads the tree objects, as the clone-based scan does, so a gitlink is seen
 * even though a checkout would drop it. The tree-listing cache cannot shortcut
 * this scan: its listings leave gitlinks out, so a cached tree says nothing
 * about whether one is in it.
 *
 * A tree too large to list in full is still reported when what was listed
 * before the cap holds submodule content; otherwise it is an error with code
 * `TREE_TOO_LARGE`, for which the caller does not clone. Any other failure (no
 * commits on the branch, a missing tree, an unsafe path) is an error the
 * caller may clone for.
 */
export async function scanForSubmoduleContentNative(
  artifacts: ArtifactsNamespace,
  remote: string,
  branch: string,
  logger: Logger,
): Promise<Result<SubmoduleContentReport, AppError>> {
  return readNatively("submodule-scan", artifacts, remote, logger, async (repo) => {
    const [head] = await repo.log({ ref: await toArtifactsRef(repo, branch), limit: 1 });
    if (!head) throw new Error(`no commits on ${branch}`);
    try {
      const listing = await listTreeNative(repo, {
        commitHash: head.hash,
        rootTree: head.treeHash,
        maxWalkTrees: MAX_SUBMODULE_SCAN_TREES,
        logger,
      });
      if (listing === null) throw new Error("the head commit's root tree is missing");
      return submoduleReport(listing.entries);
    } catch (error) {
      if (error instanceof TreeTooLargeError) {
        // Refuse on what was seen: a gitlink before the cap is one either way.
        const seen = submoduleReport(error.partial);
        if (seen.gitlinkPaths.length > 0 || seen.hasGitmodules) return seen;
      }
      throw error;
    }
  });
}

/** Parsed fields of an annotated tag object that a tag listing shows. */
export interface ParsedTagObject {
  object: string;
  type: string;
  message: string;
  tagger?: { name: string; email: string; timestamp: number };
}

/**
 * Parses the body of an annotated tag object exactly as isomorphic-git's
 * `GitAnnotatedTag` does for the clone path, so the two list the same message
 * and tagger: CRs removed, leading and trailing newlines collapsed, a header's
 * first occurrence winning, and a trailing PGP signature left out of the
 * message. Null for anything that is not a well-formed tag body.
 */
export function parseTagObject(body: string): ParsedTagObject | null {
  const text = body.replace(/\r/g, "").replace(/^\n+/, "").replace(/\n+$/, "").concat("\n");
  const end = text.indexOf("\n\n");
  const headerText = end === -1 ? text.replace(/\n$/, "") : text.slice(0, end);
  const lines: string[] = [];
  for (const line of headerText.split("\n")) {
    if (line.startsWith(" ") && lines.length > 0) lines[lines.length - 1] += `\n${line.slice(1)}`;
    else lines.push(line);
  }
  const headers = new Map<string, string>();
  for (const line of lines) {
    const space = line.indexOf(" ");
    if (space <= 0) continue;
    const key = line.slice(0, space);
    if (!headers.has(key)) headers.set(key, line.slice(space + 1));
  }
  const object = headers.get("object");
  const type = headers.get("type");
  if (object === undefined || !/^[0-9a-f]{40}$/.test(object) || type === undefined) return null;

  const signature = "\n-----BEGIN PGP SIGNATURE-----";
  const unsigned = text.includes(signature) ? text.slice(0, text.lastIndexOf(signature)) : text;
  const message = end === -1 ? "" : unsigned.slice(unsigned.indexOf("\n\n") + 2);

  const parsed: ParsedTagObject = { object, type, message };
  const taggerLine = headers.get("tagger");
  if (taggerLine !== undefined) {
    const match = /^(.*) <(.*)> (.*) (.*)$/.exec(taggerLine);
    if (match) {
      parsed.tagger = {
        name: match[1] ?? "",
        email: match[2] ?? "",
        timestamp: Number(match[3]),
      };
    }
  }
  return parsed;
}

const encoder = new TextEncoder();

async function sha1Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Largest tag object read natively. The listing caches a tag's details only up
 * to 64 KiB, so a larger one is left to the clone rather than pulled into
 * memory to be thrown away.
 */
const MAX_TAG_OBJECT_BYTES = 64 * 1024;

/**
 * The body of tag object `oid`, or null when the binding does not hand it over.
 *
 * `readBlob` is documented to return null for an object that is not a blob, so
 * on a runtime that keeps to that every annotated tag comes back null here and
 * the listing clones for it. Where bytes do come back they are accepted only if
 * they hash to `oid` as a TAG object: a blob's oid is the hash of a `blob`
 * header, so a blob whose text merely looks like a tag (someone tagging a
 * crafted file) can never pass, and no message or tagger is ever invented.
 */
async function readTagBody(repo: ArtifactsRepo, oid: string): Promise<string | null> {
  const blob = await repo.readBlob(oid);
  if (blob === null || blob.size > MAX_TAG_OBJECT_BYTES) return null;
  const content = new Uint8Array(await blob.arrayBuffer());
  const header = encoder.encode(`tag ${content.byteLength}\0`);
  const framed = new Uint8Array(header.byteLength + content.byteLength);
  framed.set(header, 0);
  framed.set(content, header.byteLength);
  if ((await sha1Hex(framed)) !== oid) return null;
  return new TextDecoder().decode(content);
}

/** Tag objects peeled through at most, for one tag (a tag of a tag of ...). */
const MAX_TAG_PEEL = 16;

/** Tags resolved at once by {@link resolveTagDetailsNative}. */
const TAG_RESOLVE_CONCURRENCY = 8;

/**
 * The details of one tag, from the oid its ref holds: a commit there is a
 * lightweight tag; a tag object is peeled (through any chain of tags) to the
 * commit it names, and its message and tagger are the first tag's. Null when
 * the tag cannot be resolved natively: a tag object the binding will not hand
 * over, a target that is not a commit, or a target commit the repository lacks
 * (outside a shallow import). The clone then lists that tag, as before.
 */
async function resolveOneTag(repo: ArtifactsRepo, oid: string): Promise<TagDetails | null> {
  // The commit must be the object the ref holds itself: a runtime that peeled a
  // tag object to its commit here would otherwise pass an annotated tag off as
  // a lightweight one.
  const direct = await repo.readCommit(oid);
  if (direct && direct.hash === oid) return { annotated: false, targetSha: oid };

  let current = oid;
  let first: ParsedTagObject | null = null;
  const visited = new Set<string>();
  for (let hop = 0; hop < MAX_TAG_PEEL; hop++) {
    if (visited.has(current)) return null;
    visited.add(current);
    const body = await readTagBody(repo, current);
    if (body === null) return null;
    const tag = parseTagObject(body);
    if (tag === null) return null;
    if (first === null) first = tag;
    if (tag.type === "tag") {
      current = tag.object;
      continue;
    }
    if (tag.type !== "commit") return null;
    const target = await repo.readCommit(tag.object);
    if (!target || target.hash !== tag.object) return null;
    return {
      annotated: true,
      targetSha: tag.object,
      message: first.message.trim(),
      ...(first.tagger
        ? {
            tagger: `${first.tagger.name} <${first.tagger.email}>`,
            timestamp: first.tagger.timestamp,
          }
        : {}),
    };
  }
  return null;
}

/**
 * Details for each tag ref oid in `oids` that can be read natively, keyed by
 * oid; an oid missing from the map could not be (see {@link resolveOneTag}),
 * and the caller lists it some other way. Fails as a whole only when the
 * binding does: one unreadable tag never hides the rest.
 */
export async function resolveTagDetailsNative(
  artifacts: ArtifactsNamespace,
  remote: string,
  oids: readonly string[],
  logger: Logger,
): Promise<Result<Map<string, TagDetails>, AppError>> {
  if (oids.length === 0) return ok(new Map());
  return readNatively("tag-details", artifacts, remote, logger, async (repo) => {
    const resolved = new Map<string, TagDetails>();
    for (let start = 0; start < oids.length; start += TAG_RESOLVE_CONCURRENCY) {
      const batch = oids.slice(start, start + TAG_RESOLVE_CONCURRENCY);
      const details = await Promise.all(
        batch.map((oid) =>
          resolveOneTag(repo, oid).catch((error: unknown) => {
            logger.debug("Tag could not be resolved natively", {
              oid,
              error: error instanceof Error ? error.message : String(error),
            });
            return null;
          }),
        ),
      );
      details.forEach((detail, index) => {
        const oid = batch[index];
        if (detail !== null && oid !== undefined) resolved.set(oid, detail);
      });
    }
    return resolved;
  });
}

/** Commits read per `log` page when looking for a start point (SI-211). */
export const START_POINT_LOG_PAGE = 500;
/** First-parent commits searched before the caller falls back to its clone. */
export const MAX_START_POINT_COMMITS = 5_000;

/**
 * Whether `sha` is a commit on the first-parent history of `branch`, read
 * natively (SI-211): `missing` when the repository holds no such commit,
 * `found` when it is on the branch's first-parent chain within
 * {@link MAX_START_POINT_COMMITS}, `not-found` otherwise (it may still be
 * reachable through a merge's other parent, or further back, so the caller
 * clones to settle it). Only `found` lets the caller skip its clone; every
 * other answer, and any failure, leaves the clone's check in charge.
 */
export async function startPointOnBranchNative(
  artifacts: ArtifactsNamespace,
  remote: string,
  branch: string,
  sha: string,
  logger: Logger,
): Promise<Result<"found" | "not-found" | "missing", AppError>> {
  return readNatively("start-point", artifacts, remote, logger, async (repo) => {
    const commit = await repo.readCommit(sha);
    if (commit === null || commit.hash !== sha) return "missing" as const;
    const ref = await toArtifactsRef(repo, branch);
    for (let offset = 0; offset < MAX_START_POINT_COMMITS; offset += START_POINT_LOG_PAGE) {
      const page = await repo.log({ ref, limit: START_POINT_LOG_PAGE, offset });
      if (page.some((entry) => entry.hash === sha)) return "found" as const;
      if (page.length < START_POINT_LOG_PAGE) break;
    }
    return "not-found" as const;
  });
}
