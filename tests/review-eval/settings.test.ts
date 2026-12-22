import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LLMEvaluator } from "../../src/evaluation/llm-evaluator";
import type { Message, RunOptions } from "../../src/evaluation/llm-provider";
import { CHECKS_SYSTEM_RULE } from "../../src/evaluation/review-checks";
import { type ReviewCase, reviewCase } from "../../src/evaluation/review-eval";
import { GUIDANCE_SYSTEM_RULE } from "../../src/evaluation/review-guidance";
import type { EvalPolicy, LlmEvaluatorConfig } from "../../src/evaluation/types";
import type { Logger } from "../../src/utils/logger";
import type { ReviewBudget } from "./budget";
import { estimateCommand, measureReviewInput, RecordingProvider } from "./estimate";
import {
  applyModelValue,
  budgetLabel,
  loadRunPolicy,
  PRODUCTION_POLICY_PATH,
  policyLine,
  REPO_ROOT,
  type ReviewerArgs,
  reviewedCase,
  reviewerLabel,
  runSettings,
  takesUnifiedEndpoint,
  withoutPromotionHeader,
} from "./settings";

const FIXTURE = decodeURIComponent(
  new URL("./fixtures/policy/policy.yaml", import.meta.url).pathname,
);
const JOB: ReviewBudget = {
  mode: "job",
  budgetMs: 600_000,
  jobBudgetMs: 590_000,
  source: "wrangler.toml production",
};

const quiet = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => quiet,
} as unknown as Logger;

const args = (extra: Partial<ReviewerArgs> = {}): ReviewerArgs => ({ repeat: 3, ...extra });
const llmOf = (policy: EvalPolicy) =>
  policy.evaluators.find((e): e is LlmEvaluatorConfig => e.type === "llm");

/** Records each call's messages and options; answers as {@link RecordingProvider} does. */
class CapturingProvider extends RecordingProvider {
  readonly requests: { messages: Message[]; options?: RunOptions }[] = [];
  override async run(model: string, messages: Message[], options?: RunOptions) {
    this.requests.push({ messages, ...(options ? { options } : {}) });
    return super.run(model, messages, options);
  }
}

const SMALL_CASE: ReviewCase = {
  name: "small",
  title: "Add a helper",
  description: "Adds a helper.",
  diff: [
    "diff --git a/src/helper.ts b/src/helper.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/helper.ts",
    "@@ -0,0 +1,3 @@",
    "+export function helper(): number {",
    "+  return 1;",
    "+}",
    "",
  ].join("\n"),
  shouldPass: true,
};

describe("--model suffixes (+policy)", () => {
  it("parses +policy with an effort and +repeat=3", () => {
    const into = args();
    applyModelValue("openai/gpt-5.6-luna#high+policy+repeat=3", into);
    expect(into.model).toBe("openai/gpt-5.6-luna");
    expect(into.reasoningEffort).toBe("high");
    expect(into.policyFile).toBe(PRODUCTION_POLICY_PATH);
    expect(into.repeat).toBe(3);
    expect(into.contextChars).toBeUndefined();
  });

  it("points +policy at the checkout's own .stratum/policy.yaml", () => {
    expect(PRODUCTION_POLICY_PATH).toBe(join(REPO_ROOT, ".stratum", "policy.yaml"));
    const into = args({ repeat: 1 });
    applyModelValue("openai/gpt-5.6-luna+policy", into);
    expect(into.reasoningEffort).toBeUndefined();
    expect(into.policyFile).toBe(PRODUCTION_POLICY_PATH);
    expect(into.repeat).toBe(1);
  });

  it("keeps a --policy FILE given before +policy", () => {
    const into = args({ policyFile: FIXTURE });
    applyModelValue("openai/gpt-5.6-luna+policy+explore", into);
    expect(into.policyFile).toBe(FIXTURE);
    expect(into.explore).toBe(true);
  });

  it("names +policy among the suffixes when one is unknown", () => {
    expect(() => applyModelValue("m+polcy", args())).toThrow(/\+policy/);
  });
});

describe("loading a policy file as production does", () => {
  it("parses the file, marks it the repository's and attaches review.md beside it", () => {
    const run = loadRunPolicy(FIXTURE);
    expect(run.label).toBe("tests/review-eval/fixtures/policy/policy.yaml");
    expect(run.guidanceFile).toBe("tests/review-eval/fixtures/policy/review.md");
    expect(run.policy.source).toBe("repository");
    expect(run.policy.review?.file).toContain("FIXTURE GUIDANCE");
    expect(run.policy.review?.checks?.map((c) => c.name)).toEqual(["docs"]);
    expect(run.llm).toMatchObject({
      type: "llm",
      model: "openai/gpt-5.6-terra",
      reasoningEffort: "high",
      timeoutMs: 120_000,
      maxOutputTokens: 16_000,
      advisory: true,
      threshold: 0.6,
      maxDiffChars: 48_000,
    });
    expect(run.policy.evaluators.map((e) => e.type)).toEqual(["diff", "llm"]);
  });

  it("loads this repository's production policy with its llm entry and guidance", () => {
    const run = loadRunPolicy(PRODUCTION_POLICY_PATH);
    expect(run.label).toBe(".stratum/policy.yaml");
    expect(run.llm.type).toBe("llm");
    expect(run.guidanceFile).toBe(".stratum/review.md");
  });

  it("refuses a file it cannot read", () => {
    expect(() => loadRunPolicy(join(REPO_ROOT, "no-such-policy.yaml"))).toThrow(/cannot read/);
  });
});

describe("settings under a policy file", () => {
  it("takes the llm settings from the policy and keeps the model from the command line", () => {
    const runPolicy = loadRunPolicy(FIXTURE);
    const settings = runSettings(args(), "openai/gpt-5.6-luna", { runPolicy, budget: JOB });
    expect(settings).toMatchObject({
      maxDiffChars: 48_000,
      maxOutputTokens: 16_000,
      timeoutMs: 120_000,
      reasoningEffort: "high",
      outputCap: 16_000,
      explore: false,
      repeat: 3,
    });
    expect(llmOf(settings.policy)).toEqual({
      type: "llm",
      model: "openai/gpt-5.6-luna",
      reasoningEffort: "high",
      timeoutMs: 120_000,
      maxOutputTokens: 16_000,
      advisory: true,
      threshold: 0.6,
      maxDiffChars: 48_000,
      jobBudgetMs: 590_000,
    });
    // The rest of the policy goes to the evaluator as it is.
    expect(settings.policy.evaluators[0]).toEqual({ type: "diff", maxLines: 5000 });
    expect(settings.policy.review).toBe(runPolicy.policy.review);
    expect(settings.policy.minScore).toBe(0.6);
  });

  it("lets #EFFORT and an explicit flag win over the policy", () => {
    const runPolicy = loadRunPolicy(FIXTURE);
    const into = args({ maxDiffChars: 30_000, maxOutputTokens: 8_000 });
    applyModelValue("openai/gpt-5.6-luna#low+policy", into);
    const settings = runSettings(into, "openai/gpt-5.6-luna", { runPolicy, budget: JOB });
    expect(settings.reasoningEffort).toBe("low");
    expect(settings.outputCap).toBe(8_000);
    expect(llmOf(settings.policy)).toMatchObject({
      reasoningEffort: "low",
      maxDiffChars: 30_000,
      maxOutputTokens: 8_000,
      timeoutMs: 120_000,
      threshold: 0.6,
    });
  });

  it("without a policy, keeps the bare entry: gate defaults for the gate's model", () => {
    const settings = runSettings(args(), LLMEvaluator.DEFAULT_MODEL, { budget: JOB });
    expect(settings.runPolicy).toBeUndefined();
    expect(settings.maxDiffChars).toBeUndefined();
    expect(settings.outputCap).toBe(3_000);
    expect(settings.policy).toEqual({
      evaluators: [{ type: "llm", model: LLMEvaluator.DEFAULT_MODEL, jobBudgetMs: 590_000 }],
    });
  });

  it("names the policy in the reviewer, the budget cell and the header", () => {
    const runPolicy = loadRunPolicy(PRODUCTION_POLICY_PATH);
    const withPolicy = runSettings(args(), "openai/gpt-5.6-luna", { runPolicy, budget: JOB });
    expect(reviewerLabel("workers-ai", "openai/gpt-5.6-luna", withPolicy)).toBe(
      `workers-ai openai/gpt-5.6-luna (${withPolicy.reasoningEffort ? `reasoning ${withPolicy.reasoningEffort}, ` : ""}policy .stratum/policy.yaml)`,
    );
    expect(budgetLabel("reviewer job, 600 s", withPolicy)).toMatch(
      /^reviewer job, 600 s; \.stratum\/policy\.yaml: /,
    );
    expect(policyLine(withPolicy)).toContain("review guidance from .stratum/review.md");

    const bare = runSettings(args({ reasoningEffort: "high" }), "openai/gpt-5.6-luna", {
      budget: JOB,
    });
    expect(reviewerLabel("workers-ai", "openai/gpt-5.6-luna", bare)).toBe(
      "workers-ai openai/gpt-5.6-luna (reasoning high)",
    );
    expect(budgetLabel("reviewer job, 600 s", bare)).toBe("reviewer job, 600 s");
    expect(policyLine(bare)).toMatch(/^policy {11}none: a bare llm entry/);
  });
});

describe("the request built under a policy file", () => {
  it("carries the policy context, the review guidance, the checks and the policy's call settings", async () => {
    const runPolicy = loadRunPolicy(FIXTURE);
    const settings = runSettings(args(), "openai/gpt-5.6-luna", { runPolicy, budget: JOB });
    const provider = new CapturingProvider();
    const result = await reviewCase(new LLMEvaluator(provider), SMALL_CASE, settings.policy, quiet);
    expect(result.success).toBe(true);
    expect(provider.requests).toHaveLength(1);
    const [request] = provider.requests;
    const system = request?.messages.find((m) => m.role === "system")?.content ?? "";
    const user = request?.messages.find((m) => m.role === "user")?.content ?? "";
    expect(system).toContain(GUIDANCE_SYSTEM_RULE);
    expect(system).toContain(CHECKS_SYSTEM_RULE);
    // The whole sanitized policy, the diff evaluator included, as production sends it.
    const context = /^Policy context: (.*)$/m.exec(user)?.[1] ?? "";
    const sent = JSON.parse(context) as EvalPolicy;
    expect(sent.evaluators.map((e) => e.type)).toEqual(["diff", "llm"]);
    expect(sent.source).toBe("repository");
    expect(sent.minScore).toBe(0.6);
    expect(llmOf(sent)).toMatchObject({ model: "openai/gpt-5.6-luna", threshold: 0.6 });
    // The guidance goes once, fenced, not inside the policy context.
    expect(context).not.toContain("FIXTURE GUIDANCE");
    expect(user).toContain("FIXTURE GUIDANCE");
    expect(user).toContain("FIXTURE CHECK");
    expect(request?.options).toMatchObject({ maxOutputTokens: 16_000, reasoningEffort: "high" });
    expect(JSON.stringify(request?.options?.jsonSchema)).toContain('"checks"');
  });

  it("lists the files the change touches, for the checks, when the diff is read in parts", async () => {
    const runPolicy = loadRunPolicy(FIXTURE);
    const settings = runSettings(args({ maxDiffChars: 1_000 }), "openai/gpt-5.6-luna", {
      runPolicy,
      budget: JOB,
    });
    const twoFiles: ReviewCase = {
      ...SMALL_CASE,
      diff: [0, 1]
        .map((n) =>
          [
            `diff --git a/src/f${n}.ts b/src/f${n}.ts`,
            "new file mode 100644",
            "--- /dev/null",
            `+++ b/src/f${n}.ts`,
            "@@ -0,0 +1,20 @@",
            ...Array.from({ length: 20 }, (_, i) => `+export const v${i} = "${"y".repeat(40)}";`),
          ].join("\n"),
        )
        .join("\n")
        .concat("\n"),
    };
    const provider = new CapturingProvider();
    await reviewCase(new LLMEvaluator(provider), twoFiles, settings.policy, quiet);
    expect(provider.requests.length).toBeGreaterThan(1);
    for (const request of provider.requests) {
      const user = request.messages.find((m) => m.role === "user")?.content ?? "";
      expect(user).toContain("Every file this change touches: src/f0.ts, src/f1.ts");
    }
  });

  it("carries none of them under the bare defaults", async () => {
    const settings = runSettings(args(), LLMEvaluator.DEFAULT_MODEL, { budget: JOB });
    const provider = new CapturingProvider();
    await reviewCase(new LLMEvaluator(provider), SMALL_CASE, settings.policy, quiet);
    const [request] = provider.requests;
    const system = request?.messages.find((m) => m.role === "system")?.content ?? "";
    expect(system).not.toContain(GUIDANCE_SYSTEM_RULE);
    expect(system).not.toContain(CHECKS_SYSTEM_RULE);
    expect(request?.options?.maxOutputTokens).toBe(3_000);
    expect(request?.options?.reasoningEffort).toBeUndefined();
  });
});

describe("--estimate under a policy file", () => {
  // One file of about 30,000 characters: over the gate's 24,000-character
  // window, inside the policy's 48,000.
  const line = (i: number) =>
    `+export const value${String(i).padStart(4, "0")} = "${"x".repeat(40)}";`;
  const big: ReviewCase = {
    name: "big",
    diff: [
      "diff --git a/src/big.ts b/src/big.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/big.ts",
      "@@ -0,0 +1,500 @@",
      ...Array.from({ length: 500 }, (_, i) => line(i)),
      "",
    ].join("\n"),
    shouldPass: true,
  };

  it("reads the diff in the policy's 48,000-character window and caps output at 16,000", async () => {
    const runPolicy = loadRunPolicy(FIXTURE);
    const settings = runSettings(args({ repeat: 1 }), "openai/gpt-5.6-luna", {
      runPolicy,
      budget: JOB,
    });
    const bare = runSettings(args({ repeat: 1 }), LLMEvaluator.DEFAULT_MODEL, { budget: JOB });
    const [withPolicy] = await measureReviewInput([big], settings.policy, { judge: false });
    const [withDefaults] = await measureReviewInput([big], bare.policy, { judge: false });
    expect(withPolicy?.calls).toBe(1);
    expect(withDefaults?.calls).toBeGreaterThan(1);

    const lines = await estimateCommand({
      cases: [big],
      allCases: [big],
      policy: settings.policy,
      repeat: 1,
      price: { input: 1, output: 1 },
      maxOutputTokens: settings.outputCap,
      contextChars: 0,
      judgeModel: undefined,
      judgePrice: undefined,
      model: "openai/gpt-5.6-luna",
      reasoningEffort: settings.reasoningEffort,
      policyLabel: runPolicy.label,
      reviewer: "test",
      resultsFiles: [],
      historyPath: join(REPO_ROOT, "no-such-history.md"),
      launchBar: false,
      header: [],
    });
    expect(lines.join("\n")).toContain("high 16,000 per call (the cap)");
  });
});

describe("the promotion header in case descriptions", () => {
  const HEADER =
    "## Stratum review\n\n- Change: `chg_5a1d532886ef4052bfc3e2cd43eff4de`\n- Workspace: `fix-2-reevaluate-promoted`\n- Evaluation: passed, score 1\n\n";

  it("strips exactly the block promotion adds", () => {
    expect(withoutPromotionHeader(`${HEADER}Fixes Stratum issue #2.\n\n## Problem\n`)).toBe(
      "Fixes Stratum issue #2.\n\n## Problem\n",
    );
    const failed = HEADER.replace("passed, score 1", "failed, score n/a");
    expect(withoutPromotionHeader(`${failed}Body`)).toBe("Body");
  });

  it("leaves other descriptions alone", () => {
    const plain = "Before: x.\n\n## Stratum review\n\n- Change: `chg_1`\n";
    expect(withoutPromotionHeader(plain)).toBe(plain);
    const notTheBlock = "## Stratum review\n\nNotes about the review.";
    expect(withoutPromotionHeader(notTheBlock)).toBe(notTheBlock);
  });

  it("drops a description that was only the header", () => {
    const testCase = { ...SMALL_CASE, description: HEADER.trimEnd() };
    expect(reviewedCase(testCase)).not.toHaveProperty("description");
    expect(reviewedCase(SMALL_CASE)).toBe(SMALL_CASE);
  });

  it("strips it from a bar case, keeping the rest of its description", () => {
    const path = new URL("./cases/pr-495-4a734ef.json", import.meta.url);
    const testCase = JSON.parse(readFileSync(path, "utf8")) as ReviewCase;
    expect(testCase.description?.startsWith("## Stratum review")).toBe(true);
    const reviewed = reviewedCase(testCase);
    expect(reviewed.description?.startsWith("Fixes Stratum issue #2.")).toBe(true);
    expect(reviewed.description).not.toContain("Evaluation: passed");
    expect(reviewed.diff).toBe(testCase.diff);
  });
});

describe("takesUnifiedEndpoint", () => {
  it("sends the gate's default third-party model to the Unified Billing endpoint", () => {
    // An automatic run on a ready pull request names no model and reviews with
    // the gate's default; that is a third-party model, not a `/ai/run/` one.
    expect(takesUnifiedEndpoint(LLMEvaluator.DEFAULT_MODEL)).toBe(true);
    expect(takesUnifiedEndpoint("openai/gpt-6-luna")).toBe(true);
    expect(takesUnifiedEndpoint("@cf/meta/llama-4-scout-17b-16e-instruct")).toBe(false);
  });
});
