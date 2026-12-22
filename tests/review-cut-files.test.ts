/**
 * A file split across review parts is never called truncated or invalid
 * because a part showed only some of it (SI-106). On PR #614 the review twice
 * said a 745-line replay JSON file was truncated: the part it read ended in
 * the middle of the file.
 */
import { describe, expect, it, vi } from "vitest";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import type { LlmProvider, Message } from "../src/evaluation/llm-provider";
import { dropCutFileClaims, type ReviewFinding } from "../src/evaluation/review-findings";
import { pieceNewLineRange, planReview } from "../src/evaluation/review-plan";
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

/**
 * The last new-side line of the replay file a part shows. Parts are sent with
 * line numbers (a number and a tab before each added or unchanged line, a tab
 * before each removed one); without them, the line is read from the hunk and
 * continuation headers. Either way it is the line the model would cite.
 */
function lastReplayLine(diff: string): number | undefined {
  const at = diff.indexOf(`diff --git a/${REPLAY}`);
  if (at === -1) return undefined;
  const next = diff.indexOf("\ndiff --git ", at + 1);
  const file = diff.slice(at, next === -1 ? undefined : next).replace(/^\d*\t/gm, "");
  return pieceNewLineRange(file)?.last;
}

/** Whether a part shows the replay file's closing bracket. */
const showsClosingBracket = (diff: string) => /^(?:\d+\t)?\+\]$/m.test(diff);

/**
 * A provider that, like the model on PR #614, calls the replay file truncated
 * at the last line a part shows whenever the part stops before the file's
 * closing bracket, plus any `extra` findings.
 */
function truncationProvider(
  extra: (diff: string) => ReviewFinding[] = () => [],
  score = 0.2,
): LlmProvider {
  return {
    run: vi.fn(async (_model: string, messages: Message[]) => {
      const user = messages.find((m) => m.role === "user")?.content ?? "";
      const diff = user.split("Diff to review:\n")[1] ?? "";
      const last = lastReplayLine(diff);
      const endsMidFile = last !== undefined && !showsClosingBracket(diff);
      const findings = [
        ...(endsMidFile ? [{ ...finding(REPLAY, "JSON file is truncated"), line: last }] : []),
        ...extra(diff),
      ];
      return ok({
        text: JSON.stringify({
          score: findings.length > 0 ? score : 0.95,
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
    for (const part of holding) expect(part.cut.map((c) => c.path)).toEqual([REPLAY]);
    for (const part of plan.parts) {
      expect(part.cut.map((c) => c.path)).not.toContain("src/a.ts");
    }
    // Each edge is where a part's view stops short: the last line it shows
    // before a later part, the first line it shows after an earlier one.
    // Each part holds one piece of the file here, so its range is the piece's.
    const lastLine = 747;
    for (const part of holding) {
      const piece = part.text.slice(part.text.indexOf(`diff --git a/${REPLAY}`));
      const range = pieceNewLineRange(piece);
      expect(range).not.toBeNull();
      if (!range) continue;
      const expected = [
        ...(range.first > 1 ? [{ side: "start", line: range.first }] : []),
        ...(range.last < lastLine ? [{ side: "stop", line: range.last }] : []),
      ];
      expect(part.cut[0]?.edges).toEqual(expected);
    }
  });

  it("puts no edge between two pieces of a file that share a part", () => {
    // Two hunks far apart in one file, each larger than half the window, so
    // the file splits into pieces and some pieces land in the same part.
    const at2 = "@".repeat(2);
    const hunk = (start: number, lines: number) => [
      `${at2} -${start},0 +${start},${lines} ${at2}`,
      ...Array.from({ length: lines }, (_, k) => `+line ${start + k} ${"x".repeat(60)}`),
    ];
    const path = "data/two-hunks.json";
    const diff = `${[
      `diff --git a/${path} b/${path}`,
      "index 1111111..2222222 100644",
      `--- a/${path}`,
      `+++ b/${path}`,
      ...hunk(1, 100),
      ...hunk(1000, 100),
      ...hunk(5000, 100),
    ].join("\n")}\n`;
    const plan = planReview(diff, { windowChars: 15_000, budgetChars: 200_000, maxParts: 12 });
    const edges = plan.parts.flatMap((p) => p.cut.flatMap((c) => c.edges));
    const holding = plan.parts.filter((p) => p.cut.length > 0);
    expect(holding.length).toBeGreaterThan(1);
    // Every edge sits where the next or previous piece is in another part.
    for (const part of holding) {
      for (const edge of part.cut[0]?.edges ?? []) {
        const shown = part.text.match(new RegExp(`^\\+line ${edge.line} `, "m"));
        expect(shown).not.toBeNull();
      }
    }
    // A part holding the whole file's pieces back to back has no edges.
    expect(edges.length).toBeLessThanOrEqual(2 * (holding.length - 1));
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
  const cut = [{ path: REPLAY, edges: [{ side: "stop" as const, line: 240 }] }];
  const at = (title: string, line: number, file = REPLAY): ReviewFinding => ({
    ...finding(file, title),
    body: "",
    line,
  });

  it("drops truncation and validity claims at the edge of what the part showed", () => {
    for (const title of [
      "JSON file is truncated",
      "Unterminated array at end of file",
      "Invalid JSON",
      "Missing closing bracket",
      "Unexpected end of JSON input",
      "The JSON is malformed",
    ]) {
      const { kept, dropped } = dropCutFileClaims([at(title, 240)], cut);
      expect({ title, kept: kept.length, dropped: dropped.length }).toEqual({
        title,
        kept: 0,
        dropped: 1,
      });
    }
    // A few lines inside the edge, or past it where the model thinks the file ends.
    expect(dropCutFileClaims([at("Truncated file", 231)], cut).dropped).toHaveLength(1);
    expect(dropCutFileClaims([at("Truncated file", 262)], cut).dropped).toHaveLength(1);
    expect(
      dropCutFileClaims([{ ...at("Truncated file", 200), endLine: 241 }], cut).dropped,
    ).toHaveLength(1);
    // Too far inside the part, or far past the edge, it is not about the edge.
    expect(dropCutFileClaims([at("Truncated file", 225)], cut).kept).toHaveLength(1);
    expect(dropCutFileClaims([at("Truncated file", 400)], cut).kept).toHaveLength(1);
    // A start edge mirrors it: the first lines shown, or a little before them.
    const start = [{ path: REPLAY, edges: [{ side: "start" as const, line: 241 }] }];
    expect(dropCutFileClaims([at("Truncated file", 245)], start).dropped).toHaveLength(1);
    expect(dropCutFileClaims([at("Truncated file", 300)], start).kept).toHaveLength(1);
  });

  it("matches the file however the finding names it", () => {
    for (const file of [REPLAY, `b/${REPLAY}`, `./${REPLAY}`]) {
      expect(dropCutFileClaims([at("Truncated file", 240, file)], cut).dropped).toHaveLength(1);
    }
  });

  it("keeps a claim in the middle of what the part showed", () => {
    const real = at("The parser truncates user input before it is authenticated", 120);
    expect(dropCutFileClaims([real], cut).kept).toEqual([real]);
  });

  it("keeps behavior that only sounds like a cut file, at the edge of a cut source file", () => {
    const source = "src/storage/huge-module.ts";
    const sourceCut = [{ path: source, edges: [{ side: "stop" as const, line: 240 }] }];
    for (const title of [
      "The endpoint accepts invalid JSON",
      "Session token truncation before the comparison",
      "Unclosed resource when the read throws",
      "Accepts an invalid object as config",
      "A short request body makes the parser return unexpected end of input",
      "The export writes a truncated file when the stream errors",
      "The cache file is truncated on every restart",
    ]) {
      const real = at(title, 240, source);
      expect({ title, kept: dropCutFileClaims([real], sourceCut).kept }).toEqual({
        title,
        kept: [real],
      });
    }
    // The same window does cut a source file's text short, and says so.
    for (const title of ["Unterminated string literal", "Missing closing brace"]) {
      expect(dropCutFileClaims([at(title, 240, source)], sourceCut).dropped).toHaveLength(1);
    }
  });

  it("keeps a parser's behavior described on a cut data file", () => {
    const real = at("The parser returns unexpected end of input for an empty record", 240);
    expect(dropCutFileClaims([real], cut).kept).toEqual([real]);
  });

  it("strips a diff prefix only when the path as given names no cut file", () => {
    const prefixed = [{ path: "a/settings.json", edges: [{ side: "stop" as const, line: 240 }] }];
    // A whole settings.json is not the cut a/settings.json directory file.
    const whole = at("Invalid JSON", 240, "settings.json");
    expect(dropCutFileClaims([whole], prefixed).kept).toEqual([whole]);
    // The cut a/settings.json, named as it is, is matched.
    expect(
      dropCutFileClaims([at("Invalid JSON", 240, "a/settings.json")], prefixed).dropped,
    ).toHaveLength(1);
    // A diff prefix on the cut replay is still taken off.
    expect(dropCutFileClaims([at("Invalid JSON", 240, `b/${REPLAY}`)], cut).dropped).toHaveLength(
      1,
    );
  });

  it("keeps a title that describes what code does, on any cut file", () => {
    for (const [title, file] of [
      ["Parser reports a missing closing brace for malformed input", "src/big.ts"],
      ["The loader accepts invalid JSON", REPLAY],
      ["Invalid JSON accepted by endpoint", REPLAY],
    ] as const) {
      const real = at(title, 240, file);
      const cutHere = [{ path: file, edges: [{ side: "stop" as const, line: 240 }] }];
      expect(dropCutFileClaims([real], cutHere).kept).toEqual([real]);
    }
  });

  it("keeps a claim with only an end line", () => {
    const { line: _line, ...noLine } = at("JSON file is truncated", 240);
    const endOnly = { ...noLine, endLine: 240 };
    expect(dropCutFileClaims([endOnly], cut).kept).toEqual([endOnly]);
  });

  it("keeps a claim that names no line", () => {
    const { line: _line, ...noLine } = at("JSON file is truncated", 240);
    expect(dropCutFileClaims([noLine], cut).kept).toEqual([noLine]);
  });

  it("keeps other findings at the edge of a cut file", () => {
    const real = {
      ...at("Replay records the wrong model", 240),
      body: "Invalid input is accepted.",
    };
    expect(dropCutFileClaims([real], cut).kept).toEqual([real]);
  });

  it("keeps the same claim on a file the part showed whole", () => {
    const whole = at("JSON file is truncated", 240, "src/fixtures/small.json");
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
    // The model did report it, and the review dropped it.
    expect(logger.info).toHaveBeenCalledWith(
      "Dropped findings that judged a file cut for length",
      expect.objectContaining({ dropped: 1 }),
    );
    expect((result.data.issues ?? []).join("\n")).not.toContain("truncated");
    // The part's own summary cited only the dropped finding, so it gives way.
    expect(result.data.reason).not.toContain("Problems found.");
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

  it("still fails a part whose low score had nothing to do with a dropped claim", async () => {
    // A minor claim never failed the part, so dropping it frees nothing: the
    // part's own score still sits under the threshold and fails the change.
    const provider: LlmProvider = {
      run: vi.fn(async (_model: string, messages: Message[]) => {
        const user = messages.find((m) => m.role === "user")?.content ?? "";
        const diff = user.split("Diff to review:\n")[1] ?? "";
        const last = lastReplayLine(diff);
        const findings =
          last !== undefined && !showsClosingBracket(diff)
            ? [{ ...finding(REPLAY, "JSON file is truncated", "minor"), line: last }]
            : [];
        return ok({
          text: JSON.stringify({ score: 0.2, summary: "Not confident in this change.", findings }),
          usage: { inputTokens: 1_000, outputTokens: 50 },
        });
      }),
    };
    const diff = `${[smallFileDiff("src/a.ts"), jsonFileDiff(REPLAY, 745)].join("\n")}\n`;
    const result = await new LLMEvaluator(provider).evaluate(diff, policy(), logger);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.score).toBeLessThan(0.7);
  });

  it("keeps a part's low score when it reports anything besides the dropped claim", async () => {
    // The model's low score may be for the other finding, so the part is not
    // raised to the threshold, and the change fails on that score.
    const provider = truncationProvider((diff) =>
      lastReplayLine(diff) !== undefined && !showsClosingBracket(diff)
        ? [
            {
              ...finding(REPLAY, "Replay timestamps are not monotonic", "minor"),
              body: "Turns 3 and 4 share a timestamp.",
              line: 10,
            },
          ]
        : [],
    );
    const diff = `${[smallFileDiff("src/a.ts"), jsonFileDiff(REPLAY, 745)].join("\n")}\n`;
    const result = await new LLMEvaluator(provider).evaluate(diff, policy(), logger);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.score).toBeLessThan(0.7);
    const issues = (result.data.issues ?? []).join("\n");
    expect(issues).toContain("Replay timestamps are not monotonic");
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
