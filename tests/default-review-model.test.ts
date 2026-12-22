/**
 * The `llm` evaluator's default model (SI-256): a policy that names no model
 * reviews with GPT-6 Luna through AI Gateway, a policy that names one keeps
 * it, and the default has a price so reviews on it are metered.
 */
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_MODEL_PRICES } from "../src/billing/review-budget";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import { WorkersAiProvider } from "../src/evaluation/llm-provider";
import type { AiBinding } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { WORKERS_AI_TEST_MODEL } from "./helpers/llm-models";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;

const verdict = JSON.stringify({ score: 0.9, passed: true, reason: "Looks good", issues: [] });

function answeringAi(): AiBinding {
  return {
    run: vi.fn(async (model: string) =>
      model.startsWith("@")
        ? { response: verdict }
        : { output_text: verdict, usage: { input_tokens: 100, output_tokens: 20 } },
    ),
  } as unknown as AiBinding;
}

describe("the llm evaluator's default model (SI-256)", () => {
  it("is GPT-6 Luna", () => {
    expect(LLMEvaluator.DEFAULT_MODEL).toBe("openai/gpt-6-luna");
  });

  it("reviews a policy that names no model with the default, through AI Gateway", async () => {
    const ai = answeringAi();
    const result = await new LLMEvaluator(new WorkersAiProvider(ai)).evaluate(
      "diff",
      { evaluators: [{ type: "llm" }] },
      logger,
    );
    expect(result.success && result.data.passed).toBe(true);
    const [model, request, options] = vi.mocked(ai.run).mock.calls[0] ?? [];
    expect(model).toBe("openai/gpt-6-luna");
    // OpenAI's Responses request, on a gateway (the account's default when the
    // operator names none).
    expect(request).toHaveProperty("input");
    expect(options).toMatchObject({ gateway: { id: "default" } });
  });

  it("keeps a model the policy names", async () => {
    const ai = answeringAi();
    await new LLMEvaluator(new WorkersAiProvider(ai)).evaluate(
      "diff",
      { evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }] },
      logger,
    );
    expect(vi.mocked(ai.run).mock.calls[0]?.[0]).toBe(WORKERS_AI_TEST_MODEL);
  });

  it("keeps GPT-5.6 Luna for a policy that names it", async () => {
    const ai = answeringAi();
    await new LLMEvaluator(new WorkersAiProvider(ai)).evaluate(
      "diff",
      { evaluators: [{ type: "llm", model: "openai/gpt-5.6-luna" }] },
      logger,
    );
    expect(vi.mocked(ai.run).mock.calls[0]?.[0]).toBe("openai/gpt-5.6-luna");
  });

  it("has a price, so reviews on it are metered", () => {
    expect(DEFAULT_MODEL_PRICES[LLMEvaluator.DEFAULT_MODEL]).toBeDefined();
  });
});
