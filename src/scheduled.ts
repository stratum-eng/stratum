import { runBackupAndDrill } from "./backup/restore-drill";
import { reportReviewCost } from "./billing/review-cost-report";
import { reportReviewMarks } from "./billing/review-marks-report";
import { reconcileReviewSpend } from "./billing/review-reconcile";
import { sweepGitHubChecks } from "./github/actions-checks";
import { sweepPushMirrors } from "./github/mirror";
import { sweepDeletionJobs } from "./queue/deletion-runner";
import { sweepStaleEvents } from "./queue/event-consumer";
import { runImportSweep } from "./queue/import-sweep";
import { runTtlSweep } from "./queue/ttl-sweep";
import { syncAllProjects } from "./routes/sync";
import { sweepExpiredAgentReviews } from "./services/agent-review";
import { sweepOverdueChecks } from "./services/check-runs";
import { checkDeployLag } from "./services/deploy-lag";
import { sweepOverdueDeployments } from "./services/deploy-reports";
import { noteDeployedChanges } from "./services/deployed-notes";
import { runEvaluationHealthCheck } from "./services/evaluation-health";
import { runQueueWaitCheck } from "./services/evaluation-queue-health";
import { sweepStuckEvaluations } from "./services/evaluation-run";
import { sweepMirrorAlerts } from "./services/mirror-alert-sweep";
import { catchUpMissedPushes } from "./services/missed-push-catch-up";
import { sweepPromotionReminders } from "./services/promotion-waiting";
import { sweepOverdueReviewerJobs } from "./services/review-job";
import { dispatchWorkshop } from "./services/workshop-dispatch";
import { purgeExpiredAgentSignups } from "./storage/agent-signups";
import { auditRetentionDays, purgeExpiredAuditLog } from "./storage/audit-retention";
import { purgeExpiredUploads } from "./storage/commit-uploads";
import { purgeExpiredLinkStates } from "./storage/github-app-link-states";
import { cleanupOldImports } from "./storage/imports";
import { purgeExpiredMagicLinks } from "./storage/magic-links";
import { sweepExpiredAuthorizationCodes, sweepUnusedClients } from "./storage/oauth";
import { purgeFinishedOrgInvites } from "./storage/org-invites";
import { purgeExpiredRows } from "./storage/retention";
import { purgeFinishedSignupInvites } from "./storage/signup-invites";
import { purgeExpiredOidcStates } from "./storage/sso";
import { sealStoredWebhookSecrets } from "./storage/webhooks";
import type { Env } from "./types";
import { errorLogFields } from "./utils/error-fields";
import type { Logger } from "./utils/logger";

export type ScheduledJob =
  | "event-sweep"
  | "deletion-sweep"
  | "import-sweep"
  | "backup"
  | "ttl-sweep"
  | "webhook-secret-seal"
  | "project-sync"
  | "import-cleanup"
  | "oauth-code-sweep"
  | "oauth-client-sweep"
  | "oidc-state-purge"
  | "agent-signup-purge"
  | "github-link-state-purge"
  | "evaluation-sweep"
  | "check-deadline-sweep"
  | "mirror-sweep"
  | "mirror-alert-sweep"
  | "deploy-report-sweep"
  | "evaluation-health"
  | "evaluation-queue-wait"
  | "commit-upload-purge"
  | "magic-link-purge"
  | "retention-purge"
  | "audit-log-purge"
  | "invite-purge"
  | "review-spend-reconcile"
  | "review-cost-report"
  | "review-marks-report"
  | "promotion-reminder-sweep"
  | "deploy-lag-check"
  | "deployed-notes"
  | "workshop-dispatch"
  | "missed-push-check";

/** How long a finished import job is kept before `import-cleanup` prunes it. */
const IMPORT_RETENTION_DAYS = 30;

/**
 * Cron → jobs routing. Backup runs on its OWN trigger (`0 4 * * *`), isolated
 * from the 06:00 housekeeping: a single Worker invocation has a ~15-minute
 * wall-clock budget, and a slow `project-sync` sharing that budget could starve
 * or truncate the DR-critical backup. Keeping them on separate crons gives each
 * the full invocation budget.
 *
 * The weekly restore drill (SI-381) is not a job of its own: it runs inside
 * `backup`, after the run's manifest is written, because jobs on one cron
 * start together and the drill needs that run. It acts on staging only, on
 * Mondays (UTC), and drills only the pinned repos.
 *
 * `import-sweep` is safe on the 5-minute tick despite that reasoning: it is one
 * indexed query plus at most `SWEEP_BATCH_LIMIT` small writes, and recovery
 * speed is the point — the job it reaps is one a user is staring at.
 *
 * `oauth-code-sweep` rides the same tick for the same reason: it is one bounded
 * SELECT plus a chunked DELETE, and its warning — authorization codes that
 * expired without being redeemed — is a signal about a connection someone is
 * trying to make right now.
 *
 * `evaluation-health` rides the 06:00 housekeeping: at most four model calls
 * and two counting queries, once a day, which is as often as its alert is
 * worth reading.
 *
 * `review-spend-reconcile` (SI-60) rides it too: one D1 sum and one analytics
 * query, comparing yesterday's recorded AI review spend with AI Gateway's.
 * Skipped, with a log line, until the gateway and a token are configured.
 *
 * `review-cost-report` (SI-38) rides it as well, and works on Mondays only:
 * one bounded read of last week's AI review runs and one issue comment with
 * the median cost per review, overall and per model. Every other day it returns
 * at once.
 *
 * `review-marks-report` (SI-386) rides beside it, Mondays only too: one list
 * of the review-feedback keys in KV, a bounded read of the marked changes,
 * their projects and the shown findings' runs, and one issue comment listing
 * last week's findings marked Useful or Wrong. Off unless `OPS_ALERT_PROJECT`
 * is set.
 *
 * `evaluation-sweep` (#412) is the same shape — one indexed query, a bounded
 * batch of conditional writes and queue sends — and the change it recovers is
 * one whose author is waiting on a verdict.
 *
 * `check-deadline-sweep` (#414) is a single indexed UPDATE: check runs still
 * `queued` or `running` past their deadline become `errored`.
 *
 * `mirror-sweep` (#417) re-sends push-mirror nudges the queue lost: one indexed
 * query and a bounded batch of queue sends. With no mirror queue bound it
 * pushes a few mirrors inline instead, which is the only way they move then.
 *
 * `mirror-alert-sweep` (SI-339) closes push-mirror and mirror-lag alerts whose
 * mirror is gone, disabled, or healthy with GitHub on Stratum's head: one list
 * of open alerts in `OPS_ALERT_PROJECT`, and a mirror read only for each mirror
 * alert that is open.
 *
 * `promotion-reminder-sweep` (SI-54) is one indexed query and a bounded batch
 * of mails: a change still waiting on a person to promote it a day after they
 * were told gets one reminder.
 *
 * `deploy-report-sweep` (#416) is one indexed query and a conditional write per
 * row it finds: a pipeline deployment the CI executor never reported on is
 * failed, so it stops holding its environment.
 *
 * `evaluation-queue-wait` (SI-122) runs on its own hourly trigger: one indexed
 * read of the last hour's evaluation pickups, and an ops alert only when their
 * p95 wait passes ten minutes. Hourly, not on the 5-minute tick, because an
 * open alert takes a comment whenever its numbers change and an instance with
 * no alert project mails on every raise; once an hour is often enough for a
 * backlog measured in hours, and quiet enough to read.
 *
 * `deploy-lag-check` (SI-81) is one GitHub compare call, two run-list reads
 * only when production has trailed main past its threshold, and an ops alert
 * when nothing is on its way. Off unless `DEPLOY_LAG_PROJECT` is set.
 *
 * `deployed-notes` (SI-296) is one KV read when the build has not changed.
 * When it has, one GitHub compare call, one indexed read of the project's
 * merge events, and a comment on each change merged in Stratum that the new
 * build carries. Off unless `DEPLOY_LAG_PROJECT` is set.
 *
 * `webhook-secret-seal` (SI-189) rides the 06:00 housekeeping: once
 * `WEBHOOK_SECRET_KEY` is set, it seals up to 200 webhook signing secrets a
 * day that are still plaintext or sealed under a previous key. No-op without
 * the key.
 *
 * `retention-purge` (SI-181) rides the 06:00 housekeeping: one bounded DELETE
 * per table for expired sessions and for events, webhook delivery logs, failed
 * imports, import metrics and sync history past their retention (see
 * `RETENTION_RULES`).
 *
 * `audit-log-purge` (SI-180) rides the 06:00 housekeeping too: off unless
 * `AUDIT_LOG_RETENTION_DAYS` is set (90 or more), then one bounded DELETE of
 * audit rows older than that, which migration 109's trigger allows only past
 * a 90-day floor.
 *
 * `oauth-client-sweep` (SI-402) rides the 06:00 housekeeping too: one bounded
 * read of up to 500 registered OAuth clients that have no grant, no pending
 * authorization and no consent on record, then a conditional DELETE of those
 * over 7 days old. A client that was ever authorized is kept. With
 * `AUDIT_LOG_RETENTION_DAYS` set, only clients created inside that window are
 * swept, since the purge may have removed an older client's consent record.
 *
 * `invite-purge` (SI-249) rides the 06:00 housekeeping too: one bounded DELETE
 * of org invites finished over 30 days ago and of sign-up invites unused for
 * 90 days, and removal of the email on accepted sign-up invites whose account
 * exists, so invite addresses aren't kept once they're no longer needed.
 *
 * `magic-link-purge` (SI-179) rides the hourly trigger too: one indexed
 * DELETE of sign-in links that expired over an hour ago, used or not, since
 * each row keeps the email, username and invite code it was sent for.
 *
 * `workshop-dispatch` rides the hourly trigger: one read of the workshop
 * workflow's newest run and at most one dispatch, within the workshop's working
 * hours, because GitHub starts that repository's own hourly schedule hours late
 * or not at all. Off unless `WORKSHOP_DISPATCH_PROJECT` is set.
 *
 * `missed-push-check` (SI-380) rides the hourly trigger: for each layer-mode
 * project that follows a GitHub repository, one GitHub read of the default
 * branch head compared with the commit Stratum last synced, a second read (the
 * compare) only when they differ, and the normal queued sync only when GitHub
 * is ahead, recorded in the sync history as a missed webhook. No Artifacts
 * operation. At most `CATCH_UP_PROJECT_LIMIT` projects a run, oldest check
 * first; a GitHub rate limit or `CATCH_UP_RUN_DEADLINE_MS` ends the run early.
 */
export function jobsForCron(cron: string): ScheduledJob[] {
  switch (cron) {
    case "*/5 * * * *":
      return [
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
      ];
    case "30 * * * *":
      return [
        "evaluation-queue-wait",
        "commit-upload-purge",
        "magic-link-purge",
        "workshop-dispatch",
        "missed-push-check",
      ];
    case "0 4 * * *":
      return ["backup"];
    case "0 6 * * *":
      return [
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
      ];
    default:
      return [];
  }
}

/**
 * Jobs a staging Worker skips (SI-422). Staging declares the same crons as
 * production, so its weekly restore drill (inside `backup`) runs, and these
 * are the jobs that could spend money or act outside staging there:
 *
 * - `evaluation-health` runs the evaluation canary, which calls the review
 *   models through AI Gateway every day.
 * - `evaluation-sweep` re-dispatches stuck evaluations and re-sends overdue
 *   reviewer jobs, each of which can run an AI review again. On staging, a
 *   stuck evaluation is re-run by hand.
 * - `workshop-dispatch` starts the workshop workflow on GitHub; production
 *   already does, and a second dispatcher would start it twice. It is off
 *   anyway without `WORKSHOP_DISPATCH_PROJECT`, which staging does not set.
 *
 * Every other job runs on staging as it does in production: housekeeping on
 * staging's own D1, KV, R2 and Artifacts; GitHub reads; GitHub writes only
 * for what staging itself set up (`mirror-sweep` pushes a project's enabled
 * push mirror, and `check-deadline-sweep` deletes the checks branches of
 * merged or rejected changes); and mail only to staging's own accounts and
 * operator alert address. None of it is paid.
 */
export const OFF_ON_STAGING: ReadonlySet<ScheduledJob> = new Set<ScheduledJob>([
  "evaluation-health",
  "evaluation-sweep",
  "workshop-dispatch",
]);

/** Staging, by `STRATUM_ENVIRONMENT`: the same check the restore drill makes. */
function isStagingWorker(env: Pick<Env, "STRATUM_ENVIRONMENT">): boolean {
  return env.STRATUM_ENVIRONMENT?.trim() === "staging";
}

/** The jobs this Worker runs for `cron`: `jobsForCron`, less `OFF_ON_STAGING` on staging. */
export function jobsToRun(cron: string, env: Pick<Env, "STRATUM_ENVIRONMENT">): ScheduledJob[] {
  const jobs = jobsForCron(cron);
  return isStagingWorker(env) ? jobs.filter((job) => !OFF_ON_STAGING.has(job)) : jobs;
}

/** Both invite tables' housekeeping (SI-249); a failure is logged and retried tomorrow. */
async function purgeFinishedInvites(db: D1Database, logger: Logger) {
  try {
    const orgInvites = await purgeFinishedOrgInvites(db);
    const signupInvites = await purgeFinishedSignupInvites(db);
    logger.info("Purged finished invites", { orgInvites, ...signupInvites });
    return { orgInvites, ...signupInvites };
  } catch (error) {
    logger.error("Could not purge finished invites", error instanceof Error ? error : undefined);
    return { error: true };
  }
}

export type JobRunners = Record<ScheduledJob, (env: Env, logger: Logger) => Promise<unknown>>;

const JOB_RUNNERS: JobRunners = {
  "event-sweep": (env, logger) => sweepStaleEvents(env, logger),
  "deletion-sweep": (env, logger) => sweepDeletionJobs(env, logger),
  "import-sweep": (env, logger) => runImportSweep(env, logger),
  // On staging, on Mondays, the weekly restore drill (SI-381) follows the
  // backup in the same job, since it drills the run the backup just wrote.
  // Anywhere else it returns at once.
  backup: (env, logger) => runBackupAndDrill(env, logger, new Date()),
  "ttl-sweep": (env, logger) => runTtlSweep(env, logger),
  "webhook-secret-seal": (env, logger) => sealStoredWebhookSecrets(env.DB, logger, env),
  "project-sync": (env) => syncAllProjects(env),
  "oidc-state-purge": (env, logger) => purgeExpiredOidcStates(env.DB, logger),
  "agent-signup-purge": (env, logger) => purgeExpiredAgentSignups(env.DB, logger),
  "github-link-state-purge": (env, logger) => purgeExpiredLinkStates(env.DB, logger),
  "import-cleanup": (env, logger) => cleanupOldImports(env.DB, IMPORT_RETENTION_DAYS, logger),
  "oauth-code-sweep": (env, logger) => sweepExpiredAuthorizationCodes(env.DB, logger),
  // Registered OAuth clients nobody ever authorized, after a week (SI-402).
  "oauth-client-sweep": (env, logger) =>
    sweepUnusedClients(
      env.DB,
      logger,
      Date.now(),
      auditRetentionDays(env.AUDIT_LOG_RETENTION_DAYS, logger),
    ),
  // Reviewer jobs (SI-33) that never reported back ride the same sweep, and
  // so do agent reviews (SI-135) left pending or dispatched past their deadline.
  "evaluation-sweep": async (env, logger) => {
    const stuck = await sweepStuckEvaluations(env, logger);
    const reviews = await sweepOverdueReviewerJobs(env, logger);
    const agentReviews = await sweepExpiredAgentReviews(env, logger);
    return { ...stuck, reviews, agentReviews };
  },
  // GitHub Actions results whose webhook was lost, and the branches of merged
  // or rejected changes (SI-301), first: a result that arrived is recorded
  // before its check is expired.
  "check-deadline-sweep": async (env, logger) => {
    const github = await sweepGitHubChecks(env, logger);
    const expired = await sweepOverdueChecks(env, logger);
    return { github, ...expired };
  },
  "mirror-sweep": (env, logger) => sweepPushMirrors(env, logger),
  // Mirror alerts that a failed close, a racing disable or a missing marker
  // left open (SI-339): one list read when none is open.
  "mirror-alert-sweep": (env, logger) => sweepMirrorAlerts(env, logger),
  "deploy-report-sweep": (env, logger) => sweepOverdueDeployments(env, logger),
  "evaluation-health": (env, logger) => runEvaluationHealthCheck(env, logger),
  "evaluation-queue-wait": (env, logger) => runQueueWaitCheck(env, logger),
  // Upload parts for large commits (SI-138) live an hour; this deletes the rest.
  "commit-upload-purge": (env, logger) => purgeExpiredUploads(env.DB, logger),
  // Sign-in links (SI-179) live minutes and hold an email in plain text.
  "magic-link-purge": (env, logger) => purgeExpiredMagicLinks(env.DB, logger),
  // Expired sessions, old events, delivery logs and import and sync history
  // (SI-181), each up to a bounded batch a day.
  "retention-purge": (env, logger) => purgeExpiredRows(env.DB, logger),
  // Audit rows past the operator's window (SI-180); nothing when it is unset.
  "audit-log-purge": (env, logger) =>
    purgeExpiredAuditLog(env.DB, env.AUDIT_LOG_RETENTION_DAYS, logger),
  // Finished invites and the addresses on them (SI-249).
  "invite-purge": (env, logger) => purgeFinishedInvites(env.DB, logger),
  "review-spend-reconcile": (env, logger) => reconcileReviewSpend(env, logger),
  "review-cost-report": (env, logger) => reportReviewCost(env, logger),
  "review-marks-report": (env, logger) => reportReviewMarks(env, logger),
  "promotion-reminder-sweep": (env, logger) => sweepPromotionReminders(env, logger),
  "deploy-lag-check": (env, logger) => checkDeployLag(env, logger),
  "deployed-notes": (env, logger) => noteDeployedChanges(env, logger),
  "workshop-dispatch": (env, logger) => dispatchWorkshop(env, logger),
  // A push webhook GitHub never delivered (SI-380): one GitHub read per
  // following project, and a sync only when GitHub is ahead.
  "missed-push-check": (env, logger) => catchUpMissedPushes(env, logger),
};

/** What a job's promise settles to when the job failed: its failure is already logged. */
export interface FailedJob {
  job: ScheduledJob;
  failed: true;
}

/**
 * Start one job, so that however it fails, the failure is logged and nothing
 * else is held up (SI-423). A runner that throws before returning a promise
 * becomes a rejected promise instead of stopping the loop that starts the
 * cron's other jobs. A rejection is logged with the Stratum logger, by job
 * name, with the error's name, code and a scrubbed message (no email address,
 * URL credential or secret-shaped value), and then settles: the raw error is
 * not handed on to the runtime, whose own log of an uncaught rejection would
 * keep the message as it is.
 */
function startJob(
  job: ScheduledJob,
  cron: string,
  env: Env,
  logger: Logger,
  runners: JobRunners,
): Promise<unknown> {
  let running: Promise<unknown>;
  try {
    running = Promise.resolve(runners[job](env, logger));
  } catch (error) {
    running = Promise.reject(error);
  }
  return running.catch((error: unknown): FailedJob => {
    logger.error("Scheduled job failed", undefined, { job, cron, ...errorLogFields(error) });
    return { job, failed: true };
  });
}

/**
 * Dispatch the jobs for a cron event. Each job is registered independently with
 * `waitUntil` (rather than a single `Promise.all`) so one failing job cannot
 * hold up the others, and each is started by `startJob`, so a job that throws
 * or rejects is logged by name and the rest still start. A staging Worker
 * skips the jobs in `OFF_ON_STAGING`. `waitUntil` and `runners` are injected
 * so this stays unit-testable without executing the real jobs.
 */
export function runScheduledJobs(
  cron: string,
  env: Env,
  logger: Logger,
  waitUntil: (promise: Promise<unknown>) => void,
  runners: JobRunners = JOB_RUNNERS,
): void {
  for (const job of jobsToRun(cron, env)) {
    waitUntil(startJob(job, cron, env, logger, runners));
  }
}
