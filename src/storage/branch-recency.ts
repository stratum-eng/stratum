/**
 * Orders a branch listing by when each branch was last committed to, newest
 * first, for the branch menu (SI-128).
 *
 * The ref advertisement that lists branches carries only each tip's oid, no
 * date. A commit's date never changes for a given oid, so each tip's
 * `committedAt` is read once through the Artifacts binding (`readCommit`) and
 * kept in one small KV entry per project. A page view then costs one KV read;
 * a tip it has not seen before costs a `readCommit`, and one KV write stores
 * what was learned.
 *
 * The menu is ordered by date only when every branch has one, so it never
 * claims to show the newest ten while some branch is unread. Up to
 * {@link MAX_TIP_READS} unseen tips are read while the page waits (the usual
 * case: a push moved a branch or two). More than that, as on a project's first
 * view, are read after the response through `waitUntil`, and that view keeps
 * name order; the next one is dated.
 *
 * Best-effort throughout: any failure (KV, the binding, one tip) leaves the
 * listing in the order it came in, never an error.
 */
import type { ArtifactsNamespace } from "../types";
import type { Logger } from "../utils/logger";
import { readNatively } from "./native-reads";

/** At most this many unseen tips are read while a page waits; more are read after it. */
export const MAX_TIP_READS = 20;
/** Tip reads in flight at once. */
const TIP_READ_CONCURRENCY = 5;

const TIP_DATES_VERSION = 1;
const TIP_DATES_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Commit time (Unix seconds) of each branch tip, by oid. */
export type TipDates = Record<string, number>;

/** Where tip dates are kept between page views. */
export type TipDateStore = {
  /** The stored dates (empty on a miss), or null when they could not be read. */
  get(): Promise<TipDates | null>;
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

/** The one KV key under which {@link kvTipDateStore} keeps a project's tip dates. */
export function tipDateStoreKey(scope: string): string {
  return `branch_tip_dates:v${TIP_DATES_VERSION}:${encodeURIComponent(scope)}`;
}

/**
 * A {@link TipDateStore} in KV, one entry per project, scoped by project id so
 * one project's branch tips are never read on another's behalf (the same rule
 * as `kvTreeListingCache`).
 */
export function kvTipDateStore(kv: KVNamespace, scope: string, logger: Logger): TipDateStore {
  const key = tipDateStoreKey(scope);
  return {
    async get() {
      let raw: string | null;
      try {
        raw = await kv.get(key);
      } catch (error) {
        logger.warn("Branch tip date read failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
      if (raw === null) return {};
      // A corrupt entry reads as a miss, so the next write replaces it.
      try {
        return parseTipDates(raw);
      } catch {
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
    const result = await readNatively("tip-date", artifacts, remote, logger, async (repo) => {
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
 * The dates to store: the stored and fresh ones for tips still advertised.
 * Dropping the rest keeps the entry bounded by the listing.
 */
function datesToKeep(branches: { oid: string }[], stored: TipDates, fresh: TipDates): TipDates {
  const dates: TipDates = {};
  for (const { oid } of branches) {
    const at = fresh[oid] ?? stored[oid];
    if (at !== undefined) dates[oid] = at;
  }
  return dates;
}

/** Whether `dates` differs from what is stored, so it is worth a write. */
function changed(stored: TipDates, dates: TipDates): boolean {
  const keys = Object.keys(dates);
  return (
    keys.length !== Object.keys(stored).length || keys.some((oid) => stored[oid] !== dates[oid])
  );
}

/**
 * The listing newest-committed first when every branch's date is known (see
 * the module comment), and in the order it came in otherwise. What it learns
 * is stored through `waitUntil` when the caller has one, so the page does not
 * wait on the write.
 */
export async function orderBranchesByRecency<T extends { name: string; oid: string }>(
  branches: T[],
  store: TipDateStore,
  read: TipDateReader,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<T[]> {
  if (branches.length < 2) return branches;
  const stored = await store.get();
  // Unreadable dates are not the same as no dates: reading every tip again on
  // each view of an outage would cost a read per branch for nothing.
  if (stored === null) return branches;
  const missing = [...new Set(branches.map((b) => b.oid))].filter(
    (oid) => !Object.hasOwn(stored, oid),
  );

  if (missing.length > MAX_TIP_READS) {
    // Too many to read while the page waits: read them all afterwards, and
    // keep name order until they are in.
    if (waitUntil) {
      waitUntil(
        read(missing).then(async (fresh) => {
          const dates = datesToKeep(branches, stored, fresh);
          if (changed(stored, dates)) await store.put(dates);
        }),
      );
    }
    return branches;
  }

  const fresh = await read(missing);
  const dates = datesToKeep(branches, stored, fresh);
  if (changed(stored, dates)) {
    const write = store.put(dates);
    if (waitUntil) waitUntil(write);
    else await write;
  }
  return branches.every((b) => Object.hasOwn(dates, b.oid))
    ? sortByTipDate(branches, dates)
    : branches;
}
