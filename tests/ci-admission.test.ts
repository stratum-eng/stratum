/**
 * Monthly CI caps decided one job at a time (SI-206): a job waits to be
 * admitted, counts toward no cap until it is, and one conditional write
 * admits it only while the caps still have room.
 */
import { describe, expect, it, vi } from "vitest";
import { CI_INSTANCE_USD_PER_MINUTE, ciPriceTable } from "../src/services/ci-executor";
import {
  admitCiJob,
  CHECK_SUMMARY_SUPERSEDED,
  ciMinutesByInstanceSince,
  ciMinutesUsedSince,
  createCheckRuns,
} from "../src/storage/checks";
import type { Logger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const NOW = new Date("2026-12-15T12:00:00.000Z");
const MONTH_START = new Date("2026-12-01T00:00:00.000Z");
/** A one-minute allowance keeps the arithmetic plain: a job's limit is its deadline less a minute. */
const ALLOWANCE_MS = 60_000;
const at = (minutesFromNow: number) =>
  new Date(NOW.getTime() + minutesFromNow * 60_000).toISOString();

/** A two-step job for `changeId`, with a `limitMinutes` time limit, waiting to be admitted. */
async function waitingJob(
  db: D1Database,
  changeId: string,
  options: { projectId?: string; limitMinutes?: number; instance?: string } = {},
): Promise<string[]> {
  const created = await createCheckRuns(db, logger, {
    changeId,
    projectId: options.projectId ?? "prj_a",
    revision: "rev",
    names: ["lint", "test"],
    secretRef: "ci",
    ciConfigDigest: "digest",
    ...(options.instance !== undefined ? { ciInstance: options.instance } : {}),
    awaitAdmission: true,
    deadlineAt: at((options.limitMinutes ?? 40) + 1),
    supersede: "all",
    now: NOW.toISOString(),
  });
  if (!created.success) throw created.error;
  return created.data.map((run) => run.id);
}

function admit(
  db: D1Database,
  runIds: string[],
  caps: Pick<Parameters<typeof admitCiJob>[2], "minutesLimit" | "spendLimit">,
) {
  return admitCiJob(db, logger, {
    runIds,
    projectId: "prj_a",
    since: MONTH_START,
    now: NOW,
    deadlineAllowanceMs: ALLOWANCE_MS,
    ...caps,
  });
}

async function projectMinutes(db: D1Database, projectId = "prj_a") {
  const usage = await ciMinutesUsedSince(db, logger, projectId, MONTH_START, NOW, {
    deadlineAllowanceMs: ALLOWANCE_MS,
  });
  if (!usage.success) throw usage.error;
  return usage.data;
}

describe("admitCiJob: the monthly minutes cap", () => {
  it("admits exactly one of two jobs created at the same moment when there is room for one", async () => {
    const { db } = makeSqliteD1();
    // Both jobs exist before either is decided: the interleaving where the
    // old read-then-send check judged each without the other settled.
    const first = await waitingJob(db, "chg_first");
    const second = await waitingJob(db, "chg_second");
    // A waiting job holds nothing, so neither sees the other yet.
    expect(await projectMinutes(db)).toEqual({ used: 0, reserved: 0 });

    const admittedFirst = await admit(db, first, { minutesLimit: 30 });
    const admittedSecond = await admit(db, second, { minutesLimit: 30 });
    expect(admittedFirst).toEqual({ success: true, data: true });
    expect(admittedSecond).toEqual({ success: true, data: false });
    // The admitted job now holds its 40 minutes.
    expect(Math.round((await projectMinutes(db)).reserved)).toBe(40);
  });

  it("admits both when the first leaves room under the cap, as one after the other would", async () => {
    const { db } = makeSqliteD1();
    const first = await waitingJob(db, "chg_first");
    const second = await waitingJob(db, "chg_second");
    expect(await admit(db, first, { minutesLimit: 100 })).toEqual({ success: true, data: true });
    expect(await admit(db, second, { minutesLimit: 100 })).toEqual({ success: true, data: true });
    expect(Math.round((await projectMinutes(db)).reserved)).toBe(80);
  });

  it("counts another project's jobs only toward the instance cap, not this project's minutes", async () => {
    const { db } = makeSqliteD1();
    const other = await waitingJob(db, "chg_other", { projectId: "prj_b" });
    expect(
      await admitCiJob(db, logger, {
        runIds: other,
        projectId: "prj_b",
        since: MONTH_START,
        now: NOW,
        deadlineAllowanceMs: ALLOWANCE_MS,
        minutesLimit: 30,
      }),
    ).toEqual({ success: true, data: true });
    const mine = await waitingJob(db, "chg_mine");
    expect(await admit(db, mine, { minutesLimit: 30 })).toEqual({ success: true, data: true });
  });

  it("admits a job only once, and never one whose runs are no longer queued", async () => {
    const { db, raw } = makeSqliteD1();
    const job = await waitingJob(db, "chg_job");
    expect(await admit(db, job, { minutesLimit: 30 })).toEqual({ success: true, data: true });
    expect(await admit(db, job, { minutesLimit: 30 })).toEqual({ success: true, data: false });

    const ended = await waitingJob(db, "chg_ended");
    raw.prepare("UPDATE checks SET status = 'errored' WHERE change_id = 'chg_ended'").run();
    expect(await admit(db, ended, {})).toEqual({ success: true, data: false });
  });

  it("admits all of a job's runs or none: one superseded in between refuses the rest", async () => {
    const { db, raw } = makeSqliteD1();
    const job = await waitingJob(db, "chg_partial");
    raw
      .prepare("UPDATE checks SET status = 'errored', summary = ? WHERE id = ?")
      .run(CHECK_SUMMARY_SUPERSEDED, job[0] ?? "");
    expect(await admit(db, job, { minutesLimit: 1_000 })).toEqual({ success: true, data: false });
    const waiting = raw
      .prepare("SELECT COUNT(*) AS n FROM checks WHERE ci_admission_pending = 1")
      .get() as { n: number };
    expect(waiting.n).toBe(2);
  });

  it("admits with no cap given, and a job sent while no cap applied counts once one does", async () => {
    const { db } = makeSqliteD1();
    const job = await waitingJob(db, "chg_job");
    expect(await admit(db, job, {})).toEqual({ success: true, data: true });
    // Created without waiting: counted from the start.
    const created = await createCheckRuns(db, logger, {
      changeId: "chg_uncapped",
      projectId: "prj_a",
      revision: "rev",
      names: ["test"],
      secretRef: "ci",
      ciConfigDigest: "digest",
      deadlineAt: at(21),
      supersede: "all",
      now: NOW.toISOString(),
    });
    if (!created.success) throw created.error;
    expect(Math.round((await projectMinutes(db)).reserved)).toBe(40 + 20);
  });
});

describe("admitCiJob: the instance spend cap", () => {
  it("admits exactly one of two projects' jobs decided at once when there is room for one", async () => {
    const { db } = makeSqliteD1();
    const prices = ciPriceTable({});
    // 40 minutes on standard-2 is about $0.086: under a 5-cent cap there is
    // room for one job, and once it holds its time, none for another.
    const a = await waitingJob(db, "chg_a", { projectId: "prj_a", instance: "standard-2" });
    const b = await waitingJob(db, "chg_b", { projectId: "prj_b", instance: "standard-2" });
    const spendLimit = { usd: 0.05, prices };
    expect(await admit(db, a, { spendLimit })).toEqual({ success: true, data: true });
    expect(
      await admitCiJob(db, logger, {
        runIds: b,
        projectId: "prj_b",
        since: MONTH_START,
        now: NOW,
        deadlineAllowanceMs: ALLOWANCE_MS,
        spendLimit,
      }),
    ).toEqual({ success: true, data: false });
  });

  it("prices held minutes by size, a run with none at the default size", async () => {
    const { db } = makeSqliteD1();
    const prices = ciPriceTable({ CI_EXECUTOR_DEFAULT_INSTANCE: "lite" });
    // 40 minutes on lite (the default here) is under a cent.
    const unsized = await waitingJob(db, "chg_unsized");
    expect(await admit(db, unsized, { spendLimit: { usd: 0.01, prices } })).toEqual({
      success: true,
      data: true,
    });
    const held = 40 * CI_INSTANCE_USD_PER_MINUTE.lite;
    // A second job fits only if the first was priced at lite, not the largest size.
    const next = await waitingJob(db, "chg_next");
    expect(await admit(db, next, { spendLimit: { usd: held + 0.0001, prices } })).toEqual({
      success: true,
      data: true,
    });
  });

  it("checks both caps in the same write", async () => {
    const { db } = makeSqliteD1();
    const job = await waitingJob(db, "chg_job", { instance: "standard-2" });
    // Room in minutes, none in dollars.
    expect(
      await admit(db, job, {
        minutesLimit: 1_000,
        spendLimit: { usd: 0.000_001, prices: ciPriceTable({}) },
      }),
    ).toEqual({ success: true, data: true });
    const next = await waitingJob(db, "chg_next", { instance: "standard-2" });
    expect(
      await admit(db, next, {
        minutesLimit: 1_000,
        spendLimit: { usd: 0.000_001, prices: ciPriceTable({}) },
      }),
    ).toEqual({ success: true, data: false });
  });
});

describe("what a superseded job holds", () => {
  const insert = (raw: ReturnType<typeof makeSqliteD1>["raw"]) =>
    raw.prepare(
      `INSERT INTO checks (id, change_id, project_id, revision, name, attempt, status, summary,
         secret_ref, ci_config_digest, created_at, updated_at, started_at, completed_at, deadline_at)
       VALUES (?, ?, 'prj_a', 'rev', ?, 1, ?, ?, 'x', 'digest', ?, ?, ?, ?, ?)`,
    );

  it("holds the rest of its limit until its deadline once it had started", async () => {
    const { db, raw } = makeSqliteD1();
    // A 40-minute job created 12 minutes ago: its first step ran from 11 to
    // 6 minutes ago, its second started 6 minutes ago and was superseded 2
    // minutes ago. It ran 9 minutes before it was superseded, and the
    // executor's cancel may not have reached it, so 31 more stay held.
    const deadline = at(40 - 12 + 1);
    insert(raw).run(
      "c1",
      "chg_old",
      "lint",
      "passed",
      null,
      at(-12),
      at(-6),
      at(-11),
      at(-6),
      deadline,
    );
    insert(raw).run(
      "c2",
      "chg_old",
      "test",
      "errored",
      CHECK_SUMMARY_SUPERSEDED,
      at(-12),
      at(-2),
      at(-6),
      at(-2),
      deadline,
    );
    const usage = await projectMinutes(db);
    expect(usage.used).toBeCloseTo(9, 5);
    expect(usage.reserved).toBeCloseTo(31, 5);

    // Past its deadline the executor has stopped it at its own time limit.
    const later = await ciMinutesUsedSince(
      db,
      logger,
      "prj_a",
      MONTH_START,
      new Date(Date.parse(deadline) + 1_000),
      { deadlineAllowanceMs: ALLOWANCE_MS },
    );
    if (!later.success) throw later.error;
    expect(later.data.reserved).toBe(0);
  });

  it("holds nothing for a superseded job that never started, or one that ended on its own", async () => {
    const { db, raw } = makeSqliteD1();
    const deadline = at(30);
    insert(raw).run(
      "c1",
      "chg_unstarted",
      "test",
      "errored",
      CHECK_SUMMARY_SUPERSEDED,
      at(-3),
      at(-1),
      null,
      at(-1),
      deadline,
    );
    insert(raw).run(
      "c2",
      "chg_done",
      "test",
      "failed",
      "1 failed",
      at(-9),
      at(-4),
      at(-8),
      at(-4),
      deadline,
    );
    const usage = await projectMinutes(db);
    expect(usage.used).toBeCloseTo(4, 5);
    expect(usage.reserved).toBe(0);
  });

  it("holds it in the instance's count too", async () => {
    const { db, raw } = makeSqliteD1();
    const deadline = at(40 - 12 + 1);
    insert(raw).run(
      "c1",
      "chg_old",
      "test",
      "errored",
      CHECK_SUMMARY_SUPERSEDED,
      at(-12),
      at(-2),
      at(-10),
      at(-2),
      deadline,
    );
    const minutes = await ciMinutesByInstanceSince(db, logger, MONTH_START, NOW, {
      deadlineAllowanceMs: ALLOWANCE_MS,
      defaultInstance: "standard-1",
    });
    if (!minutes.success) throw minutes.error;
    expect(minutes.data).toHaveLength(1);
    expect(minutes.data[0]?.used).toBeCloseTo(8, 5);
    expect(minutes.data[0]?.reserved).toBeCloseTo(32, 5);
  });
});
