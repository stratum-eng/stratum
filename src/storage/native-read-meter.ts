/**
 * Counts native repository reads and the ones that fell back to a clone
 * (SI-257), so the clone fallbacks can be removed once they stop happening
 * (SI-137). Each fallback holds a clone in a 128 MB isolate, which is what
 * limits evaluation concurrency.
 *
 * Every native read goes through `readNatively` (`native-reads.ts`), directly
 * or through `withNativeRepo`, which counts its reads as "other". It records
 * one data point per read here: the helper's name, whether it was read
 * natively or failed (and the caller cloned instead), and why it failed.
 * The points go to the Analytics Engine dataset already bound as `ANALYTICS`;
 * the daily evaluation health check reads them back through Cloudflare's SQL
 * API (see {@link nativeReadCounts}). No binding is added: with `ANALYTICS`
 * unbound nothing is written, and nothing fails.
 */
import type { Env } from "../types";

type AnalyticsEngineDataset = NonNullable<Env["ANALYTICS"]>;

/** The native read helpers, as they are counted. */
export type NativeReadHelper =
  | "diff"
  | "diff-base"
  | "files-at-branch"
  | "review-file"
  | "review-tree"
  | "root-entry"
  | "submodule-scan"
  | "tag-details"
  | "start-point"
  | "tip-date"
  | "review-delta"
  | "deploy-tree"
  | "list-refs"
  | "other";

export type NativeReadOutcome = "native" | "fallback";

/** Why a native read failed: the object was not there, the read timed out or ran over its budget, the runtime lacked the method, or anything else. */
export type FallbackReason = "not_found" | "timeout" | "unsupported" | "read_error";

/** The Analytics Engine index that marks a native read's data point among the dataset's others. */
export const NATIVE_READ_INDEX = "native-read";

/**
 * The dataset `ANALYTICS` writes to, as `wrangler.toml` names it in every
 * environment. Staging and production share it, so each point carries its
 * environment and the health check reads its own.
 */
export const NATIVE_READ_DATASET = "stratum_requests";

interface Sink {
  dataset: AnalyticsEngineDataset;
  environment: string;
}

let sink: Sink | undefined;

/**
 * Where native reads are counted, set at the start of every fetch, queue
 * batch and cron run from the environment's own binding. A Worker isolate
 * serves one deployment, so its binding is the same on every request.
 * Unset (tests, a deployment with no `ANALYTICS`), nothing is counted.
 */
export function setNativeReadSink(
  dataset: AnalyticsEngineDataset | undefined,
  environment: string | undefined,
): void {
  sink = dataset ? { dataset, environment: environment?.trim() || "unknown" } : undefined;
}

/** The reason a failed native read is counted under, from its error message. */
export function fallbackReason(message: string): FallbackReason {
  if (/time(?:d)?\s?out|deadline|budget|aborted/i.test(message)) return "timeout";
  if (
    /is not a function|not supported|unsupported|could not derive|not implemented|does not implement/i.test(
      message,
    )
  ) {
    return "unsupported";
  }
  if (/not found|missing|no commits|does not exist|no such|\b404\b/i.test(message)) {
    return "not_found";
  }
  return "read_error";
}

/**
 * Count one native read. Never throws: a measurement must never change what
 * the read does.
 */
export function recordNativeRead(
  helper: NativeReadHelper,
  outcome: NativeReadOutcome,
  reason?: FallbackReason,
): void {
  if (!sink) return;
  try {
    sink.dataset.writeDataPoint({
      indexes: [NATIVE_READ_INDEX],
      blobs: [helper, outcome, reason ?? "", sink.environment],
      doubles: [1],
    });
  } catch {
    // Analytics Engine drops a write it cannot take; so do we.
  }
}

/** One helper's reads over the window the health check reads. */
export interface NativeReadCount {
  helper: string;
  reads: number;
  fallbacks: number;
  /** Fallbacks by reason. */
  reasons: Partial<Record<FallbackReason, number>>;
}

const SQL_URL = (accountId: string) =>
  `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/analytics_engine/sql`;

const REQUEST_TIMEOUT_MS = 15_000;

const HELPER_PATTERN = /^[a-z-]{1,40}$/;
const ENVIRONMENT_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

/**
 * The last day's native reads per helper for `environment`, from Analytics
 * Engine's SQL API. Needs the account id and a token with Account Analytics
 * Read; answers `{ ok: false, why }` without them or when the API fails, so
 * the health check can say why it has no numbers.
 */
export async function nativeReadCounts(
  opts: { accountId: string; apiToken: string; environment: string },
  fetcher: typeof fetch = fetch,
): Promise<{ ok: true; counts: NativeReadCount[] } | { ok: false; why: string }> {
  // The environment goes into the query text: this endpoint takes the raw
  // SQL as the request body, with no bound parameters
  // (developers.cloudflare.com/analytics/analytics-engine/sql-api/), so it is
  // checked against a narrow pattern first.
  if (!ENVIRONMENT_PATTERN.test(opts.environment)) {
    return { ok: false, why: "the environment name is not one the query can use" };
  }
  const query = `SELECT blob1 AS helper, blob2 AS outcome, blob3 AS reason, SUM(_sample_interval) AS n
    FROM ${NATIVE_READ_DATASET}
    WHERE index1 = '${NATIVE_READ_INDEX}' AND blob4 = '${opts.environment}'
      AND timestamp > NOW() - INTERVAL '1' DAY
    GROUP BY helper, outcome, reason
    FORMAT JSON`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetcher(SQL_URL(opts.accountId), {
      method: "POST",
      headers: { Authorization: `Bearer ${opts.apiToken}` },
      body: query,
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, why: `analytics API answered HTTP ${response.status}` };
    const body = (await response.json()) as {
      data?: Array<{ helper?: unknown; outcome?: unknown; reason?: unknown; n?: unknown }>;
    };
    if (!Array.isArray(body.data)) return { ok: false, why: "analytics API answered without data" };
    const byHelper = new Map<string, NativeReadCount>();
    for (const row of body.data) {
      const helper = String(row.helper ?? "");
      const n = Number(row.n);
      if (!HELPER_PATTERN.test(helper) || !Number.isFinite(n) || n < 0) continue;
      const count = byHelper.get(helper) ?? { helper, reads: 0, fallbacks: 0, reasons: {} };
      count.reads += n;
      if (row.outcome === "fallback") {
        count.fallbacks += n;
        const reason = String(row.reason ?? "") as FallbackReason;
        if (["not_found", "timeout", "unsupported", "read_error"].includes(reason)) {
          count.reasons[reason] = (count.reasons[reason] ?? 0) + n;
        }
      }
      byHelper.set(helper, count);
    }
    return {
      ok: true,
      counts: [...byHelper.values()].sort((a, b) => a.helper.localeCompare(b.helper)),
    };
  } catch (error) {
    return {
      ok: false,
      why: `analytics API unreachable: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
