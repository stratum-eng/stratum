/**
 * `--check` (SI-378): the token, Workers AI and the gateway are asked about
 * through Cloudflare's free read endpoints only, with a stubbed `fetch`. No
 * call may reach an inference or `/run` path, every call goes to
 * api.cloudflare.com over https, and the token never appears in any line.
 */
import { describe, expect, it, vi } from "vitest";
import { LLMEvaluator } from "../../src/evaluation/llm-evaluator";
import { fakeCredential } from "../helpers/fake-credential";
import { CODEX_PRICES, OCR_PRICES } from "./agents";
import { CLOUDFLARE_API, checkLines, checkPlan, modelHasPrice, runChecks } from "./check";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const TOKEN = fakeCredential("cf_", "T".repeat(40));
const GATEWAY = "stratum-code-review";
const PRICED = LLMEvaluator.DEFAULT_MODEL;
/** A Workers AI model id, for a judge asked on Workers AI. */
const CF_JUDGE = "@cf/meta/llama-4-scout-17b-16e-instruct";

type Route = (path: string) => { status: number; body: unknown } | undefined;

function ok(result: unknown) {
  return { status: 200, body: { success: true, result, errors: [] } };
}

function fail(status: number, message: string) {
  return { status, body: { success: false, errors: [{ code: status, message }] } };
}

/** Everything working: an active user token, Workers AI readable, the gateway there. */
const healthy: Route = (path) => {
  if (path === "/user/tokens/verify") return ok({ id: "t1", status: "active" });
  if (path.startsWith(`/accounts/${ACCOUNT}/ai/models/search`)) return ok([{ name: "m" }]);
  if (path === `/accounts/${ACCOUNT}/ai-gateway/gateways/${GATEWAY}`) {
    return ok({
      id: GATEWAY,
      collect_logs: true,
      rate_limiting_limit: 0,
      cache_ttl: 0,
      created_at: "2026-12-01T00:00:00Z",
      authentication: true,
    });
  }
  return undefined;
};

function stub(...routes: Route[]) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const path = url.slice(CLOUDFLARE_API.length);
    for (const route of routes) {
      const answer = route(path);
      if (answer) return new Response(JSON.stringify(answer.body), { status: answer.status });
    }
    return new Response(JSON.stringify(fail(404, "not found").body), { status: 404 });
  });
  return { fetch: fetchStub as unknown as typeof fetch, calls };
}

async function check(routes: Route[], overrides: Partial<Parameters<typeof runChecks>[0]> = {}) {
  const { fetch, calls } = stub(...routes);
  const results = await runChecks({
    accountId: ACCOUNT,
    token: TOKEN,
    gatewayId: GATEWAY,
    model: PRICED,
    fetch,
    ...overrides,
  });
  const lines = checkLines(results);
  // Wherever a check ends, nothing printed carries the token or a piece of it,
  // and every call is a read of api.cloudflare.com, never an inference.
  const printed = lines.join("\n");
  expect(printed).not.toContain(TOKEN);
  expect(printed).not.toContain(TOKEN.slice(-12));
  for (const call of calls) {
    expect(call.url.startsWith(`${CLOUDFLARE_API}/`)).toBe(true);
    expect(call.init?.method).toBe("GET");
    expect(call.url).not.toMatch(/\/run\b|\/chat\/completions|\/responses|\/messages/);
    expect(new Headers(call.init?.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);
  }
  return { results, lines, calls };
}

function byName(results: Awaited<ReturnType<typeof runChecks>>, name: string) {
  return results.find((r) => r.name === name);
}

describe("eval --check (SI-378)", () => {
  it("passes an active token that can read Workers AI and the gateway, with a priced model", async () => {
    const { results, lines, calls } = await check([healthy]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(lines.at(-1)).toBe("CHECK OK: what this run needs is ready, and no model was called.");
    // The gateway's limit and log settings are printed; other fields are not.
    expect(byName(results, "gateway")?.detail).toBe(
      `${GATEWAY} exists (cache_ttl=0, collect_logs=true, rate_limiting_limit=0)`,
    );
    expect(calls).toHaveLength(3);
  });

  it("fails an inactive token, saying to make a new one", async () => {
    const { results, lines } = await check([
      (path) => (path === "/user/tokens/verify" ? ok({ id: "t1", status: "disabled" }) : undefined),
      healthy,
    ]);
    expect(byName(results, "token")).toEqual({
      name: "token",
      ok: false,
      detail: "the token is disabled; make a new one with Workers AI Read and AI Gateway Read",
    });
    expect(lines.at(-1)).toBe("CHECK FAILED: 1 to fix before a run. No model was called.");
  });

  it("accepts a token the account owns, verified at the account's own path", async () => {
    const { results } = await check([
      (path) => {
        if (path === "/user/tokens/verify") return fail(401, "Invalid API Token");
        if (path === `/accounts/${ACCOUNT}/tokens/verify`) return ok({ status: "active" });
        return undefined;
      },
      healthy,
    ]);
    expect(byName(results, "token")).toEqual({ name: "token", ok: true, detail: "active" });
  });

  it("fails a token neither path verifies, with Cloudflare's reason", async () => {
    const { results } = await check([
      (path) => (path.endsWith("/tokens/verify") ? fail(401, "Invalid API Token") : undefined),
      healthy,
    ]);
    expect(byName(results, "token")?.ok).toBe(false);
    expect(byName(results, "token")?.detail).toBe(
      "not verified (HTTP 401: Invalid API Token); check the token and the account id",
    );
  });

  it("fails a 403 on the Workers AI read, naming the permission", async () => {
    const { results } = await check([
      (path) =>
        path.startsWith(`/accounts/${ACCOUNT}/ai/models/search`)
          ? fail(403, "Authentication error")
          : undefined,
      healthy,
    ]);
    expect(byName(results, "workers ai")).toEqual({
      name: "workers ai",
      ok: false,
      detail:
        "HTTP 403: Authentication error; give the token the Workers AI Read permission on this account",
    });
  });

  it("fails a gateway the account does not have, naming AI_GATEWAY_ID", async () => {
    const { results } = await check([healthy], { gatewayId: "no-such-gateway" });
    expect(byName(results, "gateway")).toEqual({
      name: "gateway",
      ok: false,
      detail:
        "no gateway named no-such-gateway on this account; set AI_GATEWAY_ID to the right one",
    });
  });

  it("fails a gateway read the token is refused, naming the permission", async () => {
    const { results } = await check([
      (path) => (path.includes("/ai-gateway/") ? fail(403, "Authentication error") : undefined),
      healthy,
    ]);
    expect(byName(results, "gateway")?.detail).toBe(
      "HTTP 403: Authentication error; give the token AI Gateway Read, or set AI_GATEWAY_ID",
    );
  });

  it("fails a model with no price, so the run's cost line would have no figure", async () => {
    const { results } = await check([healthy], { model: "@cf/nobody/unpriced-model" });
    expect(byName(results, "price")).toEqual({
      name: "price",
      ok: false,
      detail:
        'no price for @cf/nobody/unpriced-model; the run\'s cost would read "no price", so add it to MODEL_PRICES in src/evaluation/review-eval.ts or pick a priced --model',
    });
  });

  it("names the codex: or ocr: price table for a model with that prefix", async () => {
    const codex = await check([healthy], { model: "codex:no-such-model" });
    expect(byName(codex.results, "price")?.detail).toBe(
      'no price for codex:no-such-model; the run\'s cost would read "no price", so add it to CODEX_PRICES in tests/review-eval/agents.ts or pick a priced --model',
    );
    const ocr = await check([healthy], { model: "ocr:no-such-model" });
    expect(byName(ocr.results, "price")?.detail).toBe(
      'no price for ocr:no-such-model; the run\'s cost would read "no price", so add it to OCR_PRICES in tests/review-eval/agents.ts or pick a priced --model',
    );
  });

  it("accepts any 2xx answer that says success", async () => {
    const created = (path: string) =>
      path === "/user/tokens/verify"
        ? { status: 201, body: { success: true, result: { status: "active" }, errors: [] } }
        : undefined;
    const { results } = await check([created, healthy]);
    expect(byName(results, "token")).toEqual({ name: "token", ok: true, detail: "active" });
    // A 2xx that says it failed is still a failure.
    const { results: refused } = await check([
      (path) =>
        path === "/user/tokens/verify"
          ? { status: 200, body: { success: false, errors: [{ message: "no" }] } }
          : undefined,
      (path) =>
        path === `/accounts/${ACCOUNT}/tokens/verify`
          ? { status: 204, body: { success: false, errors: [{ message: "no" }] } }
          : undefined,
      healthy,
    ]);
    expect(byName(refused, "token")?.ok).toBe(false);
  });

  it("asks Cloudflare nothing without an account id or a token", async () => {
    const { results, calls } = await check([healthy], { accountId: undefined, token: " " });
    expect(calls).toHaveLength(0);
    expect(results.map((r) => [r.name, r.ok])).toEqual([
      ["account", false],
      ["token", false],
      ["price", true],
    ]);
  });

  it("refuses an account id that is not one, before it reaches a URL", async () => {
    const { results, calls } = await check([healthy], { accountId: "../user/tokens" });
    expect(calls).toHaveLength(0);
    expect(byName(results, "account")?.ok).toBe(false);
  });

  it("puts the gateway id in its path segment, escaped", async () => {
    const { calls } = await check([healthy], { gatewayId: "a/b?c" });
    expect(calls.some((c) => c.url.endsWith("/ai-gateway/gateways/a%2Fb%3Fc"))).toBe(true);
  });

  it("reports a network failure as a failed check, scrubbing the token from the error", async () => {
    const fetchStub = vi.fn(async () => {
      throw new Error(`connect failed for ${TOKEN}`);
    }) as unknown as typeof fetch;
    const results = await runChecks({
      accountId: ACCOUNT,
      token: TOKEN,
      gatewayId: GATEWAY,
      model: PRICED,
      fetch: fetchStub,
    });
    const printed = checkLines(results).join("\n");
    expect(printed).not.toContain(TOKEN);
    expect(printed).toContain("could not reach Cloudflare: connect failed for [token]");
    expect(results.filter((r) => !r.ok).map((r) => r.name)).toEqual([
      "token",
      "workers ai",
      "gateway",
    ]);
  });

  it("never prints the token, even when the gateway id or model is set to it by mistake", async () => {
    // check() asserts that no printed line carries the token.
    const { results } = await check([healthy], { gatewayId: TOKEN, model: TOKEN });
    expect(byName(results, "gateway")?.detail).toContain("no gateway named [token]");
    expect(byName(results, "price")?.detail).toContain("no price for [token]");
  });

  it("reads an answer that is not JSON as a failure with its status", async () => {
    const fetchStub = vi.fn(
      async () => new Response("<html>bad gateway</html>", { status: 502 }),
    ) as unknown as typeof fetch;
    const results = await runChecks({
      accountId: ACCOUNT,
      token: TOKEN,
      gatewayId: GATEWAY,
      model: PRICED,
      fetch: fetchStub,
    });
    expect(byName(results, "workers ai")?.detail).toMatch(/^HTTP 502; /);
  });
});

describe("eval --check asks only about what the run reaches (SI-378)", () => {
  it("routes each reviewer and judge as run.ts does", () => {
    const plan = (
      provider: "workers-ai" | "anthropic" | "openai",
      model: string,
      judgeModel?: string,
    ) => checkPlan({ provider, model, judgeModel });
    // codex: and ocr: go through the eval gateway on Cloudflare.
    expect(plan("workers-ai", "codex:gpt-5.6", "location")).toEqual({
      cloudflare: true,
      gateway: true,
    });
    expect(plan("anthropic", "ocr:gpt-5.6", "location")).toEqual({
      cloudflare: true,
      gateway: true,
    });
    // Workers AI, `@cf/` or a third-party model, goes straight to the account.
    expect(plan("workers-ai", PRICED)).toEqual({ cloudflare: true, gateway: false });
    expect(plan("workers-ai", "openai/gpt-5.6-luna")).toEqual({ cloudflare: true, gateway: false });
    // Anthropic and OpenAI reach no Cloudflare, unless an `@cf/` judge does.
    expect(plan("anthropic", "claude-sonnet-5-5")).toEqual({ cloudflare: false, gateway: false });
    expect(plan("openai", "gpt-5.6", "gpt-5.6-mini")).toEqual({
      cloudflare: false,
      gateway: false,
    });
    expect(plan("anthropic", "claude-sonnet-5-5", CF_JUDGE)).toEqual({
      cloudflare: true,
      gateway: false,
    });
    // A replay calls no model; only its judge can reach Cloudflare.
    expect(plan("workers-ai", "replay:runs/a.json", "location")).toEqual({
      cloudflare: false,
      gateway: false,
    });
    expect(plan("workers-ai", "replay:runs/a.json", "openai/gpt-5.6-luna")).toEqual({
      cloudflare: true,
      gateway: false,
    });
    expect(plan("anthropic", "replay:runs/a.json", "claude-sonnet-5-5")).toEqual({
      cloudflare: false,
      gateway: false,
    });
  });

  it("skips the gateway for a Workers AI run and passes", async () => {
    const { results, lines, calls } = await check([healthy], {
      plan: checkPlan({ provider: "workers-ai", model: PRICED }),
    });
    expect(byName(results, "gateway")).toEqual({
      name: "gateway",
      ok: true,
      skipped: true,
      detail: "the run does not go through the AI Gateway; only a codex: or ocr: reviewer does",
    });
    expect(lines).toContain(
      "skip  gateway     the run does not go through the AI Gateway; only a codex: or ocr: reviewer does",
    );
    expect(lines.at(-1)).toBe("CHECK OK: what this run needs is ready, and no model was called.");
    expect(calls.some((c) => c.url.includes("/ai-gateway/"))).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("sends nothing to Cloudflare for an Anthropic-only run, and passes without its credentials", async () => {
    const { results, lines, calls } = await check([healthy], {
      accountId: undefined,
      token: undefined,
      model: "claude-sonnet-5-5",
      plan: checkPlan({ provider: "anthropic", model: "claude-sonnet-5-5" }),
    });
    expect(calls).toHaveLength(0);
    expect(results.map((r) => [r.name, r.ok, r.skipped === true])).toEqual([
      ["token", true, true],
      ["workers ai", true, true],
      ["gateway", true, true],
      ["price", true, false],
    ]);
    expect(lines.slice(0, 3)).toEqual([
      "skip  token       neither the reviewer nor the judge calls Cloudflare",
      "skip  workers ai  neither the reviewer nor the judge calls Cloudflare",
      "skip  gateway     neither the reviewer nor the judge calls Cloudflare",
    ]);
    expect(lines.at(-1)).toBe("CHECK OK: what this run needs is ready, and no model was called.");
  });

  it("still checks the gateway for a codex: run, and fails a missing one", async () => {
    const codex = Object.keys(CODEX_PRICES)[0] ?? "gpt-5.6";
    const plan = checkPlan({
      provider: "workers-ai",
      model: `codex:${codex}`,
      judgeModel: "location",
    });
    const passing = await check([healthy], { model: `codex:${codex}`, plan });
    expect(passing.calls.some((c) => c.url.includes("/ai-gateway/gateways/"))).toBe(true);
    expect(byName(passing.results, "gateway")?.ok).toBe(true);
    expect(byName(passing.results, "gateway")?.skipped).toBeUndefined();
    const failing = await check([healthy], {
      model: `codex:${codex}`,
      plan,
      gatewayId: "no-such-gateway",
    });
    expect(byName(failing.results, "gateway")?.ok).toBe(false);
    expect(failing.lines.at(-1)).toBe("CHECK FAILED: 1 to fix before a run. No model was called.");
  });

  it("still asks for the Cloudflare settings when the judge needs them", async () => {
    const { results, calls } = await check([healthy], {
      accountId: undefined,
      model: "claude-sonnet-5-5",
      plan: checkPlan({ provider: "anthropic", model: "claude-sonnet-5-5", judgeModel: CF_JUDGE }),
    });
    expect(calls).toHaveLength(0);
    expect(byName(results, "account")?.ok).toBe(false);
  });
});

describe("modelHasPrice", () => {
  it("prices the gate's model, a codex: or ocr: model from its table, and a replay at nothing", () => {
    expect(modelHasPrice(PRICED)).toBe(true);
    const codex = Object.keys(CODEX_PRICES)[0];
    const ocr = Object.keys(OCR_PRICES)[0];
    if (codex) expect(modelHasPrice(`codex:${codex}`)).toBe(true);
    if (ocr) expect(modelHasPrice(`ocr:${ocr}`)).toBe(true);
    expect(modelHasPrice("replay:anything")).toBe(true);
  });

  it("finds no price for an unknown model or an inherited property name", () => {
    expect(modelHasPrice("codex:no-such-model")).toBe(false);
    expect(modelHasPrice("ocr:toString")).toBe(false);
    expect(modelHasPrice("constructor")).toBe(false);
  });
});
