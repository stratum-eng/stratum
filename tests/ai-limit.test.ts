/**
 * The AI Gateway's spend limit refusing a model call: told apart from a rate
 * limit, said in fixed words, never retried, and never failing an advisory gate.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AI_LIMIT_REACHED_REASON,
  AiLimitReachedError,
  isAiSpendLimitRefusal,
} from "../src/evaluation/ai-limit";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import {
  type LlmProvider,
  LlmProviderResponseError,
  OpenAiCompatibleProvider,
  WorkersAiProvider,
} from "../src/evaluation/llm-provider";
import type { EvalPolicy } from "../src/evaluation/types";
import { combineVerdict, runEvaluators } from "../src/services/change-flow";
import type { AiBinding } from "../src/types";
import { ExternalServiceError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { err } from "../src/utils/result";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("isAiSpendLimitRefusal", () => {
  it("reads a 402 as the spend limit, whatever its body", () => {
    expect(isAiSpendLimitRefusal(402, "")).toBe(true);
  });

  it("reads a 429 or 403 that names spend, a budget or a balance as the spend limit", () => {
    expect(isAiSpendLimitRefusal(429, "Spend limit exceeded")).toBe(true);
    expect(isAiSpendLimitRefusal(429, '{"error":[{"code":2052,"message":"x"}]}')).toBe(true);
    expect(
      isAiSpendLimitRefusal(403, "Insufficient balance; add money to your gateway or use BYOK"),
    ).toBe(true);
    expect(isAiSpendLimitRefusal(429, "monthly budget exceeded")).toBe(true);
  });

  it("keeps an ordinary rate limit, and the unified billing rate limit, off the spend path", () => {
    expect(isAiSpendLimitRefusal(429, "Rate limit exceeded")).toBe(false);
    expect(isAiSpendLimitRefusal(429, "")).toBe(false);
    expect(
      isAiSpendLimitRefusal(429, '{"code":2018,"message":"Unified billing rate limit exceeded"}'),
    ).toBe(false);
  });

  it("ignores spend wording on any other status", () => {
    expect(isAiSpendLimitRefusal(500, "spend limit")).toBe(false);
    expect(isAiSpendLimitRefusal(400, "Insufficient balance")).toBe(false);
  });

  it("reads the binding's message, which carries no status of its own", () => {
    expect(isAiSpendLimitRefusal(undefined, "AiError: 429: Spend limit exceeded")).toBe(true);
    expect(isAiSpendLimitRefusal(undefined, "2021: Insufficient AI Gateway credits")).toBe(true);
    expect(isAiSpendLimitRefusal(undefined, "AiError: 402: Payment Required")).toBe(true);
    expect(isAiSpendLimitRefusal(undefined, "AiError: 429: Rate limit exceeded")).toBe(false);
    expect(isAiSpendLimitRefusal(undefined, "capacity exceeded in 2021")).toBe(false);
  });
});

describe("WorkersAiProvider and the spend limit", () => {
  it("returns the fixed error once, without the JSON-mode retry or the binding's words", async () => {
    const run = vi.fn().mockRejectedValue(new Error("AiError: 429: Spend limit exceeded sk-x"));
    const ai: AiBinding = { run };
    const result = await new WorkersAiProvider(ai).run("openai/gpt-5.6-luna", [], {
      jsonSchema: {},
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(AiLimitReachedError);
    expect(result.error.message).toBe(AI_LIMIT_REACHED_REASON);
    expect(result.error.message).not.toContain("sk-x");
  });

  it("leaves an ordinary rate limit a transport error, as before", async () => {
    const ai: AiBinding = {
      run: vi.fn().mockRejectedValue(new Error("AiError: 429: Rate limit exceeded")),
    };
    const result = await new WorkersAiProvider(ai).run("@cf/model", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(ExternalServiceError);
    expect(result.error).not.toBeInstanceOf(AiLimitReachedError);
  });
});

describe("HTTP providers and the spend limit", () => {
  function respond(status: number, body: string) {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status, text: async () => body }),
    );
  }
  const provider = () => new OpenAiCompatibleProvider("https://gateway.example/v1", "k");

  it("reads a 402 as the spend limit", async () => {
    respond(402, "Insufficient unified billing balance for this request.");
    const result = await provider().run("m", []);
    expect(!result.success && result.error).toBeInstanceOf(AiLimitReachedError);
  });

  it("reads a 429 that names the spend limit as the limit, without quoting the body", async () => {
    respond(429, '{"error":"spend limit reached for key sk-LEAKED"}');
    const result = await provider().run("m", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(AiLimitReachedError);
    expect(result.error.message).not.toContain("sk-LEAKED");
  });

  it("reads no more of a refusal's body than it needs to match", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(
          new TextEncoder().encode(pulled === 1 ? "spend limit " : "x".repeat(1024)),
        );
        if (pulled > 10_000) controller.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status: 429 })));
    const result = await provider().run("m", []);
    expect(!result.success && result.error).toBeInstanceOf(AiLimitReachedError);
    expect(pulled).toBeLessThan(20);
  });

  it("keeps an ordinary 429 the status-only error it was", async () => {
    respond(429, "Too Many Requests");
    const result = await provider().run("m", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(LlmProviderResponseError);
    expect(result.error.message).toBe("provider returned HTTP 429");
  });
});

describe("the inline gate and the spend limit", () => {
  const refusing: LlmProvider = {
    run: vi.fn(async () => err(new AiLimitReachedError())),
  };

  it("records the plain reason as an unfinished review, and an advisory one passes", async () => {
    const policy: EvalPolicy = { evaluators: [{ type: "llm", advisory: true }] };
    const runs = await runEvaluators(
      [{ type: "llm", evaluator: new LLMEvaluator(refusing) }],
      "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+hello\n",
      policy,
      logger,
    );
    expect(refusing.run).toHaveBeenCalledTimes(1);
    expect(runs[0]?.result.reason).toBe(AI_LIMIT_REACHED_REASON);
    expect(runs[0]?.result.incomplete).toBeDefined();

    const { evalResult, evalRuns } = combineVerdict(runs, policy, logger);
    expect(evalResult.passed).toBe(true);
    expect(evalRuns[0]?.result.passed).toBe(true);
    expect(evalRuns[0]?.result.reason).toContain(AI_LIMIT_REACHED_REASON);
  });
});
