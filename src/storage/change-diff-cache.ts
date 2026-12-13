import type { KVNamespace } from "@cloudflare/workers-types";
import type { Logger } from "../utils/logger";
import type { ChangeCommit } from "./git-ops";

/**
 * A cache of the diff a change page shows, keyed by the project, its branch and
 * the workspace's tip commit (Stratum issue #19).
 *
 * Computing that diff costs two git clones and a history search
 * (`getDiffBetweenRepos`), which made `/changes/:id` take 5 to 8 seconds on
 * every view. Evaluation already computes the identical diff, so it writes the
 * entry, and the page reads it.
 *
 * Keyed by workspace tip, with the project tip the entry was computed at stored
 * IN the entry, not in the key. An entry at the current project tip is exact.
 * After the project moves, the entry is usually still right except for
 * `behindBy`, but not always: the fork point moves if the project gains commits
 * the workspace already has, or its branch is force-pushed. So the page serves
 * such an entry at once, says it is being refreshed, and one claimed background
 * refresh replaces it. Keying on the project tip would have sent every open
 * change back to the slow path after every merge.
 */

const CACHE_VERSION = 1;
const TTL_SECONDS = 7 * 24 * 60 * 60;
/** KV's floor for `expirationTtl`, and about the time a refresh's clones take. */
const REFRESH_CLAIM_TTL_SECONDS = 60;

/**
 * Entries bigger than this are not cached. A diff this size is not reviewable
 * on the page anyway, and reading it would cost what the cache is for.
 */
export const CHANGE_DIFF_CACHE_MAX_BYTES = 5 * 1024 * 1024;

/** What the change page needs from `getDiffBetweenRepos`, at one workspace tip. */
export interface ChangeDiffEntry {
  diff: string;
  /** The workspace tip the diff runs to: the key. */
  workspaceOid: string;
  /** The project's tip when this was computed. `behindBy` is as of this commit. */
  baseOid: string;
  /** Where the workspace forked from the project: the diff runs from here. */
  mergeBaseOid: string;
  behindBy: number;
  /** The commits the workspace adds, newest first. */
  commits: ChangeCommit[];
}

type StoredEntry = { v: typeof CACHE_VERSION } & ChangeDiffEntry;

function keySuffix(projectId: string, branch: string, workspaceOid: string): string {
  return `${encodeURIComponent(projectId)}:${encodeURIComponent(branch)}:${workspaceOid}`;
}

function entryKey(projectId: string, branch: string, workspaceOid: string): string {
  return `change_diff:v${CACHE_VERSION}:${keySuffix(projectId, branch, workspaceOid)}`;
}

function refreshClaimKey(projectId: string, branch: string, workspaceOid: string): string {
  return `change_diff_refresh:${keySuffix(projectId, branch, workspaceOid)}`;
}

/**
 * Key prefixes under which this cache keeps one project's entries and claims,
 * for every version so far, so entries from before a version bump go too.
 */
export function changeDiffCachePrefixes(projectId: string): string[] {
  const project = `${encodeURIComponent(projectId)}:`;
  const versions = Array.from({ length: CACHE_VERSION }, (_, i) => i + 1);
  return [...versions.map((v) => `change_diff:v${v}:${project}`), `change_diff_refresh:${project}`];
}

function isCommit(value: unknown): value is ChangeCommit {
  if (typeof value !== "object" || value === null) return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.oid === "string" &&
    typeof c.subject === "string" &&
    typeof c.authorName === "string" &&
    typeof c.authoredAt === "string"
  );
}

function isStoredEntry(value: unknown): value is StoredEntry {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Record<string, unknown>;
  return (
    e.v === CACHE_VERSION &&
    typeof e.diff === "string" &&
    typeof e.workspaceOid === "string" &&
    typeof e.baseOid === "string" &&
    typeof e.mergeBaseOid === "string" &&
    typeof e.behindBy === "number" &&
    Array.isArray(e.commits) &&
    e.commits.every(isCommit)
  );
}

/**
 * The cached diff to `workspaceOid`, or null on a miss or any KV/parse failure:
 * the caller then computes it, so a broken cache costs the slow path, never
 * the page.
 */
export async function readChangeDiffCache(
  kv: KVNamespace,
  projectId: string,
  branch: string,
  workspaceOid: string,
  logger: Logger,
): Promise<ChangeDiffEntry | null> {
  let raw: string | null;
  try {
    raw = await kv.get(entryKey(projectId, branch, workspaceOid));
  } catch (error) {
    logger.warn("KV error reading change diff cache", {
      workspaceOid,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  if (raw === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.warn("Corrupt change diff cache entry", { workspaceOid });
    return null;
  }
  // An entry stored under another tip's key would show the wrong diff.
  if (!isStoredEntry(parsed) || parsed.workspaceOid !== workspaceOid) return null;
  const { v: _version, ...entry } = parsed;
  return entry;
}

/**
 * Stores the diff to `entry.workspaceOid`. Best-effort and never throws: a KV
 * failure only means the next view computes it again. One over
 * {@link CHANGE_DIFF_CACHE_MAX_BYTES} is not stored, and any entry already
 * stored for that tip is removed: it was computed at an older project tip
 * (otherwise this one would not have been computed), and left in place it would
 * be served, marked stale, until it expired.
 *
 * @returns whether it was stored.
 */
export async function writeChangeDiffCache(
  kv: KVNamespace,
  projectId: string,
  branch: string,
  entry: ChangeDiffEntry,
  logger: Logger,
): Promise<boolean> {
  // A string's UTF-8 form is never shorter than its length, so a diff longer
  // than the cap is rejected before any copy of it is made: the cap exists for
  // the diffs too large to hold twice.
  const body =
    entry.diff.length > CHANGE_DIFF_CACHE_MAX_BYTES
      ? null
      : JSON.stringify({ v: CACHE_VERSION, ...entry } satisfies StoredEntry);
  // Encoding is only needed near the cap: three bytes per UTF-16 unit at most.
  const bytes =
    body === null
      ? entry.diff.length
      : body.length * 3 <= CHANGE_DIFF_CACHE_MAX_BYTES
        ? body.length
        : new TextEncoder().encode(body).byteLength;
  if (body === null || bytes > CHANGE_DIFF_CACHE_MAX_BYTES) {
    logger.warn("Change diff too large to cache", { workspaceOid: entry.workspaceOid, bytes });
    try {
      await kv.delete(entryKey(projectId, branch, entry.workspaceOid));
    } catch (error) {
      logger.warn("KV error removing a superseded change diff cache entry", {
        workspaceOid: entry.workspaceOid,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return false;
  }
  try {
    await kv.put(entryKey(projectId, branch, entry.workspaceOid), body, {
      expirationTtl: TTL_SECONDS,
    });
    return true;
  } catch (error) {
    logger.warn("KV error writing change diff cache", {
      workspaceOid: entry.workspaceOid,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Refresh claims this isolate has handed out, per KV binding: key → expiry (ms).
 * KV has no compare-and-swap; concurrent requests usually share an isolate, so
 * this closes the race locally and the KV claim covers other isolates. The
 * same arrangement as `repo-view-cache.ts`.
 */
const localClaims = new WeakMap<KVNamespace, Map<string, number>>();

/** Claims `key` in this isolate: the expiry it installed, or null when held. */
function claimLocally(kv: KVNamespace, key: string): number | null {
  const now = Date.now();
  let claims = localClaims.get(kv);
  if (!claims) {
    claims = new Map();
    localClaims.set(kv, claims);
  }
  const expiresAt = claims.get(key);
  if (expiresAt !== undefined && expiresAt > now) return null;
  for (const [claimed, expiry] of claims) if (expiry <= now) claims.delete(claimed);
  const installed = now + REFRESH_CLAIM_TTL_SECONDS * 1000;
  claims.set(key, installed);
  return installed;
}

/** A claim from {@link claimChangeDiffRefreshFor}, to give back with {@link releaseChangeDiffRefresh}. */
export interface ChangeDiffRefreshClaim {
  key: string;
  /** Stored as the KV claim's value, so a release removes only its own claim. */
  token: string;
  /** This isolate's local claim expiry, for the same reason. */
  installed: number;
}

/**
 * Claims the right to recompute the diff to `workspaceOid` in the background
 * for the next {@link REFRESH_CLAIM_TTL_SECONDS}, so a burst of views of a
 * change whose project has moved on starts one pair of clones, not one each.
 *
 * Best-effort: viewers in different locations can both win, which costs a
 * duplicate refresh, never a wrong page. A KV failure answers false.
 */
export async function claimChangeDiffRefresh(
  kv: KVNamespace,
  projectId: string,
  branch: string,
  workspaceOid: string,
  logger: Logger,
): Promise<boolean> {
  return (await claimChangeDiffRefreshFor(kv, projectId, branch, workspaceOid, logger)) !== null;
}

/**
 * {@link claimChangeDiffRefresh}, answering the claim itself so the caller can
 * give it back once its work is done, or null when the refresh is held.
 */
export async function claimChangeDiffRefreshFor(
  kv: KVNamespace,
  projectId: string,
  branch: string,
  workspaceOid: string,
  logger: Logger,
): Promise<ChangeDiffRefreshClaim | null> {
  const key = refreshClaimKey(projectId, branch, workspaceOid);
  const installed = claimLocally(kv, key);
  if (installed === null) return null;
  try {
    if ((await kv.get(key)) === null) {
      const token = crypto.randomUUID();
      await kv.put(key, token, { expirationTtl: REFRESH_CLAIM_TTL_SECONDS });
      return { key, token, installed };
    }
  } catch (error) {
    logger.warn("KV error claiming change diff refresh", {
      workspaceOid,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // Not claimed: give the local claim back, so this isolate can claim as soon
  // as the shared claim lapses (or KV recovers) rather than a minute later. Only
  // if it is still this attempt's: a slow KV call can outlive it, and a later
  // attempt's claim must stand.
  const claims = localClaims.get(kv);
  if (claims?.get(key) === installed) claims.delete(key);
  return null;
}

/**
 * Give back a claim from {@link claimChangeDiffRefreshFor} once its work is
 * done (SI-152). A push builds the diff under the same claim the change page
 * uses, so holding it for the full minute would keep a page that sees the
 * project move on from starting its own refresh.
 *
 * Only this claim goes: the local one if it is still this attempt's, and the
 * KV one if it still holds this claim's token, so a claim another request
 * made after this one lapsed stands. KV has no compare-and-delete, so a claim
 * written between the read and the delete can still go, which costs at most a
 * duplicate refresh. Best-effort: a claim that can't be deleted lapses on its
 * own.
 */
export async function releaseChangeDiffRefresh(
  kv: KVNamespace,
  claim: ChangeDiffRefreshClaim,
  logger: Logger,
): Promise<void> {
  const claims = localClaims.get(kv);
  if (claims?.get(claim.key) === claim.installed) claims.delete(claim.key);
  try {
    if ((await kv.get(claim.key)) === claim.token) await kv.delete(claim.key);
  } catch (error) {
    logger.warn("KV error releasing change diff refresh", {
      key: claim.key,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
