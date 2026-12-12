/**
 * A file split across review parts is never called truncated or invalid
 * because a part showed only some of it (SI-106). On PR #614 the review twice
 * said a 745-line replay JSON file was truncated: the part it read ended in
 * the middle of the file.
 */
import { describe, expect, it, vi } from "vitest";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import type { LlmProvider, Message } from "../src/evaluation/llm-provider";
import { type ReviewFinding, dropCutFileClaims } from "../src/evaluation/review-findings";
import { planReview } from "../src/evaluation/review-plan";
import type { EvalPolicy } from "../src/evaluation/types";
import type { Logger } from "../src/utils/logger";
import { ok } from "../src/utils/result";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

/** A new JSON file of `entries` lines: one array, opened on the first line and closed on the last. */
function jsonFileDiff(path: string, entries: number): string {
  const body = ["["];
  for (let i = 0; i < entries; i++) {
    const comma = i < entries - 1 ? "," : "";
    body.push(`  {"turn": ${i}, "text": "${"recorded model output ".repeat(3)}"}${comma}`);
  }
  body.push("]");
  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "index 0000000..2222222",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${body.length} @@`,
    ...body.map((line) => `+${line}`),
  ].join("\n");
}

/** A small source file that fits in any part whole. */
function smallFileDiff(path: string): string {
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,1 +1,2 @@",
    " export const a = 1;",
    "+export const b = 2;",
  ].join("\n");
}

const REPLAY = "tests/review-eval/replays/run-614.json";

const finding = (file: string, title: string, severity = "blocker"): ReviewFinding => ({
  file,
  line: 3,
  severity: severity as ReviewFinding["severity"],
  category: "correctness",
  title,
  body: "The file stops before its closing bracket, so it is not valid JSON.",
  confidence: 0.95,
});

function policy(): EvalPolicy {
  return { evaluators: [{ type: "llm", maxDiffChars: 20_000, threshold: 0.7 }] };
}

function userMessages(provider: LlmProvider): string[] {
  const calls = (provider.run as ReturnType<typeof vi.fn>).mock.calls as [string, Message[]][];
  return calls.map(([, messages]) => messages.find((m) => m.role === "user")?.content ?? "");
}

/** A provider whose every part says the replay file is truncated, plus `extra` findings. */
function truncationProvider(extra: (diff: string) => ReviewFinding[] = () => []): LlmProvider {
  return {
    run: vi.fn(async (_model: string, messages: Message[]) => {
      const user = messages.find((m) => m.role === "user")?.content ?? "";
      const diff = user.split("Diff to review:\n")[1] ?? "";
      const findings = [
        ...(diff.includes(REPLAY) ? [finding(REPLAY, "JSON file is truncated")] : []),
        ...extra(diff),
      ];
      return ok({
        text: JSON.stringify({
          score: findings.length > 0 ? 0.2 : 0.95,
          summary: findings.length > 0 ? "Problems found." : "Fine.",
          findings,
        }),
        usage: { inputTokens: 1_000, outputTokens: 50 },
      });
    }),
  };
}

describe("planReview marks files split across parts as cut (SI-106)", () => {
  it("lists a split file as cut in every part that holds some of it, and a whole file in none", () => {
    const diff = `${[smallFileDiff("src/a.ts"), jsonFileDiff(REPLAY, 745)].join("\n")}\n`;
    const plan = planReview(diff, { windowChars: 20_000, budgetChars: 200_000, maxParts: 12 });
    const holding = plan.parts.filter((p) => p.text.includes(`+++ b/${REPLAY}`));
    expect(holding.length).toBeGreaterThan(1);
    for (const part of holding) expect(part.cut).toEqual([REPLAY]);
    for (const part of plan.parts) expect(part.cut).not.toContain("src/a.ts");
  });

  it("marks nothing as cut when the diff fits one call", () => {
    const plan = planReview(`${smallFileDiff("src/a.ts")}\n`, {
      windowChars: 20_000,
      budgetChars: 200_000,
      maxParts: 12,
    });
    expect(plan.parts.map((p) => p.cut)).toEqual([[]]);
  });
});

describe("dropCutFileClaims (SI-106)", () => {
  const cut = [REPLAY];

  it("drops truncation and validity claims on a cut file", () => {
    for (const title of [
      "JSON file is truncated",
      "Unterminated array at end of file",
      "Invalid JSON",
      "Missing closing bracket",
      "Unexpected end of input",
      "The JSON is malformed",
    ]) {
      const { kept, dropped } = dropCutFileClaims([{ ...finding(REPLAY, title), body: "" }], cut);
      expect({ title, kept: kept.length, dropped: dropped.length }).toEqual({
        title,
        kept: 0,
        dropped: 1,
      });
    }
  });

  it("matches the file however the finding names it", () => {
    for (const file of [REPLAY, `b/${REPLAY}`, `./${REPLAY}`]) {
      expect(dropCutFileClaims([finding(file, "Truncated file")], cut).dropped).toHaveLength(1);
    }
  });

  it("keeps other findings on a cut file", () => {
    const real = {
      ...finding(REPLAY, "Replay records the wrong model"),
      body: "Invalid input is accepted here.",
    };
    expect(dropCutFileClaims([real], cut).kept).toEqual([real]);
  });

  it("keeps the same claim on a file the part showed whole", () => {
    const whole = finding("src/fixtures/small.json", "JSON file is truncated");
    expect(dropCutFileClaims([whole], cut).kept).toEqual([whole]);
    expect(dropCutFileClaims([whole], []).kept).toEqual([whole]);
  });
});

describe("LLMEvaluator on a large JSON file split across parts (SI-106)", () => {
  it("tells each part which files it shows only some of", async () => {
    const provider = truncationProvider();
    const diff = `${[smallFileDiff("src/a.ts"), jsonFileDiff(REPLAY, 745)].join("\n")}\n`;
    await new LLMEvaluator(provider).evaluate(diff, policy(), logger);
    const holding = userMessages(provider).filter((u) => u.includes(`+++ b/${REPLAY}`));
    expect(holding.length).toBeGreaterThan(1);
    for (const user of holding) {
      expect(user).toContain(`Cut for length: this part shows only some lines of ${REPLAY}`);
      expect(user).toContain("Never report one of these files as truncated");
    }
    const whole = userMessages(provider).filter((u) => !u.includes(`+++ b/${REPLAY}`));
    for (const user of whole) expect(user).not.toContain("Cut for length");
  });

  it("passes when the only finding calls the cut file truncated", async () => {
    const provider = truncationProvider();
    const diff = `${[smallFileDiff("src/a.ts"), jsonFileDiff(REPLAY, 745)].join("\n")}\n`;
    const result = await new LLMEvaluator(provider).evaluate(diff, policy(), logger);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(true);
    expect(result.data.score).toBeGreaterThanOrEqual(0.7);
    expect((result.data.issues ?? []).join("\n")).not.toContain("truncated");
  });

  it("still fails on a real finding in the same part", async () => {
    const provider = truncationProvider((diff) =>
      diff.includes(REPLAY)
        ? [
            {
              ...finding(REPLAY, "Replay leaks a customer token", "major"),
              body: "A live token is recorded in the replay.",
            },
          ]
        : [],
    );
    const diff = `${[smallFileDiff("src/a.ts"), jsonFileDiff(REPLAY, 745)].join("\n")}\n`;
    const result = await new LLMEvaluator(provider).evaluate(diff, policy(), logger);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    const issues = (result.data.issues ?? []).join("\n");
    expect(issues).toContain("Replay leaks a customer token");
    expect(issues).not.toContain("JSON file is truncated");
  });

  it("keeps a truncation finding on a JSON file the review saw whole", async () => {
    const small = "tests/fixtures/small.json";
    const provider: LlmProvider = {
      run: vi.fn(async () =>
        ok({
          text: JSON.stringify({
            score: 0.2,
            summary: "Broken JSON.",
            findings: [finding(small, "JSON file is truncated")],
          }),
          usage: { inputTokens: 100, outputTokens: 20 },
        }),
      ),
    };
    const result = await new LLMEvaluator(provider).evaluate(
      `${jsonFileDiff(small, 3)}\n`,
      policy(),
      logger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect((result.data.issues ?? []).join("\n")).toContain("JSON file is truncated");
  });
});
