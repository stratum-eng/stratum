/**
 * `reviewPending` (SI-282): whether the latest evaluation still has an AI
 * review running, so an agent waits before it reads findings or promotes.
 */
import { describe, expect, it } from "vitest";
import { type EvalRun, reviewPending } from "../src/storage/eval-runs";

function run(
  roundId: string | undefined,
  evaluatorType: string,
  outcome?: EvalRun["outcome"],
): EvalRun {
  return {
    id: `evl_${Math.random().toString(16).slice(2)}`,
    changeId: "chg_1",
    evaluatorType,
    score: 1,
    passed: true,
    reason: "",
    ranAt: roundId?.split("#")[0] ?? "2026-12-16T10:00:00.000Z",
    ...(roundId !== undefined ? { roundId } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
  };
}

const PENDING = { kind: "pending", advisory: true } as const;
const DONE = { kind: "would_pass", advisory: true } as const;

describe("reviewPending", () => {
  it("is true while the newest round's review is pending", () => {
    expect(
      reviewPending([
        run("2026-12-16T10:00:00.000Z#evr_a", "secret_scan"),
        run("2026-12-16T10:00:00.000Z#evr_a", "llm", PENDING),
      ]),
    ).toBe(true);
  });

  it("is false once the review has an answer", () => {
    expect(reviewPending([run("2026-12-16T10:00:00.000Z#evr_a", "llm", DONE)])).toBe(false);
  });

  it("goes by the newest round only", () => {
    // An older round's review left pending doesn't count against a newer one.
    expect(
      reviewPending([
        run("2026-12-16T10:00:00.000Z#evr_a", "llm", PENDING),
        run("2026-12-16T11:00:00.000Z#evr_b", "llm", DONE),
      ]),
    ).toBe(false);
    // And a newer round still running counts, whatever came before.
    expect(
      reviewPending([
        run("2026-12-16T10:00:00.000Z#evr_a", "llm", DONE),
        run("2026-12-16T11:00:00.000Z#evr_b", "llm", PENDING),
      ]),
    ).toBe(true);
  });

  it("is false with no runs, and with no AI review in the policy", () => {
    expect(reviewPending([])).toBe(false);
    expect(reviewPending([run("2026-12-16T10:00:00.000Z#evr_a", "secret_scan")])).toBe(false);
  });

  it("groups rows from before round ids by when they ran", () => {
    expect(reviewPending([run(undefined, "llm", PENDING)])).toBe(true);
  });
});
