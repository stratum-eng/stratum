/**
 * SI-33: an AI review still running as a reviewer job is stored as a `pending`
 * outcome on a placeholder `llm` row, and every reader of that outcome shows it
 * as in progress: never as passed or failed, never with its placeholder score,
 * never as a finished review to build on, and never as a failure to count.
 * Nothing writes such a row yet; these pin how one reads once something does.
 */
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it, vi } from "vitest";
import { outcomeToStore, reviewOutcome } from "../src/evaluation/advisory";
import type { EvalPolicy, EvalResult } from "../src/evaluation/types";
import type { InlineReviewClient } from "../src/github/inline-review";
import { postInlineReview } from "../src/github/inline-review";
import {
  buildEvaluationComment,
  buildEvaluationReport,
  reviewStatusNote,
} from "../src/github/sync";
import {
  countEvaluationFailures,
  countUnfinishedAdvisoryReviews,
  LLM_UNAVAILABLE_MIN_COUNT,
} from "../src/services/evaluation-health";
import { latestReview } from "../src/services/incremental-review";
import { llmReviewer, reviewJobBudgetMinutes } from "../src/services/review-job";
import { listEvalRuns, parseOutcome, recordEvalRuns } from "../src/storage/eval-runs";
import type { Env } from "../src/types";
import { ChangeDetailPage, reviewBadge } from "../src/ui/pages/change-detail";
import type { Logger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;

const PLACEHOLDER = "AI review in progress.";
const pendingResult: EvalResult = { score: 0, passed: true, reason: PLACEHOLDER, pending: true };

describe("the pending outcome round trip", () => {
  it("is stored as pending, advisory or not, ahead of every other field", () => {
    expect(outcomeToStore("llm", pendingResult)).toEqual({ kind: "pending", advisory: false });
    expect(outcomeToStore("llm", { ...pendingResult, advisory: { verdictPassed: true } })).toEqual({
      kind: "pending",
      advisory: true,
    });
    expect(
      outcomeToStore("llm", { ...pendingResult, incomplete: { unreviewed: ["a.ts"] } }),
    ).toEqual({ kind: "pending", advisory: false });
    expect(outcomeToStore("diff", pendingResult)).toBeNull();
  });

  it("parses back from the column and reads as pending, with its reason as the detail", () => {
    const stored = parseOutcome(JSON.stringify(outcomeToStore("llm", pendingResult)));
    expect(stored).toEqual({ kind: "pending", advisory: false });
    expect(
      reviewOutcome({ evaluatorType: "llm", passed: true, reason: PLACEHOLDER, outcome: stored }),
    ).toEqual({ kind: "pending", advisory: false, detail: PLACEHOLDER });
  });

  it("survives a write and read through eval_runs", async () => {
    const { db, raw } = makeSqliteD1();
    raw
      .prepare(
        "INSERT INTO changes (id, project, project_id, workspace, status) VALUES ('chg_p', 'p', 'prj_1', 'ws', 'accepted')",
      )
      .run();
    const written = await recordEvalRuns(db, logger, "chg_p", [
      { evaluatorType: "llm", result: pendingResult },
    ]);
    expect(written.success && written.data[0]?.outcome).toEqual({
      kind: "pending",
      advisory: false,
    });
    const read = await listEvalRuns(db, logger, "chg_p");
    expect(read.success && read.data[0]?.outcome).toEqual({ kind: "pending", advisory: false });
  });
});

describe("the pull request comment for a pending review", () => {
  const report = buildEvaluationReport({ score: 0.5, passed: true }, [
    { evaluatorType: "diff", result: { score: 1, passed: true, reason: "Diff passed." } },
    { evaluatorType: "llm", result: pendingResult },
  ]);

  it("says the review is in progress, with no score", () => {
    const body = buildEvaluationComment(report);
    const row = body.split("\n").find((line) => line.startsWith("| llm |")) ?? "";
    expect(row).toBe(`| llm | — | ⏳ in progress | ${PLACEHOLDER} |`);
    expect(row).not.toContain("0.0%");
    expect(row).not.toContain("✅");
  });

  it("names it in the commit status description, after a review that didn't finish", () => {
    expect(reviewStatusNote(report.results)).toBe("; AI review in progress");
    expect(
      reviewStatusNote([
        ...report.results,
        {
          evaluatorType: "llm",
          score: 0,
          passed: false,
          reason: "x",
          outcome: { kind: "incomplete", advisory: false },
        },
      ]),
    ).toBe("; AI review didn't finish");
  });
});

describe("the change page for a pending review", () => {
  it("draws an in-progress badge in the info tone", () => {
    expect(reviewBadge({ kind: "pending", advisory: false, detail: "" })).toEqual({
      className: "badge-info",
      label: "In progress",
    });
    expect(reviewBadge({ kind: "pending", advisory: true, detail: "" }).className).toBe(
      "badge-info",
    );
  });

  it("shows the row as in progress, with no score and no pass", () => {
    const html = renderToString(
      <ChangeDetailPage
        change={{
          id: "chg_x",
          project: "p",
          workspace: "w",
          createdAt: "2026-12-11T00:00:00.000Z",
          status: "accepted",
        }}
        evalRuns={[
          {
            id: "evl_1",
            evaluatorType: "llm",
            ranAt: "2026-12-11T00:00:00.000Z",
            score: 0,
            passed: true,
            reason: PLACEHOLDER,
            outcome: { kind: "pending", advisory: true },
          },
        ]}
        provenance={null}
        user={null}
      />,
    );
    const evidence = html.slice(html.indexOf("Evaluator evidence"));
    expect(evidence).toContain('class="badge badge-info">In progress</span>');
    expect(evidence).toContain("No score yet: the review is still running");
    expect(evidence).not.toContain(">passed</span>");
    expect(evidence).not.toContain(">0%<");
    expect(evidence).toContain(PLACEHOLDER);
  });
});

describe("readers that must not take a pending row for a finished review", () => {
  it("is not the prior review an incremental review builds on", () => {
    const finished = {
      id: "evl_1",
      changeId: "chg",
      evaluatorType: "llm",
      score: 0.9,
      passed: true,
      reason: "ok",
      ranAt: "2026-12-11T00:00:00.000Z",
      roundId: "2026-12-11T00:00:00.000Z#a",
      review: { scope: "full" as const, toSha: "sha-old", findings: [] },
    };
    const pending = {
      ...finished,
      id: "evl_2",
      score: 0,
      ranAt: "2026-12-11T01:00:00.000Z",
      roundId: "2026-12-11T01:00:00.000Z#b",
      review: { scope: "full" as const, toSha: "sha-new", findings: [] },
      outcome: { kind: "pending" as const, advisory: false },
    };
    expect(latestReview([finished, pending])?.toSha).toBe("sha-old");
    expect(latestReview([pending])).toBeNull();
  });

  it("posts and resolves no inline review threads while the review runs", async () => {
    const client = {
      getIssueCommentAuthor: vi.fn(),
      listPullRequestFilesPage: vi.fn(),
      listPullRequestReviewsPage: vi.fn(),
      listReviewThreads: vi.fn(),
      createReview: vi.fn(),
      resolveReviewThread: vi.fn(),
    } as unknown as InlineReviewClient;
    const outcome = await postInlineReview(
      {
        client,
        owner: "acme",
        repo: "api",
        pullNumber: 12,
        commitSha: "headsha1234567",
        evaluation: buildEvaluationReport({ score: 1, passed: true }, [
          { evaluatorType: "llm", result: pendingResult },
        ]),
        summaryCommentId: 999,
      },
      logger,
    );
    expect(outcome.skipped).toBe("review in progress");
    expect(client.getIssueCommentAuthor).not.toHaveBeenCalled();
    expect(client.resolveReviewThread).not.toHaveBeenCalled();
  });
});

describe("evaluation health and pending reviews", () => {
  const NOW = new Date("2026-12-11T12:00:00.000Z");
  const recent = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString();

  function seeded() {
    const { db, raw } = makeSqliteD1();
    let n = 0;
    const llmRun = (reason: string, outcome: object | null) => {
      const changeId = `chg_${n++}`;
      raw
        .prepare(
          "INSERT INTO changes (id, project, workspace, status) VALUES (?, 'p', 'w', 'accepted')",
        )
        .run(changeId);
      raw
        .prepare(
          "INSERT INTO eval_runs (id, change_id, evaluator_type, score, passed, reason, ran_at, outcome) VALUES (?, ?, 'llm', 0, 1, ?, ?, ?)",
        )
        .run(
          `evl_${n++}`,
          changeId,
          reason,
          recent,
          outcome === null ? null : JSON.stringify(outcome),
        );
    };
    return { env: { DB: db } as unknown as Env, llmRun };
  }

  it("does not count pending rows among the AI reviews the failure share is taken of", async () => {
    const { env, llmRun } = seeded();
    for (let i = 0; i < LLM_UNAVAILABLE_MIN_COUNT; i++) llmRun("LLM error: 503", null);
    for (let i = 0; i < 2 * LLM_UNAVAILABLE_MIN_COUNT; i++) {
      llmRun(PLACEHOLDER, { kind: "pending", advisory: false });
    }
    const { findings } = await countEvaluationFailures(env, logger, NOW);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain(`${LLM_UNAVAILABLE_MIN_COUNT} of ${LLM_UNAVAILABLE_MIN_COUNT}`);
  });

  it("does not count a pending advisory row as unfinished, or in the advisory share", async () => {
    const { env, llmRun } = seeded();
    const timedOut =
      "Advisory, would have failed: LLM evaluator failed closed: no verdict within 120000ms";
    for (let i = 0; i < 3; i++) llmRun(timedOut, { kind: "incomplete", advisory: true });
    // Pending rows whose reason carries the advisory prefix would otherwise be
    // read; ten of them would push three timeouts under a quarter of the runs.
    for (let i = 0; i < 10; i++) {
      llmRun(`Advisory, would have passed: ${PLACEHOLDER}`, { kind: "pending", advisory: true });
    }
    const { findings } = await countUnfinishedAdvisoryReviews(env, logger, NOW);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("3 ran out of time");
  });
});

describe("the change page while a blocking AI review runs as a job (SI-273)", () => {
  const SINCE = "2026-12-16T10:00:00.000Z";
  const POLICY: EvalPolicy = { evaluators: [{ type: "llm" }] };
  const signedIn = { id: "usr_1", email: "a@example.com", username: "alice" };
  const TEN_SECONDS = "This page refreshes every 10 seconds";

  function page(user: typeof signedIn | null, env: { ASYNC_REVIEW_TIMEOUT_MS?: string }) {
    return renderToString(
      <ChangeDetailPage
        change={{
          id: "chg_wait",
          project: "p",
          workspace: "w",
          createdAt: "2026-12-16T09:59:00.000Z",
          status: "evaluating",
        }}
        evalRuns={[]}
        provenance={null}
        user={user}
        reviewInProgressSince={SINCE}
        reviewBudgetMinutes={reviewJobBudgetMinutes(env, POLICY)}
      />,
    );
  }

  function evalCard(html: string): string {
    const start = html.indexOf("<h2>Eval result</h2>");
    return html.slice(start, html.indexOf("</p>", start));
  }

  it("tells a signed-out viewer the page refreshes every 10 seconds, and refreshes it", () => {
    const html = page(null, { ASYNC_REVIEW_TIMEOUT_MS: "600000" });
    expect(html).toContain('http-equiv="refresh"');
    expect(evalCard(html)).toContain(TEN_SECONDS);
    expect(evalCard(html)).not.toContain("can take up to about");
    expect(html).not.toContain(">Refresh</a>");
  });

  it("tells a signed-in viewer how long the review can take, with a link to refresh", () => {
    const html = page(signedIn, { ASYNC_REVIEW_TIMEOUT_MS: "600000" });
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html).not.toContain(TEN_SECONDS);
    const card = evalCard(html);
    expect(card).toContain("the AI review has been in progress since");
    expect(card).toContain(
      "The AI review can take up to about 10 minutes, and the change cannot be merged until the result is recorded.",
    );
    expect(card).toContain('<a href="/changes/chg_wait">Refresh</a> to check again.');
    expect(card).not.toContain("<script");
  });

  it("takes the minutes from ASYNC_REVIEW_TIMEOUT_MS, rounded up", () => {
    expect(evalCard(page(signedIn, { ASYNC_REVIEW_TIMEOUT_MS: "300000" }))).toContain(
      "can take up to about 5 minutes,",
    );
    expect(evalCard(page(signedIn, { ASYNC_REVIEW_TIMEOUT_MS: "840000" }))).toContain(
      "can take up to about 14 minutes,",
    );
    expect(reviewJobBudgetMinutes({ ASYNC_REVIEW_TIMEOUT_MS: "600001" }, POLICY)).toBe(11);
    expect(reviewJobBudgetMinutes({ ASYNC_REVIEW_TIMEOUT_MS: "60000" }, POLICY)).toBe(1);
    expect(evalCard(page(signedIn, { ASYNC_REVIEW_TIMEOUT_MS: "60000" }))).toContain(
      "can take up to about 1 minute,",
    );
    // Clamped like the job's own budget, to the 15-minute consumer wall clock.
    expect(reviewJobBudgetMinutes({ ASYNC_REVIEW_TIMEOUT_MS: "99999999" }, POLICY)).toBe(15);
  });

  it("falls back to the job's own budget when the setting is unset or unusable", () => {
    const inline = Math.ceil(llmReviewer.budgetMs(POLICY, {}) / 60_000);
    expect(reviewJobBudgetMinutes({}, POLICY)).toBe(inline);
    for (const bad of ["", "0", "-5", "ten minutes", "1.5"]) {
      expect(reviewJobBudgetMinutes({ ASYNC_REVIEW_TIMEOUT_MS: bad }, POLICY)).toBe(inline);
    }
    expect(evalCard(page(signedIn, {}))).toContain(`can take up to about ${inline} minutes,`);
  });

  it("gives a signed-in viewer the refresh link without a time when no review job is known", () => {
    const html = renderToString(
      <ChangeDetailPage
        change={{
          id: "chg_wait",
          project: "p",
          workspace: "w",
          createdAt: "2026-12-16T09:59:00.000Z",
          status: "evaluating",
        }}
        evalRuns={[]}
        provenance={null}
        user={signedIn}
      />,
    );
    const card = evalCard(html);
    expect(card).toContain("Evaluation in progress.");
    expect(card).not.toContain("can take up to");
    expect(card).not.toContain(TEN_SECONDS);
    expect(card).toContain('<a href="/changes/chg_wait">Refresh</a> to check again.');
  });
});
