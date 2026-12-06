/**
 * The daily comparison of recorded AI review spend with AI Gateway's own
 * figure (SI-60). D1 is real SQLite with every migration applied; the
 * analytics API is a stubbed `fetch`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordReviewSpend, reviewBudgetConfig } from "../src/billing/review-budget";
import {
  MIN_COMPARABLE_USD,
  RECONCILE_ALERT_TITLE,
  driftPercent,
  gatewayCostUsd,
  previousDay,
  reconcileReviewSpend,
  recordedSpendUsd,
} from "../src/billing/review-reconcile";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const NOW = new Date("2026-12-07T06:00:00.000Z");
const DAY = "2026-12-06";
const SPENT_AT = new Date("2026-12-06T14:00:00.000Z");

let db: D1Database;

function env(overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    STATE: makeFakeKV(),
    REVIEW_AI_GATEWAY_ID: "stratum-review",
    CLOUDFLARE_ACCOUNT_ID: "acct_123",
    REVIEW_RECONCILE_API_TOKEN: "analytics-token",
    ...overrides,
  } as unknown as Env;
}

/** A `fetch` that answers the analytics query with this cost. */
function analytics(cost: number | null, init: { status?: number; errors?: string } = {}) {
  return vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(
        JSON.stringify(
          init.errors
            ? { data: null, errors: [{ message: init.errors }] }
            : {
                data: {
                  viewer: {
                    accounts: [
                      {
                        aiGatewayRequestsAdaptiveGroups:
                          cost === null ? [] : [{ count: 10, sum: { cost } }],
                      },
                    ],
                  },
                },
                errors: null,
              },
        ),
        { status: init.status ?? 200 },
      ),
  ) as unknown as typeof fetch;
}

async function spend(usd: number, projectId = "proj_a"): Promise<void> {
  await recordReviewSpend(
    db,
    logger,
    reviewBudgetConfig({}),
    { projectId, namespace: "@acme", projectName: "@acme/api" },
    usd,
    SPENT_AT,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  db = makeSqliteD1().db;
});

describe("helpers", () => {
  it("compares yesterday, UTC", () => {
    expect(previousDay(NOW)).toBe(DAY);
    expect(previousDay(new Date("2027-01-01T00:30:00Z"))).toBe("2026-12-31");
  });

  it("sums every project's recorded spend for the day, and nothing else", async () => {
    await spend(1.25, "proj_a");
    await spend(0.75, "proj_b");
    // Another day's spend is not this day's.
    await recordReviewSpend(
      db,
      logger,
      reviewBudgetConfig({}),
      { projectId: "proj_a", namespace: "@acme", projectName: "@acme/api" },
      5,
      new Date("2026-12-05T10:00:00Z"),
    );
    expect(await recordedSpendUsd(db, DAY)).toBeCloseTo(2);
  });

  it("measures drift against Cloudflare's figure and ignores days too small to compare", () => {
    expect(driftPercent(1.1, 1)).toBeCloseTo(10);
    expect(driftPercent(0.9, 1)).toBeCloseTo(10);
    expect(driftPercent(1, 0)).toBe(Number.POSITIVE_INFINITY);
    expect(driftPercent(MIN_COMPARABLE_USD / 2, 0)).toBeNull();
  });
});

describe("gatewayCostUsd", () => {
  it("asks for Workers AI calls through the review gateway on that day", async () => {
    const fetcher = analytics(1.23);
    const result = await gatewayCostUsd(
      { accountId: "acct_123", apiToken: "analytics-token", gateway: "stratum-review", day: DAY },
      fetcher,
    );
    expect(result).toEqual({ ok: true, usd: 1.23 });
    const [url, init] = (fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.cloudflare.com/client/v4/graphql");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer analytics-token");
    const body = JSON.parse(String(init.body)) as {
      query: string;
      variables: Record<string, string>;
    };
    expect(body.query).toContain("aiGatewayRequestsAdaptiveGroups");
    expect(body.query).toContain('provider: "workers-ai"');
    expect(body.variables).toEqual({
      accountTag: "acct_123",
      gateway: "stratum-review",
      start: "2026-12-06T00:00:00Z",
      end: "2026-12-06T23:59:59Z",
    });
  });

  it("reads a day with no calls as zero", async () => {
    const result = await gatewayCostUsd(
      { accountId: "a", apiToken: "t", gateway: "g", day: DAY },
      analytics(null),
    );
    expect(result).toEqual({ ok: true, usd: 0 });
  });

  it("reports an HTTP error, a GraphQL error and an unreachable API as failures", async () => {
    const opts = { accountId: "a", apiToken: "t", gateway: "g", day: DAY };
    expect(await gatewayCostUsd(opts, analytics(1, { status: 403 }))).toEqual({
      ok: false,
      why: "analytics API answered HTTP 403",
    });
    expect(await gatewayCostUsd(opts, analytics(1, { errors: "not authorized" }))).toEqual({
      ok: false,
      why: "analytics API error: not authorized",
    });
    const down = vi.fn(async () => {
      throw new Error("connection reset");
    }) as unknown as typeof fetch;
    expect(await gatewayCostUsd(opts, down)).toEqual({
      ok: false,
      why: "analytics API unreachable: connection reset",
    });
  });
});

describe("reconcileReviewSpend", () => {
  it("skips, naming what is missing, until the gateway and token are configured", async () => {
    const fetcher = analytics(1);
    const outcome = await reconcileReviewSpend(
      env({ REVIEW_AI_GATEWAY_ID: undefined, REVIEW_RECONCILE_API_TOKEN: " " }),
      logger,
      NOW,
      fetcher,
    );
    expect(outcome).toEqual({
      status: "skipped",
      why: "not configured: REVIEW_AI_GATEWAY_ID, REVIEW_RECONCILE_API_TOKEN unset",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("raises the alert when Stratum counts less than Cloudflare by more than 10%", async () => {
    await spend(1);
    const outcome = await reconcileReviewSpend(env(), logger, NOW, analytics(1.5));
    expect(outcome).toMatchObject({
      status: "compared",
      day: DAY,
      stratumUsd: 1,
      cloudflareUsd: 1.5,
    });
    if (outcome.status !== "compared") throw new Error("unreachable");
    expect(outcome.driftPercent).toBeCloseTo(33.3, 1);
    // No OPS_ALERT_PROJECT in this env: the alert is the error-level log line.
    expect(outcome.alert).toMatchObject({ status: "logged-only" });
    expect(logger.error).toHaveBeenCalledWith("Operational alert", undefined, {
      title: RECONCILE_ALERT_TITLE,
      body: expect.stringContaining("Stratum is counting less than Cloudflare"),
    });
  });

  it("explains the other direction when Stratum counts more", async () => {
    await spend(2);
    await reconcileReviewSpend(env(), logger, NOW, analytics(1));
    expect(logger.error).toHaveBeenCalledWith("Operational alert", undefined, {
      title: RECONCILE_ALERT_TITLE,
      body: expect.stringContaining("Stratum is counting more than Cloudflare"),
    });
  });

  it("closes the alert on a day within the threshold", async () => {
    await spend(1.05);
    const outcome = await reconcileReviewSpend(env(), logger, NOW, analytics(1));
    if (outcome.status !== "compared") throw new Error("unreachable");
    expect(outcome.driftPercent).toBeCloseTo(5);
    expect(outcome.alert).toMatchObject({ status: "logged-only" });
    expect(logger.error).not.toHaveBeenCalledWith(
      "Operational alert",
      undefined,
      expect.anything(),
    );
  });

  it("takes its threshold from REVIEW_RECONCILE_DRIFT_PERCENT", async () => {
    await spend(1.2);
    await reconcileReviewSpend(
      env({ REVIEW_RECONCILE_DRIFT_PERCENT: "25" }),
      logger,
      NOW,
      analytics(1),
    );
    expect(logger.error).not.toHaveBeenCalledWith(
      "Operational alert",
      undefined,
      expect.anything(),
    );
  });

  it("does not compare a day too small for a percentage to mean anything", async () => {
    await spend(0.01);
    const outcome = await reconcileReviewSpend(env(), logger, NOW, analytics(0.02));
    expect(outcome).toMatchObject({ status: "compared", driftPercent: null, alert: null });
  });

  it("fails without alerting when the analytics API cannot be read", async () => {
    await spend(1);
    const outcome = await reconcileReviewSpend(env(), logger, NOW, analytics(1, { status: 500 }));
    expect(outcome).toEqual({ status: "failed", why: "analytics API answered HTTP 500" });
    expect(logger.error).toHaveBeenCalledWith("Review spend reconciliation failed", undefined, {
      day: DAY,
      why: "analytics API answered HTTP 500",
    });
  });
});
