import { describe, expect, it, vi } from "vitest";
import { AI_LIMIT_REACHED_REASON, AiLimitReachedError } from "../src/evaluation/ai-limit";
import { numberDiffLines } from "../src/evaluation/diff-lines";
import {
  DEFAULT_LLM_DIFF_WINDOW_CHARS,
  LLM_REVIEW_CONCURRENCY,
  MAX_LLM_REVIEW_CHARS,
  MAX_LLM_REVIEW_PARTS,
  llmReviewBudgetChars,
} from "../src/evaluation/limits";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import type { LlmProvider, LlmResponse, Message } from "../src/evaluation/llm-provider";
import { LlmProviderResponseError } from "../src/evaluation/llm-provider";
import { sanitizeLlmConfig } from "../src/evaluation/policy-loader";
import type { EvalPolicy, LlmEvaluatorConfig } from "../src/evaluation/types";
import { ExternalServiceError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { type Result, err, ok } from "../src/utils/result";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

/** A git-style diff adding `lines` lines of `width` characters to `path`. */
function fileDiff(path: string, lines: number, width = 80): string {
  const out = [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
  ];
  for (let start = 0; start < lines; start += 40) {
    const count = Math.min(40, lines - start);
    out.push(`@@ -${start + 1},0 +${start + 1},${count} @@`);
    for (let i = 0; i < count; i++) {
      const text = `${path}:${start + i}:`;
      out.push(`+${text}${"x".repeat(Math.max(0, width - text.length))}`);
    }
  }
  return out.join("\n");
}

const joinDiff = (...files: string[]) => `${files.join("\n")}\n`;

const verdict = (score: number, passed: boolean, reason: string, issues?: string[]) =>
  JSON.stringify({ score, passed, reason, ...(issues ? { issues } : {}) });

/** The diff text a user message carries. */
function sentDiff(messages: Message[]): string {
  return messages.find((m) => m.role === "user")?.content.split("Diff to review:\n")[1] ?? "";
}

/**
 * A provider that answers each call with `answer(diff, callIndex)` and records
 * what it was sent and how many calls were in flight at once.
 */
function scriptedProvider(
  answer: (diff: string, call: number) => Result<LlmResponse, ExternalServiceError> | string,
) {
  const sent: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const provider: LlmProvider = {
    run: vi.fn(async (_model: string, messages: Message[]) => {
      const call = sent.length;
      const diff = sentDiff(messages);
      sent.push(diff);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      const a = answer(diff, call);
      if (typeof a === "string") {
        return ok({ text: a, usage: { inputTokens: 1_000, outputTokens: 50 } });
      }
      return a;
    }),
  };
  return { provider, sent, maxInFlight: () => maxInFlight };
}

/** Every file path the provider was sent a diff for. */
function sentPaths(provider: LlmProvider): string[] {
  const calls = (provider.run as ReturnType<typeof vi.fn>).mock.calls as [string, Message[]][];
  return calls.flatMap(([, messages]) =>
    [...sentDiff(messages).matchAll(/^diff --git a\/(\S+) /gm)].map((m) => m[1] as string),
  );
}

function policy(llm: Partial<LlmEvaluatorConfig> = {}): EvalPolicy {
  return { evaluators: [{ type: "llm", ...llm }] };
}

/** 30 source files of ~11 KB each plus a ~100 KB lockfile: about 440 KB. */
function bigDiff(): string {
  const files = Array.from({ length: 30 }, (_, i) =>
    fileDiff(`src/module-${String(i).padStart(2, "0")}.ts`, 140),
  );
  return joinDiff(fileDiff("package-lock.json", 1_200), ...files);
}

describe("LLMEvaluator — review in parts (SI-34)", () => {
  it("reviews a >400 KB diff whole, in parts no larger than the window", async () => {
    const diff = bigDiff();
    expect(diff.length).toBeGreaterThan(400_000);
    const { provider, sent, maxInFlight } = scriptedProvider(() => verdict(0.9, true, "Fine."));
    const result = await new LLMEvaluator(provider).evaluate(
      diff,
      policy({ maxDiffChars: 48_000 }),
      logger,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(true);
    for (const part of sent) expect(part.length).toBeLessThanOrEqual(48_000);
    expect(sent.length).toBeLessThanOrEqual(MAX_LLM_REVIEW_PARTS);
    expect(maxInFlight()).toBeLessThanOrEqual(LLM_REVIEW_CONCURRENCY);
    // Every line of every source file reached the model; none of the lockfile did.
    const all = sent.join("\n");
    for (let i = 0; i < 30; i++) {
      const path = `src/module-${String(i).padStart(2, "0")}.ts`;
      expect(all).toContain(`+${path}:139:`);
    }
    expect(all).not.toContain("+package-lock.json:");
    expect(result.data.reason).toContain("Reviewed all 30 files");
    expect(result.data.reason).toContain(`in ${sent.length} parts`);
    expect(result.data.reason).toContain("package-lock.json");
    // One summed sample of the reported counts.
    expect(result.data.costs).toEqual([{ kind: "llm_tokens", quantity: sent.length * 1_050 }]);
  });

  it("never passes a >400 KB diff the budget could not cover, and names what was left", async () => {
    const files = [
      fileDiff("docs/huge-guide.md", 2_000),
      ...Array.from({ length: 22 }, (_, i) => fileDiff(`src/core-${i}.ts`, 150)),
    ];
    const diff = joinDiff(...files);
    expect(diff.length).toBeGreaterThan(400_000);
    const { provider, sent } = scriptedProvider(() => verdict(0.95, true, "Looks right."));
    const result = await new LLMEvaluator(provider).evaluate(
      diff,
      policy({ maxDiffChars: 48_000, maxReviewChars: 300_000, threshold: 0.6 }),
      logger,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.score).toBeLessThan(0.6);
    expect(result.data.reason.startsWith("Partial review, a person must review the rest.")).toBe(
      true,
    );
    expect(result.data.reason).toContain("docs/huge-guide.md");
    expect(
      result.data.issues?.some(
        (i) =>
          (i.startsWith("Not reviewed") || i.startsWith("Reviewed only in part")) &&
          i.includes("docs/huge-guide.md"),
      ),
    ).toBe(true);
    // Source went first: all of it was read before the budget ran out on the docs.
    const all = sent.join("\n");
    for (let i = 0; i < 22; i++) expect(all).toContain(`+src/core-${i}.ts:149:`);
    expect(sent.reduce((n, s) => n + s.length, 0)).toBeLessThanOrEqual(300_000 + sent.length);
  });

  it("fails the change when any one part fails, with that part's reason", async () => {
    const diff = joinDiff(fileDiff("src/a.ts", 300), fileDiff("src/b.ts", 300));
    const { provider } = scriptedProvider((d) =>
      d.includes("+src/b.ts:")
        ? verdict(0.2, false, "src/b.ts drops the lock.", ["race in b"])
        : verdict(0.9, true, "a is fine."),
    );
    const result = await new LLMEvaluator(provider).evaluate(
      diff,
      policy({ maxDiffChars: 20_000 }),
      logger,
    );
    expect(result.success && result.data.passed).toBe(false);
    if (!result.success) return;
    expect(result.data.score).toBe(0.2);
    expect(result.data.reason.startsWith("src/b.ts drops the lock.")).toBe(true);
    expect(result.data.issues).toContain("race in b");
  });

  it("fails closed on an unreadable part and stops calling after that wave", async () => {
    const files = Array.from({ length: 6 }, (_, i) => fileDiff(`src/f${i}.ts`, 200));
    const { provider, sent } = scriptedProvider((_d, call) =>
      call === 1 ? "LGTM" : verdict(0.9, true, "ok"),
    );
    const result = await new LLMEvaluator(provider).evaluate(
      joinDiff(...files),
      policy({ maxDiffChars: 20_000 }),
      logger,
    );
    expect(sent).toHaveLength(LLM_REVIEW_CONCURRENCY);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.score).toBe(0);
    expect(result.data.reason).toBe(
      "LLM evaluator failed closed on part 2 of 6: response was not valid JSON",
    );
    expect(result.data.costs).toEqual([
      { kind: "llm_tokens", quantity: LLM_REVIEW_CONCURRENCY * 1_050 },
    ]);
  });

  it("names the files no part read when a wave stops the review", async () => {
    const files = Array.from({ length: 6 }, (_, i) => fileDiff(`src/f${i}.ts`, 200));
    const { provider } = scriptedProvider((_d, call) =>
      call === 1 ? "LGTM" : verdict(0.9, true, "ok"),
    );
    const result = await new LLMEvaluator(provider).evaluate(
      joinDiff(...files),
      policy({ maxDiffChars: 20_000 }),
      logger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.issues).toContain(
      "Not reviewed (no verdict for parts 2, 5, 6 of 6): src/f1.ts, src/f4.ts, src/f5.ts",
    );
    expect(result.data.issues?.some((i) => i.startsWith("Reviewed in full"))).toBe(false);
  });

  it("names the files no part read when a provider error stops the review", async () => {
    const files = Array.from({ length: 5 }, (_, i) => fileDiff(`src/f${i}.ts`, 200));
    const { provider } = scriptedProvider((_d, call) =>
      call === 0
        ? err(new ExternalServiceError("LLM", "connection reset"))
        : verdict(1, true, "ok"),
    );
    const result = await new LLMEvaluator(provider).evaluate(
      joinDiff(...files),
      policy({ maxDiffChars: 20_000 }),
      logger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.issues).toEqual([
      "Not reviewed (no verdict for parts 1, 5 of 5): src/f0.ts, src/f4.ts",
    ]);
  });

  it("says a spend-limit refusal in plain words, whichever part it stopped, and asks nothing more", async () => {
    const files = Array.from({ length: 5 }, (_, i) => fileDiff(`src/f${i}.ts`, 200));
    const { provider } = scriptedProvider((_d, call) =>
      call === 1
        ? err(new AiLimitReachedError() as unknown as ExternalServiceError)
        : verdict(1, true, "ok"),
    );
    const result = await new LLMEvaluator(provider).evaluate(
      joinDiff(...files),
      policy({ maxDiffChars: 20_000 }),
      logger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.reason).toBe(AI_LIMIT_REACHED_REASON);
    expect(result.data.incomplete).toBeDefined();
    // The wave that hit the limit is the last one sent.
    const calls = (provider.run as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(calls).toBeLessThanOrEqual(LLM_REVIEW_CONCURRENCY);
  });

  it("explains a failing verdict with the part that rejected it, not a lower passing one", async () => {
    const diff = joinDiff(fileDiff("src/a.ts", 300), fileDiff("src/b.ts", 300));
    const { provider } = scriptedProvider((d) =>
      d.includes("+src/b.ts:")
        ? verdict(0.9, false, "src/b.ts breaks the contract.")
        : verdict(0.75, true, "a is fine."),
    );
    const result = await new LLMEvaluator(provider).evaluate(
      diff,
      policy({ maxDiffChars: 20_000 }),
      logger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.score).toBe(0.75);
    expect(result.data.reason.startsWith("src/b.ts breaks the contract.")).toBe(true);
  });

  it("starts no wave after the review's deadline, even after a slow start", async () => {
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const files = Array.from({ length: 6 }, (_, i) => fileDiff(`src/f${i}.ts`, 200));
      const { provider, sent } = scriptedProvider((_d, call) => {
        if (call === 0) clock += 10_000_000;
        return verdict(1, true, "ok");
      });
      const result = await new LLMEvaluator(provider).evaluate(
        joinDiff(...files),
        policy({ maxDiffChars: 20_000 }),
        logger,
      );
      expect(sent).toHaveLength(LLM_REVIEW_CONCURRENCY);
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.data.passed).toBe(false);
      expect(result.data.reason).toMatch(
        /^LLM evaluator failed closed on part 5 of 6: the review's deadline of \d+ms passed before this part could start$/,
      );
      expect(result.data.issues).toContain(
        "Not reviewed (no verdict for parts 5, 6 of 6): src/f4.ts, src/f5.ts",
      );
    } finally {
      now.mockRestore();
    }
  });

  it("keeps the ignore globs out of the policy the model reads", async () => {
    const ignore = Array.from({ length: 50 }, (_, i) => `generated-${i}/${"x".repeat(180)}/`);
    const { provider } = scriptedProvider(() => verdict(1, true, "fine"));
    const result = await new LLMEvaluator(provider).evaluate(
      fileDiff("src/a.ts", 3),
      policy({ ignore }),
      logger,
    );
    expect(result.success && result.data.passed).toBe(true);
    const messages = vi.mocked(provider.run).mock.calls[0]?.[1] ?? [];
    const user = messages.find((m) => m.role === "user")?.content ?? "";
    expect(user).not.toContain("generated-0/");
  });

  it("reports a provider error on one part as a failing verdict that keeps the others' cost", async () => {
    const files = Array.from({ length: 3 }, (_, i) => fileDiff(`src/f${i}.ts`, 200));
    const { provider } = scriptedProvider((_d, call) =>
      call === 2
        ? err(new ExternalServiceError("LLM", "connection reset"))
        : verdict(1, true, "ok"),
    );
    const result = await new LLMEvaluator(provider).evaluate(
      joinDiff(...files),
      policy({ maxDiffChars: 20_000 }),
      logger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.reason).toMatch(/^LLM evaluator error on part 3 of 3: /);
    expect(result.data.costs).toEqual([{ kind: "llm_tokens", quantity: 2 * 1_050 }]);
  });

  it("names the part a truncated provider answer came from", async () => {
    const files = Array.from({ length: 2 }, (_, i) => fileDiff(`src/f${i}.ts`, 200));
    const { provider } = scriptedProvider((_d, call) =>
      call === 0
        ? err(
            new LlmProviderResponseError("verdict truncated at the token cap", undefined, {
              inputTokens: 900,
              outputTokens: 256,
            }) as unknown as ExternalServiceError,
          )
        : verdict(1, true, "ok"),
    );
    const result = await new LLMEvaluator(provider).evaluate(
      joinDiff(...files),
      policy({ maxDiffChars: 20_000 }),
      logger,
    );
    expect(result.success && result.data.reason).toBe(
      "LLM evaluator error on part 1 of 2: verdict truncated at the token cap",
    );
    if (result.success) {
      expect(result.data.costs).toEqual([{ kind: "llm_tokens", quantity: 1_156 + 1_050 }]);
    }
  });

  it("spends nothing on a change made only of generated files", async () => {
    const { provider, sent } = scriptedProvider(() => verdict(0, false, "unused"));
    const result = await new LLMEvaluator(provider).evaluate(
      joinDiff(fileDiff("package-lock.json", 500), fileDiff("worker-configuration.d.ts", 40)),
      policy(),
      logger,
    );
    expect(sent).toHaveLength(0);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(true);
    expect(result.data.reason).toBe(
      "No AI review needed: every changed file is generated, vendored or ignored by policy (package-lock.json, worker-configuration.d.ts).",
    );
    expect(result.data.costs).toBeUndefined();
  });

  it("reviews dist/ and vendor/ files when the policy turns the built-in list off (SI-84)", async () => {
    const diff = joinDiff(
      fileDiff("dist/app.js", 20),
      fileDiff("vendor/lib.js", 20),
      fileDiff("package-lock.json", 20),
    );
    const kept = scriptedProvider(() => verdict(1, true, "ok"));
    await new LLMEvaluator(kept.provider).evaluate(diff, policy(), logger);
    expect(kept.sent).toHaveLength(0);

    const off = scriptedProvider(() => verdict(1, true, "ok"));
    await new LLMEvaluator(off.provider).evaluate(diff, policy({ defaultIgnore: false }), logger);
    expect(sentPaths(off.provider)).toEqual(["dist/app.js", "vendor/lib.js", "package-lock.json"]);

    // Off, with the project's own list in its place.
    const replaced = scriptedProvider(() => verdict(1, true, "ok"));
    await new LLMEvaluator(replaced.provider).evaluate(
      diff,
      policy({ defaultIgnore: false, ignore: ["package-lock.json"] }),
      logger,
    );
    expect(sentPaths(replaced.provider)).toEqual(["dist/app.js", "vendor/lib.js"]);
  });

  it("tells each part's model its scope and the files it holds", async () => {
    const { provider } = scriptedProvider(() => verdict(1, true, "ok"));
    await new LLMEvaluator(provider).evaluate(
      joinDiff(fileDiff("src/a.ts", 200), fileDiff("src/b.ts", 200), fileDiff("yarn.lock", 10)),
      policy({ maxDiffChars: 20_000 }),
      logger,
    );
    const calls = (provider.run as ReturnType<typeof vi.fn>).mock.calls as [string, Message[]][];
    const first = calls[0]?.[1].find((m) => m.role === "user")?.content ?? "";
    expect(first).toContain("Review scope: part 1 of 2 of this change's diff, split by file.");
    expect(first).toContain("Files in this part: src/a.ts");
    expect(first).toContain("Left out of review as generated, vendored or ignored: yarn.lock");
  });

  it("shows every part the change's intent, after the policy and before the part's scope", async () => {
    const { provider } = scriptedProvider(() => verdict(1, true, "ok"));
    await new LLMEvaluator(provider).evaluate(
      joinDiff(fileDiff("src/a.ts", 200), fileDiff("src/b.ts", 200)),
      policy({ maxDiffChars: 20_000 }),
      logger,
      { change: { title: "Add the widget", description: "Adds it." } },
    );
    const calls = (provider.run as ReturnType<typeof vi.fn>).mock.calls as [
      string,
      Message[],
      { maxOutputTokens?: number; jsonSchema?: unknown }?,
    ][];
    expect(calls).toHaveLength(2);
    for (const [, messages, options] of calls) {
      const user = messages.find((m) => m.role === "user")?.content ?? "";
      const policyAt = user.indexOf("Policy context:");
      const intentAt = user.indexOf("Title: Add the widget");
      const scopeAt = user.indexOf("Review scope:");
      expect(policyAt).toBe(0);
      expect(intentAt).toBeGreaterThan(policyAt);
      expect(scopeAt).toBeGreaterThan(intentAt);
      expect(options?.maxOutputTokens).toBe(3_000);
      expect(options?.jsonSchema).toBeDefined();
    }
  });

  it("gives every part the project's review guidance and lists its notes once", async () => {
    const { provider } = scriptedProvider(() => verdict(1, true, "ok"));
    const result = await new LLMEvaluator(provider).evaluate(
      joinDiff(fileDiff("src/a.ts", 200), fileDiff("src/b.ts", 200)),
      {
        ...policy({ maxDiffChars: 20_000 }),
        review: { instructions: "Prefer Result over throwing.", notes: ["a note"] },
      },
      logger,
    );
    const calls = (provider.run as ReturnType<typeof vi.fn>).mock.calls as [string, Message[]][];
    expect(calls).toHaveLength(2);
    for (const [, messages] of calls) {
      const user = messages.find((m) => m.role === "user")?.content ?? "";
      expect(user).toContain("Prefer Result over throwing.");
      expect(user.indexOf("Prefer Result")).toBeLessThan(user.indexOf("Review scope:"));
      expect(user).not.toContain('"review"');
    }
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect((result.data.issues ?? []).filter((i) => i === "Review guidance: a note")).toHaveLength(
      1,
    );
  });

  it("passes a named check only when every part passes it, and says which part failed it", async () => {
    const { provider } = scriptedProvider((diff) =>
      JSON.stringify({
        score: 0.9,
        summary: "Fine.",
        findings: [],
        checks: [
          diff.includes("src/b.ts")
            ? { name: "docs", passed: false, reason: "No docs for the new route." }
            : { name: "docs", passed: true, reason: "Nothing to document here." },
        ],
      }),
    );
    const result = await new LLMEvaluator(provider).evaluate(
      joinDiff(fileDiff("src/a.ts", 200), fileDiff("src/b.ts", 200)),
      {
        ...policy({ maxDiffChars: 20_000, threshold: 0.7 }),
        review: { checks: [{ name: "docs", mode: "error", instructions: "Docs updated." }] },
      },
      logger,
    );
    const calls = (provider.run as ReturnType<typeof vi.fn>).mock.calls as [string, Message[]][];
    for (const [, messages] of calls) {
      const user = messages.find((m) => m.role === "user")?.content ?? "";
      expect(user).toContain("Answer each named check for the whole change");
      expect(user).toContain("Every file this change touches: src/a.ts, src/b.ts");
    }
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.score).toBeLessThan(0.7);
    const checkLines = (result.data.issues ?? []).filter((i) => i.startsWith("[check docs:"));
    expect(checkLines).toEqual([
      "[check docs: failed (error)] Part 2 of 2: No docs for the new route.",
    ]);
  });

  it("reports declared checks as failed when every file was left out", async () => {
    const { provider } = scriptedProvider(() => verdict(1, true, "unused"));
    const result = await new LLMEvaluator(provider).evaluate(
      joinDiff(fileDiff("package-lock.json", 10)),
      {
        ...policy(),
        review: { checks: [{ name: "docs", mode: "warning", instructions: "Docs updated." }] },
      },
      logger,
    );
    expect(provider.run).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(true);
    expect(result.data.issues?.[0]).toMatch(
      /^\[check docs: failed \(warning\)\] Not evaluated: every changed file/,
    );
  });

  it("on a follow-up in parts, an earlier finding any part resolves is closed and the rest stay open", async () => {
    const fixed =
      "[major] src/a.ts:3 Off by one: Reads past the end. (correctness, confidence 0.9)";
    const open = "[major] src/b.ts:9 Leak: Never closed. (correctness, confidence 0.9)";
    const { provider } = scriptedProvider((diff) =>
      JSON.stringify({
        score: 0.9,
        summary: "New code is fine.",
        findings: [],
        resolved: diff.includes("src/a.ts") ? [1] : [],
      }),
    );
    const newCommits = joinDiff(fileDiff("src/a.ts", 200), fileDiff("src/b.ts", 200));
    const result = await new LLMEvaluator(provider).evaluate(
      "the whole change, unread on a follow-up",
      policy({ maxDiffChars: 20_000 }),
      logger,
      {
        incrementalReview: {
          sinceSha: "a".repeat(40),
          diff: newCommits,
          priorFindings: [fixed, open],
          priorBlocking: [fixed, open],
        },
      },
    );
    const calls = (provider.run as ReturnType<typeof vi.fn>).mock.calls as [string, Message[]][];
    expect(calls).toHaveLength(2);
    for (const [, messages] of calls) {
      const user = messages.find((m) => m.role === "user")?.content ?? "";
      expect(user).toContain("Follow-up review:");
      expect(user).toContain("1. [major] src/a.ts:3 Off by one");
    }
    expect(result.success).toBe(true);
    if (!result.success) return;
    const stillOpen = "[major] src/b.ts Leak: Never closed. (correctness, confidence 0.9)";
    expect(result.data.passed).toBe(false);
    expect(result.data.issues?.[0]).toBe(stillOpen);
    expect(result.data.reason).toContain("1 of 2 earlier findings are still open.");
    expect(result.data.review).toEqual({
      scope: "incremental",
      findings: [stillOpen],
      blocking: [stillOpen],
    });
  });

  it("keeps the findings of parts that answered when another part fails, and lists the left-out files", async () => {
    const blocker = {
      file: "src/a.ts",
      line: 3,
      severity: "blocker",
      category: "security",
      title: "Token logged",
      body: "Writes the token to the log.",
      confidence: 0.95,
    };
    const { provider } = scriptedProvider((diff) =>
      diff.includes("src/a.ts")
        ? JSON.stringify({ score: 0.2, summary: "A leak.", findings: [blocker] })
        : "not json",
    );
    const result = await new LLMEvaluator(provider).evaluate(
      joinDiff(fileDiff("src/a.ts", 200), fileDiff("src/b.ts", 200), fileDiff("yarn.lock", 5)),
      policy({ maxDiffChars: 20_000 }),
      logger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.review).toBeUndefined();
    const issues = result.data.issues ?? [];
    expect(issues.some((i) => i.includes("Token logged"))).toBe(true);
    expect(issues).toContain("Left out of review (generated, vendored or ignored): yarn.lock");
    expect(issues.some((i) => i.startsWith("Not reviewed (no verdict for part 2 of 2)"))).toBe(
      true,
    );
  });

  it("marks nothing as reviewed when a part rejects the change with no finding to re-check", async () => {
    const { provider } = scriptedProvider((diff) =>
      JSON.stringify(
        diff.includes("src/a.ts")
          ? { score: 0.3, summary: "Looks risky.", findings: [] }
          : { score: 0.9, summary: "Fine.", findings: [] },
      ),
    );
    const result = await new LLMEvaluator(provider).evaluate(
      joinDiff(fileDiff("src/a.ts", 200), fileDiff("src/b.ts", 200)),
      policy({ maxDiffChars: 20_000, threshold: 0.7 }),
      logger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.review).toBeUndefined();
  });

  it("lists every unreviewed file, in groups, not only the first fifty", async () => {
    const files = Array.from({ length: 120 }, (_, i) =>
      fileDiff(`src/f-${String(i).padStart(3, "0")}.ts`, 30),
    );
    const { provider } = scriptedProvider(() => verdict(1, true, "ok"));
    const result = await new LLMEvaluator(provider).evaluate(
      joinDiff(...files),
      policy({ maxDiffChars: 5_000, maxReviewChars: 5_000 }),
      logger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    const groups = (result.data.issues ?? []).filter((i) =>
      i.startsWith("Not reviewed (review budget"),
    );
    expect(groups.length).toBeGreaterThan(1);
    const named = groups.join(", ");
    for (let i = 0; i < 120; i++) {
      const path = `src/f-${String(i).padStart(3, "0")}.ts`;
      const reviewed = sentPaths(provider).includes(path);
      if (!reviewed) expect(named).toContain(path);
    }
  });

  it("fails on a blocking finding in any part, lists every part's findings most severe first", async () => {
    const finding = (file: string, severity: string, title: string) => ({
      file,
      line: 3,
      severity,
      category: "correctness",
      title,
      body: "Goes wrong.",
      confidence: 0.9,
    });
    const { provider } = scriptedProvider((diff) =>
      JSON.stringify(
        diff.includes("src/a.ts")
          ? {
              score: 0.9,
              summary: "Mostly fine.",
              findings: [finding("src/a.ts", "minor", "Nit-ish")],
            }
          : {
              score: 0.8,
              summary: "A real bug.",
              findings: [finding("src/b.ts", "major", "Off by one")],
            },
      ),
    );
    const result = await new LLMEvaluator(provider).evaluate(
      joinDiff(fileDiff("src/a.ts", 200), fileDiff("src/b.ts", 200)),
      policy({ maxDiffChars: 20_000, threshold: 0.7 }),
      logger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.score).toBeLessThan(0.7);
    expect(result.data.reason).toContain("A real bug.");
    const issues = result.data.issues ?? [];
    const major = issues.findIndex((i) => i.includes("Off by one"));
    const minor = issues.findIndex((i) => i.includes("Nit-ish"));
    expect(major).toBeGreaterThanOrEqual(0);
    expect(minor).toBeGreaterThan(major);
  });

  it("sends a diff that fits whole, with its new-file line numbers", async () => {
    const { provider } = scriptedProvider(() => verdict(1, true, "ok"));
    const diff = joinDiff(fileDiff("src/a.ts", 5));
    const result = await new LLMEvaluator(provider).evaluate(diff, policy(), logger);
    const calls = (provider.run as ReturnType<typeof vi.fn>).mock.calls as [string, Message[]][];
    const user = calls[0]?.[1].find((m) => m.role === "user")?.content ?? "";
    expect(user.endsWith(`\n\nDiff to review:\n${numberDiffLines(diff)}`)).toBe(true);
    expect(user).not.toContain("Review scope");
    expect(result.success && result.data.reason).toBe("ok");
  });

  it("a single-call transport error is still an error the caller surfaces", async () => {
    const { provider } = scriptedProvider(() => err(new ExternalServiceError("LLM", "down")));
    const result = await new LLMEvaluator(provider).evaluate("small diff", policy(), logger);
    expect(result.success).toBe(false);
  });
});

describe("llmReviewBudgetChars", () => {
  it("defaults to eight windows", () => {
    expect(llmReviewBudgetChars(undefined)).toBe(8 * DEFAULT_LLM_DIFF_WINDOW_CHARS);
    expect(llmReviewBudgetChars({ maxDiffChars: 48_000 })).toBe(384_000);
  });

  it("never drops below one window or above the part cap and the ceiling", () => {
    expect(llmReviewBudgetChars({ maxDiffChars: 48_000, maxReviewChars: 10 })).toBe(48_000);
    expect(llmReviewBudgetChars({ maxDiffChars: 48_000, maxReviewChars: 5_000_000 })).toBe(
      48_000 * MAX_LLM_REVIEW_PARTS,
    );
    expect(llmReviewBudgetChars({ maxDiffChars: 100_000, maxReviewChars: 5_000_000 })).toBe(
      MAX_LLM_REVIEW_CHARS,
    );
    expect(llmReviewBudgetChars({ maxReviewChars: Number.NaN })).toBe(
      8 * DEFAULT_LLM_DIFF_WINDOW_CHARS,
    );
  });
});

describe("sanitizeLlmConfig — review budget and ignore globs", () => {
  const providers = new Map() as unknown as Parameters<typeof sanitizeLlmConfig>[2];

  it("keeps a numeric maxReviewChars and a list of globs", () => {
    const config = sanitizeLlmConfig(
      { type: "llm", maxReviewChars: 200_000, ignore: ["website/src/content/", "**/*.gen.ts"] },
      logger,
      providers,
    );
    expect(config).toEqual({
      type: "llm",
      maxReviewChars: 200_000,
      ignore: ["website/src/content/", "**/*.gen.ts"],
    });
  });

  it("drops unusable globs one by one and a non-numeric budget", () => {
    const config = sanitizeLlmConfig(
      {
        type: "llm",
        maxReviewChars: "lots",
        ignore: ["ok/", 42, "", "has space", "x".repeat(201)],
      },
      logger,
      providers,
    );
    expect(config).toEqual({ type: "llm", ignore: ["ok/"] });
  });

  it("keeps defaultIgnore only when it is false (SI-84)", () => {
    expect(sanitizeLlmConfig({ type: "llm", defaultIgnore: false }, logger, providers)).toEqual({
      type: "llm",
      defaultIgnore: false,
    });
    expect(sanitizeLlmConfig({ type: "llm", defaultIgnore: true }, logger, providers)).toEqual({
      type: "llm",
    });
    // A typo keeps the built-in list rather than sending lockfiles to the model.
    for (const value of ["false", 0, null, "no"]) {
      expect(sanitizeLlmConfig({ type: "llm", defaultIgnore: value }, logger, providers)).toEqual({
        type: "llm",
      });
    }
  });

  it("ignores an ignore that is not a list", () => {
    expect(sanitizeLlmConfig({ type: "llm", ignore: "dist/" }, logger, providers)).toEqual({
      type: "llm",
    });
  });
});
