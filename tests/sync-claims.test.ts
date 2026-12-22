/**
 * The sync claim in D1 (src/storage/sync-claims.ts, SI-377), against a real
 * SQLite engine with every production migration applied. Each step is one
 * statement, so the tests check what each statement decides.
 */
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SYNC_IN_PROGRESS_TTL_MS } from "../src/storage/sync";
import { claimSync, releaseSyncClaim } from "../src/storage/sync-claims";
import type { Logger } from "../src/utils/logger";
import { makeSqliteD1, makeThrowingD1 } from "./helpers/sqlite-d1";

const NS = "@acme";
const SLUG = "web";
const NOW = Date.parse("2026-12-22T08:00:00.000Z");

function makeLogger(): Logger & { warn: ReturnType<typeof vi.fn> } {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => logger,
  };
  return logger as unknown as Logger & { warn: ReturnType<typeof vi.fn> };
}

/** A D1 whose `prepare` throws a value that is not an Error. */
const throwsNonError = {
  prepare: () => {
    throw "not an Error";
  },
} as unknown as D1Database;

let db: D1Database;
let raw: DatabaseSync;
let logger: ReturnType<typeof makeLogger>;

function holder(): { claimed_by: string; claimed_at_ms: number } | undefined {
  return raw
    .prepare("SELECT claimed_by, claimed_at_ms FROM sync_claims WHERE namespace = ? AND slug = ?")
    .get(NS, SLUG) as { claimed_by: string; claimed_at_ms: number } | undefined;
}

beforeEach(() => {
  const handle = makeSqliteD1();
  db = handle.db;
  raw = handle.raw;
  logger = makeLogger();
});

describe("claimSync", () => {
  it("takes a free claim", async () => {
    expect(await claimSync(db, NS, SLUG, "job_a", logger, NOW)).toBe("claimed");
    expect(holder()).toEqual({ claimed_by: "job_a", claimed_at_ms: NOW });
  });

  it("refuses while another job holds a live claim, and leaves that claim as it was", async () => {
    await claimSync(db, NS, SLUG, "job_a", logger, NOW);
    expect(await claimSync(db, NS, SLUG, "job_b", logger, NOW + 1000)).toBe("held");
    expect(holder()).toEqual({ claimed_by: "job_a", claimed_at_ms: NOW });
  });

  it("lets two claims for the same path settle on exactly one job", async () => {
    const results = await Promise.all([
      claimSync(db, NS, SLUG, "job_a", logger, NOW),
      claimSync(db, NS, SLUG, "job_b", logger, NOW),
    ]);
    expect(results.filter((r) => r === "claimed")).toHaveLength(1);
    expect(results.filter((r) => r === "held")).toHaveLength(1);
  });

  it("refreshes the job's own claim", async () => {
    await claimSync(db, NS, SLUG, "job_a", logger, NOW);
    expect(await claimSync(db, NS, SLUG, "job_a", logger, NOW + 60_000)).toBe("claimed");
    expect(holder()).toEqual({ claimed_by: "job_a", claimed_at_ms: NOW + 60_000 });
  });

  it("takes over a claim once it is as old as the time limit, and not a moment before", async () => {
    await claimSync(db, NS, SLUG, "job_a", logger, NOW);
    expect(await claimSync(db, NS, SLUG, "job_b", logger, NOW + SYNC_IN_PROGRESS_TTL_MS - 1)).toBe(
      "held",
    );
    expect(await claimSync(db, NS, SLUG, "job_b", logger, NOW + SYNC_IN_PROGRESS_TTL_MS)).toBe(
      "claimed",
    );
    expect(holder()?.claimed_by).toBe("job_b");
  });

  it("keeps each project path's claim apart", async () => {
    await claimSync(db, NS, SLUG, "job_a", logger, NOW);
    expect(await claimSync(db, NS, "api", "job_b", logger, NOW)).toBe("claimed");
    expect(await claimSync(db, "@other", SLUG, "job_c", logger, NOW)).toBe("claimed");
  });

  it("answers unknown, and logs, when D1 fails", async () => {
    expect(await claimSync(makeThrowingD1(), NS, SLUG, "job_a", logger, NOW)).toBe("unknown");
    expect(logger.warn).toHaveBeenCalledWith(
      "Could not take the sync claim",
      expect.objectContaining({ namespace: NS, slug: SLUG, jobId: "job_a" }),
    );
  });

  it("logs a thrown value that is not an Error as text", async () => {
    expect(await claimSync(throwsNonError, NS, SLUG, "job_a", logger, NOW)).toBe("unknown");
    expect(logger.warn.mock.calls[0]?.[1]).toMatchObject({ error: "not an Error" });
  });

  it("defaults the time to now", async () => {
    const before = Date.now();
    await claimSync(db, NS, SLUG, "job_a", logger);
    expect(holder()?.claimed_at_ms).toBeGreaterThanOrEqual(before);
  });
});

describe("releaseSyncClaim", () => {
  it("releases the job's own claim", async () => {
    await claimSync(db, NS, SLUG, "job_a", logger, NOW);
    expect(await releaseSyncClaim(db, NS, SLUG, "job_a", logger)).toBe(true);
    expect(holder()).toBeUndefined();
  });

  // SI-377's race: the older job checked the claim was its own, a newer sync
  // then took it, and the older job's release cleared the newer claim. The
  // release is now the check, so it can only remove the older job's own row.
  it("leaves a newer sync's claim when an older job releases", async () => {
    await claimSync(db, NS, SLUG, "job_old", logger, NOW);
    await claimSync(db, NS, SLUG, "job_new", logger, NOW + SYNC_IN_PROGRESS_TTL_MS);
    expect(await releaseSyncClaim(db, NS, SLUG, "job_old", logger)).toBe(false);
    expect(holder()?.claimed_by).toBe("job_new");
  });

  it("answers false when there is no claim", async () => {
    expect(await releaseSyncClaim(db, NS, SLUG, "job_a", logger)).toBe(false);
  });

  it("answers false, and logs, when D1 fails", async () => {
    expect(await releaseSyncClaim(makeThrowingD1(), NS, SLUG, "job_a", logger)).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      "Could not release the sync claim; it will lapse",
      expect.objectContaining({ jobId: "job_a" }),
    );
  });

  it("logs a thrown value that is not an Error as text", async () => {
    expect(await releaseSyncClaim(throwsNonError, NS, SLUG, "job_a", logger)).toBe(false);
    expect(logger.warn.mock.calls[0]?.[1]).toMatchObject({ error: "not an Error" });
  });
});
