import type { AiBinding } from "../types";
import { AppError, ExternalServiceError } from "../utils/errors";
import type { Result } from "../utils/result";
import { err, ok } from "../utils/result";
import { AiLimitReachedError, isAiSpendLimitRefusal } from "./ai-limit";
import { LLM_MAX_OUTPUT_TOKENS } from "./limits";

/**
 * One turn of the conversation handed to a provider. Structurally identical to
 * the shape `AiBinding.run` already takes, so `WorkersAiProvider` forwards it
 * unchanged.
 */
export interface Message {
  role: string;
  content: string;
}

/** Token counts a provider actually reported. Never an estimate — see `LlmResponse.usage`. */
export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  /**
   * Of `inputTokens`, how many the provider served from its prompt cache and
   * billed at the cached-input rate. Present only when the provider reported a
   * usable count; absent means "none known", priced as full input.
   */
  cachedInputTokens?: number;
}

export interface LlmResponse {
  /** The assistant's text. Empty string when the provider returned a well-formed
   * response carrying no text, which the evaluator then fails closed on. */
  text: string;
  /**
   * Present only when the provider reported real token counts. Its absence is
   * load-bearing: the evaluator falls back to the `~4 chars/token` estimate and
   * marks the cost sample `estimated`. That distinction is **per response, not
   * per source**: every provider here reports counts when it has them (Workers
   * AI included), and any response that omits `usage` — or reports one this
   * file will not trust, see `usageOrNothing` — is estimated.
   */
  usage?: LlmUsage;
}

/**
 * The seam between the LLM evaluator and whoever actually runs the model.
 *
 * Errors are values: a provider never throws across this boundary. Two error
 * shapes are distinguished, because they mean different things to the gate:
 * `LlmProviderResponseError` for a response that arrived but cannot be used
 * (which fails the evaluation closed with a readable reason), and any other
 * `AppError` for a transport failure.
 */
export interface LlmProvider {
  run(
    model: string,
    messages: Message[],
    options?: RunOptions,
  ): Promise<Result<LlmResponse, AppError>>;
}

/**
 * What a caller asks of one call beyond the conversation (SI-30). Every field
 * is optional, and a provider that cannot honour one ignores it rather than
 * failing: the evaluator parses and validates the answer whatever was asked.
 */
export interface RunOptions {
  /**
   * The most output tokens the answer may use. Defaults to
   * `LLM_MAX_OUTPUT_TOKENS`, so a caller that names none still gets a real
   * budget rather than a provider's default (256 on Workers AI).
   */
  maxOutputTokens?: number;
  /**
   * A JSON Schema the answer should fill. Sent as JSON mode where the provider
   * supports it (Workers AI's `response_format`). A model that cannot meet it
   * is asked again once without it, so JSON mode can only help.
   */
  jsonSchema?: Record<string, unknown>;
  /**
   * Sent as `reasoning_effort` by the providers that take it (Workers AI and
   * OpenAI-compatible servers), and as `output_config.effort` by Anthropic,
   * where `none` becomes `low` (current Claude models cannot turn thinking
   * off). Absent, the model's own default applies.
   */
  reasoningEffort?: "none" | "low" | "medium" | "high";
  /**
   * When the caller stops waiting for this call, as epoch milliseconds. A
   * wrapper that would only start the call after this skips it instead of
   * sending it (SI-83): the review has already given up on the answer, and a
   * late call would still be billed and still count against the AI review
   * budgets. Providers that talk to a model ignore it; their own transport
   * timeout bounds a call that did start.
   */
  deadlineAt?: number;
  /**
   * Where the call stands, shared between the caller and a wrapper that may
   * hold it before sending it (SI-115). A wrapper that tracks it marks the call
   * `waiting` when it takes it and `sent` just before the model is called, and
   * never sends a call the caller has marked `skipped`. So a caller that gives
   * up on a `waiting` call can mark it `skipped` and know nothing was billed.
   * Providers that talk to a model leave it alone; `unknown` then means the
   * caller cannot tell, and must assume the call was sent.
   */
  ticket?: CallTicket;
}

/** See {@link RunOptions.ticket}. */
export interface CallTicket {
  state: "unknown" | "waiting" | "sent" | "skipped";
}

/**
 * The provider answered, but the answer is unusable — a non-2xx status, a body
 * that is not JSON, a JSON body of the wrong shape, a verdict truncated at the
 * token cap, or a stream where a completion was expected.
 *
 * **The message is metadata only.** It reaches the user: `LLMEvaluator`
 * intercepts every error of this class and interpolates the message into the
 * `EvalResult.reason` it fails the gate closed with. A provider's error body
 * can quote the request — which contains the diff — and some providers echo the
 * credential that failed, so nothing the provider sent is ever interpolated
 * into it: these messages carry an HTTP status, a fixed description of the
 * shape problem, or a constant this file chose, and nothing else.
 */
export class LlmProviderResponseError extends AppError {
  /**
   * Token counts the provider reported for a response that cannot be used.
   *
   * Present only where the provider *billed* the call anyway — a verdict
   * truncated at the token cap is a completed, charged generation. The
   * evaluator records it as a cost sample, so a run the provider charged for is
   * not recorded as zero. Absent for every failure that produced no tokens (a
   * non-2xx status, an unreadable body), which must not be billed.
   */
  readonly usage?: LlmUsage;

  constructor(message: string, cause?: unknown, usage?: LlmUsage) {
    super(message, "LLM_PROVIDER_RESPONSE", 502);
    this.name = "LlmProviderResponseError";
    // Attached rather than described: a `SyntaxError` from `JSON.parse` quotes
    // the bytes that failed, which are the provider's body — exactly what the
    // message must not carry. Dropping it entirely would swallow the only
    // record of what went wrong, and `LLMEvaluator` logs it (operator-visible)
    // without ever putting it in the user-visible reason.
    if (cause !== undefined) this.cause = cause;
    if (usage !== undefined) this.usage = usage;
  }
}

function transportError(error: unknown): AppError {
  const message = error instanceof Error ? error.message : String(error);
  // The AI Gateway's spend limit: fixed words, and the caller does not retry.
  if (isAiSpendLimitRefusal(undefined, message)) return new AiLimitReachedError();
  return new ExternalServiceError(
    "LLM",
    message,
    error instanceof Error ? error : undefined,
  ) as AppError;
}

/** Bytes of a refusal's body read to tell a spend limit from a rate limit. */
const REFUSAL_BODY_BYTES = 4096;

/**
 * The first {@link REFUSAL_BODY_BYTES} of a refusal's body, read no further: a
 * large error body is never buffered whole. The rest is cancelled.
 */
async function refusalHead(response: Response): Promise<string> {
  const body = response.body;
  if (body === null || body === undefined) {
    return (await response.text()).slice(0, REFUSAL_BODY_BYTES);
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < REFUSAL_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
  const head = new Uint8Array(Math.min(total, REFUSAL_BODY_BYTES));
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= head.length) break;
    const part = chunk.subarray(0, head.length - offset);
    head.set(part, offset);
    offset += part.byteLength;
  }
  return new TextDecoder().decode(head);
}

/** Whether a non-2xx answer is the AI Gateway's spend limit refusing the call. */
async function isSpendLimitResponse(response: Response): Promise<boolean> {
  if (response.status === 402) return true;
  if (response.status !== 403 && response.status !== 429) return false;
  try {
    return isAiSpendLimitRefusal(response.status, await refusalHead(response));
  } catch {
    return false;
  }
}

/** How long any provider gets before the gate gives up on it. */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * The two constant messages the request path can fail with. Constants rather
 * than interpolations because both are reached with attacker-influenced values
 * in hand — a redirect `Location`, or a header value that could not be built —
 * and every message from this file becomes a user-visible evaluation reason.
 */
const REDIRECT_REFUSED = "provider redirected the request, which is not followed";
const HEADER_CONSTRUCTION_FAILED = "provider request headers could not be constructed";

export interface ProviderOptions {
  /** Give up on the request after this many milliseconds. */
  timeoutMs?: number;
  /**
   * Workers AI only: send the call through this AI Gateway, with this metadata
   * on its log entry (SI-60). Absent, the call goes straight to Workers AI.
   */
  gateway?: { id: string; metadata?: Record<string, string | number | boolean> };
  /**
   * Workers AI only: sent as `x-session-affinity`, so calls that share it go to
   * the same model instance and reuse its cached prompt prefix (SI-38). One id
   * per project: the system prompt and policy context lead every review of
   * that project, so they are the prefix that repeats. Absent, no header.
   */
  sessionAffinity?: string;
  /**
   * Workers AI only: ask AI Gateway to route a third-party model's call to the
   * provider's Zero Data Retention endpoints (SI-210), with
   * {@link GATEWAY_ZDR_HEADER}. Sent only for a third-party model through a
   * gateway, never for a Workers AI (`@cf/`, `@hf/`) model. Off unless the
   * operator sets `AI_GATEWAY_ZDR` to `on` ({@link gatewayZdrEnabled}).
   */
  zeroDataRetention?: boolean;
}

/**
 * Whether the operator turned on AI Gateway's Zero Data Retention for review
 * calls (SI-210): only the exact value `on`. Anything else, unset included,
 * leaves it off, since a model the gateway can't serve under it could fail
 * every review.
 */
export function gatewayZdrEnabled(value: string | undefined): boolean {
  return value === "on";
}

/**
 * The `gateway` option for a platform-paid Workers AI call: the operator's AI
 * Gateway (`REVIEW_AI_GATEWAY_ID`) when one is named, with this metadata on its
 * log entry, and nothing when none is. Every platform-paid call builds its
 * option here, so none of them lands on the account's `default` gateway, where
 * the operator's spend limit and logs do not see it.
 */
export function operatorGateway(
  gatewayId: string | undefined,
  metadata?: Record<string, string | number | boolean>,
  environment?: string,
): Pick<ProviderOptions, "gateway"> {
  const id = gatewayId?.trim();
  if (!id) return {};
  // The deployment that made the call (`stratum_env`), so the daily spend
  // check can tell production's calls from staging's on a shared gateway.
  const env = environment?.trim();
  const tagged = { ...(metadata ?? {}), ...(env ? { stratum_env: env } : {}) };
  return { gateway: { id, ...(Object.keys(tagged).length > 0 ? { metadata: tagged } : {}) } };
}

/**
 * Bound a call that cannot be cancelled.
 *
 * `AiBinding.run` takes no `AbortSignal`, so unlike the HTTP providers there is
 * nothing here to abort: the inference keeps running (and is still billed)
 * after this rejects. What it bounds is how long the *gate* waits, which is the
 * failure that matters — a binding that never settles otherwise holds the
 * evaluation open for as long as the Worker's own limits allow.
 */
function withTimeout<T>(work: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} did not respond within ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  return Promise.race([work, expiry]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * Did Workers AI refuse the request because of JSON mode, rather than fail it?
 * Matched on the error's message: the binding throws a plain `Error` whose
 * text names JSON mode when a model cannot take `response_format` or cannot
 * meet the schema. Anything else stays a transport failure.
 */
function isJsonModeRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /json[ _-]?mode|response_format|json_schema/i.test(message);
}

/**
 * AI Gateway's per-request switch for storing request and response bodies in
 * its logs. `false` keeps the metadata log and drops the bodies.
 */
export const GATEWAY_LOG_PAYLOAD_HEADER = "cf-aig-collect-log-payload";

/**
 * AI Gateway's per-request switch for Zero Data Retention on a Unified Billing
 * call to a third-party model: `true` routes it to provider endpoints that
 * keep neither the request nor the response (SI-210).
 */
export const GATEWAY_ZDR_HEADER = "cf-aig-zdr";

/**
 * The Workers AI binding, and the default. Behaviour here is deliberately
 * identical to what `LLMEvaluator` did inline before the seam existed:
 * a `ReadableStream` is rejected rather than consumed, and a response object
 * with no usable text (in either of the two shapes `run` reads) yields `""` so
 * the evaluator fails it closed as unparseable output rather than treating it
 * as a distinct condition.
 *
 * It does report token counts — Cloudflare documents the synchronous output of
 * a text-generation model as `response`, `tool_calls` and `usage`, and its own
 * generated types name the counts `usage.prompt_tokens` /
 * `usage.completion_tokens` (`AiTextGenerationOutput` in
 * `@cloudflare/workers-types`). They go through the same `usageOrNothing`
 * validation as the HTTP providers, so this path falls back to the
 * `~4 chars/token` estimate only when a response actually omits them.
 */
export class WorkersAiProvider implements LlmProvider {
  constructor(
    private ai: AiBinding,
    private options: ProviderOptions = {},
  ) {}

  async run(
    model: string,
    messages: Message[],
    options: RunOptions = {},
  ): Promise<Result<LlmResponse, AppError>> {
    // A model id in `{author}/{model}` form without Workers AI's `@cf/` or
    // `@hf/` (`openai/gpt-5.6-luna`) is a third-party model
    // the binding reaches through AI Gateway, billed to the account's credits
    // (Unified Billing, SI-33). It takes OpenAI's request: the cap is
    // `max_completion_tokens`, and Workers AI's `json_schema` shape is not
    // OpenAI's, so it is not sent; the evaluator validates the verdict as it
    // does for any model. It needs a gateway: the operator's, or the
    // account's `default`, which Cloudflare creates on first use.
    const thirdParty = !model.startsWith("@") && model.includes("/");
    // OpenAI's own models (`openai/...`) take OpenAI's Responses request, and
    // GPT-5.6 Luna and Terra take nothing else: Cloudflare lists "Responses" as
    // their only request format, and AI Gateway rejects fields a model does not
    // accept. Every other third-party model keeps the chat shape.
    const responses = thirdParty && model.startsWith("openai/");
    // Always a real budget (SI-30): with none, Workers AI stops a text model at
    // 256 output tokens, which cut every thorough verdict off mid-object.
    const maxTokens = options.maxOutputTokens ?? LLM_MAX_OUTPUT_TOKENS;
    const request: Parameters<AiBinding["run"]>[1] = responses
      ? responsesRequest(messages, maxTokens, options.reasoningEffort)
      : {
          messages,
          ...(thirdParty ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
          ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
        };
    const gateway = this.options.gateway ?? (thirdParty ? { id: "default" } : undefined);
    const extraHeaders: Record<string, string> = {
      // Workers AI's own prompt-cache routing; a third-party provider caches
      // by prefix on its side and has no use for the header.
      ...(this.options.sessionAffinity && !thirdParty
        ? { "x-session-affinity": this.options.sessionAffinity }
        : {}),
      // A gateway logs each call, and by default its log keeps the request
      // and response: for a review, the diff and the code around it (SI-178).
      // This keeps the log's metadata (model, tokens, cost, status) and drops
      // the bodies.
      ...(gateway ? { [GATEWAY_LOG_PAYLOAD_HEADER]: "false" } : {}),
      // Zero Data Retention at the model's provider (SI-210): only for a
      // third-party model through a gateway, and only when the operator
      // turned it on. Workers AI models run on Cloudflare and take no header.
      ...(this.options.zeroDataRetention === true && thirdParty && gateway
        ? { [GATEWAY_ZDR_HEADER]: "true" }
        : {}),
    };
    const runOptions = {
      ...(gateway ? { gateway } : {}),
      ...(Object.keys(extraHeaders).length > 0 ? { extraHeaders } : {}),
    };
    const jsonSchema = thirdParty ? undefined : options.jsonSchema;
    const call = (body: Parameters<AiBinding["run"]>[1]) =>
      Object.keys(runOptions).length > 0
        ? this.ai.run(model, body, runOptions)
        : this.ai.run(model, body);
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const started = Date.now();
    let raw: Awaited<ReturnType<AiBinding["run"]>>;
    try {
      raw = await withTimeout(
        call(
          jsonSchema
            ? {
                ...request,
                response_format: { type: "json_schema", json_schema: jsonSchema },
              }
            : request,
        ),
        timeoutMs,
        "Workers AI",
      );
    } catch (error) {
      // JSON mode is not on every model, and a model that has it can still
      // answer "JSON Mode couldn't be met". Neither is a transport failure: ask
      // once more without it, inside what is left of the same timeout, and let
      // the evaluator validate the answer as it always has.
      const remainingMs = timeoutMs - (Date.now() - started);
      const failure = transportError(error);
      if (
        failure instanceof AiLimitReachedError ||
        !jsonSchema ||
        !isJsonModeRefusal(error) ||
        remainingMs <= 0
      ) {
        return err(failure);
      }
      try {
        raw = await withTimeout(call(request), remainingMs, "Workers AI");
      } catch (retryError) {
        return err(transportError(retryError));
      }
    }

    if (raw instanceof ReadableStream) {
      return err(new LlmProviderResponseError("unexpected stream response"));
    }

    if (responses) return responsesResult(raw);

    const usage = withCachedTokens(
      usageOrNothing(raw.usage?.prompt_tokens, raw.usage?.completion_tokens),
      raw.usage?.prompt_tokens_details?.cached_tokens,
    );

    // Workers AI answers in more than one shape, by model. Older models return
    // `{ response: "<text>" }`. Current ones also return an OpenAI chat
    // completion, with the text in `choices[0].message.content`; some of those
    // leave `response` out, and some set it to the verdict ALREADY PARSED into
    // an object. Reading only a string `response` turns every one of those
    // verdicts into an empty string.
    const choice = Array.isArray(raw.choices) ? raw.choices[0] : undefined;

    // The newer models reason before they answer, and that counts toward their
    // output limit. Cut off there, what is left is half a verdict or none; name
    // it as that, the way the HTTP providers do, instead of as unparseable
    // output. Billed, like theirs.
    if (choice?.finish_reason === "length") {
      return err(
        new LlmProviderResponseError(
          "provider response was truncated at the model's output limit",
          undefined,
          usage.usage,
        ) as AppError,
      );
    }

    // Checked, not asserted: every field here is optional in the binding's
    // types, and the evaluator dereferences `.length` on whatever comes back.
    const content = choice?.message?.content;
    const text =
      typeof raw.response === "string"
        ? raw.response
        : typeof content === "string"
          ? content
          : typeof raw.response === "object" && raw.response !== null
            ? JSON.stringify(raw.response)
            : "";
    return ok({ text, ...usage });
  }
}

/**
 * A chat transcript as OpenAI's Responses request (SI-33): the system prompt as
 * `instructions`, the other turns as `input`, the cap as `max_output_tokens`
 * and the effort as `reasoning.effort`.
 */
function responsesRequest(
  messages: Message[],
  maxTokens: number,
  effort: RunOptions["reasoningEffort"],
): Parameters<AiBinding["run"]>[1] {
  const instructions = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  return {
    ...(instructions.length > 0 ? { instructions } : {}),
    input: messages
      .filter((m) => m.role !== "system")
      .map((m) => ({ role: m.role, content: m.content })),
    max_output_tokens: maxTokens,
    ...(effort ? { reasoning: { effort } } : {}),
  };
}

type BindingResult = Exclude<Awaited<ReturnType<AiBinding["run"]>>, ReadableStream>;

/**
 * Read a Responses API result (SI-33). The text is in the `output` items of
 * type `message`, in content parts of type `output_text`; some clients also
 * set a top-level `output_text`. A cut-off answer says so with
 * `status: "incomplete"` and `incomplete_details.reason: "max_output_tokens"`.
 * An answer with no text at all is an error, never an empty verdict.
 */
function responsesResult(raw: BindingResult): Result<LlmResponse, AppError> {
  const usage = withCachedTokens(
    usageOrNothing(raw.usage?.input_tokens, raw.usage?.output_tokens),
    raw.usage?.input_tokens_details?.cached_tokens,
  );
  if (raw.status === "incomplete") {
    const reason = raw.incomplete_details?.reason;
    return err(
      new LlmProviderResponseError(
        reason === "max_output_tokens"
          ? "provider response was truncated at the model's output limit"
          : "provider response was incomplete",
        // The provider's own reason stays in the operator-only cause: the
        // message becomes the verdict's user-visible why.
        reason,
        usage.usage,
      ) as AppError,
    );
  }
  const text =
    typeof raw.output_text === "string" && raw.output_text.length > 0
      ? raw.output_text
      : outputText(raw.output);
  if (text.length === 0) {
    return err(
      new LlmProviderResponseError(
        "provider response had no output text",
        undefined,
        usage.usage,
      ) as AppError,
    );
  }
  return ok({ text, ...usage });
}

/** The text of every `output_text` part of every `message` item, in order. */
function outputText(output: unknown): string {
  if (!Array.isArray(output)) return "";
  const parts: string[] = [];
  for (const item of output) {
    if (item === null || typeof item !== "object") continue;
    const { type, content } = item as { type?: unknown; content?: unknown };
    if (type !== "message" || !Array.isArray(content)) continue;
    for (const part of content) {
      if (part === null || typeof part !== "object") continue;
      const { type: partType, text } = part as { type?: unknown; text?: unknown };
      if (partType === "output_text" && typeof text === "string") parts.push(text);
    }
  }
  return parts.join("");
}

/**
 * Credentials and endpoints for both HTTP providers are **constructor
 * arguments supplied by the caller** — never read from `env` here, and never
 * taken from `.stratum/policy.yaml`.
 *
 * The omission is deliberate, not a gap. A base URL a repository's own policy
 * file can choose turns this Worker into a request-forgery primitive aimed at
 * whatever host the policy names, and the prompt it would receive contains the
 * diff (PRD §7). Resolving a provider name against an operator-configured
 * allowlist is Task 7's job; these classes only take what they are handed.
 */
abstract class HttpLlmProvider implements LlmProvider {
  constructor(
    protected readonly baseUrl: string,
    protected readonly apiKey: string,
    protected readonly options: ProviderOptions = {},
  ) {}

  abstract run(
    model: string,
    messages: Message[],
    options?: RunOptions,
  ): Promise<Result<LlmResponse, AppError>>;

  /**
   * POST a JSON body and parse a JSON response, converting every failure into
   * a `Result`. Returns the decoded body as `unknown`: each provider validates
   * its own shape, because a body that parsed is not a body that can be read.
   */
  protected async post(path: string, headers: Record<string, string>, body: unknown) {
    // Built HERE, outside the try, and never from inside it. `new Headers` throws
    // a `TypeError` whose message QUOTES the offending value, and the value here
    // is the project's API key: inside the try that message would become a
    // transport error, then an `ExternalServiceError`, then `EvalResult.reason`,
    // which is persisted on the change and rendered on a page that is
    // world-readable for a public project. The store rejects control characters
    // in a secret value (`storage/project-secrets.ts`) so this should be
    // unreachable; it is the second of the two ends, and it maps to a constant
    // that interpolates nothing.
    let requestHeaders: Headers;
    try {
      requestHeaders = new Headers({ "content-type": "application/json", ...headers });
    } catch {
      return err(new LlmProviderResponseError(HEADER_CONSTRUCTION_FAILED) as AppError);
    }

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );

    try {
      const response = await fetch(`${this.baseUrl.replace(/\/+$/, "")}${path}`, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(body),
        signal: controller.signal,
        // Never follow a redirect: the allowlist binds the host this request was
        // *sent* to, and a followed 3xx would re-send the prompt (the diff and
        // the policy) to a host nobody validated — with `x-api-key` still
        // attached, since the Fetch spec strips only `Authorization`
        // cross-origin. The sibling `webhook-evaluator.ts` does the same.
        redirect: "manual",
      });

      if (response.status >= 300 && response.status < 400) {
        return err(new LlmProviderResponseError(REDIRECT_REFUSED) as AppError);
      }

      if (!response.ok) {
        // The AI Gateway's spend limit is read from the status and, for a 403
        // or 429, the body's wording. The body is only matched, never kept.
        if (await isSpendLimitResponse(response)) return err(new AiLimitReachedError());
        // The status, never the body: an error body can echo the API key that
        // failed, and this message becomes a user-visible evaluation reason.
        return err(
          new LlmProviderResponseError(`provider returned HTTP ${response.status}`) as AppError,
        );
      }

      // Read the bytes first, parse them second. `response.json()` rejects both
      // when the transfer drops mid-body and when a body that arrived whole is
      // not JSON, and those mean opposite things to the gate: the first is a
      // transport failure the caller surfaces (it falls to the outer catch),
      // the second fails the evaluation closed with a user-visible reason.
      const raw = await response.text();
      try {
        return ok(JSON.parse(raw) as unknown);
      } catch (error) {
        return err(
          new LlmProviderResponseError("provider response was not valid JSON", error) as AppError,
        );
      }
    } catch (error) {
      return err(transportError(error));
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * The output budget for one verdict when the caller names none, shared by every
 * provider so the gate is bounded by the same number whichever one runs it.
 * The evaluator always names it (`LLM_MAX_OUTPUT_TOKENS`, SI-30); a response
 * that needs more than this has stopped answering the question it was asked.
 */
const VERDICT_TOKEN_BUDGET = LLM_MAX_OUTPUT_TOKENS;

/**
 * Anthropic's Messages API: `POST {baseUrl}/messages`, `x-api-key` plus the
 * required `anthropic-version` header, assistant text in `content[]` blocks of
 * type `text`, real token counts in `usage.input_tokens` / `usage.output_tokens`.
 *
 * Docs: https://platform.claude.com/docs/en/api/messages/create and
 * https://platform.claude.com/docs/en/api/overview (headers table).
 */
export class AnthropicProvider extends HttpLlmProvider {
  /** Pinned rather than configurable: the API is versioned by this header, and
   * a value the caller could vary is a shape this code has not been written for. */
  static readonly API_VERSION = "2023-06-01";
  /** The evaluator asks for one small JSON verdict; `max_tokens` is required. */
  static readonly MAX_TOKENS = VERDICT_TOKEN_BUDGET;

  async run(
    model: string,
    messages: Message[],
    options: RunOptions = {},
  ): Promise<Result<LlmResponse, AppError>> {
    const maxTokens = options.maxOutputTokens ?? AnthropicProvider.MAX_TOKENS;
    // Anthropic takes the system prompt as a top-level parameter, not as a
    // message with role "system" — a system-role message is rejected.
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const turns = messages.filter((m) => m.role !== "system");

    const posted = await this.post(
      "/messages",
      {
        "x-api-key": this.apiKey,
        "anthropic-version": AnthropicProvider.API_VERSION,
      },
      {
        model,
        max_tokens: maxTokens,
        ...(options.reasoningEffort
          ? {
              output_config: {
                effort: options.reasoningEffort === "none" ? "low" : options.reasoningEffort,
              },
            }
          : {}),
        ...(system.length > 0 ? { system } : {}),
        messages: turns,
      },
    );
    if (!posted.success) return posted;

    const body = posted.data as {
      content?: unknown;
      stop_reason?: unknown;
      usage?: { input_tokens?: unknown; output_tokens?: unknown };
    } | null;

    if (body === null || typeof body !== "object" || !Array.isArray(body.content)) {
      return err(
        new LlmProviderResponseError("provider response had no content array") as AppError,
      );
    }

    // A verdict cut off at our own cap is well-formed JSON containing half a
    // JSON object, so without this the evaluator fails closed blaming the
    // model's formatting for a limit this file chose. Anthropic says so
    // explicitly: `stop_reason` is `"max_tokens"` in exactly that case.
    if (body.stop_reason === "max_tokens") {
      // With the counts: the generation ran to the cap and the provider billed
      // it, so an unusable verdict here still costs real tokens.
      return err(
        new LlmProviderResponseError(
          `provider response was truncated at the ${maxTokens}-token limit`,
          undefined,
          usageOrNothing(body.usage?.input_tokens, body.usage?.output_tokens).usage,
        ) as AppError,
      );
    }

    const text = body.content
      .filter(
        (block): block is { type: "text"; text: string } =>
          typeof block === "object" &&
          block !== null &&
          (block as { type?: unknown }).type === "text" &&
          typeof (block as { text?: unknown }).text === "string",
      )
      .map((block) => block.text)
      .join("");

    return ok({ text, ...usageOrNothing(body.usage?.input_tokens, body.usage?.output_tokens) });
  }
}

/**
 * The OpenAI Chat Completions shape, which OpenAI, OpenRouter, Groq, Together
 * and a self-hosted vLLM server all speak: `POST {baseUrl}/chat/completions`
 * with `Authorization: Bearer`, assistant text at `choices[0].message.content`,
 * token counts at `usage.prompt_tokens` / `usage.completion_tokens`.
 *
 * Docs: https://developers.openai.com/api/reference/chat-completions/overview,
 * https://openrouter.ai/docs/api-reference/chat-completion,
 * https://console.groq.com/docs/api-reference,
 * https://docs.vllm.ai/en/latest/serving/openai_compatible_server/.
 */
export class OpenAiCompatibleProvider extends HttpLlmProvider {
  /** The same budget the Anthropic sibling sends; see `VERDICT_TOKEN_BUDGET`. */
  static readonly MAX_COMPLETION_TOKENS = VERDICT_TOKEN_BUDGET;

  async run(
    model: string,
    messages: Message[],
    options: RunOptions = {},
  ): Promise<Result<LlmResponse, AppError>> {
    const maxTokens = options.maxOutputTokens ?? OpenAiCompatibleProvider.MAX_COMPLETION_TOKENS;
    // `max_completion_tokens`, never `max_tokens`: OpenAI documents `max_tokens`
    // as deprecated in its favour and "not compatible with o-series models",
    // Groq documents the same deprecation, and OpenRouter and vLLM take either.
    // Together AI documents only `max_tokens` and its schema does not forbid
    // extra fields, so there the bound is still the timeout — an unenforced
    // field on one vendor beats a 400 on the ones that reject `max_tokens`.
    const posted = await this.post(
      "/chat/completions",
      { authorization: `Bearer ${this.apiKey}` },
      {
        model,
        messages,
        max_completion_tokens: maxTokens,
        ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
      },
    );
    if (!posted.success) return posted;

    const body = posted.data as {
      choices?: unknown;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
    } | null;

    if (body === null || typeof body !== "object" || !Array.isArray(body.choices)) {
      return err(
        new LlmProviderResponseError("provider response had no choices array") as AppError,
      );
    }

    const choice = body.choices[0] as
      | { message?: { content?: unknown }; finish_reason?: unknown }
      | undefined;

    // The same truncation the Anthropic path reports, under this shape's name
    // for it: `finish_reason: "length"` means the cap above ended the verdict,
    // not the model, and the half-object left behind must not be reported as
    // the model's own formatting failure.
    if (choice?.finish_reason === "length") {
      // Billed, like the Anthropic sibling — see the note there.
      return err(
        new LlmProviderResponseError(
          `provider response was truncated at the ${maxTokens}-token limit`,
          undefined,
          usageOrNothing(body.usage?.prompt_tokens, body.usage?.completion_tokens).usage,
        ) as AppError,
      );
    }

    const content = choice?.message?.content;
    if (typeof content !== "string") {
      return err(
        new LlmProviderResponseError("provider response had no assistant message text") as AppError,
      );
    }

    return ok({
      text: content,
      ...usageOrNothing(body.usage?.prompt_tokens, body.usage?.completion_tokens),
    });
  }
}

/**
 * A count that could actually be a number of tokens: a non-negative integer.
 *
 * `Number.isInteger` already excludes `NaN` and both infinities, so the whole
 * test is integrality plus sign. Both halves matter downstream — a negative
 * quantity becomes a ledger row for negative spend, and a fractional one a
 * fractional token — and neither is a count any provider can legitimately
 * report, so a value failing this is a malformed `usage`, not a small error.
 */
function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Report usage only when both counts are usable. A partial or malformed
 * `usage` object is treated as absent rather than half-trusted: a wrong token
 * count recorded as exact is worse than an estimate labelled as one — the
 * estimate at least carries `estimated: true` into `cost_records`.
 */
function usageOrNothing(input: unknown, output: unknown): { usage?: LlmUsage } {
  if (!isTokenCount(input) || !isTokenCount(output)) return {};
  return { usage: { inputTokens: input, outputTokens: output } };
}

/**
 * Attach the cached share of the input, when the provider reported one that
 * fits inside it. Cached tokens are a subset of `prompt_tokens` in the
 * chat-completion shape, so a count above the input total is malformed and
 * dropped: pricing then treats every input token as uncached, which can only
 * over-count, the safe direction for a spend cap.
 */
function withCachedTokens(base: { usage?: LlmUsage }, cached: unknown): { usage?: LlmUsage } {
  if (!base.usage || !isTokenCount(cached) || cached === 0) return base;
  if (cached > base.usage.inputTokens) return base;
  return { usage: { ...base.usage, cachedInputTokens: cached } };
}
