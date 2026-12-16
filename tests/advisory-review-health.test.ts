/**
 * SI-104: the daily evaluation health check counts advisory AI reviews that
 * didn't finish. Their reasons carry the advisory prefix, so the plain failure
 * counts never matched them, and an advisory reviewer that timed out on every
 * run went unnoticed while every change stayed green.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { advisoryResult, outcomeToStore } from "../src/evaluation/advisory";
import { AI_LIMIT_REACHED_REASON } from "../src/evaluation/ai-limit";
import { numberDiffLines } from "../src/evaluation/diff-lines";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import { WorkersAiProvider } from "../src/evaluation/llm-provider";
import type { EvalResult } from "../src/evaluation/types";
import {
  ADVISORY_UNFINISHED_MIN_COUNT,
  CANARY_SOUND_DIFF,
  CANARY_UNSOUND_DIFF,
  EVALUATION_HEALTH_ALERT_TITLE,
  SPEND_LIMIT_CAUSE,
  countUnfinishedAdvisoryReviews,
  runEvaluationHealthCheck,
  unfinishedReviewCause,
} from "../src/services/evaluation-health";
import { listIssues } from "../src/storage/issues";
import type { AiBinding, Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { WORKERS_AI_TEST_MODEL } from "./helpers/llm-models";
import { makeSqliteD1, makeThrowingD1 } from "./helpers/sqlite-d1";

const logger = {
  trace: vi.fn(),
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

const NOW = new Date("2026-12-11T06:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const recent = new Date(NOW.getTime() - HOUR);
const old = new Date(NOW.getTime() - 30 * HOUR);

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

/** A healthy canary: passes the sound diff, rejects the unsound one. */
function healthyAi(): AiBinding {
  return {
    run: vi.fn(async (_model: string, options: { messages?: Array<{ content: string }> }) => {
      const prompt = (options.messages ?? []).map((m) => m.content).join("\n");
      const sound = !prompt.includes(numberDiffLines(CANARY_UNSOUND_DIFF));
      return {
        response: JSON.stringify({
          score: sound ? 0.95 : 0,
          passed: sound,
          reason: sound ? "fine" : "unsafe",
          issues: [],
        }),
      };
    }),
  } as unknown as AiBinding;
}

function makeEnv(overrides: Partial<Env> = {}) {
  const { db, raw } = makeSqliteD1();
  const kv = makeFakeKV();
  kv.store.set("project:@acme:ops", JSON.stringify(project));
  const env = {
    DB: db,
    STATE: kv,
    AI: healthyAi(),
    OPS_ALERT_PROJECT: "@acme/ops",
    ...overrides,
  } as unknown as Env;
  let n = 0;
  /** Record one `llm` run as the evaluator and runEvaluation would. */
  const run = (result: EvalResult, ranAt: Date = recent, storeOutcome = true) => {
    const changeId = `chg_${n++}`;
    raw
      .prepare(
        "INSERT INTO changes (id, project, workspace, status) VALUES (?, 'p', 'w', 'accepted')",
      )
      .run(changeId);
    const outcome = storeOutcome ? outcomeToStore("llm", result) : null;
    raw
      .prepare(
        "INSERT INTO eval_runs (id, change_id, evaluator_type, score, passed, reason, ran_at, outcome) VALUES (?, ?, 'llm', ?, ?, ?, ?, ?)",
      )
      .run(
        `evl_${n++}`,
        changeId,
        result.score ?? 0,
        result.passed ? 1 : 0,
        result.reason ?? "",
        ranAt.toISOString(),
        outcome === null ? null : JSON.stringify(outcome),
      );
  };
  const advisory = (reason: string, passed = false, extra: Partial<EvalResult> = {}) =>
    advisoryResult({ score: passed ? 0.9 : 0, passed, reason, ...extra });
  const timedOut = () =>
    advisory("LLM evaluator failed closed on part 2 of 3: no verdict within 120000ms", false, {
      incomplete: { unreviewed: ["src/a.ts"] },
    });
  const reviewed = () => advisory("Looks fine.", true);
  return { env, raw, run, advisory, timedOut, reviewed };
}

describe("unfinishedReviewCause", () => {
  it("names the cause of each kind of review with no verdict", () => {
    expect(unfinishedReviewCause("LLM evaluator failed closed: no verdict within 120000ms")).toBe(
      "timeout",
    );
    expect(
      unfinishedReviewCause("LLM evaluator failed closed on part 2 of 3: no verdict within 1ms"),
    ).toBe("timeout");
    expect(unfinishedReviewCause("llm evaluator did not finish within 300000ms")).toBe("timeout");
    expect(unfinishedReviewCause("LLM error: 5028: model was deprecated")).toBe("error");
    expect(unfinishedReviewCause("LLM evaluator error on part 1 of 2: 502")).toBe("error");
    expect(unfinishedReviewCause("llm evaluator failed: boom")).toBe("error");
    expect(
      unfinishedReviewCause("AI review could not run: this account's tokens for today is used up"),
    ).toBe("allowance");
    expect(unfinishedReviewCause("LLM evaluator failed closed: response was not valid JSON")).toBe(
      "other",
    );
  });

  it("reads the real evaluator's timeout and provider error as trouble", async () => {
    vi.useFakeTimers();
    try {
      const hanging = { run: () => new Promise(() => {}) } as unknown as AiBinding;
      const pending = new LLMEvaluator(new WorkersAiProvider(hanging)).evaluate(
        CANARY_SOUND_DIFF,
        { evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }] },
        logger,
      );
      await vi.advanceTimersByTimeAsync(120_000);
      const timedOut = await pending;
      if (!timedOut.success) throw new Error("expected a failed-closed verdict");
      expect(unfinishedReviewCause(timedOut.data.reason ?? "")).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }

    const broken = {
      run: async () => {
        throw new Error("5028: model was deprecated");
      },
    } as unknown as AiBinding;
    const errored = await new LLMEvaluator(new WorkersAiProvider(broken)).evaluate(
      CANARY_SOUND_DIFF,
      { evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }] },
      logger,
    );
    const reason = errored.success ? (errored.data.reason ?? "") : errored.error.message;
    expect(["timeout", "error"]).toContain(unfinishedReviewCause(reason));
  });
});

describe("countUnfinishedAdvisoryReviews", () => {
  it("finds nothing when advisory reviews finish", async () => {
    const { env, run, reviewed, advisory } = makeEnv();
    for (let i = 0; i < 10; i++) run(reviewed());
    run(advisory("Found an injection.", false));
    expect(await countUnfinishedAdvisoryReviews(env, logger, NOW)).toEqual({ findings: [] });
  });

  it("reports advisory reviews that keep timing out or erroring, and names the causes", async () => {
    const { env, run, timedOut, reviewed, advisory } = makeEnv();
    for (let i = 0; i < ADVISORY_UNFINISHED_MIN_COUNT; i++) run(timedOut());
    run(advisory("LLM error: 502 bad gateway", false, { incomplete: { unreviewed: [] } }));
    run(
      advisory("AI review could not run: token allowance is used up", false, {
        incomplete: { unreviewed: [] },
      }),
    );
    run(
      advisory("LLM evaluator failed closed: policy context is 9000 chars (limit 8000)", false, {
        incomplete: { unreviewed: [] },
      }),
    );
    for (let i = 0; i < 4; i++) run(reviewed());
    const { findings } = await countUnfinishedAdvisoryReviews(env, logger, NOW);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toBe(
      `${ADVISORY_UNFINISHED_MIN_COUNT + 1} of ${ADVISORY_UNFINISHED_MIN_COUNT + 7} advisory AI reviews in the last 24 hours ran out of time or hit a provider error (${ADVISORY_UNFINISHED_MIN_COUNT} ran out of time, 1 hit a provider error). An advisory review never fails a change, so those changes stayed green with nothing reviewed. Another 1 was refused by a usage allowance before it ran. 1 more stopped for the project's own reasons, such as a policy too large to send, or gave an answer that couldn't be read.`,
    );
  });

  it("reads rows from before the outcome was stored by their reason", async () => {
    const { env, run, timedOut } = makeEnv();
    for (let i = 0; i < ADVISORY_UNFINISHED_MIN_COUNT; i++) run(timedOut(), recent, false);
    const { findings } = await countUnfinishedAdvisoryReviews(env, logger, NOW);
    expect(findings[0]).toContain(`${ADVISORY_UNFINISHED_MIN_COUNT} ran out of time`);
  });

  it("does not report a few, a small share, old runs, refusals or one-offs", async () => {
    const { env, run, timedOut, reviewed, advisory } = makeEnv();
    for (let i = 0; i < ADVISORY_UNFINISHED_MIN_COUNT - 1; i++) run(timedOut());
    expect((await countUnfinishedAdvisoryReviews(env, logger, NOW)).findings).toEqual([]);
    // At the count, but under a quarter of the day's advisory reviews.
    run(timedOut());
    for (let i = 0; i < ADVISORY_UNFINISHED_MIN_COUNT * 4; i++) run(reviewed());
    expect((await countUnfinishedAdvisoryReviews(env, logger, NOW)).findings).toEqual([]);
    // Outside the window, refused by an allowance, or the project's own doing.
    for (let i = 0; i < 20; i++) {
      run(timedOut(), old);
      run(
        advisory("AI review could not run: evaluation rate limit reached", false, {
          incomplete: { unreviewed: [] },
        }),
      );
      run(
        advisory("LLM evaluator failed closed: policy context is 9000 chars (limit 8000)", false, {
          incomplete: { unreviewed: [] },
        }),
      );
    }
    expect((await countUnfinishedAdvisoryReviews(env, logger, NOW)).findings).toEqual([]);
  });

  it("leaves blocking reviews to the plain failure counts", async () => {
    const { env, run } = makeEnv();
    for (let i = 0; i < 10; i++) {
      run({ score: 0, passed: false, reason: "LLM error: 502", incomplete: { unreviewed: [] } });
    }
    expect((await countUnfinishedAdvisoryReviews(env, logger, NOW)).findings).toEqual([]);
  });

  it("treats a database failure as no finding, and logs it", async () => {
    const { env } = makeEnv({ DB: makeThrowingD1() } as Partial<Env>);
    expect(await countUnfinishedAdvisoryReviews(env, logger, NOW)).toEqual({
      findings: [],
      unknown: true,
    });
    expect(logger.error).toHaveBeenCalledWith(
      "Evaluation health: could not count advisory reviews",
      expect.anything(),
    );
  });
});

describe("the health check alerts on advisory reviews that didn't finish", () => {
  it("opens one issue that says the changes stayed green, and closes it on recovery", async () => {
    const { env, raw, run, timedOut } = makeEnv();
    for (let i = 0; i < ADVISORY_UNFINISHED_MIN_COUNT; i++) run(timedOut());

    const failing = await runEvaluationHealthCheck(env, logger, NOW);
    expect(failing.alert).toEqual({ status: "opened", number: 1 });
    const listed = await listIssues(env.DB, logger, project.name, "open", {
      projectId: project.id,
    });
    const issue = listed.success ? listed.data[0] : undefined;
    expect(issue?.title).toBe(EVALUATION_HEALTH_ALERT_TITLE);
    expect(issue?.body).toContain(
      "advisory AI reviews in the last 24 hours ran out of time or hit a provider error",
    );
    expect(issue?.body).toContain("`timeoutMs`");
    // Nothing failed closed, so the body doesn't say changes were marked.
    expect(issue?.body).not.toContain("Evaluation fails closed");

    // A day the counts can't read leaves the alert open rather than calling it healthy.
    const db = env.DB;
    const unreadable = await runEvaluationHealthCheck(
      { ...env, DB: unreadableEvalRuns(db) } as Env,
      logger,
      NOW,
    );
    expect(unreadable).toMatchObject({ findings: [], alert: { status: "unchanged" } });
    const stillOpen = await listIssues(env.DB, logger, project.name, "open", {
      projectId: project.id,
    });
    expect(stillOpen.success && stillOpen.data).toHaveLength(1);

    raw.prepare("DELETE FROM eval_runs").run();
    const healthy = await runEvaluationHealthCheck(env, logger, NOW);
    expect(healthy).toMatchObject({ findings: [], alert: { status: "closed", number: 1 } });
  });
});

describe("the health check and the AI Gateway spend limit", () => {
  const limited = (advisory: (r: string, p?: boolean, e?: Partial<EvalResult>) => EvalResult) =>
    advisory(AI_LIMIT_REACHED_REASON, false, { incomplete: { unreviewed: [] } });

  it("reads a spend-limit reason as its own cause", () => {
    expect(unfinishedReviewCause(AI_LIMIT_REACHED_REASON)).toBe("limit");
  });

  it("raises one plain finding for every refusal in the day, not one per review", async () => {
    const { env, run, reviewed, advisory } = makeEnv();
    for (let i = 0; i < 12; i++) run(limited(advisory));
    for (let i = 0; i < 3; i++) run(reviewed());
    const { findings } = await countUnfinishedAdvisoryReviews(env, logger, NOW);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(
      new RegExp(`^${SPEND_LIMIT_CAUSE}: 12 advisory AI reviews were not run`),
    );
    expect(findings[0]).not.toContain("provider error");

    const first = await runEvaluationHealthCheck(env, logger, NOW);
    expect(first.alert).toEqual({ status: "opened", number: 1 });
    run(limited(advisory));
    const again = await runEvaluationHealthCheck(env, logger, NOW);
    expect(again.alert).toMatchObject({ number: 1 });
    const open = await listIssues(env.DB, logger, project.name, "open", { projectId: project.id });
    expect(open.success && open.data).toHaveLength(1);
    expect(open.success && open.data[0]?.body).toContain(SPEND_LIMIT_CAUSE);
  });

  it("names the limit beside a reviewer that is also failing", async () => {
    const { env, run, timedOut, advisory } = makeEnv();
    for (let i = 0; i < ADVISORY_UNFINISHED_MIN_COUNT; i++) run(timedOut());
    run(limited(advisory));
    const { findings } = await countUnfinishedAdvisoryReviews(env, logger, NOW);
    expect(findings).toHaveLength(2);
    expect(findings[0]).toContain(`${ADVISORY_UNFINISHED_MIN_COUNT} ran out of time`);
    expect(findings[1]).toMatch(
      new RegExp(`^${SPEND_LIMIT_CAUSE}: 1 advisory AI review was not run`),
    );
  });
});

/** A database whose eval_runs and changes reads fail, as in an outage, while issues still work. */
function unreadableEvalRuns(db: Env["DB"]): Env["DB"] {
  return new Proxy(db, {
    get(target, key, receiver) {
      if (key === "prepare") {
        return (sql: string) => {
          if (/FROM (eval_runs|changes)\b/.test(sql)) throw new Error("d1 down");
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
