/**
 * SI-114: an AI review's outcome, and the files a review that didn't finish
 * left unreviewed, are stored on the eval run and read from there, not from
 * the reason text.
 */
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it, vi } from "vitest";
import { advisoryResult, outcomeToStore, reviewOutcome } from "../src/evaluation/advisory";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import { WorkersAiProvider } from "../src/evaluation/llm-provider";
import type { Evaluator } from "../src/evaluation/types";
import {
  buildEvaluationComment,
  buildEvaluationReport,
  unreviewedSentence,
} from "../src/github/sync";
import { runEvaluation } from "../src/services/change-flow";
import { CANARY_SOUND_DIFF } from "../src/services/evaluation-health";
import { listEvalRuns, parseOutcome, recordEvalRuns } from "../src/storage/eval-runs";
import type { AiBinding } from "../src/types";
import { ChangeDetailPage } from "../src/ui/pages/change-detail";
import type { Logger } from "../src/utils/logger";
import { WORKERS_AI_TEST_MODEL } from "./helpers/llm-models";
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

/** A database holding one change, which eval runs belong to. */
function withChange(id: string) {
  const made = makeSqliteD1();
  made.raw
    .prepare(
      "INSERT INTO changes (id, project, project_id, workspace, status) VALUES (?, '@acme/app', 'prj_1', 'ws', 'open')",
    )
    .run(id);
  return made;
}

describe("outcomeToStore", () => {
  it("decides the outcome from structured fields only", () => {
    expect(outcomeToStore("llm", { passed: true })).toEqual({ kind: "passed", advisory: false });
    expect(outcomeToStore("llm", { passed: false })).toEqual({ kind: "failed", advisory: false });
    expect(
      outcomeToStore("llm", advisoryResult({ score: 0.2, passed: false, reason: "x" })),
    ).toEqual({ kind: "would_block", advisory: true });
    expect(
      outcomeToStore("llm", advisoryResult({ score: 0.9, passed: true, reason: "x" })),
    ).toEqual({ kind: "would_pass", advisory: true });
    expect(
      outcomeToStore(
        "llm",
        advisoryResult({
          score: 0,
          passed: false,
          reason: "x",
          incomplete: { unreviewed: ["a.ts"] },
        }),
      ),
    ).toEqual({ kind: "incomplete", advisory: true, unreviewed: ["a.ts"] });
    expect(outcomeToStore("diff", { passed: true })).toBeNull();
  });

  it("caps how many unreviewed files one run stores", () => {
    const many = Array.from({ length: 500 }, (_, i) => `f${i}.ts`);
    const stored = outcomeToStore("llm", { passed: false, incomplete: { unreviewed: many } });
    expect(stored?.unreviewed).toHaveLength(200);
  });
});

describe("reviewOutcome reads the stored outcome first", () => {
  it("trusts the stored kind over the reason text", () => {
    const outcome = reviewOutcome({
      evaluatorType: "llm",
      passed: true,
      reason: "Advisory, would have failed: something reworded entirely",
      outcome: { kind: "incomplete", advisory: true, unreviewed: ["src/a.ts"] },
    });
    expect(outcome).toMatchObject({ kind: "incomplete", advisory: true, unreviewed: ["src/a.ts"] });
  });

  it("parses the column and ignores a malformed one", () => {
    expect(parseOutcome('{"kind":"would_block","advisory":true}')).toEqual({
      kind: "would_block",
      advisory: true,
    });
    expect(parseOutcome('{"kind":"nope","advisory":true}')).toBeUndefined();
    expect(parseOutcome('{"kind":"passed"}')).toBeUndefined();
    expect(
      parseOutcome('{"kind":"incomplete","advisory":true,"unreviewed":"a.ts"}'),
    ).toBeUndefined();
    expect(parseOutcome('{"kind":"incomplete","advisory":true,"unreviewed":[1]}')).toBeUndefined();
    expect(parseOutcome("not json")).toBeUndefined();
    expect(parseOutcome(null)).toBeUndefined();
  });
});

describe("the evaluator and runEvaluation mark a review with no verdict", () => {
  it("records the planned files of a real timed-out review as unreviewed", async () => {
    vi.useFakeTimers();
    try {
      const hanging = { run: () => new Promise(() => {}) } as unknown as AiBinding;
      const pending = new LLMEvaluator(new WorkersAiProvider(hanging)).evaluate(
        CANARY_SOUND_DIFF,
        { evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }] },
        logger,
      );
      await vi.advanceTimersByTimeAsync(120_000);
      const timedOut = await pending;
      if (!timedOut.success) throw new Error("expected a failed-closed verdict");
      expect(timedOut.data.incomplete?.unreviewed).toEqual([
        "src/utils/clamp.ts",
        "tests/clamp.test.ts",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks an AI review that errored or threw, and stores it advisory", async () => {
    const errors: Evaluator = {
      evaluate: async () => ({ success: false, error: new Error("LLM error: boom") as never }),
    };
    const { evalRuns } = await runEvaluation(
      [{ type: "llm", evaluator: errors }],
      "diff",
      { evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL, advisory: true }] },
      logger,
    );
    const llm = evalRuns[0]?.result;
    expect(llm?.incomplete).toEqual({ unreviewed: [] });
    expect(llm?.advisory).toEqual({ verdictPassed: false });

    const { db } = withChange("chg_1");
    const recorded = await recordEvalRuns(db, logger, "chg_1", evalRuns);
    expect(recorded.success).toBe(true);
    const listed = await listEvalRuns(db, logger, "chg_1");
    if (!listed.success) throw listed.error;
    expect(listed.data[0]?.outcome).toEqual({ kind: "incomplete", advisory: true, unreviewed: [] });
  });

  it("leaves other evaluators' rows without an outcome", async () => {
    const passes: Evaluator = {
      evaluate: async () => ({ success: true, data: { score: 1, passed: true, reason: "ok" } }),
    };
    const { evalRuns } = await runEvaluation(
      [{ type: "diff", evaluator: passes }],
      "diff",
      { evaluators: [] },
      logger,
    );
    const { db } = withChange("chg_2");
    await recordEvalRuns(db, logger, "chg_2", evalRuns);
    const listed = await listEvalRuns(db, logger, "chg_2");
    if (!listed.success) throw listed.error;
    expect(listed.data[0]?.outcome).toBeUndefined();
  });
});

describe("the unreviewed files are shown (SI-114)", () => {
  const files = Array.from({ length: 11 }, (_, i) => `src/part-two/file-${i}.ts`);
  const run = {
    id: "evl_1",
    evaluatorType: "llm",
    score: 0,
    passed: true,
    reason:
      "Advisory, would have failed: LLM evaluator failed closed on part 2 of 2: no verdict within 120000ms",
    issues: ["Not reviewed (no verdict for part 2 of 2): src/part-two/file-0.ts, …"],
    ranAt: "2026-12-11T00:00:00.000Z",
    outcome: { kind: "incomplete" as const, advisory: true, unreviewed: files },
  };

  it("lists them on the change page, folding the rest, without repeating the evaluator's line", () => {
    const html = renderToString(
      <ChangeDetailPage
        change={{
          id: "chg_x",
          project: "p",
          workspace: "w",
          createdAt: "2026-12-11T00:00:00.000Z",
          status: "accepted",
        }}
        evalRuns={[run]}
        provenance={null}
        user={null}
      />,
    );
    expect(html).toContain("Not reviewed (11 files):");
    expect(html).toContain("src/part-two/file-0.ts");
    expect(html).toContain("<summary>3 more</summary>");
    expect(html).not.toContain("Not reviewed (no verdict for part 2 of 2)");
    expect(html).toContain("badge-incomplete");
  });

  it("names them in the pull request comment", () => {
    const report = buildEvaluationReport({ score: 0.5, passed: true }, [
      {
        evaluatorType: "llm",
        result: advisoryResult({
          score: 0,
          passed: false,
          reason: "LLM evaluator failed closed on part 2 of 2: no verdict within 120000ms",
          incomplete: { unreviewed: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"] },
        }),
      },
    ]);
    expect(report.results[0]?.outcome?.kind).toBe("incomplete");
    const body = buildEvaluationComment(report);
    expect(body).toContain("Not reviewed: a.ts, b.ts, c.ts and 2 more.");
    expect(body).toContain("⏸️ didn't finish");
  });

  it("says nothing extra when no files are recorded", () => {
    expect(
      unreviewedSentence({ kind: "incomplete", advisory: true, detail: "", unreviewed: [] }),
    ).toBe("");
  });
});
