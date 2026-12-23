/**
 * SI-431: events storage against a real SQLite schema. Every filter of the
 * merged project feed, outbox rows with no project id (never listed for a
 * project and skipped by webhook delivery), the handlers record, and each
 * function's failure path.
 */
import { describe, expect, it, vi } from "vitest";
import { deliverEventToWebhooks } from "../src/queue/webhook-delivery";
import {
  type EventRecord,
  getEvent,
  incrementEventAttempts,
  insertEvent,
  listEventsForProjects,
  listProjectEvents,
  listRecentEvents,
  listStalePendingEvents,
  markEventFailed,
  markEventProcessed,
  setCompletedHandlers,
} from "../src/storage/events";
import type { Env } from "../src/types";
import { AppError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { makeThrowingD1 } from "./helpers/failing-d1";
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

const logger = makeLogger();
type Raw = ReturnType<typeof makeSqliteD1>["raw"];

/** Inserts an event row directly, with a chosen id and time. */
function row(
  raw: Raw,
  id: string,
  opts: {
    projectId?: string | null;
    type?: string;
    createdAt: string;
    status?: string;
    payload?: string;
    completedHandlers?: string;
  },
): void {
  raw
    .prepare(
      `INSERT INTO events (id, type, project, project_id, actor_type, payload, status, created_at, completed_handlers)
       VALUES (?, ?, 'api', ?, 'user', ?, ?, ?, ?)`,
    )
    .run(
      id,
      opts.type ?? "push",
      opts.projectId === undefined ? "prj_a" : opts.projectId,
      opts.payload ?? "{}",
      opts.status ?? "pending",
      opts.createdAt,
      opts.completedHandlers ?? "[]",
    );
}

const ids = (events: EventRecord[]) => events.map((event) => event.id);

describe("listEventsForProjects", () => {
  function seeded() {
    const d1 = makeSqliteD1();
    const { raw } = d1;
    row(raw, "evt_a1", { projectId: "prj_a", createdAt: "2026-12-01T00:00:01.000Z" });
    row(raw, "evt_a2", {
      projectId: "prj_a",
      type: "secret.updated",
      createdAt: "2026-12-01T00:00:02.000Z",
    });
    row(raw, "evt_b1", { projectId: "prj_b", createdAt: "2026-12-01T00:00:02.000Z" });
    row(raw, "evt_b2", {
      projectId: "prj_b",
      type: "issue.created",
      createdAt: "2026-12-01T00:00:03.000Z",
    });
    row(raw, "evt_c1", { projectId: "prj_c", createdAt: "2026-12-01T00:00:04.000Z" });
    // Legacy outbox row with no project id: never in any project's feed.
    row(raw, "evt_legacy", { projectId: null, createdAt: "2026-12-01T00:00:05.000Z" });
    return d1;
  }

  it("merges the groups newest first, equal times by id descending", async () => {
    const { db } = seeded();
    const result = await listEventsForProjects(db, logger, {
      groups: [{ projectIds: ["prj_a"] }, { projectIds: ["prj_b"] }],
    });
    expect(result.success && ids(result.data.events)).toEqual([
      "evt_b2",
      "evt_b1",
      "evt_a2",
      "evt_a1",
    ]);
    expect(result.success && result.data.hasMore).toBe(false);
  });

  it("keeps only one type when asked", async () => {
    const { db } = seeded();
    const result = await listEventsForProjects(db, logger, {
      groups: [{ projectIds: ["prj_a", "prj_b", "prj_c"] }],
      type: "push",
    });
    expect(result.success && ids(result.data.events)).toEqual(["evt_c1", "evt_b1", "evt_a1"]);
  });

  it("leaves out a group's excluded types, and the whole group when the type asked for is excluded", async () => {
    const { db } = seeded();
    const groups = [
      { projectIds: ["prj_a"], excludeTypes: ["secret.updated", "secret.updated"] },
      { projectIds: ["prj_b"] },
    ];
    const all = await listEventsForProjects(db, logger, { groups });
    expect(all.success && ids(all.data.events)).toEqual(["evt_b2", "evt_b1", "evt_a1"]);

    const secrets = await listEventsForProjects(db, logger, { groups, type: "secret.updated" });
    expect(secrets.success && secrets.data).toEqual({ events: [], hasMore: false });
  });

  it("pages with a cursor on time and id, skipping and repeating nothing", async () => {
    const { db } = seeded();
    const groups = [{ projectIds: ["prj_a", "prj_b", "prj_c"] }];
    const seen: string[] = [];
    let before: { createdAt: string; id: string } | undefined;
    while (true) {
      const page = await listEventsForProjects(db, logger, { groups, limit: 2, before });
      if (!page.success) throw page.error;
      seen.push(...ids(page.data.events));
      if (!page.data.hasMore) break;
      const last = page.data.events.at(-1);
      if (!last) break;
      before = { createdAt: last.createdAt, id: last.id };
    }
    expect(seen).toEqual(["evt_c1", "evt_b2", "evt_b1", "evt_a2", "evt_a1"]);
  });

  it("clamps the limit between 1 and 200", async () => {
    const { db, raw } = makeSqliteD1();
    for (let i = 0; i < 205; i++) {
      row(raw, `evt_${String(i).padStart(3, "0")}`, {
        createdAt: `2026-12-01T00:00:00.${String(i).padStart(3, "0")}Z`,
      });
    }
    const groups = [{ projectIds: ["prj_a"] }];
    const none = await listEventsForProjects(db, logger, { groups, limit: 0 });
    expect(none.success && none.data.events.length).toBe(1);
    expect(none.success && none.data.hasMore).toBe(true);
    const fraction = await listEventsForProjects(db, logger, { groups, limit: 2.9 });
    expect(fraction.success && fraction.data.events.length).toBe(2);
    const many = await listEventsForProjects(db, logger, { groups, limit: 1000 });
    expect(many.success && many.data.events.length).toBe(200);
    const byDefault = await listEventsForProjects(db, logger, { groups });
    expect(byDefault.success && byDefault.data.events.length).toBe(50);
  });

  it("queries more than one batch of project ids and lists an event once when two groups name its project", async () => {
    const { db, raw } = makeSqliteD1();
    const projectIds = Array.from({ length: 120 }, (_, i) => `prj_${i}`);
    projectIds.forEach((projectId, i) => {
      row(raw, `evt_${String(i).padStart(3, "0")}`, {
        projectId,
        createdAt: `2026-12-01T00:00:00.${String(i).padStart(3, "0")}Z`,
      });
    });
    const result = await listEventsForProjects(db, logger, {
      groups: [{ projectIds }, { projectIds: ["prj_119", "prj_0"] }],
      limit: 200,
    });
    expect(result.success && result.data.events.length).toBe(120);
    expect(result.success && result.data.events[0]?.id).toBe("evt_119");
    expect(result.success && result.data.events.at(-1)?.id).toBe("evt_000");
  });

  it("answers empty with no groups or no project ids, without a query", async () => {
    const db = makeThrowingD1(new Error("no query expected"));
    expect(await listEventsForProjects(db, logger, { groups: [] })).toEqual({
      success: true,
      data: { events: [], hasMore: false },
    });
    expect(await listEventsForProjects(db, logger, { groups: [{ projectIds: [] }] })).toEqual({
      success: true,
      data: { events: [], hasMore: false },
    });
  });

  it("returns a database error when a query fails", async () => {
    const result = await listEventsForProjects(makeThrowingD1(new Error("D1 down")), logger, {
      groups: [{ projectIds: ["prj_a"] }],
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("DATABASE_ERROR");
    expect(result.error.message).toBe("D1 down");
  });
});

describe("outbox rows with no project id", () => {
  it("are stored, read back without a project id, and listed for no project", async () => {
    const { db, raw } = makeSqliteD1();
    const inserted = await insertEvent(db, logger, {
      type: "push",
      project: "api",
      actorType: "system",
      payload: { ref: "main" },
    });
    if (!inserted.success) throw inserted.error;
    expect(inserted.data).not.toHaveProperty("projectId");
    expect(inserted.data).not.toHaveProperty("actorId");
    const stored = raw
      .prepare("SELECT project_id, actor_id FROM events WHERE id = ?")
      .get(inserted.data.id) as { project_id: string | null; actor_id: string | null };
    expect(stored).toEqual({ project_id: null, actor_id: null });

    const fetched = await getEvent(db, logger, inserted.data.id);
    if (!fetched.success) throw fetched.error;
    expect(fetched.data.projectId).toBeUndefined();
    expect(fetched.data.actorId).toBeUndefined();
    expect(fetched.data.processedAt).toBeUndefined();

    const recent = await listRecentEvents(db, logger);
    expect(recent.success && ids(recent.data)).toEqual([inserted.data.id]);
    const projectFeed = await listProjectEvents(db, logger, "api");
    expect(projectFeed.success && projectFeed.data).toEqual([]);
  });

  it("are skipped by webhook delivery without a lookup", async () => {
    const { db } = makeSqliteD1();
    const inserted = await insertEvent(db, logger, {
      type: "push",
      project: "api",
      actorType: "system",
      payload: {},
    });
    if (!inserted.success) throw inserted.error;
    const fetched = await getEvent(db, logger, inserted.data.id);
    if (!fetched.success) throw fetched.error;

    const delivering = makeLogger();
    const env = { DB: makeThrowingD1(new Error("no lookup expected")) } as unknown as Env;
    await deliverEventToWebhooks(env, fetched.data, delivering);
    expect(delivering.warn).toHaveBeenCalledWith(
      "Skipping webhook delivery for an event with no project_id",
      { eventId: inserted.data.id, eventType: "push", project: "api" },
    );
  });
});

describe("event rows", () => {
  it("record a project id, an actor and the handlers already run", async () => {
    const { db } = makeSqliteD1();
    const inserted = await insertEvent(db, logger, {
      type: "change.merged",
      project: "api",
      projectId: "prj_a",
      actorType: "agent",
      actorId: "agt_1",
      payload: { changeId: "chg_1" },
    });
    if (!inserted.success) throw inserted.error;
    expect(inserted.data.projectId).toBe("prj_a");

    expect((await setCompletedHandlers(db, logger, inserted.data.id, ["a", "b"])).success).toBe(
      true,
    );
    await incrementEventAttempts(db, logger, inserted.data.id);
    await markEventProcessed(db, logger, inserted.data.id);

    const fetched = await getEvent(db, logger, inserted.data.id);
    if (!fetched.success) throw fetched.error;
    expect(fetched.data).toMatchObject({
      projectId: "prj_a",
      actorId: "agt_1",
      status: "processed",
      attempts: 1,
      completedHandlers: ["a", "b"],
      payload: { changeId: "chg_1" },
    });
    expect(fetched.data.processedAt).toBeDefined();

    await markEventFailed(db, logger, inserted.data.id);
    const failed = await getEvent(db, logger, inserted.data.id);
    expect(failed.success && failed.data.status).toBe("failed");

    const missing = await getEvent(db, logger, "evt_missing");
    expect(!missing.success && missing.error.code).toBe("NOT_FOUND");
  });

  it("read malformed payloads and handler lists as empty", async () => {
    const { db, raw } = makeSqliteD1();
    const at = "2026-12-01T00:00:00.000Z";
    row(raw, "evt_array", { createdAt: at, payload: "[1,2]", completedHandlers: '["a", 3, null]' });
    row(raw, "evt_null", { createdAt: at, payload: "null", completedHandlers: '{"a": 1}' });
    row(raw, "evt_broken", { createdAt: at, payload: "{", completedHandlers: "[" });
    row(raw, "evt_blank", { createdAt: at, completedHandlers: "" });
    const warn = makeLogger();

    const array = await getEvent(db, warn, "evt_array");
    expect(array.success && array.data.payload).toEqual({});
    expect(array.success && array.data.completedHandlers).toEqual(["a"]);
    const nul = await getEvent(db, warn, "evt_null");
    expect(nul.success && nul.data.payload).toEqual({});
    expect(nul.success && nul.data.completedHandlers).toEqual([]);
    const broken = await getEvent(db, warn, "evt_broken");
    expect(broken.success && broken.data.payload).toEqual({});
    expect(broken.success && broken.data.completedHandlers).toEqual([]);
    const blank = await getEvent(db, warn, "evt_blank");
    expect(blank.success && blank.data.completedHandlers).toEqual([]);
    expect(warn.warn).toHaveBeenCalledWith("Event payload is not valid JSON", {
      eventId: "evt_broken",
    });
    expect(warn.warn).toHaveBeenCalledWith("Event completed_handlers is not valid JSON", {
      eventId: "evt_broken",
    });
  });

  it("list stale pending events oldest first, up to the limit", async () => {
    const { db, raw } = makeSqliteD1();
    const old = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    row(raw, "evt_old", { createdAt: old(30) });
    row(raw, "evt_older", { createdAt: old(60) });
    row(raw, "evt_fresh", { createdAt: old(1) });
    row(raw, "evt_done", { createdAt: old(90), status: "processed" });

    const stale = await listStalePendingEvents(db, logger, { olderThanMs: 5 * 60_000 });
    expect(stale.success && ids(stale.data)).toEqual(["evt_older", "evt_old"]);
    const one = await listStalePendingEvents(db, logger, { olderThanMs: 5 * 60_000, limit: 1 });
    expect(one.success && ids(one.data)).toEqual(["evt_older"]);
  });
});

describe("events storage failures", () => {
  const failing = makeThrowingD1(new Error("D1 down"));
  const failingWithString = makeThrowingD1("D1 down");
  const appErrorDb = makeThrowingD1(new AppError("busy", "RATE_LIMITED", 429));

  it.each([
    [
      "insertEvent",
      (db: D1Database) =>
        insertEvent(db, logger, { type: "t", project: "p", actorType: "user", payload: {} }),
    ],
    ["getEvent", (db: D1Database) => getEvent(db, logger, "evt_1")],
    ["listProjectEvents", (db: D1Database) => listProjectEvents(db, logger, "prj_a")],
    ["listRecentEvents", (db: D1Database) => listRecentEvents(db, logger)],
    ["markEventProcessed", (db: D1Database) => markEventProcessed(db, logger, "evt_1")],
    ["markEventFailed", (db: D1Database) => markEventFailed(db, logger, "evt_1")],
    ["incrementEventAttempts", (db: D1Database) => incrementEventAttempts(db, logger, "evt_1")],
    ["setCompletedHandlers", (db: D1Database) => setCompletedHandlers(db, logger, "evt_1", [])],
    [
      "listStalePendingEvents",
      (db: D1Database) => listStalePendingEvents(db, logger, { olderThanMs: 1 }),
    ],
  ] as const)("%s returns a database error", async (operation, call) => {
    const thrown = await call(failing);
    expect(thrown.success).toBe(false);
    if (thrown.success) return;
    expect(thrown.error.code).toBe("DATABASE_ERROR");
    expect(thrown.error.message).toBe("D1 down");

    const stringThrown = await call(failingWithString);
    expect(stringThrown.success).toBe(false);
    if (stringThrown.success) return;
    expect(stringThrown.error.message).toBe(`Failed in ${operation}`);

    // An AppError passes through as it is.
    const passed = await call(appErrorDb);
    expect(passed.success).toBe(false);
    if (passed.success) return;
    expect(passed.error.code).toBe("RATE_LIMITED");
  });
});
