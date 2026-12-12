import type { D1Database } from "@cloudflare/workers-types";
import { describe, expect, it, vi } from "vitest";
import { parsePolicyContent } from "../src/evaluation/policy-loader";
import { formatFinding } from "../src/evaluation/review-findings";
import { renderReviewGuidance, sanitizeReviewConfig } from "../src/evaluation/review-guidance";
import type { Evaluator } from "../src/evaluation/types";
import { postInlineReview } from "../src/github/inline-review";
import { buildEvaluationReport, latestEvaluationReport } from "../src/github/sync";
import { runEvaluation } from "../src/services/change-flow";
import { evalRunInlineReviewColumn, listEvalRuns, recordEvalRuns } from "../src/storage/eval-runs";
import type { Logger } from "../src/utils/logger";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const finding = formatFinding({
  file: "src/a.ts",
  line: 3,
  severity: "major",
  category: "correctness",
  title: "Null check missing",
  body: "user can be undefined",
  confidence: 0.9,
});

describe("review.inlineComments in the policy (SI-62)", () => {
  it("keeps only an explicit false, since on is the default", () => {
    expect(sanitizeReviewConfig({ inlineComments: false }, logger)).toEqual({
      inlineComments: false,
    });
    expect(sanitizeReviewConfig({ inlineComments: true }, logger)).toBeUndefined();
  });

  it("leaves inline comments on for a value it cannot read, and says so", () => {
    const config = sanitizeReviewConfig({ inlineComments: "no" }, logger);
    expect(config?.inlineComments).toBeUndefined();
    expect(config?.notes).toEqual([
      "'review.inlineComments' is not true or false, so inline comments stay on.",
    ]);
  });

  it("is read from a policy file and never shown to the reviewer", () => {
    const parsed = parsePolicyContent(
      [
        "evaluators:",
        "  - type: llm",
        "review:",
        "  instructions: Check the docs.",
        "  inlineComments: false",
      ].join("\n"),
      "yaml",
      logger,
    );
    if (parsed.status !== "ok") throw new Error(`policy did not parse: ${parsed.status}`);
    expect(parsed.policy.review?.inlineComments).toBe(false);
    const rendered = renderReviewGuidance(parsed.policy.review, ["src/a.ts"]);
    expect(rendered.text).toContain("Check the docs.");
    expect(rendered.text).not.toMatch(/inlineComments/);
  });
});

describe("runEvaluation carries the switch on the llm run", () => {
  const passes: Evaluator = {
    evaluate: async () => ({ success: true, data: { score: 1, passed: true, reason: "ok" } }),
  };

  it("marks the llm run, and only it, when the policy turns inline comments off", async () => {
    const { evalRuns } = await runEvaluation(
      [
        { type: "secret_scan", evaluator: passes },
        { type: "llm", evaluator: passes },
      ],
      "diff",
      { evaluators: [{ type: "llm" }], review: { inlineComments: false } },
      logger,
    );
    expect(evalRuns.find((r) => r.evaluatorType === "llm")?.result.inlineReview).toBe(false);
    expect(evalRuns.find((r) => r.evaluatorType === "secret_scan")?.result.inlineReview).toBe(
      undefined,
    );
  });

  it("marks nothing by default", async () => {
    const { evalRuns } = await runEvaluation(
      [{ type: "llm", evaluator: passes }],
      "diff",
      { evaluators: [{ type: "llm" }] },
      logger,
    );
    expect(evalRuns[0]?.result.inlineReview).toBeUndefined();
  });
});

describe("the switch is stored with the run and survives a report rebuilt on promotion", () => {
  function makeD1() {
    const rows: Array<Record<string, unknown>> = [];
    const stmt = (sql: string, bindings: unknown[]) => ({
      bind: (...args: unknown[]) => stmt(sql, args),
      run: async () => ({ success: true, meta: {} }),
      all: async () => ({
        results: rows.filter((r) => r.change_id === bindings[0]),
        success: true,
        meta: {},
      }),
      sql,
      bindings,
    });
    const db = {
      prepare: (sql: string) => stmt(sql, []),
      batch: async (statements: Array<{ sql: string; bindings: unknown[] }>) => {
        for (const s of statements) {
          const b = s.bindings;
          const columns = /\(([^)]*)\) VALUES/
            .exec(s.sql)?.[1]
            ?.split(",")
            .map((c) => c.trim());
          if (!columns) continue;
          rows.push(Object.fromEntries(columns.map((c, i) => [c, b[i]])));
        }
        return statements.map(() => ({ success: true, meta: {} }));
      },
    } as unknown as D1Database;
    return { db, rows };
  }

  it("writes 0 for off and NULL for the default", () => {
    expect(
      evalRunInlineReviewColumn({ score: 1, passed: true, reason: "", inlineReview: false }),
    ).toBe(0);
    expect(evalRunInlineReviewColumn({ score: 1, passed: true, reason: "" })).toBe(null);
  });

  it("round-trips through storage into the GitHub report", async () => {
    const { db, rows } = makeD1();
    const recorded = await recordEvalRuns(db, logger, "chg_1", [
      {
        evaluatorType: "llm",
        result: { score: 1, passed: true, reason: "ok", issues: [finding], inlineReview: false },
      },
      { evaluatorType: "diff", result: { score: 1, passed: true, reason: "ok" } },
    ]);
    expect(recorded.success).toBe(true);
    expect(rows.map((r) => r.inline_review)).toEqual([0, null]);

    const read = await listEvalRuns(db, logger, "chg_1");
    if (!read.success) throw read.error;
    expect(read.data.find((r) => r.evaluatorType === "llm")?.inlineReview).toBe(false);
    expect(read.data.find((r) => r.evaluatorType === "diff")?.inlineReview).toBeUndefined();

    const report = latestEvaluationReport({ evalScore: 1, evalPassed: true }, read.data);
    expect(report?.results.find((r) => r.evaluatorType === "llm")?.inlineReview).toBe(false);
  });

  it("is carried by the report built straight from an evaluation", () => {
    const report = buildEvaluationReport({ score: 1, passed: true }, [
      {
        evaluatorType: "llm",
        result: { score: 1, passed: true, reason: "ok", inlineReview: false },
      },
    ]);
    expect(report.results[0]?.inlineReview).toBe(false);
  });
});

describe("postInlineReview with the switch off", () => {
  it("posts nothing and resolves nothing", async () => {
    const client = {
      getIssueCommentAuthor: vi.fn(),
      listPullRequestFilesPage: vi.fn(),
      listPullRequestReviewsPage: vi.fn(),
      listReviewThreads: vi.fn(),
      createReview: vi.fn(),
      resolveReviewThread: vi.fn(),
    };
    const outcome = await postInlineReview(
      {
        client,
        owner: "acme",
        repo: "api",
        pullNumber: 12,
        commitSha: "abc",
        summaryCommentId: 1,
        evaluation: {
          score: 1,
          passed: true,
          results: [
            {
              evaluatorType: "llm",
              score: 1,
              passed: true,
              reason: "ok",
              issues: [finding],
              inlineReview: false,
            },
          ],
        },
      },
      logger,
    );
    expect(outcome.skipped).toBe("turned off by policy");
    for (const call of Object.values(client)) expect(call).not.toHaveBeenCalled();
  });
});

describe("review.inlineMinorFindings keeps minor findings inline (SI-145)", () => {
  const passes: Evaluator = {
    evaluate: async () => ({ success: true, data: { score: 1, passed: true, reason: "ok" } }),
  };

  it("is read as true only, with a note for anything else", () => {
    expect(sanitizeReviewConfig({ inlineMinorFindings: true }, logger)).toEqual({
      inlineMinorFindings: true,
    });
    expect(sanitizeReviewConfig({ inlineMinorFindings: false }, logger)).toBeUndefined();
    expect(sanitizeReviewConfig({ inlineMinorFindings: "yes" }, logger)?.notes).toEqual([
      "'review.inlineMinorFindings' is not true or false, so minor findings stay in the summary.",
    ]);
  });

  it('rides on the llm run as "all", unless inline comments are off', async () => {
    const on = await runEvaluation(
      [{ type: "llm", evaluator: passes }],
      "diff",
      { evaluators: [{ type: "llm" }], review: { inlineMinorFindings: true } },
      logger,
    );
    expect(on.evalRuns[0]?.result.inlineReview).toBe("all");
    const off = await runEvaluation(
      [{ type: "llm", evaluator: passes }],
      "diff",
      {
        evaluators: [{ type: "llm" }],
        review: { inlineComments: false, inlineMinorFindings: true },
      },
      logger,
    );
    expect(off.evalRuns[0]?.result.inlineReview).toBe(false);
  });

  it("is stored as 2 and read back", () => {
    expect(
      evalRunInlineReviewColumn({ score: 1, passed: true, reason: "", inlineReview: "all" }),
    ).toBe(2);
  });
});
