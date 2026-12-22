/**
 * Check runs (#414, ADR 011, migration 074): storage.
 *
 * A check run is one attempt at one named check on one revision of one change.
 * The invariants the rest of the feature leans on are enforced HERE, in the
 * SQL, rather than by callers remembering them:
 *
 * - Rows are created only by {@link createCheckRuns}, from names the caller
 *   took out of the project's base policy. Nothing a runner sends reaches an
 *   INSERT, so a runner cannot bring a check into existence.
 * - {@link applyCheckReport} is one conditional UPDATE. It can only move a row
 *   that is still `queued` or `running`, still the newest attempt for its
 *   name, still inside its deadline, and only with a sequence number above the
 *   last one applied. Two reports racing each other cannot both win, and a
 *   terminal state is never left.
 * - "Latest" always means the highest `attempt` for (change, revision, name).
 *   {@link latestChecksForRevision} is what the merge gate reads.
 */
import { newId } from "../utils/ids";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";

export type CheckStatus = "queued" | "running" | "passed" | "failed" | "errored";

/** Where a check's result comes from, when not from a signed callback. */
export type CheckSource = "github_actions";

/** States a check never leaves. */
export const TERMINAL_CHECK_STATUSES: readonly CheckStatus[] = ["passed", "failed", "errored"];

/** What a runner may report. `queued` is where Stratum puts a check, not a report. */
export const REPORTABLE_CHECK_STATUSES = ["running", "passed", "failed", "errored"] as const;
export type ReportableCheckStatus = (typeof REPORTABLE_CHECK_STATUSES)[number];

/** Whether a check in this status has finished and can no longer change. */
export function isTerminalCheckStatus(status: CheckStatus): boolean {
  return TERMINAL_CHECK_STATUSES.includes(status);
}

/** Summaries Stratum writes itself when it ends a check the runner did not. */
export const CHECK_SUMMARY_DEADLINE = "The runner did not report a result before the deadline.";
export const CHECK_SUMMARY_SUPERSEDED = "Superseded by a newer run of this check.";

/** A check run as stored, including the fields no API response carries. */
export interface CheckRun {
  /** `chk_` + 128 random bits. Also the callback address. */
  id: string;
  changeId: string;
  projectId: string;
  /** The evaluated head sha this run was dispatched for. */
  revision: string;
  /** The base the dispatched diff was built against. */
  baseSha?: string;
  name: string;
  /** 1-based, per (change, revision, name). */
  attempt: number;
  status: CheckStatus;
  detailsUrl?: string;
  summary?: string;
  /** Name of the project secret callbacks are verified against. Never a key. */
  secretRef: string;
  /**
   * Set only on a run dispatched to the instance's CI executor (#415): the
   * digest of the `.stratum/ci.yaml` it was dispatched under. Its presence is
   * what marks a first-party run — the callback is then verified against the
   * executor's secret and `secretRef` is only a label.
   */
  ciConfigDigest?: string;
  /**
   * `github_actions` on a run filled from GitHub (SI-301, migration 115). Such
   * a run has no callback: only Stratum's own read of GitHub moves it.
   */
  source?: CheckSource;
  /** The GitHub check run (an Actions job) whose result this run holds. */
  githubCheckRunId?: number;
  /** The workflow file that job ran from. */
  githubWorkflowPath?: string;
  lastSequence: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  deadlineAt: string;
}

/** The shape every API response, MCP tool and page uses for a check run. */
export interface CheckRunView {
  id: string;
  changeId: string;
  revision: string;
  baseSha?: string;
  name: string;
  attempt: number;
  status: CheckStatus;
  summary?: string;
  detailsUrl?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  deadlineAt: string;
}

/**
 * Drop the fields that are plumbing rather than state: which secret verifies
 * the callback, the sequence cursor, the project id.
 */
export function toCheckRunView(check: CheckRun): CheckRunView {
  return {
    id: check.id,
    changeId: check.changeId,
    revision: check.revision,
    ...(check.baseSha !== undefined ? { baseSha: check.baseSha } : {}),
    name: check.name,
    attempt: check.attempt,
    status: check.status,
    ...(check.summary !== undefined ? { summary: check.summary } : {}),
    ...(check.detailsUrl !== undefined ? { detailsUrl: check.detailsUrl } : {}),
    createdAt: check.createdAt,
    ...(check.startedAt !== undefined ? { startedAt: check.startedAt } : {}),
    ...(check.completedAt !== undefined ? { completedAt: check.completedAt } : {}),
    deadlineAt: check.deadlineAt,
  };
}

interface CheckRow {
  id: string;
  change_id: string;
  project_id: string;
  revision: string;
  base_sha: string | null;
  name: string;
  attempt: number;
  status: CheckStatus;
  details_url: string | null;
  summary: string | null;
  secret_ref: string;
  ci_config_digest: string | null;
  /** Migration 115; optional so an older row or fixture still maps. */
  source?: string | null;
  github_check_run_id?: number | null;
  github_workflow_path?: string | null;
  last_sequence: number;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
  deadline_at: string;
}

/** Maps a `checks` row to the public `CheckRun`, omitting unset nullable columns. */
function rowToCheck(row: CheckRow): CheckRun {
  return {
    id: row.id,
    changeId: row.change_id,
    projectId: row.project_id,
    revision: row.revision,
    ...(row.base_sha !== null ? { baseSha: row.base_sha } : {}),
    name: row.name,
    attempt: row.attempt,
    status: row.status,
    ...(row.details_url !== null ? { detailsUrl: row.details_url } : {}),
    ...(row.summary !== null ? { summary: row.summary } : {}),
    secretRef: row.secret_ref,
    // `!= null` rather than `!== null`: a row read before migration 077 has no
    // such column at all, and must read as a project check.
    ...(row.ci_config_digest != null ? { ciConfigDigest: row.ci_config_digest } : {}),
    ...(row.source === "github_actions" ? { source: "github_actions" as const } : {}),
    ...(row.github_check_run_id != null ? { githubCheckRunId: row.github_check_run_id } : {}),
    ...(row.github_workflow_path != null ? { githubWorkflowPath: row.github_workflow_path } : {}),
    lastSequence: row.last_sequence,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.started_at !== null ? { startedAt: row.started_at } : {}),
    ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
    deadlineAt: row.deadline_at,
  };
}

/** Normalizes a thrown value so the logger always receives an `Error`. */
function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

const PENDING = "status IN ('queued', 'running')";

/**
 * This row is the newest attempt of its (change, revision, name). Written as a
 * correlated NOT EXISTS so it can guard an UPDATE as well as filter a SELECT.
 */
const IS_LATEST_ATTEMPT = `NOT EXISTS (
  SELECT 1 FROM checks newer
  WHERE newer.change_id = checks.change_id
    AND newer.revision = checks.revision
    AND newer.name = checks.name
    AND newer.attempt > checks.attempt
)`;

/**
 * Create one `queued` run per name, as the next attempt for that name on this
 * revision, and end whatever earlier runs they replace.
 *
 * One D1 batch, so a dispatch never leaves a superseded run pending beside its
 * replacement. The attempt number is computed inside the INSERT; two
 * dispatches racing for the same revision cannot both take the same one — the
 * unique index refuses the second, and that batch fails as a whole.
 *
 * @param args.supersede - `"all"` ends every pending run of the change (a new
 *   evaluation replaces the whole set, including runs for an older revision
 *   and for names the policy no longer declares); `"same-names"` ends only
 *   pending runs of the names being created (a re-run of one check).
 */
export async function createCheckRuns(
  db: D1Database,
  logger: Logger,
  args: {
    changeId: string;
    projectId: string;
    revision: string;
    baseSha?: string;
    names: string[];
    secretRef: string;
    /** Marks the runs as the CI executor's. See {@link CheckRun.ciConfigDigest}. */
    ciConfigDigest?: string;
    /**
     * The container size a first-party CI job asked for, for its spend
     * (SI-118). Absent when it asked for none: the executor's default.
     */
    ciInstance?: string;
    /**
     * Create a first-party CI job's runs waiting for the monthly caps to
     * admit them (SI-206): they count toward no cap until {@link admitCiJob}
     * lets them through. Leave unset when no cap applies.
     */
    awaitAdmission?: boolean;
    /** Marks the runs as filled from GitHub (SI-301). See {@link CheckRun.source}. */
    source?: CheckSource;
    deadlineAt: string;
    supersede: "all" | "same-names";
    /**
     * The evaluation run whose verdict pinned `revision`. When given, nothing
     * is ended or created unless the change still names that run and that
     * revision, checked inside the batch: a run superseded while it dispatched
     * must not end the pending runs of the verdict that replaced it, nor add
     * its own beside them. An empty result then means "superseded".
     */
    forRun?: string;
    now?: string;
  },
): Promise<Result<CheckRun[], Error>> {
  const { changeId, projectId, revision, names, secretRef, deadlineAt } = args;
  if (names.length === 0) return ok([]);
  const now = args.now ?? new Date().toISOString();

  // Every statement carries the same guard, so the batch is all or nothing.
  const onRun =
    args.forRun !== undefined
      ? {
          sql: " AND EXISTS (SELECT 1 FROM changes WHERE id = ? AND eval_run_id = ? AND evaluated_sha = ?)",
          bindings: [changeId, args.forRun, revision],
        }
      : { sql: "", bindings: [] };

  try {
    const supersede =
      args.supersede === "all"
        ? db
            .prepare(
              `UPDATE checks SET status = 'errored', summary = ?, completed_at = ?, updated_at = ?
               WHERE change_id = ? AND ${PENDING}${onRun.sql}`,
            )
            .bind(CHECK_SUMMARY_SUPERSEDED, now, now, changeId, ...onRun.bindings)
        : db
            .prepare(
              `UPDATE checks SET status = 'errored', summary = ?, completed_at = ?, updated_at = ?
               WHERE change_id = ? AND ${PENDING} AND name IN (${names.map(() => "?").join(", ")})${onRun.sql}`,
            )
            .bind(CHECK_SUMMARY_SUPERSEDED, now, now, changeId, ...names, ...onRun.bindings);

    // The attempt is an aggregate, which yields a row even when no earlier
    // attempt exists, so the run guard filters the aggregate's row, not the
    // rows it reads.
    const nextAttempt = `SELECT ?, ?, ?, ?, ?, ?, COALESCE(MAX(attempt), 0) + 1, 'queued', ?, ?, ?, ?, ?, 0, ?, ?, ?
       FROM checks WHERE change_id = ? AND revision = ? AND name = ?`;
    const insert = db.prepare(
      `INSERT INTO checks (
         id, change_id, project_id, revision, base_sha, name, attempt, status,
         secret_ref, ci_config_digest, ci_instance, ci_admission_pending, source, last_sequence,
         created_at, updated_at, deadline_at
       )
       ${onRun.sql === "" ? nextAttempt : `SELECT * FROM (${nextAttempt}) WHERE 1${onRun.sql}`}
       RETURNING *`,
    );
    const results = await db.batch<CheckRow>([
      supersede,
      ...names.map((name) =>
        insert.bind(
          newId("chk"),
          changeId,
          projectId,
          revision,
          args.baseSha ?? null,
          name,
          secretRef,
          args.ciConfigDigest ?? null,
          args.ciInstance ?? null,
          args.awaitAdmission === true ? 1 : null,
          args.source ?? null,
          now,
          now,
          deadlineAt,
          changeId,
          revision,
          name,
          ...onRun.bindings,
        ),
      ),
    ]);
    const created = results.slice(1).flatMap((result) => result.results.map(rowToCheck));
    if (created.length === 0) {
      logger.info("Check runs not created: the change moved on to another evaluation", {
        changeId,
        revision,
        forRun: args.forRun,
      });
      return ok([]);
    }
    logger.info("Check runs created", { changeId, revision, count: created.length });
    return ok(created);
  } catch (error) {
    logger.error("Failed to create check runs", toError(error), { changeId, revision });
    return err(toError(error));
  }
}

/** One check run by id, with whether a newer attempt has replaced it. */
export async function getCheckRun(
  db: D1Database,
  logger: Logger,
  id: string,
): Promise<Result<{ check: CheckRun; superseded: boolean } | null, Error>> {
  try {
    const row = await db
      .prepare(
        `SELECT checks.*, CASE WHEN ${IS_LATEST_ATTEMPT} THEN 0 ELSE 1 END AS superseded
         FROM checks WHERE id = ?`,
      )
      .bind(id)
      .first<CheckRow & { superseded: number }>();
    if (!row) return ok(null);
    return ok({ check: rowToCheck(row), superseded: row.superseded === 1 });
  } catch (error) {
    logger.error("Failed to read check run", toError(error), { checkId: id });
    return err(toError(error));
  }
}

/** Every run recorded for a change, oldest first: all revisions, all attempts. */
export async function listChecksForChange(
  db: D1Database,
  logger: Logger,
  changeId: string,
): Promise<Result<CheckRun[], Error>> {
  try {
    const rows = await db
      .prepare(
        "SELECT * FROM checks WHERE change_id = ? ORDER BY created_at ASC, name ASC, attempt ASC",
      )
      .bind(changeId)
      .all<CheckRow>();
    return ok(rows.results.map(rowToCheck));
  } catch (error) {
    logger.error("Failed to list check runs", toError(error), { changeId });
    return err(toError(error));
  }
}

/** One project's first-party CI minutes this month, in {@link ciMinutesUsedSince}'s terms. */
export interface CiMinutesUsage {
  /** Step time already spent: finished steps, and running ones up to now. */
  used: number;
  /** What jobs still queued or running may yet spend, at their own time limits. */
  reserved: number;
}

/** A SQL fragment and the values its `?` placeholders take, in order. */
interface Sql {
  sql: string;
  binds: unknown[];
}

/**
 * A first-party CI run that counts toward the monthly caps (SI-118): one the
 * caps admitted, or one sent while no cap applied, or from before SI-206. A
 * job waiting to be admitted counts for nothing, so two jobs decided at once
 * never each hold room against the other (see {@link admitCiJob}).
 */
const COUNTED_CI_RUN = "ci_config_digest IS NOT NULL AND ci_admission_pending IS NULL";

/** Which runs a count covers. */
interface CiCountScope {
  /** ISO instant the count is taken at. */
  now: string;
  /** ISO instant the month started: steps started before it are not counted. */
  since: string;
  /** `deadlineAllowanceMs` in days. */
  allowanceDays: number;
  /** One project, or every project when absent. */
  projectId?: string;
  /** The job being decided, left out of what is held. */
  exclude?: { changeId: string; revision: string; createdAt: string };
}

/** Prices a run by its container size, for the instance's spend cap. */
export interface CiPriceTable {
  /** The size a run that recorded none ran on. */
  defaultInstance: string;
  /** US dollars per minute by size. */
  usdPerMinute: Readonly<Record<string, number>>;
  /** The price of a size the table does not know. */
  unknownUsdPerMinute: number;
}

/** `CASE <size> WHEN size THEN price ... ELSE fallback END` for `prices`. */
function priceCase(size: Sql, prices: CiPriceTable): Sql {
  const sizes = Object.entries(prices.usdPerMinute);
  return {
    sql: `(CASE ${size.sql} ${sizes.map(() => "WHEN ? THEN ?").join(" ")} ELSE ? END)`,
    binds: [...size.binds, ...sizes.flat(), prices.unknownUsdPerMinute],
  };
}

/**
 * Step time spent since the month began, in days, per counted run: a running
 * step up to `now`. Counted by when a step started, so a step that crosses
 * into a new month counts in the month it started. Weighted by `weight` (a
 * price) when given.
 */
function usedDaysSql(scope: CiCountScope, weight?: Sql): Sql {
  const project = scope.projectId !== undefined ? " AND project_id = ?" : "";
  return {
    sql: `(SELECT COALESCE(SUM(MAX(0,
             julianday(COALESCE(completed_at, ?)) - julianday(started_at)
           )${weight !== undefined ? ` * ${weight.sql}` : ""}), 0)
           FROM checks
           WHERE ${COUNTED_CI_RUN}${project}
             AND started_at IS NOT NULL AND started_at >= ?)`,
    binds: [
      scope.now,
      ...(weight?.binds ?? []),
      ...(scope.projectId !== undefined ? [scope.projectId] : []),
      scope.since,
    ],
  };
}

/**
 * One row per counted job that still holds time, with what it holds in days
 * (`remaining`) and its container size (`instance`). A job is the runs one
 * dispatch created: same change, revision and creation time. Its limit is
 * its checks' deadline less the allowance `ciCheckDeadline` adds.
 *
 * - A job still queued or running holds its limit less what it has run so
 *   far, measured from its first step's start, finished steps included.
 * - A job superseded after it started (SI-206) holds its limit less what it
 *   ran up to being superseded, until its deadline. The executor is asked to
 *   cancel it, but nothing tells this Worker the cancel reached it, so its
 *   container may run on until its own time limit.
 */
function heldJobsSql(scope: CiCountScope, defaultInstance: string): Sql {
  const project = scope.projectId !== undefined ? " AND project_id = ?" : "";
  const exclude =
    scope.exclude !== undefined
      ? " AND NOT (change_id = ? AND revision = ? AND created_at = ?)"
      : "";
  return {
    sql: `SELECT COALESCE(MAX(ci_instance), ?) AS instance,
             MAX(0,
               julianday(MAX(deadline_at)) - julianday(created_at) - ?
               - CASE WHEN MIN(started_at) IS NULL THEN 0
                      WHEN SUM(${PENDING}) > 0 THEN julianday(?) - julianday(MIN(started_at))
                      ELSE julianday(MAX(completed_at)) - julianday(MIN(started_at)) END
             ) AS remaining
           FROM checks
           WHERE ${COUNTED_CI_RUN}${project}
             AND deadline_at > ?${exclude}
           GROUP BY change_id, revision, created_at
           HAVING SUM(${PENDING}) > 0
             OR (MIN(started_at) IS NOT NULL AND SUM(summary IS ?) > 0)`,
    binds: [
      defaultInstance,
      scope.allowanceDays,
      scope.now,
      ...(scope.projectId !== undefined ? [scope.projectId] : []),
      scope.now,
      ...(scope.exclude !== undefined
        ? [scope.exclude.changeId, scope.exclude.revision, scope.exclude.createdAt]
        : []),
      CHECK_SUMMARY_SUPERSEDED,
    ],
  };
}

/** One project's used and held minutes, as one SELECT. */
function projectMinutesSql(scope: CiCountScope): { used: Sql; held: Sql } {
  const used = usedDaysSql(scope);
  const held = heldJobsSql(scope, "");
  return {
    used: { sql: `(${used.sql} * 1440)`, binds: used.binds },
    held: {
      sql: `((SELECT COALESCE(SUM(remaining), 0) FROM (${held.sql})) * 1440)`,
      binds: held.binds,
    },
  };
}

/** Every project's used and held spend in US dollars, priced by container size. */
function instanceSpendSql(scope: CiCountScope, prices: CiPriceTable): Sql {
  const size = { sql: "COALESCE(ci_instance, ?)", binds: [prices.defaultInstance] };
  const used = usedDaysSql(scope, priceCase(size, prices));
  const held = heldJobsSql(scope, prices.defaultInstance);
  const heldPrice = priceCase({ sql: "instance", binds: [] }, prices);
  return {
    sql: `((${used.sql} + (SELECT COALESCE(SUM(remaining * ${heldPrice.sql}), 0) FROM (${held.sql}))) * 1440)`,
    binds: [...used.binds, ...heldPrice.binds, ...held.binds],
  };
}

/**
 * Minutes of first-party CI one project has used since `since` (SI-118), and
 * the minutes its unfinished jobs hold (SI-118 review).
 *
 * `used` is the sum of its counted first-party check runs' step times, a
 * running step counted up to `now`. Steps of one job run one after another in
 * one container, so this is the container's time less its start-up and
 * checkout. `reserved` is what its jobs still hold, as {@link heldJobsSql}
 * describes, so jobs sent close together cannot all pass a limit that only
 * finished work would show. A job waiting to be admitted counts for neither.
 *
 * `exclude` is the job being decided on, whose own runs already exist when
 * the limit is checked: that one dispatch only, so an earlier job for the same
 * change and revision still counts. Without it (the settings page), every
 * unfinished job counts.
 */
export async function ciMinutesUsedSince(
  db: D1Database,
  logger: Logger,
  projectId: string,
  since: Date,
  now: Date,
  options: {
    exclude?: { changeId: string; revision: string; createdAt: string };
    deadlineAllowanceMs: number;
  },
): Promise<Result<CiMinutesUsage, Error>> {
  const { used, held } = projectMinutesSql({
    now: now.toISOString(),
    since: since.toISOString(),
    allowanceDays: options.deadlineAllowanceMs / 86_400_000,
    projectId,
    ...(options.exclude !== undefined ? { exclude: options.exclude } : {}),
  });
  try {
    const row = await db
      .prepare(`SELECT ${used.sql} AS used, ${held.sql} AS reserved`)
      .bind(...used.binds, ...held.binds)
      .first<{ used: number; reserved: number }>();
    return ok({ used: row?.used ?? 0, reserved: row?.reserved ?? 0 });
  } catch (error) {
    logger.error("Failed to count first-party CI minutes", toError(error), { projectId });
    return err(toError(error));
  }
}

/**
 * Whether a first-party CI run created since `since` was failed with a
 * summary that starts with `summaryLead`: how the instance's spend cap tells
 * the month's first refusal (which raises an operational alert) from the
 * ones after it (SI-118 part 3).
 */
export async function ciRunFailedWithSince(
  db: D1Database,
  logger: Logger,
  since: Date,
  summaryLead: string,
): Promise<Result<boolean, Error>> {
  try {
    const row = await db
      .prepare(
        `SELECT 1 AS found FROM checks
         WHERE status = 'errored' AND ci_config_digest IS NOT NULL
           AND created_at >= ? AND substr(summary, 1, ?) = ?
         LIMIT 1`,
      )
      .bind(since.toISOString(), summaryLead.length, summaryLead)
      .first<{ found: number }>();
    return ok(row !== null);
  } catch (error) {
    logger.error("Failed to look for an earlier CI refusal", toError(error));
    return err(toError(error));
  }
}

/** First-party CI minutes on one container size, in {@link ciMinutesByInstanceSince}'s terms. */
export interface CiInstanceMinutes extends CiMinutesUsage {
  /** The size the jobs asked for, or `defaultInstance` where they asked for none. */
  instance: string;
}

/**
 * Every project's first-party CI minutes since `since`, by container size,
 * for the instance's spend cap (SI-118 part 3). `used` and `reserved` mean
 * what they do in {@link ciMinutesUsedSince}, and `exclude` is the job being
 * decided on, as there. A run that recorded no size is counted under
 * `defaultInstance`.
 */
export async function ciMinutesByInstanceSince(
  db: D1Database,
  logger: Logger,
  since: Date,
  now: Date,
  options: {
    exclude?: { changeId: string; revision: string; createdAt: string };
    deadlineAllowanceMs: number;
    defaultInstance: string;
  },
): Promise<Result<CiInstanceMinutes[], Error>> {
  const { defaultInstance } = options;
  const scope: CiCountScope = {
    now: now.toISOString(),
    since: since.toISOString(),
    allowanceDays: options.deadlineAllowanceMs / 86_400_000,
    ...(options.exclude !== undefined ? { exclude: options.exclude } : {}),
  };
  const held = heldJobsSql(scope, defaultInstance);
  try {
    const [used, reserved] = await db.batch<{ instance: string; minutes: number }>([
      db
        .prepare(
          `SELECT COALESCE(ci_instance, ?) AS instance,
             SUM(MAX(0, julianday(COALESCE(completed_at, ?)) - julianday(started_at))) * 1440 AS minutes
           FROM checks
           WHERE ${COUNTED_CI_RUN}
             AND started_at IS NOT NULL AND started_at >= ?
           GROUP BY COALESCE(ci_instance, ?)`,
        )
        .bind(defaultInstance, scope.now, scope.since, defaultInstance),
      db
        .prepare(
          `SELECT instance, SUM(remaining) * 1440 AS minutes FROM (${held.sql}) GROUP BY instance`,
        )
        .bind(...held.binds),
    ]);
    const byInstance = new Map<string, CiInstanceMinutes>();
    const entry = (instance: string): CiInstanceMinutes => {
      let found = byInstance.get(instance);
      if (found === undefined) {
        found = { instance, used: 0, reserved: 0 };
        byInstance.set(instance, found);
      }
      return found;
    };
    for (const row of used?.results ?? []) entry(row.instance).used += row.minutes ?? 0;
    for (const row of reserved?.results ?? []) entry(row.instance).reserved += row.minutes ?? 0;
    return ok([...byInstance.values()]);
  } catch (error) {
    logger.error("Failed to count first-party CI minutes by instance", toError(error));
    return err(toError(error));
  }
}

/**
 * Admit a first-party CI job that was created waiting (SI-206): clear its
 * runs' `ci_admission_pending` only if, counting admitted jobs alone, the
 * project is still under `minutesLimit` and the instance under `spendLimit`.
 * Pass only the caps that apply. True when the job was admitted: all of its
 * runs at once, and only while every one is still queued and waiting.
 *
 * One conditional UPDATE, so the counts and the admission are one step. D1
 * runs one statement at a time, so of two jobs decided at the same moment,
 * the second is judged with the first already admitted and holding its time:
 * no more get through together than would one after the other. The counts are
 * the ones {@link ciMinutesUsedSince} and {@link ciMinutesByInstanceSince}
 * read, so a job they found room for is refused here only if another job was
 * admitted in between.
 */
export async function admitCiJob(
  db: D1Database,
  logger: Logger,
  args: {
    runIds: string[];
    projectId: string;
    since: Date;
    now: Date;
    deadlineAllowanceMs: number;
    minutesLimit?: number;
    spendLimit?: { usd: number; prices: CiPriceTable };
  },
): Promise<Result<boolean, Error>> {
  if (args.runIds.length === 0) return ok(false);
  const scope: CiCountScope = {
    now: args.now.toISOString(),
    since: args.since.toISOString(),
    allowanceDays: args.deadlineAllowanceMs / 86_400_000,
  };
  const conditions: Sql[] = [];
  if (args.minutesLimit !== undefined) {
    const { used, held } = projectMinutesSql({ ...scope, projectId: args.projectId });
    conditions.push({
      sql: `(${used.sql} + ${held.sql}) < ?`,
      binds: [...used.binds, ...held.binds, args.minutesLimit],
    });
  }
  if (args.spendLimit !== undefined) {
    const spend = instanceSpendSql(scope, args.spendLimit.prices);
    conditions.push({ sql: `${spend.sql} < ?`, binds: [...spend.binds, args.spendLimit.usd] });
  }
  // All or nothing: every run of the job must still be queued and waiting.
  // A run superseded in between ends the job's admission, since a newer
  // dispatch has taken over and sending the rest would run a partial job.
  const ids = args.runIds.map(() => "?").join(", ");
  conditions.unshift({
    sql: `(SELECT COUNT(*) FROM checks
            WHERE id IN (${ids}) AND ci_admission_pending = 1 AND status = 'queued') = ?`,
    binds: [...args.runIds, args.runIds.length],
  });
  try {
    const result = await db
      .prepare(
        `UPDATE checks SET ci_admission_pending = NULL, updated_at = ?
         WHERE id IN (${ids})
           ${conditions.map((c) => `AND ${c.sql}`).join("\n           ")}`,
      )
      .bind(scope.now, ...args.runIds, ...conditions.flatMap((c) => c.binds))
      .run();
    return ok((result.meta.changes ?? 0) > 0);
  } catch (error) {
    logger.error("Failed to admit a first-party CI job", toError(error), {
      projectId: args.projectId,
    });
    return err(toError(error));
  }
}

/**
 * Whether first-party CI has ever been dispatched for this change's project
 * (#415) — or, for a change that predates project ids, for the change itself.
 *
 * The merge gate asks this only when the base branch could not be read, where
 * "the project has no `.stratum/ci.yaml`" and "the file is out of reach" look
 * the same. A project that has run CI before is not one to wave through on the
 * strength of a failed read; a project that never has is unaffected.
 */
export async function projectHasCiRuns(
  db: D1Database,
  logger: Logger,
  change: { id: string; projectId?: string },
): Promise<Result<boolean, Error>> {
  try {
    const row = await db
      .prepare(
        `SELECT 1 AS found FROM checks
         WHERE ci_config_digest IS NOT NULL AND (project_id = ? OR change_id = ?)
         LIMIT 1`,
      )
      .bind(change.projectId ?? "", change.id)
      .first<{ found: number }>();
    return ok(row !== null);
  } catch (error) {
    logger.error("Failed to look for first-party check runs", toError(error), {
      changeId: change.id,
    });
    return err(toError(error));
  }
}

/**
 * The newest attempt of each check name on one revision of a change — what
 * the merge gate and the change page read. A run for any other revision is
 * simply not in the answer, which is how a new revision invalidates the old
 * one's checks without anything having to delete or rewrite them.
 */
export async function latestChecksForRevision(
  db: D1Database,
  logger: Logger,
  changeId: string,
  revision: string,
): Promise<Result<CheckRun[], Error>> {
  try {
    const rows = await db
      .prepare(
        `SELECT * FROM checks
         WHERE change_id = ? AND revision = ? AND ${IS_LATEST_ATTEMPT}
         ORDER BY name ASC`,
      )
      .bind(changeId, revision)
      .all<CheckRow>();
    return ok(rows.results.map(rowToCheck));
  } catch (error) {
    logger.error("Failed to read latest check runs", toError(error), { changeId, revision });
    return err(toError(error));
  }
}

/**
 * Apply a runner's report, if it is still allowed to land.
 *
 * `applied: false` means the guarded UPDATE matched nothing — the run is
 * terminal, superseded, past its deadline, or already at or beyond this
 * sequence. The caller re-reads to say which; this function only guarantees
 * that none of those cases can write.
 *
 * `summary` and `detailsUrl` are kept when a report omits them, so a terminal
 * report carrying only a status does not erase the link a `running` one set.
 */
export async function applyCheckReport(
  db: D1Database,
  logger: Logger,
  args: {
    id: string;
    status: ReportableCheckStatus;
    sequence: number;
    summary?: string;
    detailsUrl?: string;
    now?: string;
  },
): Promise<Result<{ applied: true; check: CheckRun } | { applied: false }, Error>> {
  const now = args.now ?? new Date().toISOString();
  const terminal = args.status !== "running";
  try {
    const row = await db
      .prepare(
        `UPDATE checks SET
           status = ?,
           summary = COALESCE(?, summary),
           details_url = COALESCE(?, details_url),
           last_sequence = ?,
           updated_at = ?,
           started_at = COALESCE(started_at, ?),
           completed_at = ?
         WHERE id = ? AND ${PENDING} AND last_sequence < ? AND deadline_at > ?
           AND ${IS_LATEST_ATTEMPT}
         RETURNING *`,
      )
      .bind(
        args.status,
        args.summary ?? null,
        args.detailsUrl ?? null,
        args.sequence,
        now,
        now,
        terminal ? now : null,
        args.id,
        args.sequence,
        now,
      )
      .first<CheckRow>();
    if (!row) return ok({ applied: false });
    return ok({ applied: true, check: rowToCheck(row) });
  } catch (error) {
    logger.error("Failed to apply check report", toError(error), { checkId: args.id });
    return err(toError(error));
  }
}

/**
 * Record what GitHub reports for a run filled from GitHub Actions (SI-301), if
 * it may still land.
 *
 * One guarded UPDATE, the GitHub counterpart of {@link applyCheckReport}. It
 * moves only a run that is marked `github_actions`, still pending, still the
 * newest attempt of its name and inside its deadline, and only to a GitHub
 * check run at least as new as the one it already holds: an older run's
 * delivery, arriving late, changes nothing. `applied: false` means one of
 * those did not hold.
 */
export async function applyGitHubCheckResult(
  db: D1Database,
  logger: Logger,
  args: {
    id: string;
    status: ReportableCheckStatus;
    githubCheckRunId: number;
    workflowPath: string;
    summary: string;
    detailsUrl?: string;
    now?: string;
  },
): Promise<Result<{ applied: true; check: CheckRun } | { applied: false }, Error>> {
  const now = args.now ?? new Date().toISOString();
  const terminal = args.status !== "running";
  try {
    const row = await db
      .prepare(
        `UPDATE checks SET
           status = ?,
           summary = ?,
           details_url = COALESCE(?, details_url),
           github_check_run_id = ?,
           github_workflow_path = ?,
           updated_at = ?,
           started_at = COALESCE(started_at, ?),
           completed_at = ?
         WHERE id = ? AND source = 'github_actions' AND ${PENDING} AND deadline_at > ?
           AND (github_check_run_id IS NULL OR github_check_run_id <= ?)
           AND ${IS_LATEST_ATTEMPT}
         RETURNING *`,
      )
      .bind(
        args.status,
        args.summary,
        args.detailsUrl ?? null,
        args.githubCheckRunId,
        args.workflowPath,
        now,
        now,
        terminal ? now : null,
        args.id,
        now,
        args.githubCheckRunId,
      )
      .first<CheckRow>();
    if (!row) return ok({ applied: false });
    return ok({ applied: true, check: rowToCheck(row) });
  } catch (error) {
    logger.error("Failed to apply a GitHub check result", toError(error), { checkId: args.id });
    return err(toError(error));
  }
}

/**
 * End specific runs as `errored` with a reason, if they are still pending.
 * Used when a dispatch could not be delivered: the runner was never told, so
 * waiting for the deadline would only delay the same answer.
 */
export async function failCheckRuns(
  db: D1Database,
  logger: Logger,
  args: { ids: string[]; summary: string; now?: string },
): Promise<Result<number, Error>> {
  if (args.ids.length === 0) return ok(0);
  const now = args.now ?? new Date().toISOString();
  try {
    const result = await db
      .prepare(
        `UPDATE checks SET status = 'errored', summary = ?, completed_at = ?, updated_at = ?
         WHERE ${PENDING} AND id IN (${args.ids.map(() => "?").join(", ")})`,
      )
      .bind(args.summary, now, now, ...args.ids)
      .run();
    return ok(result.meta.changes ?? 0);
  } catch (error) {
    logger.error("Failed to mark check runs errored", toError(error), { count: args.ids.length });
    return err(toError(error));
  }
}

/**
 * How many overdue runs one sweep ends. Each can cost a GitHub status post for
 * its change, so a backlog is worked off over several five-minute ticks rather
 * than in one invocation. Runs left over stay pending, which the merge gate
 * already treats as blocking, and a late report still ends them itself.
 */
export const MAX_EXPIRED_PER_SWEEP = 100;

/**
 * Flip every pending run whose deadline has passed to `errored`. One indexed
 * statement, safe to run from the five-minute cron and idempotent across
 * overlapping invocations.
 */
export async function expireOverdueChecks(
  db: D1Database,
  logger: Logger,
  now: string,
  /** At most this many runs per call; the rest stay pending for the next. */
  limit = MAX_EXPIRED_PER_SWEEP,
): Promise<Result<{ expired: number; changeIds: string[] }, Error>> {
  try {
    const result = await db
      .prepare(
        `UPDATE checks SET status = 'errored', summary = ?, completed_at = ?, updated_at = ?
         WHERE id IN (
           SELECT id FROM checks WHERE ${PENDING} AND deadline_at <= ?
           ORDER BY deadline_at LIMIT ?
         )
         RETURNING change_id`,
      )
      .bind(CHECK_SUMMARY_DEADLINE, now, now, now, limit)
      .all<{ change_id: string }>();
    const changeIds = [...new Set(result.results.map((row) => row.change_id))];
    return ok({ expired: result.results.length, changeIds });
  } catch (error) {
    logger.error("Failed to expire overdue check runs", toError(error));
    return err(toError(error));
  }
}
