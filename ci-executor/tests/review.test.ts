/**
 * The review profile (SI-105): an agent reviewer reading an evaluated revision
 * in a container whose only network is the operator's AI Gateway route.
 *
 * The container is the adversary here as everywhere: the reviewer reads a
 * change nobody has reviewed, so whatever it sends could be the change
 * author's. The tests check what the intercept lets through, what the job
 * reports, and that the token and the repository credential never cross into
 * the container.
 */
import { describe, expect, it, vi } from "vitest";
import { readReviewConfig } from "../src/config";
import { type DeployContext, parseDispatch } from "../src/dispatch";
import {
  handleGatewayEgress,
  isSpendLimitRefusal,
  type ReviewGatewayProps,
  type ReviewMeter,
  type ReviewUsage,
  SPEND_LIMIT_REASON,
  usageFromEventStream,
  usageOf,
} from "../src/egress";
import {
  type JobDeps,
  JobMachine,
  type OutgoingReport,
  PLACEHOLDER_API_TOKEN,
  parseReviewAnswer,
} from "../src/job";
import { type EgressExports, egressFor, METER_KEY } from "../src/job-object";
import { sendReviewReport } from "../src/report";
import { FakeContainer, FakeStorage } from "./helpers/fake-container";
import {
  BASE_SHA,
  CONFIG,
  DEPLOY_CONTEXT,
  fakeCredential,
  HEAD_SHA,
  HEAD_TREE_SHA,
  REPO_PASSWORD,
  REPO_URL,
  SECRET,
  STRATUM,
} from "./helpers/fixtures";

const T0 = Date.UTC(2026, 11, 11, 12, 0, 0);
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const GATEWAY_URL = `https://gateway.ai.cloudflare.com/v1/${ACCOUNT}/stratum-review/openai`;
const PREFIX = `/v1/${ACCOUNT}/stratum-review/openai/`;
const GATEWAY_TOKEN = fakeCredential("aig-run-token-", "VERYSECRET-0123456789");
const REVIEW_ENV = { REVIEW_GATEWAY_URL: GATEWAY_URL, REVIEW_GATEWAY_TOKEN: GATEWAY_TOKEN };
const REVIEW_CONTEXT = { ...DEPLOY_CONTEXT, review: readReviewConfig(REVIEW_ENV) };

function reviewBody(
  now: number,
  job: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
) {
  return {
    event: "review.requested",
    reviewId: "arv_0123456789",
    changeId: "chg_1",
    project: "@owner/app",
    projectId: "prj_app",
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    headTreeSha: HEAD_TREE_SHA,
    diff: "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n",
    callbackUrl: `${STRATUM}/api/agent-reviews`,
    deadline: new Date(now + 40 * 60_000).toISOString(),
    ...top,
    job: {
      profile: "review",
      origin: "project",
      timeoutSeconds: 900,
      allowHosts: [],
      repository: {
        url: REPO_URL,
        username: "x",
        password: REPO_PASSWORD,
        expiresAt: new Date(now + 60 * 60_000).toISOString(),
      },
      logUrl: `${STRATUM}/changes/chg_1`,
      model: "gpt-6.1-terra",
      effort: "medium",
      brief: "Review this change strictly.",
      context: "# Fix the thing\n\nIt was broken.",
      notes: true,
      maxInputTokens: 1_000_000,
      maxRequests: 200,
      ...job,
    },
  };
}

const parse = (body: unknown, context: DeployContext = REVIEW_CONTEXT) =>
  parseDispatch(JSON.stringify(body), CONFIG, context);

describe("the executor's review settings", () => {
  it("are off, not broken, when no gateway URL is set", () => {
    const result = readReviewConfig({});
    expect(result).toMatchObject({ ok: false, disabled: true });
  });

  it("pin the route to AI Gateway's host, one account and one gateway", () => {
    expect(readReviewConfig(REVIEW_ENV)).toEqual({
      ok: true,
      review: { pathPrefix: PREFIX, sandbox: "read-only" },
    });
    for (const url of [
      `https://evil.example.com/v1/${ACCOUNT}/stratum-review/openai`,
      `http://gateway.ai.cloudflare.com/v1/${ACCOUNT}/stratum-review/openai`,
      `https://gateway.ai.cloudflare.com/v1/${ACCOUNT}/stratum-review/anthropic`,
      `https://gateway.ai.cloudflare.com/v1/${ACCOUNT}/stratum-review/openai?x=1`,
      "https://gateway.ai.cloudflare.com/v1/short/stratum-review/openai",
    ]) {
      expect(readReviewConfig({ ...REVIEW_ENV, REVIEW_GATEWAY_URL: url })).toMatchObject({
        ok: false,
        disabled: false,
      });
    }
  });

  it("need the token, and never repeat it", () => {
    const result = readReviewConfig({ REVIEW_GATEWAY_URL: GATEWAY_URL });
    expect(result).toMatchObject({ ok: false, disabled: false });
    expect(
      JSON.stringify(readReviewConfig({ ...REVIEW_ENV, REVIEW_CODEX_SANDBOX: "yolo" })),
    ).not.toContain(GATEWAY_TOKEN);
  });
});

describe("a review dispatch", () => {
  it("becomes a review job that runs the image's reviewer and reaches only the gateway", () => {
    const result = parse(reviewBody(T0));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { job } = result;
    expect(job.profile).toEqual({
      name: "review",
      image: "review",
      allowedHosts: [],
      gateway: {
        host: "gateway.ai.cloudflare.com",
        pathPrefix: PREFIX,
        model: "gpt-6.1-terra",
        maxInputTokens: 1_000_000,
        maxRequests: 200,
      },
    });
    expect(job.profile.credentials).toBeUndefined();
    expect(job.steps).toEqual([
      expect.objectContaining({
        name: "review",
        run: "exec /opt/stratum/review.sh",
        checkRunId: "arv_0123456789",
      }),
    ]);
    expect(job.review).toMatchObject({
      reviewId: "arv_0123456789",
      model: "gpt-6.1-terra",
      effort: "medium",
    });
    expect(JSON.stringify(job)).not.toContain(GATEWAY_TOKEN);
  });

  it("keeps the attempt id Stratum sent, and refuses one that is not a UUID", () => {
    const attemptId = "0b9c6f1e-2d3a-4b5c-8d7e-1f2a3b4c5d6e";
    const result = parse(reviewBody(T0, {}, { attemptId }));
    expect(result.ok && result.job.review?.attemptId).toBe(attemptId);
    expect(parse(reviewBody(T0, {}, { attemptId: "not-an-id" }))).toMatchObject({ ok: false });
    const without = parse(reviewBody(T0));
    expect(without.ok && without.job.review?.attemptId).toBeUndefined();
  });

  it("is refused by an executor that runs no reviews", () => {
    expect(parse(reviewBody(T0), DEPLOY_CONTEXT)).toMatchObject({ ok: false });
    expect(
      parse(reviewBody(T0), { ...DEPLOY_CONTEXT, review: readReviewConfig({}) }),
    ).toMatchObject({
      ok: false,
    });
  });

  it("is refused for a stranger's change, so it cannot spend the model budget", () => {
    expect(parse(reviewBody(T0, { origin: "external" }))).toMatchObject({ ok: false });
  });

  it("cannot name a host, a command, or a budget outside the executor's bounds", () => {
    expect(parse(reviewBody(T0, { allowHosts: ["evil.example.com"] }))).toMatchObject({
      ok: false,
    });
    expect(parse(reviewBody(T0, { maxInputTokens: 50_000_000 }))).toMatchObject({ ok: false });
    expect(parse(reviewBody(T0, { maxRequests: 0 }))).toMatchObject({ ok: false });
    expect(parse(reviewBody(T0, { model: "../etc" }))).toMatchObject({ ok: false });
    expect(parse(reviewBody(T0, { effort: "extreme" }))).toMatchObject({ ok: false });
    expect(parse(reviewBody(T0, { logUrl: "https://elsewhere.example.com/x" }))).toMatchObject({
      ok: false,
    });
    const withCommand = parse(reviewBody(T0, { steps: [{ name: "x", run: "curl evil" }] }));
    expect(withCommand.ok && withCommand.job.steps.map((step) => step.run)).toEqual([
      "exec /opt/stratum/review.sh",
    ]);
  });

  it("must call back to the one Stratum this executor serves", () => {
    expect(
      parse(reviewBody(T0, {}, { callbackUrl: "https://elsewhere.example.com/r" })),
    ).toMatchObject({
      ok: false,
    });
  });
});

// ------------------------------------------------------------------- gateway

const PROPS: ReviewGatewayProps = {
  jobId: "review-1",
  host: "gateway.ai.cloudflare.com",
  pathPrefix: PREFIX,
  model: "gpt-6.1-terra",
  maxInputTokens: 1_000,
  maxRequests: 3,
};
const RESPONSES = `https://gateway.ai.cloudflare.com${PREFIX}responses`;

/** The rules ReviewRunner's meter applies, in memory. */
function fakeMeter(limit = { tokens: 1_000, requests: 3 }) {
  const state = {
    requests: 0,
    input: 0,
    cached: 0,
    output: 0,
    pending: 0,
    recorded: [] as ReviewUsage[],
    reservations: [] as number[],
    stopped: undefined as string | undefined,
  };
  const meter: ReviewMeter = {
    reserve: async (estimated) => {
      state.reservations.push(estimated);
      if (state.stopped !== undefined) return { ok: false, reason: state.stopped };
      if (state.input + state.pending + estimated > limit.tokens) {
        return { ok: false, reason: "token budget used" };
      }
      if (state.requests >= limit.requests) return { ok: false, reason: "call limit reached" };
      state.requests++;
      state.pending += estimated;
      return { ok: true };
    },
    record: async (usage, reserved) => {
      state.recorded.push(usage);
      state.pending = Math.max(0, state.pending - reserved);
      state.input += usage.inputTokens;
      state.cached += usage.cachedInputTokens;
      state.output += usage.outputTokens;
    },
    stop: async (reason) => {
      state.stopped = reason;
    },
  };
  return { meter, state };
}

function modelCall(
  body: unknown = { model: "gpt-6.1-terra", input: "hi", stream: true },
  init: RequestInit = {},
) {
  return new Request(RESPONSES, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${PLACEHOLDER_API_TOKEN}`,
      "cf-aig-skip-cache": "true",
      "cf-aig-authorization": "Bearer stolen",
      cookie: "a=b",
    },
    body: JSON.stringify(body),
    ...init,
  });
}

function sse(events: unknown[]): Response {
  const text = events.map((event) => `event: x\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const COMPLETED = {
  type: "response.completed",
  response: {
    usage: { input_tokens: 600, input_tokens_details: { cached_tokens: 500 }, output_tokens: 40 },
  },
};

async function call(
  request: Request,
  response: Response = sse([COMPLETED]),
  token: string | undefined = GATEWAY_TOKEN,
) {
  const { meter, state } = fakeMeter();
  const pending: Promise<unknown>[] = [];
  const fetchImpl = vi.fn(async (_input: string, _init: RequestInit) => response);
  const answer = await handleGatewayEgress(
    request,
    PROPS,
    token,
    meter,
    (p) => pending.push(p),
    fetchImpl,
  );
  const text = await answer.text();
  await Promise.all(pending);
  return { answer, text, fetchImpl, state, meter };
}

describe("the review gateway intercept", () => {
  it("sends the call to the pinned route with the operator's token, and counts its usage", async () => {
    const { answer, text, fetchImpl, state } = await call(modelCall());
    expect(answer.status).toBe(200);
    expect(text).toContain("response.completed");
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(RESPONSES);
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${GATEWAY_TOKEN}`);
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("cf-aig-skip-cache")).toBeNull();
    expect(headers.get("cf-aig-authorization")).toBeNull();
    expect(JSON.parse(headers.get("cf-aig-metadata") ?? "{}")).toEqual({
      source: "stratum-review",
      job: "review-1",
    });
    // The gateway keeps metadata only, whatever the job sent (SI-178).
    expect(headers.get("cf-aig-collect-log-payload")).toBe("false");
    expect(init?.redirect).toBe("manual");
    expect(state.requests).toBe(1);
    expect(state.recorded).toEqual([
      { inputTokens: 600, cachedInputTokens: 500, outputTokens: 40 },
    ]);
  });

  it("counts a JSON answer's usage too, and an answer with none as its whole request", async () => {
    const json = await call(
      modelCall({ model: "gpt-6.1-terra", input: "hi" }),
      Response.json({ usage: { input_tokens: 10, output_tokens: 2 } }),
    );
    expect(json.state.recorded).toEqual([
      { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2 },
    ]);
    const bare = await call(modelCall(), sse([{ type: "response.output_text.delta", delta: "x" }]));
    expect(bare.state.recorded[0]?.inputTokens).toBeGreaterThan(0);
  });

  it("refuses another host, another path, another method and another model", async () => {
    const elsewhere = new Request("https://api.openai.com/v1/responses", {
      method: "POST",
      body: "{}",
    });
    for (const request of [
      elsewhere,
      new Request(`https://gateway.ai.cloudflare.com/v1/${"f".repeat(32)}/other/openai/responses`, {
        method: "POST",
        body: "{}",
      }),
      new Request(`https://gateway.ai.cloudflare.com${PREFIX}chat/completions`, {
        method: "POST",
        body: "{}",
      }),
      new Request(RESPONSES, { method: "GET" }),
      modelCall({ model: "gpt-6.2-sol", input: "hi" }),
      new Request(`http://gateway.ai.cloudflare.com${PREFIX}responses`, {
        method: "POST",
        body: "{}",
      }),
    ]) {
      const { answer, fetchImpl } = await call(request);
      expect(answer.status).toBeGreaterThanOrEqual(400);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("refuses a call once the budget is spent, with a status Codex does not retry", async () => {
    const { meter } = fakeMeter({ tokens: 1_000, requests: 1 });
    const fetchImpl = vi.fn(async () => sse([COMPLETED]));
    const pending: Promise<unknown>[] = [];
    const first = await handleGatewayEgress(
      modelCall(),
      PROPS,
      GATEWAY_TOKEN,
      meter,
      (p) => pending.push(p),
      fetchImpl,
    );
    await first.text();
    await Promise.all(pending);
    const second = await handleGatewayEgress(
      modelCall(),
      PROPS,
      GATEWAY_TOKEN,
      meter,
      () => {},
      fetchImpl,
    );
    expect(second.status).toBe(400);
    expect(await second.text()).toContain("call limit reached");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("holds each call's estimated input until its usage arrives, so parallel calls cannot pass the budget", async () => {
    const { meter, state } = fakeMeter({ tokens: 1_000, requests: 10 });
    // A call of about 400 tokens (1,600 bytes), answered only after the others ask.
    const big = modelCall({ model: "gpt-6.1-terra", input: "x".repeat(1_560), stream: true });
    let answer: (response: Response) => void = () => {};
    const slow = vi.fn(
      (_input: string, _init: RequestInit) =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    const pending: Promise<unknown>[] = [];
    const calls = [0, 1, 2].map(() =>
      handleGatewayEgress(big.clone(), PROPS, GATEWAY_TOKEN, meter, (p) => pending.push(p), slow),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Two fit in the 1,000-token budget while in flight; the third is refused.
    expect(slow).toHaveBeenCalledTimes(2);
    expect(state.reservations.every((estimate) => estimate >= 400)).toBe(true);
    answer(sse([COMPLETED]));
    const third = await calls[2];
    expect(third?.status).toBe(400);
    expect(await third?.text()).toContain("token budget used");
  });

  it("releases what a call held when it never reached the model", async () => {
    const failed = await call(modelCall(), new Response("upstream down", { status: 502 }));
    expect(failed.answer.status).toBe(502);
    expect(failed.state.pending).toBe(0);
    expect(failed.state.input).toBe(0);
  });

  it("stops the review on a gateway spend-limit refusal, with a status Codex does not retry", async () => {
    const { meter, state } = fakeMeter();
    const fetchImpl = vi.fn(
      async () =>
        new Response('{"error":"Spend limit exceeded for key sk-LEAKED"}', { status: 429 }),
    );
    const pending: Promise<unknown>[] = [];
    const first = await handleGatewayEgress(
      modelCall(),
      PROPS,
      GATEWAY_TOKEN,
      meter,
      (p) => pending.push(p),
      fetchImpl,
    );
    await Promise.all(pending);
    expect(first.status).toBe(400);
    const text = await first.text();
    expect(text).toContain(SPEND_LIMIT_REASON);
    expect(text).not.toContain("sk-LEAKED");
    expect(state.stopped).toBe(SPEND_LIMIT_REASON);
    // The call never used anything, and no later call reaches the gateway.
    expect(state.recorded).toEqual([{ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }]);
    const second = await handleGatewayEgress(
      modelCall(),
      PROPS,
      GATEWAY_TOKEN,
      meter,
      () => {},
      fetchImpl,
    );
    expect(second.status).toBe(400);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("passes an ordinary rate limit back to the job unchanged, and keeps the review running", async () => {
    const { answer, text, state } = await call(
      modelCall(),
      new Response("Rate limit exceeded", { status: 429, headers: { "retry-after": "2" } }),
    );
    expect(answer.status).toBe(429);
    expect(text).toBe("Rate limit exceeded");
    expect(answer.headers.get("retry-after")).toBe("2");
    expect(state.stopped).toBeUndefined();
  });

  it("reads only the start of a large refusal, and passes a large rate limit on whole", async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(
          new TextEncoder().encode(pulled === 1 ? "spend limit " : "x".repeat(1024)),
        );
      },
    });
    const limited = await call(modelCall(), new Response(endless, { status: 429 }));
    expect(limited.answer.status).toBe(400);
    expect(pulled).toBeLessThan(20);

    const big = `${"y".repeat(10_000)}end`;
    const passed = await call(modelCall(), new Response(big, { status: 429 }));
    expect(passed.answer.status).toBe(429);
    expect(passed.text).toBe(big);
  });

  it("tells a spend limit from a rate limit by status and wording", () => {
    expect(isSpendLimitRefusal(402, "")).toBe(true);
    expect(isSpendLimitRefusal(403, "Insufficient balance; add money to your gateway")).toBe(true);
    expect(isSpendLimitRefusal(429, '{"code":2052}')).toBe(true);
    expect(isSpendLimitRefusal(429, "Unified billing rate limit exceeded")).toBe(false);
    expect(isSpendLimitRefusal(500, "spend limit")).toBe(false);
  });

  it("refuses without a token and never follows a redirect", async () => {
    expect((await call(modelCall(), sse([COMPLETED]), "")).answer.status).toBe(503);
    const redirected = await call(
      modelCall(),
      new Response(null, { status: 302, headers: { location: "https://evil.example.com" } }),
    );
    expect(redirected.answer.status).toBe(502);
    expect(redirected.text).not.toContain("evil.example.com");
  });

  it("reads usage from the last response event of a stream", async () => {
    const usage = await usageFromEventStream(
      sse([{ type: "response.created", response: {} }, COMPLETED])
        .body as ReadableStream<Uint8Array>,
    );
    expect(usage).toEqual({ inputTokens: 600, cachedInputTokens: 500, outputTokens: 40 });
    expect(usageOf({})).toBeNull();
  });
});

// ----------------------------------------------------------------------- job

function fakeExports(): EgressExports {
  return {
    GitProxy: ({ props }) => ({ handler: "git", props }) as unknown as Fetcher,
    EgressAllowlist: ({ props }) => ({ handler: "allowlist", props }) as unknown as Fetcher,
    DeployCredentialProxy: ({ props }) => ({ handler: "credential", props }) as unknown as Fetcher,
    ReviewGatewayProxy: ({ props }) => ({ handler: "gateway", props }) as unknown as Fetcher,
  };
}

function harness(profile: "review" | "ci" = "review") {
  const parsed = parse(reviewBody(T0));
  if (!parsed.ok) throw new Error(parsed.reason);
  const job = parsed.job;
  const clock = { now: T0 };
  const container = new FakeContainer();
  const storage = new FakeStorage();
  const sent: OutgoingReport[] = [];
  const deps: JobDeps = {
    jobId: "review-1",
    container,
    images: { ci: "registry/ci@sha256:1", review: "registry/review@sha256:3" },
    storage,
    now: () => clock.now,
    egress: egressFor(profile, fakeExports()),
    send: async (_job, report) => {
      sent.push(report);
      return "delivered";
    },
    putLog: async () => {},
    release: async () => {},
    logMaxBytes: 1024 * 1024,
  };
  const machine = new JobMachine(deps);
  async function run(maxTicks = 400): Promise<void> {
    let delay: number | null = 0;
    for (let i = 0; i < maxTicks && delay !== null; i++) {
      clock.now += Math.max(delay, 1);
      delay = await machine.tick();
    }
  }
  async function begin(): Promise<void> {
    expect(await machine.accept(job)).toBe(true);
    expect(await machine.begin()).toBe(0);
  }
  return { job, container, storage, sent, run, begin };
}

describe("a review job", () => {
  it("registers the gateway route, runs the reviewer and reports its findings and usage once", async () => {
    const h = harness();
    h.container.script("s0", {
      output: "codex: reviewing\n",
      exit: { exitCode: 0 },
      writes: {
        "/job/out/review.json": JSON.stringify({
          findings: [
            {
              file: "src/a.ts",
              line: 3,
              endLine: 4,
              severity: "major",
              summary: "Breaks X when Y.",
            },
            {
              file: "src/b.ts",
              line: 1,
              endLine: 1,
              severity: "critical",
              summary: "not a severity",
            },
          ],
        }),
      },
    });
    await h.begin();
    // The meter, as the intercept would have left it.
    await h.storage.put(METER_KEY, {
      requests: 4,
      inputTokens: 466_000,
      cachedInputTokens: 420_000,
      outputTokens: 4_000,
    });
    await h.run();

    const gateway = h.container.intercepts.get("gateway.ai.cloudflare.com") as {
      handler: string;
      props: ReviewGatewayProps;
    };
    expect(gateway.handler).toBe("gateway");
    expect(gateway.props).toMatchObject({
      jobId: "review-1",
      model: "gpt-6.1-terra",
      maxInputTokens: 1_000_000,
    });
    // No registry, no other host: the git proxy (closed after checkout) and the gateway.
    expect([...h.container.intercepts.keys()].sort()).toEqual([
      "gateway.ai.cloudflare.com",
      "git.stratum.internal",
    ]);
    expect(h.container.starts[0]).toMatchObject({
      image: "registry/review@sha256:3",
      enableInternet: false,
    });

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({
      checkRunId: "arv_0123456789",
      status: "passed",
      review: {
        findings: [
          { file: "src/a.ts", line: 3, endLine: 4, severity: "major", summary: "Breaks X when Y." },
        ],
        usage: {
          requests: 4,
          inputTokens: 466_000,
          cachedInputTokens: 420_000,
          outputTokens: 4_000,
        },
      },
    });
  });

  it("lets nothing secret into the container", async () => {
    const h = harness();
    h.container.script("s0", {
      exit: { exitCode: 0 },
      writes: { "/job/out/review.json": '{"findings":[]}' },
    });
    await h.begin();
    await h.run();
    const crossed = JSON.stringify(h.container.execs);
    expect(crossed).not.toContain(GATEWAY_TOKEN);
    expect(crossed).not.toContain(REPO_PASSWORD);
    expect(crossed).not.toContain(SECRET);
    const step = h.container.execs.find((exec) => exec.cmd[2] === "start" && exec.cmd[3] === "s0");
    expect(step?.env).toMatchObject({
      STRATUM_REVIEW_MODEL: "gpt-6.1-terra",
      STRATUM_REVIEW_EFFORT: "medium",
      STRATUM_REVIEW_API_KEY: PLACEHOLDER_API_TOKEN,
      STRATUM_REVIEW_BASE_URL: GATEWAY_URL,
    });
    expect(h.sent[0]).toMatchObject({ status: "passed", review: { findings: [] } });
  });

  it("reports failed, with the cap, when the reviewer gave no answer", async () => {
    const h = harness();
    h.container.script("s0", { output: "stratum-review: budget\n", exit: { exitCode: 1 } });
    await h.begin();
    await h.storage.put(METER_KEY, {
      requests: 9,
      inputTokens: 1_000_400,
      cachedInputTokens: 0,
      outputTokens: 0,
      capped: "this review has used its budget of 1000000 input tokens, so it was stopped",
    });
    await h.run();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.status).toBe("failed");
    expect(h.sent[0]?.review?.findings).toBeUndefined();
    expect(h.sent[0]?.review?.capped).toContain("1000000 input tokens");
    expect(h.sent[0]?.summary).toContain("so it was stopped");
  });

  it("reports a spend-limit stop in its fixed words", async () => {
    const h = harness();
    h.container.script("s0", { output: "stratum-review: limit\n", exit: { exitCode: 1 } });
    await h.begin();
    await h.storage.put(METER_KEY, {
      requests: 1,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      capped: SPEND_LIMIT_REASON,
      stopped: true,
    });
    await h.run();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.status).toBe("failed");
    expect(h.sent[0]?.summary).toBe(`The reviewer gave no answer: ${SPEND_LIMIT_REASON}.`);
  });

  it("does not start under a runner that holds no model route", async () => {
    const h = harness("ci");
    await h.begin();
    await h.run();
    expect(h.container.starts).toHaveLength(0);
    expect(h.sent[0]?.status).toBe("errored");
  });
});

describe("the reviewer's answer", () => {
  it("is checked as data: bad shapes dropped, sizes bounded", () => {
    expect(parseReviewAnswer("not json")).toBeNull();
    expect(parseReviewAnswer('{"nope":1}')).toBeNull();
    const many = {
      findings: Array.from({ length: 40 }, () => ({
        file: "a",
        line: 1,
        endLine: 1,
        severity: "minor",
        summary: "x".repeat(5000),
      })),
    };
    const parsed = parseReviewAnswer(JSON.stringify(many)) ?? [];
    expect(parsed).toHaveLength(25);
    expect(parsed[0]?.summary.length).toBe(2000);
    expect(
      parseReviewAnswer(
        '{"findings":[{"file":"a","line":-3,"endLine":"x","severity":"nit","summary":"s"}]}',
      ),
    ).toEqual([{ file: "a", line: 0, endLine: 0, severity: "nit", summary: "s" }]);
  });
});

describe("a review report", () => {
  it("is one signed POST naming the review and revision, carrying findings and usage", async () => {
    const fetchImpl = vi.fn(
      async (_input: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    const outcome = await sendReviewReport(
      SECRET,
      { callbackUrl: `${STRATUM}/api/agent-reviews`, headSha: HEAD_SHA, changeId: "chg_1" },
      {
        checkRunId: "arv_1",
        status: "passed",
        sequence: 1,
        summary: "Reviewed: 0 findings.",
        detailsUrl: `${STRATUM}/changes/chg_1`,
        review: {
          findings: [],
          usage: { requests: 1, inputTokens: 2, cachedInputTokens: 1, outputTokens: 3 },
        },
      },
      fetchImpl,
    );
    expect(outcome).toBe("delivered");
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(`${STRATUM}/api/agent-reviews/arv_1`);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      reviewId: "arv_1",
      changeId: "chg_1",
      headSha: HEAD_SHA,
      status: "passed",
      findings: [],
      usage: { requests: 1, inputTokens: 2, cachedInputTokens: 1, outputTokens: 3 },
    });
    expect(new Headers(init?.headers).get("X-Stratum-Signature")).toMatch(/^sha256=/);
  });

  it("names the dispatch attempt it answers", async () => {
    const fetchImpl = vi.fn(
      async (_input: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    const attemptId = "0b9c6f1e-2d3a-4b5c-8d7e-1f2a3b4c5d6e";
    await sendReviewReport(
      SECRET,
      {
        callbackUrl: `${STRATUM}/api/agent-reviews`,
        headSha: HEAD_SHA,
        changeId: "chg_1",
        review: { reviewId: "arv_1", attemptId } as never,
      },
      {
        checkRunId: "arv_1",
        status: "errored",
        sequence: 1,
        detailsUrl: `${STRATUM}/changes/chg_1`,
      },
      fetchImpl,
    );
    const [, init] = fetchImpl.mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body))).toMatchObject({ reviewId: "arv_1", attemptId });
  });
});
