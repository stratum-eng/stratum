/**
 * The metrics storage queries (src/storage/metrics.ts) run against a real
 * SQLite engine with every production migration applied (makeSqliteD1), so the
 * INSERTs and the aggregate SELECTs are checked against the real schema. Error
 * paths use a D1 that throws, or one that answers in a shape a healthy database
 * never does (a failed `all`, rows missing), to reach the fallbacks.
 */
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  commitPhasesFromSpans,
  getCommitMetrics,
  getMetricsSummary,
  getQueueDepth,
  recordCommitMetrics,
  recordImportCancelled,
  recordImportCompleted,
  recordImportFailed,
  recordImportStarted,
  recordMetric,
} from "../src/storage/metrics";
import { AppError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { makeSqliteD1, makeThrowingD1 } from "./helpers/sqlite-d1";

function makeLogger(): Logger & { error: ReturnType<typeof vi.fn> } {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => logger,
  };
  return logger as unknown as Logger & { error: ReturnType<typeof vi.fn> };
}

/** SQLite's own CURRENT_TIMESTAMP format, `days` days before now (UTC). */
function sqliteTimestampDaysAgo(days: number): string {
  const d = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 19).replace("T", " ");
}

/** A D1 whose `prepare` throws a non-Error value, for the `instanceof Error` fallback. */
function makeThrowingNonErrorD1(): D1Database {
  return {
    prepare: () => {
      throw "not an Error";
    },
  } as unknown as D1Database;
}

/**
 * Wraps a working D1 so that the Nth `run()` (1-based) throws. Everything else
 * passes through, so a test can fail the second of two inserts.
 */
function failNthRun(db: D1Database, n: number): D1Database {
  let runs = 0;
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement =>
    ({
      bind: (...args: unknown[]) => wrap(stmt.bind(...args)),
      run: async () => {
        runs += 1;
        if (runs === n) throw new Error(`run ${n} failed`);
        return stmt.run();
      },
      first: () => stmt.first(),
      all: () => stmt.all(),
    }) as unknown as D1PreparedStatement;
  return { prepare: (sql: string) => wrap(db.prepare(sql)) } as unknown as D1Database;
}

/** A D1 whose reads answer with the given `all` and `first` payloads, whatever the SQL. */
function makeAnsweringD1(answer: { all: unknown; first: unknown }): D1Database {
  const stmt = {
    bind: () => stmt,
    run: async () => ({ success: true, meta: {} }),
    all: async () => answer.all,
    first: async () => answer.first,
  };
  return { prepare: () => stmt } as unknown as D1Database;
}

let db: D1Database;
let raw: DatabaseSync;
let logger: ReturnType<typeof makeLogger>;

beforeEach(() => {
  ({ db, raw } = makeSqliteD1());
  logger = makeLogger();
});

function importMetricRows() {
  return raw
    .prepare("SELECT metric_type, namespace, slug, value FROM import_metrics ORDER BY id")
    .all() as Array<{
    metric_type: string;
    namespace: string | null;
    slug: string | null;
    value: number;
  }>;
}

function insertImportMetric(type: string, recordedAt: string, value = 1): void {
  raw
    .prepare(
      "INSERT INTO import_metrics (metric_type, namespace, slug, value, recorded_at) VALUES (?, 'acme', 'web', ?, ?)",
    )
    .run(type, value, recordedAt);
}

function insertFailedImport(errorType: string, createdAt: string): void {
  raw
    .prepare(
      "INSERT INTO failed_imports (namespace, slug, error_type, error_message, created_at) VALUES ('acme', 'web', ?, 'msg', ?)",
    )
    .run(errorType, createdAt);
}

describe("recordMetric", () => {
  it("writes one row, with NULL namespace and slug when they are not given", async () => {
    const result = await recordMetric(db, { metricType: "import_queue_depth", value: 3 }, logger);

    expect(result).toEqual({ success: true, data: undefined });
    expect(importMetricRows()).toEqual([
      { metric_type: "import_queue_depth", namespace: null, slug: null, value: 3 },
    ]);
    const recordedAt = raw.prepare("SELECT recorded_at FROM import_metrics").get() as {
      recorded_at: string;
    };
    expect(recordedAt.recorded_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it("writes the namespace, slug and value it is given", async () => {
    const result = await recordMetric(
      db,
      { metricType: "import_duration_ms", namespace: "acme", slug: "web", value: 1234.5 },
      logger,
    );

    expect(result.success).toBe(true);
    expect(importMetricRows()).toEqual([
      { metric_type: "import_duration_ms", namespace: "acme", slug: "web", value: 1234.5 },
    ]);
    expect(logger.debug).toHaveBeenCalledWith("Import metric recorded", {
      type: "import_duration_ms",
      namespace: "acme",
      slug: "web",
      value: 1234.5,
    });
  });

  it("returns a STORAGE_ERROR, without throwing, when D1 fails", async () => {
    const result = await recordMetric(
      makeThrowingD1("d1 down"),
      { metricType: "import_started", value: 1 },
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(AppError);
    expect(result.error.code).toBe("STORAGE_ERROR");
    expect(result.error.statusCode).toBe(500);
    expect(logger.error).toHaveBeenCalledWith("Failed to record import metric", expect.any(Error));
  });

  it("logs no error object when D1 throws something that is not an Error", async () => {
    const result = await recordMetric(
      makeThrowingNonErrorD1(),
      { metricType: "import_started", value: 1 },
      logger,
    );

    expect(result.success).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("Failed to record import metric", undefined);
  });
});

describe("import lifecycle recorders", () => {
  it("record started, failed and cancelled as one row of value 1 each", async () => {
    expect((await recordImportStarted(db, "acme", "web", logger)).success).toBe(true);
    expect((await recordImportFailed(db, "acme", "web", "clone_failed", logger)).success).toBe(
      true,
    );
    expect((await recordImportCancelled(db, "acme", "web", logger)).success).toBe(true);

    expect(importMetricRows()).toEqual([
      { metric_type: "import_started", namespace: "acme", slug: "web", value: 1 },
      { metric_type: "import_failed", namespace: "acme", slug: "web", value: 1 },
      { metric_type: "import_cancelled", namespace: "acme", slug: "web", value: 1 },
    ]);
  });

  it("record a completion as a completed row and a duration row", async () => {
    const result = await recordImportCompleted(db, "acme", "web", 4200, logger);

    expect(result.success).toBe(true);
    expect(importMetricRows()).toEqual([
      { metric_type: "import_completed", namespace: "acme", slug: "web", value: 1 },
      { metric_type: "import_duration_ms", namespace: "acme", slug: "web", value: 4200 },
    ]);
  });

  it("stop before the duration row when the completed row fails", async () => {
    const result = await recordImportCompleted(failNthRun(db, 1), "acme", "web", 4200, logger);

    expect(result.success).toBe(false);
    expect(importMetricRows()).toEqual([]);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("return the error when the duration row fails after the completed row", async () => {
    const result = await recordImportCompleted(failNthRun(db, 2), "acme", "web", 4200, logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("STORAGE_ERROR");
    expect(importMetricRows()).toEqual([
      { metric_type: "import_completed", namespace: "acme", slug: "web", value: 1 },
    ]);
  });

  it("return a STORAGE_ERROR from each recorder when D1 fails", async () => {
    const broken = makeThrowingD1();
    const results = await Promise.all([
      recordImportStarted(broken, "acme", "web", logger),
      recordImportCompleted(broken, "acme", "web", 1, logger),
      recordImportFailed(broken, "acme", "web", "x", logger),
      recordImportCancelled(broken, "acme", "web", logger),
    ]);

    for (const result of results) {
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
    }
  });
});

describe("getMetricsSummary", () => {
  it("answers an empty database with zeros", async () => {
    const result = await getMetricsSummary(db, logger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    const zeroWindow = { started: 0, completed: 0, failed: 0, cancelled: 0 };
    expect(result.data).toEqual({
      totalStarted: 0,
      totalCompleted: 0,
      totalFailed: 0,
      totalCancelled: 0,
      successRate: 0,
      failureRate: 0,
      averageDurationMs: 0,
      last24h: zeroWindow,
      last7d: zeroWindow,
      last30d: zeroWindow,
      errorTypes: [],
    });
  });

  it("totals, rates, average duration and windows from real rows", async () => {
    // Recorded now, through the storage layer (CURRENT_TIMESTAMP).
    await recordImportStarted(db, "acme", "web", logger);
    await recordImportStarted(db, "acme", "api", logger);
    await recordImportCompleted(db, "acme", "web", 1000, logger);
    await recordImportFailed(db, "acme", "api", "clone_failed", logger);
    // Older rows, in SQLite's own timestamp format, whole days from any boundary.
    insertImportMetric("import_started", sqliteTimestampDaysAgo(3));
    insertImportMetric("import_completed", sqliteTimestampDaysAgo(3));
    insertImportMetric("import_duration_ms", sqliteTimestampDaysAgo(3), 2001);
    insertImportMetric("import_cancelled", sqliteTimestampDaysAgo(10));
    insertImportMetric("import_started", sqliteTimestampDaysAgo(40));
    // Not a lifecycle metric: never counted in the totals.
    insertImportMetric("import_queue_depth", sqliteTimestampDaysAgo(0), 99);

    const result = await getMetricsSummary(db, logger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    const s = result.data;
    expect(s.totalStarted).toBe(4);
    expect(s.totalCompleted).toBe(2);
    expect(s.totalFailed).toBe(1);
    expect(s.totalCancelled).toBe(1);
    // 2 completed of 4 finished; 1 failed of 4.
    expect(s.successRate).toBe(50);
    expect(s.failureRate).toBe(25);
    // AVG(1000, 2001) = 1500.5, rounded.
    expect(s.averageDurationMs).toBe(1501);
    expect(s.last24h).toEqual({ started: 2, completed: 1, failed: 1, cancelled: 0 });
    expect(s.last7d).toEqual({ started: 3, completed: 2, failed: 1, cancelled: 0 });
    expect(s.last30d).toEqual({ started: 3, completed: 2, failed: 1, cancelled: 1 });
  });

  it("counts rows from the first day of each window, stored in SQLite's own format (SI-376)", async () => {
    // Each pair straddles a boundary by an hour or more, and each "inside" row
    // falls on the window's first UTC day, which a text comparison against an
    // ISO boundary used to drop (a space sorts before "T").
    insertImportMetric("import_started", sqliteTimestampDaysAgo(23 / 24));
    insertImportMetric("import_completed", sqliteTimestampDaysAgo(25 / 24));
    insertImportMetric("import_failed", sqliteTimestampDaysAgo(6.5));
    insertImportMetric("import_cancelled", sqliteTimestampDaysAgo(7 + 1 / 24));
    insertImportMetric("import_started", sqliteTimestampDaysAgo(29.5));
    insertImportMetric("import_completed", sqliteTimestampDaysAgo(30 + 1 / 24));

    const result = await getMetricsSummary(db, logger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.last24h).toEqual({ started: 1, completed: 0, failed: 0, cancelled: 0 });
    expect(result.data.last7d).toEqual({ started: 1, completed: 1, failed: 1, cancelled: 0 });
    expect(result.data.last30d).toEqual({ started: 2, completed: 1, failed: 1, cancelled: 1 });
  });

  it("lists error types from the first day of the 30-day window, and none older (SI-376)", async () => {
    insertFailedImport("inside", sqliteTimestampDaysAgo(29.5));
    insertFailedImport("outside", sqliteTimestampDaysAgo(30 + 1 / 24));

    const result = await getMetricsSummary(db, logger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.errorTypes).toEqual([{ errorType: "inside", count: 1 }]);
  });

  it("lists the top ten error types of the last 30 days, most frequent first", async () => {
    const recent = sqliteTimestampDaysAgo(1);
    for (let i = 0; i < 3; i++) insertFailedImport("clone_failed", recent);
    for (let i = 0; i < 2; i++) insertFailedImport("timeout", recent);
    // Eleven more single-occurrence types, so the LIMIT 10 has to cut.
    for (let i = 0; i < 11; i++) insertFailedImport(`rare_${String(i).padStart(2, "0")}`, recent);
    // Older than 30 days: out of the window, however frequent.
    for (let i = 0; i < 5; i++) insertFailedImport("ancient", sqliteTimestampDaysAgo(45));

    const result = await getMetricsSummary(db, logger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    const { errorTypes } = result.data;
    expect(errorTypes).toHaveLength(10);
    expect(errorTypes[0]).toEqual({ errorType: "clone_failed", count: 3 });
    expect(errorTypes[1]).toEqual({ errorType: "timeout", count: 2 });
    expect(errorTypes.slice(2).every((e) => e.count === 1 && e.errorType.startsWith("rare_"))).toBe(
      true,
    );
    expect(errorTypes.some((e) => e.errorType === "ancient")).toBe(false);
  });

  it("returns a STORAGE_ERROR when the totals query reports failure", async () => {
    const result = await getMetricsSummary(
      makeAnsweringD1({ all: { success: false, results: [] }, first: null }),
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("STORAGE_ERROR");
    expect(logger.error).toHaveBeenCalledWith("Failed to get metrics summary", expect.any(Error));
  });

  it("treats missing result rows and a missing average as zero", async () => {
    const result = await getMetricsSummary(
      makeAnsweringD1({ all: { success: true }, first: null }),
      logger,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.totalStarted).toBe(0);
    expect(result.data.last30d).toEqual({ started: 0, completed: 0, failed: 0, cancelled: 0 });
    expect(result.data.averageDurationMs).toBe(0);
    expect(result.data.errorTypes).toEqual([]);
  });

  it("returns a STORAGE_ERROR, without throwing, when D1 fails", async () => {
    const result = await getMetricsSummary(makeThrowingD1(), logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(AppError);
    expect(result.error.code).toBe("STORAGE_ERROR");
  });

  it("logs no error object when D1 throws something that is not an Error", async () => {
    const result = await getMetricsSummary(makeThrowingNonErrorD1(), logger);

    expect(result.success).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("Failed to get metrics summary", undefined);
  });
});

describe("commitPhasesFromSpans", () => {
  it("keeps the known phases, zero included, and drops unknown keys", () => {
    expect(
      commitPhasesFromSpans({ tokenMintMs: 0, mergeMs: 12.5, somethingElse: 7, pushMs: 3 }),
    ).toEqual({ tokenMintMs: 0, mergeMs: 12.5, pushMs: 3 });
  });

  it("returns an empty object for no spans", () => {
    expect(commitPhasesFromSpans({})).toEqual({});
  });
});

describe("recordCommitMetrics against the real schema", () => {
  it("writes every column it is given", async () => {
    const result = await recordCommitMetrics(
      db,
      {
        project: "acme/web",
        projectId: "proj-uuid-1",
        changeId: "chg_1",
        outcome: "cold_fallback",
        conflictMode: "same",
        concurrencyN: 4,
        phases: {
          tokenMintMs: 1,
          projectCloneMs: 2,
          workspaceFetchMs: 3,
          mergeMs: 4,
          pushMs: 5,
          refAdvanceMs: 6,
          d1UpdateMs: 7,
          provenanceMs: 8,
        },
        totalMs: 40,
      },
      logger,
    );

    expect(result.success).toBe(true);
    expect(raw.prepare("SELECT * FROM commit_metrics").get()).toMatchObject({
      project: "acme/web",
      project_id: "proj-uuid-1",
      change_id: "chg_1",
      outcome: "cold_fallback",
      conflict_mode: "same",
      concurrency_n: 4,
      token_mint_ms: 1,
      project_clone_ms: 2,
      workspace_fetch_ms: 3,
      merge_ms: 4,
      push_ms: 5,
      ref_advance_ms: 6,
      d1_update_ms: 7,
      provenance_ms: 8,
      total_ms: 40,
    });
  });

  it("writes NULL for the optional fields and phases that did not run", async () => {
    const result = await recordCommitMetrics(
      db,
      { project: "acme/web", changeId: "chg_2", outcome: "fast_forward", phases: {}, totalMs: 9 },
      logger,
    );

    expect(result.success).toBe(true);
    expect(raw.prepare("SELECT * FROM commit_metrics").get()).toMatchObject({
      project_id: null,
      conflict_mode: null,
      concurrency_n: null,
      token_mint_ms: null,
      project_clone_ms: null,
      provenance_ms: null,
      total_ms: 9,
    });
  });

  it("logs no error object when D1 throws something that is not an Error", async () => {
    const result = await recordCommitMetrics(
      makeThrowingNonErrorD1(),
      { project: "p", changeId: "c", outcome: "squash", phases: {}, totalMs: 1 },
      logger,
    );

    expect(result.success).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("Failed to record commit metric", undefined);
  });
});

describe("getCommitMetrics against the real schema", () => {
  const zeroStat = { avg: 0, p50: 0, p95: 0, count: 0 };

  it("answers an empty table with zero counts and zero stats", async () => {
    const result = await getCommitMetrics(db, logger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.count).toBe(0);
    expect(result.data.outcomes).toEqual({ fast_forward: 0, cold_fallback: 0, squash: 0 });
    expect(result.data.total).toEqual(zeroStat);
    for (const stat of Object.values(result.data.phases)) expect(stat).toEqual(zeroStat);
  });

  it("summarises outcomes and phases, skipping NULL phases and unknown outcomes", async () => {
    for (const [outcome, total, merge] of [
      ["fast_forward", 10, 1],
      ["fast_forward", 20, null],
      ["squash", 30, 3],
    ] as const) {
      await recordCommitMetrics(
        db,
        {
          project: "acme/web",
          changeId: `chg_${total}`,
          outcome,
          phases: merge === null ? {} : { mergeMs: merge },
          totalMs: total,
        },
        logger,
      );
    }
    // A row an older writer left with an outcome the summary does not know.
    raw
      .prepare(
        "INSERT INTO commit_metrics (project, change_id, outcome, total_ms) VALUES ('acme/web', 'chg_x', 'rebase', 40)",
      )
      .run();

    const result = await getCommitMetrics(db, logger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    const s = result.data;
    expect(s.count).toBe(4);
    expect(s.outcomes).toEqual({ fast_forward: 2, cold_fallback: 0, squash: 1 });
    expect(s.total).toEqual({ avg: 25, p50: 20, p95: 40, count: 4 });
    expect(s.phases.mergeMs).toEqual({ avg: 2, p50: 1, p95: 3, count: 2 });
    expect(s.phases.pushMs).toEqual(zeroStat);
  });

  it("reads only the most recent rows up to the limit", async () => {
    for (const total of [1, 2, 3]) {
      await recordCommitMetrics(
        db,
        { project: "p", changeId: `c${total}`, outcome: "squash", phases: {}, totalMs: total },
        logger,
      );
    }

    const result = await getCommitMetrics(db, logger, 2);

    expect(result.success).toBe(true);
    if (!result.success) return;
    // Same recorded_at second, so id DESC breaks the tie: the last two writes.
    expect(result.data.count).toBe(2);
    expect(result.data.total).toEqual({ avg: 2.5, p50: 2, p95: 3, count: 2 });
  });

  it("treats a missing result set as no rows and ignores NaN totals", async () => {
    const empty = await getCommitMetrics(makeAnsweringD1({ all: {}, first: null }), logger);
    expect(empty.success).toBe(true);
    if (empty.success) expect(empty.data.count).toBe(0);

    const nanRow = {
      outcome: "squash",
      total_ms: Number.NaN,
      token_mint_ms: null,
      project_clone_ms: null,
      workspace_fetch_ms: null,
      merge_ms: null,
      push_ms: null,
      ref_advance_ms: null,
      d1_update_ms: null,
      provenance_ms: null,
    };
    const withNaN = await getCommitMetrics(
      makeAnsweringD1({ all: { success: true, results: [nanRow] }, first: null }),
      logger,
    );
    expect(withNaN.success).toBe(true);
    if (!withNaN.success) return;
    expect(withNaN.data.count).toBe(1);
    expect(withNaN.data.total).toEqual(zeroStat);
  });

  it("returns a STORAGE_ERROR when D1 fails", async () => {
    const result = await getCommitMetrics(makeThrowingD1(), logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("STORAGE_ERROR");
    expect(logger.error).toHaveBeenCalledWith("Failed to get commit metrics", expect.any(Error));
  });

  it("logs no error object when D1 throws something that is not an Error", async () => {
    const result = await getCommitMetrics(makeThrowingNonErrorD1(), logger);

    expect(result.success).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("Failed to get commit metrics", undefined);
  });
});

describe("getQueueDepth", () => {
  function insertJob(id: string, status: string): void {
    raw
      .prepare(
        "INSERT INTO import_jobs (id, project_id, namespace, slug, status, source_url, branch) VALUES (?, 'proj', 'acme', ?, ?, 'https://example.com/acme/web.git', 'main')",
      )
      .run(id, id, status);
  }

  it("is zero with no import jobs", async () => {
    expect(await getQueueDepth(db, logger)).toEqual({ success: true, data: 0 });
  });

  it("counts queued, cloning, processing, cancelling and syncing jobs only", async () => {
    insertJob("j1", "queued");
    insertJob("j2", "cloning");
    insertJob("j3", "processing");
    insertJob("j4", "cancelling");
    insertJob("j5", "syncing");
    insertJob("j6", "completed");
    insertJob("j7", "failed");
    insertJob("j8", "cancelled");
    // Declared in ImportStatus but never written; left out to match the index.
    insertJob("j9", "checking");

    expect(await getQueueDepth(db, logger)).toEqual({ success: true, data: 5 });
  });

  it("reads the active-imports partial index", () => {
    const plan = raw
      .prepare(
        "EXPLAIN QUERY PLAN SELECT COUNT(*) as count FROM import_jobs WHERE status IN ('queued', 'cloning', 'processing', 'cancelling', 'syncing')",
      )
      .all() as Array<{ detail: string }>;
    expect(plan.map((r) => r.detail).join(" ")).toContain("idx_import_jobs_status");
  });

  it("is zero when the count query returns no row", async () => {
    expect(await getQueueDepth(makeAnsweringD1({ all: {}, first: null }), logger)).toEqual({
      success: true,
      data: 0,
    });
  });

  it("returns a STORAGE_ERROR when D1 fails", async () => {
    const result = await getQueueDepth(makeThrowingD1(), logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("STORAGE_ERROR");
    expect(logger.error).toHaveBeenCalledWith("Failed to get queue depth", expect.any(Error));
  });

  it("logs no error object when D1 throws something that is not an Error", async () => {
    const result = await getQueueDepth(makeThrowingNonErrorD1(), logger);

    expect(result.success).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("Failed to get queue depth", undefined);
  });
});
