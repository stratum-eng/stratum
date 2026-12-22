import { describe, expect, it, vi } from "vitest";
import { runBackupAndDrill } from "../src/backup/restore-drill";
import { type JobRunners, jobsForCron, runScheduledJobs } from "../src/scheduled";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";

// Only the default `backup` runner is checked against this stub, so the real
// backup and drill never run here.
vi.mock("../src/backup/restore-drill", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/backup/restore-drill")>()),
  runBackupAndDrill: vi.fn(async () => ({ restoreDrill: { status: "not-drill-day" } })),
}));

// Stub runners that resolve immediately, so the dispatch is exercised without
// executing (and failing) the real backup/sync/sweep jobs against a mock env.
const noopRunners: JobRunners = {
  "event-sweep": () => Promise.resolve(),
  "deletion-sweep": () => Promise.resolve(),
  "import-sweep": () => Promise.resolve(),
  backup: () => Promise.resolve(),
  "ttl-sweep": () => Promise.resolve(),
  "project-sync": () => Promise.resolve(),
  "oidc-state-purge": () => Promise.resolve(),
  "agent-signup-purge": () => Promise.resolve(),
  "magic-link-purge": () => Promise.resolve(),
  "retention-purge": () => Promise.resolve(),
  "invite-purge": () => Promise.resolve(),
  "audit-log-purge": () => Promise.resolve(),
  "evaluation-health": () => Promise.resolve(),
  "github-link-state-purge": () => Promise.resolve(),
  "import-cleanup": () => Promise.resolve(),
  "oauth-code-sweep": () => Promise.resolve(),
  "oauth-client-sweep": () => Promise.resolve(),
  "evaluation-sweep": () => Promise.resolve(),
  "check-deadline-sweep": () => Promise.resolve(),
  "mirror-sweep": () => Promise.resolve(),
  "deploy-report-sweep": () => Promise.resolve(),
  "review-spend-reconcile": () => Promise.resolve(),
  "review-cost-report": () => Promise.resolve(),
  "review-marks-report": () => Promise.resolve(),
  "webhook-secret-seal": () => Promise.resolve(),
  "promotion-reminder-sweep": () => Promise.resolve(),
  "deploy-lag-check": () => Promise.resolve(),
  "mirror-alert-sweep": () => Promise.resolve(),
  "deployed-notes": () => Promise.resolve(),
  "workshop-dispatch": () => Promise.resolve(),
  "evaluation-queue-wait": () => Promise.resolve(),
  "commit-upload-purge": () => Promise.resolve(),
  "missed-push-check": () => Promise.resolve(),
};

describe("jobsForCron", () => {
  it("runs the backup ALONE on its dedicated 0 4 trigger", () => {
    // The whole point of F9: backup must not share a cron with project-sync,
    // whose slowness could starve the DR-critical backup's invocation budget.
    expect(jobsForCron("0 4 * * *")).toEqual(["backup"]);
  });

  it("runs housekeeping (no backup) on the 0 6 trigger", () => {
    const jobs = jobsForCron("0 6 * * *");
    expect(jobs).toEqual([
      "ttl-sweep",
      "project-sync",
      "import-cleanup",
      "oidc-state-purge",
      "agent-signup-purge",
      "evaluation-health",
      "github-link-state-purge",
      "retention-purge",
      "audit-log-purge",
      "invite-purge",
      "review-spend-reconcile",
      "review-cost-report",
      "review-marks-report",
      "webhook-secret-seal",
      "oauth-client-sweep",
    ]);
    expect(jobs).not.toContain("backup");
  });

  it("runs the event, deletion, import, evaluation, check-deadline, mirror, deploy-report and promotion-reminder sweeps, the deploy-lag check and the deployed-change notes on the */5 trigger", () => {
    expect(jobsForCron("*/5 * * * *")).toEqual([
      "event-sweep",
      "deletion-sweep",
      "import-sweep",
      "oauth-code-sweep",
      "evaluation-sweep",
      "check-deadline-sweep",
      "mirror-sweep",
      "mirror-alert-sweep",
      "deploy-report-sweep",
      "promotion-reminder-sweep",
      "deploy-lag-check",
      "deployed-notes",
    ]);
  });

  it("runs the evaluation queue-wait check alone on its hourly trigger (SI-122)", () => {
    expect(jobsForCron("30 * * * *")).toEqual([
      "evaluation-queue-wait",
      "commit-upload-purge",
      "magic-link-purge",
      "workshop-dispatch",
      "missed-push-check",
    ]);
    expect(jobsForCron("*/5 * * * *")).not.toContain("evaluation-queue-wait");
  });

  it("checks for a missed GitHub push hourly, not on the 5-minute or daily ticks (SI-380)", () => {
    expect(jobsForCron("30 * * * *")).toContain("missed-push-check");
    expect(jobsForCron("*/5 * * * *")).not.toContain("missed-push-check");
    expect(jobsForCron("0 6 * * *")).not.toContain("missed-push-check");
  });

  // #304: a wedged import must reach a terminal state without anyone loading
  // the project page, so the sweep belongs on the frequent tick, not the daily one.
  it("sweeps stalled imports frequently rather than once a day", () => {
    expect(jobsForCron("*/5 * * * *")).toContain("import-sweep");
    expect(jobsForCron("0 6 * * *")).not.toContain("import-sweep");
  });

  it("returns nothing for an unknown cron", () => {
    expect(jobsForCron("0 0 1 1 *")).toEqual([]);
  });
});

describe("runScheduledJobs", () => {
  function collect(cron: string): Promise<unknown>[] {
    const scheduled: Promise<unknown>[] = [];
    runScheduledJobs(cron, {} as Env, {} as Logger, (p) => scheduled.push(p), noopRunners);
    return scheduled;
  }

  it("registers one waitUntil for the backup-only cron", () => {
    expect(collect("0 4 * * *")).toHaveLength(1);
  });

  it("registers a SEPARATE waitUntil per job (not one batched Promise.all)", () => {
    // The 06:00 cron runs several jobs; each must be its own waitUntil so one
    // failing job can't reject the others — a single Promise.all would show up
    // as length 1.
    expect(collect("0 6 * * *")).toHaveLength(15);
  });

  it("registers one waitUntil per hourly job, the missed-push check included (SI-380)", () => {
    expect(collect("30 * * * *")).toHaveLength(5);
  });

  it("registers nothing for an unknown cron", () => {
    expect(collect("@bogus")).toHaveLength(0);
  });
});

describe("the default backup runner", () => {
  it("runs the backup and the weekly restore drill together (SI-381)", async () => {
    const env = {} as Env;
    const logger = {} as Logger;
    const scheduled: Promise<unknown>[] = [];

    runScheduledJobs("0 4 * * *", env, logger, (p) => scheduled.push(p));

    expect(scheduled).toHaveLength(1);
    await expect(scheduled[0]).resolves.toEqual({ restoreDrill: { status: "not-drill-day" } });
    expect(runBackupAndDrill).toHaveBeenCalledTimes(1);
    expect(runBackupAndDrill).toHaveBeenCalledWith(env, logger, expect.any(Date));
  });
});
