import { describe, expect, it, vi } from "vitest";
import type { LlmProvider, Message } from "../src/evaluation/llm-provider";
import { verifyFindings } from "../src/evaluation/review-verify";
import { ok } from "../src/utils/result";

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,2 @@",
  " keep",
  "-old",
  "+new",
].join("\n");

function provider(answer: unknown): LlmProvider & { run: ReturnType<typeof vi.fn> } {
  return {
    run: vi.fn(async () =>
      ok({
        text: typeof answer === "string" ? answer : JSON.stringify(answer),
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
    ),
  };
}

const review = {
  score: 0.2,
  passed: false,
  reason: "two problems",
  issues: [
    "[major] src/a.ts:2 Off by one: the loop stops early (correctness, confidence 0.8)",
    "[minor] src/a.ts:9 Speculative: might be slow (performance, confidence 0.4)",
    "Review covered 1 of 1 files.",
  ],
};

describe("verifyFindings", () => {
  it("keeps what the verifier confirms, with its place, and keeps the evaluator's notes", async () => {
    const p = provider({
      score: 0.3,
      summary: "One real bug.",
      findings: [
        {
          file: "src/a.ts",
          line: 2,
          severity: "major",
          category: "correctness",
          title: "Off by one",
          body: "The loop stops early.",
          confidence: 0.9,
        },
      ],
    });
    const result = await verifyFindings(p, "m", DIFF, review, { title: "Fix loop" });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.reason).toBe("One real bug.");
    expect(result.data.issues).toEqual([
      expect.stringMatching(/^\[major\] src\/a\.ts:2 Off by one/),
      "Review covered 1 of 1 files.",
    ]);
    const [, messages] = p.run.mock.calls[0] as [string, Message[]];
    const user = messages.find((m) => m.role === "user")?.content ?? "";
    expect(user).toContain("2\t+new");
    expect(user).toContain("1. [major] src/a.ts:2 Off by one");
    expect(user).not.toContain("Review covered");
    expect(user).toContain("Fix loop");
  });

  it("passes the change when the verifier confirms nothing blocking", async () => {
    const p = provider({ score: 0.9, summary: "Nothing holds up.", findings: [] });
    const result = await verifyFindings(p, "m", DIFF, review, undefined);
    expect(result.success && result.data.passed).toBe(true);
  });

  it("makes no call when the review found nothing", async () => {
    const p = provider({ score: 1, summary: "x", findings: [] });
    const clean = { score: 1, passed: true, reason: "fine", issues: [] };
    const result = await verifyFindings(p, "m", DIFF, clean, undefined);
    expect(result).toEqual(ok(clean));
    expect(p.run).not.toHaveBeenCalled();
  });

  it("is an error, not a pass, when the verifier's answer cannot be read", async () => {
    const result = await verifyFindings(provider("not json"), "m", DIFF, review, undefined);
    expect(result.success).toBe(false);
  });
});
