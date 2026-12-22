/**
 * The weekly restore drill on staging (SI-381): after Monday's backup it
 * checks the run's plan, drills each pinned repo, stores the result in KV and
 * raises (then closes) one ops alert. Production and other days do nothing.
 *
 * D1 is real SQLite with the production migrations, so the alert issues are
 * real; KV is in memory. The backup, plan and Artifacts restore are stubbed:
 * tests/repo-restore-apply.test.ts covers the drill restore itself.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoRestoreResult } from "../src/backup/apply-repo-restore";
import type { RestorePlan } from "../src/backup/plan-restore";
import {
  RESTORE_DRILL_ALERT_TITLE,
  RESTORE_DRILL_HISTORY,
  RESTORE_DRILL_KV_KEY,
  type RestoreDrillDeps,
  type RestoreDrillPass,
  readDrillPasses,
  runBackupAndDrill,
  runWeeklyRestoreDrill,
  safeReason,
} from "../src/backup/restore-drill";
import type { BackupRunSummary } from "../src/backup/run-backup";
import { raiseOpsAlert, resolveOpsAlert } from "../src/services/ops-alerts";
import { listIssues } from "../src/storage/issues";
import type { Env, ProjectEntry } from "../src/types";
import { AppError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

// The real alert functions run unless a test makes one throw, to reach the
// drill's own guards around them.
vi.mock("../src/services/ops-alerts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/ops-alerts")>();
  return {
    ...actual,
    raiseOpsAlert: vi.fn(actual.raiseOpsAlert),
    resolveOpsAlert: vi.fn(actual.resolveOpsAlert),
  };
});

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;
(logger.child as ReturnType<typeof vi.fn>).mockReturnValue(logger);

/** 2026-12-21 is a Monday; 2026-12-22 a Tuesday. */
const MONDAY = new Date("2026-12-21T04:00:00.000Z");
const TUESDAY = new Date("2026-12-22T04:00:00.000Z");
const RUN = MONDAY.toISOString();

const ops: ProjectEntry = {
  id: "proj_ops",
  name: "ops",
  slug: "ops",
  namespace: "@stratum",
  ownerId: "org_1",
  ownerType: "org",
  remote: "https://acct.artifacts.cloudflare.net/git/stratum__ops.git",
  createdAt: RUN,
  visibility: "private",
};

const PINS = [
  { projectId: "proj_a", path: "@stratum/a" },
  { projectId: "proj_b", path: "@stratum/b" },
];

beforeEach(() => {
  vi.clearAllMocks();
});

function makeEnv(overrides: Partial<Env> = {}) {
  const { db } = makeSqliteD1();
  const kv = makeFakeKV();
  kv.store.set("project:@stratum:ops", JSON.stringify(ops));
  const env = {
    DB: db,
    STATE: kv,
    STRATUM_ENVIRONMENT: "staging",
    BACKUP_PINNED_PROJECTS: "@stratum/a,@stratum/b",
    OPS_ALERT_PROJECT: "@stratum/ops",
    ...overrides,
  } as unknown as Env;
  return { env, kv };
}

function backupSummary(overrides: Partial<BackupRunSummary["repos"]> = {}): BackupRunSummary {
  return {
    runTs: RUN,
    d1: [],
    kv: { projects: 3, workspaces: 0, ok: true },
    repos: {
      total: 3,
      backedUp: 2,
      skipped: [],
      failed: [],
      deferred: 0,
      pinned: PINS,
      pinnedMissing: [],
      ...overrides,
    },
    bytes: 1,
    prunedRuns: 0,
    healthy: true,
  };
}

function plan(repos: RestorePlan["repos"] = PINS.map((p) => leg(p.projectId))): RestorePlan {
  return {
    runTs: RUN,
    complete: true,
    d1: [],
    kv: { projects: 3, workspaces: 0, ok: true },
    repos,
    restorable: repos.every((r) => r.ok),
    errors: [],
  };
}

function leg(projectId: string, ok = true): RestorePlan["repos"][number] {
  return ok
    ? { projectId, tipSha: "a".repeat(40), hasPack: true, ok: true }
    : { projectId, hasPack: false, ok: false, error: "pack blob missing or empty" };
}

function drilled(
  projectId: string,
  over: { ok?: boolean; scratchDeleted?: boolean; mismatches?: string[] } = {},
): RepoRestoreResult {
  return {
    runTs: RUN,
    projectId,
    mode: "drill",
    repoName: `restore-drill-${projectId}`,
    verification: {
      ok: over.ok ?? true,
      checked: 3,
      mismatches: over.mismatches ?? [],
    },
    scratchDeleted: over.scratchDeleted ?? true,
  };
}

/** Stubs that record the order they were called in. */
function makeDeps(
  opts: { plan?: RestorePlan; results?: Record<string, RepoRestoreResult | AppError> } = {},
) {
  const calls: string[] = [];
  const deps: RestoreDrillDeps & {
    runBackup: (env: Env, logger: Logger, now: string) => Promise<BackupRunSummary>;
  } = {
    runBackup: vi.fn(async (_env: Env, _logger: Logger, now: string) => {
      calls.push(`backup ${now}`);
      return backupSummary();
    }),
    planRestore: vi.fn(async (_env: Env, runTs: string) => {
      calls.push(`plan ${runTs}`);
      return { success: true as const, data: opts.plan ?? plan() };
    }),
    applyRepoRestore: vi.fn(async (_env: Env, runTs: string, projectId: string, o) => {
      calls.push(`drill ${runTs} ${projectId} ${JSON.stringify(o)}`);
      const result = opts.results?.[projectId] ?? drilled(projectId);
      return result instanceof AppError
        ? { success: false as const, error: result }
        : { success: true as const, data: result };
    }),
  };
  return { deps, calls };
}

async function openAlerts(env: Env) {
  const listed = await listIssues(env.DB, logger, ops.name, "open", { projectId: ops.id });
  if (!listed.success) throw listed.error;
  return listed.data.filter((issue) => issue.title === RESTORE_DRILL_ALERT_TITLE);
}

async function storedPasses(kv: { store: Map<string, string> }): Promise<RestoreDrillPass[]> {
  return JSON.parse(kv.store.get(RESTORE_DRILL_KV_KEY) ?? "[]") as RestoreDrillPass[];
}

describe("the backup job on staging on a Monday", () => {
  it("backs up, reads that run's plan, then drills each pinned repo, in order", async () => {
    const { env, kv } = makeEnv();
    const { deps, calls } = makeDeps();

    const result = await runBackupAndDrill(env, logger, MONDAY, deps);

    expect(calls).toEqual([
      `backup ${RUN}`,
      `plan ${RUN}`,
      `drill ${RUN} proj_a {"drill":true}`,
      `drill ${RUN} proj_b {"drill":true}`,
    ]);
    expect(result.runTs).toBe(RUN);
    expect(result.restoreDrill.status).toBe("ran");
    const [pass] = await storedPasses(kv);
    expect(pass).toMatchObject({
      date: RUN,
      runTs: RUN,
      status: "passed",
      planRestorable: true,
      pinnedMissing: [],
    });
    expect(pass?.repos).toEqual([
      {
        projectId: "proj_a",
        path: "@stratum/a",
        outcome: "verified",
        verificationOk: true,
        refsChecked: 3,
        mismatches: 0,
        scratchDeleted: true,
      },
      {
        projectId: "proj_b",
        path: "@stratum/b",
        outcome: "verified",
        verificationOk: true,
        refsChecked: 3,
        mismatches: 0,
        scratchDeleted: true,
      },
    ]);
    expect(await openAlerts(env)).toHaveLength(0);
  });

  it("keeps the latest passes, newest first, up to the history limit", async () => {
    const { env, kv } = makeEnv();
    const old = Array.from({ length: RESTORE_DRILL_HISTORY }, (_, i) => ({
      date: `2026-0${(i % 9) + 1}-01T04:00:00.000Z`,
    }));
    kv.store.set(RESTORE_DRILL_KV_KEY, JSON.stringify(old));
    const { deps } = makeDeps();

    await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, deps);

    const passes = await readDrillPasses(env.STATE, logger);
    expect(passes).toHaveLength(RESTORE_DRILL_HISTORY);
    expect(passes[0]?.date).toBe(RUN);
    expect(passes[1]).toEqual(old[0]);
  });
});

describe("alerts", () => {
  it("opens one alert on a failed verification, and a later passing drill closes it", async () => {
    const { env, kv } = makeEnv();
    const failing = makeDeps({
      results: { proj_b: drilled("proj_b", { ok: false, mismatches: ["refs/heads/main: x"] }) },
    });

    const first = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, failing.deps);
    // The same failure again keeps the one issue open rather than filing another.
    await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, failing.deps);

    if (first.status !== "ran") throw new Error("expected a drill");
    expect(first.pass.status).toBe("failed");
    expect(first.pass.alert).toBe("opened");
    expect(first.pass.repos[1]).toMatchObject({
      outcome: "failed",
      verificationOk: false,
      mismatches: 1,
      reason: "1 of 3 refs did not match the manifest",
    });
    const open = await openAlerts(env);
    expect(open).toHaveLength(1);
    expect(open[0]?.body).toContain("@stratum/b");
    expect(open[0]?.body).not.toContain("**@stratum/a**");

    const passing = makeDeps();
    const next = await runWeeklyRestoreDrill(
      env,
      logger,
      backupSummary(),
      new Date("2026-12-28T04:00:00.000Z"),
      passing.deps,
    );

    if (next.status !== "ran") throw new Error("expected a drill");
    expect(next.pass.status).toBe("passed");
    expect(next.pass.alert).toBe("closed");
    expect(await openAlerts(env)).toHaveLength(0);
    expect((await storedPasses(kv)).map((p) => p.status)).toEqual(["passed", "failed", "failed"]);
  });

  it("fails a drill that verified its repos while a pinned entry named no project", async () => {
    const { env } = makeEnv();
    const { deps } = makeDeps();
    const summary = backupSummary({ pinnedMissing: ["@stratum/gone"] });

    const outcome = await runWeeklyRestoreDrill(env, logger, summary, MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass.repos.every((r) => r.outcome === "verified")).toBe(true);
    expect(outcome.pass).toMatchObject({
      status: "failed",
      reason: "Pinned entries that name no project, so were not drilled: @stratum/gone",
      alert: "opened",
    });
    const [alert] = await openAlerts(env);
    expect(alert?.body).toContain("@stratum/gone");
  });

  it("reports a scratch repo it could not delete, and alerts with its name", async () => {
    const { env, kv } = makeEnv();
    const { deps } = makeDeps({
      results: { proj_a: drilled("proj_a", { scratchDeleted: false }) },
    });

    const outcome = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass.status).toBe("failed");
    expect(outcome.pass.repos[0]).toMatchObject({
      outcome: "failed",
      verificationOk: true,
      scratchDeleted: false,
      scratchRepo: "restore-drill-proj_a",
      reason: "The scratch repo could not be deleted",
    });
    expect((await storedPasses(kv))[0]?.repos[0]?.scratchDeleted).toBe(false);
    const [alert] = await openAlerts(env);
    expect(alert?.body).toContain("restore-drill-proj_a");
  });

  it("fails a repo the plan rejects or the restore errors on, without drilling a missing pack", async () => {
    const { env } = makeEnv();
    const { deps } = makeDeps({
      plan: plan([leg("proj_a", false), leg("proj_b")]),
      results: { proj_b: new AppError("Failed to create repo 'x'", "STORAGE_ERROR", 500) },
    });

    const outcome = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(deps.applyRepoRestore).toHaveBeenCalledTimes(1);
    expect(outcome.pass.planRestorable).toBe(false);
    expect(outcome.pass.repos.map((r) => [r.outcome, r.reason])).toEqual([
      ["failed", "The restore plan rejected it: pack blob missing or empty"],
      ["failed", "The restore failed: Failed to create repo 'x'"],
    ]);
    expect(await openAlerts(env)).toHaveLength(1);
  });

  it("does not alert for a pinned repo the backup skipped, such as an empty one", async () => {
    const { env } = makeEnv();
    const { deps } = makeDeps();
    const summary = backupSummary({ skipped: [{ projectId: "proj_a", reason: "empty" }] });

    const outcome = await runWeeklyRestoreDrill(env, logger, summary, MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass.status).toBe("passed");
    expect(outcome.pass.repos[0]).toMatchObject({ outcome: "skipped" });
    expect(deps.applyRepoRestore).toHaveBeenCalledTimes(1);
    expect(await openAlerts(env)).toHaveLength(0);
  });
});

describe("when there is nothing to drill", () => {
  it("records it and logs why when staging pins nothing, without alerting", async () => {
    const { env, kv } = makeEnv({ BACKUP_PINNED_PROJECTS: undefined });
    const { deps } = makeDeps();
    const summary = backupSummary({ pinned: [] });

    const outcome = await runWeeklyRestoreDrill(env, logger, summary, MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass).toMatchObject({
      status: "nothing-to-drill",
      reason: "BACKUP_PINNED_PROJECTS is not set, so there is no repo to drill",
      repos: [],
    });
    expect(outcome.pass.alert).toBeUndefined();
    expect(deps.planRestore).not.toHaveBeenCalled();
    expect(deps.applyRepoRestore).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "Restore drill has nothing to drill",
      expect.objectContaining({ reason: outcome.pass.reason }),
    );
    expect((await storedPasses(kv))[0]?.status).toBe("nothing-to-drill");
    expect(await openAlerts(env)).toHaveLength(0);
  });

  it("fails and alerts when every pinned entry matched no project", async () => {
    const { env } = makeEnv({ BACKUP_PINNED_PROJECTS: "@stratum/gone" });
    const { deps } = makeDeps();
    const summary = backupSummary({ pinned: [], pinnedMissing: ["@stratum/gone"] });

    const outcome = await runWeeklyRestoreDrill(env, logger, summary, MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass).toMatchObject({
      status: "failed",
      reason: "No BACKUP_PINNED_PROJECTS entry names a project on this instance: @stratum/gone",
      pinnedMissing: ["@stratum/gone"],
      alert: "opened",
    });
    expect(deps.planRestore).not.toHaveBeenCalled();
    const [alert] = await openAlerts(env);
    expect(alert?.body).toContain("@stratum/gone");
  });

  it("fails and alerts when pins are set but the backup resolved none of them", async () => {
    const { env } = makeEnv({ BACKUP_PINNED_PROJECTS: "@stratum/a" });
    const { deps } = makeDeps();
    // What the backup reports when it could not list projects at all.
    const summary = backupSummary({ pinned: [], pinnedMissing: [] });

    const outcome = await runWeeklyRestoreDrill(env, logger, summary, MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass).toMatchObject({
      status: "failed",
      reason:
        "BACKUP_PINNED_PROJECTS is set, but the backup resolved none of its entries to a project",
      alert: "opened",
    });
    expect(await openAlerts(env)).toHaveLength(1);
  });

  it("records that the backup did not run, and drills nothing", async () => {
    const { env, kv } = makeEnv();
    const { deps } = makeDeps();

    await runWeeklyRestoreDrill(
      env,
      logger,
      { ...backupSummary(), skipped: "locked" },
      MONDAY,
      deps,
    );

    expect(deps.planRestore).not.toHaveBeenCalled();
    expect((await storedPasses(kv))[0]).toMatchObject({ status: "no-backup", runTs: null });
    expect(await openAlerts(env)).toHaveLength(0);
  });
});

describe("where and when it refuses", () => {
  it.each([
    ["production", "production"],
    ["unset", undefined],
    ["development", "development"],
  ])("does nothing when STRATUM_ENVIRONMENT is %s", async (_label, value) => {
    const { env, kv } = makeEnv({ STRATUM_ENVIRONMENT: value });
    const { deps, calls } = makeDeps();
    const kvPut = vi.spyOn(kv, "put");

    const result = await runBackupAndDrill(env, logger, MONDAY, deps);

    expect(result.restoreDrill.status).toBe("refused");
    // The backup itself still runs; nothing of the drill does.
    expect(calls).toEqual([`backup ${RUN}`]);
    expect(kvPut).not.toHaveBeenCalled();
    expect(kv.store.has(RESTORE_DRILL_KV_KEY)).toBe(false);
    expect(await openAlerts(env)).toHaveLength(0);
  });

  it("does nothing on staging on any other weekday", async () => {
    const { env, kv } = makeEnv();
    const { deps, calls } = makeDeps();

    const result = await runBackupAndDrill(env, logger, TUESDAY, deps);

    expect(result.restoreDrill.status).toBe("not-drill-day");
    expect(calls).toEqual([`backup ${TUESDAY.toISOString()}`]);
    expect(kv.store.has(RESTORE_DRILL_KV_KEY)).toBe(false);
  });
});

describe("failure paths", () => {
  it("records a failed pass and alerts when the drill itself throws", async () => {
    const { env, kv } = makeEnv();
    const { deps } = makeDeps();
    const boom = new Error("plan read exploded");
    deps.planRestore = vi.fn(async () => {
      throw boom;
    });
    const summary = backupSummary({ pinnedMissing: ["@stratum/gone"] });

    const outcome = await runWeeklyRestoreDrill(env, logger, summary, MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.stored).toBe(true);
    expect(outcome.pass).toEqual({
      date: RUN,
      runTs: RUN,
      status: "failed",
      reason: "The drill stopped with an unexpected error; see the logs",
      repos: [],
      pinnedMissing: ["@stratum/gone"],
      alert: "opened",
    });
    expect(deps.applyRepoRestore).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith("Restore drill failed", boom);
    expect((await storedPasses(kv))[0]?.status).toBe("failed");
    const [alert] = await openAlerts(env);
    expect(alert?.body).toContain("The drill stopped with an unexpected error");
  });

  it("logs a non-Error throw without an error object, and keeps no runTs for a skipped backup", async () => {
    const { env } = makeEnv();
    const { deps } = makeDeps();
    // A skipped backup never reaches the plan, so the throw comes from the
    // summary itself: its repos getter throws the first time the drill reads it.
    const summary = { ...backupSummary(), skipped: "locked" as const };
    let reads = 0;
    const repos = summary.repos;
    Object.defineProperty(summary, "repos", {
      get() {
        reads += 1;
        if (reads === 1) throw "not an error";
        return { ...repos, pinnedMissing: undefined };
      },
    });

    const outcome = await runWeeklyRestoreDrill(env, logger, summary, MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass).toMatchObject({ status: "failed", runTs: null, pinnedMissing: [] });
    expect(logger.error).toHaveBeenCalledWith("Restore drill failed", undefined);
  });

  it("fails a pinned repo whose snapshot failed in the backup, without restoring it", async () => {
    const { env } = makeEnv();
    const { deps } = makeDeps();
    const summary = backupSummary({ failed: [{ projectId: "proj_a" }] });

    const outcome = await runWeeklyRestoreDrill(env, logger, summary, MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass.status).toBe("failed");
    expect(outcome.pass.alert).toBe("opened");
    expect(outcome.pass.repos[0]).toEqual({
      projectId: "proj_a",
      path: "@stratum/a",
      outcome: "failed",
      verificationOk: false,
      refsChecked: 0,
      mismatches: 0,
      reason: "The backup could not snapshot it",
    });
    expect(outcome.pass.repos[1]?.outcome).toBe("verified");
    expect(deps.applyRepoRestore).toHaveBeenCalledTimes(1);
    expect(deps.applyRepoRestore).toHaveBeenCalledWith(env, RUN, "proj_b", { drill: true }, logger);
  });

  it("names a backup-skipped repo's reason and fails the rest when the plan can't be read", async () => {
    const { env } = makeEnv();
    const { deps } = makeDeps();
    const secret = fakeCredential("tok_", "planread");
    deps.planRestore = vi.fn(async () => ({
      success: false as const,
      error: new AppError(
        `GET https://r2.example.com/run/_manifest.json?sig=${secret} failed`,
        "STORAGE_ERROR",
        500,
      ),
    }));
    const summary = backupSummary({ skipped: [{ projectId: "proj_a", reason: "empty" }] });

    const outcome = await runWeeklyRestoreDrill(env, logger, summary, MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass.status).toBe("failed");
    expect(outcome.pass.planRestorable).toBeUndefined();
    expect(outcome.pass.repos.map((r) => [r.outcome, r.reason])).toEqual([
      ["skipped", "The backup skipped it: empty"],
      [
        "failed",
        "The restore plan could not be read: GET https://r2.example.com/run/_manifest.json failed",
      ],
    ]);
    expect(JSON.stringify(outcome.pass)).not.toContain(secret);
    expect(deps.applyRepoRestore).not.toHaveBeenCalled();
  });

  it("records nothing-to-drill when the backup skipped every pinned repo", async () => {
    const { env } = makeEnv();
    const { deps } = makeDeps();
    const summary = backupSummary({
      skipped: PINS.map((p) => ({ projectId: p.projectId, reason: "empty" })),
    });

    const outcome = await runWeeklyRestoreDrill(env, logger, summary, MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass).toMatchObject({
      status: "nothing-to-drill",
      reason: "The backup skipped every pinned repo",
      planRestorable: true,
    });
    expect(outcome.pass.alert).toBeUndefined();
    expect(await openAlerts(env)).toHaveLength(0);
  });

  it("fails a repo whose restore throws, and goes on to the next", async () => {
    const { env } = makeEnv();
    const { deps } = makeDeps();
    const thrown = new Error("socket hang up");
    deps.applyRepoRestore = vi.fn(async (_env: Env, _runTs: string, projectId: string) => {
      if (projectId === "proj_a") throw thrown;
      return { success: true as const, data: drilled(projectId) };
    });

    const outcome = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass.status).toBe("failed");
    expect(outcome.pass.alert).toBe("opened");
    expect(outcome.pass.repos.map((r) => [r.outcome, r.reason])).toEqual([
      ["failed", "The restore stopped with an unexpected error"],
      ["verified", undefined],
    ]);
    expect(logger.error).toHaveBeenCalledWith("Restore drill: the restore threw", thrown, {
      projectId: "proj_a",
    });
  });

  it("logs a non-Error restore throw without an error object", async () => {
    const { env } = makeEnv();
    const { deps } = makeDeps();
    deps.applyRepoRestore = vi.fn(async () => {
      throw "string failure";
    });

    const outcome = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass.repos.every((r) => r.outcome === "failed")).toBe(true);
    expect(logger.error).toHaveBeenCalledWith("Restore drill: the restore threw", undefined, {
      projectId: "proj_a",
    });
  });

  it("reports the alert as failed when raising it throws, and still stores the pass", async () => {
    const { env, kv } = makeEnv();
    const { deps } = makeDeps({ results: { proj_a: drilled("proj_a", { ok: false }) } });
    const thrown = new Error("D1 unavailable");
    vi.mocked(raiseOpsAlert).mockRejectedValueOnce(thrown);

    const outcome = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass.status).toBe("failed");
    expect(outcome.pass.alert).toBe("failed");
    expect(outcome.stored).toBe(true);
    expect((await storedPasses(kv))[0]?.alert).toBe("failed");
    expect(logger.error).toHaveBeenCalledWith("Restore drill could not raise its alert", thrown);
    expect(await openAlerts(env)).toHaveLength(0);
  });

  it("reports the alert as failed when raising it throws a non-Error", async () => {
    const { env } = makeEnv();
    const { deps } = makeDeps({ results: { proj_a: drilled("proj_a", { ok: false }) } });
    vi.mocked(raiseOpsAlert).mockRejectedValueOnce("nope");

    const outcome = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass.alert).toBe("failed");
    expect(logger.error).toHaveBeenCalledWith("Restore drill could not raise its alert", undefined);
  });

  it("reports the alert as failed when closing it throws, and the pass still passes", async () => {
    const { env, kv } = makeEnv();
    const { deps } = makeDeps();
    const thrown = new Error("D1 unavailable");
    vi.mocked(resolveOpsAlert).mockRejectedValueOnce(thrown);

    const outcome = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass.status).toBe("passed");
    expect(outcome.pass.alert).toBe("failed");
    expect(outcome.stored).toBe(true);
    expect((await storedPasses(kv))[0]).toMatchObject({ status: "passed", alert: "failed" });
    expect(logger.error).toHaveBeenCalledWith("Restore drill could not close its alert", thrown);
  });

  it("reports the alert as failed when closing it throws a non-Error", async () => {
    const { env } = makeEnv();
    const { deps } = makeDeps();
    vi.mocked(resolveOpsAlert).mockRejectedValueOnce("nope");

    const outcome = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass.alert).toBe("failed");
    expect(logger.error).toHaveBeenCalledWith("Restore drill could not close its alert", undefined);
  });
});

describe("storing the pass", () => {
  it("does not store it, and says so, when there is no STATE namespace", async () => {
    const { env } = makeEnv({ STATE: undefined, BACKUP_PINNED_PROJECTS: undefined });
    const { deps } = makeDeps();
    const summary = backupSummary({ pinned: [] });

    const outcome = await runWeeklyRestoreDrill(env, logger, summary, MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.stored).toBe(false);
    expect(outcome.pass.status).toBe("nothing-to-drill");
    expect(logger.warn).toHaveBeenCalledWith("Restore drill result not stored: no STATE namespace");
  });

  it("returns stored: false and logs when the KV write throws", async () => {
    const { env, kv } = makeEnv();
    const { deps } = makeDeps();
    const thrown = new Error("KV put failed");
    vi.spyOn(kv, "put").mockRejectedValueOnce(thrown);

    const outcome = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass.status).toBe("passed");
    expect(outcome.stored).toBe(false);
    expect(kv.store.has(RESTORE_DRILL_KV_KEY)).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("Could not store the restore drill result", thrown);
  });

  it("logs a non-Error KV write failure without an error object", async () => {
    const { env, kv } = makeEnv();
    const { deps } = makeDeps();
    vi.spyOn(kv, "put").mockRejectedValueOnce("quota");

    const outcome = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.stored).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      "Could not store the restore drill result",
      undefined,
    );
  });

  it("starts the history afresh over a stored value that is not valid JSON", async () => {
    const { env, kv } = makeEnv();
    kv.store.set(RESTORE_DRILL_KV_KEY, "{not json");
    const { deps } = makeDeps();

    const outcome = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.stored).toBe(true);
    expect((await storedPasses(kv)).map((p) => p.date)).toEqual([RUN]);
  });
});

describe("readDrillPasses", () => {
  it("returns nothing with no namespace or no stored value", async () => {
    expect(await readDrillPasses(undefined, logger)).toEqual([]);
    expect(await readDrillPasses(makeFakeKV(), logger)).toEqual([]);
  });

  it("returns nothing and warns when the stored value is not JSON", async () => {
    const kv = makeFakeKV();
    kv.store.set(RESTORE_DRILL_KV_KEY, "{not json");

    expect(await readDrillPasses(kv, logger)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith("Could not read the restore drill results", {
      error: expect.any(String),
    });
  });

  it("returns nothing when the stored JSON is not an array", async () => {
    const kv = makeFakeKV();
    kv.store.set(RESTORE_DRILL_KV_KEY, JSON.stringify({ date: RUN }));

    expect(await readDrillPasses(kv, logger)).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("returns nothing and warns when the KV read throws", async () => {
    const kv = makeFakeKV();
    vi.spyOn(kv, "get").mockRejectedValueOnce(new Error("KV get failed"));

    expect(await readDrillPasses(kv, logger)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith("Could not read the restore drill results", {
      error: "KV get failed",
    });
  });

  it("stringifies a non-Error KV read failure", async () => {
    const kv = makeFakeKV();
    vi.spyOn(kv, "get").mockRejectedValueOnce("timeout");

    expect(await readDrillPasses(kv, logger)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith("Could not read the restore drill results", {
      error: "timeout",
    });
  });
});

describe("safeReason", () => {
  it("drops credentials from a URL and caps the length", () => {
    const secret = fakeCredential("tok_", "drillsecret");
    const reason = safeReason(
      `push to https://x:${secret}@acct.artifacts.cloudflare.net/git/r.git?token=${secret} failed`,
    );
    expect(reason).not.toContain(secret);
    expect(reason).toBe("push to https://acct.artifacts.cloudflare.net/git/r.git failed");
    expect(safeReason("e".repeat(500))).toHaveLength(200);
  });
});
