/**
 * SI-103: an AI review that produced no verdict, or an advisory one that would
 * have blocked, must never read as a green "passed" with a placeholder score.
 */
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import {
  ADVISORY_WOULD_FAIL,
  ADVISORY_WOULD_PASS,
  plainIncompleteReason,
  reviewOutcome,
} from "../src/evaluation/advisory";
import { buildEvaluationComment, reviewStatusNote } from "../src/github/sync";
import { ChangeDetailPage, reviewBadge } from "../src/ui/pages/change-detail";

const TIMED_OUT = `${ADVISORY_WOULD_FAIL} LLM evaluator failed closed on part 2 of 4: no verdict within 120000ms Reviewed only up to 15e308a; the commits after it have not been reviewed.`;
const WOULD_BLOCK = `${ADVISORY_WOULD_FAIL} Found a missing authorization check in the export route.`;
const WOULD_PASS = `${ADVISORY_WOULD_PASS} The change is consistent with its description.`;

const llm = (passed: boolean, reason: string, score = 0) => ({
  evaluatorType: "llm",
  passed,
  reason,
  score,
});

describe("reviewOutcome", () => {
  it("reads an advisory timeout as incomplete, in plain words, with the last reviewed commit", () => {
    const outcome = reviewOutcome(llm(true, TIMED_OUT));
    expect(outcome).toEqual({
      kind: "incomplete",
      advisory: true,
      detail:
        "Part 2 of 4 of the AI review didn't finish within 2 minutes. Reviewed only up to 15e308a; the commits after it have not been reviewed.",
    });
  });

  it("tells an advisory would-block from a would-pass, and neither is a plain pass", () => {
    expect(reviewOutcome(llm(true, WOULD_BLOCK, 0.4))).toMatchObject({
      kind: "would_block",
      advisory: true,
      detail: "Found a missing authorization check in the export route.",
    });
    expect(reviewOutcome(llm(true, WOULD_PASS, 0.9))).toMatchObject({
      kind: "would_pass",
      advisory: true,
    });
  });

  it("keeps a blocking review's own verdict, and names its timeout as incomplete", () => {
    expect(reviewOutcome(llm(true, "Looks good.", 0.9))?.kind).toBe("passed");
    expect(reviewOutcome(llm(false, "Found a bug.", 0.2))?.kind).toBe("failed");
    expect(
      reviewOutcome(llm(false, "LLM evaluator failed closed: no verdict within 90000ms")),
    ).toEqual({
      kind: "incomplete",
      advisory: false,
      detail: "The AI review didn't finish within 90 seconds.",
    });
  });

  it("treats a provider error and a usage refusal as incomplete too", () => {
    expect(reviewOutcome(llm(false, "LLM error: upstream 503"))?.detail).toBe(
      "The AI review hit an error: upstream 503",
    );
    expect(
      reviewOutcome(llm(false, "LLM evaluator error on part 1 of 3: socket hang up"))?.detail,
    ).toBe("The AI review hit an error on part 1 of 3: socket hang up");
    expect(
      reviewOutcome(llm(false, "AI review could not run: token allowance is used up"))?.kind,
    ).toBe("incomplete");
  });

  it("leaves other evaluators alone", () => {
    expect(reviewOutcome({ evaluatorType: "diff", passed: true, reason: "ok" })).toBeNull();
    expect(plainIncompleteReason("something else")).toBe("something else");
  });
});

describe("the change page's evidence table (SI-103)", () => {
  const page = (runs: Array<{ passed: boolean; reason: string; score: number }>) =>
    renderToString(
      <ChangeDetailPage
        change={{
          id: "chg_x",
          project: "p",
          workspace: "w",
          createdAt: "2026-12-11T00:00:00.000Z",
          status: "accepted",
        }}
        evalRuns={runs.map((run, i) => ({
          id: `evl_${i}`,
          evaluatorType: "llm",
          ranAt: "2026-12-11T00:00:00.000Z",
          ...run,
        }))}
        provenance={null}
        user={null}
      />,
    );
  const evidence = (html: string) => html.slice(html.indexOf("Evaluator evidence"));

  it("shows a timed-out advisory review as didn't finish, grey, with no score", () => {
    const html = evidence(page([{ passed: true, reason: TIMED_OUT, score: 0 }]));
    expect(html).toContain('class="badge badge-incomplete">didn&#39;t finish</span>');
    expect(html).not.toContain(">passed</span>");
    expect(html).not.toContain(">0%<");
    expect(html).toContain("Part 2 of 4 of the AI review didn&#39;t finish within 2 minutes.");
    expect(html).toContain("Reviewed only up to 15e308a");
    expect(html).not.toContain("Advisory, would have failed");
  });

  it("shows an advisory would-block in amber with its score, never as passed", () => {
    const html = evidence(page([{ passed: true, reason: WOULD_BLOCK, score: 0.4 }]));
    expect(html).toContain('class="badge badge-warning">advisory · would block</span>');
    expect(html).toContain("40%");
    expect(html).not.toContain(">passed</span>");
  });

  it("shows an advisory would-pass as such", () => {
    const html = evidence(page([{ passed: true, reason: WOULD_PASS, score: 0.9 }]));
    expect(html).toContain("advisory · would pass");
    expect(html).toContain("90%");
  });

  it("draws a blocking review's missing verdict in red", () => {
    expect(reviewBadge({ kind: "incomplete", advisory: false, detail: "" }).className).toBe(
      "badge-rejected",
    );
  });
});

describe("the GitHub comment and status (SI-103)", () => {
  const report = (reason: string, score: number) => ({
    score: 0.67,
    passed: true,
    results: [
      { evaluatorType: "diff", score: 1, passed: true, reason: "Diff passed all checks." },
      { evaluatorType: "llm", score, passed: true, reason },
    ],
  });

  it("says the review didn't finish, with no score, instead of a pass at 0%", () => {
    const body = buildEvaluationComment(report(TIMED_OUT, 0));
    const row = body.split("\n").find((line) => line.startsWith("| llm |")) ?? "";
    expect(row).toContain("| — | ⏸️ didn't finish |");
    expect(row).toContain("Part 2 of 4 of the AI review didn't finish within 2 minutes.");
    expect(row).not.toContain("0.0%");
    expect(reviewStatusNote(report(TIMED_OUT, 0).results)).toBe("; AI review didn't finish");
  });

  it("marks a blocking review's missing verdict as a failure in the comment", () => {
    const body = buildEvaluationComment({
      score: 0.5,
      passed: false,
      results: [
        {
          evaluatorType: "llm",
          score: 0,
          passed: false,
          reason: "LLM evaluator failed closed: no verdict within 120000ms",
        },
      ],
    });
    expect(body).toContain(
      "| — | ❌ didn't finish | The AI review didn't finish within 2 minutes. |",
    );
  });

  it("marks an advisory would-block as a warning", () => {
    const body = buildEvaluationComment(report(WOULD_BLOCK, 0.4));
    expect(body).toContain("| 40.0% | ⚠️ advisory · would block |");
    expect(buildEvaluationComment(report(WOULD_PASS, 0.9))).toContain(
      "| 90.0% | ✅ advisory · would pass |",
    );
    expect(reviewStatusNote(report(WOULD_BLOCK, 0.4).results)).toBe(
      "; AI review would block (advisory)",
    );
    expect(reviewStatusNote(report(WOULD_PASS, 0.9).results)).toBe("");
  });
});
