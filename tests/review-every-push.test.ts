/**
 * Review every push (SI-36), end to end: two pushes to one change through the
 * change routes, the evaluation queue consumer and the real AI review on a fake
 * Workers AI binding, over a real SQLite D1. The second review reads only the
 * new commits and resolves the finding they fix. Only the edges are faked, as
 * in `async-evaluation.test.ts`: KV, Artifacts tokens and diffs, the policy
 * read, and the queue.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authMiddleware } from "../src/middleware/auth";
import { handleEvaluationQueue } from "../src/queue/evaluation-queue";
import { changesRouter } from "../src/routes/changes";
import { getChange } from "../src/storage/changes";
import type { Env, EvaluationQueueMessage, MessageBatch } from "../src/types";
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

// The real reporter, watched: the queue path must report through it.
vi.mock("../src/github/report-standing", async (importActual) => {
  const actual = await importActual<typeof import("../src/github/report-standing")>();
  return { ...actual, reportStandingVerdict: vi.fn(actual.reportStandingVerdict) };
});

vi.mock("../src/storage/review-delta", () => ({ buildReviewDelta: vi.fn() }));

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

// The real evaluators run, except where a test swaps the secret scan for one
// that never settles. The policy read is the only part replaced outright.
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
import { completeReviewerJob } from "../src/services/review-job";
import { listEvalRuns } from "../src/storage/eval-runs";
import { getDiffBetweenRepos } from "../src/storage/git-ops";
import { buildReviewDelta } from "../src/storage/review-delta";
import { getProject, getWorkspace } from "../src/storage/state";
import { WORKERS_AI_TEST_MODEL } from "./helpers/llm-models";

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

function batchOf(body: EvaluationQueueMessage) {
  const message = {
    id: "msg_1",
    body,
    attempts: 1,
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

const TIP_1 = "1".repeat(40);
const TIP_2 = "2".repeat(40);
// The rest of the change: what the first review read, and the second need not.
const REST = `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,0 +1,40 @@\n${"+export const reviewedOnce = true;\n".repeat(40)}`;
const FULL_1 = `${REST}diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1,0 +1,2 @@\n+export const a = 1;\n+export const b = items[items.length];\n`;
const FULL_2 = `${REST}diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1,0 +1,2 @@\n+export const a = 1;\n+export const b = items[items.length - 1];\n`;
const DELTA =
  "diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -2,1 +2,1 @@\n-export const b = items[items.length];\n+export const b = items[items.length - 1];\n";

function diffAt(tip: string, diff: string) {
  return {
    success: true as const,
    data: {
      diff,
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

describe("review every push (SI-36)", () => {
  let env: Env;
  let db: D1Database;
  const prompts: string[] = [];
  const answers: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    prompts.length = 0;
    answers.length = 0;
    ({ db } = makeSqliteD1());
    env = {
      DB: db,
      STATE: {} as KVNamespace,
      ARTIFACTS: {} as Env["ARTIFACTS"],
      EVALUATION_QUEUE: {
        send: vi.fn(async () => undefined),
      } as unknown as Env["EVALUATION_QUEUE"],
      AI: {
        run: vi.fn(async (_model: string, input: { messages: Array<{ content: string }> }) => {
          prompts.push(input.messages.map((m) => m.content).join("\n---\n"));
          return {
            response: JSON.stringify(answers.shift()),
            usage: { prompt_tokens: 200, completion_tokens: 20 },
          };
        }),
      } as unknown as Env["AI"],
    };
    vi.mocked(getProject).mockResolvedValue({ success: true, data: project });
    vi.mocked(getWorkspace).mockResolvedValue({ success: true, data: workspace });
    vi.mocked(loadPolicy).mockResolvedValue({
      evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }],
    });
    secretScanEvaluate.mockResolvedValue({
      success: true,
      data: { score: 1, passed: true, reason: "No secrets detected" },
    });
  });

  async function evaluate(changeId: string, runId: string) {
    const { batch, message } = batchOf({ type: "change.evaluate", changeId, runId });
    await handleEvaluationQueue(batch, env);
    expect(message.ack).toHaveBeenCalled();
  }

  async function llmRows(changeId: string) {
    const runs = await listEvalRuns(db, logger, changeId);
    if (!runs.success) throw runs.error;
    return runs.data.filter((run) => run.evaluatorType === "llm");
  }

  it("reviews the second push as its new commits and resolves the finding they fix", async () => {
    // First push: a full review that finds a bug.
    vi.mocked(getDiffBetweenRepos).mockResolvedValue(diffAt(TIP_1, FULL_1));
    answers.push({
      score: 0.3,
      passed: false,
      reason: "Reads past the end of the array.",
      issues: ["src/b.ts: items[items.length] is always undefined"],
    });
    const created = await makeApp().fetch(
      json("POST", "/api/projects/@owner%2Frepo/changes", { workspace: "ws" }),
      env,
    );
    const first = ((await created.json()) as { change: { id: string; evalRunId: string } }).change;
    await evaluate(first.id, first.evalRunId);

    const afterFirst = await getChange(db, logger, first.id);
    expect(afterFirst.success && afterFirst.data.status).toBe("needs_changes");
    const [firstRow] = await llmRows(first.id);
    expect(firstRow?.review).toEqual({
      scope: "full",
      toSha: TIP_1,
      findings: ["src/b.ts: items[items.length] is always undefined"],
      blocking: ["src/b.ts: items[items.length] is always undefined"],
      policyHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      model: "@cf/meta/llama-4-scout-17b-16e-instruct",
      baseSha: "base-sha",
      intentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(firstRow?.reason).toContain("Reviewed in full up to 1111111.");
    expect(buildReviewDelta).not.toHaveBeenCalled();

    // Second push: one commit with the fix. Only it is reviewed.
    vi.mocked(getDiffBetweenRepos).mockResolvedValue(diffAt(TIP_2, FULL_2));
    vi.mocked(buildReviewDelta).mockResolvedValue({
      kind: "delta",
      diff: DELTA,
      commits: 1,
      acrossMerge: false,
    });
    answers.push({
      score: 0.95,
      passed: true,
      reason: "The index is fixed.",
      issues: [],
      resolved: [1],
    });
    const again = await makeApp().fetch(json("POST", `/api/changes/${first.id}/evaluate`), env);
    expect(again.status).toBe(202);
    const second = ((await again.json()) as { change: { evalRunId: string } }).change;
    await evaluate(first.id, second.evalRunId);

    expect(buildReviewDelta).toHaveBeenCalledWith(
      env.ARTIFACTS,
      workspace.remote,
      expect.anything(),
      {
        reviewedSha: TIP_1,
        tipSha: TIP_2,
        forkPointSha: "base-sha",
        findingPaths: expect.any(Array),
      },
    );
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Follow-up review");
    expect(prompts[1]).toContain("1. src/b.ts: items[items.length] is always undefined");
    expect(prompts[1]).toContain("-export const b = items[items.length];");
    // What the first review already read is not sent again.
    expect(prompts[1]).not.toContain("reviewedOnce");

    const afterSecond = await getChange(db, logger, first.id);
    expect(afterSecond.success && afterSecond.data.status).toBe("accepted");
    // The change's own verdict says how far it was reviewed, too.
    expect(afterSecond.success && afterSecond.data.evalReason).toContain(
      "Reviewed up to 2222222: the 1 commit since 1111111",
    );
    const rows = await llmRows(first.id);
    const latest = rows[rows.length - 1];
    expect(latest?.passed).toBe(true);
    expect(latest?.review).toEqual({
      scope: "incremental",
      toSha: TIP_2,
      fromSha: TIP_1,
      findings: [],
      blocking: [],
      policyHash: firstRow?.review?.policyHash,
      model: "@cf/meta/llama-4-scout-17b-16e-instruct",
      baseSha: "base-sha",
      intentHash: firstRow?.review?.intentHash,
    });
    expect(latest?.reason).toBe(
      "The index is fixed. The earlier finding is resolved. Reviewed up to 2222222: the 1 commit since 1111111, with 1 earlier finding re-checked.",
    );
  });

  it("says the new commits were not reviewed when the follow-up review cannot finish", async () => {
    vi.mocked(getDiffBetweenRepos).mockResolvedValue(diffAt(TIP_1, FULL_1));
    answers.push({ score: 0.9, passed: true, reason: "Fine." });
    const created = await makeApp().fetch(
      json("POST", "/api/projects/@owner%2Frepo/changes", { workspace: "ws" }),
      env,
    );
    const first = ((await created.json()) as { change: { id: string; evalRunId: string } }).change;
    await evaluate(first.id, first.evalRunId);

    vi.mocked(getDiffBetweenRepos).mockResolvedValue(diffAt(TIP_2, FULL_2));
    vi.mocked(buildReviewDelta).mockResolvedValue({
      kind: "delta",
      diff: DELTA,
      commits: 1,
      acrossMerge: false,
    });
    // A verdict that cannot be read fails closed.
    answers.push({ verdict: "looks good" });
    const again = await makeApp().fetch(json("POST", `/api/changes/${first.id}/evaluate`), env);
    const second = ((await again.json()) as { change: { evalRunId: string } }).change;
    await evaluate(first.id, second.evalRunId);

    const rows = await llmRows(first.id);
    const latest = rows[rows.length - 1];
    expect(latest?.passed).toBe(false);
    expect(latest?.review).toBeUndefined();
    expect(latest?.reason).toContain(
      "Reviewed only up to 1111111; the commits after it have not been reviewed.",
    );
  });

  it("does the same where the change is evaluated inline", async () => {
    const { EVALUATION_QUEUE: _unbound, ...inline } = env;
    vi.mocked(getDiffBetweenRepos).mockResolvedValue(diffAt(TIP_1, FULL_1));
    answers.push({ score: 0.2, passed: false, reason: "Bug.", issues: ["off by one"] });
    const created = await makeApp().fetch(
      json("POST", "/api/projects/@owner%2Frepo/changes", { workspace: "ws" }),
      inline,
    );
    expect(created.status).toBe(201);
    const { id } = ((await created.json()) as { change: { id: string } }).change;

    vi.mocked(getDiffBetweenRepos).mockResolvedValue(diffAt(TIP_2, FULL_2));
    vi.mocked(buildReviewDelta).mockResolvedValue({
      kind: "delta",
      diff: DELTA,
      commits: 1,
      acrossMerge: false,
    });
    answers.push({ score: 0.9, passed: true, reason: "Fixed.", resolved: [1] });
    const again = await makeApp().fetch(json("POST", `/api/changes/${id}/evaluate`), inline);
    expect(again.status).toBe(200);

    const rows = await llmRows(id);
    expect(rows.map((row) => row.review?.scope)).toEqual(["full", "incremental"]);
    expect(rows[1]?.review?.fromSha).toBe(TIP_1);
    const stored = await getChange(db, logger, id);
    expect(stored.success && stored.data.status).toBe("accepted");
  });

  // Two pushes under `policy`, the second one commit (DELTA) on the first.
  // `first` and `second` are the model's answers; returns the change id.
  async function twoPushes(
    first: Record<string, unknown>,
    second: Record<string, unknown>,
    opts: {
      delta?: string;
      acrossMerge?: boolean;
      /** The delta builder's answer for a second push it can't read as new commits. */
      fullBecause?: string;
      drain?: () => Promise<void>;
    } = {},
  ): Promise<string> {
    vi.mocked(getDiffBetweenRepos).mockResolvedValue(diffAt(TIP_1, FULL_1));
    answers.push(first);
    const created = await makeApp().fetch(
      json("POST", "/api/projects/@owner%2Frepo/changes", { workspace: "ws" }),
      env,
    );
    const change = ((await created.json()) as { change: { id: string; evalRunId: string } }).change;
    await evaluate(change.id, change.evalRunId);
    await opts.drain?.();

    vi.mocked(getDiffBetweenRepos).mockResolvedValue(diffAt(TIP_2, FULL_2));
    vi.mocked(buildReviewDelta).mockResolvedValue(
      opts.fullBecause !== undefined
        ? { kind: "full", why: opts.fullBecause }
        : {
            kind: "delta",
            diff: opts.delta ?? DELTA,
            commits: 1,
            acrossMerge: opts.acrossMerge ?? false,
          },
    );
    answers.push(second);
    const again = await makeApp().fetch(json("POST", `/api/changes/${change.id}/evaluate`), env);
    const rerun = ((await again.json()) as { change: { evalRunId: string } }).change;
    await evaluate(change.id, rerun.evalRunId);
    await opts.drain?.();
    return change.id;
  }

  const DOCS_CHECK = { name: "docs", mode: "warning" as const, instructions: "Docs are updated." };

  it("asks a named check again from the new commits, told its last answer (SI-219)", async () => {
    vi.mocked(loadPolicy).mockResolvedValue({
      evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }],
      review: { checks: [DOCS_CHECK] },
    });
    const id = await twoPushes(
      {
        score: 0.9,
        passed: true,
        reason: "Fine.",
        checks: [{ name: "docs", passed: true, reason: "The guide covers it." }],
      },
      {
        score: 0.9,
        passed: true,
        reason: "Fine.",
        checks: [{ name: "docs", passed: true, reason: "Still covered." }],
      },
    );

    expect(buildReviewDelta).toHaveBeenCalledTimes(1);
    expect(prompts[1]).not.toContain("reviewedOnce");
    expect(prompts[1]).toContain(
      "The previous review, of this change up to 1111111, answered this check: passed.",
    );
    expect(prompts[1]).toContain(
      "<<<PRIOR_CHECK_REASON\nThe guide covers it.\nPRIOR_CHECK_REASON>>>",
    );
    const rows = await llmRows(id);
    expect(rows.map((row) => row.review?.scope)).toEqual(["full", "incremental"]);
    expect(rows[1]?.issues).toContain("[check docs: passed (warning)] Still covered.");
  });

  it("carries a named check's last answer when the new commits touch none of its paths (SI-219)", async () => {
    vi.mocked(loadPolicy).mockResolvedValue({
      evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }],
      review: { checks: [{ ...DOCS_CHECK, mode: "error", paths: ["docs/**", "README.md"] }] },
    });
    const id = await twoPushes(
      {
        score: 0.9,
        passed: true,
        reason: "Fine.",
        checks: [{ name: "docs", passed: false, reason: "The new route is not documented." }],
      },
      { score: 0.95, passed: true, reason: "The index is fixed." },
    );

    // The check is not asked again: the prompt has no checks section.
    expect(prompts[1]).not.toContain("Docs are updated.");
    expect(prompts[1]).not.toContain("reviewedOnce");
    const rows = await llmRows(id);
    expect(rows.map((row) => row.review?.scope)).toEqual(["full", "incremental"]);
    expect(rows[1]?.issues).toContain(
      "[check docs: failed (error)] The new route is not documented.",
    );
    // A carried check in error mode still fails the review, as it did the last one.
    expect(rows[1]?.passed).toBe(false);
    const stored = await getChange(db, logger, id);
    expect(stored.success && stored.data.status).toBe("needs_changes");
  });

  it("reviews the whole change when the last review did not answer a named check", async () => {
    vi.mocked(loadPolicy).mockResolvedValueOnce({
      evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }],
    });
    vi.mocked(loadPolicy).mockResolvedValue({
      evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }],
      review: { checks: [DOCS_CHECK] },
    });
    const id = await twoPushes(
      { score: 0.9, passed: true, reason: "Fine." },
      {
        score: 0.9,
        passed: true,
        reason: "Fine.",
        checks: [{ name: "docs", passed: true, reason: "Covered." }],
      },
    );

    expect(prompts[1]).toContain("reviewedOnce");
    const rows = await llmRows(id);
    expect(rows.map((row) => row.review?.scope)).toEqual(["full", "full"]);
  });

  describe("as a reviewer job (SI-219)", () => {
    // Runs every review job the evaluations sent, as the queue consumer would.
    async function drain(): Promise<void> {
      const send = vi.mocked(
        env.EVALUATION_QUEUE?.send as unknown as (m: unknown) => Promise<void>,
      );
      const sent = send.mock.calls.map(([message]) => message as { type: string });
      send.mockClear();
      for (const message of sent.filter((m) => m.type === "review.run")) {
        const { batch } = batchOf(message as unknown as EvaluationQueueMessage);
        await handleEvaluationQueue(batch, env);
      }
    }

    for (const mode of ["advisory", "all"] as const) {
      it(`reviews a follow-up push as its new commits and resolves the finding they fix (${mode})`, async () => {
        env.ASYNC_REVIEW = mode;
        vi.mocked(loadPolicy).mockResolvedValue({
          evaluators: [
            {
              type: "llm",
              model: WORKERS_AI_TEST_MODEL,
              ...(mode === "advisory" ? { mode: "advisory" } : {}),
            },
          ],
        });
        const id = await twoPushes(
          {
            score: 0.3,
            passed: false,
            reason: "Reads past the end of the array.",
            issues: ["src/b.ts: items[items.length] is always undefined"],
          },
          { score: 0.95, passed: true, reason: "The index is fixed.", issues: [], resolved: [1] },
          { drain },
        );

        expect(prompts).toHaveLength(2);
        expect(prompts[1]).toContain("Follow-up review");
        expect(prompts[1]).not.toContain("reviewedOnce");
        const rows = await llmRows(id);
        const latest = rows[rows.length - 1];
        expect(latest?.review).toMatchObject({
          scope: "incremental",
          toSha: TIP_2,
          fromSha: TIP_1,
          findings: [],
        });
        expect(latest?.reason).toContain(
          "Reviewed up to 2222222: the 1 commit since 1111111, with 1 earlier finding re-checked.",
        );
      });
    }

    it("stays incremental across a catch-up merge of the default branch", async () => {
      env.ASYNC_REVIEW = "all";
      const id = await twoPushes(
        { score: 0.9, passed: true, reason: "Fine." },
        { score: 0.9, passed: true, reason: "Still fine." },
        { drain, acrossMerge: true },
      );

      expect(prompts[1]).not.toContain("reviewedOnce");
      const rows = await llmRows(id);
      expect(rows.map((row) => row.review?.scope)).toEqual(["full", "incremental"]);
      expect(rows[1]?.reason).toContain("leaving out the project's commits merged in");
    });

    it("reviews the whole change when the last review is not an ancestor of the job's commit (SI-224)", async () => {
      env.ASYNC_REVIEW = "all";
      // A force push (a rebase) rewrote what was reviewed: the delta builder
      // finds the reviewed commit is not an ancestor of the new tip.
      const id = await twoPushes(
        {
          score: 0.3,
          passed: false,
          reason: "Reads past the end of the array.",
          issues: ["src/b.ts: items[items.length] is always undefined"],
        },
        { score: 0.95, passed: true, reason: "The index is fixed.", issues: [] },
        { drain, fullBecause: "the reviewed commit is not an ancestor of the new tip" },
      );

      expect(buildReviewDelta).toHaveBeenCalledWith(
        env.ARTIFACTS,
        workspace.remote,
        expect.anything(),
        expect.objectContaining({ reviewedSha: TIP_1, tipSha: TIP_2 }),
      );
      // The second review read the whole change, not a follow-up.
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("reviewedOnce");
      expect(prompts[1]).not.toContain("Follow-up review");
      const rows = await llmRows(id);
      expect(rows.map((row) => row.review?.scope)).toEqual(["full", "full"]);
      expect(rows.at(-1)?.review).toMatchObject({ toSha: TIP_2 });
      expect(rows.at(-1)?.reason).not.toContain("Reviewed up to");
      expect(rows.at(-1)?.reason).not.toContain("Reviewed only up to");
    });

    it("keeps the prior review a job planned with, even when it planned with none", async () => {
      env.ASYNC_REVIEW = "all";
      let pushes = 0;
      const id = await twoPushes(
        { score: 0.9, passed: true, reason: "Fine." },
        { score: 0.9, passed: true, reason: "Still fine." },
        {
          // Only the first push's job runs; the second is completed below.
          drain: async () => {
            if (pushes++ === 0) await drain();
          },
        },
      );
      const job = await env.DB.prepare(
        "SELECT id FROM reviewer_jobs WHERE status IN ('queued', 'running') ORDER BY created_at DESC",
      ).first<{ id: string }>();

      // A job that planned before any review had landed completes after one
      // did. It must not stamp against that newer review.
      const done = await completeReviewerJob(env, logger, {
        jobId: String(job?.id),
        failure: "The model timed out.",
        planned: { prior: undefined, incremental: null },
      });

      expect(done.success && done.data.applied).toBe(true);
      const rows = await llmRows(id);
      expect(rows.at(-1)?.reason).not.toContain("Reviewed only up to");
    });

    it("carries a named check the new commits do not touch", async () => {
      env.ASYNC_REVIEW = "all";
      vi.mocked(loadPolicy).mockResolvedValue({
        evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }],
        review: { checks: [{ ...DOCS_CHECK, paths: ["docs/**"] }] },
      });
      const id = await twoPushes(
        {
          score: 0.9,
          passed: true,
          reason: "Fine.",
          checks: [{ name: "docs", passed: true, reason: "Covered." }],
        },
        { score: 0.9, passed: true, reason: "Still fine." },
        { drain },
      );

      expect(prompts[1]).not.toContain("Docs are updated.");
      const rows = await llmRows(id);
      expect(rows.map((row) => row.review?.scope)).toEqual(["full", "incremental"]);
      expect(rows[1]?.issues).toContain("[check docs: passed (warning)] Covered.");
    });
  });
});
