import { noticeUsageThresholds } from "../billing/usage-notifications";
import type { Env } from "../types";
import { AppError } from "../utils/errors";
import { newId } from "../utils/ids";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";
import { getAgent } from "./agents";
import {
  type MeterKey,
  type UsageDelta,
  type UsageWriteTotal,
  meterForCostKind,
  upsertUsage,
  usagePeriod,
} from "./usage";

export type CostKind = "llm_tokens" | "sandbox_ms" | "git_ops";

/**
 * Whose provider account paid for a sample: the operator's (`platform`) or the
 * project's own credential (`byok`). Recorded per sample rather than per change
 * because one evaluation can mix the two — a BYOK `llm` evaluator alongside
 * git operations that are always the operator's cost.
 */
export type CostSource = "platform" | "byok";

export interface CostSample {
  kind: CostKind;
  quantity: number;
  /** True when the quantity is an estimate (e.g. character-based token counts). */
  estimated?: boolean;
  /** Defaults to `"platform"`: an evaluator that says nothing spent our money. */
  source?: CostSource;
}

/**
 * An account a cost row can actually be billed to.
 *
 * Narrower than `ProjectEntry.ownerType`, which also admits `"agent"` — see
 * `resolveBillingSubject`, which is the only thing allowed to make that mapping.
 */
export interface BillingSubject {
  ownerId: string;
  ownerType: "user" | "org";
}

export interface CostSummaryEntry {
  kind: CostKind;
  total: number;
  estimated: boolean;
}

interface SummaryRow {
  kind: string;
  total: number;
  any_estimated: number;
}

/**
 * The account that owes for spend incurred on behalf of `owner`, or `null` when
 * no account can be named.
 *
 * The single home for the `ownerType -> billing subject` mapping: every
 * recording site resolves through here so the agent walk and the
 * cannot-be-attributed rule exist once rather than at each of them. Accepts a whole
 * `ProjectEntry` (structurally) or a bare owner pair.
 *
 * An **agent is not a payer** — it belongs to one — so `"agent"` walks
 * `agents.owner_id` (migrations/001_core.sql) to the user that owns it.
 * `billingContextFor` (src/services/change-flow.ts) deliberately does not do
 * this: it is synchronous and KV-only, while this needs D1. No creation path
 * writes `ownerType: "agent"` today, so that branch is defensive against
 * restored backups and future ownership transfer, not a live code path.
 *
 * **Never throws.** `recordCosts` is best-effort by contract and runs inside
 * change creation, merge and deploy; an unresolvable owner must cost the
 * attribution, never the change. Every failure returns `null` and logs — a row
 * with a NULL owner is honest about being unattributed, which is why migration
 * 053 leaves those columns nullable.
 *
 * @param owner - A `ProjectEntry`, or any object carrying its owner fields
 * @returns The billing subject, or `null` when none can be named
 */
export async function resolveBillingSubject(
  db: D1Database,
  logger: Logger,
  // Spelled out rather than `ProjectEntry["ownerType"]` on purpose: if a fourth
  // owner kind is ever added, this must fail to compile so someone decides who
  // pays, instead of silently falling through to the agent walk.
  owner: { ownerId?: string; ownerType?: "user" | "org" | "agent" },
): Promise<BillingSubject | null> {
  const { ownerId, ownerType } = owner;
  // KV entries are cast without shape validation and legacy rows genuinely lack
  // fields, so the type's promise is not a runtime guarantee.
  if (!ownerId || !ownerType) {
    logger.warn("Cost attribution skipped: project names no owner", { ownerId, ownerType });
    return null;
  }
  if (ownerType === "user" || ownerType === "org") return { ownerId, ownerType };

  const agentResult = await getAgent(db, ownerId, logger);
  if (!agentResult.success) {
    logger.warn("Cost attribution skipped: agent owner could not be resolved to a user", {
      agentId: ownerId,
      error: agentResult.error.message,
    });
    return null;
  }
  // No emptiness check on the resolved id, unlike the owner fields above:
  // `agents.owner_id` is NOT NULL and REFERENCES users(id), and D1 enforces
  // foreign keys, so a row that exists names a user that exists.
  return { ownerId: agentResult.data.ownerId, ownerType: "user" };
}

/**
 * Accumulate the metered half of a batch into `usage_periods`.
 *
 * Split out of `recordCosts` so every recording site gets it without any of
 * them knowing it exists — the aggregate must never be something a call site
 * can forget, because a site that forgets is an owner whose spend does not
 * count against their allowance.
 *
 * Samples with no billing subject are skipped. `cost_records` keeps them with a
 * NULL owner because the spend still happened, but a quantity nobody can be
 * billed for cannot be enforced against anyone, so there is no row here to
 * write it into — `usage_periods.owner_id` is NOT NULL for exactly that reason.
 *
 * The period comes from the same `createdAt` the ledger rows carry, so a cost
 * row and the month it counts toward cannot land on opposite sides of a
 * boundary.
 */
async function accumulateUsage(
  db: D1Database,
  logger: Logger,
  opts: { ownerId?: string; ownerType?: BillingSubject["ownerType"] },
  samples: CostSample[],
  createdAt: string,
): Promise<{ subject: BillingSubject; period: string; totals: UsageWriteTotal[] } | null> {
  if (!opts.ownerId || !opts.ownerType) return null;
  const deltas: UsageDelta[] = [];
  for (const sample of samples) {
    // `git_ops` maps to no meter; see `meterForCostKind`.
    const meter = meterForCostKind(sample.kind);
    if (meter) {
      deltas.push({ meter, quantity: sample.quantity, source: sample.source ?? "platform" });
    }
  }
  if (deltas.length === 0) return null;
  // The Result is deliberately not folded into `recordCosts`'s own: the ledger
  // rows above ARE written, and reporting an error would tell the caller the
  // spend went unrecorded when it did not. `upsertUsage` logs its own failure.
  //
  // Be clear about what that costs, because it is not free and there is no job
  // that repairs it: this aggregate cannot be rebuilt from `cost_records` (the
  // project cascade deletes those rows and leaves these standing — see
  // migration 054), so a failed upsert is a permanent under-count of that
  // owner's month. Accepted because the alternative is failing a merge over an
  // accounting write, which is the worse trade in both directions.
  const subject: BillingSubject = { ownerId: opts.ownerId, ownerType: opts.ownerType };
  const period = usagePeriod(new Date(createdAt));
  const written = await upsertUsage(db, logger, subject, period, deltas);
  // The post-write totals travel back up so the caller can notice an 80%
  // crossing without a second read; a failed write reports nothing to notice.
  return written.success ? { subject, period, totals: written.data } : null;
}

interface LedgerRow {
  id: string;
  sample: CostSample;
  idempotencyKey: string | null;
}

/**
 * The usage upsert for one keyed sample, applied only when that sample's own
 * ledger row exists: the row's id is new on every call, so a row skipped as
 * already recorded under its key leaves nothing for this to find.
 */
const KEYED_USAGE_SQL =
  "INSERT INTO usage_periods (owner_id, owner_type, period, meter, source, quantity, updated_at) " +
  "SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM cost_records WHERE id = ?) " +
  "ON CONFLICT(owner_id, period, meter, source) DO UPDATE SET " +
  "quantity = quantity + excluded.quantity, updated_at = excluded.updated_at " +
  "RETURNING quantity";

/**
 * A keyed recording (SI-130): the ledger rows and the usage they add, in one
 * batch, so they land together or not at all. Recorded apart, as an unkeyed
 * recording is, a retry after the usage write failed (or the worker stopped
 * between the two) would find its rows already there, skip them, and leave
 * the month without that spend for good. In one transaction the retry either
 * finds nothing written and writes both, or finds both written and adds
 * nothing. Each usage statement counts its own sample only if that sample's
 * row was written now ({@link KEYED_USAGE_SQL}).
 */
async function recordKeyed(
  db: D1Database,
  logger: Logger,
  opts: {
    project: string;
    changeId?: string;
    ownerId?: string;
    ownerType?: BillingSubject["ownerType"];
    idempotencyKey?: string;
  },
  rows: LedgerRow[],
  insertRow: (row: LedgerRow) => D1PreparedStatement,
  createdAt: string,
): Promise<{ subject: BillingSubject; period: string; totals: UsageWriteTotal[] } | null> {
  const subject: BillingSubject | null =
    opts.ownerId && opts.ownerType ? { ownerId: opts.ownerId, ownerType: opts.ownerType } : null;
  const period = usagePeriod(new Date(createdAt));
  const usage = db.prepare(KEYED_USAGE_SQL);
  const statements: D1PreparedStatement[] = [];
  const plan: Array<{ row: LedgerRow; insertAt: number; usageAt?: number; meter?: MeterKey }> = [];
  for (const row of rows) {
    const insertAt = statements.push(insertRow(row)) - 1;
    // `git_ops` maps to no meter, and spend nobody can be billed for has no
    // usage row to add to; see `accumulateUsage`.
    const meter = meterForCostKind(row.sample.kind);
    if (subject === null || meter === null) {
      plan.push({ row, insertAt });
      continue;
    }
    const usageAt =
      statements.push(
        usage.bind(
          subject.ownerId,
          subject.ownerType,
          period,
          meter,
          row.sample.source ?? "platform",
          row.sample.quantity,
          createdAt,
          row.id,
        ),
      ) - 1;
    plan.push({ row, insertAt, usageAt, meter });
  }
  const results = await db.batch(statements);

  const written = plan.filter(({ insertAt }) => (results[insertAt]?.meta?.changes ?? 0) > 0);
  if (written.length < rows.length) {
    logger.info("Cost samples already recorded under this key; not counted again", {
      project: opts.project,
      changeId: opts.changeId,
      idempotencyKey: opts.idempotencyKey,
      skipped: rows.length - written.length,
    });
  }
  logger.debug("Cost samples recorded", {
    project: opts.project,
    changeId: opts.changeId,
    count: written.length,
  });
  if (subject === null) return null;

  // Per (meter, source): the total after the last write to it, which within
  // one transaction is the highest, and everything this recording added.
  const totals = new Map<string, UsageWriteTotal>();
  for (const { row, usageAt, meter } of written) {
    if (usageAt === undefined || meter === undefined) continue;
    const returned = (results[usageAt]?.results?.[0] as { quantity?: unknown } | undefined)
      ?.quantity;
    if (typeof returned !== "number" || !Number.isFinite(returned)) continue;
    const source = row.sample.source ?? "platform";
    const key = `${meter}\u0000${source}`;
    const added = (totals.get(key)?.added ?? 0) + row.sample.quantity;
    totals.set(key, { meter, source, quantity: returned, added });
  }
  return totals.size === 0 ? null : { subject, period, totals: [...totals.values()] };
}

/**
 * Record cost samples for a change. Best-effort: failures are logged and
 * reported, but callers treat cost recording as non-blocking.
 *
 * `ownerId`/`ownerType` name who pays, and come from `resolveBillingSubject` —
 * omitting them records the spend unattributed rather than refusing to record
 * it, because a sample nobody can be billed for is still a sample that happened.
 */
export async function recordCosts(
  db: D1Database,
  logger: Logger,
  opts: {
    project: string;
    projectId?: string;
    changeId?: string;
    workspace?: string;
    ownerId?: string;
    ownerType?: BillingSubject["ownerType"];
    /**
     * Names this recording, for a site that may record the same spend twice
     * (a reviewer job completed again after its finishing write failed). Each
     * sample's row carries `<key>#<index>`, unique in `cost_records`
     * (migration 099), so a second recording under the same key writes no row
     * and adds nothing to usage. The rows and their usage are written in one
     * transaction (`recordKeyed`), so a retry never finds one without the
     * other. Use the same key only for the same spend: a second review is new
     * spend and needs a key of its own. Absent, every call writes its rows,
     * as before.
     */
    idempotencyKey?: string;
    /**
     * Everything the threshold notification needs, when the call site can
     * supply it. Absent means the write is recorded and nobody is told they are
     * approaching a limit — which is the correct behaviour for a site with no
     * `Env` in hand, and the reason this is optional rather than a second
     * required argument. Inert unless the cloud billing service is configured.
     */
    notify?: {
      env: Env;
      /** The acting user, for the §4a enforcement subject and the addressee. */
      actorUserId?: string;
      /** Present on a request path; the queue consumers pass nothing. */
      waitUntil?: (promise: Promise<unknown>) => void;
    };
  },
  samples: CostSample[],
): Promise<Result<void, AppError>> {
  if (samples.length === 0) return ok(undefined);

  // Dropped BEFORE the batch, not inside the aggregate that also guards them.
  // `db.batch` is one transaction and `cost_records.quantity` is NOT NULL,
  // while SQLite stores NaN as NULL — so a single unusable sample does not cost
  // itself, it aborts the write and loses every other sample in the same
  // evaluation. Filtering here keeps one bad number from taking the ledger with
  // it, and is why `upsertUsage`'s own guard is a backstop rather than the
  // first line of defence.
  //
  // Negative quantities are dropped for a different reason: they write fine.
  // A row for negative spend is never right — it silently refunds an owner's
  // month through `accumulateUsage` — and no meter this records can go
  // backwards. The providers validate their own token counts (`usageOrNothing`
  // in `evaluation/llm-provider.ts`); this is the defence that does not depend
  // on every future sample source remembering to.
  // Each kept with its position in what the caller passed, so a keyed repeat
  // of the same samples maps each to the same row key.
  const keyed = samples
    .map((sample, index) => ({ sample, index }))
    .filter(({ sample }) => Number.isFinite(sample.quantity) && sample.quantity >= 0);
  const usable = keyed.map(({ sample }) => sample);
  if (usable.length !== samples.length) {
    logger.warn("Cost samples dropped: quantity is not a finite, non-negative number", {
      project: opts.project,
      dropped: samples.length - usable.length,
    });
  }
  if (usable.length === 0) return ok(undefined);
  const createdAt = new Date().toISOString();

  try {
    const insert = db.prepare(
      "INSERT INTO cost_records (id, project, project_id, change_id, workspace, kind, quantity, estimated, created_at, owner_id, owner_type, source, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING",
    );
    const rows: LedgerRow[] = keyed.map(({ sample, index }) => ({
      id: newId("cost"),
      sample,
      idempotencyKey: opts.idempotencyKey !== undefined ? `${opts.idempotencyKey}#${index}` : null,
    }));
    const insertRow = (row: LedgerRow) =>
      insert.bind(
        row.id,
        opts.project,
        opts.projectId ?? null,
        opts.changeId ?? null,
        opts.workspace ?? null,
        row.sample.kind,
        row.sample.quantity,
        row.sample.estimated ? 1 : 0,
        createdAt,
        opts.ownerId ?? null,
        opts.ownerType ?? null,
        // Bound explicitly rather than left to the column DEFAULT: the column
        // is NOT NULL, so an unset source must resolve here, not in SQLite.
        row.sample.source ?? "platform",
        row.idempotencyKey,
      );

    let accumulated: Awaited<ReturnType<typeof accumulateUsage>>;
    if (opts.idempotencyKey === undefined) {
      await db.batch(rows.map(insertRow));
      logger.debug("Cost samples recorded", {
        project: opts.project,
        changeId: opts.changeId,
        count: usable.length,
      });
      // Only after the ledger write succeeded: the aggregate derives from those
      // rows, so it must never count spend the ledger does not record.
      accumulated = await accumulateUsage(db, logger, opts, usable, createdAt);
    } else {
      accumulated = await recordKeyed(db, logger, opts, rows, insertRow, createdAt);
    }
    if (accumulated && opts.notify) {
      noticeUsageThresholds(opts.notify.env, logger, {
        recorded: accumulated.subject,
        ...(opts.notify.actorUserId !== undefined ? { actorUserId: opts.notify.actorUserId } : {}),
        period: accumulated.period,
        totals: accumulated.totals,
        ...(opts.notify.waitUntil !== undefined ? { waitUntil: opts.notify.waitUntil } : {}),
      });
    }
    return ok(undefined);
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to record costs",
            "DATABASE_ERROR",
            500,
            { operation: "recordCosts", project: opts.project },
          );
    logger.error("Failed to record cost samples", appError, { project: opts.project });
    return err(appError);
  }
}

export async function getChangeCostSummary(
  db: D1Database,
  logger: Logger,
  changeId: string,
): Promise<Result<CostSummaryEntry[], AppError>> {
  try {
    const result = await db
      .prepare(
        "SELECT kind, SUM(quantity) AS total, MAX(estimated) AS any_estimated FROM cost_records WHERE change_id = ? GROUP BY kind",
      )
      .bind(changeId)
      .all<SummaryRow>();
    return ok(
      result.results.map((row) => ({
        kind: row.kind as CostKind,
        total: row.total,
        estimated: row.any_estimated === 1,
      })),
    );
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to summarize costs",
            "DATABASE_ERROR",
            500,
            { operation: "getChangeCostSummary", changeId },
          );
    logger.error("Failed to get change cost summary", appError, { changeId });
    return err(appError);
  }
}

/**
 * One project's AI reviews for a period (SI-220), for its settings page.
 *
 * `reviews`, `totalUsd` and `medianUsd` cover the reviews that called a model
 * and carry a dollar figure, by the weekly cost report's rule
 * (`src/billing/review-cost-report.ts`): a run that charged $0 and recorded no
 * tokens called no model (a skip, or a refusal before any call) and is not a
 * review. `notPriced` counts reviews that finished, called a model and
 * recorded no dollars (the project's own key, or a model with no price): they
 * are left out of the total and the median rather than counted as free. A run
 * still in progress has recorded no review coverage yet and is in neither.
 */
export interface ProjectReviewCosts {
  reviews: number;
  totalUsd: number;
  /** Null when no priced review ran in the period. */
  medianUsd: number | null;
  notPriced: number;
}

const MICROS_PER_USD = 1_000_000;

/** The `llm` runs on one project's changes in the period, as `r`. */
const PROJECT_REVIEW_RUNS = `FROM eval_runs r JOIN changes c ON c.id = r.change_id
  WHERE c.project_id = ? AND r.evaluator_type = 'llm' AND r.ran_at >= ? AND r.ran_at < ?`;

/** A review that called a model and recorded what it cost. */
const PRICED = "r.usd_micros >= 0 AND NOT (r.usd_micros = 0 AND r.llm_tokens IS NULL)";

/**
 * AI review runs on `projectId`'s changes between `start` (inclusive) and
 * `end` (exclusive), as `YYYY-MM-DD` days. Read-only, and aggregated in SQL so
 * no month is too large to count in full: the median reads at most two rows.
 */
export async function getProjectReviewCosts(
  db: D1Database,
  logger: Logger,
  projectId: string,
  start: string,
  end: string,
): Promise<Result<ProjectReviewCosts, AppError>> {
  try {
    const totals = await db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN ${PRICED} THEN 1 ELSE 0 END), 0) AS reviews,
           COALESCE(SUM(CASE WHEN ${PRICED} THEN r.usd_micros ELSE 0 END), 0) AS total_micros,
           COALESCE(SUM(CASE WHEN r.usd_micros IS NULL AND r.llm_tokens IS NOT NULL
             AND r.review IS NOT NULL THEN 1 ELSE 0 END), 0) AS not_priced
         ${PROJECT_REVIEW_RUNS}`,
      )
      .bind(projectId, start, end)
      .first<{ reviews: number; total_micros: number; not_priced: number }>();
    const reviews = totals?.reviews ?? 0;
    let medianUsd: number | null = null;
    if (reviews > 0) {
      // The middle one, or the mean of the middle two, as the weekly report takes it.
      const middle = await db
        .prepare(
          `SELECT r.usd_micros AS usd_micros ${PROJECT_REVIEW_RUNS} AND ${PRICED}
           ORDER BY r.usd_micros LIMIT ? OFFSET ?`,
        )
        .bind(projectId, start, end, reviews % 2 === 1 ? 1 : 2, Math.floor((reviews - 1) / 2))
        .all<{ usd_micros: number }>();
      const values = (middle.results ?? []).map((row) => row.usd_micros);
      if (values.length > 0) {
        medianUsd = values.reduce((sum, v) => sum + v, 0) / values.length / MICROS_PER_USD;
      }
    }
    return ok({
      reviews,
      totalUsd: (totals?.total_micros ?? 0) / MICROS_PER_USD,
      medianUsd,
      notPriced: totals?.not_priced ?? 0,
    });
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to read review costs",
            "DATABASE_ERROR",
            500,
            { operation: "getProjectReviewCosts", projectId },
          );
    logger.error("Failed to read project review costs", appError, { projectId });
    return err(appError);
  }
}

/** One project's line on the org usage page (SI-258). */
export interface OrgProjectReviewCosts extends ProjectReviewCosts {
  projectId: string;
}

/**
 * An org's AI reviews for a period (SI-258): each project's figures, from
 * {@link getProjectReviewCosts} as its settings page reads them, and the org's
 * own. The org's count, total and not-priced count are the sums of its
 * projects', so the page adds up; its median is the median of every priced
 * review across them, read in SQL the same way. With more projects than one
 * query can name ({@link MAX_ORG_MEDIAN_PROJECTS}) the org median is null.
 */
export interface OrgReviewCosts {
  org: ProjectReviewCosts;
  /** Sorted by total, most expensive first. */
  projects: OrgProjectReviewCosts[];
}

/** Projects one org-median query can name: D1 binds at most 100 values a statement. */
export const MAX_ORG_MEDIAN_PROJECTS = 90;

export async function getOrgReviewCosts(
  db: D1Database,
  logger: Logger,
  projectIds: readonly string[],
  start: string,
  end: string,
): Promise<Result<OrgReviewCosts, AppError>> {
  const projects: OrgProjectReviewCosts[] = [];
  for (const projectId of projectIds) {
    const costs = await getProjectReviewCosts(db, logger, projectId, start, end);
    if (!costs.success) return err(costs.error);
    projects.push({ projectId, ...costs.data });
  }
  projects.sort((a, b) => b.totalUsd - a.totalUsd || b.reviews - a.reviews);
  const reviews = projects.reduce((sum, p) => sum + p.reviews, 0);
  // Summed in micros, as stored, so the total is the sum of the rows exactly.
  const totalMicros = projects.reduce((sum, p) => sum + Math.round(p.totalUsd * MICROS_PER_USD), 0);
  const notPriced = projects.reduce((sum, p) => sum + p.notPriced, 0);
  let medianUsd: number | null = null;
  if (reviews > 0 && projectIds.length <= MAX_ORG_MEDIAN_PROJECTS) {
    try {
      const marks = projectIds.map(() => "?").join(", ");
      const middle = await db
        .prepare(
          `SELECT r.usd_micros AS usd_micros
             FROM eval_runs r JOIN changes c ON c.id = r.change_id
            WHERE c.project_id IN (${marks}) AND r.evaluator_type = 'llm'
              AND r.ran_at >= ? AND r.ran_at < ? AND ${PRICED}
            ORDER BY r.usd_micros LIMIT ? OFFSET ?`,
        )
        .bind(...projectIds, start, end, reviews % 2 === 1 ? 1 : 2, Math.floor((reviews - 1) / 2))
        .all<{ usd_micros: number }>();
      const values = (middle.results ?? []).map((row) => row.usd_micros);
      if (values.length > 0) {
        medianUsd = values.reduce((sum, v) => sum + v, 0) / values.length / MICROS_PER_USD;
      }
    } catch (error) {
      const appError = new AppError(
        error instanceof Error ? error.message : "Failed to read review costs",
        "DATABASE_ERROR",
        500,
        { operation: "getOrgReviewCosts" },
      );
      logger.error("Failed to read the org review median", appError);
      return err(appError);
    }
  }
  return ok({
    org: { reviews, totalUsd: totalMicros / MICROS_PER_USD, medianUsd, notPriced },
    projects,
  });
}

/** The calendar month containing `now`, in UTC, as `YYYY-MM-DD` days: `end` is exclusive. */
export function reviewCostMonth(now: Date): { start: string; end: string } {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  return { start: day(Date.UTC(year, month, 1)), end: day(Date.UTC(year, month + 1, 1)) };
}

/**
 * This month's AI reviews of one project, as the settings page shows them
 * (SI-220). A failed read is its own state, never zero reviews.
 */
export async function projectReviewCostView(
  db: D1Database,
  logger: Logger,
  projectId: string,
  now: Date,
): Promise<({ state: "read" } & ProjectReviewCosts) | { state: "unavailable" }> {
  const { start, end } = reviewCostMonth(now);
  const costs = await getProjectReviewCosts(db, logger, projectId, start, end);
  return costs.success ? { state: "read", ...costs.data } : { state: "unavailable" };
}
