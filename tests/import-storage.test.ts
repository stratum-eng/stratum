import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cancelImportJob,
  cleanupOldImports,
  createImportJob,
  deleteImportJob,
  deleteImportJobById,
  getImportById,
  getImportProgress,
  getLatestImportDepth,
  isImportCancelled,
  isImportJobGone,
  listActiveImports,
  recoverStalledImport,
  STALLED_THRESHOLD_MS,
  updateImportProgress,
  updateImportProgressById,
  updateImportStatus,
} from "../src/storage/imports";
import type { ImportStatus } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeSqliteD1, makeThrowingD1 } from "./helpers/sqlite-d1";

/**
 * Storage-level coverage for src/storage/imports.ts (SI-308), run against the
 * real SQLite D1 harness with every migration applied. The route- and
 * queue-level suites reach the happy paths; these pin the branches they don't:
 * missing rows, status transitions, malformed stored JSON, optimistic-locking
 * retries, and storage failures surfacing as `err` results instead of throws.
 */

function makeLogger() {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn((): Logger => logger),
  };
  return logger;
}

let logger = makeLogger();
const open: DatabaseSync[] = [];

afterEach(() => {
  for (const raw of open.splice(0)) raw.close();
  logger = makeLogger();
  vi.restoreAllMocks();
});

function freshDb() {
  const handle = makeSqliteD1();
  open.push(handle.raw);
  return handle;
}

function jobParams(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    projectId: "prj_1",
    namespace: "@acme",
    slug: "widgets",
    sourceUrl: "https://github.com/acme/widgets",
    branch: "main",
    ...overrides,
  };
}

async function seed(db: D1Database, id: string, overrides: Record<string, unknown> = {}) {
  const created = await createImportJob(db, jobParams(id, overrides), logger);
  if (!created.success) throw created.error;
  return created.data;
}

function setColumns(
  raw: DatabaseSync,
  id: string,
  columns: Record<string, string | number | null>,
) {
  const keys = Object.keys(columns);
  raw
    .prepare(`UPDATE import_jobs SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`)
    .run(...keys.map((k) => columns[k] ?? null), id);
}

type Kind = "run" | "first" | "all";

/**
 * Wraps a working D1 so a test can step in just before a statement executes:
 * throw (a storage failure at that exact point), mutate the underlying rows (a
 * concurrent writer), or rewrite what `run()` reports. `call` counts executed
 * statements from 1 so a hook can target "the second read" and so on.
 */
function interceptD1(
  db: D1Database,
  hooks: {
    before?: (sql: string, kind: Kind, call: number) => void;
    runResult?: (sql: string, result: unknown) => unknown;
  },
): D1Database {
  let call = 0;
  // biome-ignore lint/suspicious/noExplicitAny: wrapping the harness's untyped statement
  const wrap = (stmt: any, sql: string): any => ({
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    run: async () => {
      hooks.before?.(sql, "run", ++call);
      const result = await stmt.run();
      return hooks.runResult ? hooks.runResult(sql, result) : result;
    },
    first: async () => {
      hooks.before?.(sql, "first", ++call);
      return stmt.first();
    },
    all: async () => {
      hooks.before?.(sql, "all", ++call);
      return stmt.all();
    },
  });
  return {
    prepare: (sql: string) => wrap(db.prepare(sql), sql),
  } as unknown as D1Database;
}

/** A D1 whose every call throws a non-Error value, as a misbehaving binding might. */
function makeNonErrorThrowingD1(): D1Database {
  return {
    prepare: () => {
      throw "not an Error instance";
    },
  } as unknown as D1Database;
}

const isUpdate = (sql: string) => /^\s*UPDATE import_jobs/.test(sql);

describe("createImportJob", () => {
  it("stores depth when given and leaves it absent when omitted", async () => {
    const { db } = freshDb();
    const withDepth = await seed(db, "imp_depth", { depth: 0 });
    const withoutDepth = await seed(db, "imp_nodepth", { slug: "other" });

    expect(withDepth.depth).toBe(0);
    expect(withoutDepth).not.toHaveProperty("depth");
    expect(withDepth).toMatchObject({ status: "queued", version: 1, errors: [] });
    expect(withDepth.logs).toEqual([expect.objectContaining({ message: "Import queued" })]);

    const stored = await getImportById(db, "imp_depth", logger);
    expect(stored.success && stored.data?.depth).toBe(0);
  });

  it("returns a STORAGE_ERROR result when the insert fails (duplicate id)", async () => {
    const { db } = freshDb();
    await seed(db, "imp_dup");
    const again = await createImportJob(db, jobParams("imp_dup"), logger);

    expect(again.success).toBe(false);
    if (!again.success) {
      expect(again.error.code).toBe("STORAGE_ERROR");
      expect(again.error.statusCode).toBe(500);
    }
    expect(logger.error).toHaveBeenCalledWith("Failed to create import job", expect.any(Error));
  });

  it("does not pass a non-Error throw to the logger as an error", async () => {
    const result = await createImportJob(makeNonErrorThrowingD1(), jobParams("imp_x"), logger);
    expect(result.success).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("Failed to create import job", undefined);
  });
});

describe("getImportProgress", () => {
  it("returns null for a project with no import rows", async () => {
    const { db } = freshDb();
    const result = await getImportProgress(db, "@nobody", "nothing", logger);
    expect(result).toEqual({ success: true, data: null });
  });

  it("returns the newest row by started_at", async () => {
    const { db, raw } = freshDb();
    await seed(db, "imp_old");
    await seed(db, "imp_new");
    setColumns(raw, "imp_old", { started_at: "2030-01-01T00:00:00.000Z" });

    const result = await getImportProgress(db, "@acme", "widgets", logger);
    expect(result.success && result.data?.id).toBe("imp_old");
  });

  it("maps optional progress columns and completed_at when present", async () => {
    const { db, raw } = freshDb();
    await seed(db, "imp_1");
    setColumns(raw, "imp_1", {
      progress_total_files: 40,
      progress_current_file: "src/index.ts",
      completed_at: "2026-01-01T00:00:00.000Z",
    });

    const result = await getImportProgress(db, "@acme", "widgets", logger);
    expect(result.success && result.data).toMatchObject({
      progress: { processedFiles: 0, totalFiles: 40, currentFile: "src/index.ts" },
      completedAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("leaves optional fields absent when their columns are NULL", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    const result = await getImportProgress(db, "@acme", "widgets", logger);
    const job = result.success ? result.data : null;
    expect(job?.progress).toEqual({ processedFiles: 0 });
    expect(job).not.toHaveProperty("completedAt");
  });

  it.each([
    ["malformed JSON", "{not json"],
    ["a JSON object rather than an array", '{"message":"x"}'],
  ])("reads %s in logs/errors as an empty list", async (_label, stored) => {
    const { db, raw } = freshDb();
    await seed(db, "imp_1");
    setColumns(raw, "imp_1", { logs: stored, errors: stored });

    const result = await getImportProgress(db, "@acme", "widgets", logger);
    expect(result.success && result.data?.logs).toEqual([]);
    expect(result.success && result.data?.errors).toEqual([]);
  });

  it("returns a STORAGE_ERROR result when the database throws", async () => {
    const result = await getImportProgress(makeThrowingD1("d1 down"), "@acme", "widgets", logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
    expect(logger.error).toHaveBeenCalledWith("Failed to get import progress", expect.any(Error));
  });

  it("does not pass a non-Error throw to the logger as an error", async () => {
    const result = await getImportProgress(makeNonErrorThrowingD1(), "@acme", "widgets", logger);
    expect(result.success).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("Failed to get import progress", undefined);
  });
});

describe("getLatestImportDepth", () => {
  it("returns undefined when the project has no rows", async () => {
    const { db } = freshDb();
    expect(await getLatestImportDepth(db, "@acme", "widgets", logger)).toBeUndefined();
  });

  it("returns undefined, and logs, when the lookup throws", async () => {
    expect(
      await getLatestImportDepth(makeThrowingD1(), "@acme", "widgets", logger),
    ).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      "Failed to read the previous import job's clone depth",
      expect.any(Error),
      { namespace: "@acme", slug: "widgets" },
    );
  });

  it("logs a non-Error throw without an error object", async () => {
    expect(
      await getLatestImportDepth(makeNonErrorThrowingD1(), "@acme", "widgets", logger),
    ).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      "Failed to read the previous import job's clone depth",
      undefined,
      { namespace: "@acme", slug: "widgets" },
    );
  });
});

describe("updateImportProgress", () => {
  it("returns NOT_FOUND when the project has no import", async () => {
    const { db } = freshDb();
    const result = await updateImportProgress(db, "@acme", "widgets", { logs: [] }, logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("NOT_FOUND");
  });

  it("propagates a storage failure from the initial read", async () => {
    const result = await updateImportProgress(makeThrowingD1(), "@acme", "widgets", {}, logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
  });

  it("merges progress, keeps status when none is given, and bumps the version", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");

    const result = await updateImportProgress(
      db,
      "@acme",
      "widgets",
      {
        progress: { processedFiles: 3, totalFiles: 10, currentFile: "a.ts" },
        errors: [{ file: "b.ts", error: "too big", timestamp: "2026-01-01T00:00:00.000Z" }],
      },
      logger,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.status).toBe("queued");
    expect(result.data.version).toBe(2);
    expect(result.data.progress).toEqual({
      processedFiles: 3,
      totalFiles: 10,
      currentFile: "a.ts",
    });
    expect(result.data.errors).toHaveLength(1);
    expect(result.data.logs).toHaveLength(1); // the initial "Import queued" line, untouched
  });

  it("caps stored logs at the newest 100 and errors at the newest 50", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    const ts = "2026-01-01T00:00:00.000Z";

    const result = await updateImportProgress(
      db,
      "@acme",
      "widgets",
      {
        logs: Array.from({ length: 120 }, (_, i) => ({
          message: `log ${i}`,
          level: "info" as const,
          timestamp: ts,
        })),
        errors: Array.from({ length: 60 }, (_, i) => ({
          file: `f${i}`,
          error: "x",
          timestamp: ts,
        })),
      },
      logger,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.logs).toHaveLength(100);
    expect(result.data.logs.at(-1)?.message).toBe("log 119");
    expect(result.data.logs[0]?.message).toBe("log 20");
    expect(result.data.errors).toHaveLength(50);
    expect(result.data.errors[0]?.file).toBe("f10");
  });

  it("writes only the newest job when an older sibling row shares its version", async () => {
    const { db, raw } = freshDb();
    await seed(db, "imp_old");
    await seed(db, "imp_new");
    // The older job finished long ago; both rows sit at version 1, which is
    // exactly what a project's previous job and its next job look like
    // whenever they have taken the same number of writes.
    setColumns(raw, "imp_old", {
      status: "completed",
      started_at: "2020-01-01T00:00:00.000Z",
      completed_at: "2020-01-01T00:05:00.000Z",
    });

    const result = await updateImportProgress(
      db,
      "@acme",
      "widgets",
      { status: "processing", progress: { processedFiles: 7 } },
      logger,
    );
    expect(result.success && result.data.id).toBe("imp_new");

    const old = await getImportById(db, "imp_old", logger);
    expect(old.success && old.data).toMatchObject({
      status: "completed",
      completedAt: "2020-01-01T00:05:00.000Z",
      version: 1,
      progress: { processedFiles: 0 },
    });
  });

  it("retries after losing an optimistic-locking race and then succeeds", async () => {
    const { db, raw } = freshDb();
    await seed(db, "imp_1");
    let raced = false;
    const racing = interceptD1(db, {
      before: (sql) => {
        if (isUpdate(sql) && !raced) {
          raced = true;
          // Another writer lands between our read and our compare-and-swap.
          raw.prepare("UPDATE import_jobs SET version = version + 1 WHERE id = 'imp_1'").run();
        }
      },
    });

    const result = await updateImportProgress(
      racing,
      "@acme",
      "widgets",
      { status: "cloning" },
      logger,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.status).toBe("cloning");
    expect(result.data.version).toBe(3);
    expect(logger.debug).toHaveBeenCalledWith(
      "Version conflict detected, retrying with backoff",
      expect.objectContaining({ retryCount: 0, expectedVersion: 1, actualVersion: 2 }),
    );
    expect(logger.debug).toHaveBeenCalledWith(
      "Import progress update succeeded after retry",
      expect.objectContaining({ retries: 1 }),
    );
  });

  it("gives up with CONFLICT after the maximum number of retries", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { db, raw } = freshDb();
    await seed(db, "imp_1");
    const alwaysRaced = interceptD1(db, {
      before: (sql) => {
        if (isUpdate(sql)) {
          raw.prepare("UPDATE import_jobs SET version = version + 1 WHERE id = 'imp_1'").run();
        }
      },
    });

    const result = await updateImportProgress(
      alwaysRaced,
      "@acme",
      "widgets",
      { status: "cloning" },
      logger,
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("CONFLICT");
      expect(result.error.statusCode).toBe(409);
    }
    expect(logger.error).toHaveBeenCalledWith(
      "Max retries exceeded for import progress update",
      undefined,
      expect.objectContaining({ retries: 5 }),
    );
    const job = await getImportById(db, "imp_1", logger);
    expect(job.success && job.data?.status).toBe("queued");
  });

  it("reports actualVersion -1 when the row disappears during a conflict", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { db, raw } = freshDb();
    await seed(db, "imp_1");
    const vanishing = interceptD1(db, {
      before: (sql) => {
        if (isUpdate(sql)) raw.prepare("DELETE FROM import_jobs WHERE id = 'imp_1'").run();
      },
    });

    // The retry then finds no row at all and reports it as not found.
    const result = await updateImportProgress(vanishing, "@acme", "widgets", {}, logger);
    expect(logger.debug).toHaveBeenCalledWith(
      "Version conflict detected, retrying with backoff",
      expect.objectContaining({ actualVersion: -1 }),
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("NOT_FOUND");
  });

  it("returns NOT_FOUND when the row is deleted between the two reads", async () => {
    const { db, raw } = freshDb();
    await seed(db, "imp_1");
    const deleting = interceptD1(db, {
      before: (_sql, _kind, call) => {
        if (call === 2) raw.prepare("DELETE FROM import_jobs").run();
      },
    });
    const result = await updateImportProgress(deleting, "@acme", "widgets", {}, logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("NOT_FOUND");
  });

  it("returns the read error when the second read fails", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    const failing = interceptD1(db, {
      before: (_sql, _kind, call) => {
        if (call === 2) throw new Error("read failed");
      },
    });
    const result = await updateImportProgress(failing, "@acme", "widgets", {}, logger);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("STORAGE_ERROR");
      expect(result.error.message).toBe("Failed to get import by ID");
    }
  });

  it("keeps writing the job it first read when a newer job appears between reads", async () => {
    const { db, raw } = freshDb();
    await seed(db, "imp_a");
    await seed(db, "imp_b");
    // imp_a is the newest job when the update first reads; imp_b becomes the
    // newest just before the second read, at the same version (both are 1).
    setColumns(raw, "imp_b", { started_at: "2020-01-01T00:00:00.000Z" });
    setColumns(raw, "imp_a", { started_at: "2021-01-01T00:00:00.000Z" });
    const racing = interceptD1(db, {
      before: (_sql, _kind, call) => {
        if (call === 2) setColumns(raw, "imp_b", { started_at: "2030-01-01T00:00:00.000Z" });
      },
    });

    const result = await updateImportProgress(
      racing,
      "@acme",
      "widgets",
      { status: "processing", progress: { processedFiles: 3 } },
      logger,
    );

    expect(result.success && result.data.id).toBe("imp_a");
    const b = await getImportById(db, "imp_b", logger);
    expect(b.success && b.data).toMatchObject({
      status: "queued",
      version: 1,
      progress: { processedFiles: 0 },
    });
  });

  it("treats a version change between its two reads as a conflict and retries", async () => {
    const { db, raw } = freshDb();
    await seed(db, "imp_1");
    const racing = interceptD1(db, {
      before: (_sql, _kind, call) => {
        if (call === 2)
          raw.prepare("UPDATE import_jobs SET version = version + 1 WHERE id = 'imp_1'").run();
      },
    });

    const result = await updateImportProgress(
      racing,
      "@acme",
      "widgets",
      { status: "cloning" },
      logger,
    );

    expect(result.success && result.data.status).toBe("cloning");
    expect(logger.debug).toHaveBeenCalledWith(
      "Version conflict detected, retrying with backoff",
      expect.objectContaining({ expectedVersion: 1, actualVersion: 2 }),
    );
  });

  it("returns STORAGE_ERROR when the post-update read fails", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    let updated = false;
    const failing = interceptD1(db, {
      before: (sql) => {
        if (isUpdate(sql)) updated = true;
        else if (updated) throw new Error("read failed");
      },
    });
    const result = await updateImportProgress(failing, "@acme", "widgets", {}, logger);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.message).toBe("Failed to fetch updated import progress");
    }
  });

  it("returns STORAGE_ERROR when the UPDATE itself throws", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    const failing = interceptD1(db, {
      before: (sql) => {
        if (isUpdate(sql)) throw new Error("disk I/O error");
      },
    });
    const result = await updateImportProgress(failing, "@acme", "widgets", {}, logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toBe("Failed to update import progress");
    expect(logger.error).toHaveBeenCalledWith(
      "Failed to update import progress",
      expect.any(Error),
    );
  });

  it("logs a non-Error UPDATE failure without an error object", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    const failing = interceptD1(db, {
      before: (sql) => {
        if (isUpdate(sql)) throw "SQLITE_BUSY";
      },
    });
    const result = await updateImportProgress(failing, "@acme", "widgets", {}, logger);
    expect(result.success).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("Failed to update import progress", undefined);
  });

  it("treats a run() result without meta as a conflict", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { db } = freshDb();
    await seed(db, "imp_1");
    const metaless = interceptD1(db, { runResult: () => ({ success: true }) });
    const result = await updateImportProgress(metaless, "@acme", "widgets", {}, logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("CONFLICT");
  });
});

describe("updateImportStatus", () => {
  it("rejects a status outside the known set without touching the row", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    const result = await updateImportStatus(
      db,
      "@acme",
      "widgets",
      "exploded" as ImportStatus,
      logger,
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("INVALID_STATE");
      expect(result.error.statusCode).toBe(400);
    }
    const job = await getImportById(db, "imp_1", logger);
    expect(job.success && job.data).toMatchObject({ status: "queued", version: 1 });
  });

  it.each(["completed", "failed", "cancelled"] as const)(
    "stamps completedAt on the terminal status %s",
    async (status) => {
      const { db } = freshDb();
      await seed(db, "imp_1");
      const result = await updateImportStatus(db, "@acme", "widgets", status, logger);
      expect(result.success && result.data.status).toBe(status);
      expect(result.success && result.data.completedAt).toEqual(expect.any(String));
    },
  );

  it("clears completedAt when a finished job is re-queued", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    await updateImportStatus(db, "@acme", "widgets", "failed", logger, "boom");
    const requeued = await updateImportStatus(db, "@acme", "widgets", "queued", logger);
    expect(requeued.success && requeued.data.status).toBe("queued");
    expect(requeued.success ? requeued.data : {}).not.toHaveProperty("completedAt");
  });

  it("logs the message at error level for failed and info level otherwise", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    await updateImportStatus(db, "@acme", "widgets", "cloning", logger, "Cloning repository");
    const failed = await updateImportStatus(
      db,
      "@acme",
      "widgets",
      "failed",
      logger,
      "Clone failed",
    );

    expect(failed.success).toBe(true);
    if (!failed.success) return;
    expect(failed.data.logs.slice(1).map((l) => [l.message, l.level])).toEqual([
      ["Cloning repository", "info"],
      ["Clone failed", "error"],
    ]);
  });

  it("adds no log line when no message is given", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    const result = await updateImportStatus(db, "@acme", "widgets", "processing", logger);
    expect(result.success && result.data.logs).toHaveLength(1);
  });

  it("walks a normal import through queued → cloning → processing → completed", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    for (const status of ["cloning", "processing", "completed"] as const) {
      const step = await updateImportStatus(db, "@acme", "widgets", status, logger);
      expect(step.success && step.data.status).toBe(status);
    }
    const job = await getImportById(db, "imp_1", logger);
    expect(job.success && job.data?.version).toBe(4);
  });
});

describe("cancelImportJob", () => {
  it("returns NOT_FOUND when there is no import", async () => {
    const { db } = freshDb();
    const result = await cancelImportJob(db, "@acme", "widgets", logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("NOT_FOUND");
  });

  it("propagates a storage failure", async () => {
    const result = await cancelImportJob(makeThrowingD1(), "@acme", "widgets", logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
  });

  it.each(["completed", "failed", "cancelled"] as const)(
    "refuses to cancel a %s import",
    async (status) => {
      const { db, raw } = freshDb();
      await seed(db, "imp_1");
      setColumns(raw, "imp_1", { status });
      const result = await cancelImportJob(db, "@acme", "widgets", logger);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe("INVALID_STATE");
        expect(result.error.message).toBe(`Cannot cancel import with status: ${status}`);
      }
    },
  );

  it("moves an active import to cancelling, then a second cancel finalizes it", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    await updateImportStatus(db, "@acme", "widgets", "processing", logger);

    const first = await cancelImportJob(db, "@acme", "widgets", logger);
    expect(first.success && first.data.status).toBe("cancelling");
    expect(first.success ? first.data : {}).not.toHaveProperty("completedAt");
    expect(first.success && first.data.logs.at(-1)?.message).toBe("Import cancellation requested");

    const second = await cancelImportJob(db, "@acme", "widgets", logger);
    expect(second.success && second.data.status).toBe("cancelled");
    expect(second.success && second.data.completedAt).toEqual(expect.any(String));
    expect(second.success && second.data.logs.at(-1)?.message).toBe("Import cancelled");
  });
});

describe("isImportCancelled", () => {
  it.each([
    ["cancelling", true],
    ["cancelled", true],
    ["processing", false],
    ["failed", false],
  ] as const)("is %s → %s", async (status, expected) => {
    const { db, raw } = freshDb();
    await seed(db, "imp_1");
    setColumns(raw, "imp_1", { status });
    expect(await isImportCancelled(db, "@acme", "widgets", logger)).toBe(expected);
  });

  it("is false when there is no import", async () => {
    const { db } = freshDb();
    expect(await isImportCancelled(db, "@acme", "widgets", logger)).toBe(false);
  });

  it("is false when the read fails", async () => {
    expect(await isImportCancelled(makeThrowingD1(), "@acme", "widgets", logger)).toBe(false);
  });
});

describe("isImportJobGone", () => {
  it("is false for a job of the path, whatever its status", async () => {
    const { db, raw } = freshDb();
    await seed(db, "imp_1");
    setColumns(raw, "imp_1", { status: "cancelled" });
    expect(await isImportJobGone(db, "@acme", "widgets", "imp_1", logger)).toBe(false);
  });

  it("is true when no row has the id", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    expect(await isImportJobGone(db, "@acme", "widgets", "imp_deleted", logger)).toBe(true);
  });

  it("is true when the row is for another path", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    expect(await isImportJobGone(db, "@acme", "gadgets", "imp_1", logger)).toBe(true);
    expect(await isImportJobGone(db, "@other", "widgets", "imp_1", logger)).toBe(true);
  });

  it("is false when the read fails, as a cancel check is", async () => {
    expect(await isImportJobGone(makeThrowingD1(), "@acme", "widgets", "imp_1", logger)).toBe(
      false,
    );
  });
});

describe("deleteImportJob", () => {
  it("removes every row for the project and nothing else", async () => {
    const { db } = freshDb();
    await seed(db, "imp_a1");
    await seed(db, "imp_a2");
    await seed(db, "imp_b", { slug: "gadgets" });

    const result = await deleteImportJob(db, "@acme", "widgets", logger);
    expect(result).toEqual({ success: true, data: undefined });

    const a1 = await getImportById(db, "imp_a1", logger);
    const a2 = await getImportById(db, "imp_a2", logger);
    const b = await getImportById(db, "imp_b", logger);
    expect(a1.success && a1.data).toBeNull();
    expect(a2.success && a2.data).toBeNull();
    expect(b.success && b.data?.id).toBe("imp_b");
  });

  it("returns a STORAGE_ERROR result when the delete throws", async () => {
    const result = await deleteImportJob(makeThrowingD1(), "@acme", "widgets", logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
    expect(logger.error).toHaveBeenCalledWith("Failed to delete import job", expect.any(Error));
  });

  it("logs a non-Error throw without an error object", async () => {
    const result = await deleteImportJob(makeNonErrorThrowingD1(), "@acme", "widgets", logger);
    expect(result.success).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("Failed to delete import job", undefined);
  });
});

describe("deleteImportJobById", () => {
  it("deletes nothing when the allow-list is empty", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    const result = await deleteImportJobById(db, "imp_1", [], logger);
    expect(result).toEqual({ success: true, data: false });
  });

  it("returns a STORAGE_ERROR result when the delete throws", async () => {
    const result = await deleteImportJobById(makeThrowingD1(), "imp_1", ["failed"], logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
    expect(logger.error).toHaveBeenCalledWith(
      "Failed to delete import job by id",
      expect.any(Error),
      { importId: "imp_1" },
    );
  });

  it("logs a non-Error throw without an error object", async () => {
    const result = await deleteImportJobById(makeNonErrorThrowingD1(), "imp_1", ["failed"], logger);
    expect(result.success).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("Failed to delete import job by id", undefined, {
      importId: "imp_1",
    });
  });

  it("reports false when run() returns no meta", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    const metaless = interceptD1(db, { runResult: () => ({ success: true }) });
    const result = await deleteImportJobById(metaless, "imp_1", ["queued"], logger);
    expect(result).toEqual({ success: true, data: false });
  });
});

describe("updateImportProgressById", () => {
  it("returns not-found for an unknown id", async () => {
    const { db } = freshDb();
    const result = await updateImportProgressById(db, "imp_missing", 1, {}, logger);
    expect(result).toEqual({ success: true, data: { updated: false, reason: "not-found" } });
  });

  it("propagates a storage failure from the initial read", async () => {
    const result = await updateImportProgressById(makeThrowingD1(), "imp_1", 1, {}, logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
  });

  it("keeps status and completedAt when the update supplies neither", async () => {
    const { db, raw } = freshDb();
    await seed(db, "imp_1");
    setColumns(raw, "imp_1", { status: "failed", completed_at: "2026-01-01T00:00:00.000Z" });

    const result = await updateImportProgressById(
      db,
      "imp_1",
      1,
      { progress: { processedFiles: 2 } },
      logger,
    );
    expect(result.success && result.data.updated).toBe(true);
    if (!result.success || !result.data.updated) return;
    expect(result.data.job).toMatchObject({
      status: "failed",
      completedAt: "2026-01-01T00:00:00.000Z",
      version: 2,
      progress: { processedFiles: 2 },
    });
  });

  it("propagates a storage failure from the post-update read", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    let updated = false;
    const failing = interceptD1(db, {
      before: (sql) => {
        if (isUpdate(sql)) updated = true;
        else if (updated) throw new Error("read failed");
      },
    });
    const result = await updateImportProgressById(failing, "imp_1", 1, {}, logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toBe("Failed to get import by ID");
  });

  it("returns STORAGE_ERROR when the row vanishes right after the update", async () => {
    const { db, raw } = freshDb();
    await seed(db, "imp_1");
    let updated = false;
    const vanishing = interceptD1(db, {
      before: (sql) => {
        if (isUpdate(sql)) updated = true;
        else if (updated) raw.prepare("DELETE FROM import_jobs").run();
      },
    });
    const result = await updateImportProgressById(vanishing, "imp_1", 1, {}, logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toBe("Import job vanished after update");
  });

  it("returns STORAGE_ERROR when the UPDATE throws", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    const failing = interceptD1(db, {
      before: (sql) => {
        if (isUpdate(sql)) throw new Error("disk I/O error");
      },
    });
    const result = await updateImportProgressById(failing, "imp_1", 1, {}, logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
    expect(logger.error).toHaveBeenCalledWith(
      "Failed to update import progress by id",
      expect.any(Error),
      { importId: "imp_1" },
    );
  });

  it("logs a non-Error UPDATE failure without an error object", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    const failing = interceptD1(db, {
      before: (sql) => {
        if (isUpdate(sql)) throw "SQLITE_BUSY";
      },
    });
    await updateImportProgressById(failing, "imp_1", 1, {}, logger);
    expect(logger.error).toHaveBeenCalledWith("Failed to update import progress by id", undefined, {
      importId: "imp_1",
    });
  });

  it("treats a run() result without meta as a version conflict", async () => {
    const { db } = freshDb();
    await seed(db, "imp_1");
    const metaless = interceptD1(db, { runResult: () => ({ success: true }) });
    const result = await updateImportProgressById(metaless, "imp_1", 1, {}, logger);
    expect(result).toEqual({ success: true, data: { updated: false, reason: "version-conflict" } });
  });
});

describe("listActiveImports", () => {
  it("returns only active statuses, newest first", async () => {
    const { db, raw } = freshDb();
    const rows: [string, ImportStatus, string][] = [
      ["imp_queued", "queued", "2026-01-01T00:00:00.000Z"],
      ["imp_cloning", "cloning", "2026-01-03T00:00:00.000Z"],
      ["imp_processing", "processing", "2026-01-02T00:00:00.000Z"],
      ["imp_cancelling", "cancelling", "2026-01-04T00:00:00.000Z"],
      ["imp_completed", "completed", "2026-01-05T00:00:00.000Z"],
      ["imp_failed", "failed", "2026-01-06T00:00:00.000Z"],
      ["imp_cancelled", "cancelled", "2026-01-07T00:00:00.000Z"],
    ];
    for (const [id, status, startedAt] of rows) {
      await seed(db, id, { slug: id });
      setColumns(raw, id, { status, started_at: startedAt });
    }

    const result = await listActiveImports(db, logger);
    expect(result.success && result.data.map((j) => j.id)).toEqual([
      "imp_cancelling",
      "imp_cloning",
      "imp_processing",
      "imp_queued",
    ]);
  });

  it("returns an empty list when nothing is active", async () => {
    const { db } = freshDb();
    expect(await listActiveImports(db, logger)).toEqual({ success: true, data: [] });
  });

  it("treats a missing results array as empty", async () => {
    const db = {
      prepare: () => ({ all: async () => ({ success: true, meta: {} }) }),
    } as unknown as D1Database;
    expect(await listActiveImports(db, logger)).toEqual({ success: true, data: [] });
  });

  it("returns a STORAGE_ERROR result when the query throws", async () => {
    const result = await listActiveImports(makeThrowingD1(), logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
    expect(logger.error).toHaveBeenCalledWith("Failed to list active imports", expect.any(Error));
  });

  it("logs a non-Error throw without an error object", async () => {
    await listActiveImports(makeNonErrorThrowingD1(), logger);
    expect(logger.error).toHaveBeenCalledWith("Failed to list active imports", undefined);
  });
});

describe("cleanupOldImports", () => {
  it("returns a STORAGE_ERROR result when the delete throws", async () => {
    const result = await cleanupOldImports(makeThrowingD1(), 7, logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
    expect(logger.error).toHaveBeenCalledWith("Failed to cleanup old imports", expect.any(Error));
  });

  it("logs a non-Error throw without an error object", async () => {
    await cleanupOldImports(makeNonErrorThrowingD1(), 7, logger);
    expect(logger.error).toHaveBeenCalledWith("Failed to cleanup old imports", undefined);
  });

  it("reports zero when run() returns no meta", async () => {
    const { db } = freshDb();
    const metaless = interceptD1(db, { runResult: () => ({ success: true }) });
    expect(await cleanupOldImports(metaless, 7, logger)).toEqual({ success: true, data: 0 });
  });
});

describe("getImportById", () => {
  it("returns a STORAGE_ERROR result when the read throws", async () => {
    const result = await getImportById(makeThrowingD1(), "imp_1", logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
    expect(logger.error).toHaveBeenCalledWith("Failed to get import by ID", expect.any(Error));
  });

  it("logs a non-Error throw without an error object", async () => {
    await getImportById(makeNonErrorThrowingD1(), "imp_1", logger);
    expect(logger.error).toHaveBeenCalledWith("Failed to get import by ID", undefined);
  });
});

describe("recoverStalledImport", () => {
  const stale = new Date(Date.now() - STALLED_THRESHOLD_MS - 60_000).toISOString();

  it("stands down when another writer bumps the version first", async () => {
    const { db, raw } = freshDb();
    await seed(db, "imp_1");
    setColumns(raw, "imp_1", { status: "processing", updated_at: stale });
    const racing = interceptD1(db, {
      before: (sql) => {
        if (isUpdate(sql)) {
          raw.prepare("UPDATE import_jobs SET version = version + 1 WHERE id = 'imp_1'").run();
        }
      },
    });

    const result = await recoverStalledImport(
      racing,
      "@acme",
      "widgets",
      STALLED_THRESHOLD_MS,
      logger,
    );
    expect(result).toEqual({ success: true, data: false });
    expect(logger.debug).toHaveBeenCalledWith(
      "Stalled import was updated elsewhere, skipping recovery",
      expect.objectContaining({ importId: "imp_1", reason: "version-conflict" }),
    );
    const job = await getImportById(db, "imp_1", logger);
    expect(job.success && job.data?.status).toBe("processing");
  });

  it("stands down when the stalled row is deleted before the write", async () => {
    const { db, raw } = freshDb();
    await seed(db, "imp_1");
    setColumns(raw, "imp_1", { status: "cloning", updated_at: stale });
    const deleting = interceptD1(db, {
      before: (_sql, _kind, call) => {
        if (call === 2) raw.prepare("DELETE FROM import_jobs").run();
      },
    });

    const result = await recoverStalledImport(
      deleting,
      "@acme",
      "widgets",
      STALLED_THRESHOLD_MS,
      logger,
    );
    expect(result).toEqual({ success: true, data: false });
    expect(logger.debug).toHaveBeenCalledWith(
      "Stalled import was updated elsewhere, skipping recovery",
      expect.objectContaining({ reason: "not-found" }),
    );
  });

  it("returns the error when the id-scoped update fails", async () => {
    const { db, raw } = freshDb();
    await seed(db, "imp_1");
    setColumns(raw, "imp_1", { status: "syncing", updated_at: stale });
    const failing = interceptD1(db, {
      before: (_sql, _kind, call) => {
        if (call === 2) throw new Error("read failed");
      },
    });

    const result = await recoverStalledImport(
      failing,
      "@acme",
      "widgets",
      STALLED_THRESHOLD_MS,
      logger,
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toBe("Failed to get import by ID");
  });

  it("returns a STORAGE_ERROR result when the lookup throws", async () => {
    const result = await recoverStalledImport(
      makeThrowingD1(),
      "@acme",
      "widgets",
      STALLED_THRESHOLD_MS,
      logger,
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toBe("Failed to recover stalled import");
    expect(logger.error).toHaveBeenCalledWith(
      "Failed to recover stalled import",
      expect.any(Error),
      { namespace: "@acme", slug: "widgets" },
    );
  });

  it("logs a non-Error throw without an error object", async () => {
    await recoverStalledImport(
      makeNonErrorThrowingD1(),
      "@acme",
      "widgets",
      STALLED_THRESHOLD_MS,
      logger,
    );
    expect(logger.error).toHaveBeenCalledWith("Failed to recover stalled import", undefined, {
      namespace: "@acme",
      slug: "widgets",
    });
  });
});
