/**
 * The weekly restore drill on staging (SI-381).
 *
 * A backup is only proven by restoring it, and the manual drill in
 * docs/runbooks/backup-restore.md waited on a person. This runs it on its own:
 * on Mondays (UTC), straight after that day's backup on staging, it checks the
 * run's restore plan and drills every pinned repo (`BACKUP_PINNED_PROJECTS`)
 * from that run's manifest: restore to a scratch repo, compare its refs with
 * the manifest, delete the scratch repo. The result is kept in KV for
 * `GET /api/admin/restore/drill`, and a failed verification or a scratch repo
 * left behind raises an ops alert that the next passing drill closes.
 *
 * It rides inside the `backup` job rather than being a job of its own: the
 * jobs on one cron start together, and the drill needs the run that backup has
 * just finished. The backup's manifest is written before the drill starts, so
 * the drill can only take time after the backup, never from it.
 *
 * It also drills a repo of its own (SI-383), so it proves a restore with no
 * project pinned and nobody signed in to staging: a small fixture repository
 * with a fixed history (`drill-fixture.ts`). Each pass makes sure the fixture
 * exists and holds that history (creating it the first time, recreating it if
 * its refs moved), backs it up into the run, and drills it with the pinned
 * repos. The fixture is not a project and nothing in the app lists it.
 *
 * Staging only. Anywhere `STRATUM_ENVIRONMENT` is not "staging" it returns
 * without reading or writing anything, production included: it creates no
 * fixture there and drills nothing. It drills the pinned repos and the fixture,
 * once a week, so it adds Artifacts and R2 calls but no monthly cost.
 */
import { type OpsAlertOutcome, raiseOpsAlert, resolveOpsAlert } from "../services/ops-alerts";
import type { Env } from "../types";
import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import type { Result } from "../utils/result";
import { applyRepoRestore, type RepoRestoreResult } from "./apply-repo-restore";
import {
  backupDrillFixture,
  type FixtureBackup,
  type FixturePreparation,
  prepareDrillFixture,
  RESTORE_DRILL_FIXTURE_ID,
  RESTORE_DRILL_FIXTURE_REPO,
} from "./drill-fixture";
import { planRestore, type RestorePlan } from "./plan-restore";
import { type BackupRunSummary, runBackup } from "./run-backup";

/** KV key holding the latest drill passes, newest first. */
export const RESTORE_DRILL_KV_KEY = "backup:restore-drill:passes";
/** Passes kept: a quarter of weekly drills. */
export const RESTORE_DRILL_HISTORY = 12;
/** The day the drill runs, as `Date.getUTCDay()`: Monday. */
export const RESTORE_DRILL_WEEKDAY = 1;
/** One open alert at a time, closed by the next passing drill. */
export const RESTORE_DRILL_ALERT_TITLE = "The weekly restore drill on staging failed";

/** Longest error text kept in KV or put in an alert. */
const MAX_ERROR_CHARS = 200;

export interface RestoreDrillRepoResult {
  /** The project's id; for the drill's fixture, `restore-drill-fixture`. */
  projectId: string;
  /** `@namespace/slug`; for the drill's fixture, its Artifacts repo name. */
  path: string;
  /** Set on the drill's own fixture repo, which is not a project (SI-383). */
  fixture?: true;
  /**
   * `verified`: the refs matched and the scratch repo is gone. `skipped`: the
   * backup skipped the repo (empty, or over `MAX_BACKUP_BYTES`), so there was
   * nothing to restore. `failed`: anything else, which raises the alert.
   */
  outcome: "verified" | "failed" | "skipped";
  verificationOk: boolean;
  /** Refs compared against the manifest. */
  refsChecked: number;
  /** Refs that were missing or pointed elsewhere. */
  mismatches: number;
  /** Absent when no scratch repo was made. */
  scratchDeleted?: boolean;
  /** The scratch repo to delete by hand, only when the drill could not. */
  scratchRepo?: string;
  /** Why it failed or was skipped. */
  reason?: string;
}

export interface RestoreDrillPass {
  /** When the drill ran. */
  date: string;
  /** The backup run drilled; null when there was none. */
  runTs: string | null;
  /**
   * `passed`: every repo drilled (the fixture and each pinned repo the run
   * holds) was verified. `failed`: at least one was not, or a scratch repo was
   * left behind. `nothing-to-drill`: the backup skipped every repo there was to
   * drill. `no-backup`: the day's backup did not run.
   */
  status: "passed" | "failed" | "nothing-to-drill" | "no-backup";
  reason?: string;
  /** The run's restore plan said every leg checks out. Absent when not read. */
  planRestorable?: boolean;
  repos: RestoreDrillRepoResult[];
  /** Pinned entries that matched no project. */
  pinnedMissing: string[];
  /**
   * The drill's own fixture repo (SI-383): `created` the first time,
   * `reused` while it holds its known history, `recreated` when its refs had
   * moved (with the `reason`), `failed` when it could not be made ready.
   * Whether it was then backed up and verified shows on its entry in `repos`.
   * Absent on passes from before SI-383 and when no backup ran.
   */
  fixture?: {
    repo: string;
    action: "created" | "reused" | "recreated" | "failed";
    reason?: string;
  };
  /** What happened to the ops alert; absent when it was not touched. */
  alert?: OpsAlertOutcome["status"];
}

export type RestoreDrillOutcome =
  | { status: "refused"; why: string }
  | { status: "not-drill-day" }
  | { status: "ran"; pass: RestoreDrillPass; stored: boolean };

/** Injectable so the drill is testable without a real Artifacts restore. */
export interface RestoreDrillDeps {
  planRestore: (env: Env, runTs: string, logger: Logger) => Promise<Result<RestorePlan, AppError>>;
  applyRepoRestore: (
    env: Env,
    runTs: string,
    projectId: string,
    opts: { drill: true },
    logger: Logger,
  ) => Promise<Result<RepoRestoreResult, AppError>>;
  /** Create, check or recreate the fixture repo (SI-383). */
  prepareFixture: (env: Env, logger: Logger) => Promise<FixturePreparation>;
  /** Back the fixture up into the run, as the backup does a project. */
  backupFixture: (
    env: Env,
    runTs: string,
    remote: string,
    logger: Logger,
  ) => Promise<FixtureBackup>;
}

const defaultDeps: RestoreDrillDeps = {
  planRestore,
  applyRepoRestore,
  prepareFixture: prepareDrillFixture,
  backupFixture: (env, runTs, remote, logger) => backupDrillFixture(env, runTs, remote, logger),
};

/**
 * The `backup` cron job: the day's backup, then, on staging on Mondays, the
 * drill of the run it wrote. The drill starts only once `runBackup` has
 * returned, so the run's manifest is already written.
 */
export async function runBackupAndDrill(
  env: Env,
  logger: Logger,
  now: Date,
  deps: RestoreDrillDeps & { runBackup: typeof runBackup } = { ...defaultDeps, runBackup },
): Promise<BackupRunSummary & { restoreDrill: RestoreDrillOutcome }> {
  const summary = await deps.runBackup(env, logger, now.toISOString());
  const restoreDrill = await runWeeklyRestoreDrill(env, logger, summary, now, deps);
  return { ...summary, restoreDrill };
}

/** Only staging drills: production, and an unset variable, refuse. */
export function isDrillEnvironment(env: Pick<Env, "STRATUM_ENVIRONMENT">): boolean {
  return env.STRATUM_ENVIRONMENT?.trim() === "staging";
}

/**
 * Error text fit to keep and show: no credentials in a URL (userinfo or a
 * query string), and short.
 */
export function safeReason(message: string): string {
  const cleaned = message
    .replace(/(https?:\/\/)[^\s/@]*@/gi, "$1")
    .replace(/(https?:\/\/[^\s?#]*)[?#]\S*/gi, "$1");
  return cleaned.length > MAX_ERROR_CHARS ? `${cleaned.slice(0, MAX_ERROR_CHARS - 1)}…` : cleaned;
}

/**
 * Run the drill after a backup, if this is staging and today is the drill
 * day. Never throws: the backup it follows has already finished, and a drill
 * that fails is reported, not raised.
 */
export async function runWeeklyRestoreDrill(
  env: Env,
  logger: Logger,
  backup: BackupRunSummary,
  now: Date,
  deps: RestoreDrillDeps = defaultDeps,
): Promise<RestoreDrillOutcome> {
  if (!isDrillEnvironment(env)) {
    // Every production backup comes through here, so this stays quiet.
    return { status: "refused", why: "STRATUM_ENVIRONMENT is not staging" };
  }
  if (now.getUTCDay() !== RESTORE_DRILL_WEEKDAY) return { status: "not-drill-day" };

  let pass: RestoreDrillPass;
  try {
    pass = await drill(env, logger, backup, now, deps);
  } catch (error) {
    logger.error("Restore drill failed", error instanceof Error ? error : undefined);
    pass = {
      date: now.toISOString(),
      runTs: backup.skipped ? null : backup.runTs,
      status: "failed",
      reason: "The drill stopped with an unexpected error; see the logs",
      repos: [],
      pinnedMissing: backup.repos.pinnedMissing ?? [],
    };
    pass.alert = await raiseDrillAlert(env, logger, pass);
  }
  const stored = await storePass(env, logger, pass);
  logger.info("Restore drill finished", {
    status: pass.status,
    runTs: pass.runTs,
    repos: pass.repos.length,
    failed: pass.repos.filter((r) => r.outcome === "failed").length,
    ...(pass.fixture !== undefined ? { fixture: pass.fixture.action } : {}),
    ...(pass.reason !== undefined ? { reason: pass.reason } : {}),
  });
  return { status: "ran", pass, stored };
}

/** The fixture, made ready and backed up into the run: the stored summary, and its leg when it can't be drilled. */
interface FixtureStep {
  summary: NonNullable<RestoreDrillPass["fixture"]>;
  /** Set when there is nothing of the fixture to restore: the leg as it stands. */
  leg?: RestoreDrillRepoResult;
}

const FIXTURE_LEG = {
  projectId: RESTORE_DRILL_FIXTURE_ID,
  path: RESTORE_DRILL_FIXTURE_REPO,
  fixture: true as const,
  verificationOk: false,
  refsChecked: 0,
  mismatches: 0,
};

/**
 * Make the fixture ready and back it up into the run, before the plan reads
 * the run. Never throws: a fixture that can't be made ready fails its own leg,
 * not the pinned repos'.
 */
async function prepareFixtureStep(
  env: Env,
  logger: Logger,
  runTs: string,
  deps: RestoreDrillDeps,
): Promise<FixtureStep> {
  const failed = (reason: string): FixtureStep => {
    const safe = safeReason(reason);
    return {
      summary: { repo: RESTORE_DRILL_FIXTURE_REPO, action: "failed", reason: safe },
      leg: { ...FIXTURE_LEG, outcome: "failed", reason: safe },
    };
  };
  let prepared: FixturePreparation;
  try {
    prepared = await deps.prepareFixture(env, logger);
  } catch (error) {
    logger.error(
      "Restore drill: preparing the fixture threw",
      error instanceof Error ? error : undefined,
    );
    return failed("Preparing the fixture repo stopped with an unexpected error");
  }
  if (!prepared.ok) return failed(`The fixture repo could not be made ready: ${prepared.reason}`);
  const summary: FixtureStep["summary"] = {
    repo: RESTORE_DRILL_FIXTURE_REPO,
    action: prepared.action,
    ...(prepared.action === "recreated" ? { reason: safeReason(prepared.reason) } : {}),
  };

  let backedUp: FixtureBackup;
  try {
    backedUp = await deps.backupFixture(env, runTs, prepared.remote, logger);
  } catch (error) {
    logger.error(
      "Restore drill: backing up the fixture threw",
      error instanceof Error ? error : undefined,
    );
    backedUp = { ok: false, reason: "Backing it up stopped with an unexpected error" };
  }
  if (backedUp.ok) return { summary };
  // The fixture is the drill's own evidence, so a backup that skipped it fails
  // the drill like any other failure to back it up.
  const reason = safeReason(
    backedUp.skipped
      ? `The backup skipped the fixture repo: ${backedUp.reason}`
      : `The fixture repo could not be backed up: ${backedUp.reason}`,
  );
  return { summary, leg: { ...FIXTURE_LEG, outcome: "failed", reason } };
}

async function drill(
  env: Env,
  logger: Logger,
  backup: BackupRunSummary,
  now: Date,
  deps: RestoreDrillDeps,
): Promise<RestoreDrillPass> {
  const pinnedMissing = backup.repos.pinnedMissing ?? [];
  const base = { date: now.toISOString(), pinnedMissing };

  if (backup.skipped) {
    const reason =
      backup.skipped === "locked"
        ? "Another backup run held the lock, so today's backup did not run"
        : "The BACKUPS bucket is not configured, so no backup ran";
    logger.warn("Restore drill skipped: no backup run to drill", { reason });
    return { ...base, runTs: null, status: "no-backup", reason, repos: [] };
  }

  const runTs = backup.runTs;
  const pinned = backup.repos.pinned ?? [];

  // Pins set but none resolved: the entries name no project here, or the
  // backup could not list projects. Either way nothing the operator asked to
  // drill was drilled, so the pass fails and alerts, though the fixture is
  // still drilled below.
  let pinsReason: string | undefined;
  if (pinned.length === 0) {
    if (env.BACKUP_PINNED_PROJECTS?.trim()) {
      pinsReason =
        pinnedMissing.length > 0
          ? `No BACKUP_PINNED_PROJECTS entry names a project on this instance: ${pinnedMissing.join(", ")}`
          : "BACKUP_PINNED_PROJECTS is set, but the backup resolved none of its entries to a project";
      logger.warn("Restore drill found none of its pinned projects", {
        reason: pinsReason,
        pinnedMissing,
      });
    } else {
      // A choice the operator has not made yet, not a failure: the fixture
      // alone is drilled.
      logger.info("Restore drill has no pinned project; drilling its fixture repo only");
    }
  }

  // The fixture goes into the run before the plan reads it, so the plan
  // checks its pack like any other.
  const fixture = await prepareFixtureStep(env, logger, runTs, deps);

  const plan = await deps.planRestore(env, runTs, logger);
  const legs = new Map(plan.success ? plan.data.repos.map((leg) => [leg.projectId, leg]) : []);
  const failedIds = new Set(backup.repos.failed.map((f) => f.projectId));
  const skippedReasons = new Map(backup.repos.skipped.map((s) => [s.projectId, s.reason]));

  /** Restore one repo the run holds, once the plan says it can be. */
  const drillLeg = async (
    projectId: string,
    path: string,
    extra: { fixture?: true },
  ): Promise<RestoreDrillRepoResult> => {
    const result = {
      projectId,
      path,
      ...extra,
      verificationOk: false,
      refsChecked: 0,
      mismatches: 0,
    };
    if (!plan.success) {
      return {
        ...result,
        outcome: "failed",
        reason: safeReason(`The restore plan could not be read: ${plan.error.message}`),
      };
    }
    const leg = legs.get(projectId);
    if (!leg?.ok) {
      return {
        ...result,
        outcome: "failed",
        reason: safeReason(
          leg?.error
            ? `The restore plan rejected it: ${leg.error}`
            : "The run holds no pack for it",
        ),
      };
    }
    return { ...(await drillRepo(env, logger, runTs, projectId, path, deps)), ...extra };
  };

  const repos: RestoreDrillRepoResult[] = [];
  for (const { projectId, path } of pinned) {
    const result = { projectId, path, verificationOk: false, refsChecked: 0, mismatches: 0 };
    const skipped = skippedReasons.get(projectId);
    if (skipped !== undefined) {
      repos.push({ ...result, outcome: "skipped", reason: `The backup skipped it: ${skipped}` });
      continue;
    }
    if (failedIds.has(projectId)) {
      repos.push({ ...result, outcome: "failed", reason: "The backup could not snapshot it" });
      continue;
    }
    repos.push(await drillLeg(projectId, path, {}));
  }
  repos.push(
    fixture.leg ??
      (await drillLeg(RESTORE_DRILL_FIXTURE_ID, RESTORE_DRILL_FIXTURE_REPO, { fixture: true })),
  );

  // A pinned entry that names no project was not drilled, so a pass that
  // verified the others still fails: the pins on file are not what was proved.
  const missingReason =
    pinsReason ??
    (pinnedMissing.length > 0
      ? `Pinned entries that name no project, so were not drilled: ${pinnedMissing.join(", ")}`
      : undefined);
  const failed = repos.some((r) => r.outcome === "failed") || missingReason !== undefined;
  const verified = repos.some((r) => r.outcome === "verified");
  const reason =
    missingReason ??
    (failed || verified ? undefined : "The backup skipped every repo there was to drill");
  const pass: RestoreDrillPass = {
    ...base,
    runTs,
    status: failed ? "failed" : verified ? "passed" : "nothing-to-drill",
    ...(reason !== undefined ? { reason } : {}),
    ...(plan.success ? { planRestorable: plan.data.restorable } : {}),
    repos,
    fixture: fixture.summary,
  };

  if (pass.status === "failed") {
    pass.alert = await raiseDrillAlert(env, logger, pass);
  } else if (pass.status === "passed") {
    pass.alert = await closeDrillAlert(env, logger);
  }
  return pass;
}

async function drillRepo(
  env: Env,
  logger: Logger,
  runTs: string,
  projectId: string,
  path: string,
  deps: RestoreDrillDeps,
): Promise<RestoreDrillRepoResult> {
  const base = { projectId, path, verificationOk: false, refsChecked: 0, mismatches: 0 };
  let restored: Result<RepoRestoreResult, AppError>;
  try {
    restored = await deps.applyRepoRestore(env, runTs, projectId, { drill: true }, logger);
  } catch (error) {
    logger.error("Restore drill: the restore threw", error instanceof Error ? error : undefined, {
      projectId,
    });
    return { ...base, outcome: "failed", reason: "The restore stopped with an unexpected error" };
  }
  if (!restored.success) {
    return {
      ...base,
      outcome: "failed",
      reason: safeReason(`The restore failed: ${restored.error.message}`),
    };
  }

  const { verification, scratchDeleted, repoName } = restored.data;
  const leftBehind = scratchDeleted === false;
  const reasons: string[] = [];
  if (!verification.ok) {
    reasons.push(
      verification.error
        ? `The refs could not be verified: ${verification.error}`
        : `${verification.mismatches.length} of ${verification.checked} refs did not match the manifest`,
    );
  }
  if (leftBehind) reasons.push("The scratch repo could not be deleted");
  return {
    projectId,
    path,
    outcome: verification.ok && !leftBehind ? "verified" : "failed",
    verificationOk: verification.ok,
    refsChecked: verification.checked,
    mismatches: verification.mismatches.length,
    ...(scratchDeleted !== undefined ? { scratchDeleted } : {}),
    ...(leftBehind && repoName !== undefined ? { scratchRepo: repoName } : {}),
    ...(reasons.length > 0 ? { reason: safeReason(reasons.join(". ")) } : {}),
  };
}

function alertBody(pass: RestoreDrillPass): string {
  const lines = [
    `The weekly restore drill on staging failed for backup run \`${pass.runTs ?? "none"}\`.`,
    "",
  ];
  if (pass.reason) lines.push(pass.reason, "");
  for (const repo of pass.repos.filter((r) => r.outcome === "failed")) {
    const what = repo.fixture ? "the drill's own fixture repo" : `\`${repo.projectId}\``;
    lines.push(`- **${repo.path}** (${what}): ${repo.reason ?? "failed"}`);
    if (repo.scratchRepo) {
      lines.push(`  Delete the scratch repo \`${repo.scratchRepo}\` from Artifacts by hand.`);
    }
  }
  lines.push(
    "",
    "The latest results are at `GET /api/admin/restore/drill`. See the restore drill in docs/runbooks/backup-restore.md. This issue closes when a later drill passes.",
  );
  return lines.join("\n");
}

async function raiseDrillAlert(
  env: Env,
  logger: Logger,
  pass: RestoreDrillPass,
): Promise<OpsAlertOutcome["status"]> {
  try {
    const raised = await raiseOpsAlert(env, logger, {
      title: RESTORE_DRILL_ALERT_TITLE,
      body: alertBody(pass),
    });
    return raised.status;
  } catch (error) {
    logger.error(
      "Restore drill could not raise its alert",
      error instanceof Error ? error : undefined,
    );
    return "failed";
  }
}

async function closeDrillAlert(env: Env, logger: Logger): Promise<OpsAlertOutcome["status"]> {
  try {
    const resolved = await resolveOpsAlert(env, logger, RESTORE_DRILL_ALERT_TITLE);
    return resolved.status;
  } catch (error) {
    logger.error(
      "Restore drill could not close its alert",
      error instanceof Error ? error : undefined,
    );
    return "failed";
  }
}

/** The kept passes, newest first; empty when none is stored or it can't be read. */
export async function readDrillPasses(
  kv: KVNamespace | undefined,
  logger: Logger,
): Promise<RestoreDrillPass[]> {
  if (!kv) return [];
  try {
    const raw = await kv.get(RESTORE_DRILL_KV_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as RestoreDrillPass[]) : [];
  } catch (error) {
    logger.warn("Could not read the restore drill results", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

async function storePass(env: Env, logger: Logger, pass: RestoreDrillPass): Promise<boolean> {
  if (!env.STATE) {
    logger.warn("Restore drill result not stored: no STATE namespace");
    return false;
  }
  try {
    const kept = await readDrillPasses(env.STATE, logger);
    const passes = [pass, ...kept].slice(0, RESTORE_DRILL_HISTORY);
    await env.STATE.put(RESTORE_DRILL_KV_KEY, JSON.stringify(passes));
    return true;
  } catch (error) {
    logger.error(
      "Could not store the restore drill result",
      error instanceof Error ? error : undefined,
    );
    return false;
  }
}
