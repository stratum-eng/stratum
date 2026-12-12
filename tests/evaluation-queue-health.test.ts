import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  QUEUE_WAIT_ALERT_MS,
  QUEUE_WAIT_ALERT_TITLE,
  QUEUE_WAIT_CLEAR_MS,
  QUEUE_WAIT_MIN_RUNS,
  QUEUE_WAIT_RETENTION_DAYS,
  dailyQueueWaitSummary,
  runQueueWaitCheck,
} from "../src/services/evaluation-queue-health";
import { queueWaitStatsSince, recordQueueWait } from "../src/storage/evaluation-queue-waits";
import { listIssues } from "../src/storage/issues";
import type { Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1, makeThrowingD1 } from "./helpers/sqlite-d1";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;
(logger.child as ReturnType<typeof vi.fn>).mockReturnValue(logger);

beforeEach(() => {
  vi.clearAllMocks();
});

const NOW = new Date("2026-12-12T12:00:00.000Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const project: ProjectEntry = {
  id: "proj_ops",
  name: "ops",
  slug: "ops",
  namespace: "@acme",
  ownerId: "org_1",
  ownerType: "org",
  remote: "https://acct.artifacts.cloudflare.net/git/acme__ops.git",
  createdAt: NOW.toISOString(),
  visibility: "private",
};

function makeEnv(overrides: Partial<Env> = {}) {
  const { db, raw } = makeSqliteD1();
  lastRaw = raw;
  const kv = makeFakeKV();
  kv.store.set("project:@acme:ops", JSON.stringify(project));
  return {
    DB: db,
    STATE: kv,
    OPS_ALERT_PROJECT: "@acme/ops",
    ...overrides,
  } as unknown as Env;
}

let lastRaw: ReturnType<typeof makeSqliteD1>["raw"] | undefined;
let seq = 0;
/** A run picked up `agoMs` before NOW after waiting `waitMs`. */
async function pickup(env: Env, waitMs: number, agoMs = 5 * MINUTE) {
  const startedAt = new Date(NOW.getTime() - agoMs);
  seq++;
  await recordQueueWait(env.DB, logger, {
    runId: `erun_${seq}`,
    changeId: `chg_${seq}`,
    requestedAt: new Date(startedAt.getTime() - waitMs).toISOString(),
    startedAt: startedAt.toISOString(),
    waitMs,
  });
}

const openAlerts = async (env: Env) => {
  const listed = await listIssues(env.DB, logger, project.name, "open", { projectId: project.id });
  return (listed.success ? listed.data : []).filter((i) => i.title === QUEUE_WAIT_ALERT_TITLE);
};

describe("queue wait percentiles", () => {
  it("are nearest-rank, so each is a wait some run had", async () => {
    const since = new Date(NOW.getTime() - DAY);
    const five = makeEnv();
    for (const wait of [5, 1, 4, 2, 3]) await pickup(five, wait);
    expect(await queueWaitStatsSince(five.DB, logger, since)).toEqual({
      success: true,
      data: { runs: 5, p50Ms: 3, p95Ms: 5, maxMs: 5 },
    });
    const one = makeEnv();
    await pickup(one, 7);
    expect(await queueWaitStatsSince(one.DB, logger, since)).toEqual({
      success: true,
      data: { runs: 1, p50Ms: 7, p95Ms: 7, maxMs: 7 },
    });
    const hundred = makeEnv();
    for (let i = 100; i >= 1; i--) await pickup(hundred, i);
    expect(await queueWaitStatsSince(hundred.DB, logger, since)).toEqual({
      success: true,
      data: { runs: 100, p50Ms: 50, p95Ms: 95, maxMs: 100 },
    });
  });

  it("summarises runs, p50, p95 and the longest wait from the stored rows", async () => {
    const env = makeEnv();
    for (const wait of [10, 30, 20]) await pickup(env, wait);
    const stats = await queueWaitStatsSince(env.DB, logger, new Date(NOW.getTime() - DAY));
    expect(stats).toEqual({ success: true, data: { runs: 3, p50Ms: 20, p95Ms: 30, maxMs: 30 } });
    const none = await queueWaitStatsSince(env.DB, logger, NOW);
    expect(none).toEqual({ success: true, data: { runs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 } });
  });

  it("leaves inline runs out, since they never waited", async () => {
    const env = makeEnv();
    await pickup(env, 30 * MINUTE);
    await recordQueueWait(env.DB, logger, {
      runId: "erun_inline",
      changeId: "chg_inline",
      requestedAt: NOW.toISOString(),
      startedAt: NOW.toISOString(),
      waitMs: 0,
      source: "inline",
    });
    const stats = await queueWaitStatsSince(env.DB, logger, new Date(NOW.getTime() - DAY));
    expect(stats).toEqual({
      success: true,
      data: { runs: 1, p50Ms: 30 * MINUTE, p95Ms: 30 * MINUTE, maxMs: 30 * MINUTE },
    });
  });

  it("covers the whole window however many runs it holds", async () => {
    const env = makeEnv();
    // 30,000 pickups in the hour; the oldest 2,000 waited 20 minutes. A read
    // capped at the newest rows would miss them and report a short p95.
    const insert = lastRaw?.prepare(
      "INSERT INTO evaluation_queue_waits (run_id, change_id, requested_at, started_at, wait_ms) VALUES (?, ?, ?, ?, ?)",
    );
    lastRaw?.exec("BEGIN");
    for (let i = 0; i < 30_000; i++) {
      const slow = i < 2_000;
      const startedAt = new Date(NOW.getTime() - 55 * MINUTE + i * 100).toISOString();
      insert?.run(`erun_bulk_${i}`, "chg_bulk", startedAt, startedAt, slow ? 20 * MINUTE : 1000);
    }
    lastRaw?.exec("COMMIT");

    const result = await runQueueWaitCheck(env, logger, NOW);

    expect(result.stats).toEqual({
      runs: 30_000,
      p50Ms: 1000,
      p95Ms: 20 * MINUTE,
      maxMs: 20 * MINUTE,
    });
    expect(result.alert.status).toBe("opened");
  });
});

describe("recordQueueWait", () => {
  it("keeps the first pickup of a run", async () => {
    const env = makeEnv();
    const wait = {
      runId: "erun_x",
      changeId: "chg_x",
      requestedAt: "2026-12-12T11:00:00.000Z",
      startedAt: "2026-12-12T11:01:00.000Z",
      waitMs: MINUTE,
    };
    expect(await recordQueueWait(env.DB, logger, wait)).toBe(true);
    expect(
      await recordQueueWait(env.DB, logger, {
        ...wait,
        startedAt: "2026-12-12T11:09:00.000Z",
        waitMs: 9 * MINUTE,
      }),
    ).toBe(true);
    const rows = await env.DB.prepare("SELECT wait_ms FROM evaluation_queue_waits").all<{
      wait_ms: number;
    }>();
    expect(rows.results).toEqual([{ wait_ms: MINUTE }]);
  });

  it("never throws when the write fails", async () => {
    const env = makeEnv({ DB: makeThrowingD1() } as Partial<Env>);
    expect(
      await recordQueueWait(env.DB, logger, {
        runId: "erun_y",
        changeId: "chg_y",
        requestedAt: NOW.toISOString(),
        startedAt: NOW.toISOString(),
        waitMs: 0,
      }),
    ).toBe(false);
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe("runQueueWaitCheck", () => {
  it("raises an alert when the last hour's p95 wait passes ten minutes", async () => {
    const env = makeEnv();
    for (let i = 0; i < QUEUE_WAIT_MIN_RUNS; i++) await pickup(env, QUEUE_WAIT_ALERT_MS + MINUTE);

    const result = await runQueueWaitCheck(env, logger, NOW);

    expect(result.alert.status).toBe("opened");
    const [issue] = await openAlerts(env);
    expect(issue?.body).toContain(`In the last hour ${QUEUE_WAIT_MIN_RUNS} runs started`);
    expect(issue?.body).toContain("max_concurrency");
  });

  it("does not alert on too few runs, however slow", async () => {
    const env = makeEnv();
    for (let i = 0; i < QUEUE_WAIT_MIN_RUNS - 1; i++) await pickup(env, 30 * MINUTE);

    const result = await runQueueWaitCheck(env, logger, NOW);

    expect(result.alert.status).toBe("unchanged");
    expect(await openAlerts(env)).toHaveLength(0);
  });

  it("ignores runs picked up more than an hour ago", async () => {
    const env = makeEnv();
    for (let i = 0; i < QUEUE_WAIT_MIN_RUNS; i++) await pickup(env, 30 * MINUTE, 61 * MINUTE);

    const result = await runQueueWaitCheck(env, logger, NOW);

    expect(result.stats?.runs).toBe(0);
    expect(await openAlerts(env)).toHaveLength(0);
  });

  it("leaves an open alert open between the two thresholds, and closes it under the lower one", async () => {
    const env = makeEnv();
    for (let i = 0; i < QUEUE_WAIT_MIN_RUNS; i++) await pickup(env, QUEUE_WAIT_ALERT_MS + MINUTE);
    await runQueueWaitCheck(env, logger, NOW);
    expect(await openAlerts(env)).toHaveLength(1);

    // An hour later: waits between the clear and the alert lines.
    const later = new Date(NOW.getTime() + 70 * MINUTE);
    for (let i = 0; i < QUEUE_WAIT_MIN_RUNS; i++) {
      await recordQueueWait(env.DB, logger, {
        runId: `erun_mid_${i}`,
        changeId: "chg_mid",
        requestedAt: new Date(later.getTime() - 15 * MINUTE).toISOString(),
        startedAt: new Date(later.getTime() - 5 * MINUTE).toISOString(),
        waitMs: QUEUE_WAIT_CLEAR_MS + MINUTE,
      });
    }
    const middle = await runQueueWaitCheck(env, logger, later);
    expect(middle.alert.status).toBe("unchanged");
    expect(await openAlerts(env)).toHaveLength(1);

    const muchLater = new Date(later.getTime() + 70 * MINUTE);
    for (let i = 0; i < QUEUE_WAIT_MIN_RUNS; i++) {
      await recordQueueWait(env.DB, logger, {
        runId: `erun_fast_${i}`,
        changeId: "chg_fast",
        requestedAt: new Date(muchLater.getTime() - 3 * MINUTE).toISOString(),
        startedAt: new Date(muchLater.getTime() - 2 * MINUTE).toISOString(),
        waitMs: MINUTE,
      });
    }
    const cleared = await runQueueWaitCheck(env, logger, muchLater);
    expect(cleared.alert.status).toBe("closed");
    expect(await openAlerts(env)).toHaveLength(0);
  });

  it("closes an open alert after an hour in which no run started", async () => {
    const env = makeEnv();
    for (let i = 0; i < QUEUE_WAIT_MIN_RUNS; i++) await pickup(env, QUEUE_WAIT_ALERT_MS + MINUTE);
    await runQueueWaitCheck(env, logger, NOW);

    const result = await runQueueWaitCheck(env, logger, new Date(NOW.getTime() + 2 * 60 * MINUTE));

    expect(result.alert.status).toBe("closed");
  });

  it("leaves the alert as it is when the waits cannot be read", async () => {
    const env = makeEnv({ DB: makeThrowingD1() } as Partial<Env>);

    const result = await runQueueWaitCheck(env, logger, NOW);

    expect(result.stats).toBeNull();
    expect(result.alert).toEqual({ status: "unchanged", why: "the waits could not be read" });
  });
});

describe("dailyQueueWaitSummary", () => {
  it("reports the last day's p50 and p95 and prunes rows past retention", async () => {
    const env = makeEnv();
    await pickup(env, 1 * MINUTE, 2 * 60 * MINUTE);
    await pickup(env, 2 * MINUTE, 3 * 60 * MINUTE);
    await pickup(env, 9 * MINUTE, 4 * 60 * MINUTE);
    await pickup(env, 50 * MINUTE, 2 * DAY); // outside the day, inside retention
    await pickup(env, 50 * MINUTE, (QUEUE_WAIT_RETENTION_DAYS + 1) * DAY); // pruned

    const stats = await dailyQueueWaitSummary(env, logger, NOW);

    expect(stats).toEqual({ runs: 3, p50Ms: 2 * MINUTE, p95Ms: 9 * MINUTE, maxMs: 9 * MINUTE });
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM evaluation_queue_waits").first<{
      n: number;
    }>();
    expect(left?.n).toBe(4);
  });
});
