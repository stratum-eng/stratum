import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  QUEUE_WAIT_ALERT_MS,
  QUEUE_WAIT_ALERT_TITLE,
  QUEUE_WAIT_CLEAR_MS,
  QUEUE_WAIT_MIN_RUNS,
  QUEUE_WAIT_RETENTION_DAYS,
  dailyQueueWaitSummary,
  percentile,
  queueWaitStats,
  runQueueWaitCheck,
} from "../src/services/evaluation-queue-health";
import { recordQueueWait } from "../src/storage/evaluation-queue-waits";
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
  const { db } = makeSqliteD1();
  const kv = makeFakeKV();
  kv.store.set("project:@acme:ops", JSON.stringify(project));
  return {
    DB: db,
    STATE: kv,
    OPS_ALERT_PROJECT: "@acme/ops",
    ...overrides,
  } as unknown as Env;
}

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

describe("percentile", () => {
  it("is nearest-rank, so it is always a wait some run had", () => {
    const values = [5, 1, 4, 2, 3];
    expect(percentile(values, 50)).toBe(3);
    expect(percentile(values, 95)).toBe(5);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 95)).toBe(0);
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(hundred, 95)).toBe(95);
    expect(percentile(hundred, 50)).toBe(50);
  });

  it("summarises runs, p50, p95 and the longest wait", () => {
    expect(queueWaitStats([10, 30, 20])).toEqual({ runs: 3, p50Ms: 20, p95Ms: 30, maxMs: 30 });
    expect(queueWaitStats([])).toEqual({ runs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 });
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
