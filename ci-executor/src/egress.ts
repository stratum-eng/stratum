/**
 * Everything a job's container can reach (#415, ADR 012).
 *
 * The container starts with `enableInternet: false`. A hostname resolves only
 * if an intercept is registered for it, and an intercepted request arrives
 * HERE, in the Worker, as a `fetch()` on one of the two entrypoints below.
 * Nothing leaves the container that this file did not send.
 *
 * Two rules shape every handler:
 *
 * 1. An intercept is matched on the TLS server name, but the URL the handler
 *    sees is built from the `Host` header — which the code in the container
 *    writes. So a handler never trusts that it was reached for "its" host: it
 *    checks the scheme and the exact hostname of the request itself.
 * 2. The upstream request is BUILT, never forwarded. The repository proxy
 *    takes nothing from the container's URL but which of two git endpoints it
 *    asked for, and it does not follow redirects: a credential goes to the one
 *    URL Stratum named and nowhere a response points.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { type Env, GIT_HOST, readDeploySecret, readReviewToken } from "./config";
import type { ReviewRunner } from "./job-object";

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

function refusal(status: number, message: string): Response {
  return new Response(`stratum-ci: ${message}\n`, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

/** The request's URL, if it is plain `https://<hostname>/…` on the default port. */
function httpsRequestUrl(request: Request): URL | null {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") {
    return null;
  }
  return url;
}

export interface GitProxyProps {
  /** The repository's real smart-HTTP URL, from the signed dispatch. */
  upstream: string;
  /** `Basic …` for it. Read-only, short-lived, and never sent to the container. */
  authorization: string;
}

/** What a fetch needs from the client, and nothing that could carry state. */
const GIT_REQUEST_HEADERS = ["content-type", "accept", "git-protocol", "content-encoding"];
const GIT_RESPONSE_HEADERS = ["content-type", "cache-control"];

/**
 * Serve `https://git.stratum.internal/repo.git` as a read-only view of one
 * repository: the two requests a `git fetch` makes, and no others.
 */
export async function handleGitProxy(
  request: Request,
  props: GitProxyProps,
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  const url = httpsRequestUrl(request);
  if (url === null) return refusal(400, "only https requests are proxied");
  if (url.hostname !== GIT_HOST) return refusal(403, "this proxy serves one repository");

  let upstream: string;
  if (
    request.method === "GET" &&
    url.pathname === "/repo.git/info/refs" &&
    url.search === "?service=git-upload-pack"
  ) {
    upstream = `${props.upstream}/info/refs?service=git-upload-pack`;
  } else if (
    request.method === "POST" &&
    url.pathname === "/repo.git/git-upload-pack" &&
    url.search === ""
  ) {
    upstream = `${props.upstream}/git-upload-pack`;
  } else {
    // Including every push endpoint: the credential is read-only, and this is
    // the second reason a job cannot write to the repository.
    return refusal(403, "only fetching the repository is allowed");
  }

  const headers = new Headers();
  for (const name of GIT_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set("Authorization", props.authorization);
  headers.set("User-Agent", "stratum-ci-executor");

  let response: Response;
  try {
    response = await fetchImpl(upstream, {
      method: request.method,
      headers,
      body: request.method === "POST" ? request.body : null,
      // Never "follow": the next hop would receive the Authorization header.
      redirect: "manual",
    });
  } catch {
    return refusal(502, "the repository could not be reached");
  }
  if (response.status >= 300 && response.status < 400) {
    return refusal(502, "the repository answered with a redirect, which is not followed");
  }

  const out = new Headers();
  for (const name of GIT_RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) out.set(name, value);
  }
  return new Response(response.body, { status: response.status, headers: out });
}

export interface AllowlistProps {
  /** Exact hostnames. No globs: an entry is one host. */
  hosts: string[];
}

/** Headers that describe one connection, not the request; never forwarded. */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
];

/**
 * Pass a request through to an allowlisted host, unchanged and uncredentialed.
 *
 * Redirects go back to the client as they are. If it follows one, the new
 * host is either on the allowlist — and arrives here again — or does not
 * resolve inside the container at all.
 */
export async function handleAllowedEgress(
  request: Request,
  props: AllowlistProps,
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  const url = httpsRequestUrl(request);
  if (url === null) return refusal(400, "only https requests are allowed");
  if (!props.hosts.includes(url.hostname)) {
    return refusal(403, `'${url.hostname}' is not on this job's network allowlist`);
  }

  const headers = new Headers(request.headers);
  for (const name of HOP_BY_HOP) headers.delete(name);
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  try {
    return await fetchImpl(`https://${url.hostname}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body: hasBody ? request.body : null,
      redirect: "manual",
    });
  } catch {
    return refusal(502, `'${url.hostname}' could not be reached`);
  }
}

export interface CredentialProxyProps {
  /** The one hostname the credential is for. */
  host: string;
  /** NAME of the secret on this Worker. The value is never in props or storage. */
  secret: string;
}

/**
 * Headers a deploy job may not choose: anything that authenticates. The
 * credential on the upstream request is the executor's, and only that one.
 * The `x-auth-*` names are Cloudflare's other API authentication headers.
 */
const CREDENTIAL_HEADERS = [
  "authorization",
  "cookie",
  "x-auth-key",
  "x-auth-email",
  "x-auth-user-service-key",
];

/**
 * Send a deploy job's request to the one host a credential is for, with that
 * credential attached here, outside the container (#416, ADR 012).
 *
 * The same rules as the repository proxy, for the same reason — the request's
 * `Host` is written by code in the container, so reaching this handler proves
 * nothing about where the request is meant to go:
 *
 * - the scheme must be https and the hostname exactly `props.host`;
 * - the upstream URL is built from `props.host`, taking only the path and
 *   query from the container;
 * - whatever credential the container sent is dropped and replaced;
 * - a redirect is never followed, and is not passed back either: the next hop
 *   would not get the credential, so a tool that followed it would fail in a
 *   way that reads as an authentication problem. It is refused by name.
 *
 * `token` is passed in so the function stays pure for tests; in the Worker it
 * is read from the secret store for this one request.
 */
export async function handleCredentialedEgress(
  request: Request,
  props: CredentialProxyProps,
  token: string | undefined,
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  const url = httpsRequestUrl(request);
  if (url === null) return refusal(400, "only https requests are allowed");
  if (url.hostname !== props.host) {
    return refusal(403, `this credential is for '${props.host}' and is sent nowhere else`);
  }
  if (token === undefined || token === "") {
    return refusal(503, `deploy secret ${props.secret} is not set on the executor`);
  }

  const headers = new Headers(request.headers);
  for (const name of [...HOP_BY_HOP, ...CREDENTIAL_HEADERS]) headers.delete(name);
  headers.set("Authorization", `Bearer ${token}`);
  const hasBody = request.method !== "GET" && request.method !== "HEAD";

  let response: Response;
  try {
    response = await fetchImpl(`https://${props.host}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body: hasBody ? request.body : null,
      // Never "follow": the next hop would receive the Authorization header.
      redirect: "manual",
    });
  } catch {
    return refusal(502, `'${props.host}' could not be reached`);
  }
  if (response.status >= 300 && response.status < 400) {
    return refusal(
      502,
      `'${props.host}' answered with a redirect, which is not followed with a credential`,
    );
  }

  const out = new Headers(response.headers);
  for (const name of [...HOP_BY_HOP, "set-cookie"]) out.delete(name);
  return new Response(response.body, { status: response.status, headers: out });
}

/** The repository, as the container sees it. One instance per job, by props. */
export class GitProxy extends WorkerEntrypoint<unknown, GitProxyProps> {
  override fetch(request: Request): Promise<Response> {
    return handleGitProxy(request, this.ctx.props);
  }
}

/** The package registries and whatever else the job's allowlist names. */
export class EgressAllowlist extends WorkerEntrypoint<unknown, AllowlistProps> {
  override fetch(request: Request): Promise<Response> {
    return handleAllowedEgress(request, this.ctx.props);
  }
}

/**
 * A host a deploy job reaches with the executor's credential. Registered only
 * by the deploy profile's own Durable Object class; the credential is read
 * from this Worker's secret store per request and never enters a job.
 */
export class DeployCredentialProxy extends WorkerEntrypoint<unknown, CredentialProxyProps> {
  override fetch(request: Request): Promise<Response> {
    return handleCredentialedEgress(
      request,
      this.ctx.props,
      readDeploySecret(this.env, this.ctx.props.secret),
    );
  }
}

// ------------------------------------------------------------------ review

export interface ReviewGatewayProps {
  /** The review job whose meter the calls count against. */
  jobId: string;
  /** `gateway.ai.cloudflare.com`. */
  host: string;
  /** `/v1/<account>/<gateway>/openai/`, from the executor's own settings. */
  pathPrefix: string;
  /** The one model a call may name. */
  model: string;
  maxInputTokens: number;
  maxRequests: number;
}

/** What one model call used, as the provider reported it. */
export interface ReviewUsage {
  /** All input, cached included. */
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

/** A review job's running total, held by the job's own Durable Object. */
export interface ReviewMeter {
  /**
   * Count one call against the job's limits, holding its estimated input
   * tokens until its usage is recorded, or say which limit it would pass.
   */
  reserve(estimatedInputTokens: number): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Record a call's usage and release what was held for it (0 usage when it failed). */
  record(usage: ReviewUsage, reservedInputTokens: number): Promise<void>;
  /** Stop the job's model calls for good, with the reason its report gives. */
  stop(reason: string): Promise<void>;
}

/**
 * What a review's report says when the AI Gateway's spend limit refused a
 * call. Fixed words: the refusal's own body is never passed on.
 */
export const SPEND_LIMIT_REASON =
  "AI review limit reached: the AI Gateway spend limit refused the call";

/** Words that name spend, a budget or a balance, as Cloudflare's billing refusals use them. */
const SPEND_WORDS =
  /insufficient[\w\s]{0,40}?(?:balance|credits?)|unified billing balance|spend(?:ing)? limit|budget (?:limit|exceeded|reached)|over budget|payment error/i;
/** Gateway billing refusal codes, as `"code": 2052` or `2052:`. */
const SPEND_CODES = /"code"\s*:\s*(?:2052|2021)\b|\b(?:2052|2021)\s*:/;
/** Bytes of a refusal's body read to tell a spend limit from a rate limit. */
const REFUSAL_BODY_BYTES = 4096;

/**
 * Read the first `limit` bytes of a body without buffering the rest, and hand
 * back a stream of the whole body (those bytes first) for passing on.
 */
async function peekBody(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<{ head: Uint8Array; rest: ReadableStream<Uint8Array> }> {
  if (body === null)
    return { head: new Uint8Array(0), rest: new Response("").body as ReadableStream<Uint8Array> };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let done = false;
  while (total < limit) {
    const next = await reader.read();
    if (next.done) {
      done = true;
      break;
    }
    chunks.push(next.value);
    total += next.value.byteLength;
  }
  const head = new Uint8Array(Math.min(total, limit));
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= head.length) break;
    const part = chunk.subarray(0, head.length - offset);
    head.set(part, offset);
    offset += part.byteLength;
  }
  const rest = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (done) controller.close();
    },
    async pull(controller) {
      const next = await reader.read();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return { head, rest };
}

/**
 * Whether the gateway refused a call for its spend limit: a 402, or a 403 or
 * 429 whose body names spend, a budget or a balance. An ordinary rate limit,
 * also a 429, names none of those and is passed back to the job as it was.
 * Cloudflare documents a spend limit as a 429 and its billing refusals as 402
 * (codes 2052, 2021) or 403 (2049); "Unified billing rate limit exceeded"
 * (2018) is a rate limit.
 */
export function isSpendLimitRefusal(status: number, body: string): boolean {
  if (status === 402) return true;
  if (status !== 403 && status !== 429) return false;
  const text = body.slice(0, REFUSAL_BODY_BYTES);
  return SPEND_WORDS.test(text) || SPEND_CODES.test(text);
}

/** A model call carries the conversation so far; Codex's largest are a few MB. */
export const MAX_MODEL_REQUEST_BYTES = 16 * 1024 * 1024;
/** Bytes of an event stream kept while looking for its usage, past the last line break. */
const MAX_SSE_LINE_BYTES = 4 * 1024 * 1024;

/**
 * Gateway options are the operator's to choose, not the job's: a `cf-aig-*`
 * header could switch caching off, name a custom cost, or carry a second
 * credential. All are dropped, with the credential headers.
 */
function isGatewayOption(name: string): boolean {
  return name.toLowerCase().startsWith("cf-aig-");
}

/** An answer Codex prints as the reason a call failed, in the shape OpenAI's API uses. */
function modelRefusal(status: number, message: string): Response {
  return Response.json(
    { error: { message: `stratum-review: ${message}`, type: "stratum_review", code: null } },
    { status },
  );
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** The `usage` of a Responses API answer, or null when it has none. */
export function usageOf(value: unknown): ReviewUsage | null {
  if (typeof value !== "object" || value === null) return null;
  const usage = (value as { usage?: unknown }).usage;
  if (typeof usage !== "object" || usage === null) return null;
  const u = usage as {
    input_tokens?: unknown;
    output_tokens?: unknown;
    input_tokens_details?: { cached_tokens?: unknown } | null;
  };
  if (typeof u.input_tokens !== "number" && typeof u.output_tokens !== "number") return null;
  return {
    inputTokens: numberOr(u.input_tokens, 0),
    cachedInputTokens: numberOr(u.input_tokens_details?.cached_tokens, 0),
    outputTokens: numberOr(u.output_tokens, 0),
  };
}

/**
 * Read a Responses API event stream to its end and return the usage its last
 * `response.*` event carried. Reading it to the end is not optional: this is
 * the second branch of a tee, and a branch nobody reads holds the whole stream.
 */
export async function usageFromEventStream(
  stream: ReadableStream<Uint8Array>,
): Promise<ReviewUsage | null> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let found: ReviewUsage | null = null;
  const take = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "" || data === "[DONE]") return;
    try {
      const event = JSON.parse(data) as { type?: unknown; response?: unknown };
      if (typeof event.type === "string" && event.type.startsWith("response.")) {
        const usage = usageOf(event.response);
        if (usage !== null) found = usage;
      }
    } catch {
      // Not JSON: not an event that can carry usage.
    }
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let at = buffer.indexOf("\n");
    while (at >= 0) {
      take(buffer.slice(0, at).replace(/\r$/, ""));
      buffer = buffer.slice(at + 1);
      at = buffer.indexOf("\n");
    }
    // One enormous line without a break is not an event this needs.
    if (buffer.length > MAX_SSE_LINE_BYTES) buffer = "";
  }
  take(buffer.trim());
  return found;
}

/** Read at most `limit` bytes of a request body as text; null when it is larger. */
async function boundedText(request: Request, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > limit) return null;
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * Send a review job's model call to the operator's AI Gateway route, with the
 * gateway token attached here, outside the container (SI-105).
 *
 * The reviewer reads a change nobody has reviewed, so everything it sends is
 * treated as written by that change's author:
 *
 * - **One endpoint.** https, the gateway's exact host, `POST` to exactly
 *   `<pathPrefix>responses` (the Responses API, the only one Codex speaks).
 *   The prefix pins the account and gateway, so the token reaches one route.
 * - **One model.** A call naming any other model is refused, so text in a
 *   change cannot move the review onto a dearer model.
 * - **A budget.** Each call is counted before it is sent; once the job's
 *   input tokens or calls reach their caps, further calls are refused. Usage
 *   is read from the provider's own answer, on its way back, so the job
 *   cannot under-report it.
 * - **The credential is the executor's.** Whatever authentication or gateway
 *   option the container sent is dropped; a redirect is refused, never
 *   followed.
 *
 * `token`, `meter` and `waitUntil` are passed in so the function stays pure
 * for tests.
 */
export async function handleGatewayEgress(
  request: Request,
  props: ReviewGatewayProps,
  token: string | undefined,
  meter: ReviewMeter,
  waitUntil: (work: Promise<unknown>) => void,
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  const url = httpsRequestUrl(request);
  if (url === null) return refusal(400, "only https requests are allowed");
  if (url.hostname !== props.host) {
    return refusal(403, `a review job's model calls go to '${props.host}' and nowhere else`);
  }
  if (
    request.method !== "POST" ||
    url.pathname !== `${props.pathPrefix}responses` ||
    url.search !== ""
  ) {
    return modelRefusal(403, "only the Responses API on this review's gateway route is allowed");
  }
  if (token === undefined || token === "") {
    return modelRefusal(503, "REVIEW_GATEWAY_TOKEN is not set on the executor");
  }

  const raw = await boundedText(request, MAX_MODEL_REQUEST_BYTES);
  if (raw === null) return modelRefusal(413, "the model call is too large");
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return modelRefusal(400, "the model call is not JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return modelRefusal(400, "the model call is not a JSON object");
  }
  if ((body as { model?: unknown }).model !== props.model) {
    return modelRefusal(403, `this review may call model '${props.model}' only`);
  }

  // What the call is held at until its usage arrives, and counted as if the
  // answer reports none: its whole request as fresh input, about four bytes a
  // token. An over-count, the safe side.
  const estimate: ReviewUsage = {
    inputTokens: Math.ceil(raw.length / 4),
    cachedInputTokens: 0,
    outputTokens: 0,
  };
  const noUsage: ReviewUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  const recordOr = (usage: ReviewUsage | null) =>
    meter.record(usage ?? estimate, estimate.inputTokens).catch((error: unknown) => {
      console.error("review: could not record a model call's usage", String(error));
    });
  // A call that never reached the model used nothing: release what it held.
  const release = () => waitUntil(recordOr(noUsage));

  // A 400, not a 429: Codex retries a 429, and a spent budget does not refill.
  const reserved = await meter.reserve(estimate.inputTokens);
  if (!reserved.ok) return modelRefusal(400, reserved.reason);

  const headers = new Headers(request.headers);
  for (const name of [...HOP_BY_HOP, ...CREDENTIAL_HEADERS, "content-length"]) {
    headers.delete(name);
  }
  for (const name of [...headers.keys()]) if (isGatewayOption(name)) headers.delete(name);
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("Content-Type", "application/json");
  // Labels the call in the gateway's own logs; the operator's, not the job's.
  headers.set("cf-aig-metadata", JSON.stringify({ source: "stratum-review", job: props.jobId }));
  // Keep the request and response (the diff and the files the agent reads)
  // out of the gateway's logs; its metadata log stays (SI-178).
  headers.set("cf-aig-collect-log-payload", "false");

  let response: Response;
  try {
    response = await fetchImpl(`https://${props.host}${url.pathname}`, {
      method: "POST",
      headers,
      body: raw,
      // Never "follow": the next hop would receive the Authorization header.
      redirect: "manual",
    });
  } catch {
    release();
    return modelRefusal(502, `'${props.host}' could not be reached`);
  }
  if (response.status >= 300 && response.status < 400) {
    release();
    return modelRefusal(502, `'${props.host}' answered with a redirect, which is not followed`);
  }

  const out = new Headers(response.headers);
  for (const name of [...HOP_BY_HOP, "set-cookie"]) out.delete(name);
  if (
    !response.ok &&
    (response.status === 402 || response.status === 403 || response.status === 429)
  ) {
    release();
    const peeked = await peekBody(response.body, REFUSAL_BODY_BYTES).catch(() => null);
    const head = peeked === null ? "" : new TextDecoder().decode(peeked.head);
    if (isSpendLimitRefusal(response.status, head)) {
      peeked?.rest.cancel().catch(() => undefined);
      // A spent budget does not refill: stop the job's calls, and answer with
      // a 400, which Codex does not retry, where a 429 would be retried.
      await meter.stop(SPEND_LIMIT_REASON).catch((error: unknown) => {
        console.error("review: could not stop the meter", String(error));
      });
      return modelRefusal(400, SPEND_LIMIT_REASON);
    }
    return new Response(peeked?.rest ?? null, { status: response.status, headers: out });
  }
  if (!response.ok || response.body === null) {
    release();
    return new Response(response.body, { status: response.status, headers: out });
  }

  const streaming = (response.headers.get("content-type") ?? "").includes("text/event-stream");
  if (streaming) {
    const [toJob, toMeter] = response.body.tee();
    waitUntil(
      usageFromEventStream(toMeter)
        .catch(() => null)
        .then(recordOr),
    );
    return new Response(toJob, { status: response.status, headers: out });
  }
  const [toJob, toMeter] = response.body.tee();
  waitUntil(
    new Response(toMeter)
      .text()
      .then((text) => {
        try {
          return usageOf(JSON.parse(text));
        } catch {
          return null;
        }
      })
      .catch(() => null)
      .then(recordOr),
  );
  return new Response(toJob, { status: response.status, headers: out });
}

/**
 * A review job's model route (SI-105). Registered only by the review profile's
 * own Durable Object class; the token is read from this Worker's secret store
 * per request and never enters a job, and the job's meter lives in that same
 * Durable Object, beyond the container's reach.
 */
export class ReviewGatewayProxy extends WorkerEntrypoint<Env, ReviewGatewayProps> {
  override fetch(request: Request): Promise<Response> {
    const props = this.ctx.props;
    const namespace = this.env.REVIEW_JOB as unknown as
      | DurableObjectNamespace<ReviewRunner>
      | undefined;
    if (namespace === undefined) {
      return Promise.resolve(modelRefusal(503, "this executor runs no reviews"));
    }
    const job = namespace.get(namespace.idFromName(props.jobId));
    const meter: ReviewMeter = {
      reserve: (estimated) => job.meterReserve(props.maxInputTokens, props.maxRequests, estimated),
      record: (usage, reserved) => job.meterRecord(usage, reserved),
      stop: (reason) => job.meterStop(reason),
    };
    return handleGatewayEgress(request, props, readReviewToken(this.env), meter, (work) =>
      this.ctx.waitUntil(work),
    );
  }
}
