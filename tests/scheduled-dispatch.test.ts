/**
 * The cron dispatch end to end (SI-419): for every cron string that
 * `wrangler.toml` declares, the scheduled handler's dispatcher
 * (`runScheduledJobs`, with its real job table) calls exactly the job
 * functions routed to that cron, and nothing else.
 *
 * Every job function is mocked at module level, so nothing here touches D1,
 * KV, R2, GitHub or a model. The one exception is the backup job's restore
 * drill (SI-381): `runBackupAndDrill` stays real, with only `runBackup`
 * mocked, so the test proves the staging-only drill refuses to run in
 * production.
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import {
  type JobRunners,
  jobsForCron,
  jobsToRun,
  OFF_ON_STAGING,
  runScheduledJobs,
  type ScheduledJob,
} from "../src/scheduled";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";
// Loaded via Vite's raw import (not node:fs) so this type-checks under the
// Workers tsconfig, like tests/deploy-bounds.test.ts.
import wranglerToml from "../wrangler.toml?raw";

const { spies, spy } = vi.hoisted(() => {
  const spies: Record<string, Mock> = {};
  const spy = (name: string): Mock => {
    const fn = vi.fn(async () => ({ job: name }));
    spies[name] = fn;
    return fn;
  };
  return { spies, spy };
});

vi.mock("../src/backup/run-backup", () => ({ runBackup: spy("runBackup") }));
vi.mock("../src/billing/review-cost-report", () => ({
  reportReviewCost: spy("reportReviewCost"),
}));
vi.mock("../src/billing/review-marks-report", () => ({
  reportReviewMarks: spy("reportReviewMarks"),
}));
vi.mock("../src/billing/review-reconcile", () => ({
  reconcileReviewSpend: spy("reconcileReviewSpend"),
}));
vi.mock("../src/github/actions-checks", () => ({ sweepGitHubChecks: spy("sweepGitHubChecks") }));
vi.mock("../src/github/mirror", () => ({ sweepPushMirrors: spy("sweepPushMirrors") }));
vi.mock("../src/queue/deletion-runner", () => ({ sweepDeletionJobs: spy("sweepDeletionJobs") }));
vi.mock("../src/queue/event-consumer", () => ({ sweepStaleEvents: spy("sweepStaleEvents") }));
vi.mock("../src/queue/import-sweep", () => ({ runImportSweep: spy("runImportSweep") }));
vi.mock("../src/queue/ttl-sweep", () => ({ runTtlSweep: spy("runTtlSweep") }));
vi.mock("../src/routes/sync", () => ({ syncAllProjects: spy("syncAllProjects") }));
vi.mock("../src/services/agent-review", () => ({
  sweepExpiredAgentReviews: spy("sweepExpiredAgentReviews"),
}));
vi.mock("../src/services/check-runs", () => ({ sweepOverdueChecks: spy("sweepOverdueChecks") }));
vi.mock("../src/services/deploy-lag", () => ({ checkDeployLag: spy("checkDeployLag") }));
vi.mock("../src/services/deploy-reports", () => ({
  sweepOverdueDeployments: spy("sweepOverdueDeployments"),
}));
vi.mock("../src/services/deployed-notes", () => ({
  noteDeployedChanges: spy("noteDeployedChanges"),
}));
vi.mock("../src/services/evaluation-health", () => ({
  runEvaluationHealthCheck: spy("runEvaluationHealthCheck"),
}));
vi.mock("../src/services/evaluation-queue-health", () => ({
  runQueueWaitCheck: spy("runQueueWaitCheck"),
}));
vi.mock("../src/services/evaluation-run", () => ({
  sweepStuckEvaluations: spy("sweepStuckEvaluations"),
}));
vi.mock("../src/services/mirror-alert-sweep", () => ({
  sweepMirrorAlerts: spy("sweepMirrorAlerts"),
}));
vi.mock("../src/services/missed-push-catch-up", () => ({
  catchUpMissedPushes: spy("catchUpMissedPushes"),
}));
vi.mock("../src/services/promotion-waiting", () => ({
  sweepPromotionReminders: spy("sweepPromotionReminders"),
}));
vi.mock("../src/services/review-job", () => ({
  sweepOverdueReviewerJobs: spy("sweepOverdueReviewerJobs"),
}));
vi.mock("../src/services/workshop-dispatch", () => ({ dispatchWorkshop: spy("dispatchWorkshop") }));
vi.mock("../src/storage/agent-signups", () => ({
  purgeExpiredAgentSignups: spy("purgeExpiredAgentSignups"),
}));
vi.mock("../src/storage/audit-retention", () => ({
  // A plain helper, not a job: it reads the operator's window for the OAuth
  // client sweep. Synchronous, like the real one.
  auditRetentionDays: vi.fn(() => 90),
  purgeExpiredAuditLog: spy("purgeExpiredAuditLog"),
}));
vi.mock("../src/storage/commit-uploads", () => ({
  purgeExpiredUploads: spy("purgeExpiredUploads"),
}));
vi.mock("../src/storage/github-app-link-states", () => ({
  purgeExpiredLinkStates: spy("purgeExpiredLinkStates"),
}));
vi.mock("../src/storage/imports", () => ({ cleanupOldImports: spy("cleanupOldImports") }));
vi.mock("../src/storage/magic-links", () => ({
  purgeExpiredMagicLinks: spy("purgeExpiredMagicLinks"),
}));
vi.mock("../src/storage/oauth", () => ({
  sweepExpiredAuthorizationCodes: spy("sweepExpiredAuthorizationCodes"),
  sweepUnusedClients: spy("sweepUnusedClients"),
}));
vi.mock("../src/storage/org-invites", () => ({
  purgeFinishedOrgInvites: spy("purgeFinishedOrgInvites"),
}));
vi.mock("../src/storage/retention", () => ({ purgeExpiredRows: spy("purgeExpiredRows") }));
vi.mock("../src/storage/signup-invites", () => ({
  purgeFinishedSignupInvites: spy("purgeFinishedSignupInvites"),
}));
vi.mock("../src/storage/sso", () => ({ purgeExpiredOidcStates: spy("purgeExpiredOidcStates") }));
vi.mock("../src/storage/webhooks", () => ({
  sealStoredWebhookSecrets: spy("sealStoredWebhookSecrets"),
}));

/**
 * The job functions each job calls. Typed by `ScheduledJob`, so a new job
 * without an entry here fails the type check.
 */
const JOB_CALLS: Record<ScheduledJob, string[]> = {
  "event-sweep": ["sweepStaleEvents"],
  "deletion-sweep": ["sweepDeletionJobs"],
  "import-sweep": ["runImportSweep"],
  backup: ["runBackup"],
  "ttl-sweep": ["runTtlSweep"],
  "webhook-secret-seal": ["sealStoredWebhookSecrets"],
  "project-sync": ["syncAllProjects"],
  "import-cleanup": ["cleanupOldImports"],
  "oauth-code-sweep": ["sweepExpiredAuthorizationCodes"],
  "oauth-client-sweep": ["sweepUnusedClients"],
  "oidc-state-purge": ["purgeExpiredOidcStates"],
  "agent-signup-purge": ["purgeExpiredAgentSignups"],
  "github-link-state-purge": ["purgeExpiredLinkStates"],
  "evaluation-sweep": [
    "sweepStuckEvaluations",
    "sweepOverdueReviewerJobs",
    "sweepExpiredAgentReviews",
  ],
  "check-deadline-sweep": ["sweepGitHubChecks", "sweepOverdueChecks"],
  "mirror-sweep": ["sweepPushMirrors"],
  "mirror-alert-sweep": ["sweepMirrorAlerts"],
  "deploy-report-sweep": ["sweepOverdueDeployments"],
  "evaluation-health": ["runEvaluationHealthCheck"],
  "evaluation-queue-wait": ["runQueueWaitCheck"],
  "commit-upload-purge": ["purgeExpiredUploads"],
  "magic-link-purge": ["purgeExpiredMagicLinks"],
  "retention-purge": ["purgeExpiredRows"],
  "audit-log-purge": ["purgeExpiredAuditLog"],
  "invite-purge": ["purgeFinishedOrgInvites", "purgeFinishedSignupInvites"],
  "review-spend-reconcile": ["reconcileReviewSpend"],
  "review-cost-report": ["reportReviewCost"],
  "review-marks-report": ["reportReviewMarks"],
  "promotion-reminder-sweep": ["sweepPromotionReminders"],
  "deploy-lag-check": ["checkDeployLag"],
  "deployed-notes": ["noteDeployedChanges"],
  "workshop-dispatch": ["dispatchWorkshop"],
  "missed-push-check": ["catchUpMissedPushes"],
};

// ---------------------------------------------------------------------------
// wrangler.toml, read as wrangler reads it
// ---------------------------------------------------------------------------

interface TomlSection {
  name: string;
  body: string;
}

/** Split a TOML file into `[section]` / `[[array]]` blocks. Not a general parser. */
function splitSections(toml: string): TomlSection[] {
  const sections: TomlSection[] = [];
  let current: TomlSection = { name: "", body: "" };
  for (const line of toml.split("\n")) {
    const header = /^\s*\[{1,2}([^\]]+)\]{1,2}\s*$/.exec(line);
    if (header?.[1]) {
      sections.push(current);
      current = { name: header[1].trim(), body: "" };
      continue;
    }
    current.body += `${line}\n`;
  }
  sections.push(current);
  return sections;
}

/** The strings of an uncommented `crons = [...]` line in a section, or undefined. */
function cronsIn(section: TomlSection | undefined): string[] | undefined {
  if (!section) return undefined;
  for (const line of section.body.split("\n")) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("#")) continue;
    const match = /^crons\s*=\s*\[([^\]]*)\]/.exec(trimmed);
    if (match) return [...(match[1] ?? "").matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? "");
  }
  return undefined;
}

const SECTIONS = splitSections(wranglerToml);
const section = (name: string) => SECTIONS.find((s) => s.name === name);

/** The top-level `[triggers]` crons. */
function topLevelCrons(): string[] {
  return cronsIn(section("triggers")) ?? [];
}

/**
 * The crons a named environment deploys with. `triggers` is an inheritable
 * key in wrangler: an environment that declares any `triggers` table of its
 * own (`[env.X.triggers]` or a sub-table such as `[[env.X.triggers.events]]`)
 * takes its crons from `[env.X.triggers]` only, and otherwise inherits the
 * top-level ones.
 */
function environmentCrons(env: string): string[] {
  const prefix = `env.${env}.triggers`;
  const declaresTriggers = SECTIONS.some(
    (s) => s.name === prefix || s.name.startsWith(`${prefix}.`),
  );
  if (!declaresTriggers) return topLevelCrons();
  return cronsIn(section(prefix)) ?? [];
}

/** Every cron string declared anywhere in wrangler.toml. */
function allDeclaredCrons(): string[] {
  return [
    ...new Set(SECTIONS.flatMap((s) => (s.name.endsWith("triggers") ? (cronsIn(s) ?? []) : []))),
  ];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fakeLogger(): Logger & { [K in "info" | "warn" | "error"]: Mock } {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger as unknown as Logger & { [K in "info" | "warn" | "error"]: Mock };
}

/** A backup that did not run, so the drill (when it runs at all) touches nothing. */
const LOCKED_BACKUP = {
  runTs: "2026-12-21T04:00:00.000Z",
  skipped: "locked" as const,
  d1: [],
  kv: { projects: 0, workspaces: 0, ok: true },
  repos: { total: 0, backedUp: 0, skipped: [], failed: [], deferred: 0 },
  bytes: 0,
  prunedRuns: 0,
  healthy: false,
};

function makeEnv(environment: string | undefined): Env {
  return {
    DB: { name: "db" },
    STRATUM_ENVIRONMENT: environment,
    AUDIT_LOG_RETENTION_DAYS: "120",
  } as unknown as Env;
}

/** Run one cron through the real job table; resolves once every job settles. */
async function dispatch(cron: string, env: Env, logger: Logger) {
  const registered: Promise<unknown>[] = [];
  runScheduledJobs(cron, env, logger, (p) => registered.push(p));
  const settled = await Promise.allSettled(registered);
  return { registered, settled };
}

function calledSpies(): string[] {
  return Object.entries(spies)
    .filter(([, fn]) => fn.mock.calls.length > 0)
    .map(([name]) => name)
    .sort();
}

function expectedSpies(cron: string): string[] {
  return [...new Set(jobsForCron(cron).flatMap((job) => JOB_CALLS[job]))].sort();
}

const MONDAY = new Date("2026-12-21T04:00:00.000Z");
const TUESDAY = new Date("2026-12-22T04:00:00.000Z");

beforeEach(() => {
  for (const fn of Object.values(spies)) {
    fn.mockReset();
    fn.mockImplementation(async () => ({ job: "ok" }));
  }
  spies.runBackup?.mockImplementation(async () => LOCKED_BACKUP);
  spies.purgeFinishedOrgInvites?.mockImplementation(async () => 2);
  spies.purgeFinishedSignupInvites?.mockImplementation(async () => ({ deleted: 1, scrubbed: 3 }));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(TUESDAY);
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("wrangler.toml's cron triggers", () => {
  it("declares the production crons explicitly, and each one has jobs", () => {
    const crons = environmentCrons("production");
    expect(crons.length).toBeGreaterThan(0);
    for (const cron of crons) expect(jobsForCron(cron), cron).not.toEqual([]);
  });

  it("routes every job to exactly one production cron, so none is orphaned or doubled", () => {
    const routed = environmentCrons("production").flatMap((cron) => jobsForCron(cron));
    expect([...routed].sort()).toEqual(Object.keys(JOB_CALLS).sort());
    expect(new Set(routed).size).toBe(routed.length);
  });

  it("declares no cron anywhere that the dispatcher has no jobs for", () => {
    for (const cron of allDeclaredCrons()) expect(jobsForCron(cron), cron).not.toEqual([]);
  });

  it("gives the top-level (self-hosted) Worker the same crons as production", () => {
    expect([...topLevelCrons()].sort()).toEqual([...environmentCrons("production")].sort());
  });
});

/**
 * The jobs a staging Worker skips (SI-422), written out here rather than read
 * from `OFF_ON_STAGING`, so a job added to or dropped from that list has to
 * change this test too: the canary's daily model calls, the sweep that can
 * re-run AI reviews, and the workshop dispatch production already does.
 */
const STAGING_SKIPS: ScheduledJob[] = [
  "evaluation-health",
  "evaluation-sweep",
  "workshop-dispatch",
];

/** The jobs an environment's Worker runs for a cron, by this test's own list. */
function expectedJobs(cron: string, environment: string | undefined): ScheduledJob[] {
  const jobs = jobsForCron(cron);
  return environment === "staging" ? jobs.filter((job) => !STAGING_SKIPS.includes(job)) : jobs;
}

describe("staging's crons (SI-422)", () => {
  it("declares its own crons, since its event triggers stop it inheriting the top-level ones", () => {
    expect(environmentCrons("staging").length).toBeGreaterThan(0);
  });

  it("declares the same crons as production", () => {
    expect([...environmentCrons("staging")].sort()).toEqual(
      [...environmentCrons("production")].sort(),
    );
  });

  it("includes the backup cron, so the weekly restore drill runs", () => {
    expect(environmentCrons("staging")).toContain("0 4 * * *");
    expect(jobsForCron("0 4 * * *")).toContain("backup");
  });

  it("skips exactly the jobs this test lists", () => {
    expect([...OFF_ON_STAGING].sort()).toEqual([...STAGING_SKIPS].sort());
  });

  it("still routes every other job to one of staging's crons", () => {
    const routed = environmentCrons("staging").flatMap((cron) =>
      jobsToRun(cron, makeEnv("staging")),
    );
    const expected = Object.keys(JOB_CALLS).filter(
      (job) => !STAGING_SKIPS.includes(job as ScheduledJob),
    );
    expect([...routed].sort()).toEqual(expected.sort());
    expect(new Set(routed).size).toBe(routed.length);
  });
});

describe.each(["production", "staging"])("the %s Worker's crons", (environment) => {
  const crons = environmentCrons(environment);

  it.each(crons)("runs exactly the jobs routed to %s", async (cron) => {
    const env = makeEnv(environment);
    const { registered, settled } = await dispatch(cron, env, fakeLogger());
    const jobs = expectedJobs(cron, environment);
    const expected = [...new Set(jobs.flatMap((job) => JOB_CALLS[job]))].sort();

    expect(registered).toHaveLength(jobs.length);
    expect(settled.every((s) => s.status === "fulfilled")).toBe(true);
    expect(calledSpies()).toEqual(expected);
    // Each job function runs once per tick, never twice.
    for (const name of expected) expect(spies[name]).toHaveBeenCalledTimes(1);
  });
});

describe("the staging gate (SI-422)", () => {
  it("never runs the evaluation canary on staging", async () => {
    const { registered } = await dispatch("0 6 * * *", makeEnv("staging"), fakeLogger());
    expect(registered).toHaveLength(jobsForCron("0 6 * * *").length - 1);
    expect(spies.runEvaluationHealthCheck).not.toHaveBeenCalled();
    // The rest of the 06:00 housekeeping still runs.
    expect(spies.syncAllProjects).toHaveBeenCalledTimes(1);
    expect(spies.reconcileReviewSpend).toHaveBeenCalledTimes(1);
  });

  it("never re-dispatches evaluations or re-sends reviewer jobs on staging", async () => {
    await dispatch("*/5 * * * *", makeEnv("staging"), fakeLogger());
    expect(spies.sweepStuckEvaluations).not.toHaveBeenCalled();
    expect(spies.sweepOverdueReviewerJobs).not.toHaveBeenCalled();
    expect(spies.sweepExpiredAgentReviews).not.toHaveBeenCalled();
    expect(spies.sweepStaleEvents).toHaveBeenCalledTimes(1);
    expect(spies.sweepOverdueChecks).toHaveBeenCalledTimes(1);
  });

  it("never dispatches the workshop on staging", async () => {
    await dispatch("30 * * * *", makeEnv("staging"), fakeLogger());
    expect(spies.dispatchWorkshop).not.toHaveBeenCalled();
    expect(spies.catchUpMissedPushes).toHaveBeenCalledTimes(1);
    expect(spies.purgeExpiredMagicLinks).toHaveBeenCalledTimes(1);
  });

  it("reads staging from STRATUM_ENVIRONMENT, spaces trimmed", () => {
    expect(jobsToRun("0 6 * * *", makeEnv(" staging "))).not.toContain("evaluation-health");
    expect(jobsToRun("*/5 * * * *", makeEnv(" staging "))).not.toContain("evaluation-sweep");
  });

  it.each([
    ["production", "production"],
    ["a self-hosted Worker with no environment", undefined],
    ["an environment that only looks like staging", "staging-2"],
  ])("runs every job on %s", async (_label, environment) => {
    for (const cron of ["0 6 * * *", "*/5 * * * *", "30 * * * *"]) {
      expect(jobsToRun(cron, makeEnv(environment))).toEqual(jobsForCron(cron));
    }
    await dispatch("0 6 * * *", makeEnv(environment), fakeLogger());
    expect(spies.runEvaluationHealthCheck).toHaveBeenCalledTimes(1);
  });
});

describe("each cron string on its own", () => {
  it.each(allDeclaredCrons())("%s calls only its own job functions", async (cron) => {
    await dispatch(cron, makeEnv("production"), fakeLogger());
    expect(calledSpies()).toEqual(expectedSpies(cron));
  });

  it("runs nothing for a cron the dispatcher does not know", async () => {
    const { registered } = await dispatch("15 3 * * 2", makeEnv("production"), fakeLogger());
    expect(registered).toHaveLength(0);
    expect(calledSpies()).toEqual([]);
  });
});

describe("what each job is handed", () => {
  it("hands the jobs the env and logger they run with", async () => {
    const env = makeEnv("production");
    const logger = fakeLogger();
    await dispatch("30 * * * *", env, logger);
    for (const name of expectedSpies("30 * * * *")) {
      const [first, second] = spies[name]?.mock.calls[0] ?? [];
      expect([env, env.DB]).toContain(first);
      expect(second).toBe(logger);
    }
  });

  it("passes the 30-day retention to import cleanup and the window to the audit purge", async () => {
    const env = makeEnv("production");
    const logger = fakeLogger();
    await dispatch("0 6 * * *", env, logger);
    expect(spies.cleanupOldImports).toHaveBeenCalledWith(env.DB, 30, logger);
    expect(spies.purgeExpiredAuditLog).toHaveBeenCalledWith(env.DB, "120", logger);
    expect(spies.sealStoredWebhookSecrets).toHaveBeenCalledWith(env.DB, logger, env);
    expect(spies.syncAllProjects).toHaveBeenCalledWith(env);
  });

  it("sweeps unused OAuth clients against now and the audit window (SI-402)", async () => {
    const env = makeEnv("production");
    const logger = fakeLogger();
    await dispatch("0 6 * * *", env, logger);
    expect(spies.sweepUnusedClients).toHaveBeenCalledWith(env.DB, logger, TUESDAY.getTime(), 90);
  });

  it("combines the evaluation sweep's three sweeps into one result", async () => {
    spies.sweepStuckEvaluations?.mockResolvedValue({ failed: 1, requeued: 2 });
    spies.sweepOverdueReviewerJobs?.mockResolvedValue({ completed: 3 });
    spies.sweepExpiredAgentReviews?.mockResolvedValue({ expired: 4 });
    const { registered } = await dispatch("*/5 * * * *", makeEnv("production"), fakeLogger());
    const results = await Promise.all(registered);
    expect(results).toContainEqual({
      failed: 1,
      requeued: 2,
      reviews: { completed: 3 },
      agentReviews: { expired: 4 },
    });
  });

  it("records GitHub check results before it expires overdue checks", async () => {
    const order: string[] = [];
    spies.sweepGitHubChecks?.mockImplementation(async () => {
      order.push("github");
      return { recorded: 1 };
    });
    spies.sweepOverdueChecks?.mockImplementation(async () => {
      order.push("expire");
      return { expired: 5 };
    });
    const { registered } = await dispatch("*/5 * * * *", makeEnv("production"), fakeLogger());
    const results = await Promise.all(registered);
    expect(order).toEqual(["github", "expire"]);
    expect(results).toContainEqual({ github: { recorded: 1 }, expired: 5 });
  });

  it("purges both invite tables and logs the counts (SI-249)", async () => {
    const logger = fakeLogger();
    const { registered } = await dispatch("0 6 * * *", makeEnv("production"), logger);
    const results = await Promise.all(registered);
    expect(results).toContainEqual({ orgInvites: 2, deleted: 1, scrubbed: 3 });
    expect(logger.info).toHaveBeenCalledWith("Purged finished invites", {
      orgInvites: 2,
      deleted: 1,
      scrubbed: 3,
    });
  });

  it("logs a failed invite purge and still settles the job", async () => {
    const logger = fakeLogger();
    const failure = new Error("D1 busy");
    spies.purgeFinishedSignupInvites?.mockRejectedValue(failure);
    const { registered, settled } = await dispatch("0 6 * * *", makeEnv("production"), logger);
    expect(settled.every((s) => s.status === "fulfilled")).toBe(true);
    expect(await Promise.all(registered)).toContainEqual({ error: true });
    expect(logger.error).toHaveBeenCalledWith("Could not purge finished invites", failure);
  });

  it("logs a non-Error invite purge failure without an error object", async () => {
    const logger = fakeLogger();
    spies.purgeFinishedOrgInvites?.mockRejectedValue("nope");
    await dispatch("0 6 * * *", makeEnv("production"), logger);
    expect(logger.error).toHaveBeenCalledWith("Could not purge finished invites", undefined);
    expect(spies.purgeFinishedSignupInvites).not.toHaveBeenCalled();
  });
});

describe("one job failing", () => {
  /** Everything handed to the logger, as one string, for "no address in it" checks. */
  function everythingLogged(logger: ReturnType<typeof fakeLogger>): string {
    return JSON.stringify(
      [logger.info, logger.warn, logger.error].flatMap((fn) => fn.mock.calls),
      (_key, value: unknown) =>
        value instanceof Error ? { name: value.name, message: value.message } : value,
    );
  }

  it("does not stop the other jobs on the same cron, and logs each failure by name", async () => {
    const failure = new Error("event sweep blew up");
    spies.sweepStaleEvents?.mockRejectedValue(failure);
    spies.checkDeployLag?.mockRejectedValue(new Error("GitHub down"));
    const logger = fakeLogger();

    const { registered, settled } = await dispatch("*/5 * * * *", makeEnv("production"), logger);

    // Every job still got its own waitUntil and ran.
    expect(registered).toHaveLength(jobsForCron("*/5 * * * *").length);
    expect(calledSpies()).toEqual(expectedSpies("*/5 * * * *"));
    // Each failure is logged once, by job, and then settles: the raw error is
    // not handed on to the runtime's own log.
    expect(settled.every((s) => s.status === "fulfilled")).toBe(true);
    const results = await Promise.all(registered);
    expect(results).toContainEqual({ job: "event-sweep", failed: true });
    expect(results).toContainEqual({ job: "deploy-lag-check", failed: true });
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledWith("Scheduled job failed", undefined, {
      job: "event-sweep",
      cron: "*/5 * * * *",
      errorName: "Error",
      errorMessage: "event sweep blew up",
    });
    expect(logger.error).toHaveBeenCalledWith("Scheduled job failed", undefined, {
      job: "deploy-lag-check",
      cron: "*/5 * * * *",
      errorName: "Error",
      errorMessage: "GitHub down",
    });
  });

  it("logs a runner that throws before returning a promise, and still starts the rest", async () => {
    const runners = Object.fromEntries(
      jobsForCron("30 * * * *").map((job) => [job, vi.fn(async () => ({ job }))]),
    ) as unknown as JobRunners;
    const thrown = Object.assign(new TypeError("bad binding"), { code: "E_BINDING" });
    // The first job on the cron throws synchronously, the second rejects.
    const [first, second, ...rest] = jobsForCron("30 * * * *");
    if (first === undefined || second === undefined) throw new Error("cron has too few jobs");
    runners[first] = vi.fn(() => {
      throw thrown;
    });
    runners[second] = vi.fn(async () => {
      throw new RangeError("out of range");
    });
    const logger = fakeLogger();
    const registered: Promise<unknown>[] = [];

    expect(() =>
      runScheduledJobs(
        "30 * * * *",
        makeEnv("production"),
        logger,
        (p) => registered.push(p),
        runners,
      ),
    ).not.toThrow();
    const results = await Promise.all(registered);

    expect(registered).toHaveLength(jobsForCron("30 * * * *").length);
    for (const job of rest) {
      expect(runners[job]).toHaveBeenCalledTimes(1);
      expect(results).toContainEqual({ job });
    }
    expect(results).toContainEqual({ job: first, failed: true });
    expect(results).toContainEqual({ job: second, failed: true });
    expect(logger.error).toHaveBeenCalledWith("Scheduled job failed", undefined, {
      job: first,
      cron: "30 * * * *",
      errorName: "TypeError",
      errorCode: "E_BINDING",
      errorMessage: "bad binding",
    });
    expect(logger.error).toHaveBeenCalledWith("Scheduled job failed", undefined, {
      job: second,
      cron: "30 * * * *",
      errorName: "RangeError",
      errorMessage: "out of range",
    });
  });

  it("logs a failure without the email address or URL credential in its message", async () => {
    spies.sweepPromotionReminders?.mockRejectedValue(
      new Error(
        "send failed for someone@example.com via https://bot:hunter2@mail.example.net/v1?key=abc",
      ),
    );
    const logger = fakeLogger();
    await dispatch("*/5 * * * *", makeEnv("production"), logger);
    expect(logger.error).toHaveBeenCalledWith("Scheduled job failed", undefined, {
      job: "promotion-reminder-sweep",
      cron: "*/5 * * * *",
      errorName: "Error",
      errorMessage: "send failed for [email] via https://mail.example.net/v1",
    });
    const logged = everythingLogged(logger);
    expect(logged).not.toContain("someone@example.com");
    expect(logged).not.toContain("hunter2");
    expect(logged).not.toContain("key=abc");
  });

  it("logs a non-Error rejection by its type", async () => {
    spies.runQueueWaitCheck?.mockRejectedValue("D1 down");
    const logger = fakeLogger();
    const { settled } = await dispatch("30 * * * *", makeEnv("production"), logger);
    expect(settled.every((s) => s.status === "fulfilled")).toBe(true);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith("Scheduled job failed", undefined, {
      job: "evaluation-queue-wait",
      cron: "30 * * * *",
      errorName: "string",
      errorMessage: "D1 down",
    });
  });

  it("logs nothing when every job succeeds", async () => {
    const logger = fakeLogger();
    await dispatch("0 6 * * *", makeEnv("production"), logger);
    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe("staging-only work", () => {
  /** Run every cron an environment declares, at the current fake time; the drill outcomes seen. */
  async function drillOutcomes(environment: string): Promise<unknown[]> {
    const outcomes: unknown[] = [];
    for (const cron of environmentCrons(environment)) {
      const { registered } = await dispatch(cron, makeEnv(environment), fakeLogger());
      for (const result of await Promise.all(registered)) {
        if (result !== null && typeof result === "object" && "restoreDrill" in result) {
          outcomes.push((result as { restoreDrill: unknown }).restoreDrill);
        }
      }
    }
    return outcomes;
  }

  it("runs the restore drill once from staging's declared crons on a Monday (SI-422)", async () => {
    vi.setSystemTime(MONDAY);
    const outcomes = await drillOutcomes("staging");
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: "ran" });
  });

  it("does not drill from staging's crons on other days", async () => {
    const outcomes = await drillOutcomes("staging");
    expect(outcomes).toEqual([{ status: "not-drill-day" }]);
  });

  it("never drills from production's crons, even on a Monday", async () => {
    vi.setSystemTime(MONDAY);
    const outcomes = await drillOutcomes("production");
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: "refused" });
  });

  it("never runs the weekly restore drill in production, even on a Monday", async () => {
    vi.setSystemTime(MONDAY);
    const { registered } = await dispatch("0 4 * * *", makeEnv("production"), fakeLogger());
    const [result] = await Promise.all(registered);
    expect(result).toMatchObject({
      restoreDrill: { status: "refused", why: "STRATUM_ENVIRONMENT is not staging" },
    });
    expect(spies.runBackup).toHaveBeenCalledTimes(1);
  });

  it("never runs the drill on a self-hosted Worker with no environment set", async () => {
    vi.setSystemTime(MONDAY);
    const { registered } = await dispatch("0 4 * * *", makeEnv(undefined), fakeLogger());
    const [result] = await Promise.all(registered);
    expect(result).toMatchObject({ restoreDrill: { status: "refused" } });
  });

  it("runs the drill after the backup on staging on a Monday", async () => {
    vi.setSystemTime(MONDAY);
    const logger = fakeLogger();
    const { registered } = await dispatch("0 4 * * *", makeEnv("staging"), logger);
    const [result] = await Promise.all(registered);
    // The locked backup leaves nothing to drill, but the drill ran and said so.
    expect(result).toMatchObject({
      restoreDrill: { status: "ran", pass: { status: "no-backup", runTs: null } },
    });
    expect(spies.runBackup).toHaveBeenCalledWith(expect.anything(), logger, MONDAY.toISOString());
  });

  it("skips the drill on staging on other days", async () => {
    const { registered } = await dispatch("0 4 * * *", makeEnv("staging"), fakeLogger());
    const [result] = await Promise.all(registered);
    expect(result).toMatchObject({ restoreDrill: { status: "not-drill-day" } });
  });
});
