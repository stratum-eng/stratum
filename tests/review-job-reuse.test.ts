/**
 * Reuse an AI review (SI-218), end to end as in `review-every-push.test.ts`:
 * the change routes, the evaluation queue consumer and the real AI review on a
 * fake Workers AI binding, over a real SQLite D1. A second evaluation of the
 * same commit under the same policy and model records the last review again
 * and calls no model; anything else reviews again.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authMiddleware } from "../src/middleware/auth";
import { handleEvaluationQueue } from "../src/queue/evaluation-queue";
import { changesRouter } from "../src/routes/changes";
import { getChange, updateChangeText } from "../src/storage/changes";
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

function diffAt(tip: string, diff: string, base = "base-sha") {
  return {
    success: true as const,
    data: {
      diff,
      workspaceOid: tip,
      workspaceTreeOid: `tree-${tip}`,
      workspaceSha: tip,
      baseOid: base,
      mergeBaseOid: base,
      behindBy: 0,
      commits: [],
    },
  };
}

describe("reuse an AI review of the same commit (SI-218)", () => {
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

  const FIRST = {
    score: 0.3,
    passed: false,
    reason: "Reads past the end of the array.",
    issues: ["src/b.ts: items[items.length] is always undefined"],
  };
  const AGAIN = { score: 0.95, passed: true, reason: "Looks fine now.", issues: [] };

  /** Opens a change at TIP_1 and evaluates it once; returns its id. */
  async function firstRun(): Promise<string> {
    vi.mocked(getDiffBetweenRepos).mockResolvedValue(diffAt(TIP_1, FULL_1));
    // What the real delta builder answers for a re-run on the same tip.
    vi.mocked(buildReviewDelta).mockResolvedValue({
      kind: "full",
      why: "no commits since the last review",
    });
    answers.push(FIRST);
    const created = await makeApp().fetch(
      json("POST", "/api/projects/@owner%2Frepo/changes", { workspace: "ws" }),
      env,
    );
    const change = ((await created.json()) as { change: { id: string; evalRunId: string } }).change;
    await evaluate(change.id, change.evalRunId);
    return change.id;
  }

  /** Evaluates the change again through the route, at whatever tip the diff mock gives. */
  async function againRun(
    changeId: string,
    opts: { query?: string; message?: Record<string, unknown> } = {},
  ): Promise<void> {
    answers.push(AGAIN);
    const again = await makeApp().fetch(
      json("POST", `/api/changes/${changeId}/evaluate${opts.query ?? ""}`),
      env,
    );
    expect(again.status).toBeLessThan(300);
    const rerun = ((await again.json()) as { change: { evalRunId: string } }).change;
    const { batch, message } = batchOf({
      type: "change.evaluate",
      changeId,
      runId: rerun.evalRunId,
      ...(opts.message ?? {}),
    } as EvaluationQueueMessage);
    await handleEvaluationQueue(batch, env);
    expect(message.ack).toHaveBeenCalled();
  }

  it("records the last review again for the same commit, base, policy and model, calling no model", async () => {
    const id = await firstRun();
    await againRun(id);

    expect(prompts).toHaveLength(1);
    expect(buildReviewDelta).not.toHaveBeenCalled();
    const rows = await llmRows(id);
    expect(rows).toHaveLength(2);
    const [first, second] = rows;
    expect(second?.passed).toBe(first?.passed);
    expect(second?.score).toBe(first?.score);
    expect(second?.issues).toEqual(first?.issues);
    expect(second?.review).toEqual(first?.review);
    expect(second?.reason).toContain(
      "Reused from the last AI review: same commit, base, policy, model, title and description.",
    );
    // Nothing spent: the reused row carries no tokens or dollars.
    expect(second?.llmTokens).toBeUndefined();
    expect(second?.usdMicros).toBeUndefined();
    // The first review recorded what it ran under.
    expect(first?.review?.policyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first?.review?.model).toBe("@cf/meta/llama-4-scout-17b-16e-instruct");
    expect(first?.review?.baseSha).toBe("base-sha");
    expect(first?.review?.intentHash).toMatch(/^[0-9a-f]{64}$/);
    const change = await getChange(db, logger, id);
    expect(change.success && change.data.status).toBe("needs_changes");
  });

  it("reviews again after the description was edited, reading the new words (SI-225)", async () => {
    const id = await firstRun();
    const edited = await updateChangeText(db, logger, id, {
      description: "The array index is checked by the caller.",
    });
    expect(edited.success).toBe(true);
    await againRun(id);

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("The array index is checked by the caller.");
    const rows = await llmRows(id);
    expect(rows.at(-1)?.reason).not.toContain("Reused");
    expect(rows.at(-1)?.review?.intentHash).not.toBe(rows[0]?.review?.intentHash);
  });

  it("reuses the review again once the edited description has been reviewed", async () => {
    const id = await firstRun();
    await updateChangeText(db, logger, id, { title: "Index the list safely" });
    await againRun(id);
    await againRun(id);

    expect(prompts).toHaveLength(2);
    expect((await llmRows(id)).at(-1)?.reason).toContain("Reused from the last AI review");
  });

  it("reviews again under a different policy", async () => {
    const id = await firstRun();
    vi.mocked(loadPolicy).mockResolvedValue({
      evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }],
      review: { instructions: "Check every array index." },
    });
    await againRun(id);

    expect(prompts).toHaveLength(2);
    const rows = await llmRows(id);
    expect(rows.at(-1)?.reason).not.toContain("Reused");
    expect(rows.at(-1)?.review?.policyHash).not.toBe(rows[0]?.review?.policyHash);
  });

  it("reviews again with a different model", async () => {
    const id = await firstRun();
    vi.mocked(loadPolicy).mockResolvedValue({
      evaluators: [{ type: "llm", model: "@cf/openai/gpt-oss-120b" }],
    });
    await againRun(id);

    expect(prompts).toHaveLength(2);
    const rows = await llmRows(id);
    expect(rows.at(-1)?.reason).not.toContain("Reused");
    expect(rows.at(-1)?.review?.model).toBe("@cf/openai/gpt-oss-120b");
  });

  it("reviews again when main moved under the same commit", async () => {
    const id = await firstRun();
    // The tip is the same, but the merge base moved, so the diff can differ.
    vi.mocked(getDiffBetweenRepos).mockResolvedValue(diffAt(TIP_1, FULL_1, "base-sha-2"));
    vi.mocked(buildReviewDelta).mockResolvedValue({ kind: "full", why: "test" });
    await againRun(id);

    expect(prompts).toHaveLength(2);
    const rows = await llmRows(id);
    expect(rows.at(-1)?.reason).not.toContain("Reused");
    expect(rows.at(-1)?.review?.baseSha).toBe("base-sha-2");
  });

  it("reviews a new commit", async () => {
    const id = await firstRun();
    vi.mocked(getDiffBetweenRepos).mockResolvedValue(diffAt(TIP_2, FULL_2));
    vi.mocked(buildReviewDelta).mockResolvedValue({ kind: "full", why: "test" });
    await againRun(id);

    expect(prompts).toHaveLength(2);
    const rows = await llmRows(id);
    expect(rows.at(-1)?.reason).not.toContain("Reused");
    expect(rows.at(-1)?.review?.toSha).toBe(TIP_2);
  });

  it("never reuses a review that did not finish", async () => {
    // The first review's model call fails, so it is recorded as cut short.
    vi.mocked(env.AI?.run as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("upstream timed out"),
    );
    const id = await firstRun();
    answers.length = 0;
    const firstRows = await llmRows(id);
    expect(firstRows[0]?.outcome?.kind).toBe("incomplete");
    await againRun(id);

    expect(prompts).toHaveLength(1);
    const rows = await llmRows(id);
    expect(rows.at(-1)?.reason).not.toContain("Reused");
    expect(rows.at(-1)?.llmTokens).toBeGreaterThan(0);
  });

  it("reviews again when asked to (rereview)", async () => {
    const id = await firstRun();
    await againRun(id, { query: "?rereview=true", message: { rereview: true } });

    expect(prompts).toHaveLength(2);
    // The route passed the request on to the queue.
    const send = vi.mocked(env.EVALUATION_QUEUE?.send as unknown as (m: unknown) => Promise<void>);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ rereview: true }));
    const rows = await llmRows(id);
    expect(rows.at(-1)?.reason).not.toContain("Reused");
  });

  it("starts no reviewer job when it reuses the review (SI-33)", async () => {
    env.ASYNC_REVIEW = "all";
    const drain = async () => {
      const send = vi.mocked(
        env.EVALUATION_QUEUE?.send as unknown as (m: unknown) => Promise<void>,
      );
      const sent = send.mock.calls.map(([message]) => message as { type: string });
      send.mockClear();
      for (const message of sent.filter((m) => m.type === "review.run")) {
        const { batch } = batchOf(message as unknown as EvaluationQueueMessage);
        await handleEvaluationQueue(batch, env);
      }
    };
    const id = await firstRun();
    await drain();
    expect(prompts).toHaveLength(1);

    await againRun(id);
    await drain();

    expect(prompts).toHaveLength(1);
    const jobs = await db
      .prepare("SELECT COUNT(*) AS n FROM reviewer_jobs WHERE change_id = ?")
      .bind(id)
      .first<{ n: number }>();
    expect(jobs?.n).toBe(1);
    const rows = await llmRows(id);
    expect(rows.at(-1)?.reason).toContain("Reused from the last AI review");
    expect(rows.at(-1)?.review?.policyHash).toBe(rows[0]?.review?.policyHash);
    const change = await getChange(db, logger, id);
    expect(change.success && change.data.status).toBe("needs_changes");
  });
});
