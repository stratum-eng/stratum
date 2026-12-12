import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  REVIEW_COST_REPORT_TITLE,
  type ReviewCostRow,
  readReviewCosts,
  reportBody,
  reportReviewCost,
  reportWeek,
  summarizeReviewCosts,
} from "../src/billing/review-cost-report";
import { listIssueComments } from "../src/storage/issue-comments";
import { SYSTEM_AUTHOR_ID, createIssue, listIssues } from "../src/storage/issues";
import type { Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1, makeThrowingD1 } from "./helpers/sqlite-d1";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;
(logger.child as ReturnType<typeof vi.fn>).mockReturnValue(logger);

beforeEach(() => {
  vi.clearAllMocks();
});

/** Monday 7 December 2026, when the job runs. */
const MONDAY = new Date("2026-12-07T06:00:00.000Z");
const SCOUT = "@cf/meta/llama-4-scout-17b-16e-instruct";
const GLM = "@cf/zai-org/glm-5.3";

const project: ProjectEntry = {
  id: "proj_ops",
  name: "ops",
  slug: "ops",
  namespace: "@acme",
  ownerId: "org_1",
  ownerType: "org",
  remote: "https://acct.artifacts.cloudflare.net/git/acme__ops.git",
  createdAt: MONDAY.toISOString(),
  visibility: "private",
};

function makeEnv(overrides: Partial<Env> = {}) {
  const { db } = makeSqliteD1();
  const kv = makeFakeKV();
  kv.store.set("project:@acme:ops", JSON.stringify(project));
  const send = vi.fn(async () => undefined);
  const env = {
    DB: db,
    STATE: kv,
    OPS_ALERT_PROJECT: "@acme/ops",
    OPS_ALERT_EMAIL: "ops@example.com",
    EMAIL: { send },
    EMAIL_FROM_ADDRESS: "noreply@example.com",
    ...overrides,
  } as unknown as Env;
  return { env, send };
}

let runId = 0;
async function addRun(
  db: D1Database,
  run: {
    ranAt: string;
    usdMicros: number | null;
    tokens?: number | null;
    model?: string | null;
    type?: string;
    review?: string | null;
  },
) {
  runId += 1;
  await db
    .prepare(
      "INSERT OR IGNORE INTO changes (id, project, project_id, workspace, status) VALUES ('chg_1', '@acme/api', 'proj_1', 'ws', 'open')",
    )
    .run();
  await db
    .prepare(
      "INSERT INTO eval_runs (id, change_id, evaluator_type, score, passed, reason, ran_at, llm_tokens, usd_micros, llm_model, review) VALUES (?, 'chg_1', ?, 1, 1, 'ok', ?, ?, ?, ?, ?)",
    )
    .bind(
      `evl_${runId}`,
      run.type ?? "llm",
      run.ranAt,
      run.tokens === undefined ? 1_000 : run.tokens,
      run.usdMicros,
      run.model ?? null,
      run.review === undefined ? '{"scope":"full","findings":[],"blocking":[]}' : run.review,
    )
    .run();
}

describe("reportWeek", () => {
  it("runs on a Monday and covers Monday to Sunday just ended", () => {
    expect(reportWeek(MONDAY)).toEqual({
      start: "2026-11-30",
      end: "2026-12-07",
      last: "2026-12-06",
    });
  });

  it("does nothing on any other day", () => {
    expect(reportWeek(new Date("2026-12-06T06:00:00.000Z"))).toBeNull();
    expect(reportWeek(new Date("2026-12-08T06:00:00.000Z"))).toBeNull();
  });
});

describe("summarizeReviewCosts", () => {
  const row = (
    usd: number,
    model: string | null = SCOUT,
    tokens: number | null = 1_000,
    hasReview = 1,
  ) =>
    ({
      usd_micros: usd,
      llm_tokens: tokens,
      llm_model: model,
      has_review: hasReview,
    }) satisfies ReviewCostRow;

  it("gives the median, mean, 90th percentile and total of reviews that called a model", () => {
    const summary = summarizeReviewCosts([
      row(1_000),
      row(2_000),
      row(3_000),
      row(10_000),
      row(0, null, null),
    ]);
    expect(summary.overall).toEqual({
      reviews: 4,
      medianUsd: 0.0025,
      meanUsd: 0.004,
      p90Usd: 0.01,
      totalUsd: 0.016,
    });
    // A review that needed no model is counted, but not in the median.
    expect(summary.skipped).toBe(1);
    expect(summary.notRun).toBe(0);
  });

  it("does not take a run refused before any model call for a skip", () => {
    // A budget refusal: no model call, and no review coverage recorded.
    const summary = summarizeReviewCosts([row(2_000), row(0, null, null, 0)]);
    expect(summary.skipped).toBe(0);
    expect(summary.notRun).toBe(1);
    expect(summary.overall?.reviews).toBe(1);
    expect(reportBody(summary)).toContain(
      "- **Not run:** 1 refused or failed before any model call",
    );
  });

  it("splits by model, most reviews first, and keeps runs with no model recorded", () => {
    const summary = summarizeReviewCosts([
      row(1_000),
      row(3_000),
      row(50_000, GLM),
      row(500, null),
    ]);
    expect(summary.byModel.map((m) => [m.model, m.reviews, m.medianUsd])).toEqual([
      [SCOUT, 2, 0.002],
      [null, 1, 0.0005],
      [GLM, 1, 0.05],
    ]);
  });

  it("counts a failed call that charged nothing but used tokens as a review, not a skip", () => {
    const summary = summarizeReviewCosts([row(0, SCOUT, 400)]);
    expect(summary.skipped).toBe(0);
    expect(summary.overall?.reviews).toBe(1);
  });
});

describe("reportBody", () => {
  it("says whether the median is under the $0.06 target, with a row per model", () => {
    const body = reportBody(
      summarizeReviewCosts([
        { usd_micros: 2_100, llm_tokens: 7_000, llm_model: SCOUT, has_review: 1 },
        { usd_micros: 0, llm_tokens: null, llm_model: null, has_review: 1 },
      ]),
    );
    expect(body).toContain("- **Median per review:** $0.0021, under the $0.06 target");
    expect(body).toContain("- **Skipped with no model call:** 1");
    expect(body).toContain(`| \`${SCOUT}\` | 1 | $0.0021 | $0.0021 | $0.0021 | $0.0021 |`);
  });

  it("says when the median is over the target", () => {
    const body = reportBody(
      summarizeReviewCosts([{ usd_micros: 90_000, llm_tokens: 1, llm_model: GLM, has_review: 1 }]),
    );
    expect(body).toContain("$0.09, over the $0.06 target");
  });

  it("says plainly when no review called a model", () => {
    const body = reportBody(summarizeReviewCosts([]));
    expect(body).toContain("No platform-paid AI review called a model this week.");
    expect(body).not.toContain("| Model |");
  });

  it("counts reviews per change, full and incremental (SI-145)", () => {
    const scoped = (change: string, scope: string | null): ReviewCostRow => ({
      usd_micros: 2_000,
      llm_tokens: 1_000,
      llm_model: null,
      has_review: 1,
      change_id: change,
      scope,
    });
    const summary = summarizeReviewCosts([
      scoped("chg_a", "full"),
      scoped("chg_a", "incremental"),
      scoped("chg_a", "incremental"),
      scoped("chg_b", "full"),
      scoped("chg_b", null),
    ]);
    expect(summary.scopes).toEqual({ full: 2, incremental: 2, changes: 2 });
    expect(reportBody(summary)).toContain(
      "- **Reviews per change:** 2.5 over 2 changes; 2 read the whole change, 2 only the new commits",
    );
  });
});

describe("readReviewCosts", () => {
  it("reads one week of priced AI review runs, whichever way ran_at was written", async () => {
    const { env } = makeEnv();
    await addRun(env.DB, { ranAt: "2026-11-29T23:59:59.999Z", usdMicros: 9 }); // the Sunday before
    await addRun(env.DB, { ranAt: "2026-11-30T00:00:00.000Z", usdMicros: 1 });
    await addRun(env.DB, { ranAt: "2026-12-03 12:00:00", usdMicros: 2 }); // SQLite's own format
    await addRun(env.DB, { ranAt: "2026-12-06T23:59:59.999Z", usdMicros: 3 });
    await addRun(env.DB, { ranAt: "2026-12-07T00:00:00.000Z", usdMicros: 9 }); // the Monday after
    await addRun(env.DB, { ranAt: "2026-12-02T10:00:00.000Z", usdMicros: null }); // BYOK
    await addRun(env.DB, { ranAt: "2026-12-02T10:00:00.000Z", usdMicros: 9, type: "diff" });
    const rows = await readReviewCosts(env.DB, "2026-11-30", "2026-12-07");
    expect(rows.map((r) => r.usd_micros).sort()).toEqual([1, 2, 3]);
  });
});

describe("reportReviewCost", () => {
  it("does nothing outside Mondays", async () => {
    const { env, send } = makeEnv();
    const outcome = await reportReviewCost(env, logger, new Date("2026-12-06T06:00:00.000Z"));
    expect(outcome.status).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
  });

  it("posts the week on one standing issue, mails it, and does not post the same week twice", async () => {
    const { env, send } = makeEnv();
    await addRun(env.DB, { ranAt: "2026-12-01T10:00:00.000Z", usdMicros: 2_100, model: SCOUT });

    const first = await reportReviewCost(env, logger, MONDAY);
    expect(first).toMatchObject({ status: "reported", post: { status: "posted" } });
    const again = await reportReviewCost(env, logger, MONDAY);
    expect(again).toMatchObject({ status: "reported", post: { status: "already-posted" } });

    const open = await listIssues(env.DB, logger, project.name, "open", { projectId: project.id });
    const issues = open.success ? open.data : [];
    const reportIssues = issues.filter((i) => i.title === REVIEW_COST_REPORT_TITLE);
    expect(reportIssues).toHaveLength(1);
    expect(reportIssues[0]?.authorId).toBe(SYSTEM_AUTHOR_ID);
    const comments = await listIssueComments(env.DB, logger, reportIssues[0]?.id ?? "");
    expect(comments.success && comments.data).toHaveLength(1);
    expect(comments.success && comments.data[0]?.body).toContain(
      "**AI review cost, 2026-11-30 to 2026-12-06 (UTC)**",
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "ops@example.com",
        subject: "[Stratum] AI review cost, 2026-11-30 to 2026-12-06 (UTC)",
      }),
    );

    // The next week goes on the same issue, even behind 250 newer open issues.
    for (let i = 0; i < 250; i++) {
      await createIssue(env.DB, logger, {
        project: project.name,
        projectId: project.id,
        title: `Unrelated ${i}`,
        authorType: "user",
        authorId: "usr_1",
      });
    }
    const next = await reportReviewCost(env, logger, new Date("2026-12-14T06:00:00.000Z"));
    expect(next).toMatchObject({ status: "reported", post: { status: "posted" } });
    const after = await listIssueComments(env.DB, logger, reportIssues[0]?.id ?? "");
    expect(after.success && after.data).toHaveLength(2);
  });

  it("logs and mails the report when no project is configured", async () => {
    const { env, send } = makeEnv({ OPS_ALERT_PROJECT: undefined } as Partial<Env>);
    const outcome = await reportReviewCost(env, logger, MONDAY);
    expect(outcome).toMatchObject({ status: "reported", post: { status: "logged-only" } });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("fails without throwing when the runs cannot be read", async () => {
    const { env } = makeEnv({ DB: makeThrowingD1() } as unknown as Partial<Env>);
    const outcome = await reportReviewCost(env, logger, MONDAY);
    expect(outcome.status).toBe("failed");
    expect(logger.error).toHaveBeenCalled();
  });
});
