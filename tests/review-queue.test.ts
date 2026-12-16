/**
 * SI-33 part 5: the optional `stratum-reviews` queue (`REVIEW_QUEUE`) and the
 * review job's own time budget (`ASYNC_REVIEW_TIMEOUT_MS`). End to end through
 * the change routes, the Worker's queue dispatch and the real AI review on a
 * fake Workers AI binding, over a real SQLite D1, with the same edges faked as
 * `async-review.test.ts`.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authMiddleware } from "../src/middleware/auth";
import { changesRouter } from "../src/routes/changes";
import { getChange } from "../src/storage/changes";
import type { Env, EvaluationQueueMessage, MessageBatch, RunReviewMessage } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

vi.mock("../src/storage/state", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/state")>();
  return { ...actual, getProject: vi.fn(), getWorkspace: vi.fn() };
});

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "tok" })),
    getDiffBetweenRepos: vi.fn(),
    getCommitLog: vi.fn(async () => ({ success: true, data: [] })),
  };
});

vi.mock("../src/storage/artifacts-reads", () => ({
  getCommitLogPreferNative: vi.fn(async () => ({ success: true, data: [{ sha: "base-sha" }] })),
}));

vi.mock("../src/storage/repo-snapshot", () => ({
  readRepoSnapshot: vi.fn(async () => ({ success: true, data: null })),
}));

vi.mock("../src/github/sync", async (importActual) => {
  const actual = await importActual<typeof import("../src/github/sync")>();
  return { ...actual, reportEvaluationToGitHub: vi.fn(async () => undefined) };
});

vi.mock("../src/storage/deletion", () => ({
  isTargetDeleting: vi.fn(async () => false),
}));

vi.mock("../src/storage/users", () => ({
  getUserByToken: vi.fn(async () => ({
    success: true,
    data: {
      id: "usr_owner",
      email: "owner@example.com",
      username: "owner",
      tokenHash: "hash",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  })),
  getUser: vi.fn(),
}));

const secretScanEvaluate = vi.fn();
vi.mock("../src/evaluation", async (importActual) => {
  const actual = await importActual<typeof import("../src/evaluation")>();
  return {
    ...actual,
    loadPolicy: vi.fn(),
    // biome-ignore lint/complexity/useArrowFunction: Vitest 4 calls a class mock with new, which an arrow function can't take
    SecretScanEvaluator: vi.fn().mockImplementation(function () {
      return { evaluate: secretScanEvaluate };
    }),
  };
});

import { loadPolicy } from "../src/evaluation";
import { AI_LIMIT_REACHED_REASON } from "../src/evaluation/ai-limit";
import {
  DEFAULT_LLM_TIMEOUT_MS,
  DEFAULT_MODEL_LLM_TIMEOUT_MS,
  MAX_ASYNC_REVIEW_TIMEOUT_MS,
  llmReviewDeadlineMs,
  llmTimeoutMs,
} from "../src/evaluation/limits";
import type { EvalPolicy } from "../src/evaluation/types";
import worker from "../src/index";
import { evaluatorDeadlineMs } from "../src/services/change-flow";
import {
  REVIEW_JOB_START_ALLOWANCE_MS,
  asyncReviewTimeoutMs,
  llmReviewer,
  reviewJobDeadline,
  sweepOverdueReviewerJobs,
} from "../src/services/review-job";
import { listEvalRuns } from "../src/storage/eval-runs";
import { getDiffBetweenRepos } from "../src/storage/git-ops";
import { getProject, getWorkspace } from "../src/storage/state";
import { WORKERS_AI_TEST_MODEL } from "./helpers/llm-models";

// A placeholder, as every token in these tests is.
const AUTH = { Authorization: "Bearer stratum_user_testtoken00000000000000000" };

const project = {
  id: "prj_1",
  name: "repo",
  slug: "repo",
  namespace: "@owner",
  ownerId: "usr_owner",
  ownerType: "user" as const,
  remote: "https://artifacts.example.com/repos/repo",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const workspace = {
  name: "ws",
  remote: "https://artifacts.example.com/repos/ws",
  parent: "prj_1",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const logger: Logger = {
  trace: vi.fn(),
  fatal: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
};

const ADVISORY_POLICY: EvalPolicy = {
  evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL, advisory: true }],
  merge: { requiredEvaluators: ["llm"] },
};

/** The inline budget for ADVISORY_POLICY: three waves of the default call timeout, plus grace. */
const INLINE_BUDGET_MS = evaluatorDeadlineMs({
  type: "llm",
  model: WORKERS_AI_TEST_MODEL,
  advisory: true,
});

function makeApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", authMiddleware);
  app.route("/api", changesRouter);
  return app;
}

function createChange(): Request {
  return new Request("http://localhost/api/projects/@owner%2Frepo/changes", {
    method: "POST",
    headers: { ...AUTH, "Content-Type": "application/json" },
    body: JSON.stringify({ workspace: "ws" }),
  });
}

function batchOf(queue: string, body: EvaluationQueueMessage, attempts = 1) {
  const message = {
    id: "msg_1",
    body,
    attempts,
    timestamp: new Date(),
    ack: vi.fn(),
    retry: vi.fn(),
  };
  const batch = {
    queue,
    messages: [message],
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as unknown as MessageBatch<unknown>;
  return { batch, message };
}

function diffAt(tip: string) {
  return {
    success: true as const,
    data: {
      diff: "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+hello\n",
      workspaceOid: tip,
      workspaceTreeOid: `tree-${tip}`,
      workspaceSha: tip,
      baseOid: "base-sha",
      mergeBaseOid: "base-sha",
      behindBy: 0,
      commits: [],
    },
  };
}

interface JobRow {
  id: string;
  status: string;
  attempts: number;
  created_at: string;
  deadline_at: string;
}

describe("reviewer job queue and budget (SI-33 part 5)", () => {
  let db: D1Database;
  let evaluationSend: ReturnType<typeof vi.fn>;
  let reviewSend: ReturnType<typeof vi.fn>;
  let aiRun: ReturnType<typeof vi.fn>;
  let env: Env;

  beforeEach(() => {
    vi.clearAllMocks();
    ({ db } = makeSqliteD1());
    evaluationSend = vi.fn(async () => undefined);
    reviewSend = vi.fn(async () => undefined);
    aiRun = vi.fn(async () => ({
      response: JSON.stringify({ score: 0.9, passed: true, reason: "Looks right.", issues: [] }),
      usage: { prompt_tokens: 200, completion_tokens: 20 },
    }));
    env = {
      DB: db,
      STATE: {} as KVNamespace,
      ARTIFACTS: {} as Env["ARTIFACTS"],
      EVALUATION_QUEUE: { send: evaluationSend } as unknown as Env["EVALUATION_QUEUE"],
      AI: { run: aiRun } as unknown as Env["AI"],
      ASYNC_REVIEW: "advisory",
    };
    vi.mocked(getProject).mockResolvedValue({ success: true, data: project });
    vi.mocked(getWorkspace).mockResolvedValue({ success: true, data: workspace });
    vi.mocked(loadPolicy).mockResolvedValue(ADVISORY_POLICY);
    vi.mocked(getDiffBetweenRepos).mockResolvedValue(diffAt("tip-1"));
    secretScanEvaluate.mockResolvedValue({
      success: true,
      data: { score: 1, passed: true, reason: "No secrets detected" },
    });
  });

  function bindReviewQueue() {
    env.REVIEW_QUEUE = { send: reviewSend } as unknown as Env["REVIEW_QUEUE"];
  }

  /** Create a change and run its queued evaluation through the Worker's queue handler. */
  async function evaluated(): Promise<{ id: string; runId: string }> {
    const res = await makeApp().fetch(createChange(), env);
    expect(res.status).toBe(202);
    const body = (await res.json()) as { change: { id: string; evalRunId: string } };
    const { id, evalRunId: runId } = body.change;
    const { batch, message } = batchOf("stratum-evaluations", {
      type: "change.evaluate",
      changeId: id,
      runId,
    });
    await worker.queue(batch, env);
    expect(message.ack).toHaveBeenCalled();
    return { id, runId };
  }

  function reviewsSentTo(send: ReturnType<typeof vi.fn>): RunReviewMessage[] {
    return send.mock.calls
      .map(([body]) => body as EvaluationQueueMessage)
      .filter((body): body is RunReviewMessage => body.type === "review.run");
  }

  async function deliver(queue: string, review: RunReviewMessage, attempts = 1) {
    const { batch, message } = batchOf(queue, review, attempts);
    await worker.queue(batch, env);
    return message;
  }

  async function llmRows(changeId: string) {
    const runs = await listEvalRuns(db, logger, changeId);
    if (!runs.success) throw runs.error;
    return runs.data.filter((run) => run.evaluatorType === "llm");
  }

  async function jobs(): Promise<JobRow[]> {
    const rows = await db
      .prepare("SELECT * FROM reviewer_jobs ORDER BY created_at ASC")
      .all<JobRow>();
    return rows.results;
  }

  /** How far past its creation a job's deadline was set. */
  async function deadlineSpanMs(): Promise<number> {
    const [job] = await jobs();
    return Date.parse(String(job?.deadline_at)) - Date.parse(String(job?.created_at));
  }

  describe("REVIEW_QUEUE", () => {
    it("sends review jobs to the evaluation queue when no reviews queue is bound", async () => {
      const { id } = await evaluated();
      const [review] = reviewsSentTo(evaluationSend);
      expect(review).toMatchObject({ type: "review.run", changeId: id, reviewer: "llm" });
      expect(reviewSend).not.toHaveBeenCalled();
    });

    it("sends review jobs to the reviews queue when it is bound, never the evaluation queue", async () => {
      bindReviewQueue();
      const { id, runId } = await evaluated();
      const [job] = await jobs();
      // Ids only: the job, the change and the run, never the diff or policy.
      expect(reviewsSentTo(reviewSend)).toEqual([
        { type: "review.run", jobId: job?.id, changeId: id, runId, reviewer: "llm" },
      ]);
      expect(reviewsSentTo(evaluationSend)).toEqual([]);
    });

    it("runs a job delivered on the reviews queue end to end", async () => {
      bindReviewQueue();
      const { id } = await evaluated();
      expect(aiRun).not.toHaveBeenCalled();
      const [review] = reviewsSentTo(reviewSend);

      const delivered = await deliver("stratum-reviews", review as RunReviewMessage);

      expect(delivered.ack).toHaveBeenCalled();
      expect(delivered.retry).not.toHaveBeenCalled();
      expect(aiRun).toHaveBeenCalledTimes(1);
      expect((await jobs())[0]?.status).toBe("done");
      expect((await llmRows(id))[0]?.outcome).toEqual({ kind: "would_pass", advisory: true });
      const read = await getChange(db, logger, id);
      expect(read.success && read.data.evalScore).toBeCloseTo(0.95);
    });

    it("completes a job the AI Gateway spend limit refused once, in plain words, and keeps the change green", async () => {
      bindReviewQueue();
      const { id } = await evaluated();
      const [review] = reviewsSentTo(reviewSend);
      // The binding's error for a gateway spend-limit refusal; never quoted back.
      aiRun.mockRejectedValue(new Error("AiError: 429: Spend limit exceeded for this gateway"));

      const delivered = await deliver("stratum-reviews", review as RunReviewMessage);

      expect(delivered.ack).toHaveBeenCalled();
      expect(delivered.retry).not.toHaveBeenCalled();
      expect(reviewSend).toHaveBeenCalledTimes(1);
      expect(aiRun).toHaveBeenCalledTimes(1);
      expect((await jobs())[0]?.status).toBe("done");
      const [row] = await llmRows(id);
      expect(row?.outcome).toMatchObject({ kind: "incomplete", advisory: true });
      expect(row?.passed).toBe(true);
      expect(row?.reason).toContain(AI_LIMIT_REACHED_REASON);
      expect(row?.reason).not.toContain("AiError");
      const read = await getChange(db, logger, id);
      expect(read.success && read.data.evalPassed).toBe(true);
    });

    it("routes the staging reviews queue to the same consumer", async () => {
      bindReviewQueue();
      const { id } = await evaluated();
      const [review] = reviewsSentTo(reviewSend);
      const delivered = await deliver("stratum-reviews-staging", review as RunReviewMessage);
      expect(delivered.ack).toHaveBeenCalled();
      expect((await llmRows(id))[0]?.outcome?.kind).toBe("would_pass");
    });

    it("still runs a job left on the evaluation queue after the reviews queue is bound", async () => {
      const { id } = await evaluated();
      const [review] = reviewsSentTo(evaluationSend);
      bindReviewQueue();

      const delivered = await deliver("stratum-evaluations", review as RunReviewMessage);

      expect(delivered.ack).toHaveBeenCalled();
      expect((await jobs())[0]?.status).toBe("done");
      expect((await llmRows(id))[0]?.outcome?.kind).toBe("would_pass");
    });

    it("retries a transient failure on the reviews queue, then records the review as incomplete", async () => {
      bindReviewQueue();
      const { id } = await evaluated();
      const [review] = reviewsSentTo(reviewSend);
      vi.mocked(getWorkspace).mockResolvedValue({
        success: false,
        error: Object.assign(new Error("KV unavailable"), { code: "KV_ERROR" }),
      } as never);

      const first = await deliver("stratum-reviews", review as RunReviewMessage, 1);
      expect(first.retry).toHaveBeenCalled();
      expect((await jobs())[0]?.status).toBe("queued");

      const last = await deliver("stratum-reviews", review as RunReviewMessage, 3);
      expect(last.ack).toHaveBeenCalled();
      expect((await jobs())[0]?.status).toBe("failed");
      expect((await llmRows(id))[0]?.outcome?.kind).toBe("incomplete");
    });

    it("acks a malformed message on the reviews queue without running anything", async () => {
      const { batch, message } = batchOf("stratum-reviews", {
        type: "change.evaluate",
        changeId: "chg_x",
        runId: "run_x",
      });
      await worker.queue(batch, env);
      expect(message.ack).toHaveBeenCalled();
      expect(aiRun).not.toHaveBeenCalled();
    });

    it("re-sends an overdue job from the sweep to the reviews queue when it is bound", async () => {
      bindReviewQueue();
      await evaluated();
      reviewSend.mockClear();
      evaluationSend.mockClear();
      const [job] = await jobs();
      const overdue = new Date(Date.parse(String(job?.deadline_at)) + 6 * 60_000);

      expect(await sweepOverdueReviewerJobs(env, logger, overdue)).toEqual({
        resent: 1,
        failed: 0,
      });
      expect(reviewsSentTo(reviewSend)).toEqual([
        expect.objectContaining({ type: "review.run", jobId: job?.id }),
      ]);
      expect(evaluationSend).not.toHaveBeenCalled();
    });

    it("re-sends an overdue job from the sweep to the evaluation queue without one", async () => {
      await evaluated();
      evaluationSend.mockClear();
      const [job] = await jobs();
      const overdue = new Date(Date.parse(String(job?.deadline_at)) + 6 * 60_000);

      expect(await sweepOverdueReviewerJobs(env, logger, overdue)).toEqual({
        resent: 1,
        failed: 0,
      });
      expect(reviewsSentTo(evaluationSend)).toHaveLength(1);
    });

    it("runs the review in the same invocation when the reviews queue send fails", async () => {
      bindReviewQueue();
      reviewSend.mockRejectedValue(new Error("queue unavailable"));
      const { id } = await evaluated();
      expect(aiRun).toHaveBeenCalledTimes(1);
      expect(reviewsSentTo(evaluationSend)).toEqual([]);
      expect((await llmRows(id))[0]?.outcome?.kind).toBe("would_pass");
    });
  });

  describe("ASYNC_REVIEW_TIMEOUT_MS", () => {
    it("parses a positive whole number, ignores anything else and clamps to 15 minutes", () => {
      expect(asyncReviewTimeoutMs({})).toBeUndefined();
      expect(asyncReviewTimeoutMs({ ASYNC_REVIEW_TIMEOUT_MS: "600000" })).toBe(600_000);
      expect(asyncReviewTimeoutMs({ ASYNC_REVIEW_TIMEOUT_MS: " 240000 " })).toBe(240_000);
      // Written unquoted in wrangler.toml, a var arrives as a number.
      expect(asyncReviewTimeoutMs({ ASYNC_REVIEW_TIMEOUT_MS: 300000 as unknown as string })).toBe(
        300_000,
      );
      for (const bad of ["", "0", "-5", "abc", "1.5", "1e5", "600000ms", "Infinity"]) {
        expect(asyncReviewTimeoutMs({ ASYNC_REVIEW_TIMEOUT_MS: bad })).toBeUndefined();
      }
      expect(asyncReviewTimeoutMs({ ASYNC_REVIEW_TIMEOUT_MS: "5000000" })).toBe(
        MAX_ASYNC_REVIEW_TIMEOUT_MS,
      );
      expect(MAX_ASYNC_REVIEW_TIMEOUT_MS).toBe(900_000);
    });

    it("replaces the job budget and deadline only when set and usable", () => {
      const now = Date.parse("2026-12-11T12:00:00.000Z");
      const span = (env: Pick<Env, "ASYNC_REVIEW_TIMEOUT_MS">) =>
        Date.parse(reviewJobDeadline(env, ADVISORY_POLICY, now)) - now;

      expect(llmReviewer.budgetMs(ADVISORY_POLICY, {})).toBe(INLINE_BUDGET_MS);
      expect(span({})).toBe(INLINE_BUDGET_MS + REVIEW_JOB_START_ALLOWANCE_MS);
      expect(span({ ASYNC_REVIEW_TIMEOUT_MS: "nonsense" })).toBe(
        INLINE_BUDGET_MS + REVIEW_JOB_START_ALLOWANCE_MS,
      );
      expect(llmReviewer.budgetMs(ADVISORY_POLICY, { ASYNC_REVIEW_TIMEOUT_MS: "600000" })).toBe(
        600_000,
      );
      expect(span({ ASYNC_REVIEW_TIMEOUT_MS: "600000" })).toBe(
        600_000 + REVIEW_JOB_START_ALLOWANCE_MS,
      );
      expect(span({ ASYNC_REVIEW_TIMEOUT_MS: "99999999" })).toBe(
        900_000 + REVIEW_JOB_START_ALLOWANCE_MS,
      );
    });

    it("leaves every llm timing as the policy sets it without a job budget", () => {
      expect(llmTimeoutMs({})).toBe(DEFAULT_MODEL_LLM_TIMEOUT_MS);
      expect(llmTimeoutMs({ model: WORKERS_AI_TEST_MODEL })).toBe(DEFAULT_LLM_TIMEOUT_MS);
      expect(llmTimeoutMs({ timeoutMs: 90_000 })).toBe(90_000);
      expect(llmReviewDeadlineMs({})).toBe(3 * DEFAULT_MODEL_LLM_TIMEOUT_MS);
      expect(llmReviewDeadlineMs({ model: WORKERS_AI_TEST_MODEL })).toBe(
        3 * DEFAULT_LLM_TIMEOUT_MS,
      );
      // An unusable job budget is no budget.
      for (const jobBudgetMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(llmTimeoutMs({ jobBudgetMs })).toBe(DEFAULT_MODEL_LLM_TIMEOUT_MS);
        expect(llmReviewDeadlineMs({ jobBudgetMs })).toBe(3 * DEFAULT_MODEL_LLM_TIMEOUT_MS);
      }
    });

    it("gives a job budget to the review deadline, and to each call unless the policy sets one", () => {
      expect(llmReviewDeadlineMs({ jobBudgetMs: 590_000 })).toBe(590_000);
      expect(llmReviewDeadlineMs({ jobBudgetMs: 590_000, explore: true })).toBe(590_000);
      expect(llmTimeoutMs({ jobBudgetMs: 590_000 })).toBe(590_000);
      // A shorter policy per-call timeout still bounds each call.
      expect(llmTimeoutMs({ jobBudgetMs: 590_000, timeoutMs: 60_000 })).toBe(60_000);
      // Clamped again at the point of use.
      expect(llmReviewDeadlineMs({ jobBudgetMs: 5_000_000 })).toBe(900_000);
      expect(
        evaluatorDeadlineMs({ type: "llm", model: WORKERS_AI_TEST_MODEL, jobBudgetMs: 590_000 }),
      ).toBe(600_000);
    });

    it("sets the deadline of a job made by a queued evaluation", async () => {
      env.ASYNC_REVIEW_TIMEOUT_MS = "600000";
      await evaluated();
      const span = await deadlineSpanMs();
      expect(span).toBeGreaterThanOrEqual(600_000 + REVIEW_JOB_START_ALLOWANCE_MS - 1_000);
      expect(span).toBeLessThanOrEqual(600_000 + REVIEW_JOB_START_ALLOWANCE_MS + 1_000);
    });

    it("keeps the inline deadline for a job when the value is invalid", async () => {
      env.ASYNC_REVIEW_TIMEOUT_MS = "ten minutes";
      await evaluated();
      const span = await deadlineSpanMs();
      expect(span).toBeGreaterThanOrEqual(INLINE_BUDGET_MS + REVIEW_JOB_START_ALLOWANCE_MS - 1_000);
      expect(span).toBeLessThanOrEqual(INLINE_BUDGET_MS + REVIEW_JOB_START_ALLOWANCE_MS + 1_000);
    });

    it("clamps a job's deadline to the 15-minute budget", async () => {
      env.ASYNC_REVIEW_TIMEOUT_MS = "3600000";
      await evaluated();
      const span = await deadlineSpanMs();
      expect(span).toBeLessThanOrEqual(900_000 + REVIEW_JOB_START_ALLOWANCE_MS + 1_000);
      expect(span).toBeGreaterThanOrEqual(900_000 + REVIEW_JOB_START_ALLOWANCE_MS - 1_000);
    });

    it("re-sends an overdue job with a deadline from the job budget", async () => {
      env.ASYNC_REVIEW_TIMEOUT_MS = "600000";
      await evaluated();
      const [job] = await jobs();
      const overdue = new Date(Date.parse(String(job?.deadline_at)) + 6 * 60_000);
      await sweepOverdueReviewerJobs(env, logger, overdue);
      const [moved] = await jobs();
      expect(Date.parse(String(moved?.deadline_at)) - overdue.getTime()).toBe(
        600_000 + REVIEW_JOB_START_ALLOWANCE_MS,
      );
    });

    it("leases a running job for the job budget, not the inline one", async () => {
      const { id } = await evaluated();
      const [review] = reviewsSentTo(evaluationSend);
      // Started longer ago than the inline budget, well inside a ten-minute one.
      const startedAt = new Date(Date.now() - (INLINE_BUDGET_MS + 60_000)).toISOString();
      await db
        .prepare("UPDATE reviewer_jobs SET status = 'running', started_at = ?, attempts = 1")
        .bind(startedAt)
        .run();

      env.ASYNC_REVIEW_TIMEOUT_MS = "600000";
      await deliver("stratum-evaluations", review as RunReviewMessage);
      expect(aiRun).not.toHaveBeenCalled();
      expect((await jobs())[0]?.status).toBe("running");

      // Without it, the same start is past the lease and the job is taken over.
      env.ASYNC_REVIEW_TIMEOUT_MS = undefined;
      await deliver("stratum-evaluations", review as RunReviewMessage);
      expect(aiRun).toHaveBeenCalledTimes(1);
      expect((await jobs())[0]?.status).toBe("done");
      expect((await llmRows(id))[0]?.outcome?.kind).toBe("would_pass");
    });

    it("bounds the job's model call by the job budget when the policy sets no timeout", async () => {
      // 11 s of budget is 1 s for the review once the outer deadline's grace
      // is taken off: the call is cut at 1 s, not the inline 30 s.
      env.ASYNC_REVIEW_TIMEOUT_MS = "11000";
      const { id } = await evaluated();
      const [review] = reviewsSentTo(evaluationSend);
      aiRun.mockImplementation(() => new Promise(() => {}));

      const started = Date.now();
      await deliver("stratum-evaluations", review as RunReviewMessage);

      expect(aiRun).toHaveBeenCalled();
      expect(Date.now() - started).toBeLessThan(8_000);
      const [row] = await llmRows(id);
      expect(row?.outcome?.kind).toBe("incomplete");
      // About 1 s: the time already spent before the call comes off the budget.
      const cutAt = Number(/no verdict within (\d+)ms/.exec(row?.reason ?? "")?.[1]);
      expect(cutAt).toBeGreaterThan(500);
      expect(cutAt).toBeLessThanOrEqual(1_000);
      expect((await jobs())[0]?.status).toBe("done");
    });

    it("still bounds each call by the policy's own timeout under a longer job budget", async () => {
      vi.mocked(loadPolicy).mockResolvedValue({
        ...ADVISORY_POLICY,
        evaluators: [
          { type: "llm", model: WORKERS_AI_TEST_MODEL, advisory: true, timeoutMs: 1_000 },
        ],
      });
      env.ASYNC_REVIEW_TIMEOUT_MS = "600000";
      const { id } = await evaluated();
      const [review] = reviewsSentTo(evaluationSend);
      aiRun.mockImplementation(() => new Promise(() => {}));

      const started = Date.now();
      await deliver("stratum-evaluations", review as RunReviewMessage);

      expect(Date.now() - started).toBeLessThan(8_000);
      const [row] = await llmRows(id);
      expect(row?.outcome?.kind).toBe("incomplete");
      expect(row?.reason).toContain("1000ms");
    });

    it("keeps the job's prompt the one an inline review sends", async () => {
      const prompts: string[] = [];
      for (const value of [undefined, "600000"]) {
        ({ db } = makeSqliteD1());
        env.DB = db;
        env.ASYNC_REVIEW_TIMEOUT_MS = value;
        aiRun.mockClear();
        evaluationSend.mockClear();
        await evaluated();
        const [review] = reviewsSentTo(evaluationSend);
        await deliver("stratum-evaluations", review as RunReviewMessage);
        expect(aiRun).toHaveBeenCalledTimes(1);
        const body = JSON.stringify(aiRun.mock.calls[0]?.[1]);
        expect(body).not.toContain("jobBudgetMs");
        prompts.push(body);
      }
      expect(prompts[1]).toBe(prompts[0]);
    });

    it("leaves inline reviews alone", async () => {
      env.ASYNC_REVIEW = undefined;
      const shapes: unknown[] = [];
      for (const value of [undefined, "11000"]) {
        ({ db } = makeSqliteD1());
        env.DB = db;
        env.ASYNC_REVIEW_TIMEOUT_MS = value;
        // Slower than the 1 s an 11 s job budget would allow a call.
        aiRun.mockImplementation(
          () =>
            new Promise((resolve) =>
              setTimeout(
                () =>
                  resolve({
                    response: JSON.stringify({
                      score: 0.9,
                      passed: true,
                      reason: "Looks right.",
                      issues: [],
                    }),
                    usage: { prompt_tokens: 200, completion_tokens: 20 },
                  }),
                1_500,
              ),
            ),
        );
        const { id } = await evaluated();
        expect(await jobs()).toHaveLength(0);
        expect(reviewsSentTo(evaluationSend)).toHaveLength(0);
        const rows = await db
          .prepare(
            "SELECT evaluator_type, score, passed, reason, outcome FROM eval_runs WHERE change_id = ? ORDER BY evaluator_type",
          )
          .bind(id)
          .all();
        shapes.push(rows.results);
      }
      expect(shapes[1]).toEqual(shapes[0]);
      const llm = (shapes[0] as Array<Record<string, unknown>>).find(
        (row) => row.evaluator_type === "llm",
      );
      expect(JSON.parse(String(llm?.outcome))).toEqual({ kind: "would_pass", advisory: true });
    });
  });
});

describe("a policy timeout under a reviewer job's budget (SI-33)", () => {
  it("lifts a policy at the inline ceiling to the job's budget", () => {
    expect(llmTimeoutMs({ timeoutMs: 120_000, jobBudgetMs: 590_000 })).toBe(590_000);
    expect(llmTimeoutMs({ timeoutMs: 500_000, jobBudgetMs: 590_000 })).toBe(590_000);
  });

  it("keeps a shorter policy timeout as written", () => {
    expect(llmTimeoutMs({ timeoutMs: 60_000, jobBudgetMs: 590_000 })).toBe(60_000);
  });

  it("keeps the inline ceiling outside a job", () => {
    expect(llmTimeoutMs({ timeoutMs: 120_000 })).toBe(120_000);
    expect(llmTimeoutMs({ timeoutMs: 500_000 })).toBe(120_000);
  });

  it("never goes past the longest job budget", () => {
    expect(llmTimeoutMs({ timeoutMs: 120_000, jobBudgetMs: 5_000_000 })).toBe(
      MAX_ASYNC_REVIEW_TIMEOUT_MS,
    );
  });
});
