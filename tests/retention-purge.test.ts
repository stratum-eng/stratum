/**
 * SI-181: expired sessions and old events, delivery logs, failed imports,
 * import metrics and sync history are deleted; everything else stays.
 */
import { describe, expect, it } from "vitest";
import { purgeExpiredRows, RETENTION_BATCH } from "../src/storage/retention";
import { createLogger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ component: "test" });
const NOW = new Date("2026-12-13T06:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();
/** The `CURRENT_TIMESTAMP` form some tables default to. */
const sqlTime = (iso: string) => iso.slice(0, 19).replace("T", " ");

function count(raw: ReturnType<typeof makeSqliteD1>["raw"], table: string): number {
  return (raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function seed() {
  const d1 = makeSqliteD1();
  const { raw } = d1;
  raw.exec("PRAGMA foreign_keys = OFF");
  const session = raw.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, 'u1', ?)");
  session.run("s-live", daysAgo(-7));
  session.run("s-just-expired", daysAgo(0.5));
  session.run("s-old", daysAgo(2));
  const event = raw.prepare(
    "INSERT INTO events (id, type, project, status, created_at) VALUES (?, 'push', 'p', ?, ?)",
  );
  event.run("e-new", "processed", daysAgo(10));
  event.run("e-old", "processed", daysAgo(91));
  event.run("e-old-failed", "failed", daysAgo(120));
  event.run("e-old-pending", "pending", daysAgo(120));
  const delivery = raw.prepare(
    "INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, status, created_at) VALUES (?, 'w', 'e', 'push', 'success', ?)",
  );
  delivery.run("d-new", daysAgo(29));
  delivery.run("d-old", daysAgo(31));
  const failed = raw.prepare(
    "INSERT INTO failed_imports (namespace, slug, error_type, error_message, created_at) VALUES ('n', 's', 'x', 'y', ?)",
  );
  failed.run(sqlTime(daysAgo(89)));
  failed.run(sqlTime(daysAgo(91)));
  const metric = raw.prepare(
    "INSERT INTO import_metrics (metric_type, value, recorded_at) VALUES ('import_started', 1, ?)",
  );
  metric.run(sqlTime(daysAgo(1)));
  metric.run(sqlTime(daysAgo(200)));
  const sync = raw.prepare(
    "INSERT INTO sync_history (namespace, slug, trigger, status, started_at) VALUES ('n', 's', 'auto', 'success', ?)",
  );
  sync.run(daysAgo(5));
  sync.run(daysAgo(95));
  return d1;
}

describe("purgeExpiredRows", () => {
  it("deletes only rows past each table's retention", async () => {
    const { db, raw } = seed();
    const result = await purgeExpiredRows(db, logger, NOW);
    expect(result.success && result.data).toEqual({
      sessions: 1,
      events: 2,
      webhook_deliveries: 1,
      failed_imports: 1,
      import_metrics: 1,
      sync_history: 1,
    });
    expect(
      raw
        .prepare("SELECT id FROM sessions ORDER BY id")
        .all()
        .map((r) => (r as { id: string }).id),
    ).toEqual(["s-just-expired", "s-live"]);
    expect(
      raw
        .prepare("SELECT id FROM events ORDER BY id")
        .all()
        .map((r) => (r as { id: string }).id),
    ).toEqual(["e-new", "e-old-pending"]);
    for (const table of [
      "webhook_deliveries",
      "failed_imports",
      "import_metrics",
      "sync_history",
    ]) {
      expect(count(raw, table)).toBe(1);
    }
  });

  it("compares whole days, the same for both timestamp forms", async () => {
    const { db, raw } = makeSqliteD1();
    const insert = raw.prepare(
      "INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, status, created_at) VALUES (?, 'w', 'e', 'push', 'success', ?)",
    );
    // The 30-day cutoff falls on 2026-11-13 at 06:00.
    insert.run("same-day-iso", "2026-11-13T01:00:00.000Z");
    insert.run("same-day-sql", "2026-11-13 01:00:00");
    insert.run("day-before-iso", "2026-11-12T23:59:59.000Z");
    insert.run("day-before-sql", "2026-11-12 23:59:59");
    await purgeExpiredRows(db, logger, NOW);
    expect(
      raw
        .prepare("SELECT id FROM webhook_deliveries ORDER BY id")
        .all()
        .map((r) => (r as { id: string }).id),
    ).toEqual(["same-day-iso", "same-day-sql"]);
  });

  it("deletes at most one batch per table per run", async () => {
    const { db, raw } = makeSqliteD1();
    const insert = raw.prepare(
      "INSERT INTO sync_history (namespace, slug, trigger, status, started_at) VALUES ('n', 's', 'auto', 'success', ?)",
    );
    for (let i = 0; i < RETENTION_BATCH + 3; i++) insert.run(daysAgo(100));
    const first = await purgeExpiredRows(db, logger, NOW);
    expect(first.success && first.data.sync_history).toBe(RETENTION_BATCH);
    const second = await purgeExpiredRows(db, logger, NOW);
    expect(second.success && second.data.sync_history).toBe(3);
  });
});
