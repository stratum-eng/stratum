/**
 * Orders a branch listing by when each branch was last committed to, newest
 * first, for the branch menu (SI-128).
 *
 * The ref advertisement that lists branches carries only each tip's oid, no
 * date. A commit's date never changes for a given oid, so each tip's
 * `committedAt` is read once through the Artifacts binding (`readCommit`) and
 * kept in one small KV entry per project. A page view then costs one KV read;
 * only a branch tip it has not seen before costs a `readCommit`, at most
 * {@link MAX_TIP_READS} of them per view, and one KV write when anything new
 * was read. A branch whose date is not known yet (a read failed, or it is past
 * the per-view cap) sorts after the dated ones in name order, and the next view
 * fills it in.
 *
 * Best-effort throughout: any failure leaves the listing in the order it came
 * in, never an error.
 */
import type { ArtifactsNamespace } from "../types";
import type { Logger } from "../utils/logger";
import { withNativeRepo } from "./native-reads";

/** At most this many tip commits are read on one page view. */
export const MAX_TIP_READS = 20;
/** Tip reads in flight at once. */
const TIP_READ_CONCURRENCY = 5;

const TIP_DATES_VERSION = 1;
const TIP_DATES_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Commit time (Unix seconds) of each branch tip, by oid. */
export type TipDates = Record<string, number>;

/** Where tip dates are kept between page views. */
export type TipDateStore = {
  /** The stored dates, or an empty map on a miss or any failure. */
  get(): Promise<TipDates>;
  /** Best-effort store; never throws. */
  put(dates: TipDates): Promise<void>;
};

function parseTipDates(raw: string): TipDates {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const dates: TipDates = {};
  for (const [oid, at] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof at === "number" && Number.isFinite(at)) dates[oid] = at;
  }
  return dates;
}

/**
 * A {@link TipDateStore} in KV, one entry per project, scoped by project id so
 * one project's branch tips are never read on another's behalf (the same rule
 * as `kvTreeListingCache`).
 */
export function kvTipDateStore(kv: KVNamespace, scope: string, logger: Logger): TipDateStore {
  const key = `branch_tip_dates:v${TIP_DATES_VERSION}:${encodeURIComponent(scope)}`;
  return {
    async get() {
      try {
        const raw = await kv.get(key);
        return raw === null ? {} : parseTipDates(raw);
      } catch (error) {
        logger.warn("Branch tip date read failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return {};
      }
    },
    async put(dates) {
      try {
        await kv.put(key, JSON.stringify(dates), { expirationTtl: TIP_DATES_TTL_SECONDS });
      } catch (error) {
        logger.warn("Branch tip date write failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

/** Reads each oid's commit time through the binding; an oid it can't read is left out. */
export type TipDateReader = (oids: string[]) => Promise<TipDates>;

/** A {@link TipDateReader} over the Artifacts repo behind `remote`. */
export function nativeTipDateReader(
  artifacts: ArtifactsNamespace,
  remote: string,
  logger: Logger,
): TipDateReader {
  return async (oids) => {
    if (oids.length === 0) return {};
    const result = await withNativeRepo(artifacts, remote, logger, async (repo) => {
      const dates: TipDates = {};
      let next = 0;
      const worker = async () => {
        while (next < oids.length) {
          const oid = oids[next++] as string;
          try {
            const commit = await repo.readCommit(oid);
            if (commit && Number.isFinite(commit.committedAt)) dates[oid] = commit.committedAt;
          } catch {
            // One unreadable tip leaves that branch undated, not the menu unsorted.
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(TIP_READ_CONCURRENCY, oids.length) }, worker),
      );
      return dates;
    });
    return result.success ? result.data : {};
  };
}

/**
 * Branches newest-committed first; undated ones after them, by name. Ties keep
 * name order, so the menu reads the same on every view.
 */
export function sortByTipDate<T extends { name: string; oid: string }>(
  branches: T[],
  dates: TipDates,
): T[] {
  return [...branches].sort((a, b) => {
    const da = dates[a.oid];
    const db = dates[b.oid];
    if (da !== undefined && db !== undefined && da !== db) return db - da;
    if (da !== undefined && db === undefined) return -1;
    if (da === undefined && db !== undefined) return 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * The listing ordered by tip date, reading at most {@link MAX_TIP_READS} new
 * tips and storing what it learned (through `waitUntil` when the caller has
 * one, so the page does not wait on the write). Stored dates for tips no
 * longer advertised are dropped, which keeps the entry bounded by the listing.
 */
export async function orderBranchesByRecency<T extends { name: string; oid: string }>(
  branches: T[],
  store: TipDateStore,
  read: TipDateReader,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<T[]> {
  if (branches.length < 2) return branches;
  const stored = await store.get();
  const missing = [...new Set(branches.map((b) => b.oid))].filter(
    (oid) => !Object.hasOwn(stored, oid),
  );
  const fresh = await read(missing.slice(0, MAX_TIP_READS));

  const dates: TipDates = {};
  for (const branch of branches) {
    const at = fresh[branch.oid] ?? stored[branch.oid];
    if (at !== undefined) dates[branch.oid] = at;
  }

  const dropped = Object.keys(stored).some((oid) => !Object.hasOwn(dates, oid));
  if (Object.keys(fresh).length > 0 || dropped) {
    const write = store.put(dates);
    if (waitUntil) waitUntil(write);
    else await write;
  }
  return sortByTipDate(branches, dates);
}
