import {
  type OpsAlertEnv,
  type OpsAlertOutcome,
  raiseOpsAlert,
  resolveOpsAlert,
} from "../services/ops-alerts";
/**
 * Daily check that the review budgets count what Cloudflare counts (SI-60).
 *
 * The budgets (`review-budget.ts`) price each call from a table Stratum keeps.
 * If Cloudflare changes a price, or a policy moves to a model the table prices
 * wrongly, Stratum's figure drifts from the real one and nothing says so. This
 * compares yesterday's recorded review spend with the cost AI Gateway reports
 * for the same calls, and raises an operational alert when they differ by more
 * than `REVIEW_RECONCILE_DRIFT_PERCENT` (10% by default). A day back in line
 * closes the alert.
 *
 * ## What it compares against, and what it cannot
 *
 * The other side is AI Gateway's analytics (`aiGatewayRequestsAdaptiveGroups`,
 * `sum.cost`) for the gateway that review calls are routed through
 * (`REVIEW_AI_GATEWAY_ID`), counting only calls tagged with this deployment's
 * `STRATUM_ENVIRONMENT` and not the canary, since staging and production share
 * the gateway. That is Cloudflare's own pricing of the same calls,
 * computed by Cloudflare from its own token counts, so it catches a stale price
 * table, an unknown model priced at the fallback, and calls Stratum failed to
 * record. It is NOT the invoice: Cloudflare documents gateway cost as an
 * estimate from sampled data, and documents no API for billable usage — the
 * Billable Usage page is dashboard-only. A per-product invoice comparison waits
 * for that API.
 *
 * Without the gateway there is nothing per-application to compare with: Workers
 * AI usage is account-wide, and this account runs other Workers that use it.
 * So with no gateway, token or account id configured the job logs why it
 * skipped and does nothing else.
 *
 * Small days are skipped. Gateway cost comes from sampled data, so on a day
 * both sides are under {@link MIN_COMPARABLE_USD} a percentage is noise.
 */
import type { Env } from "../types";
import type { Logger } from "../utils/logger";
import { dayPeriod, formatUsd } from "./review-budget";

export const RECONCILE_ALERT_TITLE = "Recorded AI review spend disagrees with Cloudflare";

export const DEFAULT_DRIFT_PERCENT = 10;

/** Below this on both sides, a day's comparison is sampling noise. */
export const MIN_COMPARABLE_USD = 0.05;

const GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";
const REQUEST_TIMEOUT_MS = 15_000;
const MICROS_PER_USD = 1_000_000;

type ReconcileEnv = OpsAlertEnv &
  Pick<
    Env,
    | "REVIEW_AI_GATEWAY_ID"
    | "CLOUDFLARE_ACCOUNT_ID"
    | "REVIEW_RECONCILE_API_TOKEN"
    | "REVIEW_RECONCILE_DRIFT_PERCENT"
    | "STRATUM_ENVIRONMENT"
  >;

export type ReconcileOutcome =
  | { status: "skipped"; why: string }
  | { status: "failed"; why: string }
  | {
      status: "compared";
      day: string;
      stratumUsd: number;
      cloudflareUsd: number;
      /** `null` when the day was too small to compare. */
      driftPercent: number | null;
      alert: OpsAlertOutcome | null;
    };

/** The UTC day before `now`, `YYYY-MM-DD`. */
export function previousDay(now: Date): string {
  return dayPeriod(new Date(now.getTime() - 24 * 60 * 60 * 1000));
}

/** Everything Stratum recorded against projects on `day`, platform-paid. */
export async function recordedSpendUsd(db: D1Database, day: string): Promise<number> {
  const row = await db
    .prepare(
      "SELECT COALESCE(SUM(usd_micros), 0) AS total FROM review_spend WHERE period = ? AND scope LIKE 'project:%'",
    )
    .bind(day)
    .first<{ total: number }>();
  const total = row?.total ?? 0;
  return Number.isFinite(total) ? total / MICROS_PER_USD : 0;
}

// Grouped by this deployment's tag and the call's source, with no provider
// filter: the reviewer is a third-party model billed through the gateway
// (Unified Billing), and the gateway is shared by every environment and by
// the canary. Only calls tagged with this environment, and not the canary,
// are what this deployment's budgets recorded.
const COST_QUERY =
  'query ($accountTag: string!, $gateway: string!, $start: Time!, $end: Time!) { viewer { accounts(filter: { accountTag: $accountTag }) { aiGatewayRequestsAdaptiveGroups(limit: 1000, filter: { gateway: $gateway, datetime_geq: $start, datetime_leq: $end }) { count sum { cost } dimensions { env: metadataValue(key: "stratum_env") source: metadataValue(key: "stratum_source") } } } } }';

interface CostGroup {
  count?: number;
  sum?: { cost?: number };
  dimensions?: { env?: string | null; source?: string | null };
}

interface CostResponse {
  data?: {
    viewer?: {
      accounts?: Array<{ aiGatewayRequestsAdaptiveGroups?: CostGroup[] }>;
    };
  } | null;
  errors?: Array<{ message?: string }> | null;
}

/** The metadata key every platform-paid gateway call carries its deployment in. */
export const GATEWAY_ENV_KEY = "stratum_env";

/**
 * AI Gateway's cost, in dollars, for the review calls this deployment made
 * through `gateway` on `day`: calls tagged with `environment`, the canary
 * left out. `untaggedUsd` is the cost of calls with no environment tag, from
 * before calls carried one. A day with no calls reads as 0.
 */
export async function gatewayCostUsd(
  opts: { accountId: string; apiToken: string; gateway: string; day: string; environment: string },
  fetcher: typeof fetch = fetch,
): Promise<{ ok: true; usd: number; untaggedUsd: number } | { ok: false; why: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetcher(GRAPHQL_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: COST_QUERY,
        variables: {
          accountTag: opts.accountId,
          gateway: opts.gateway,
          start: `${opts.day}T00:00:00Z`,
          end: `${opts.day}T23:59:59Z`,
        },
      }),
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, why: `analytics API answered HTTP ${response.status}` };
    const body = (await response.json()) as CostResponse;
    if (body.errors && body.errors.length > 0) {
      // GraphQL's own messages name fields and permissions, never data, so the
      // first is safe to log; it is also the only clue to a missing scope.
      return { ok: false, why: `analytics API error: ${body.errors[0]?.message ?? "unknown"}` };
    }
    const groups = body.data?.viewer?.accounts?.[0]?.aiGatewayRequestsAdaptiveGroups;
    if (!Array.isArray(groups)) return { ok: false, why: "analytics API answered without data" };
    let usd = 0;
    let untaggedUsd = 0;
    for (const group of groups) {
      const cost = group?.sum?.cost ?? 0;
      if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) {
        return { ok: false, why: "analytics API answered with an unusable cost" };
      }
      const tag = group.dimensions?.env ?? "";
      if (tag === "") untaggedUsd += cost;
      else if (tag === opts.environment && group.dimensions?.source !== "canary") usd += cost;
    }
    return { ok: true, usd, untaggedUsd };
  } catch (error) {
    return {
      ok: false,
      why: `analytics API unreachable: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Percent by which Stratum's figure differs from Cloudflare's, or `null` when
 * the day is too small to compare. Measured against Cloudflare's figure, since
 * that is the one the budgets are meant to track.
 */
export function driftPercent(stratumUsd: number, cloudflareUsd: number): number | null {
  if (Math.max(stratumUsd, cloudflareUsd) < MIN_COMPARABLE_USD) return null;
  if (cloudflareUsd === 0) return Number.POSITIVE_INFINITY;
  return (Math.abs(stratumUsd - cloudflareUsd) / cloudflareUsd) * 100;
}

function driftThreshold(env: Pick<Env, "REVIEW_RECONCILE_DRIFT_PERCENT">, logger: Logger): number {
  const raw = env.REVIEW_RECONCILE_DRIFT_PERCENT?.trim();
  if (!raw) return DEFAULT_DRIFT_PERCENT;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    logger.warn("REVIEW_RECONCILE_DRIFT_PERCENT is not a positive number; using the default", {
      fallback: DEFAULT_DRIFT_PERCENT,
    });
    return DEFAULT_DRIFT_PERCENT;
  }
  return value;
}

/**
 * Compare yesterday's recorded review spend with AI Gateway's, alert on drift,
 * and close the alert on a day back in line. Never throws: a scheduled job's
 * failure is logged, and the budgets keep working whatever happens here.
 */
export async function reconcileReviewSpend(
  env: ReconcileEnv,
  logger: Logger,
  now: Date = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<ReconcileOutcome> {
  const gateway = env.REVIEW_AI_GATEWAY_ID?.trim();
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = env.REVIEW_RECONCILE_API_TOKEN?.trim();
  const environment = env.STRATUM_ENVIRONMENT?.trim();
  const missing = [
    gateway ? null : "REVIEW_AI_GATEWAY_ID",
    accountId ? null : "CLOUDFLARE_ACCOUNT_ID",
    apiToken ? null : "REVIEW_RECONCILE_API_TOKEN",
    environment ? null : "STRATUM_ENVIRONMENT",
  ].filter((name): name is string => name !== null);
  if (!gateway || !accountId || !apiToken || !environment) {
    const why = `not configured: ${missing.join(", ")} unset`;
    logger.info("Review spend reconciliation skipped", { why });
    return { status: "skipped", why };
  }

  const day = previousDay(now);
  let stratumUsd: number;
  try {
    stratumUsd = await recordedSpendUsd(env.DB, day);
  } catch (error) {
    const why = `recorded spend unreadable: ${error instanceof Error ? error.message : String(error)}`;
    logger.error("Review spend reconciliation failed", undefined, { day, why });
    return { status: "failed", why };
  }

  const cloudflare = await gatewayCostUsd(
    { accountId, apiToken, gateway, day, environment },
    fetcher,
  );
  if (!cloudflare.ok) {
    logger.error("Review spend reconciliation failed", undefined, { day, why: cloudflare.why });
    return { status: "failed", why: cloudflare.why };
  }
  // A day with calls that predate the environment tag cannot be split between
  // deployments, all of them or only some (the day the tag shipped), so it is
  // not compared: an alert there would be noise.
  if (cloudflare.untaggedUsd >= MIN_COMPARABLE_USD) {
    const why = `some of the gateway's calls on ${day} carry no ${GATEWAY_ENV_KEY} tag`;
    logger.info("Review spend reconciliation skipped", { day, why });
    return { status: "skipped", why };
  }

  const drift = driftPercent(stratumUsd, cloudflare.usd);
  const threshold = driftThreshold(env, logger);
  const fields = {
    event: "review_spend_reconciliation",
    day,
    stratumUsd: Number(stratumUsd.toFixed(4)),
    cloudflareUsd: Number(cloudflare.usd.toFixed(4)),
    driftPercent: drift === null || !Number.isFinite(drift) ? drift : Number(drift.toFixed(1)),
  };

  if (drift === null) {
    logger.info("Review spend reconciliation: day too small to compare", fields);
    return {
      status: "compared",
      day,
      stratumUsd,
      cloudflareUsd: cloudflare.usd,
      driftPercent: null,
      alert: null,
    };
  }

  let alert: OpsAlertOutcome;
  if (drift > threshold) {
    logger.warn("Recorded AI review spend disagrees with Cloudflare", fields);
    const shown = Number.isFinite(drift) ? `${drift.toFixed(1)}%` : "all of it";
    alert = await raiseOpsAlert(env, logger, {
      title: RECONCILE_ALERT_TITLE,
      body: [
        `On ${day} (UTC) Stratum recorded ${formatUsd(stratumUsd)} of platform-paid AI review, and AI Gateway "${gateway}" priced the same calls at ${formatUsd(cloudflare.usd)}: a difference of ${shown}, past the ${threshold}% threshold.`,
        stratumUsd < cloudflare.usd
          ? "Stratum is counting less than Cloudflare, so the review budgets are looser than they read. Likely causes: a model missing from or under-priced in REVIEW_MODEL_PRICES, or review calls that failed to record."
          : "Stratum is counting more than Cloudflare, so the review budgets refuse reviews early. Likely causes: a price in REVIEW_MODEL_PRICES above Cloudflare's current list price, or calls recorded that never reached the gateway.",
        "Compare REVIEW_MODEL_PRICES with the model's price in the gateway's analytics by model (Workers AI models: developers.cloudflare.com/workers-ai/platform/pricing). AI Gateway's cost is itself an estimate from sampled data, so a single small day can drift; this issue closes itself on the next day that agrees.",
      ].join("\n\n"),
    });
  } else {
    logger.info("Review spend reconciliation: in line with Cloudflare", fields);
    alert = await resolveOpsAlert(env, logger, RECONCILE_ALERT_TITLE);
  }
  return {
    status: "compared",
    day,
    stratumUsd,
    cloudflareUsd: cloudflare.usd,
    driftPercent: drift,
    alert,
  };
}
