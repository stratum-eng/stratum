import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { numberDiffLines } from "../src/evaluation/diff-lines";
import { llmTimeoutMs } from "../src/evaluation/limits";
import type { LlmEvaluatorConfig } from "../src/evaluation/types";
import {
  CANARY_MODEL,
  CANARY_UNSOUND_DIFF,
  EVALUATION_HEALTH_ALERT_TITLE,
  MAX_CANARY_ATTEMPT_MS,
  MAX_CANARY_MODELS,
  canaryExtraModels,
  canaryPath,
  parseCanaryExtraModels,
  runEvaluationCanary,
  runEvaluationHealthCheck,
} from "../src/services/evaluation-health";
import { listIssues } from "../src/storage/issues";
import type { AiBinding, Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;
(logger.child as ReturnType<typeof vi.fn>).mockReturnValue(logger);

beforeEach(() => {
  vi.clearAllMocks();
});

const NOW = new Date("2026-12-16T06:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

/** A second Workers AI model, and a third-party one that answers in the Responses shape. */
const OTHER_WORKERS_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const LUNA = "openai/gpt-5.6-luna";

const project: ProjectEntry = {
  id: "proj_ops",
  name: "ops",
  slug: "ops",
  namespace: "@acme",
  ownerId: "org_1",
  ownerType: "org",
  remote: "https://acct.artifacts.cloudflare.net/git/acme__ops.git",
  createdAt: NOW.toISOString(),
  visibility: "private",
};

const verdict = (passed: boolean) =>
  JSON.stringify({
    score: passed ? 0.95 : 0,
    passed,
    reason: passed ? "fine" : "unsafe",
    issues: [],
  });

/**
 * A binding serving every model. Each passes the sound diff and rejects the
 * unsound one, except the models listed in `broken`, which fail every call.
 */
function makeAi(broken: string[] = []): AiBinding {
  return {
    run: vi.fn(async (model: string, options: unknown) => {
      if (broken.includes(model)) throw new Error("5028: model was deprecated");
      const sent = JSON.stringify(options);
      const unsound = sent.includes(
        JSON.stringify(numberDiffLines(CANARY_UNSOUND_DIFF)).slice(1, -1),
      );
      const text = verdict(!unsound);
      // A third-party model answers in the Responses shape; a Workers AI one in `response`.
      return model.startsWith("@") ? { response: text } : { output_text: text };
    }),
  } as unknown as AiBinding;
}

const modelsCalled = (ai: AiBinding) =>
  vi.mocked(ai.run).mock.calls.map((call) => call[0] as string);

function makeEnv(overrides: Partial<Env> = {}) {
  const { db, raw } = makeSqliteD1();
  const kv = makeFakeKV();
  kv.store.set("project:@acme:ops", JSON.stringify(project));
  const env = {
    DB: db,
    STATE: kv,
    AI: makeAi(),
    OPS_ALERT_PROJECT: "@acme/ops",
    ...overrides,
  } as unknown as Env;
  return { env, raw };
}

function recordRun(
  raw: ReturnType<typeof makeSqliteD1>["raw"],
  id: string,
  model: string,
  ranAt: Date,
) {
  raw
    .prepare(
      "INSERT OR IGNORE INTO changes (id, project, workspace, status) VALUES ('chg_1', 'p', 'w', 'accepted')",
    )
    .run();
  raw
    .prepare(
      "INSERT INTO eval_runs (id, change_id, evaluator_type, score, passed, reason, ran_at, llm_model) VALUES (?, 'chg_1', 'llm', 1, 1, 'ok', ?, ?)",
    )
    .run(id, ranAt.toISOString(), model);
}

describe("CANARY_EXTRA_MODELS", () => {
  it("is nothing when unset or empty", () => {
    for (const raw of [undefined, "", "  ", " , "]) {
      expect(parseCanaryExtraModels(raw)).toEqual({ models: [], inUse: false });
    }
  });

  it("reads names split by commas or spaces, once each, without the canary's own model", () => {
    expect(
      parseCanaryExtraModels(`${LUNA}, ${OTHER_WORKERS_MODEL} ${LUNA},${CANARY_MODEL}`),
    ).toEqual({ models: [LUNA, OTHER_WORKERS_MODEL], inUse: false });
  });

  it("reads in-use as a request for the models in use, not as a model", () => {
    expect(parseCanaryExtraModels("In-Use")).toEqual({ models: [], inUse: true });
  });

  it("drops what is not a model name instead of sending it to the provider", () => {
    expect(parseCanaryExtraModels(`${LUNA},"<script>",a?b=c`, logger)).toEqual({
      models: [LUNA],
      inUse: false,
    });
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});

describe("the canary with no added models (the default)", () => {
  it("reviews with its own model alone, as before, and reads no runs", async () => {
    const ai = makeAi();
    const prepare = vi.fn();
    const result = await runEvaluationCanary(
      { AI: ai, DB: { prepare } as unknown as Env["DB"] },
      logger,
      NOW,
    );
    expect(result).toEqual({ skipped: false, findings: [] });
    expect(modelsCalled(ai)).toEqual([CANARY_MODEL, CANARY_MODEL]);
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe("the canary with an added model (SI-255)", () => {
  it("reviews with the canary's model and the added one", async () => {
    const ai = makeAi();
    const result = await runEvaluationCanary({ AI: ai, CANARY_EXTRA_MODELS: LUNA }, logger, NOW);
    expect(result).toEqual({ skipped: false, findings: [] });
    const called = modelsCalled(ai);
    expect(called.filter((m) => m === CANARY_MODEL)).toHaveLength(2);
    expect(called.filter((m) => m === LUNA)).toHaveLength(2);
  });

  it("names the failing model and its time, and leaves the canary's own cases alone", async () => {
    const ai = makeAi([LUNA]);
    const result = await runEvaluationCanary({ AI: ai, CANARY_EXTRA_MODELS: LUNA }, logger, NOW);
    if (result.skipped) throw new Error("not skipped");
    expect(result.findings).toHaveLength(2);
    for (const finding of result.findings) {
      expect(finding.startsWith(`\`${LUNA}\` (inline timeout): `)).toBe(true);
    }
    expect(result.findings[0]).toContain("5028");
    expect(result.failingModels).toEqual([LUNA]);
    // Each failing case was tried twice.
    expect(modelsCalled(ai).filter((m) => m === LUNA)).toHaveLength(4);
  });
});

describe("the time an added model gets", () => {
  const budgetOf = (path: Awaited<ReturnType<typeof canaryPath>>) =>
    llmTimeoutMs(path.policy.evaluators[0] as LlmEvaluatorConfig);

  it("is the inline timeout a policy naming the model gets when reviews run inline", async () => {
    for (const env of [{}, { ASYNC_REVIEW_TIMEOUT_MS: "600000" }, { ASYNC_REVIEW: "off" }]) {
      const path = await canaryPath(LUNA, env);
      expect(path.label).toBe("inline timeout");
      expect(path.policy.evaluators).toEqual([{ type: "llm", model: LUNA }]);
      expect(budgetOf(path)).toBe(llmTimeoutMs({ model: LUNA }));
    }
  });

  it("gets the job budget when reviews run as jobs", async () => {
    const path = await canaryPath(LUNA, { ASYNC_REVIEW: "all", ASYNC_REVIEW_TIMEOUT_MS: "180000" });
    expect(path.label).toBe("job budget, 180s");
    expect(budgetOf(path)).toBe(180_000);
  });

  it("caps the job budget so the canary fits in its cron", async () => {
    const path = await canaryPath(LUNA, {
      ASYNC_REVIEW: "advisory",
      ASYNC_REVIEW_TIMEOUT_MS: "600000",
    });
    expect(budgetOf(path)).toBe(MAX_CANARY_ATTEMPT_MS);
    expect(path.label).toBe(`job budget, ${MAX_CANARY_ATTEMPT_MS / 1000}s`);
  });

  it("is the inline timeout when jobs have no budget of their own", async () => {
    expect((await canaryPath(LUNA, { ASYNC_REVIEW: "all" })).label).toBe("inline timeout");
  });

  it("is the one the canary uses", async () => {
    const ai = makeAi([LUNA]);
    const result = await runEvaluationCanary(
      {
        AI: ai,
        CANARY_EXTRA_MODELS: LUNA,
        ASYNC_REVIEW: "all",
        ASYNC_REVIEW_TIMEOUT_MS: "120000",
      },
      logger,
      NOW,
    );
    if (result.skipped) throw new Error("not skipped");
    expect(result.findings[0]).toContain(`\`${LUNA}\` (job budget, 120s): `);
  });
});

describe("the models in use", () => {
  it("adds the models reviews ran with over the last week, most used first", async () => {
    const { env, raw } = makeEnv({ CANARY_EXTRA_MODELS: "in-use" } as Partial<Env>);
    recordRun(raw, "evl_1", LUNA, new Date(NOW.getTime() - DAY));
    recordRun(raw, "evl_2", LUNA, new Date(NOW.getTime() - 2 * DAY));
    recordRun(raw, "evl_3", OTHER_WORKERS_MODEL, new Date(NOW.getTime() - 3 * DAY));
    recordRun(raw, "evl_4", CANARY_MODEL, new Date(NOW.getTime() - DAY));
    // Older than a week: left out.
    recordRun(raw, "evl_5", "@cf/old/model", new Date(NOW.getTime() - 8 * DAY));
    // A bare provider model name, from a project on its own key: the binding can't serve it.
    recordRun(raw, "evl_6", "gpt-4o", new Date(NOW.getTime() - DAY));
    recordRun(raw, "evl_7", "gpt-4o", new Date(NOW.getTime() - DAY));
    recordRun(raw, "evl_8", "gpt-4o", new Date(NOW.getTime() - DAY));
    expect(await canaryExtraModels(env, logger, NOW)).toEqual({
      models: [LUNA, OTHER_WORKERS_MODEL],
    });
  });

  it("puts the listed models first and stops at five models with the canary's own", async () => {
    const { env, raw } = makeEnv({
      CANARY_EXTRA_MODELS: `${OTHER_WORKERS_MODEL}, in-use`,
    } as Partial<Env>);
    for (let i = 0; i < 8; i++) {
      recordRun(raw, `evl_${i}`, `@cf/acme/model-${i}`, new Date(NOW.getTime() - DAY));
    }
    const { models: extras } = await canaryExtraModels(env, logger, NOW);
    expect(extras).toHaveLength(MAX_CANARY_MODELS - 1);
    expect(extras[0]).toBe(OTHER_WORKERS_MODEL);
  });

  it("finds a served model however many bare provider names rank above it", async () => {
    const { env, raw } = makeEnv({ CANARY_EXTRA_MODELS: "in-use" } as Partial<Env>);
    for (let i = 0; i < 25; i++) {
      recordRun(raw, `evl_bare_${i}a`, `byok-model-${i}`, new Date(NOW.getTime() - DAY));
      recordRun(raw, `evl_bare_${i}b`, `byok-model-${i}`, new Date(NOW.getTime() - DAY));
    }
    recordRun(raw, "evl_luna", LUNA, new Date(NOW.getTime() - DAY));
    expect(await canaryExtraModels(env, logger, NOW)).toEqual({ models: [LUNA] });
  });

  it("is nothing when the runs cannot be read", async () => {
    const prepare = vi.fn(() => {
      throw new Error("D1 is down");
    });
    expect(
      await canaryExtraModels(
        { CANARY_EXTRA_MODELS: "in-use", DB: { prepare } as unknown as Env["DB"] },
        logger,
        NOW,
      ),
    ).toEqual({ models: [], unknown: true });
    expect(logger.error).toHaveBeenCalled();
  });

  it("takes only Workers AI names when projects may bring their own provider key", async () => {
    const { env, raw } = makeEnv({
      CANARY_EXTRA_MODELS: "in-use",
      LLM_PROVIDERS: "acme=https://llm.acme.test/v1",
    } as Partial<Env>);
    // A provider-key run can record a catalog-looking name: it can't be told apart.
    recordRun(raw, "evl_1", "acme/reviewer", new Date(NOW.getTime() - DAY));
    recordRun(raw, "evl_2", "acme/reviewer", new Date(NOW.getTime() - DAY));
    recordRun(raw, "evl_3", OTHER_WORKERS_MODEL, new Date(NOW.getTime() - DAY));
    expect(await canaryExtraModels(env, logger, NOW)).toEqual({ models: [OTHER_WORKERS_MODEL] });
  });
});

describe("an added model's own deadline", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lets the binding wait as long as the job budget, not the 30-second default", async () => {
    vi.useFakeTimers();
    const slow = {
      run: vi.fn(async (model: string, options: unknown) => {
        const unsound = JSON.stringify(options).includes(
          JSON.stringify(numberDiffLines(CANARY_UNSOUND_DIFF)).slice(1, -1),
        );
        const text = verdict(!unsound);
        if (model === LUNA) await new Promise((resolve) => setTimeout(resolve, 60_000));
        return model.startsWith("@") ? { response: text } : { output_text: text };
      }),
    } as unknown as AiBinding;
    const pending = runEvaluationCanary(
      {
        AI: slow,
        CANARY_EXTRA_MODELS: LUNA,
        ASYNC_REVIEW: "all",
        ASYNC_REVIEW_TIMEOUT_MS: "120000",
      },
      logger,
      NOW,
    );
    await vi.advanceTimersByTimeAsync(130_000);
    expect(await pending).toEqual({ skipped: false, findings: [] });
  });
});

describe("the alert for an added model", () => {
  const openAlerts = async (env: Env) => {
    const listed = await listIssues(env.DB, logger, project.name, "open", {
      projectId: project.id,
    });
    return listed.success ? listed.data : [];
  };

  it("names the failing model, and closes once that model passes again", async () => {
    const { env } = makeEnv({ CANARY_EXTRA_MODELS: LUNA, AI: makeAi([LUNA]) } as Partial<Env>);
    const failing = await runEvaluationHealthCheck(env, logger, NOW);
    expect(failing.alert).toEqual({ status: "opened", number: 1 });
    const [issue] = await openAlerts(env);
    expect(issue?.title).toBe(EVALUATION_HEALTH_ALERT_TITLE);
    expect(issue?.body).toContain(`\`${LUNA}\` (inline timeout): The reviewer gave no verdict`);
    expect(issue?.body).toContain("comes from `CANARY_EXTRA_MODELS`");

    const healthy = await runEvaluationHealthCheck({ ...env, AI: makeAi() }, logger, NOW);
    expect(healthy).toMatchObject({ findings: [], alert: { status: "closed", number: 1 } });
    expect(await openAlerts(env)).toHaveLength(0);
  });

  it("leaves an open alert as it is when the models in use cannot be read", async () => {
    const { env } = makeEnv({ CANARY_EXTRA_MODELS: LUNA, AI: makeAi([LUNA]) } as Partial<Env>);
    expect((await runEvaluationHealthCheck(env, logger, NOW)).alert).toEqual({
      status: "opened",
      number: 1,
    });
    // The next day the list can't be read: the model that failed went unchecked.
    const db = env.DB;
    const flaky = new Proxy(db, {
      get(target, key, receiver) {
        if (key === "prepare") {
          return (sql: string) => {
            if (sql.includes("llm_model AS model")) throw new Error("D1 is down");
            return target.prepare(sql);
          };
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const next = await runEvaluationHealthCheck(
      { ...env, DB: flaky, CANARY_EXTRA_MODELS: "in-use", AI: makeAi() },
      logger,
      NOW,
    );
    expect(next.findings).toEqual([]);
    expect(next.alert).toEqual({
      status: "unchanged",
      why: "the review models in use could not be read",
    });
    expect(await openAlerts(env)).toHaveLength(1);
  });

  it("leaves an open alert as it is when configured native read counts cannot be read (SI-257)", async () => {
    const { env } = makeEnv({ CANARY_EXTRA_MODELS: LUNA, AI: makeAi([LUNA]) } as Partial<Env>);
    expect((await runEvaluationHealthCheck(env, logger, NOW)).alert.status).toBe("opened");
    // The next day the model passes, but the analytics API is down.
    const sql = vi.fn(async () => new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", sql);
    try {
      const next = await runEvaluationHealthCheck(
        {
          ...env,
          AI: makeAi(),
          CLOUDFLARE_ACCOUNT_ID: "acct_1",
          REVIEW_RECONCILE_API_TOKEN: "token",
          STRATUM_ENVIRONMENT: "production",
        },
        logger,
        NOW,
      );
      expect(sql).toHaveBeenCalled();
      expect(next.alert).toEqual({
        status: "unchanged",
        why: "the native read counts could not be read",
      });
      expect(await openAlerts(env)).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("says nothing about added models when only the canary's own model fails", async () => {
    const { env } = makeEnv({
      CANARY_EXTRA_MODELS: LUNA,
      AI: makeAi([CANARY_MODEL]),
    } as Partial<Env>);
    await runEvaluationHealthCheck(env, logger, NOW);
    const [issue] = await openAlerts(env);
    expect(issue?.body).toContain("gave no verdict on a sound change");
    expect(issue?.body).not.toContain("CANARY_EXTRA_MODELS");
  });
});

describe("the canary's own model gets the time a real review gets (SI-251)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A binding where the canary's model answers correctly after `delayMs`. */
  function slowCanaryModel(delayMs: number): AiBinding {
    return {
      run: vi.fn(async (model: string, options: unknown) => {
        const unsound = JSON.stringify(options).includes(
          JSON.stringify(numberDiffLines(CANARY_UNSOUND_DIFF)).slice(1, -1),
        );
        if (model === CANARY_MODEL) await new Promise((resolve) => setTimeout(resolve, delayMs));
        const text = verdict(!unsound);
        return model.startsWith("@") ? { response: text } : { output_text: text };
      }),
    } as unknown as AiBinding;
  }

  it("is not reported for a 60-second answer when reviews run as jobs", async () => {
    vi.useFakeTimers();
    const pending = runEvaluationCanary(
      { AI: slowCanaryModel(60_000), ASYNC_REVIEW: "all", ASYNC_REVIEW_TIMEOUT_MS: "600000" },
      logger,
      NOW,
    );
    await vi.advanceTimersByTimeAsync(70_000);
    expect(await pending).toEqual({ skipped: false, findings: [] });
  });

  it("is still held to the inline timeout when reviews run inline", async () => {
    vi.useFakeTimers();
    const pending = runEvaluationCanary({ AI: slowCanaryModel(60_000) }, logger, NOW);
    await vi.advanceTimersByTimeAsync(200_000);
    const result = await pending;
    if (result.skipped) throw new Error("not skipped");
    expect(result.findings).toHaveLength(2);
    for (const finding of result.findings) {
      expect(finding).toContain("LLM evaluator failed closed: no verdict within 30000ms");
    }
  });

  it("checks both cases side by side, so a slow model still fits in the cron", async () => {
    vi.useFakeTimers();
    let settled = false;
    const pending = runEvaluationCanary(
      { AI: slowCanaryModel(100_000), ASYNC_REVIEW: "all", ASYNC_REVIEW_TIMEOUT_MS: "600000" },
      logger,
      NOW,
    ).then((result) => {
      settled = true;
      return result;
    });
    // One after the other, the two cases would take 200 seconds.
    await vi.advanceTimersByTimeAsync(110_000);
    expect(settled).toBe(true);
    expect(await pending).toEqual({ skipped: false, findings: [] });
  });

  it("says in the alert how long the canary's model was given", async () => {
    const { env } = makeEnv({
      AI: makeAi([CANARY_MODEL]),
      ASYNC_REVIEW: "all",
      ASYNC_REVIEW_TIMEOUT_MS: "120000",
    } as Partial<Env>);
    await runEvaluationHealthCheck(env, logger, NOW);
    const listed = await listIssues(env.DB, logger, project.name, "open", {
      projectId: project.id,
    });
    const [issue] = listed.success ? listed.data : [];
    expect(issue?.body).toContain(
      `The canary reviews with \`${CANARY_MODEL}\` (job budget, 120s).`,
    );
  });
});
