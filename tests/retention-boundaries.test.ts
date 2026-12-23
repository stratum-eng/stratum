/**
 * SI-431: each retention sweep on its exact boundary day. A row dated on the
 * cutoff day stays, a row dated the day before goes, in both timestamp forms
 * the tables hold; a table that fails is skipped without stopping the rest.
 */
import { describe, expect, it, vi } from "vitest";
import { purgeExpiredRows, RETENTION_RULES } from "../src/storage/retention";
import type { Logger } from "../src/utils/logger";
import { makeSparseD1, makeThrowingD1 } from "./helpers/failing-d1";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

function makeLogger(): Logger {
  const logger: Logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(() => logger),
  };
  return logger;
}

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

/** The daily housekeeping cron's time (`0 6 * * *`). */
const NOW = new Date("2026-12-13T06:00:00.000Z");
const DAY_MS = 86_400_000;

/** The calendar day `days` before NOW, as YYYY-MM-DD. */
function dayBefore(days: number): string {
  return new Date(NOW.getTime() - days * DAY_MS).toISOString().slice(0, 10);
}

/** The day before `day` (YYYY-MM-DD). */
function previousDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) - DAY_MS).toISOString().slice(0, 10);
}

/** Inserts one row into a retained table with the given id tag and timestamp. */
const INSERTS: Record<string, (raw: Raw, tag: string, at: string) => void> = {
  sessions: (raw, tag, at) =>
    raw.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, 'u1', ?)").run(tag, at),
  events: (raw, tag, at) =>
    raw
      .prepare(
        "INSERT INTO events (id, type, project, status, created_at) VALUES (?, 'push', 'p', 'processed', ?)",
      )
      .run(tag, at),
  webhook_deliveries: (raw, tag, at) =>
    raw
      .prepare(
        "INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, status, created_at) VALUES (?, 'w', 'e', 'push', 'success', ?)",
      )
      .run(tag, at),
  failed_imports: (raw, tag, at) =>
    raw
      .prepare(
        "INSERT INTO failed_imports (namespace, slug, error_type, error_message, created_at) VALUES ('n', ?, 'x', 'y', ?)",
      )
      .run(tag, at),
  import_metrics: (raw, tag, at) =>
    raw
      .prepare(
        "INSERT INTO import_metrics (metric_type, value, slug, recorded_at) VALUES ('import_started', 1, ?, ?)",
      )
      .run(tag, at),
  sync_history: (raw, tag, at) =>
    raw
      .prepare(
        "INSERT INTO sync_history (namespace, slug, trigger, status, started_at) VALUES ('n', ?, 'auto', 'success', ?)",
      )
      .run(tag, at),
};

/** The tags left in a table, read from the column its insert put them in. */
function remaining(raw: Raw, table: string): string[] {
  const column =
    table === "failed_imports" || table === "sync_history" || table === "import_metrics"
      ? "slug"
      : "id";
  return (
    raw.prepare(`SELECT ${column} AS tag FROM ${table} ORDER BY tag`).all() as Array<{
      tag: string;
    }>
  ).map((row) => row.tag);
}

describe("each retention sweep on its boundary day", () => {
  it("covers every retained table", () => {
    expect(RETENTION_RULES.map((rule) => rule.table).sort()).toEqual(Object.keys(INSERTS).sort());
  });

  it.each(RETENTION_RULES.map((rule) => [rule.table, rule.keepDays] as const))(
    "%s keeps rows from the cutoff day and removes the day before (%i days)",
    async (table, keepDays) => {
      const { db, raw } = makeSqliteD1();
      raw.exec("PRAGMA foreign_keys = OFF");
      const insert = INSERTS[table];
      if (!insert) throw new Error(`no insert for ${table}`);
      const cutoffDay = dayBefore(keepDays);
      const before = previousDay(cutoffDay);
      insert(raw, "a-cutoff-start-iso", `${cutoffDay}T00:00:00.000Z`);
      insert(raw, "b-cutoff-end-sql", `${cutoffDay} 23:59:59`);
      insert(raw, "c-recent", NOW.toISOString());
      insert(raw, "d-before-end-iso", `${before}T23:59:59.999Z`);
      insert(raw, "e-before-start-sql", `${before} 00:00:00`);
      insert(raw, "f-long-ago", "2020-01-01T00:00:00.000Z");

      const result = await purgeExpiredRows(db, makeLogger(), NOW);

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.data[table]).toBe(3);
      expect(remaining(raw, table)).toEqual(["a-cutoff-start-iso", "b-cutoff-end-sql", "c-recent"]);
    },
  );

  it("keeps an event still waiting in the outbox, however old", async () => {
    const { db, raw } = makeSqliteD1();
    const event = raw.prepare(
      "INSERT INTO events (id, type, project, status, created_at) VALUES (?, 'push', 'p', ?, ?)",
    );
    const old = `${previousDay(dayBefore(90))}T12:00:00.000Z`;
    event.run("pending", "pending", old);
    event.run("processed", "processed", old);
    event.run("failed", "failed", old);

    await purgeExpiredRows(db, makeLogger(), NOW);
    expect(remaining(raw, "events")).toEqual(["pending"]);
  });

  it("removes an expired session on the run two days after its expiry day", async () => {
    const { db, raw } = makeSqliteD1();
    raw.exec("PRAGMA foreign_keys = OFF");
    // Expired at the start of 2026-12-11: kept by the 12 Dec run, gone by the 13 Dec run.
    INSERTS.sessions?.(raw, "s", "2026-12-11T00:00:00.000Z");
    await purgeExpiredRows(db, makeLogger(), new Date("2026-12-12T06:00:00.000Z"));
    expect(remaining(raw, "sessions")).toEqual(["s"]);
    await purgeExpiredRows(db, makeLogger(), NOW);
    expect(remaining(raw, "sessions")).toEqual([]);
  });

  // trust.md: expired sessions go "one to three days after they expire". With
  // the run at 06:00 UTC and a whole-day cutoff, a session that expired at 00:00
  // is kept by the run 30 hours later and removed by the next one, 54 hours on.
  it("removes an expired session within three days of its expiry, as trust.md says", async () => {
    const { db, raw } = makeSqliteD1();
    raw.exec("PRAGMA foreign_keys = OFF");
    INSERTS.sessions?.(raw, "s", "2026-12-11T00:00:00.000Z");
    // The 06:00 run the next day keeps it (whole days), the one after removes it.
    await purgeExpiredRows(db, makeLogger(), new Date("2026-12-12T06:00:00.000Z"));
    expect(remaining(raw, "sessions")).toEqual(["s"]);
    await purgeExpiredRows(db, makeLogger(), new Date("2026-12-13T06:00:00.000Z"));
    expect(remaining(raw, "sessions")).toEqual([]);
  });
});

describe("purgeExpiredRows when tables fail", () => {
  it("skips a table that fails and purges the rest", async () => {
    const { db, raw } = makeSqliteD1();
    INSERTS.sync_history?.(raw, "old", "2020-01-01T00:00:00.000Z");
    INSERTS.webhook_deliveries?.(raw, "old", "2020-01-01T00:00:00.000Z");
    const failing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "prepare") return Reflect.get(target, prop, receiver);
        return (sql: string) => {
          if (sql.includes("DELETE FROM webhook_deliveries")) throw new Error("table locked");
          return target.prepare(sql);
        };
      },
    });
    const logger = makeLogger();

    const result = await purgeExpiredRows(failing, logger, NOW);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).not.toHaveProperty("webhook_deliveries");
    expect(result.data.sync_history).toBe(1);
    expect(remaining(raw, "webhook_deliveries")).toEqual(["old"]);
    expect(remaining(raw, "sync_history")).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith("Failed to purge expired rows", expect.any(Error), {
      table: "webhook_deliveries",
    });
    expect(logger.info).toHaveBeenCalledWith("Purged expired rows", expect.any(Object));
  });

  it("fails when every table fails, logging a non-Error throw without an error", async () => {
    const logger = makeLogger();
    const result = await purgeExpiredRows(makeThrowingD1("D1 unavailable"), logger, NOW);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("DATABASE_ERROR");
    expect(logger.error).toHaveBeenCalledTimes(RETENTION_RULES.length);
    expect(logger.error).toHaveBeenCalledWith("Failed to purge expired rows", undefined, {
      table: "sessions",
    });
  });

  it("counts zero for a result with no change count, and logs nothing", async () => {
    const logger = makeLogger();
    const result = await purgeExpiredRows(makeSparseD1({}), logger, NOW);
    expect(result.success && Object.values(result.data)).toEqual(RETENTION_RULES.map(() => 0));
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("uses the current time when none is given", async () => {
    const { db, raw } = makeSqliteD1();
    INSERTS.sync_history?.(raw, "old", "2020-01-01T00:00:00.000Z");
    INSERTS.sync_history?.(raw, "new", new Date().toISOString());
    await purgeExpiredRows(db, makeLogger());
    expect(remaining(raw, "sync_history")).toEqual(["new"]);
  });
});
