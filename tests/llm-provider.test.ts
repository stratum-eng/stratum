import { beforeEach, describe, expect, it, vi } from "vitest";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import {
  AnthropicProvider,
  GATEWAY_LOG_PAYLOAD_HEADER,
  GATEWAY_ZDR_HEADER,
  gatewayZdrEnabled,
  type LlmProvider,
  LlmProviderResponseError,
  OpenAiCompatibleProvider,
  operatorGateway,
  WorkersAiProvider,
} from "../src/evaluation/llm-provider";
import type { EvalPolicy } from "../src/evaluation/types";
import type { AiBinding } from "../src/types";
import { ExternalServiceError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { ok } from "../src/utils/result";
import { WORKERS_AI_TEST_MODEL } from "./helpers/llm-models";

const mockLogger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => mockLogger),
};

const POLICY: EvalPolicy = { evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }] };

/** A JSON body from a provider, as `fetch` would hand it back. */
function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

/** A response whose body arrived whole and is not JSON — an HTML error page. */
function nonJsonResponse(status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => "<html><body>502 Bad Gateway</body></html>",
  };
}

/** A response whose headers arrived but whose body transfer then died. */
function bodyReadFailureResponse(status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => {
      throw new TypeError("network connection lost");
    },
  };
}

function lastFetchCall() {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
  const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as [
    string,
    { method: string; headers: Headers; body: string; redirect?: string },
  ];
  // The provider builds a `Headers` object rather than a record — it has to, so
  // that a value no header can carry fails where nothing interpolates it into a
  // message. Flattened here (iteration lowercases the names) so the assertions
  // below still read like the request.
  const headers = Object.fromEntries(init.headers) as Record<string, string>;
  return {
    url,
    init: { ...init, headers },
    body: JSON.parse(init.body) as Record<string, unknown>,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  // `restoreAllMocks` does not undo `stubGlobal`: without this a `fetch` stub
  // outlives its test, and a later test that forgot to stub one would pass on
  // the previous test's provider rather than failing.
  vi.unstubAllGlobals();
});

describe("WorkersAiProvider", () => {
  it("routes through an AI Gateway, with its metadata, only when one is named (SI-60)", async () => {
    const run = vi.fn().mockResolvedValue({ response: "ok" });
    const ai: AiBinding = { run };
    const messages = [{ role: "user", content: "hi" }];

    await new WorkersAiProvider(ai, {
      gateway: { id: "stratum-review", metadata: { stratum_project: "proj_1" } },
    }).run("@cf/model", messages);
    expect(run).toHaveBeenLastCalledWith(
      "@cf/model",
      { messages, max_tokens: 3000 },
      {
        gateway: { id: "stratum-review", metadata: { stratum_project: "proj_1" } },
        extraHeaders: { "cf-aig-collect-log-payload": "false" },
      },
    );

    await new WorkersAiProvider(ai).run("@cf/model", messages);
    expect(run).toHaveBeenLastCalledWith("@cf/model", { messages, max_tokens: 3000 });
  });

  it("asks a gateway to keep no request or response bodies in its logs (SI-178)", async () => {
    const run = vi.fn().mockResolvedValue({ response: "ok" });
    const ai: AiBinding = { run };
    const messages = [{ role: "user", content: "hi" }];

    await new WorkersAiProvider(ai, operatorGateway("stratum-code-review")).run(
      "@cf/model",
      messages,
    );
    expect(run.mock.lastCall?.[2]).toMatchObject({
      extraHeaders: { [GATEWAY_LOG_PAYLOAD_HEADER]: "false" },
    });

    // No gateway, nothing to log: no header.
    await new WorkersAiProvider(ai).run("@cf/model", messages);
    expect(run.mock.lastCall).toHaveLength(2);
  });

  it("sends one session-affinity header, with or without a gateway (SI-38)", async () => {
    const run = vi.fn().mockResolvedValue({ response: "ok" });
    const ai: AiBinding = { run };
    const messages = [{ role: "user", content: "hi" }];

    await new WorkersAiProvider(ai, { sessionAffinity: "stratum-review-proj_1" }).run(
      "@cf/model",
      messages,
    );
    expect(run).toHaveBeenLastCalledWith(
      "@cf/model",
      { messages, max_tokens: 3000 },
      { extraHeaders: { "x-session-affinity": "stratum-review-proj_1" } },
    );

    await new WorkersAiProvider(ai, {
      gateway: { id: "stratum-review" },
      sessionAffinity: "stratum-review-proj_1",
    }).run("@cf/model", messages);
    expect(run).toHaveBeenLastCalledWith(
      "@cf/model",
      { messages, max_tokens: 3000 },
      {
        gateway: { id: "stratum-review" },
        extraHeaders: {
          "x-session-affinity": "stratum-review-proj_1",
          "cf-aig-collect-log-payload": "false",
        },
      },
    );
  });

  it("asks an OpenAI model in the Responses shape, through a gateway (SI-33)", async () => {
    const run = vi.fn().mockResolvedValue({
      status: "completed",
      output: [
        { type: "reasoning", summary: [] },
        {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: '{"score":' },
            { type: "output_text", text: "1}" },
          ],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 4, input_tokens_details: { cached_tokens: 6 } },
    });
    const ai: AiBinding = { run };
    const messages = [
      { role: "system", content: "be strict" },
      { role: "user", content: "hi" },
    ];

    // No operator gateway: the account's default, and no affinity header or JSON mode.
    const result = await new WorkersAiProvider(ai, { sessionAffinity: "stratum-review-p" }).run(
      "openai/gpt-5.6-luna",
      messages,
      { maxOutputTokens: 16_000, reasoningEffort: "high", jsonSchema: { type: "object" } },
    );
    expect(run).toHaveBeenLastCalledWith(
      "openai/gpt-5.6-luna",
      {
        instructions: "be strict",
        input: [{ role: "user", content: "hi" }],
        max_output_tokens: 16_000,
        reasoning: { effort: "high" },
      },
      { gateway: { id: "default" }, extraHeaders: { "cf-aig-collect-log-payload": "false" } },
    );
    expect(result.success && result.data).toEqual({
      text: '{"score":1}',
      usage: { inputTokens: 10, outputTokens: 4, cachedInputTokens: 6 },
    });

    // The operator's gateway when one is named.
    await new WorkersAiProvider(ai, { gateway: { id: "stratum-review" } }).run(
      "openai/gpt-5.6-luna",
      [{ role: "user", content: "hi" }],
    );
    expect(run).toHaveBeenLastCalledWith(
      "openai/gpt-5.6-luna",
      { input: [{ role: "user", content: "hi" }], max_output_tokens: 3000 },
      {
        gateway: { id: "stratum-review" },
        extraHeaders: { "cf-aig-collect-log-payload": "false" },
      },
    );
  });

  it("reads a Responses answer that is cut off, empty or flat (SI-33)", async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [{ type: "reasoning", summary: [] }],
        usage: { input_tokens: 10, output_tokens: 3000 },
      })
      .mockResolvedValueOnce({
        status: "completed",
        output: [{ type: "reasoning", summary: [] }],
        usage: { input_tokens: 10, output_tokens: 50 },
      })
      .mockResolvedValueOnce({ status: "completed", output_text: '{"score":0}' });
    const provider = new WorkersAiProvider({ run });
    const ask = () => provider.run("openai/gpt-5.6-luna", [{ role: "user", content: "hi" }]);

    const truncated = await ask();
    expect(truncated.success).toBe(false);
    if (!truncated.success) {
      expect(truncated.error.message).toMatch(/truncated/);
      expect((truncated.error as LlmProviderResponseError).usage).toEqual({
        inputTokens: 10,
        outputTokens: 3000,
      });
    }

    const empty = await ask();
    expect(empty.success).toBe(false);
    if (!empty.success) expect(empty.error.message).toMatch(/no output text/);

    const flat = await ask();
    expect(flat.success && flat.data.text).toBe('{"score":0}');
  });

  it("keeps the chat shape for a third-party model that is not OpenAI's (SI-33)", async () => {
    const run = vi.fn().mockResolvedValue({
      choices: [{ message: { content: '{"score":1}' }, finish_reason: "stop" }],
    });
    const messages = [{ role: "user", content: "hi" }];
    const result = await new WorkersAiProvider({ run }).run("google/gemini-3.7-flash", messages, {
      reasoningEffort: "low",
    });
    expect(run).toHaveBeenLastCalledWith(
      "google/gemini-3.7-flash",
      { messages, max_completion_tokens: 3000, reasoning_effort: "low" },
      { gateway: { id: "default" }, extraHeaders: { "cf-aig-collect-log-payload": "false" } },
    );
    expect(result.success && result.data.text).toBe('{"score":1}');
  });

  it("reports cached input tokens only when they fit inside the input count", async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce({
        response: "ok",
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 10,
          prompt_tokens_details: { cached_tokens: 800 },
        },
      })
      .mockResolvedValueOnce({
        response: "ok",
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 10,
          prompt_tokens_details: { cached_tokens: 5000 },
        },
      })
      .mockResolvedValueOnce({
        response: "ok",
        usage: { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: {} },
      });
    const provider = new WorkersAiProvider({ run });
    const messages = [{ role: "user", content: "hi" }];

    const cached = await provider.run("@cf/model", messages);
    expect(cached.success && cached.data.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 10,
      cachedInputTokens: 800,
    });
    const malformed = await provider.run("@cf/model", messages);
    expect(malformed.success && malformed.data.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 10,
    });
    const none = await provider.run("@cf/model", messages);
    expect(none.success && none.data.usage).toEqual({ inputTokens: 1000, outputTokens: 10 });
  });

  it("returns the binding's response text, and no usage when it reported none", async () => {
    const ai: AiBinding = { run: vi.fn().mockResolvedValue({ response: "hello" }) };
    const result = await new WorkersAiProvider(ai).run("@cf/model", [
      { role: "user", content: "hi" },
    ]);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.text).toBe("hello");
    // Absent usage is what puts this response on the char estimate.
    expect(result.data.usage).toBeUndefined();
  });

  it("reads the token counts Workers AI does report", async () => {
    const ai: AiBinding = {
      run: vi.fn().mockResolvedValue({
        response: "hello",
        usage: { prompt_tokens: 31, completion_tokens: 7 },
      }),
    };
    const result = await new WorkersAiProvider(ai).run("@cf/model", []);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.usage).toEqual({ inputTokens: 31, outputTokens: 7 });
  });

  it("a negative token count is treated as absent, never recorded as exact", async () => {
    const ai: AiBinding = {
      run: vi.fn().mockResolvedValue({
        response: "hello",
        usage: { prompt_tokens: -1e12, completion_tokens: 7 },
      }),
    };
    const result = await new WorkersAiProvider(ai).run("@cf/model", []);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.usage).toBeUndefined();
  });

  it("a non-string `response` yields empty text rather than reaching the evaluator", async () => {
    const ai: AiBinding = { run: vi.fn().mockResolvedValue({ response: 42 }) };
    const result = await new WorkersAiProvider(ai).run("@cf/model", []);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.text).toBe("");
  });

  it("a binding that never settles becomes a transport error, not a hung gate", async () => {
    const ai: AiBinding = { run: vi.fn(() => new Promise<never>(() => {})) };
    const result = await new WorkersAiProvider(ai, { timeoutMs: 5 }).run("@cf/model", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).not.toBeInstanceOf(LlmProviderResponseError);
    expect(result.error.message).toContain("did not respond within 5ms");
  });

  it("forwards the model and messages to the binding unchanged", async () => {
    const ai: AiBinding = { run: vi.fn().mockResolvedValue({ response: "{}" }) };
    const messages = [
      { role: "system", content: "sys" },
      { role: "user", content: "usr" },
    ];
    await new WorkersAiProvider(ai).run("@cf/meta/llama", messages);
    expect(ai.run).toHaveBeenCalledWith("@cf/meta/llama", { messages, max_tokens: 3000 });
  });

  // SI-30: with no max_tokens Workers AI stops a text model at 256 tokens.
  it("always sends an output budget, the caller's when it names one", async () => {
    const ai: AiBinding = { run: vi.fn().mockResolvedValue({ response: "{}" }) };
    await new WorkersAiProvider(ai).run("m", [], { maxOutputTokens: 1500 });
    expect(ai.run).toHaveBeenCalledWith("m", { messages: [], max_tokens: 1500 });
  });

  it("sends a JSON schema as JSON mode", async () => {
    const ai: AiBinding = { run: vi.fn().mockResolvedValue({ response: { score: 1 } }) };
    const schema = { type: "object" };
    const result = await new WorkersAiProvider(ai).run("m", [], { jsonSchema: schema });
    expect(ai.run).toHaveBeenCalledWith("m", {
      messages: [],
      max_tokens: 3000,
      response_format: { type: "json_schema", json_schema: schema },
    });
    // JSON mode answers with the object already parsed; the text is its JSON.
    expect(result.success && result.data.text).toBe('{"score":1}');
  });

  it("asks again without JSON mode once when the model refuses it", async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("AiError: JSON Mode couldn't be met"))
      .mockResolvedValueOnce({ response: '{"score":1}' });
    const ai: AiBinding = { run };
    const result = await new WorkersAiProvider(ai).run("m", [], { jsonSchema: {} });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]).toEqual(["m", { messages: [], max_tokens: 3000 }]);
    expect(result.success && result.data.text).toBe('{"score":1}');
  });

  it("sends a reasoning effort when one is asked for (SI-33)", async () => {
    const ai: AiBinding = { run: vi.fn().mockResolvedValue({ response: "{}" }) };
    await new WorkersAiProvider(ai).run("m", [], { reasoningEffort: "low" });
    expect(ai.run).toHaveBeenCalledWith("m", {
      messages: [],
      max_tokens: 3000,
      reasoning_effort: "low",
    });
  });

  it("does not retry a failure that is not about JSON mode", async () => {
    const run = vi.fn().mockRejectedValue(new Error("capacity exceeded"));
    const ai: AiBinding = { run };
    const result = await new WorkersAiProvider(ai).run("m", [], { jsonSchema: {} });
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
  });

  it("a response object with no `response` field yields empty text, not an error", async () => {
    const ai: AiBinding = { run: vi.fn().mockResolvedValue({}) };
    const result = await new WorkersAiProvider(ai).run("@cf/model", []);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.text).toBe("");
  });

  it("rejects a ReadableStream response rather than consuming it", async () => {
    const ai: AiBinding = {
      run: vi.fn().mockResolvedValue(new ReadableStream()),
    };
    const result = await new WorkersAiProvider(ai).run("@cf/model", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(LlmProviderResponseError);
    expect(result.error.message).toBe("unexpected stream response");
  });

  it("a throwing binding becomes a transport error, not a response error", async () => {
    const ai: AiBinding = { run: vi.fn().mockRejectedValue(new Error("network failure")) };
    const result = await new WorkersAiProvider(ai).run("@cf/model", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).not.toBeInstanceOf(LlmProviderResponseError);
    expect(result.error.message).toContain("network failure");
  });

  it("a non-Error rejection still becomes a readable transport error", async () => {
    const ai: AiBinding = { run: vi.fn().mockRejectedValue("boom") };
    const result = await new WorkersAiProvider(ai).run("@cf/model", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("boom");
  });
});

describe("WorkersAiProvider — Zero Data Retention (SI-210)", () => {
  const answer = () =>
    vi.fn(async () => ({
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "{}" }] },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
  const headersOf = (run: ReturnType<typeof answer>) =>
    (
      run.mock.calls.at(-1) as unknown as [
        string,
        unknown,
        { extraHeaders?: Record<string, string> }?,
      ]
    )[2]?.extraHeaders;
  const messages = [{ role: "user", content: "hi" }];

  it("asks the gateway for Zero Data Retention on a third-party model when turned on", async () => {
    const run = answer();
    await new WorkersAiProvider({ run }, { zeroDataRetention: true }).run(
      "openai/gpt-5.6-luna",
      messages,
    );
    expect(headersOf(run)).toEqual({
      [GATEWAY_LOG_PAYLOAD_HEADER]: "false",
      [GATEWAY_ZDR_HEADER]: "true",
    });
    expect(GATEWAY_ZDR_HEADER).toBe("cf-aig-zdr");

    // The operator's gateway too.
    await new WorkersAiProvider(
      { run },
      { gateway: { id: "stratum-review" }, zeroDataRetention: true },
    ).run("openai/gpt-5.6-luna", messages);
    expect(headersOf(run)).toEqual({
      "cf-aig-collect-log-payload": "false",
      "cf-aig-zdr": "true",
    });
  });

  it("sends no Zero Data Retention header when it is off or unset", async () => {
    const run = answer();
    await new WorkersAiProvider({ run }).run("openai/gpt-5.6-luna", messages);
    expect(headersOf(run)).not.toHaveProperty(GATEWAY_ZDR_HEADER);
    await new WorkersAiProvider({ run }, { zeroDataRetention: false }).run(
      "openai/gpt-5.6-luna",
      messages,
    );
    expect(headersOf(run)).not.toHaveProperty(GATEWAY_ZDR_HEADER);
  });

  it("never sends it for a Workers AI model, with or without a gateway", async () => {
    const run = vi.fn(async () => ({ response: "{}" }));
    await new WorkersAiProvider({ run }, { zeroDataRetention: true }).run(
      "@cf/meta/llama-4-scout-17b-16e-instruct",
      messages,
    );
    // No gateway and no headers at all.
    expect(run.mock.calls.at(-1)).toHaveLength(2);
    await new WorkersAiProvider(
      { run },
      { gateway: { id: "stratum-review" }, zeroDataRetention: true },
    ).run("@hf/some/model", messages);
    expect(headersOf(run as never)).toEqual({ [GATEWAY_LOG_PAYLOAD_HEADER]: "false" });
  });
});

describe("gatewayZdrEnabled (SI-210)", () => {
  it("turns on only for the exact value on", () => {
    expect(gatewayZdrEnabled("on")).toBe(true);
    for (const value of [undefined, "", "true", "ON", "On", " on", "1", "yes"]) {
      expect(gatewayZdrEnabled(value)).toBe(false);
    }
  });
});

describe("AnthropicProvider — request shape", () => {
  it("POSTs /messages with the api-key, version header and required body fields", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          content: [{ type: "text", text: "verdict" }],
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
      ),
    );

    const provider = new AnthropicProvider("https://api.anthropic.com/v1", "sk-ant-secret");
    await provider.run("claude-sonnet-4-5", [
      { role: "system", content: "be strict" },
      { role: "user", content: "review this" },
    ]);

    const { url, init, body } = lastFetchCall();
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(init.method).toBe("POST");
    expect(init.headers["x-api-key"]).toBe("sk-ant-secret");
    expect(init.headers["anthropic-version"]).toBe("2023-06-01");
    expect(init.headers["content-type"]).toBe("application/json");
    expect(body.model).toBe("claude-sonnet-4-5");
    // The value, not just the type: Anthropic accepts `max_tokens: 0` and
    // generates nothing for it, so "is a number" is not the assertion that
    // catches a bound going wrong.
    expect(body.max_tokens).toBe(3000);
    expect(body.max_tokens).toBe(AnthropicProvider.MAX_TOKENS);
    // The system prompt is a top-level parameter; a system-role message is rejected.
    expect(body.system).toBe("be strict");
    expect(body.messages).toEqual([{ role: "user", content: "review this" }]);
  });

  it("sends a reasoning effort as output_config.effort, with none as low, and nothing without one", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(async () =>
        jsonResponse(200, { content: [{ type: "text", text: "x" }] }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new AnthropicProvider("https://api.anthropic.com/v1", "k");
    await provider.run("m", [{ role: "user", content: "u" }], { reasoningEffort: "high" });
    expect(lastFetchCall().body.output_config).toEqual({ effort: "high" });
    await provider.run("m", [{ role: "user", content: "u" }], { reasoningEffort: "none" });
    expect(lastFetchCall().body.output_config).toEqual({ effort: "low" });
    await provider.run("m", [{ role: "user", content: "u" }]);
    expect(lastFetchCall().body).not.toHaveProperty("output_config");
  });

  it("omits `system` entirely when no system message was supplied", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(200, { content: [{ type: "text", text: "x" }] })),
    );
    await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", [
      { role: "user", content: "u" },
    ]);
    expect(lastFetchCall().body).not.toHaveProperty("system");
  });

  it("strips a trailing slash from the base URL rather than doubling it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(200, { content: [{ type: "text", text: "x" }] })),
    );
    await new AnthropicProvider("https://api.anthropic.com/v1/", "k").run("m", []);
    expect(lastFetchCall().url).toBe("https://api.anthropic.com/v1/messages");
  });
});

describe("AnthropicProvider — response handling", () => {
  it("joins every text block and maps usage to real token counts", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          content: [
            { type: "thinking", thinking: "hmm" },
            { type: "text", text: "part one " },
            { type: "text", text: "part two" },
          ],
          usage: { input_tokens: 100, output_tokens: 20 },
        }),
      ),
    );
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.text).toBe("part one part two");
    expect(result.data.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
  });

  it("a content array with no text blocks yields empty text, not an error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(200, { content: [{ type: "tool_use", id: "t" }] })),
    );
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.text).toBe("");
  });

  it("non-200 fails with the status only — never the error body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(401, {
          error: { message: "invalid x-api-key: sk-ant-LEAKED" },
        }),
      ),
    );
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(LlmProviderResponseError);
    expect(result.error.message).toBe("provider returned HTTP 401");
    expect(result.error.message).not.toContain("sk-ant-LEAKED");
  });

  it("a 200 whose body is not JSON fails closed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(nonJsonResponse()));
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(LlmProviderResponseError);
    expect(result.error.message).toBe("provider response was not valid JSON");
  });

  it("a 200 of the wrong shape fails closed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, { completion: "text" })));
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toBe("provider response had no content array");
  });

  it("a 200 whose body is JSON `null` fails closed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, null)));
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toBe("provider response had no content array");
  });

  it("a response with no usage object reports no usage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(200, { content: [{ type: "text", text: "x" }] })),
    );
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.usage).toBeUndefined();
  });

  it("a half-filled usage object is treated as absent, never half-trusted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          content: [{ type: "text", text: "x" }],
          usage: { input_tokens: 100 },
        }),
      ),
    );
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.usage).toBeUndefined();
  });

  it("a non-finite token count is treated as absent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          content: [{ type: "text", text: "x" }],
          usage: { input_tokens: Number.NaN, output_tokens: 5 },
        }),
      ),
    );
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.usage).toBeUndefined();
  });

  it("a negative token count is treated as absent, never billed as exact", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          content: [{ type: "text", text: "x" }],
          usage: { input_tokens: -1e12, output_tokens: 5 },
        }),
      ),
    );
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.usage).toBeUndefined();
  });

  it("a fractional token count is treated as absent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          content: [{ type: "text", text: "x" }],
          usage: { input_tokens: 10.5, output_tokens: 5 },
        }),
      ),
    );
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.usage).toBeUndefined();
  });

  it("a verdict truncated at max_tokens fails with that reason, not a parse error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          content: [{ type: "text", text: '{"score": 0.9, "passed": tr' }],
          stop_reason: "max_tokens",
          usage: { input_tokens: 100, output_tokens: 1024 },
        }),
      ),
    );
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(LlmProviderResponseError);
    expect(result.error.message).toBe("provider response was truncated at the 3000-token limit");
  });

  it("a normal `stop_reason` is not mistaken for truncation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          content: [{ type: "text", text: "verdict" }],
          stop_reason: "end_turn",
        }),
      ),
    );
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.text).toBe("verdict");
  });

  it("a body that dies mid-transfer is a transport error, not a malformed body", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(bodyReadFailureResponse()));
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    // The distinction is load-bearing: a response error fails the gate closed
    // with a user-visible reason, a transport error surfaces to the caller.
    expect(result.error).not.toBeInstanceOf(LlmProviderResponseError);
    expect(result.error.message).toContain("network connection lost");
  });

  it("keeps the parse failure as the response error's cause rather than dropping it", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(nonJsonResponse()));
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.cause).toBeInstanceOf(SyntaxError);
    // ...and it stays off the message, which reaches the user.
    expect(result.error.message).toBe("provider response was not valid JSON");
  });

  it("a network failure becomes a transport error, not a response error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "k").run("m", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).not.toBeInstanceOf(LlmProviderResponseError);
    expect(result.error.message).toContain("fetch failed");
  });

  it("aborts a request that outlives the timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () =>
              reject(new DOMException("The operation was aborted.", "AbortError")),
            );
          }),
      ),
    );
    const provider = new AnthropicProvider("https://api.anthropic.com/v1", "k", { timeoutMs: 5 });
    const result = await provider.run("m", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("aborted");
  });
});

describe("OpenAiCompatibleProvider — request shape", () => {
  it("POSTs /chat/completions with a bearer token and the messages verbatim", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          choices: [{ message: { content: "verdict" } }],
          usage: { prompt_tokens: 7, completion_tokens: 3 },
        }),
      ),
    );

    const messages = [
      { role: "system", content: "be strict" },
      { role: "user", content: "review this" },
    ];
    await new OpenAiCompatibleProvider("https://api.openai.com/v1", "sk-secret").run(
      "gpt-4o-mini",
      messages,
    );

    const { url, init, body } = lastFetchCall();
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(init.method).toBe("POST");
    expect(init.headers.authorization).toBe("Bearer sk-secret");
    expect(body.model).toBe("gpt-4o-mini");
    // Unlike Anthropic, the system turn stays in the messages array.
    expect(body.messages).toEqual(messages);
    // `max_completion_tokens`, never the deprecated `max_tokens`: OpenAI's
    // reasoning models reject the latter outright.
    expect(body.max_completion_tokens).toBe(3000);
    expect(body).not.toHaveProperty("max_tokens");
  });

  it("works against a self-hosted base URL with a trailing slash", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(200, { choices: [{ message: { content: "x" } }] })),
    );
    await new OpenAiCompatibleProvider("http://vllm.internal:8000/v1/", "token-abc").run("m", []);
    expect(lastFetchCall().url).toBe("http://vllm.internal:8000/v1/chat/completions");
  });
});

describe("OpenAiCompatibleProvider — response handling", () => {
  it("reads the first choice's message content and maps usage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          choices: [{ message: { content: "the verdict" } }],
          usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
        }),
      ),
    );
    const result = await new OpenAiCompatibleProvider("https://api.groq.com/openai/v1", "k").run(
      "m",
      [],
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.text).toBe("the verdict");
    expect(result.data.usage).toEqual({ inputTokens: 40, outputTokens: 12 });
  });

  it("non-200 fails with the status only — never the error body", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse(429, { error: { message: "rate limited for key sk-live-LEAKED" } }),
        ),
    );
    const result = await new OpenAiCompatibleProvider("https://api.openai.com/v1", "k").run(
      "m",
      [],
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toBe("provider returned HTTP 429");
    expect(result.error.message).not.toContain("sk-live-LEAKED");
  });

  it("a body that is not JSON fails closed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(nonJsonResponse()));
    const result = await new OpenAiCompatibleProvider("https://api.openai.com/v1", "k").run(
      "m",
      [],
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toBe("provider response was not valid JSON");
  });

  it("a 200 with no choices array fails closed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, { object: "error" })));
    const result = await new OpenAiCompatibleProvider("https://api.openai.com/v1", "k").run(
      "m",
      [],
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toBe("provider response had no choices array");
  });

  it("an empty choices array fails closed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, { choices: [] })));
    const result = await new OpenAiCompatibleProvider("https://api.openai.com/v1", "k").run(
      "m",
      [],
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toBe("provider response had no assistant message text");
  });

  it("a non-string message content fails closed", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse(200, { choices: [{ message: { content: [{ type: "text" }] } }] }),
        ),
    );
    const result = await new OpenAiCompatibleProvider("https://api.openai.com/v1", "k").run(
      "m",
      [],
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toBe("provider response had no assistant message text");
  });

  it("a negative token count is treated as absent, never billed as exact", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          choices: [{ message: { content: "x" } }],
          usage: { prompt_tokens: -1e12, completion_tokens: 3 },
        }),
      ),
    );
    const result = await new OpenAiCompatibleProvider("https://api.openai.com/v1", "k").run(
      "m",
      [],
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.usage).toBeUndefined();
  });

  it("a verdict truncated at the token bound fails with that reason", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          choices: [{ message: { content: '{"score": 0.9, "pass' }, finish_reason: "length" }],
        }),
      ),
    );
    const result = await new OpenAiCompatibleProvider("https://api.openai.com/v1", "k").run(
      "m",
      [],
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(LlmProviderResponseError);
    expect(result.error.message).toBe("provider response was truncated at the 3000-token limit");
  });

  it("a body that dies mid-transfer is a transport error, not a malformed body", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(bodyReadFailureResponse()));
    const result = await new OpenAiCompatibleProvider("https://api.openai.com/v1", "k").run(
      "m",
      [],
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).not.toBeInstanceOf(LlmProviderResponseError);
    expect(result.error.message).toContain("network connection lost");
  });

  it("a response with no usage reports none, keeping the caller on an estimate", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(200, { choices: [{ message: { content: "x" } }] })),
    );
    const result = await new OpenAiCompatibleProvider("https://api.openai.com/v1", "k").run(
      "m",
      [],
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.usage).toBeUndefined();
  });

  it("a network failure becomes a transport error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    const result = await new OpenAiCompatibleProvider("https://api.openai.com/v1", "k").run(
      "m",
      [],
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).not.toBeInstanceOf(LlmProviderResponseError);
    expect(result.error.message).toContain("fetch failed");
  });

  it("aborts a request that outlives the timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () =>
              reject(new DOMException("The operation was aborted.", "AbortError")),
            );
          }),
      ),
    );
    const provider = new OpenAiCompatibleProvider("https://api.openai.com/v1", "k", {
      timeoutMs: 5,
    });
    const result = await provider.run("m", []);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("aborted");
  });
});

const VERDICT = JSON.stringify({ score: 0.9, passed: true, reason: "Looks good" });

/** A provider that answers with a fixed verdict and whatever usage it is given. */
function stubProvider(usage?: { inputTokens: number; outputTokens: number }): LlmProvider {
  return { run: vi.fn().mockResolvedValue(ok({ text: VERDICT, usage })) };
}

describe("LLMEvaluator — cost accounting is per provider, not per source", () => {
  it("a provider reporting usage yields exact counts with no `estimated` flag", async () => {
    const evaluator = new LLMEvaluator(stubProvider({ inputTokens: 900, outputTokens: 100 }));
    const result = await evaluator.evaluate("diff content", POLICY, mockLogger);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.costs).toEqual([{ kind: "llm_tokens", quantity: 1000 }]);
    expect(result.data.costs?.[0]?.estimated).toBeUndefined();
  });

  it("a provider omitting usage stays on the ~4 chars/token estimate", async () => {
    const evaluator = new LLMEvaluator(stubProvider());
    const result = await evaluator.evaluate("diff content", POLICY, mockLogger);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.costs?.[0]?.estimated).toBe(true);
    expect(result.data.costs?.[0]?.quantity).toBeGreaterThan(0);
  });

  it("Workers AI without a usage object is on the estimate", async () => {
    const ai: AiBinding = { run: vi.fn().mockResolvedValue({ response: VERDICT }) };
    const evaluator = new LLMEvaluator(new WorkersAiProvider(ai));
    const result = await evaluator.evaluate("diff content", POLICY, mockLogger);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.costs?.[0]?.estimated).toBe(true);
  });

  it("Workers AI reporting usage is billed on exact counts, not the estimate", async () => {
    const ai: AiBinding = {
      run: vi.fn().mockResolvedValue({
        response: VERDICT,
        usage: { prompt_tokens: 900, completion_tokens: 100 },
      }),
    };
    const evaluator = new LLMEvaluator(new WorkersAiProvider(ai));
    const result = await evaluator.evaluate("diff content", POLICY, mockLogger);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.costs).toEqual([{ kind: "llm_tokens", quantity: 1000 }]);
  });
});

describe("LLMEvaluator — provider failures fail the gate closed", () => {
  it("an unusable provider response scores 0 and does not pass", async () => {
    const provider: LlmProvider = {
      run: vi.fn().mockResolvedValue({
        success: false,
        error: new LlmProviderResponseError("provider returned HTTP 503"),
      }),
    };
    const result = await new LLMEvaluator(provider).evaluate("diff content", POLICY, mockLogger);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.score).toBe(0);
    expect(result.data.passed).toBe(false);
    expect(result.data.reason).toBe("LLM evaluator error: provider returned HTTP 503");
  });

  it("a transport failure surfaces as an error, still never a pass", async () => {
    const provider: LlmProvider = {
      run: vi.fn().mockResolvedValue({
        success: false,
        error: new ExternalServiceError("LLM", "connection reset"),
      }),
    };
    const result = await new LLMEvaluator(provider).evaluate("diff content", POLICY, mockLogger);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("connection reset");
  });

  it("a provider error body carrying an API key never reaches the evaluation result", async () => {
    // The whole HTTP path, not a stub: a real 401 body with a credential in it.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(401, {
          error: { message: "Incorrect API key provided: sk-live-DEADBEEF12345" },
        }),
      ),
    );
    const provider = new OpenAiCompatibleProvider(
      "https://api.openai.com/v1",
      "sk-live-DEADBEEF12345",
    );
    const result = await new LLMEvaluator(provider).evaluate("diff content", POLICY, mockLogger);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.reason).toBe("LLM evaluator error: provider returned HTTP 401");
    expect(JSON.stringify(result.data)).not.toContain("sk-live-DEADBEEF12345");
    expect(JSON.stringify(result.data)).not.toContain("Incorrect API key");
  });

  it("a stream response from Workers AI fails closed with the historical reason", async () => {
    const ai: AiBinding = { run: vi.fn().mockResolvedValue(new ReadableStream()) };
    const result = await new LLMEvaluator(new WorkersAiProvider(ai)).evaluate(
      "diff content",
      POLICY,
      mockLogger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.score).toBe(0);
    expect(result.data.passed).toBe(false);
    expect(result.data.reason).toBe("LLM evaluator error: unexpected stream response");
    // Byte-identical to the pre-seam behaviour: no costs on this path.
    expect(result.data.costs).toBeUndefined();
  });

  it("a provider that throws is caught rather than escaping the evaluator", async () => {
    const provider: LlmProvider = {
      run: vi.fn().mockRejectedValue(new Error("isolate exceeded CPU")),
    };
    const result = await new LLMEvaluator(provider).evaluate("diff content", POLICY, mockLogger);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("isolate exceeded CPU");
  });
});

describe("HttpLlmProvider — the request is bound to the host the allowlist checked", () => {
  it("refuses a redirect instead of following it", async () => {
    // The allowlist validates the host a request is SENT to. Following a 3xx
    // would re-send the prompt — the diff and the policy — to a host nobody
    // validated, and on 307/308 the body goes with it; the Fetch spec strips
    // `Authorization` cross-origin but not `x-api-key`, so the Anthropic path
    // would hand the project's credential to whatever the redirect named.
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 307,
      text: async () => "",
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await new AnthropicProvider("https://api.anthropic.com/v1", "sk-ant-secret").run(
      "m",
      [],
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(LlmProviderResponseError);
    // Constant: a redirect target is attacker-chosen, so nothing about it is
    // interpolated into a message that becomes a user-visible reason.
    expect(result.error.message).toBe("provider redirected the request, which is not followed");

    const [, init] = fetchMock.mock.calls[0] as [string, { redirect?: string }];
    expect(init.redirect).toBe("manual");
  });

  it.each([301, 302, 303, 307, 308])("refuses HTTP %i the same way", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status, text: async () => "" }));
    const result = await new OpenAiCompatibleProvider("https://api.openai.com/v1", "k").run(
      "m",
      [],
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toBe("provider redirected the request, which is not followed");
  });

  it("never puts a header value into an error message when the headers cannot be built", async () => {
    // `new Headers()` throws a TypeError that QUOTES the offending value. The
    // store rejects control characters so this should be unreachable, but the
    // message is the one that becomes `EvalResult.reason` — persisted on the
    // change and rendered on a world-readable page for a public project — so it
    // is a constant, and the request is never made.
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await new AnthropicProvider(
      "https://api.anthropic.com/v1",
      "sk-ant-real\r\nX-Injected: 1",
    ).run("m", []);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(LlmProviderResponseError);
    expect(result.error.message).toBe("provider request headers could not be constructed");
    expect(result.error.message).not.toContain("sk-ant-real");
    expect(JSON.stringify(result.error)).not.toContain("sk-ant-real");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("LLMEvaluator — a truncated verdict was still generated, and billed", () => {
  it("records the Anthropic-reported counts for a response cut off at the cap", async () => {
    // `failClosed` records the cost of a response it could not read; this is the
    // same case one layer up. The provider ran the generation to its cap and
    // charged for it, so recording zero would under-count a real spend.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          content: [{ type: "text", text: '{"score":1,"passed"' }],
          stop_reason: "max_tokens",
          usage: { input_tokens: 900, output_tokens: 1024 },
        }),
      ),
    );

    const result = await new LLMEvaluator(
      new AnthropicProvider("https://api.anthropic.com/v1", "k"),
      "byok",
    ).evaluate("diff content", POLICY, mockLogger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.reason).toContain("truncated at the 3000-token limit");
    expect(result.data.costs).toEqual([{ kind: "llm_tokens", quantity: 1924, source: "byok" }]);
  });

  it("records the OpenAI-shaped counts too", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          choices: [{ message: { content: "{" }, finish_reason: "length" }],
          usage: { prompt_tokens: 500, completion_tokens: 1024 },
        }),
      ),
    );

    const result = await new LLMEvaluator(
      new OpenAiCompatibleProvider("https://api.openai.com/v1", "k"),
    ).evaluate("diff content", POLICY, mockLogger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.costs).toEqual([{ kind: "llm_tokens", quantity: 1524 }]);
  });

  it("bills nothing for a failure that generated nothing", async () => {
    // The distinction the branch turns on: a 401 produced no tokens, so it must
    // not produce a cost sample either.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(401, { error: "nope" })));
    const result = await new LLMEvaluator(
      new AnthropicProvider("https://api.anthropic.com/v1", "k"),
    ).evaluate("diff content", POLICY, mockLogger);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.costs).toBeUndefined();
  });
});

describe("operatorGateway", () => {
  it("names the operator's gateway, trimmed, with the call's metadata", () => {
    expect(operatorGateway(" stratum-code-review ", { stratum_project: "proj_1" })).toEqual({
      gateway: { id: "stratum-code-review", metadata: { stratum_project: "proj_1" } },
    });
    expect(operatorGateway("stratum-code-review")).toEqual({
      gateway: { id: "stratum-code-review" },
    });
  });

  it("tags the call with the deployment it came from, when one is named (SI-60)", () => {
    expect(
      operatorGateway("stratum-code-review", { stratum_project: "proj_1" }, " production "),
    ).toEqual({
      gateway: {
        id: "stratum-code-review",
        metadata: { stratum_project: "proj_1", stratum_env: "production" },
      },
    });
    expect(operatorGateway("stratum-code-review", undefined, "staging")).toEqual({
      gateway: { id: "stratum-code-review", metadata: { stratum_env: "staging" } },
    });
    expect(operatorGateway("stratum-code-review", undefined, " ")).toEqual({
      gateway: { id: "stratum-code-review" },
    });
  });

  it("adds no gateway when none is named, so nothing is sent to one by accident", () => {
    expect(operatorGateway(undefined)).toEqual({});
    expect(operatorGateway("   ", { stratum_project: "proj_1" })).toEqual({});
  });

  it("keeps a third-party model on the operator's gateway, not the account's default", async () => {
    const ai = {
      run: vi.fn(async () => ({ output_text: "{}", usage: { input_tokens: 1, output_tokens: 1 } })),
    } as unknown as AiBinding;
    const provider = new WorkersAiProvider(ai, operatorGateway("stratum-code-review"));
    await provider.run("openai/gpt-5.6-luna", [{ role: "user", content: "hi" }]);
    expect(ai.run).toHaveBeenCalledWith("openai/gpt-5.6-luna", expect.anything(), {
      gateway: { id: "stratum-code-review" },
      extraHeaders: { "cf-aig-collect-log-payload": "false" },
    });
  });
});
