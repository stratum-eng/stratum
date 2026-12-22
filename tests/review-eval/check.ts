/**
 * `npm run eval:review -- --check` (SI-378): before a recorded run, make sure
 * the Cloudflare token and the AI Gateway the run will use are there and
 * readable, without calling a model or spending anything.
 *
 * This reads the same `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and
 * gateway id the run reads and asks Cloudflare's free read endpoints, only for
 * what the run's reviewer and judge use ({@link checkPlan}):
 *
 * - the token is active (`GET /user/tokens/verify`, or the account-token form
 *   `GET /accounts/{id}/tokens/verify` for a token the account owns);
 * - the token can read Workers AI on the account (one page of the model list,
 *   no inference);
 * - the gateway exists on the account, with its limit and log settings;
 * - the run's model has a price, so the run's cost line has a figure.
 *
 * These are reads: they show the token is active and can read, not that it
 * may run inference. A check the run does not need is printed as skipped.
 *
 * The token goes only to `https://api.cloudflare.com`, in the Authorization
 * header, and no line printed carries it or any part of it.
 */
import { modelPrice } from "../../src/evaluation/review-eval";
import { CODEX_PRICES, OCR_PRICES } from "./agents";

/** Cloudflare's API, the only host the token is sent to. */
export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

/** Which outside services a run reaches, so `--check` asks only about those. */
export interface CheckPlan {
  /** The run calls a model on Cloudflare with `CLOUDFLARE_API_TOKEN`. */
  cloudflare: boolean;
  /** The run sends its calls through the AI Gateway (`AI_GATEWAY_ID`). Implies `cloudflare`. */
  gateway: boolean;
}

/** The parts of a run's flags that decide where its reviewer and judge go. */
export interface PlannedRun {
  provider: "workers-ai" | "anthropic" | "openai";
  /** The reviewer's model, as the run resolves it. */
  model: string;
  /** `--judge-model`, `location` for `--judge location`, or undefined for the reviewer's model. */
  judgeModel?: string | undefined;
}

/**
 * Where a run's reviewer and judge send their calls, as run.ts and agents.ts
 * route them:
 *
 * - `codex:` and `ocr:` reviewers use Cloudflare, AI Gateway's OpenAI path on
 *   the eval gateway first (`probeCodexRoute`), so the gateway too;
 * - `replay:` calls no model;
 * - any other model on `--provider workers-ai` goes to the account's REST API:
 *   `/ai/run/` for the default model or an `@cf/` one, the OpenAI-compatible
 *   `/ai/v1` for any other `--model`; neither names the eval gateway;
 * - `--provider anthropic` and `--provider openai` call their own APIs;
 * - the judge, unless `location`, is asked on Workers AI when its model is
 *   `@cf/` and differs from the reviewer's, otherwise on the run's provider.
 */
export function checkPlan(run: PlannedRun): CheckPlan {
  const { provider, model, judgeModel } = run;
  const gateway = model.startsWith("codex:") || model.startsWith("ocr:");
  const reviewer = gateway || (!model.startsWith("replay:") && provider === "workers-ai");
  // A judge with the reviewer's own model shares the reviewer's provider.
  const judge =
    judgeModel !== undefined &&
    judgeModel !== "location" &&
    judgeModel !== model &&
    (judgeModel.startsWith("@cf/") || provider === "workers-ai");
  return { cloudflare: reviewer || judge, gateway };
}

/** What `--check` reads: the run's own settings, and a fetch to stub in tests. */
export interface CheckInput {
  accountId: string | undefined;
  token: string | undefined;
  gatewayId: string;
  model: string;
  /**
   * What the run reaches. Absent, every check runs, as for a `codex:` run;
   * run.ts passes {@link checkPlan} of the run's own flags.
   */
  plan?: CheckPlan;
  fetch?: typeof fetch;
}

/**
 * One check's outcome: a name, whether it passed, and what it found or what to
 * fix. A skipped check (one the run does not need) has `ok: true`, so it never
 * fails the check, and `skipped: true`, so it is not printed as a pass.
 */
export interface CheckResult {
  name: string;
  ok: boolean;
  skipped?: boolean;
  detail: string;
}

/** Cloudflare account ids are 32 hex characters; anything else is a typo, and never goes in a path. */
const ACCOUNT_ID = /^[0-9a-f]{32}$/i;

/** Gateway settings worth printing before a run: its limits and its logging. */
const GATEWAY_SETTING = /limit|spend|budget|log|cache_ttl|rate/i;

interface CloudflareAnswer {
  status: number;
  body: { success?: boolean; result?: unknown; errors?: Array<{ message?: unknown }> } | undefined;
}

/**
 * Whether the run's model has a price the harness can use: `replay:` costs
 * nothing, `codex:` and `ocr:` read their own tables, anything else the gate's.
 */
export function modelHasPrice(model: string): boolean {
  if (model.startsWith("replay:")) return true;
  if (model.startsWith("codex:")) return Object.hasOwn(CODEX_PRICES, model.slice("codex:".length));
  if (model.startsWith("ocr:")) return Object.hasOwn(OCR_PRICES, model.slice("ocr:".length));
  return modelPrice(model) !== undefined;
}

/** Why a check was skipped: the run never reaches Cloudflare. */
const NO_CLOUDFLARE = "neither the reviewer nor the judge calls Cloudflare";
/** Why the gateway check was skipped: the run's calls go straight to Cloudflare. */
const NO_GATEWAY =
  "the run does not go through the AI Gateway; only a codex: or ocr: reviewer does";

/** Where a model with no price gets one: its prefix's table, else the gate's. */
function priceTable(model: string): string {
  if (model.startsWith("codex:")) return "CODEX_PRICES in tests/review-eval/agents.ts";
  if (model.startsWith("ocr:")) return "OCR_PRICES in tests/review-eval/agents.ts";
  return "MODEL_PRICES in src/evaluation/review-eval.ts";
}

/**
 * Runs the checks the plan needs, and marks the rest skipped. Never throws: a
 * failure to reach Cloudflare is a failed check.
 */
export async function runChecks(input: CheckInput): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const plan = input.plan ?? { cloudflare: true, gateway: true };
  const skip = (name: string, detail: string): CheckResult => ({
    name,
    ok: true,
    skipped: true,
    detail,
  });
  const doFetch = input.fetch ?? fetch;
  const token = input.token?.trim() ?? "";
  const accountId = input.accountId?.trim() ?? "";

  /** Never print the token, even inside a message Cloudflare sends back. */
  const scrub = (text: string): string => (token ? text.split(token).join("[token]") : text);

  const ask = async (path: string): Promise<CloudflareAnswer | Error> => {
    try {
      const response = await doFetch(`${CLOUDFLARE_API}${path}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
      });
      let body: CloudflareAnswer["body"];
      try {
        body = (await response.json()) as CloudflareAnswer["body"];
      } catch {
        body = undefined;
      }
      return { status: response.status, body };
    } catch (error) {
      return new Error(scrub(error instanceof Error ? error.message : String(error)));
    }
  };

  /** Cloudflare's own reason, when it gave one, else the HTTP status. */
  const reason = (answer: CloudflareAnswer | Error): string => {
    if (answer instanceof Error) return `could not reach Cloudflare: ${answer.message}`;
    const message = answer.body?.errors?.find((e) => typeof e.message === "string")?.message;
    return `HTTP ${answer.status}${typeof message === "string" ? `: ${scrub(message)}` : ""}`;
  };
  /** The answer, when Cloudflare said success; undefined for any failure. */
  const succeeded = (answer: CloudflareAnswer | Error): CloudflareAnswer | undefined =>
    !(answer instanceof Error) &&
    answer.status >= 200 &&
    answer.status < 300 &&
    answer.body?.success === true
      ? answer
      : undefined;

  const settings = [
    {
      name: "account",
      ok: ACCOUNT_ID.test(accountId),
      detail: ACCOUNT_ID.test(accountId)
        ? "CLOUDFLARE_ACCOUNT_ID is set"
        : "set CLOUDFLARE_ACCOUNT_ID to the account's 32-character id",
    },
    {
      name: "token",
      ok: token.length > 0,
      detail: token.length > 0 ? "CLOUDFLARE_API_TOKEN is set" : "set CLOUDFLARE_API_TOKEN",
    },
  ];
  const missing = settings.filter((s) => !s.ok);
  if (!plan.cloudflare && !plan.gateway) {
    // Nothing is sent: an Anthropic or OpenAI run, or a replay judged by location.
    results.push(
      skip("token", NO_CLOUDFLARE),
      skip("workers ai", NO_CLOUDFLARE),
      skip("gateway", NO_CLOUDFLARE),
    );
  } else if (missing.length > 0) {
    results.push(...missing);
  } else {
    // 1. The token is active. A user token answers at /user; a token the
    // account owns answers only at the account's own path.
    const asUser = await ask("/user/tokens/verify");
    const verified = succeeded(asUser) ? asUser : await ask(`/accounts/${accountId}/tokens/verify`);
    const status = (succeeded(verified)?.body?.result as { status?: unknown } | undefined)?.status;
    results.push(
      status === "active"
        ? { name: "token", ok: true, detail: "active" }
        : {
            name: "token",
            ok: false,
            detail:
              typeof status === "string"
                ? `the token is ${status}; make a new one with Workers AI Read and AI Gateway Read`
                : `not verified (${reason(verified)}); check the token and the account id`,
          },
    );

    // 2. Workers AI is readable with it: one page of the model list, no inference.
    const models = await ask(`/accounts/${accountId}/ai/models/search?per_page=1`);
    results.push(
      succeeded(models) !== undefined
        ? { name: "workers ai", ok: true, detail: "the token can read Workers AI on the account" }
        : {
            name: "workers ai",
            ok: false,
            detail: `${reason(models)}; give the token the Workers AI Read permission on this account`,
          },
    );

    // 3. The gateway the run sends its calls through, when it uses one.
    const gateway = plan.gateway
      ? await ask(
          `/accounts/${accountId}/ai-gateway/gateways/${encodeURIComponent(input.gatewayId)}`,
        )
      : undefined;
    const gatewayFound = gateway === undefined ? undefined : succeeded(gateway);
    if (gateway === undefined) {
      results.push(skip("gateway", NO_GATEWAY));
    } else if (gatewayFound) {
      const found = (gatewayFound.body?.result ?? {}) as Record<string, unknown>;
      const shown = Object.entries(found)
        .filter(
          ([key, value]) =>
            GATEWAY_SETTING.test(key) &&
            (typeof value === "number" || typeof value === "boolean" || typeof value === "string"),
        )
        .map(([key, value]) => `${key}=${String(value)}`)
        .sort();
      results.push({
        name: "gateway",
        ok: true,
        detail: `${input.gatewayId} exists${shown.length > 0 ? ` (${shown.join(", ")})` : ""}`,
      });
    } else {
      const notFound = !(gateway instanceof Error) && gateway.status === 404;
      results.push({
        name: "gateway",
        ok: false,
        detail: notFound
          ? `no gateway named ${input.gatewayId} on this account; set AI_GATEWAY_ID to the right one`
          : `${reason(gateway)}; give the token AI Gateway Read, or set AI_GATEWAY_ID`,
      });
    }
  }

  // 4. The run's cost line needs a price for its model.
  results.push(
    modelHasPrice(input.model)
      ? { name: "price", ok: true, detail: `${input.model} has a price` }
      : {
          name: "price",
          ok: false,
          detail: `no price for ${input.model}; the run's cost would read "no price", so add it to ${priceTable(input.model)} or pick a priced --model`,
        },
  );
  // Every line is scrubbed, not only errors: a gateway id or model name set to
  // the token by mistake must not print it either.
  return results.map((result) => ({ ...result, detail: scrub(result.detail) }));
}

/** One line per check, then the verdict, for the console. */
export function checkLines(results: readonly CheckResult[]): string[] {
  const lines = results.map(
    (r) => `${r.skipped ? "skip" : r.ok ? "pass" : "FAIL"}  ${r.name.padEnd(11)} ${r.detail}`,
  );
  const failed = results.filter((r) => !r.ok).length;
  lines.push(
    failed === 0
      ? "CHECK OK: what this run needs is ready, and no model was called."
      : `CHECK FAILED: ${failed} to fix before a run. No model was called.`,
  );
  return lines;
}
