/**
 * SI-33 part 3: an advisory AI review run as a reviewer job after the fast
 * gates, behind `ASYNC_REVIEW`. End to end through the change routes, the
 * evaluation queue consumer and the real AI review on a fake Workers AI
 * binding, over a real SQLite D1. Only the edges are faked, as in
 * `async-evaluation.test.ts`: KV, Artifacts tokens and diffs, the policy read,
 * the queue, and the GitHub post.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authMiddleware } from "../src/middleware/auth";
import { handleEvaluationQueue } from "../src/queue/evaluation-queue";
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

// The real standing-verdict reporter, with the GitHub post itself faked.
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
    SecretScanEvaluator: vi.fn().mockImplementation(() => ({ evaluate: secretScanEvaluate })),
  };
});

import { loadPolicy } from "../src/evaluation";
import { CompositeEvaluator } from "../src/evaluation";
import type { EvalPolicy, EvalResult } from "../src/evaluation/types";
import { reportEvaluationToGitHub } from "../src/github/sync";
import { checkMergeProtection } from "../src/merge/protection";
import {
  type EvaluationRun,
  combineVerdict,
  pendingReviewPlaceholder,
} from "../src/services/change-flow";
import { stampReviews } from "../src/services/incremental-review";
import { sweepOverdueReviewerJobs } from "../src/services/review-job";
import { listEvalRuns } from "../src/storage/eval-runs";
import { getDiffBetweenRepos } from "../src/storage/git-ops";
import { getProject, getWorkspace } from "../src/storage/state";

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
  evaluators: [{ type: "llm", advisory: true }],
  merge: { requiredEvaluators: ["llm"] },
};

function makeApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", authMiddleware);
  app.route("/api", changesRouter);
  return app;
}

function json(method: string, path: string, body?: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { ...AUTH, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const createChange = () => json("POST", "/api/projects/@owner%2Frepo/changes", { workspace: "ws" });

function batchOf(body: EvaluationQueueMessage, attempts = 1) {
  const message = {
    id: "msg_1",
    body,
    attempts,
    timestamp: new Date(),
    ack: vi.fn(),
    retry: vi.fn(),
  };
  const batch = {
    queue: "stratum-evaluations",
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
  run_id: string;
  status: string;
  mode: string;
  attempts: number;
  evaluated_sha: string;
  merge_base_sha: string;
  placeholder_eval_run_id: string | null;
  actor_user_id: string | null;
  policy: string;
  deadline_at: string;
  reason: string | null;
}

describe("async advisory AI review (SI-33 part 3)", () => {
  let db: D1Database;
  let send: ReturnType<typeof vi.fn>;
  let aiRun: ReturnType<typeof vi.fn>;
  let env: Env;
  const answers: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    answers.length = 0;
    ({ db } = makeSqliteD1());
    send = vi.fn(async () => undefined);
    aiRun = vi.fn(async () => ({
      response: JSON.stringify(
        answers.shift() ?? { score: 0.9, passed: true, reason: "Looks right.", issues: [] },
      ),
      usage: { prompt_tokens: 200, completion_tokens: 20 },
    }));
    env = {
      DB: db,
      STATE: {} as KVNamespace,
      ARTIFACTS: {} as Env["ARTIFACTS"],
      EVALUATION_QUEUE: { send } as unknown as Env["EVALUATION_QUEUE"],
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

  async function createQueued(): Promise<{ id: string; runId: string }> {
    const res = await makeApp().fetch(createChange(), env);
    expect(res.status).toBe(202);
    const body = (await res.json()) as { change: { id: string; evalRunId: string } };
    return { id: body.change.id, runId: body.change.evalRunId };
  }

  async function evaluate(changeId: string, runId: string) {
    const { batch, message } = batchOf({ type: "change.evaluate", changeId, runId });
    await handleEvaluationQueue(batch, env);
    expect(message.ack).toHaveBeenCalled();
  }

  /** Create a change and run its queued evaluation; returns its review message, if any. */
  async function evaluated() {
    const { id, runId } = await createQueued();
    await evaluate(id, runId);
    return { id, runId, review: reviewMessages().at(-1) };
  }

  function reviewMessages(): RunReviewMessage[] {
    return send.mock.calls
      .map(([body]) => body as EvaluationQueueMessage)
      .filter((body): body is RunReviewMessage => body.type === "review.run");
  }

  async function deliverReview(review: RunReviewMessage, attempts = 1) {
    const { batch, message } = batchOf(review, attempts);
    await handleEvaluationQueue(batch, env);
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

  async function change(id: string) {
    const read = await getChange(db, logger, id);
    if (!read.success) throw read.error;
    return read.data;
  }

  /** What is stored for a change, less ids and times. */
  async function storedShape(changeId: string) {
    const rows = await db
      .prepare(
        "SELECT evaluator_type, score, passed, reason, issues, llm_tokens, llm_tokens_estimated, usd_micros, llm_model, review, inline_review, outcome FROM eval_runs WHERE change_id = ? ORDER BY evaluator_type",
      )
      .bind(changeId)
      .all();
    const row = await db
      .prepare(
        "SELECT status, eval_score, eval_passed, eval_reason, evaluated_sha, base_sha FROM changes WHERE id = ?",
      )
      .bind(changeId)
      .first();
    return { rows: rows.results, change: row };
  }

  it("leaves everything as it was with the switch off", async () => {
    const shapes = [];
    for (const value of [undefined, "off", "nonsense"]) {
      ({ db } = makeSqliteD1());
      env.DB = db;
      if (value === undefined) env.ASYNC_REVIEW = undefined;
      else env.ASYNC_REVIEW = value;
      aiRun.mockClear();
      send.mockClear();
      const { id } = await evaluated();
      expect(aiRun).toHaveBeenCalledTimes(1);
      expect(reviewMessages()).toHaveLength(0);
      expect(await jobs()).toHaveLength(0);
      shapes.push(await storedShape(id));
    }
    expect(shapes[1]).toEqual(shapes[0]);
    expect(shapes[2]).toEqual(shapes[0]);
    // What an inline advisory review has always stored.
    const llm = (shapes[0]?.rows as Array<Record<string, unknown>>).find(
      (row) => row.evaluator_type === "llm",
    );
    expect(llm?.reason).toBe(
      "Advisory, would have passed: Looks right. Reviewed in full up to tip-1.",
    );
    expect(JSON.parse(String(llm?.outcome))).toEqual({ kind: "would_pass", advisory: true });
    expect(shapes[0]?.change).toMatchObject({
      status: "accepted",
      eval_passed: 1,
      eval_score: 0.95,
    });
  });

  it("accepts the change before the review runs, then fills the review in when the job lands", async () => {
    answers.push({
      score: 0.4,
      passed: false,
      reason: "Off-by-one in the loop.",
      issues: ["x:1: off by one"],
    });
    const { id, runId, review } = await evaluated();

    // The fast phase: no model call, a verdict, a pending row and a job.
    expect(aiRun).not.toHaveBeenCalled();
    const before = await change(id);
    expect(before.status).toBe("accepted");
    expect(before.evalPassed).toBe(true);
    // The placeholder's 0 is not averaged in.
    expect(before.evalScore).toBe(1);
    const [placeholder] = await llmRows(id);
    expect(placeholder?.outcome).toEqual({ kind: "pending", advisory: true });
    expect(placeholder?.passed).toBe(true);
    expect(placeholder?.reason).toBe("Advisory, would have passed: AI review in progress.");
    const [job] = await jobs();
    expect(job).toMatchObject({
      run_id: runId,
      status: "queued",
      mode: "advisory",
      evaluated_sha: "tip-1",
      merge_base_sha: "base-sha",
      placeholder_eval_run_id: placeholder?.id,
      actor_user_id: "usr_owner",
    });
    expect(JSON.parse(String(job?.policy))).toEqual(ADVISORY_POLICY);
    expect(Date.parse(String(job?.deadline_at))).toBeGreaterThan(Date.now());
    expect(review).toEqual({
      type: "review.run",
      jobId: job?.id,
      changeId: id,
      runId,
      reviewer: "llm",
    });

    // The merge gate does not wait for it, `requiredEvaluators: [llm]` included.
    const gate = await checkMergeProtection(db, logger, before, ADVISORY_POLICY);
    expect(gate.success && gate.data).toEqual({ allowed: true, reasons: [] });
    // Reported as in progress, with nothing inline yet.
    const first = vi.mocked(reportEvaluationToGitHub).mock.calls.at(-1)?.[3];
    expect(first?.results.find((r) => r.evaluatorType === "llm")?.outcome?.kind).toBe("pending");

    // The job.
    const delivered = await deliverReview(review as RunReviewMessage);
    expect(delivered.ack).toHaveBeenCalled();
    expect(aiRun).toHaveBeenCalledTimes(1);
    const [filled] = await llmRows(id);
    expect(filled?.id).toBe(placeholder?.id);
    expect(filled?.outcome).toEqual({ kind: "would_block", advisory: true });
    expect(filled?.passed).toBe(true);
    expect(filled?.score).toBe(0.4);
    expect(filled?.reason).toBe(
      "Advisory, would have failed: Off-by-one in the loop. Reviewed in full up to tip-1.",
    );
    expect(filled?.review?.toSha).toBe("tip-1");
    expect(filled?.llmTokens).toBeGreaterThan(0);
    expect((await jobs())[0]?.status).toBe("done");

    const after = await change(id);
    expect(after.status).toBe("accepted");
    expect(after.evalPassed).toBe(true);
    expect(after.evalScore).toBeCloseTo(0.7);
    expect(after.evalReason).toContain("Advisory, would have failed: Off-by-one in the loop.");

    // Its cost is recorded against the change.
    const costs = await db
      .prepare(
        "SELECT kind, quantity FROM cost_records WHERE change_id = ? AND kind = 'llm_tokens'",
      )
      .bind(id)
      .all<{ kind: string; quantity: number }>();
    expect(costs.results.length).toBeGreaterThan(0);

    // Reported again for the same run, now with the finding and no pending row.
    const last = vi.mocked(reportEvaluationToGitHub).mock.calls.at(-1)?.[3];
    expect(last?.score).toBeCloseTo(0.7);
    expect(last?.passed).toBe(true);
    const reported = last?.results.find((r) => r.evaluatorType === "llm");
    expect(reported?.outcome?.kind).toBe("would_block");
    expect(reported?.issues).toEqual(["x:1: off by one"]);

    // A redelivery changes nothing and calls no model.
    await deliverReview(review as RunReviewMessage);
    expect(aiRun).toHaveBeenCalledTimes(1);
  });

  it("supersedes the job of a run re-evaluated before it ran, leaving the new run alone", async () => {
    const first = await evaluated();
    const res = await makeApp().fetch(json("POST", `/api/changes/${first.id}/evaluate`), env);
    expect(res.status).toBe(202);
    const runId = ((await res.json()) as { change: { evalRunId: string } }).change.evalRunId;
    expect((await jobs())[0]?.status).toBe("superseded");
    await evaluate(first.id, runId);
    const scoreBefore = (await change(first.id)).evalScore;

    await deliverReview(first.review as RunReviewMessage);

    expect(aiRun).not.toHaveBeenCalled();
    const [oldRow, newRow] = await llmRows(first.id);
    expect(oldRow?.outcome).toEqual({ kind: "incomplete", advisory: true, unreviewed: [] });
    expect(oldRow?.reason).toContain("superseded by a newer evaluation");
    expect(newRow?.outcome?.kind).toBe("pending");
    const [oldJob, newJob] = await jobs();
    expect(oldJob?.status).toBe("superseded");
    expect(newJob).toMatchObject({ run_id: runId, status: "queued" });
    const after = await change(first.id);
    expect(after.evalRunId).toBe(runId);
    expect(after.evalScore).toBe(scoreBefore);
  });

  it("stops a review that starts late at the job's deadline, not a full budget later", async () => {
    const { id, review } = await evaluated();
    const deadline = new Date(Date.now() + 300).toISOString();
    await db.prepare("UPDATE reviewer_jobs SET deadline_at = ?").bind(deadline).run();
    aiRun.mockImplementation(() => new Promise(() => {}));

    const started = Date.now();
    await deliverReview(review as RunReviewMessage);

    expect(aiRun).toHaveBeenCalled();
    expect(Date.now() - started).toBeLessThan(10_000);
    const [row] = await llmRows(id);
    expect(row?.outcome?.kind).toBe("incomplete");
    const [job] = await jobs();
    expect(job?.status).not.toBe("running");
    expect(job?.status).not.toBe("queued");
  });

  it("records a job past its deadline as incomplete without running it", async () => {
    const { id, review } = await evaluated();
    await db
      .prepare("UPDATE reviewer_jobs SET deadline_at = ?")
      .bind("2000-01-01T00:00:00.000Z")
      .run();

    await deliverReview(review as RunReviewMessage);

    expect(aiRun).not.toHaveBeenCalled();
    const [row] = await llmRows(id);
    expect(row?.outcome?.kind).toBe("incomplete");
    expect(row?.reason).toContain("the AI review ran past its deadline");
    const [job] = await jobs();
    expect(job?.status).toBe("failed");
    const after = await change(id);
    expect(after.status).toBe("accepted");
    expect(after.evalPassed).toBe(true);
  });

  it("leaves a job past its deadline to the delivery still holding it", async () => {
    const { id, review } = await evaluated();
    await db
      .prepare(
        "UPDATE reviewer_jobs SET deadline_at = ?, status = 'running', started_at = ?, attempts = 1",
      )
      .bind("2000-01-01T00:00:00.000Z", new Date().toISOString())
      .run();

    await deliverReview(review as RunReviewMessage);

    expect(aiRun).not.toHaveBeenCalled();
    expect((await jobs())[0]?.status).toBe("running");
    expect((await llmRows(id))[0]?.outcome?.kind).toBe("pending");
  });

  it("records a job whose workspace moved as incomplete without running it", async () => {
    const { id, review } = await evaluated();
    vi.mocked(getDiffBetweenRepos).mockResolvedValue(diffAt("tip-2"));

    await deliverReview(review as RunReviewMessage);

    expect(aiRun).not.toHaveBeenCalled();
    const [row] = await llmRows(id);
    expect(row?.outcome?.kind).toBe("incomplete");
    expect(row?.reason).toContain("the workspace moved before the review ran; re-evaluate");
  });

  it("retries a transient failure, then records the review as incomplete on its last delivery", async () => {
    const { id, review } = await evaluated();
    vi.mocked(getDiffBetweenRepos).mockResolvedValue({
      success: false,
      error: Object.assign(new Error("clone failed"), { code: "GIT_ERROR", statusCode: 502 }),
    } as unknown as Awaited<ReturnType<typeof getDiffBetweenRepos>>);

    const early = await deliverReview(review as RunReviewMessage, 1);
    expect(early.retry).toHaveBeenCalled();
    expect((await llmRows(id))[0]?.outcome?.kind).toBe("pending");

    const last = await deliverReview(review as RunReviewMessage, 3);
    expect(last.ack).toHaveBeenCalled();
    const [row] = await llmRows(id);
    expect(row?.outcome?.kind).toBe("incomplete");
    expect(row?.reason).toContain("the AI review job failed: clone failed");
    expect((await jobs())[0]?.status).toBe("failed");
  });

  it("does not start a second review of a job another delivery is running", async () => {
    const { id, review } = await evaluated();
    // Another delivery claimed the job a moment ago and is still reviewing.
    await db
      .prepare("UPDATE reviewer_jobs SET status = 'running', started_at = ?, attempts = 1")
      .bind(new Date().toISOString())
      .run();

    const second = await deliverReview(review as RunReviewMessage);

    expect(second.ack).toHaveBeenCalled();
    expect(aiRun).not.toHaveBeenCalled();
    expect((await jobs())[0]).toMatchObject({ status: "running", attempts: 1 });
    expect((await llmRows(id))[0]?.outcome?.kind).toBe("pending");
  });

  it("takes over a job whose last start is older than the review's time budget", async () => {
    const { id, review } = await evaluated();
    await db
      .prepare("UPDATE reviewer_jobs SET status = 'running', started_at = ?, attempts = 1")
      .bind(new Date(Date.now() - 60 * 60_000).toISOString())
      .run();

    await deliverReview(review as RunReviewMessage);

    expect(aiRun).toHaveBeenCalled();
    expect((await jobs())[0]?.status).toBe("done");
    expect((await llmRows(id))[0]?.outcome?.kind).toBe("would_pass");
  });

  it("does not let a delivery that was taken over finish the job", async () => {
    const { id, review } = await evaluated();
    const answer = aiRun.getMockImplementation();
    // While this delivery reviews, its lease runs out and another takes the job.
    aiRun.mockImplementation(async (...args: unknown[]) => {
      await db
        .prepare("UPDATE reviewer_jobs SET started_at = ?, attempts = attempts + 1")
        .bind(new Date(Date.now() + 60_000).toISOString())
        .run();
      return answer?.(...args);
    });

    await deliverReview(review as RunReviewMessage);

    expect(aiRun).toHaveBeenCalled();
    expect((await jobs())[0]?.status).toBe("running");
    expect((await llmRows(id))[0]?.outcome?.kind).toBe("pending");
  });

  it("leaves the job open when the project can't be read as the review completes", async () => {
    const { id, review } = await evaluated();
    // Readable while the review runs, then a transient failure when it lands.
    vi.mocked(getProject)
      .mockResolvedValueOnce({ success: true, data: project })
      .mockResolvedValueOnce({
        success: false,
        error: Object.assign(new Error("kv down"), { code: "INTERNAL_ERROR", statusCode: 500 }),
      } as unknown as Awaited<ReturnType<typeof getProject>>);

    const first = await deliverReview(review as RunReviewMessage, 1);

    expect(first.retry).toHaveBeenCalled();
    expect((await llmRows(id))[0]?.outcome?.kind).toBe("pending");
    // Let go for the retry, which reviews it again and lands it.
    expect((await jobs())[0]?.status).toBe("queued");
    await deliverReview(review as RunReviewMessage, 2);
    expect((await jobs())[0]?.status).toBe("done");
    expect((await llmRows(id))[0]?.outcome?.kind).toBe("would_pass");
  });

  it("sends a lost job again from the sweep, then records it as incomplete", async () => {
    const { id } = await evaluated();
    send.mockClear();
    let jobRow = (await jobs())[0];
    const overdue = () => new Date(Date.parse(String(jobRow?.deadline_at)) + 6 * 60_000);

    expect(await sweepOverdueReviewerJobs(env, logger, new Date())).toEqual({
      resent: 0,
      failed: 0,
    });
    expect(await sweepOverdueReviewerJobs(env, logger, overdue())).toEqual({
      resent: 1,
      failed: 0,
    });
    expect(reviewMessages()).toHaveLength(1);
    jobRow = (await jobs())[0];
    expect(jobRow?.attempts).toBe(1);
    expect(await sweepOverdueReviewerJobs(env, logger, overdue())).toEqual({
      resent: 1,
      failed: 0,
    });
    jobRow = (await jobs())[0];
    expect(await sweepOverdueReviewerJobs(env, logger, overdue())).toEqual({
      resent: 0,
      failed: 1,
    });

    const [row] = await llmRows(id);
    expect(row?.outcome?.kind).toBe("incomplete");
    expect(row?.reason).toContain("the AI review never reported back");
    expect((await jobs())[0]?.status).toBe("failed");
    expect(aiRun).not.toHaveBeenCalled();
  });

  it("does not copy a webhook's literal secret into the job", async () => {
    vi.mocked(loadPolicy).mockResolvedValue({
      evaluators: [
        { type: "webhook", url: "https://hooks.example.com/x", secret: "fixture-not-a-secret" },
        { type: "llm", advisory: true },
      ],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ score: 1, passed: true, reason: "ok" }))),
    );
    try {
      await evaluated();
    } finally {
      vi.unstubAllGlobals();
    }
    const [job] = await jobs();
    expect(job?.policy).not.toContain("fixture-not-a-secret");
    expect(JSON.parse(String(job?.policy)).evaluators[0]).toEqual({
      type: "webhook",
      url: "https://hooks.example.com/x",
    });
  });

  it("keeps a blocking review inline with the switch on", async () => {
    vi.mocked(loadPolicy).mockResolvedValue({ evaluators: [{ type: "llm" }] });
    const { id } = await evaluated();
    expect(aiRun).toHaveBeenCalledTimes(1);
    expect(reviewMessages()).toHaveLength(0);
    expect(await jobs()).toHaveLength(0);
    expect((await llmRows(id))[0]?.outcome).toEqual({ kind: "passed", advisory: false });
  });

  it("keeps an evaluation run inside the request inline with the switch on", async () => {
    send.mockRejectedValueOnce(new Error("queue unavailable"));
    const res = await makeApp().fetch(createChange(), env);
    expect(res.status).toBe(201);
    const { change: created } = (await res.json()) as { change: { id: string } };
    expect(aiRun).toHaveBeenCalledTimes(1);
    expect(await jobs()).toHaveLength(0);
    expect((await llmRows(created.id))[0]?.outcome?.kind).toBe("would_pass");
  });

  it("stays inline when the review provider is unavailable", async () => {
    env.AI = undefined;
    const { id } = await evaluated();
    expect(await jobs()).toHaveLength(0);
    expect((await llmRows(id))[0]?.reason).toContain("llm unavailable");
  });

  it("runs the review in the same invocation when its message cannot be sent", async () => {
    send.mockImplementation(async (body: EvaluationQueueMessage) => {
      if (body.type === "review.run") throw new Error("queue unavailable");
    });
    const { id } = await evaluated();
    expect(aiRun).toHaveBeenCalledTimes(1);
    expect((await jobs())[0]?.status).toBe("done");
    expect((await llmRows(id))[0]?.outcome).toEqual({ kind: "would_pass", advisory: true });
    expect((await change(id)).evalScore).toBeCloseTo(0.95);
  });
});

describe("combining a verdict with a pending review (SI-33 part 3)", () => {
  const pass = (score = 1): EvalResult => ({ score, passed: true, reason: "fine" });
  const fail = (score = 0): EvalResult => ({ score, passed: false, reason: "broken" });
  const policy = (requireAll: boolean): EvalPolicy => ({
    evaluators: [{ type: "diff" }, { type: "llm", advisory: true }],
    requireAll,
  });

  it("leaves a pending result out of the score, and leaves a composite without one unchanged", () => {
    const composite = new CompositeEvaluator([]);
    const plain = policy(true);
    expect(composite.aggregate([pass(1), pendingReviewPlaceholder()], plain, logger).score).toBe(1);
    expect(composite.aggregate([pass(1), pass(0.4)], plain, logger).score).toBeCloseTo(0.7);
    expect(composite.aggregate([pass(0.2), fail(0.4)], policy(false), logger).score).toBe(0.4);
    expect(
      composite.aggregate([pass(0.2), pendingReviewPlaceholder()], policy(false), logger).score,
    ).toBe(0.2);
  });

  for (const requireAll of [true, false]) {
    for (const [name, fast] of [
      ["passing", pass()],
      ["failing", fail()],
    ] as const) {
      for (const [reviewName, review] of [
        ["passes", pass(0.9)],
        ["fails", fail(0.1)],
      ] as const) {
        it(`decides now what it will decide later (requireAll ${requireAll}, ${name} gates, review ${reviewName})`, () => {
          const runs = (llm: EvalResult): EvaluationRun[] => [
            { evaluatorType: "secret_scan", result: pass() },
            { evaluatorType: "diff", result: fast },
            { evaluatorType: "llm", result: llm },
          ];
          const now = combineVerdict(runs(pendingReviewPlaceholder()), policy(requireAll), logger);
          const later = combineVerdict(runs(review), policy(requireAll), logger);
          expect(now.evalResult.passed).toBe(later.evalResult.passed);
          // Recombining the stored, already-advisory runs changes nothing.
          const again = combineVerdict(
            later.evalRuns.map((run) => ({ ...run, result: { ...run.result } })),
            policy(requireAll),
            logger,
          );
          expect(again.evalResult).toEqual(later.evalResult);
        });
      }
    }
  }

  it("does not stamp a pending review with how far the change was read", () => {
    const placeholder = { evaluatorType: "llm", result: pendingReviewPlaceholder() };
    const { runs, note } = stampReviews([placeholder], {
      tipSha: "b".repeat(40),
      prior: { toSha: "a".repeat(40), passed: true, findings: [], blocking: [] },
    });
    expect(runs[0]).toBe(placeholder);
    expect(note).toBe("");
  });
});
