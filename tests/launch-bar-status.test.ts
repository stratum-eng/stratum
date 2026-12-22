import { describe, expect, it } from "vitest";
import {
  bareModel,
  type FetchLike,
  INFORMATION_NOTE,
  isCostReportComment,
  launchBarStatus,
  type ProductionRead,
  parseCostReportComment,
  parseLaunchBarRuns,
  parseMarks,
  precisionRow,
  readProductionCost,
  renderLaunchBarStatus,
  sumMarks,
  tokenFromFile,
} from "../scripts/launch-bar-status";
import {
  REVIEW_COST_REPORT_TITLE,
  type ReviewCostRow,
  reportBody,
  reportHeading,
  summarizeReviewCosts,
} from "../src/billing/review-cost-report";
import type { FeedbackCounts } from "../src/storage/review-feedback";
import { type LaunchBarThresholds, launchBarVerdict } from "./review-eval/launch-bar";
import {
  type LaunchBarRun,
  launchBarRow,
  launchBarRunsHeader,
} from "./review-eval/launch-bar-record";

// The launch bar page (SI-321): both cost figures in one table, with recall and
// precision for information (SI-413: recall is not a launch bar).

const BARS: LaunchBarThresholds = { maxMedianDollarsPerReview: 0.06 };
const INFO = "for information, not a launch bar";
const LUNA = "openai/gpt-5.6-luna";
const SCOUT = "@cf/meta/llama-4-scout-17b-16e-instruct";
const WEEK = { start: "2026-12-07", last: "2026-12-13" };

/** A recorded run, written by the recorder itself so the parser reads what it writes. */
function recordedRow(
  overrides: Partial<LaunchBarRun> & { found?: number; missing?: number } = {},
): string {
  const { found = 11, missing = 0, ...rest } = overrides;
  const median = rest.medianDollars === undefined && "medianDollars" in rest ? undefined : 0.0123;
  return launchBarRow({
    ranAt: new Date("2026-12-18T03:00:00Z"),
    commit: "0a648a0346b3",
    reviewer: `openai ${LUNA} (reasoning low)`,
    budget: "reviewer job, 600 s per review (wrangler.toml)",
    repeats: 1,
    recallByRound: [found / 12],
    medianDollars: median,
    meanDollars: median,
    verdict: launchBarVerdict({
      barFound: found,
      barExpected: 12,
      barMissing: missing,
      medianDollars: median,
    }),
    ...rest,
  });
}

function runsFile(...rows: string[]): string {
  return `${launchBarRunsHeader()}${rows.map((row) => `${row}\n`).join("")}`;
}

/** Report rows: `usd` per review, one row each, on `model`. */
function costRows(usd: readonly number[], model: string | null = LUNA): ReviewCostRow[] {
  return usd.map((value, i) => ({
    usd_micros: Math.round(value * 1_000_000),
    llm_tokens: 1000,
    llm_model: model,
    has_review: 1,
    scope: "full",
    change_id: `chg_${i}`,
  }));
}

/** The comment the weekly job posts, built by the job's own functions. */
function reportComment(rows: readonly ReviewCostRow[], week = WEEK): string {
  return `${reportHeading(week)}\n\n${reportBody(summarizeReviewCosts(rows))}`;
}

/** Ten reviews: median $0.01, 90th percentile $0.03. */
const UNDER_BAR = [0.005, 0.008, 0.01, 0.01, 0.01, 0.01, 0.01, 0.02, 0.03, 0.04];
/** Median $0.08. */
const OVER_BAR = [0.05, 0.07, 0.08, 0.08, 0.09, 0.1];

function readFrom(comment: string): ProductionRead {
  const cost = parseCostReportComment(comment);
  if (cost === null) throw new Error("fixture did not parse");
  return { status: "read", issue: 12, cost };
}

describe("the recorded runs", () => {
  it("reads no runs from the header alone", () => {
    expect(parseLaunchBarRuns(launchBarRunsHeader())).toEqual([]);
  });

  it("reads the committed history", async () => {
    const { readFileSync } = await import("node:fs");
    const text = readFileSync(
      new URL("../docs/developer/launch-bar-runs.md", import.meta.url),
      "utf8",
    );
    expect(Array.isArray(parseLaunchBarRuns(text))).toBe(true);
  });

  it("reads a row the recorder wrote, newest last", () => {
    const runs = parseLaunchBarRuns(
      runsFile(recordedRow({ found: 6 }), recordedRow({ found: 11, commit: "b1b2b3" })),
    );
    expect(runs).toHaveLength(2);
    expect(runs[1]).toEqual({
      date: "2026-12-18",
      commit: "b1b2b3",
      reviewer: `openai ${LUNA} (reasoning low)`,
      recall: 0.92,
      recallText: "0.92 (11.0 of 12)",
      recallComplete: true,
      medianDollars: 0.0123,
    });
  });

  it("reads no price, no bar cases and left-out bar cases", () => {
    const [noPrice] = parseLaunchBarRuns(runsFile(recordedRow({ medianDollars: undefined })));
    expect(noPrice?.medianDollars).toBeUndefined();
    const [leftOut] = parseLaunchBarRuns(runsFile(recordedRow({ missing: 2 })));
    expect(leftOut?.recallComplete).toBe(false);
    const [none] = parseLaunchBarRuns(
      runsFile(
        recordedRow({
          recallByRound: [],
          verdict: launchBarVerdict({
            barFound: 0,
            barExpected: 0,
            barMissing: 0,
            medianDollars: 0.01,
          }),
        }),
      ),
    );
    expect(none?.recall).toBeUndefined();
    expect(none?.recallText).toBe("no bar cases");
  });

  it("reads a history whose header still names the old Recall bar column", () => {
    const legacy = launchBarRunsHeader().replace("| Recall (info) |", "| Recall bar |");
    expect(legacy).not.toBe(launchBarRunsHeader());
    const row =
      "| 2026-12-22 | 28f4d72596c2 | workers-ai m | job | 3 | 0.12 (3.0 of 25) | $0.0044 | $0.0058 | fail | pass |";
    const runs = parseLaunchBarRuns(`${legacy}${row}\n${recordedRow()}\n`);
    expect(runs.map((run) => run.recallText)).toEqual(["0.12 (3.0 of 25)", "0.92 (11.0 of 12)"]);
  });

  it("skips rows with the wrong number of cells and tables before the header", () => {
    const text = `| A | B |\n|---|---|\n| 1 | 2 |\n${runsFile("| 2026-12-18 | short |", recordedRow())}`;
    expect(parseLaunchBarRuns(text)).toHaveLength(1);
  });
});

describe("the weekly report comment", () => {
  it("reads the median, 90th percentile, reviews, models and week the job writes", () => {
    const cost = parseCostReportComment(reportComment(costRows(UNDER_BAR)));
    expect(cost).toEqual({
      week: WEEK,
      overall: { medianUsd: 0.01, p90Usd: 0.03, reviews: 10 },
      models: [{ model: LUNA, reviews: 10, medianUsd: 0.01 }],
    });
  });

  it("reads several models, a model not recorded, and thousands of reviews", () => {
    const many = Array.from({ length: 1200 }, () => 0.02);
    const rows = [...costRows(many), ...costRows([0.1, 0.2], SCOUT), ...costRows([0.3], null)];
    const cost = parseCostReportComment(reportComment(rows));
    expect(cost?.overall?.reviews).toBe(1203);
    expect(cost?.models).toEqual([
      { model: LUNA, reviews: 1200, medianUsd: 0.02 },
      { model: SCOUT, reviews: 2, medianUsd: 0.15 },
      { model: null, reviews: 1, medianUsd: 0.3 },
    ]);
  });

  it("reads a week when no review called a model", () => {
    expect(parseCostReportComment(reportComment([]))).toEqual({
      week: WEEK,
      overall: null,
      models: [],
    });
  });

  it("is not fooled by the marked findings table after the cost table", () => {
    const body = reportBody(summarizeReviewCosts(costRows(UNDER_BAR)), {
      rows: [{ model: SCOUT, verify: true, useful: 3, wrong: 1 }],
      complete: true,
    });
    const cost = parseCostReportComment(`${reportHeading(WEEK)}\n\n${body}`);
    expect(cost?.models.map((row) => row.model)).toEqual([LUNA]);
  });

  it("refuses a comment that is not a report, or whose figures are gone", () => {
    expect(parseCostReportComment("Looks good to me")).toBeNull();
    expect(isCostReportComment("Looks good to me")).toBe(false);
    expect(parseCostReportComment(`${reportHeading(WEEK)}\n\nfigures lost`)).toBeNull();
  });
});

describe("the launch bar status", () => {
  it("says recall is not recorded when no run is", () => {
    const status = launchBarStatus({
      runs: [],
      production: { status: "unknown", why: "no token" },
      thresholds: BARS,
    });
    expect(status.summary).toEqual(["cost: unknown"]);
    expect(status.rows.map((row) => [row.bar, row.from, row.figure, row.outcome])).toEqual([
      ["recall", "eval", "not recorded", "info"],
      ["cost", "eval", "not recorded", "unknown"],
      ["cost", "production", "unknown (no token)", "unknown"],
    ]);
    expect(status.costOfRecord).toBe("unknown");
    const text = renderLaunchBarStatus(status, BARS);
    expect(text).toContain(
      `Launch bar, from tests/review-eval/launch-bar.json: median under $0.06 per review. Recall and precision are ${INFO}.`,
    );
    expect(text).toContain("not recorded");
    expect(text).not.toMatch(/^recall:/m);
    expect(text).toContain("unknown (no token)");
  });

  it("passes the cost bar on a production median under the bar, recall for information", () => {
    const status = launchBarStatus({
      runs: parseLaunchBarRuns(runsFile(recordedRow())),
      production: readFrom(reportComment(costRows(UNDER_BAR))),
      thresholds: BARS,
    });
    expect(status.rows.map((row) => row.outcome)).toEqual(["info", "pass", "pass"]);
    expect(status.summary).toEqual(["cost: pass (production)"]);
    expect(status.costOfRecord).toBe("production");
    expect(status.notes).toEqual([]);
    const production = status.rows[2];
    expect(production?.from).toBe(`production 2026-12-07 to 2026-12-13, ${LUNA}`);
    expect(production?.figure).toBe("median $0.01, 90th percentile $0.03, 10 reviews");
    expect(status.rows[0]?.needed).toBe(INFO);
  });

  it("fails the cost bar on a production median over $0.06", () => {
    const status = launchBarStatus({
      runs: parseLaunchBarRuns(runsFile(recordedRow())),
      production: readFrom(reportComment(costRows(OVER_BAR))),
      thresholds: BARS,
    });
    expect(status.rows[1]?.outcome).toBe("pass");
    expect(status.rows[2]?.outcome).toBe("fail");
    expect(status.summary).toEqual(["cost: fail (production)"]);
  });

  it("shows a model mismatch between the eval and production, and judges on the eval", () => {
    const status = launchBarStatus({
      runs: parseLaunchBarRuns(runsFile(recordedRow({ reviewer: `workers-ai ${SCOUT}` }))),
      production: readFrom(reportComment(costRows(UNDER_BAR))),
      thresholds: BARS,
    });
    expect(status.costOfRecord).toBe("eval");
    expect(status.summary).toEqual(["cost: pass (eval)"]);
    expect(status.notes.join("\n")).toContain(
      `Model mismatch: the eval ran workers-ai ${SCOUT}; production ran ${LUNA}.`,
    );
    expect(status.notes[0]).toContain("no figure for llama-4-scout-17b-16e-instruct");
    expect(renderLaunchBarStatus(status, BARS)).toContain("Model mismatch");
  });

  it("gives the eval model's own production median when production ran several", () => {
    const rows = [...costRows(UNDER_BAR), ...costRows(OVER_BAR, SCOUT)];
    const status = launchBarStatus({
      runs: parseLaunchBarRuns(runsFile(recordedRow({ reviewer: `workers-ai ${SCOUT}` }))),
      production: readFrom(reportComment(rows)),
      thresholds: BARS,
    });
    expect(status.costOfRecord).toBe("production");
    expect(status.rows[2]?.from).toContain(`${LUNA} (10), ${SCOUT} (6)`);
    expect(status.notes).toEqual([
      `Production for ${SCOUT} alone: median $0.08 over 6 reviews. The production row is judged on this figure.`,
    ]);
    // The week's overall median is under the bar, but the eval model's own is over it.
    expect(status.rows[2]?.outcome).toBe("fail");
    expect(status.summary).toContain("cost: fail (production)");
  });

  it("judges against the bars as they are now, not as recorded", () => {
    const status = launchBarStatus({
      runs: parseLaunchBarRuns(runsFile(recordedRow({ found: 10 }))),
      production: { status: "unknown", why: "no token" },
      thresholds: { maxMedianDollarsPerReview: 0.01 },
    });
    expect(status.rows.map((row) => row.outcome)).toEqual(["info", "fail", "unknown"]);
    expect(status.notes).toEqual([
      "The cost bar of record is unknown until production is read; the eval row stands in.",
    ]);
  });

  it("shows recall with left-out bar cases for information, and cost unknown with no price", () => {
    const status = launchBarStatus({
      runs: parseLaunchBarRuns(runsFile(recordedRow({ missing: 1, medianDollars: undefined }))),
      production: readFrom(reportComment([])),
      thresholds: BARS,
    });
    expect(status.rows.map((row) => row.outcome)).toEqual(["info", "unknown", "unknown"]);
    expect(status.rows[0]?.figure).toBe("0.92 (11.0 of 12, 1 bar cases left out)");
    expect(status.rows[1]?.figure).toBe("no price");
    expect(status.rows[2]?.figure).toBe("no review called a model that week");
    expect(status.costOfRecord).toBe("eval");
  });

  it("takes production as the bar of record when no run is recorded", () => {
    const status = launchBarStatus({
      runs: [],
      production: readFrom(reportComment(costRows(UNDER_BAR))),
      thresholds: BARS,
    });
    expect(status.summary).toEqual(["cost: pass (production)"]);
  });

  it("passes on low recall and a median under $0.06, printing recall for information (SI-413)", () => {
    const status = launchBarStatus({
      runs: parseLaunchBarRuns(runsFile(recordedRow({ found: 2 }))),
      production: readFrom(reportComment(costRows(UNDER_BAR))),
      thresholds: BARS,
    });
    expect(status.rows[0]).toMatchObject({
      bar: "recall",
      figure: "0.17 (2.0 of 12)",
      needed: INFO,
      outcome: "info",
    });
    expect(status.summary).toEqual(["cost: pass (production)"]);
    const text = renderLaunchBarStatus(status, BARS);
    expect(text).toMatch(
      /^\| recall +\| eval .*\| 0\.17 \(2\.0 of 12\) +\| for information, not a launch bar \| info +\|$/m,
    );
    expect(text).not.toMatch(/\| fail +\|/);
  });

  it("fails on a median over $0.06 whatever recall is", () => {
    for (const found of [2, 12]) {
      const status = launchBarStatus({
        runs: parseLaunchBarRuns(runsFile(recordedRow({ found }))),
        production: readFrom(reportComment(costRows(OVER_BAR))),
        thresholds: BARS,
      });
      expect(status.rows[0]?.outcome).toBe("info");
      expect(status.summary).toEqual(["cost: fail (production)"]);
    }
  });

  it("keeps a pipe in a cell from breaking the table", () => {
    const status = launchBarStatus({
      runs: [],
      production: { status: "unknown", why: "a | b" },
      thresholds: BARS,
    });
    expect(renderLaunchBarStatus(status, BARS)).toContain("unknown (a / b)");
  });
});

describe("bare model names", () => {
  it("compares the eval's label with the report's model", () => {
    expect(bareModel(`openai ${LUNA} (reasoning low)`)).toBe("gpt-5.6-luna");
    expect(bareModel(LUNA)).toBe("gpt-5.6-luna");
    expect(bareModel("agent codex:gpt-5.6-luna#high (bar cases only)")).toBe("gpt-5.6-luna");
    expect(bareModel(`workers-ai ${SCOUT}`)).toBe("llama-4-scout-17b-16e-instruct");
  });
});

// --------------------------------------------------------------------------
// Reading through the Stratum API, with a stub in place of the network.

const BASE = "https://stratum.test";
const TOKEN = "stm_test_secret_value";

type Call = { url: string; init: RequestInit };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stubApi(routes: Record<string, () => Response>): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      const path = url.slice(BASE.length);
      const route = Object.keys(routes).find((prefix) => path.startsWith(prefix));
      return route ? (routes[route] as () => Response)() : json({ error: "not found" }, 404);
    },
  };
}

const ISSUES = "/api/projects/%40stratum/stratum/issues?";
const system = { authorId: "system", authorType: "agent" };

describe("reading production's cost", () => {
  const read = (fetch: FetchLike, project = "@stratum/stratum") =>
    readProductionCost({ base: BASE, token: TOKEN, project, fetch });

  it("reads the newest report on the newest system issue, with GET and no redirects", async () => {
    const api = stubApi({
      [ISSUES]: () =>
        json({
          issues: [
            { number: 5, title: REVIEW_COST_REPORT_TITLE, ...system },
            { number: 40, title: REVIEW_COST_REPORT_TITLE, ...system },
            // Someone else's issue with the same title is not the report's.
            { number: 90, title: REVIEW_COST_REPORT_TITLE, authorId: "user_1" },
            { number: 41, title: `${REVIEW_COST_REPORT_TITLE} notes`, ...system },
          ],
          hasMore: false,
          nextOffset: null,
        }),
      "/api/projects/%40stratum/stratum/issues/40/comments": () =>
        json({
          comments: [
            {
              ...system,
              body: reportComment(costRows(OVER_BAR), { start: "2026-11-30", last: "2026-12-06" }),
            },
            { ...system, body: reportComment(costRows(UNDER_BAR)) },
            // Anyone can comment: a report-shaped comment by a person is not a report.
            { authorId: "user_1", body: reportComment(costRows([5])) },
            { ...system, body: "Not a report" },
          ],
        }),
    });
    const result = await read(api.fetch);
    expect(result).toEqual({
      status: "read",
      issue: 40,
      cost: parseCostReportComment(reportComment(costRows(UNDER_BAR))),
      // Both of the job's reports, and not the person's look-alike: they hold
      // no marks section, so they count as weeks whose marks are unknown.
      marks: {
        from: "2026-11-30",
        to: "2026-12-13",
        weeks: 2,
        unreadableWeeks: 2,
        useful: 0,
        wrong: 0,
        models: [],
        partial: false,
      },
    });
    expect(api.calls.map((call) => call.url)).toEqual([
      `${BASE}${ISSUES}q=Weekly%20AI%20review%20cost&limit=100`,
      `${BASE}/api/projects/%40stratum/stratum/issues/40/comments?limit=500&offset=0`,
    ]);
    for (const call of api.calls) {
      expect(call.init.method).toBe("GET");
      expect(call.init.redirect).toBe("error");
      expect(call.init.body).toBeUndefined();
      expect((call.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    }
  });

  it("pages through the comments to the newest", async () => {
    const page = (offset: number) =>
      Array.from({ length: offset === 0 ? 500 : 3 }, (_, i) => ({
        ...system,
        body:
          offset > 0 && i === 2
            ? reportComment(costRows(OVER_BAR))
            : reportComment(costRows(UNDER_BAR)),
      }));
    const api = stubApi({
      [ISSUES]: () => json({ issues: [{ number: 7, title: REVIEW_COST_REPORT_TITLE, ...system }] }),
      "/api/projects/%40stratum/stratum/issues/7/comments?limit=500&offset=0": () =>
        json({ comments: page(0) }),
      "/api/projects/%40stratum/stratum/issues/7/comments?limit=500&offset=500": () =>
        json({ comments: page(500) }),
    });
    const result = await read(api.fetch);
    expect(result.status === "read" && result.cost.overall?.medianUsd).toBe(0.08);
    expect(api.calls).toHaveLength(3);
  });

  it("falls back to an older issue when the newest has no report yet", async () => {
    const api = stubApi({
      [ISSUES]: () =>
        json({
          issues: [
            { number: 9, title: REVIEW_COST_REPORT_TITLE, ...system },
            { number: 3, title: REVIEW_COST_REPORT_TITLE, ...system },
          ],
        }),
      "/api/projects/%40stratum/stratum/issues/9/comments": () => json({ comments: [] }),
      "/api/projects/%40stratum/stratum/issues/3/comments": () =>
        json({ comments: [{ ...system, body: reportComment(costRows(UNDER_BAR)) }] }),
    });
    expect(await read(api.fetch)).toMatchObject({ status: "read", issue: 3 });
  });

  it("is unknown, with the reason and never the token, when a read fails", async () => {
    const refused = await read(stubApi({ [ISSUES]: () => json({ error: "no" }, 401) }).fetch);
    expect(refused).toEqual({
      status: "unknown",
      why: "GET /api/projects/%40stratum/stratum/issues?q=Weekly%20AI%20review%20cost&limit=100 answered 401",
    });

    const unreachable = await read(async () => {
      throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    });
    expect(unreachable.status).toBe("unknown");
    expect(unreachable.status === "unknown" && unreachable.why).toContain(
      "fetch failed: unexpected redirect",
    );

    const timedOut = await read(async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    expect(timedOut.status === "unknown" && timedOut.why).toContain("timed out");

    const notJson = await read(async () => new Response("<html>", { status: 200 }));
    expect(notJson.status === "unknown" && notJson.why).toContain("did not answer JSON");

    for (const result of [refused, unreachable, timedOut, notJson]) {
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    }
  });

  it("is unknown when there is no report issue, no report, or the report can't be read", async () => {
    expect(await read(stubApi({ [ISSUES]: () => json({ issues: [] }) }).fetch)).toEqual({
      status: "unknown",
      why: `no "${REVIEW_COST_REPORT_TITLE}" issue in @stratum/stratum`,
    });

    const noReport = stubApi({
      [ISSUES]: () => json({ issues: [{ number: 2, title: REVIEW_COST_REPORT_TITLE, ...system }] }),
      "/api/projects/%40stratum/stratum/issues/2/comments": () => json({ comments: [] }),
    });
    expect(await read(noReport.fetch)).toEqual({
      status: "unknown",
      why: "no weekly report has been posted yet",
    });

    const broken = stubApi({
      [ISSUES]: () => json({ issues: [{ number: 2, title: REVIEW_COST_REPORT_TITLE, ...system }] }),
      "/api/projects/%40stratum/stratum/issues/2/comments": () =>
        json({ comments: [{ ...system, body: `${reportHeading(WEEK)}\n\nfigures lost` }] }),
    });
    expect(await read(broken.fetch)).toEqual({
      status: "unknown",
      why: "the newest report on issue #2 could not be read",
    });
  });

  it("refuses a project that is not @namespace/slug without a request", async () => {
    const api = stubApi({});
    expect(await read(api.fetch, "stratum")).toEqual({
      status: "unknown",
      why: "project must be @namespace/slug, not stratum",
    });
    expect(api.calls).toHaveLength(0);
  });

  it("checks the Stratum URL itself and sends nothing to a bad one (SI-326)", async () => {
    const issues = () =>
      json({ issues: [{ number: 4, title: REVIEW_COST_REPORT_TITLE, ...system }] });
    const comments = () =>
      json({ comments: [{ ...system, body: reportComment(costRows(UNDER_BAR)) }] });
    // Built at run time, so no credential-shaped URL sits in the source.
    const userInfo = ["user", "not-a-real-one"].join(":");
    for (const [base, why] of [
      ["http://stratum.test", "STRATUM_URL must be an https:// URL"],
      [`https://${userInfo}@stratum.test`, "STRATUM_URL must not contain a user name or password"],
      ["https://stratum.test/?to=elsewhere", "STRATUM_URL must not have a query or fragment"],
      ["not a url", "STRATUM_URL is not a valid URL"],
      ["  ", "STRATUM_URL is empty"],
    ] as const) {
      const api = stubApi({});
      const result = await readProductionCost({
        base,
        token: TOKEN,
        project: "@stratum/stratum",
        fetch: api.fetch,
      });
      expect(result).toEqual({ status: "unknown", why });
      expect(api.calls).toHaveLength(0);
      // Neither the token nor what was in the URL comes back.
      expect(JSON.stringify(result)).not.toContain(TOKEN);
      expect(JSON.stringify(result)).not.toContain("not-a-real-one");
    }

    // A good https base, with a trailing slash, still reads, and only there.
    const api = stubApi({
      [ISSUES]: issues,
      "/api/projects/%40stratum/stratum/issues/4/comments": comments,
    });
    const good = await readProductionCost({
      base: `${BASE}/`,
      token: TOKEN,
      project: "@stratum/stratum",
      fetch: api.fetch,
    });
    expect(good).toMatchObject({ status: "read", issue: 4 });
    expect(api.calls.length).toBeGreaterThan(0);
    for (const call of api.calls) expect(call.url.startsWith(`${BASE}/api/`)).toBe(true);
  });
});

describe("the token file", () => {
  const io = (mode: number, text: string, isFile = true) => ({
    stat: () => ({ isFile: () => isFile, mode }),
    read: () => text,
  });

  it("reads a token only its owner can read", () => {
    expect(tokenFromFile("/t", io(0o100600, `${TOKEN}\n`))).toBe(TOKEN);
  });

  it("refuses a file others can read, a directory, an empty file, or more than a token", () => {
    expect(() => tokenFromFile("/t", io(0o100644, TOKEN))).toThrow("can be read by others");
    expect(() => tokenFromFile("/t", io(0o100640, TOKEN))).toThrow("can be read by others");
    expect(() => tokenFromFile("/t", io(0o40700, TOKEN, false))).toThrow("not a regular file");
    expect(() => tokenFromFile("/t", io(0o100600, "  \n"))).toThrow("is empty");
    expect(() => tokenFromFile("/t", io(0o100600, `${TOKEN} extra`))).toThrow("one token");
  });

  it("never puts the file's contents in an error", () => {
    expect.assertions(1);
    try {
      tokenFromFile("/t", io(0o100600, `${TOKEN} extra`));
    } catch (error) {
      expect((error as Error).message).not.toContain(TOKEN);
    }
  });
});

describe("production precision from the Useful and Wrong marks (SI-359)", () => {
  /** A weekly report comment carrying marks, written by the job's own functions. */
  function markedReport(
    feedback: FeedbackCounts | null,
    week = WEEK,
    usd: readonly number[] = UNDER_BAR,
  ): string {
    return `${reportHeading(week)}\n\n${reportBody(summarizeReviewCosts(costRows(usd)), feedback)}`;
  }

  const WEEKS = [
    { start: "2026-11-16", last: "2026-11-22" },
    { start: "2026-11-23", last: "2026-11-29" },
    { start: "2026-11-30", last: "2026-12-06" },
    { start: "2026-12-07", last: "2026-12-13" },
  ];

  /** Production as read, with the marks of `bodies` and the newest one's cost. */
  function production(bodies: string[]): ProductionRead {
    const cost = parseCostReportComment(bodies.at(-1) as string);
    if (cost === null) throw new Error("fixture did not parse");
    return { status: "read", issue: 12, cost, marks: sumMarks(bodies) };
  }

  it("reads a week's marks per model, adding the verifier settings together", () => {
    const marks = parseMarks(
      markedReport({
        rows: [
          { model: LUNA, verify: true, useful: 7, wrong: 2 },
          { model: LUNA, verify: false, useful: 3, wrong: 1 },
          { model: null, verify: false, useful: 1, wrong: 0 },
        ],
        complete: true,
      }),
    );
    expect(marks).toEqual({
      status: "counted",
      useful: 11,
      wrong: 3,
      models: [
        { model: LUNA, useful: 10, wrong: 3 },
        { model: null, useful: 1, wrong: 0 },
      ],
      partial: false,
    });
  });

  it("tells a week with no marks from one whose marks could not be read", () => {
    expect(parseMarks(markedReport({ rows: [], complete: true }))).toEqual({ status: "none" });
    expect(parseMarks(markedReport(null))).toEqual({ status: "unreadable" });
    // A report from before marks were counted has no marks line at all.
    expect(parseMarks(reportComment(costRows(UNDER_BAR)))).toEqual({ status: "unreadable" });
  });

  it("notes a week that counted only part of its marks", () => {
    const marks = parseMarks(
      markedReport({ rows: [{ model: LUNA, verify: true, useful: 5, wrong: 1 }], complete: false }),
    );
    expect(marks).toMatchObject({ status: "counted", useful: 5, wrong: 1, partial: true });
  });

  it("prints the percentage, the count and the model for 30 marks over four weeks", () => {
    const bodies = WEEKS.map((week, i) =>
      markedReport(
        {
          rows: [{ model: LUNA, verify: true, useful: [6, 6, 6, 6][i] ?? 0, wrong: i < 2 ? 1 : 2 }],
          complete: true,
        },
        week,
      ),
    );
    const row = precisionRow(production(bodies));
    // 24 useful, 6 wrong: 30 marks, 80% useful.
    expect(row).toEqual({
      bar: "precision",
      from: `production 2026-11-16 to 2026-12-13 (4 weeks), ${LUNA} (30)`,
      figure: "80% useful (24 useful, 6 wrong, 30 marks)",
      needed: INFO,
      outcome: "info",
    });
  });

  it("reads only the newest four weekly reports: 28 days", async () => {
    const older = markedReport(
      { rows: [{ model: LUNA, verify: true, useful: 0, wrong: 50 }], complete: true },
      { start: "2026-11-09", last: "2026-11-15" },
    );
    const recent = WEEKS.map((week) =>
      markedReport(
        { rows: [{ model: LUNA, verify: true, useful: 5, wrong: 0 }], complete: true },
        week,
      ),
    );
    const api = stubApi({
      [ISSUES]: () =>
        json({ issues: [{ number: 40, title: REVIEW_COST_REPORT_TITLE, ...system }] }),
      "/api/projects/%40stratum/stratum/issues/40/comments": () =>
        json({ comments: [older, ...recent].map((body) => ({ ...system, body })) }),
    });
    const result = await readProductionCost({
      base: BASE,
      token: TOKEN,
      project: "@stratum/stratum",
      fetch: api.fetch,
    });
    if (result.status !== "read") throw new Error(result.why);
    expect(result.marks).toMatchObject({
      from: "2026-11-16",
      to: "2026-12-13",
      weeks: 4,
      useful: 20,
      wrong: 0,
    });
  });

  it("prints not enough marks below 20, with the count", () => {
    const bodies = [
      markedReport({ rows: [{ model: LUNA, verify: true, useful: 8, wrong: 2 }], complete: true }),
    ];
    expect(precisionRow(production(bodies)).figure).toBe("not enough marks (10 marks, 20 needed)");
  });

  it("prints not enough marks, without failing, when nobody marked anything", () => {
    const bodies = WEEKS.map((week) => markedReport({ rows: [], complete: true }, week));
    const row = precisionRow(production(bodies));
    expect(row.figure).toBe("not enough marks (0 marks, 20 needed)");
    expect(row.from).toBe("production 2026-11-16 to 2026-12-13 (4 weeks)");
    expect(row.outcome).toBe("info");
  });

  it("says which weeks' marks could not be read, and a partial count", () => {
    const bodies = [
      markedReport(null, WEEKS[0]),
      markedReport(
        { rows: [{ model: LUNA, verify: true, useful: 1, wrong: 0 }], complete: false },
        WEEKS[1],
      ),
    ];
    expect(precisionRow(production(bodies)).figure).toBe(
      "not enough marks (1 mark, 20 needed); 1 of 2 weeks' marks could not be read; a week counted only part of its marks",
    );
  });

  it("is unknown, never failing, when production could not be read or held no report", () => {
    expect(precisionRow({ status: "unknown", why: "no token" })).toMatchObject({
      figure: "unknown (no token)",
      outcome: "info",
    });
    const cost = parseCostReportComment(reportComment(costRows(UNDER_BAR)));
    if (cost === null) throw new Error("fixture did not parse");
    expect(precisionRow({ status: "read", issue: 1, cost, marks: null }).figure).toBe(
      "unknown (no weekly report could be read)",
    );
    expect(sumMarks([])).toBeNull();
    expect(sumMarks(["Not a report"])).toBeNull();
  });

  it("adds the row to the table for information, leaving the recall and cost rows and summary as they were", () => {
    const bodies = WEEKS.map((week) =>
      markedReport(
        { rows: [{ model: LUNA, verify: true, useful: 7, wrong: 1 }], complete: true },
        week,
      ),
    );
    const runs = parseLaunchBarRuns(runsFile(recordedRow()));
    const withMarks = launchBarStatus({ runs, production: production(bodies), thresholds: BARS });
    const without = launchBarStatus({
      runs,
      production: readFrom(bodies.at(-1) as string),
      thresholds: BARS,
    });
    expect(withMarks.rows).toEqual(without.rows);
    expect(withMarks.summary).toEqual(["cost: pass (production)"]);
    expect(withMarks.notes).toEqual([]);
    expect(withMarks.precision.figure).toBe("88% useful (28 useful, 4 wrong, 32 marks)");

    const text = renderLaunchBarStatus(withMarks, BARS);
    const tableRows = text.split("\n").filter((line) => line.startsWith("| "));
    expect(tableRows.at(-1)).toMatch(/^\| precision \| production 2026-11-16 to 2026-12-13/);
    expect(tableRows.at(-1)).toMatch(/\| for information, not a launch bar \| info +\|$/);
    expect(text).toContain(INFORMATION_NOTE);
    // The summary lines still name only the cost bar.
    expect(text).not.toMatch(/^precision:/m);
  });
});
