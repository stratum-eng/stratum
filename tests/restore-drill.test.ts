/**
 * The weekly restore drill on staging (SI-381): after Monday's backup it
 * checks the run's plan, drills each pinned repo and its own fixture repo
 * (SI-383), stores the result in KV and raises (then closes) one ops alert.
 * Production and other days do nothing.
 *
 * D1 is real SQLite with the production migrations, so the alert issues are
 * real; KV is in memory. In most tests the backup, the fixture, the plan and
 * the Artifacts restore are stubbed: tests/repo-restore-apply.test.ts covers
 * the drill restore itself. The fixture tests at the end run all of it for
 * real against the fake Artifacts binding, with no network.
 */
import git from "isomorphic-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoRestoreResult } from "../src/backup/apply-repo-restore";
import {
  buildFixtureHistory,
  FIXTURE_ANNOTATED_TAG,
  FIXTURE_LIGHT_TAG,
  FIXTURE_SIDE_BRANCH,
  type FixtureBackup,
  type FixturePreparation,
  fixtureRefDifferences,
  isMissingRepoError,
  RESTORE_DRILL_FIXTURE_ID,
  RESTORE_DRILL_FIXTURE_REPO,
} from "../src/backup/drill-fixture";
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
import {
  commitFiles,
  type FakeArtifacts,
  makeFakeArtifacts,
} from "./helpers/fake-artifacts-namespace";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeFakeR2 } from "./helpers/fake-r2";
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

const FIXTURE_REMOTE = `https://acct.artifacts.cloudflare.net/git/stratum/${RESTORE_DRILL_FIXTURE_REPO}.git`;

/** The fixture's entry in a pass, verified. */
const FIXTURE_VERIFIED = {
  projectId: RESTORE_DRILL_FIXTURE_ID,
  path: RESTORE_DRILL_FIXTURE_REPO,
  fixture: true,
  outcome: "verified",
  verificationOk: true,
  refsChecked: 3,
  mismatches: 0,
  scratchDeleted: true,
};

function plan(
  repos: RestorePlan["repos"] = [
    ...PINS.map((p) => leg(p.projectId)),
    leg(RESTORE_DRILL_FIXTURE_ID),
  ],
): RestorePlan {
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
  opts: {
    plan?: RestorePlan;
    results?: Record<string, RepoRestoreResult | AppError>;
    fixture?: FixturePreparation;
    fixtureBackup?: FixtureBackup;
  } = {},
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
    prepareFixture: vi.fn(async () => {
      calls.push("fixture");
      return (
        opts.fixture ?? { ok: true as const, remote: FIXTURE_REMOTE, action: "reused" as const }
      );
    }),
    backupFixture: vi.fn(async (_env: Env, runTs: string, remote: string) => {
      calls.push(`fixture backup ${runTs} ${remote}`);
      return opts.fixtureBackup ?? { ok: true as const };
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
      "fixture",
      `fixture backup ${RUN} ${FIXTURE_REMOTE}`,
      `plan ${RUN}`,
      `drill ${RUN} proj_a {"drill":true}`,
      `drill ${RUN} proj_b {"drill":true}`,
      `drill ${RUN} ${RESTORE_DRILL_FIXTURE_ID} {"drill":true}`,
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
      fixture: { repo: RESTORE_DRILL_FIXTURE_REPO, action: "reused" },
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
      FIXTURE_VERIFIED,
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
    // proj_b alone: this plan holds no pack for proj_a, nor for the fixture.
    expect(deps.applyRepoRestore).toHaveBeenCalledTimes(1);
    expect(outcome.pass.planRestorable).toBe(false);
    expect(outcome.pass.repos.map((r) => [r.outcome, r.reason])).toEqual([
      ["failed", "The restore plan rejected it: pack blob missing or empty"],
      ["failed", "The restore failed: Failed to create repo 'x'"],
      ["failed", "The run holds no pack for it"],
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
    // proj_b and the fixture.
    expect(deps.applyRepoRestore).toHaveBeenCalledTimes(2);
    expect(await openAlerts(env)).toHaveLength(0);
  });
});

describe("when nothing is pinned, or nothing could be drilled", () => {
  it("drills its fixture repo alone when staging pins nothing, without alerting", async () => {
    const { env, kv } = makeEnv({ BACKUP_PINNED_PROJECTS: undefined });
    const { deps, calls } = makeDeps({
      fixture: { ok: true, remote: FIXTURE_REMOTE, action: "created" },
    });
    const summary = backupSummary({ pinned: [] });

    const outcome = await runWeeklyRestoreDrill(env, logger, summary, MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(calls).toEqual([
      "fixture",
      `fixture backup ${RUN} ${FIXTURE_REMOTE}`,
      `plan ${RUN}`,
      `drill ${RUN} ${RESTORE_DRILL_FIXTURE_ID} {"drill":true}`,
    ]);
    expect(outcome.pass).toEqual({
      date: RUN,
      runTs: RUN,
      status: "passed",
      planRestorable: true,
      repos: [FIXTURE_VERIFIED],
      pinnedMissing: [],
      fixture: { repo: RESTORE_DRILL_FIXTURE_REPO, action: "created" },
      alert: "nothing-open",
    });
    expect(logger.info).toHaveBeenCalledWith(
      "Restore drill has no pinned project; drilling its fixture repo only",
    );
    expect((await storedPasses(kv))[0]?.repos[0]?.path).toBe(RESTORE_DRILL_FIXTURE_REPO);
    expect(await openAlerts(env)).toHaveLength(0);
  });

  it("fails and alerts when the fixture repo can't be made ready, without backing it up", async () => {
    const { env } = makeEnv({ BACKUP_PINNED_PROJECTS: undefined });
    const secret = fakeCredential("art_v1_", "fixturesecret");
    const { deps } = makeDeps({
      fixture: {
        ok: false,
        reason: `Could not create it: POST https://x:${secret}@acct.artifacts.cloudflare.net/r failed`,
      },
    });

    const outcome = await runWeeklyRestoreDrill(
      env,
      logger,
      backupSummary({ pinned: [] }),
      MONDAY,
      deps,
    );

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(deps.backupFixture).not.toHaveBeenCalled();
    expect(deps.applyRepoRestore).not.toHaveBeenCalled();
    const reason =
      "The fixture repo could not be made ready: Could not create it: POST https://acct.artifacts.cloudflare.net/r failed";
    expect(outcome.pass).toMatchObject({
      status: "failed",
      fixture: { repo: RESTORE_DRILL_FIXTURE_REPO, action: "failed", reason },
      repos: [{ projectId: RESTORE_DRILL_FIXTURE_ID, fixture: true, outcome: "failed", reason }],
      alert: "opened",
    });
    expect(JSON.stringify(outcome.pass)).not.toContain(secret);
    const [alert] = await openAlerts(env);
    expect(alert?.body).toContain("the drill's own fixture repo");
  });

  it("fails the fixture's leg alone when backing it up fails or throws", async () => {
    const { env } = makeEnv();
    const failing = makeDeps({ fixtureBackup: { ok: false, reason: "Could not snapshot it: x" } });

    const first = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, failing.deps);

    if (first.status !== "ran") throw new Error("expected a drill");
    expect(first.pass.repos.map((r) => [r.path, r.outcome, r.reason])).toEqual([
      ["@stratum/a", "verified", undefined],
      ["@stratum/b", "verified", undefined],
      [
        RESTORE_DRILL_FIXTURE_REPO,
        "failed",
        "The fixture repo could not be backed up: Could not snapshot it: x",
      ],
    ]);
    expect(first.pass.fixture).toEqual({ repo: RESTORE_DRILL_FIXTURE_REPO, action: "reused" });
    expect(first.pass.status).toBe("failed");

    const throwing = makeDeps();
    throwing.deps.backupFixture = vi.fn(async () => {
      throw "r2 down";
    });
    const second = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, throwing.deps);

    if (second.status !== "ran") throw new Error("expected a drill");
    expect(second.pass.repos[2]?.reason).toBe(
      "The fixture repo could not be backed up: Backing it up stopped with an unexpected error",
    );
    expect(logger.error).toHaveBeenCalledWith(
      "Restore drill: backing up the fixture threw",
      undefined,
    );
  });

  it("fails the fixture's leg when preparing it throws, and still drills the pinned repos", async () => {
    const { env } = makeEnv();
    const { deps } = makeDeps();
    const thrown = new Error("binding gone");
    deps.prepareFixture = vi.fn(async () => {
      throw thrown;
    });

    const outcome = await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass.repos.map((r) => r.outcome)).toEqual(["verified", "verified", "failed"]);
    expect(outcome.pass.fixture).toEqual({
      repo: RESTORE_DRILL_FIXTURE_REPO,
      action: "failed",
      reason: "Preparing the fixture repo stopped with an unexpected error",
    });
    expect(logger.error).toHaveBeenCalledWith("Restore drill: preparing the fixture threw", thrown);
  });

  it("records a recreated fixture and why in the stored pass", async () => {
    const { env, kv } = makeEnv();
    const { deps } = makeDeps({
      fixture: {
        ok: true,
        remote: FIXTURE_REMOTE,
        action: "recreated",
        reason:
          "Its refs no longer matched its known history (refs/heads/drill-side), so it was recreated",
      },
    });

    await runWeeklyRestoreDrill(env, logger, backupSummary(), MONDAY, deps);

    const [pass] = await storedPasses(kv);
    expect(pass?.status).toBe("passed");
    expect(pass?.fixture).toEqual({
      repo: RESTORE_DRILL_FIXTURE_REPO,
      action: "recreated",
      reason:
        "Its refs no longer matched its known history (refs/heads/drill-side), so it was recreated",
    });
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
    // The fixture is still drilled; the pass fails on the pins alone.
    expect(outcome.pass.repos).toEqual([FIXTURE_VERIFIED]);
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
    expect(deps.prepareFixture).not.toHaveBeenCalled();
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
    // The backup itself still runs; nothing of the drill does: no fixture repo
    // is made or backed up, and nothing is restored.
    expect(calls).toEqual([`backup ${RUN}`]);
    expect(deps.prepareFixture).not.toHaveBeenCalled();
    expect(deps.backupFixture).not.toHaveBeenCalled();
    expect(deps.applyRepoRestore).not.toHaveBeenCalled();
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
    // proj_b and the fixture.
    expect(deps.applyRepoRestore).toHaveBeenCalledTimes(2);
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
      [
        "failed",
        "The restore plan could not be read: GET https://r2.example.com/run/_manifest.json failed",
      ],
    ]);
    expect(JSON.stringify(outcome.pass)).not.toContain(secret);
    expect(deps.applyRepoRestore).not.toHaveBeenCalled();
  });

  it("fails the drill when the backup skipped the fixture, even with every pin skipped too", async () => {
    const { env } = makeEnv();
    const { deps } = makeDeps({ fixtureBackup: { ok: false, skipped: true, reason: "empty" } });
    const summary = backupSummary({
      skipped: PINS.map((p) => ({ projectId: p.projectId, reason: "empty" })),
    });

    const outcome = await runWeeklyRestoreDrill(env, logger, summary, MONDAY, deps);

    if (outcome.status !== "ran") throw new Error("expected a drill");
    expect(outcome.pass.status).toBe("failed");
    const fixtureLeg = outcome.pass.repos.find((r) => r.projectId === RESTORE_DRILL_FIXTURE_ID);
    expect(fixtureLeg).toMatchObject({
      outcome: "failed",
      reason: "The backup skipped the fixture repo: empty",
    });
    expect(
      outcome.pass.repos
        .filter((r) => r.projectId !== RESTORE_DRILL_FIXTURE_ID)
        .map((r) => [r.outcome, r.reason]),
    ).toEqual([
      ["skipped", "The backup skipped it: empty"],
      ["skipped", "The backup skipped it: empty"],
    ]);
    expect(outcome.pass.alert).toBe("opened");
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
    expect(outcome.pass.status).toBe("passed");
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

describe("the fixture's history", () => {
  it("is the same on every build, with three commits, a second branch and both kinds of tag", async () => {
    const first = await buildFixtureHistory();
    const second = await buildFixtureHistory();

    expect(second.refs).toEqual(first.refs);
    expect(Object.keys(first.refs.branches).sort()).toEqual(["drill-side", "main"]);
    expect(Object.keys(first.refs.tags).sort()).toEqual([FIXTURE_ANNOTATED_TAG, FIXTURE_LIGHT_TAG]);
    const { fs, dir, refs } = first;
    const log = await git.log({ fs, dir, ref: "main" });
    expect(log.map((c) => c.oid)).toHaveLength(3);
    // The side branch is the second commit, the lightweight tag the first.
    expect(refs.branches[FIXTURE_SIDE_BRANCH]).toBe(log[1]?.oid);
    expect(refs.tags[FIXTURE_LIGHT_TAG]).toBe(log[2]?.oid);
    const annotated = await git.readTag({
      fs,
      dir,
      oid: refs.tags[FIXTURE_ANNOTATED_TAG] as string,
    });
    expect(annotated.tag.object).toBe(refs.branches.main);
  });

  it("names every ref that moved, went missing or was added", () => {
    const expected = { branches: { main: "a", side: "b" }, tags: { t: "c" } };

    expect(fixtureRefDifferences(expected, expected)).toEqual([]);
    expect(
      fixtureRefDifferences(expected, {
        branches: { main: "a", side: "x", extra: "a" },
        tags: {},
      }),
    ).toEqual(["refs/heads/extra", "refs/heads/side", "refs/tags/t"]);
  });
});

describe("the drill's fixture repo, end to end (SI-383)", () => {
  // The real backup, fixture, plan and drill restore, against the fake
  // Artifacts binding behind a stubbed fetch, a fake R2 bucket and real SQLite.
  const NEXT_MONDAY = new Date("2026-12-28T04:00:00.000Z");
  const PINNED_REPO = "stratum__a";
  let artifacts: FakeArtifacts;

  beforeEach(() => {
    artifacts = makeFakeArtifacts(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        return (
          (await artifacts.serve(url, init)) ??
          new Response("no network in this test", { status: 599 })
        );
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function liveEnv(overrides: Partial<Env> = {}) {
    const { db } = makeSqliteD1();
    const kv = makeFakeKV();
    const bucket = makeFakeR2();
    const env = {
      DB: db,
      STATE: kv,
      BACKUPS: bucket,
      ARTIFACTS: artifacts.binding,
      STRATUM_ENVIRONMENT: "staging",
      ...overrides,
    } as unknown as Env;
    return { env, kv, bucket };
  }

  /** A real project, `@stratum/a`, with a repo of two commits. */
  async function addPinnedProject(kv: { store: Map<string, string> }): Promise<void> {
    const created = await artifacts.binding.create(PINNED_REPO);
    const remote = artifacts.repos.get(PINNED_REPO);
    if (!remote) throw new Error("expected the pinned repo");
    await commitFiles(remote, { "a.txt": "one" }, "first");
    await commitFiles(remote, { "b.txt": "two" }, "second", 1_700_000_100);
    const project: ProjectEntry = {
      ...ops,
      id: "proj_a",
      name: "a",
      slug: "a",
      remote: created.remote,
    };
    kv.store.set("project:@stratum:a", JSON.stringify(project));
  }

  function fixtureCreations(create: { mock: { calls: unknown[][] } }): number {
    return create.mock.calls.filter(([name]) => name === RESTORE_DRILL_FIXTURE_REPO).length;
  }

  async function fixtureRefs() {
    const remote = artifacts.repos.get(RESTORE_DRILL_FIXTURE_REPO);
    if (!remote) throw new Error("expected the fixture repo");
    const { fs, dir } = remote.repo;
    const read = async (prefix: string) => {
      const out: Record<string, string> = {};
      for (const name of await git.listRefs({ fs, dir, filepath: prefix })) {
        out[name] = await git.resolveRef({ fs, dir, ref: `${prefix}/${name}` });
      }
      return out;
    };
    return { branches: await read("refs/heads"), tags: await read("refs/tags") };
  }

  async function drillOn(env: Env, now: Date) {
    const result = await runBackupAndDrill(env, logger, now);
    if (result.restoreDrill.status !== "ran") throw new Error("expected a drill");
    return { summary: result, pass: result.restoreDrill.pass };
  }

  const fixtureVerified = {
    projectId: RESTORE_DRILL_FIXTURE_ID,
    path: RESTORE_DRILL_FIXTURE_REPO,
    fixture: true,
    outcome: "verified",
    verificationOk: true,
    // main, drill-side and the two tags.
    refsChecked: 4,
    mismatches: 0,
    scratchDeleted: true,
  };

  it("with nothing pinned, the first pass creates the fixture, backs it up and drills it", async () => {
    const { env, kv, bucket } = liveEnv();
    const create = vi.spyOn(artifacts.binding, "create");

    const { summary, pass } = await drillOn(env, MONDAY);

    expect(pass).toMatchObject({
      runTs: RUN,
      status: "passed",
      planRestorable: true,
      repos: [fixtureVerified],
      fixture: { repo: RESTORE_DRILL_FIXTURE_REPO, action: "created" },
    });
    expect(fixtureCreations(create)).toBe(1);
    // It holds the known history, and the scratch repo is gone.
    expect(await fixtureRefs()).toEqual((await buildFixtureHistory()).refs);
    expect([...artifacts.repos.keys()]).toEqual([RESTORE_DRILL_FIXTURE_REPO]);
    // Backed up into the day's run, which the backup's own summary does not count.
    expect(bucket.store.has(`${RUN}/repos/${RESTORE_DRILL_FIXTURE_ID}.pack`)).toBe(true);
    expect(bucket.store.has(`${RUN}/repos/${RESTORE_DRILL_FIXTURE_ID}.manifest.json`)).toBe(true);
    expect(summary.repos).toMatchObject({ total: 0, backedUp: 0, failed: [] });
    expect(summary.healthy).toBe(true);
    // Not a project: nothing in KV or D1 names it.
    expect([...kv.store.keys()].filter((key) => key.startsWith("project:"))).toEqual([]);
    const rows = await env.DB.prepare("SELECT project_id FROM backup_state").all();
    expect(rows.results).toEqual([]);
    expect((await storedPasses(kv))[0]?.repos[0]?.path).toBe(RESTORE_DRILL_FIXTURE_REPO);
  });

  it("a second pass reuses the fixture without creating it again", async () => {
    const { env, kv } = liveEnv();
    const create = vi.spyOn(artifacts.binding, "create");

    await drillOn(env, MONDAY);
    const { pass } = await drillOn(env, NEXT_MONDAY);

    expect(fixtureCreations(create)).toBe(1);
    expect(pass).toMatchObject({
      runTs: NEXT_MONDAY.toISOString(),
      status: "passed",
      repos: [fixtureVerified],
      fixture: { repo: RESTORE_DRILL_FIXTURE_REPO, action: "reused" },
    });
    expect((await storedPasses(kv)).map((p) => p.fixture?.action)).toEqual(["reused", "created"]);
  });

  it("recreates a fixture whose refs moved, says so, and drills the rebuilt one", async () => {
    const { env, kv } = liveEnv();
    const create = vi.spyOn(artifacts.binding, "create");
    const remove = vi.spyOn(artifacts.binding, "delete");
    await drillOn(env, MONDAY);
    // Someone moves the side branch onto main's tip.
    const known = (await buildFixtureHistory()).refs;
    const fixture = artifacts.repos.get(RESTORE_DRILL_FIXTURE_REPO);
    if (!fixture) throw new Error("expected the fixture repo");
    await git.writeRef({
      fs: fixture.repo.fs,
      dir: fixture.repo.dir,
      ref: `refs/heads/${FIXTURE_SIDE_BRANCH}`,
      value: known.branches.main as string,
      force: true,
    });

    const { pass } = await drillOn(env, NEXT_MONDAY);

    expect(fixtureCreations(create)).toBe(2);
    expect(remove).toHaveBeenCalledWith(RESTORE_DRILL_FIXTURE_REPO);
    expect(pass).toMatchObject({
      status: "passed",
      repos: [fixtureVerified],
      fixture: {
        repo: RESTORE_DRILL_FIXTURE_REPO,
        action: "recreated",
        reason: `Its refs no longer matched its known history (refs/heads/${FIXTURE_SIDE_BRANCH}), so it was recreated`,
      },
    });
    expect(await fixtureRefs()).toEqual(known);
    expect((await storedPasses(kv))[0]?.fixture?.action).toBe("recreated");
  });

  it("with a pinned project set, drills both the pinned repo and the fixture", async () => {
    const { env } = liveEnv({ BACKUP_PINNED_PROJECTS: "@stratum/a" });
    await addPinnedProject(env.STATE as unknown as { store: Map<string, string> });

    const { pass } = await drillOn(env, MONDAY);

    expect(pass.status).toBe("passed");
    expect(pass.repos).toEqual([
      {
        projectId: "proj_a",
        path: "@stratum/a",
        outcome: "verified",
        verificationOk: true,
        refsChecked: 1,
        mismatches: 0,
        scratchDeleted: true,
      },
      fixtureVerified,
    ]);
    expect([...artifacts.repos.keys()].sort()).toEqual([RESTORE_DRILL_FIXTURE_REPO, PINNED_REPO]);
  });

  it("in production backs up as usual but creates nothing and drills nothing", async () => {
    const { env, kv, bucket } = liveEnv({
      STRATUM_ENVIRONMENT: "production",
      BACKUP_PINNED_PROJECTS: "@stratum/a",
    });
    await addPinnedProject(kv);
    const create = vi.spyOn(artifacts.binding, "create");
    const remove = vi.spyOn(artifacts.binding, "delete");
    const get = vi.spyOn(artifacts.binding, "get");

    const result = await runBackupAndDrill(env, logger, MONDAY);

    expect(result.restoreDrill.status).toBe("refused");
    expect(result.repos.backedUp).toBe(1);
    expect(create).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    // The backup minted a token for the pinned repo; nothing asked for the fixture.
    expect(get.mock.calls.map(([name]) => name)).not.toContain(RESTORE_DRILL_FIXTURE_REPO);
    expect([...artifacts.repos.keys()]).toEqual([PINNED_REPO]);
    expect([...bucket.store.keys()].some((key) => key.includes(RESTORE_DRILL_FIXTURE_ID))).toBe(
      false,
    );
    expect(kv.store.has(RESTORE_DRILL_KV_KEY)).toBe(false);
  });
});

describe("the drill fixture's repo name (SI-383)", () => {
  it("is a name no workspace or project repo can have, so a drill never deletes one", async () => {
    const { isValidSlug } = await import("../src/utils/validation");
    const { getArtifactsRepoName } = await import("../src/types");
    expect(isValidSlug(RESTORE_DRILL_FIXTURE_REPO)).toBe(false);
    expect(RESTORE_DRILL_FIXTURE_REPO).toContain(".");
    expect(getArtifactsRepoName("@stratum", "restore-drill-fixture")).not.toBe(
      RESTORE_DRILL_FIXTURE_REPO,
    );
  });
});

describe("preparing the fixture when Artifacts can't be read (SI-383)", () => {
  async function prepare(getError: Error) {
    const { prepareDrillFixture } = await import("../src/backup/drill-fixture");
    const create = vi.fn(async () => {
      throw new Error("create must not be called");
    });
    const env = {
      ARTIFACTS: {
        get: vi.fn(async () => {
          throw getError;
        }),
        create,
        delete: vi.fn(),
      },
    } as unknown as Env;
    return { result: await prepareDrillFixture(env, logger), create };
  }

  it("reports an outage and creates nothing", async () => {
    const { result, create } = await prepare(new Error("upstream connect error"));
    expect(result).toEqual({ ok: false, reason: "The fixture repo could not be read" });
    expect(create).not.toHaveBeenCalled();
  });

  it("goes on to create the fixture when the answer says it doesn't exist", async () => {
    const { create } = await prepare(new Error("Repository not found"));
    expect(create).toHaveBeenCalled();
  });

  function artifactsError(code: string, message: string): Error {
    return Object.assign(new Error(message), { name: "ArtifactsError", code, numericCode: 0 });
  }

  it("creates the fixture on the binding's NOT_FOUND code", async () => {
    const { create } = await prepare(artifactsError("NOT_FOUND", "repo is missing"));
    expect(create).toHaveBeenCalled();
  });

  it("judges a coded error by its code, not its message", async () => {
    const { result, create } = await prepare(
      artifactsError("INTERNAL_ERROR", "upstream returned 404 not found"),
    );
    expect(result).toEqual({ ok: false, reason: "The fixture repo could not be read" });
    expect(create).not.toHaveBeenCalled();
  });

  it("isMissingRepoError reads the code first and the message only without one", () => {
    expect(isMissingRepoError(artifactsError("NOT_FOUND", "x"))).toBe(true);
    expect(isMissingRepoError(artifactsError("REMOTE_AUTH_REQUIRED", "404"))).toBe(false);
    expect(isMissingRepoError(new Error("does not exist"))).toBe(true);
    expect(isMissingRepoError(new Error("timeout"))).toBe(false);
  });

  it("judges an error with a code of any type by that code alone (SI-394)", () => {
    expect(isMissingRepoError({ code: 404, message: "404 not found" })).toBe(false);
  });

  it("deletes the new repo when building its history throws after the create (SI-394)", async () => {
    const { prepareDrillFixture } = await import("../src/backup/drill-fixture");
    const create = vi.fn(async () => ({
      remote: "https://artifacts.invalid/fixture.git",
      token: "t",
    }));
    const remove = vi.fn(async () => undefined);
    const env = {
      ARTIFACTS: {
        get: vi.fn(async () => {
          throw artifactsError("NOT_FOUND", "missing");
        }),
        create,
        delete: remove,
      },
    } as unknown as Env;
    const writeBlob = vi.spyOn(git, "writeBlob").mockRejectedValueOnce(new Error("disk full"));
    try {
      const result = await prepareDrillFixture(env, logger);
      expect(result).toEqual({ ok: false, reason: "Could not push its history: disk full" });
      expect(create).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledWith(RESTORE_DRILL_FIXTURE_REPO);
    } finally {
      writeBlob.mockRestore();
    }
  });
});
