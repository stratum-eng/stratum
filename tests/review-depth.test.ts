/**
 * The thorough-hunt prompt experiment (SI-33): an `llm` entry with
 * `depth: "thorough"` adds one rule to the reviewer's system prompt, and the
 * policy file cannot set it.
 */
import { describe, expect, it, vi } from "vitest";
import { LLMEvaluator, THOROUGH_SYSTEM_RULE } from "../src/evaluation/llm-evaluator";
import type { LlmProvider, Message } from "../src/evaluation/llm-provider";
import { parsePolicyContent } from "../src/evaluation/policy-loader";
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

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1 +1 @@",
  "-old",
  "+new",
  "",
].join("\n");

function provider() {
  const systems: string[] = [];
  const p = {
    run: vi.fn(async (_model: string, messages: Message[]) => {
      systems.push(messages[0]?.content ?? "");
      return ok({ text: JSON.stringify({ score: 0.95, summary: "ok", findings: [] }) });
    }),
  } as unknown as LlmProvider;
  return { provider: p, systems };
}

describe("depth: thorough", () => {
  it("adds the thorough-hunt rule to the system prompt", async () => {
    const { provider: p, systems } = provider();
    await new LLMEvaluator(p).evaluate(
      DIFF,
      { evaluators: [{ type: "llm", depth: "thorough" }] },
      logger,
    );
    expect(systems[0]).toContain(THOROUGH_SYSTEM_RULE);
  });

  it("leaves the prompt as it was by default", async () => {
    const { provider: p, systems } = provider();
    await new LLMEvaluator(p).evaluate(DIFF, { evaluators: [{ type: "llm" }] }, logger);
    expect(systems[0]).not.toContain(THOROUGH_SYSTEM_RULE);
  });

  it("cannot be set from a policy file", () => {
    const parsed = parsePolicyContent(
      "evaluators:\n  - type: llm\n    depth: thorough\n",
      "yaml",
      logger,
    );
    expect(parsed.status).toBe("ok");
    const entry =
      parsed.status === "ok"
        ? (parsed.policy.evaluators[0] as { depth?: string } | undefined)
        : undefined;
    expect(entry).toBeDefined();
    expect(entry?.depth).toBeUndefined();
  });
});
