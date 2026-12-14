/**
 * The instance's monthly first-party CI spend cap (SI-118 part 3): prices,
 * settings, the refusal, and the count by container size.
 */
import { describe, expect, it, vi } from "vitest";
import {
  CI_INSTANCE_USD_PER_MINUTE,
  ciDefaultInstance,
  ciSpendLimit,
  ciSpendRefusal,
  ciSpendUsd,
} from "../src/services/ci-executor";
import {
  ciMinutesByInstanceSince,
  ciRunFailedWithSince,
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

describe("CI container prices", () => {
  it("prices a minute from Containers list prices at the size's full vCPUs", () => {
    // standard-2: 6 GiB x $0.0000025 + 1 vCPU x $0.00002 + 12 GB x $0.00000007, per second.
    expect(CI_INSTANCE_USD_PER_MINUTE["standard-2"]).toBeCloseTo(0.0021504, 10);
    expect(CI_INSTANCE_USD_PER_MINUTE["standard-1"]).toBeCloseTo(0.0012336, 10);
    expect(CI_INSTANCE_USD_PER_MINUTE.lite).toBeCloseTo(0.0001209, 10);
    const sizes = Object.values(CI_INSTANCE_USD_PER_MINUTE);
    expect([...sizes].sort((a, b) => a - b)).toEqual(sizes);
  });

  it("prices a size it does not know at the largest, and adds held minutes apart", () => {
    const spend = ciSpendUsd([
      { instance: "standard-2", used: 100, reserved: 0 },
      { instance: "lite", used: 0, reserved: 1000 },
      { instance: "standard-9", used: 10, reserved: 0 },
      { instance: "toString", used: 1, reserved: 0 },
      { instance: "__proto__", used: 1, reserved: 0 },
    ]);
    expect(spend.used).toBeCloseTo(
      100 * CI_INSTANCE_USD_PER_MINUTE["standard-2"] +
        12 * CI_INSTANCE_USD_PER_MINUTE["standard-4"],
      10,
    );
    expect(spend.reserved).toBeCloseTo(1000 * CI_INSTANCE_USD_PER_MINUTE.lite, 10);
  });

  it("takes the default size from the setting, and an unknown one at the largest", () => {
    expect(ciDefaultInstance({})).toBe("standard-1");
    expect(ciDefaultInstance({ CI_EXECUTOR_DEFAULT_INSTANCE: " standard-2 " })).toBe("standard-2");
    expect(ciDefaultInstance({ CI_EXECUTOR_DEFAULT_INSTANCE: "huge" })).toBe("standard-4");
    // Names Object.prototype holds are not sizes either.
    for (const name of ["toString", "constructor", "__proto__"]) {
      expect(ciDefaultInstance({ CI_EXECUTOR_DEFAULT_INSTANCE: name })).toBe("standard-4");
    }
  });
});

describe("ciSpendLimit and ciSpendRefusal", () => {
  it("reads the cap in dollars, and refuses a value that is not a positive number", () => {
    expect(ciSpendLimit({})).toBeNull();
    expect(ciSpendLimit({ CI_EXECUTOR_MONTHLY_USD: "  " })).toBeNull();
    expect(ciSpendLimit({ CI_EXECUTOR_MONTHLY_USD: "40" })).toEqual({ usd: 40 });
    expect(ciSpendLimit({ CI_EXECUTOR_MONTHLY_USD: "12.50" })).toEqual({ usd: 12.5 });
    for (const bad of ["0", "-5", "$40", "1e3", "lots", "0.0"]) {
      expect(ciSpendLimit({ CI_EXECUTOR_MONTHLY_USD: bad })).toEqual({ invalid: true });
    }
  });

  it("refuses once used and held spend reach the cap, naming no amounts", () => {
    const limit = { usd: 40 };
    expect(ciSpendRefusal(null, { used: 999, reserved: 0 }, NOW)).toBeNull();
    expect(ciSpendRefusal(limit, { used: 30, reserved: 9.99 }, NOW)).toBeNull();
    const refusal = ciSpendRefusal(limit, { used: 30, reserved: 10 }, NOW);
    expect(refusal).toBe(
      "this instance's first-party CI has reached its monthly spend limit; it resets on 2027-01-01 (UTC)",
    );
    expect(refusal).not.toMatch(/\d+\.\d|\$/);
  });
});

describe("ciMinutesByInstanceSince", () => {
  it("counts every project by container size, the unrecorded ones at the default", async () => {
    const { db, raw } = makeSqliteD1();
    const insert = raw.prepare(
      `INSERT INTO checks (id, change_id, project_id, revision, name, attempt, status, secret_ref,
         ci_config_digest, ci_instance, created_at, updated_at, started_at, completed_at, deadline_at)
       VALUES (?, ?, ?, 'rev', 'test', 1, ?, 'x', ?, ?, ?, ?, ?, ?, ?)`,
    );
    const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();
    // Finished: 10 minutes on standard-2 (project a), 5 with no size (project b).
    insert.run(
      "c1",
      "chg_1",
      "a",
      "passed",
      "d",
      "standard-2",
      at(60),
      at(60),
      at(60),
      at(50),
      at(0),
    );
    insert.run("c2", "chg_2", "b", "passed", "d", null, at(60), at(60), at(40), at(35), at(0));
    // A project runner's check (no digest) is not first-party CI.
    insert.run("c3", "chg_3", "a", "passed", null, null, at(60), at(60), at(60), at(30), at(0));
    // Last month: not counted.
    insert.run(
      "c4",
      "chg_4",
      "a",
      "passed",
      "d",
      "standard-2",
      "2026-11-30T23:00:00.000Z",
      "2026-11-30T23:00:00.000Z",
      "2026-11-30T23:00:00.000Z",
      "2026-11-30T23:30:00.000Z",
      "2026-12-01T00:00:00.000Z",
    );
    // Queued on lite with 20 minutes of run time left (1-minute allowance).
    const deadline = new Date(NOW.getTime() + 21 * 60_000).toISOString();
    insert.run(
      "c5",
      "chg_5",
      "b",
      "queued",
      "d",
      "lite",
      NOW.toISOString(),
      NOW.toISOString(),
      null,
      null,
      deadline,
    );
    // Queued, but it is the job being decided.
    insert.run(
      "c6",
      "chg_6",
      "a",
      "queued",
      "d",
      "standard-2",
      NOW.toISOString(),
      NOW.toISOString(),
      null,
      null,
      deadline,
    );

    const result = await ciMinutesByInstanceSince(
      db,
      logger,
      new Date("2026-12-01T00:00:00.000Z"),
      NOW,
      {
        exclude: { changeId: "chg_6", revision: "rev", createdAt: NOW.toISOString() },
        deadlineAllowanceMs: 60_000,
        defaultInstance: "standard-1",
      },
    );
    if (!result.success) throw result.error;
    const byInstance = Object.fromEntries(result.data.map((row) => [row.instance, row]));
    expect(Object.keys(byInstance).sort()).toEqual(["lite", "standard-1", "standard-2"]);
    expect(byInstance["standard-2"]?.used).toBeCloseTo(10, 5);
    expect(byInstance["standard-2"]?.reserved).toBe(0);
    expect(byInstance["standard-1"]?.used).toBeCloseTo(5, 5);
    expect(byInstance.lite?.used).toBe(0);
    expect(byInstance.lite?.reserved).toBeCloseTo(20, 5);
  });
});

describe("createCheckRuns", () => {
  it("records the container size a CI job asked for, and none when it asked for none", async () => {
    const { db, raw } = makeSqliteD1();
    const base = {
      projectId: "p",
      revision: "rev",
      names: ["test"],
      secretRef: "ci",
      ciConfigDigest: "d",
      deadlineAt: "2026-12-15T13:00:00.000Z",
      supersede: "all" as const,
    };
    await createCheckRuns(db, logger, { ...base, changeId: "chg_sized", ciInstance: "standard-3" });
    await createCheckRuns(db, logger, { ...base, changeId: "chg_plain" });
    const rows = raw
      .prepare("SELECT change_id, ci_instance FROM checks ORDER BY change_id")
      .all() as { change_id: string; ci_instance: string | null }[];
    expect(rows).toEqual([
      { change_id: "chg_plain", ci_instance: null },
      { change_id: "chg_sized", ci_instance: "standard-3" },
    ]);
  });
});

describe("ciRunFailedWithSince", () => {
  it("finds a first-party run failed this month with that summary, and nothing else", async () => {
    const { db, raw } = makeSqliteD1();
    const insert = raw.prepare(
      `INSERT INTO checks (id, change_id, project_id, revision, name, attempt, status, secret_ref,
         ci_config_digest, summary, created_at, updated_at, deadline_at)
       VALUES (?, ?, 'p', 'rev', 'test', 1, ?, 'x', ?, ?, ?, ?, ?)`,
    );
    const lead = "Dispatch failed: this instance's first-party CI has reached";
    const since = new Date("2026-12-01T00:00:00.000Z");
    const look = async () => {
      const found = await ciRunFailedWithSince(db, logger, since, lead);
      if (!found.success) throw found.error;
      return found.data;
    };
    const at = NOW.toISOString();
    // Last month's refusal, a project runner's, another failure, and a passed run.
    insert.run("a", "c1", "errored", "d", `${lead} it.`, "2026-11-30T23:00:00.000Z", at, at);
    insert.run("b", "c2", "errored", null, `${lead} it.`, at, at, at);
    insert.run("c", "c3", "errored", "d", "Dispatch failed: something else.", at, at, at);
    insert.run("d", "c4", "passed", "d", `${lead} it.`, at, at, at);
    expect(await look()).toBe(false);
    insert.run("e", "c5", "errored", "d", `${lead} it.`, at, at, at);
    expect(await look()).toBe(true);
  });
});
