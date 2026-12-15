/**
 * Pipeline wiring: POST /api/changes/:id/evaluate reports the verdict to the
 * change's linked GitHub PR (comment + "stratum/evaluation" commit status),
 * gated on the project having a GitHub source and the change having a PR,
 * and best-effort — GitHub failures never fail the evaluation.
 *
 * Mocks storage + GitHubClient; runs the real route, change-flow helpers, and
 * src/github/sync.ts.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reportRetry } from "../src/github/report-standing";
import { authMiddleware } from "../src/middleware/auth";
import { changesRouter } from "../src/routes/changes";
import type { Change, Env } from "../src/types";
import { NotFoundError } from "../src/utils/errors";

// Repo authorization has its own suites (tests/repo-authorization.test.ts);
// here the route's caller is bound to the repo owner and the project is the
// repo's canonical target unless a test says otherwise.
vi.mock("../src/github/repo-authorization", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github/repo-authorization")>()),
  allowlistAdmits: vi.fn(async () => true),
  ensureCanonicalProject: vi.fn(async () => ({ success: true, data: true })),
}));

vi.mock("../src/storage/changes", () => ({
  createChange: vi.fn(),
  getChange: vi.fn(),
  getChangesByIds: vi.fn(),
  listChanges: vi.fn(),
  updateChangeStatus: vi.fn(async () => ({ success: true, data: undefined })),
  recordReevaluation: vi.fn(async () => ({
    success: true,
    data: { applied: true, runs: [], dismissedReviewerIds: [] },
  })),
  markChangeMerged: vi.fn(async () => ({ success: true, data: { transitioned: true } })),
  mergeTransitionOpts: vi.fn(() => ({})),
}));

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    getDiffBetweenRepos: vi.fn(),
    mergeWorkspaceIntoProject: vi.fn(),
    getCommitLog: vi.fn(),
    freshRepoToken: vi.fn(async () => ({ success: true, data: "test-token" })),
    cloneRepo: vi.fn(async () => ({ success: true, data: { fs: {}, dir: "/" } })),
    batchMergeStagedTrees: vi.fn(),
  };
});

vi.mock("../src/storage/repo-snapshot", () => ({
  readRepoSnapshot: vi.fn().mockResolvedValue({ success: true, data: null }),
}));

vi.mock("../src/storage/state", () => ({
  getProject: vi.fn(),
  getWorkspace: vi.fn(),
}));

vi.mock("../src/storage/deletion", () => ({
  isTargetDeleting: vi.fn().mockResolvedValue(false),
}));

vi.mock("../src/evaluation", () => ({
  loadPolicy: vi.fn(),
  diffTouchesProtectedConfig: vi.fn(() => false),
  // biome-ignore lint/complexity/useArrowFunction: Vitest 4 calls a class mock with new, which an arrow function can't take
  DiffEvaluator: vi.fn().mockImplementation(function () {
    return {
      evaluate: vi.fn().mockResolvedValue({
        success: true,
        data: { score: 1, passed: true, reason: "Diff passed all checks." },
      }),
    };
  }),
  WebhookEvaluator: vi.fn(),
  // biome-ignore lint/complexity/useArrowFunction: Vitest 4 calls a class mock with new, which an arrow function can't take
  SecretScanEvaluator: vi.fn().mockImplementation(function () {
    return {
      evaluate: vi.fn().mockResolvedValue({
        success: true,
        data: { score: 1, passed: true, reason: "No secrets detected" },
      }),
    };
  }),
  SandboxEvaluator: vi.fn(),
  LLMEvaluator: vi.fn(),
  // biome-ignore lint/complexity/useArrowFunction: Vitest 4 calls a class mock with new, which an arrow function can't take
  CompositeEvaluator: vi.fn().mockImplementation(function () {
    return {
      aggregate: vi.fn().mockReturnValue({
        score: 1,
        passed: true,
        reason: "All evaluators passed.",
      }),
    };
  }),
}));

// How far the change was last reviewed (SI-36) is read before evaluating; these
// tests script `listEvalRuns` for the report, so that read stays out of them.
vi.mock("../src/services/incremental-review", async (importActual) => {
  const actual = await importActual<typeof import("../src/services/incremental-review")>();
  return { ...actual, loadPriorReview: vi.fn(async () => undefined) };
});

vi.mock("../src/storage/eval-runs", () => ({
  listEvalRuns: vi.fn().mockResolvedValue([]),
  recordEvalRuns: vi.fn(),
}));

vi.mock("../src/queue/events", () => ({
  emitEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../src/storage/users", () => ({
  getUserByToken: vi.fn(),
  getUser: vi.fn(async () => ({ success: false, error: new Error("nf") })),
}));

vi.mock("../src/storage/agents", () => ({
  getAgentByToken: vi.fn(),
  getAgent: vi.fn(),
}));

vi.mock("../src/github/client", () => ({
  GitHubClient: vi.fn(),
}));

import { loadPolicy } from "../src/evaluation";
import { GitHubClient } from "../src/github/client";
import { getAgentByToken } from "../src/storage/agents";
import { getChange, recordReevaluation, updateChangeStatus } from "../src/storage/changes";
import { listEvalRuns, recordEvalRuns } from "../src/storage/eval-runs";
import { getDiffBetweenRepos } from "../src/storage/git-ops";
import { getProject, getWorkspace } from "../src/storage/state";
import { getUserByToken } from "../src/storage/users";

const USER_AUTH = { Authorization: "Bearer stratum_user_testtoken00000000000000000" };

function makeApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", authMiddleware);
  app.route("/api", changesRouter);
  return app;
}

function makeDb() {
  const run = vi.fn().mockResolvedValue({ success: true });
  const bind = vi.fn().mockReturnValue({ run });
  const prepare = vi.fn().mockReturnValue({ bind });
  const batch = vi.fn().mockResolvedValue([]);
  return { db: { prepare, batch } as unknown as D1Database, prepare, bind, run };
}

const githubProject = {
  id: "proj_test123",
  name: "my-project",
  slug: "my-project",
  namespace: "user_test",
  ownerId: "user_test",
  ownerType: "user" as const,
  remote: "https://artifacts.example.com/repos/my-project",
  createdAt: "2026-01-01T00:00:00.000Z",
  sourceUrl: "https://github.com/acme/api",
  sourceProvider: "github" as const,
};

const stratumOnlyProject = {
  ...githubProject,
  sourceUrl: undefined,
  sourceProvider: undefined,
};

const prLinkedChange: Change = {
  id: "chg_abc123",
  project: "my-project",
  projectId: "proj_test123",
  workspace: "fix-bug",
  status: "open",
  createdAt: "2026-01-01T02:00:00.000Z",
  githubOwner: "acme",
  githubRepo: "api",
  githubPrNumber: 42,
  githubPrUrl: "https://github.com/acme/api/pull/42",
  githubHeadSha: "gh-head-sha",
};

const mockWorkspace = {
  name: "fix-bug",
  remote: "https://artifacts.example.com/repos/fix-bug",
  parent: "my-project",
  createdAt: "2026-01-01T01:00:00.000Z",
};

describe("POST /api/changes/:id/evaluate — GitHub verdict reporting", () => {
  let app: ReturnType<typeof makeApp>;
  let db: ReturnType<typeof makeDb>;
  let env: Env;
  let client: {
    postComment: ReturnType<typeof vi.fn>;
    updateComment: ReturnType<typeof vi.fn>;
    setStatus: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    reportRetry.readDelaysMs = [0, 0, 0];
    app = makeApp();
    db = makeDb();
    env = {
      ARTIFACTS: {} as Env["ARTIFACTS"],
      STATE: {} as KVNamespace,
      DB: db.db,
      GITHUB_TOKEN: "instance-token",
    } as Env;

    client = {
      postComment: vi.fn().mockResolvedValue({ success: true, id: 777 }),
      updateComment: vi.fn().mockResolvedValue({ success: true, id: 777 }),
      setStatus: vi.fn().mockResolvedValue({ success: true }),
    };
    // biome-ignore lint/complexity/useArrowFunction: Vitest 4 calls a class mock with new, which an arrow function can't take
    vi.mocked(GitHubClient).mockImplementation(function () {
      return client as unknown as InstanceType<typeof GitHubClient>;
    });

    vi.mocked(getUserByToken).mockImplementation(async (_db, token) => {
      if (token === "stratum_user_testtoken00000000000000000") {
        return {
          success: true,
          data: {
            id: "user_test",
            email: "test@example.com",
            username: "test",
            tokenHash: "hash",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        };
      }
      return { success: false, error: new NotFoundError("User", token) };
    });
    vi.mocked(getAgentByToken).mockResolvedValue({
      success: false,
      error: new NotFoundError("Agent", "token"),
    });

    vi.mocked(getChange).mockResolvedValue({ success: true, data: prLinkedChange });
    vi.mocked(getProject).mockResolvedValue({ success: true, data: githubProject });
    vi.mocked(getWorkspace).mockResolvedValue({ success: true, data: mockWorkspace });
    vi.mocked(loadPolicy).mockResolvedValue({
      evaluators: [{ type: "diff" }],
      requireAll: true,
      minScore: 0.7,
    });
    vi.mocked(getDiffBetweenRepos).mockResolvedValue({
      success: true,
      data: {
        diff: "diff --git a/x b/x",
        workspaceOid: "ws-oid",
        workspaceTreeOid: "ws-tree-oid",
        workspaceSha: "ws-sha",
        baseOid: "base_sha_from_diff_clone",
        mergeBaseOid: "base_sha_from_diff_clone",
        behindBy: 0,
        commits: [],
      },
    });
    vi.mocked(recordEvalRuns).mockResolvedValue({ success: true, data: [] });
    vi.mocked(updateChangeStatus).mockResolvedValue({ success: true, data: undefined });
  });

  function evaluate(executionCtx?: ExecutionContext) {
    return app.fetch(
      new Request("http://localhost/api/changes/chg_abc123/evaluate", {
        method: "POST",
        headers: USER_AUTH,
      }),
      env,
      executionCtx,
    );
  }

  it("posts the verdict comment and commit status for a GitHub-linked change", async () => {
    const res = await evaluate();
    expect(res.status).toBe(200);

    expect(GitHubClient).toHaveBeenCalledWith("instance-token", expect.anything());
    expect(client.postComment).toHaveBeenCalledWith({
      owner: "acme",
      repo: "api",
      issue_number: 42,
      body: expect.stringContaining("Stratum Evaluation Results"),
    });
    expect(client.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "api",
        sha: "gh-head-sha",
        state: "success",
        context: "stratum/evaluation",
      }),
    );
    // The new comment id is stored for upsert on the next evaluation.
    expect(db.prepare).toHaveBeenCalledWith(
      "UPDATE changes SET github_comment_id = ? WHERE id = ?",
    );
    expect(db.bind).toHaveBeenCalledWith(777, "chg_abc123");
  });

  it("edits the stored comment on re-evaluation instead of posting a new one", async () => {
    vi.mocked(getChange).mockResolvedValue({
      success: true,
      data: { ...prLinkedChange, githubCommentId: 777 },
    });

    const res = await evaluate();
    expect(res.status).toBe(200);
    expect(client.updateComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 777 }));
    expect(client.postComment).not.toHaveBeenCalled();
  });

  it("does not touch GitHub for a pure-Stratum project", async () => {
    vi.mocked(getProject).mockResolvedValue({ success: true, data: stratumOnlyProject });

    const res = await evaluate();
    expect(res.status).toBe(200);
    expect(GitHubClient).not.toHaveBeenCalled();
    expect(client.postComment).not.toHaveBeenCalled();
    expect(client.setStatus).not.toHaveBeenCalled();
  });

  it("reports to a pull request linked while the evaluation ran (issue #5)", async () => {
    // Read at entry: no PR yet. Re-read after the verdict is recorded: linked.
    vi.mocked(getChange)
      .mockResolvedValueOnce({
        success: true,
        data: {
          ...prLinkedChange,
          githubPrNumber: undefined,
          githubPrUrl: undefined,
          githubOwner: undefined,
          githubRepo: undefined,
          githubHeadSha: undefined,
        },
      })
      .mockResolvedValue({ success: true, data: prLinkedChange });

    const res = await evaluate();
    expect(res.status).toBe(200);
    expect(client.postComment).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "acme", repo: "api", issue_number: 42 }),
    );
    expect(client.setStatus).toHaveBeenCalled();
  });

  it("does not report its verdict once a later evaluation has committed (same revision too)", async () => {
    // Read at entry as linked. By the time this run reports, another run has
    // recorded its own verdict: the row is that run's, even on this revision.
    vi.mocked(getChange)
      .mockResolvedValueOnce({ success: true, data: prLinkedChange })
      .mockResolvedValue({
        success: true,
        data: { ...prLinkedChange, evaluatedSha: "ws-oid", evalRunId: "erun_later" },
      });

    const res = await evaluate();
    expect(res.status).toBe(200);
    expect(client.postComment).not.toHaveBeenCalled();
    expect(client.updateComment).not.toHaveBeenCalled();
    expect(client.setStatus).not.toHaveBeenCalled();
  });

  it("reports when the committed row is this evaluation's", async () => {
    let recordedRunId: string | undefined;
    vi.mocked(recordReevaluation).mockImplementation(async (_db, _logger, args) => {
      recordedRunId = args.run?.id;
      return { success: true, data: { applied: true, runs: [], dismissedReviewerIds: [] } };
    });
    vi.mocked(getChange)
      .mockResolvedValueOnce({ success: true, data: prLinkedChange })
      .mockImplementation(async () => ({
        success: true,
        data: {
          ...prLinkedChange,
          evaluatedSha: "ws-oid",
          ...(recordedRunId !== undefined ? { evalRunId: recordedRunId } : {}),
        },
      }));

    const res = await evaluate();
    expect(res.status).toBe(200);
    expect(recordedRunId).toMatch(/\S/);
    expect(client.postComment).toHaveBeenCalled();
  });

  it("re-posts the newer verdict when a later run records while this one reports", async () => {
    // Interleaving: this run reads its own row and starts posting; meanwhile a
    // later run records its verdict and reads the row as still this run's.
    // The last post must be the later verdict, not this one.
    let recordedRunId: string | undefined;
    vi.mocked(recordReevaluation).mockImplementation(async (_db, _logger, args) => {
      recordedRunId = args.run?.id;
      return { success: true, data: { applied: true, runs: [], dismissedReviewerIds: [] } };
    });
    vi.mocked(listEvalRuns).mockResolvedValueOnce({
      success: true,
      data: [
        {
          id: "run_1",
          changeId: "chg_abc123",
          evaluatorType: "diff",
          score: 0.1,
          passed: false,
          reason: "later verdict",
          ranAt: "2026-12-05T10:00:05.000Z",
          roundId: "2026-12-05T10:00:05.000Z#erun_zlater",
        },
        {
          // Another run's round that sorts later (clock skew between
          // isolates): its results must not be paired with the standing one.
          id: "run_2",
          changeId: "chg_abc123",
          evaluatorType: "diff",
          score: 1,
          passed: true,
          reason: "another run's results",
          ranAt: "2026-12-05T10:00:09.000Z",
          roundId: "2026-12-05T10:00:09.000Z#erun_other",
        },
      ],
    } as unknown as Awaited<ReturnType<typeof listEvalRuns>>);
    vi.mocked(getChange)
      .mockResolvedValueOnce({ success: true, data: prLinkedChange })
      .mockImplementation(async () => ({
        success: true,
        data:
          client.postComment.mock.calls.length === 0
            ? {
                ...prLinkedChange,
                evaluatedSha: "ws-oid",
                ...(recordedRunId !== undefined ? { evalRunId: recordedRunId } : {}),
              }
            : {
                ...prLinkedChange,
                evaluatedSha: "ws-oid",
                evalRunId: "erun_zlater",
                evalScore: 0.1,
                evalPassed: false,
              },
      }));

    const res = await evaluate();
    expect(res.status).toBe(200);
    // Two posts, this run's and then the later verdict, which is the last word.
    expect(client.postComment).toHaveBeenCalledTimes(2);
    expect(client.postComment.mock.calls[0]?.[0]?.body).not.toContain("later verdict");
    expect(client.postComment.mock.calls[1]?.[0]?.body).toContain("later verdict");
    expect(client.postComment.mock.calls[1]?.[0]?.body).not.toContain("another run's results");
  });

  /** A stored round of run `runId`, with `reason` as its only result. */
  function storedRound(runId: string, reason: string) {
    return {
      id: `evl_${runId}`,
      changeId: "chg_abc123",
      evaluatorType: "diff",
      score: 0.2,
      passed: false,
      reason,
      ranAt: "2026-12-05T10:00:05.000Z",
      roundId: `2026-12-05T10:00:05.000Z#${runId}`,
    };
  }

  /** The row once run `runId`'s verdict stands. */
  function rowOf(runId: string): Change {
    return {
      ...prLinkedChange,
      evaluatedSha: "ws-oid",
      evalRunId: runId,
      evalScore: 0.2,
      evalPassed: false,
    };
  }

  it("corrects a stale post even when the first read back fails", async () => {
    let recordedRunId: string | undefined;
    vi.mocked(recordReevaluation).mockImplementation(async (_db, _logger, args) => {
      recordedRunId = args.run?.id;
      return { success: true, data: { applied: true, runs: [], dismissedReviewerIds: [] } };
    });
    vi.mocked(listEvalRuns).mockResolvedValue({
      success: true,
      data: [storedRound("erun_later", "later verdict")],
    } as unknown as Awaited<ReturnType<typeof listEvalRuns>>);
    // Entry; this run's own row before it posts; then, after its post, one
    // failed read, and the later run's row.
    vi.mocked(getChange)
      .mockResolvedValueOnce({ success: true, data: prLinkedChange })
      .mockImplementationOnce(async () => ({
        success: true,
        data: { ...prLinkedChange, evaluatedSha: "ws-oid", evalRunId: recordedRunId ?? "" },
      }))
      .mockResolvedValueOnce({ success: false, error: new NotFoundError("Change", "x") })
      .mockResolvedValue({ success: true, data: rowOf("erun_later") });

    const res = await evaluate();
    expect(res.status).toBe(200);
    expect(client.postComment).toHaveBeenCalledTimes(2);
    expect(client.postComment.mock.calls[1]?.[0]?.body).toContain("later verdict");
  });

  it("keeps following however many verdicts land, and reads back after the last post", async () => {
    let recordedRunId: string | undefined;
    vi.mocked(recordReevaluation).mockImplementation(async (_db, _logger, args) => {
      recordedRunId = args.run?.id;
      return { success: true, data: { applied: true, runs: [], dismissedReviewerIds: [] } };
    });
    // Each post is overtaken by one more run's verdict, a dozen times over.
    const later = Array.from({ length: 12 }, (_, i) => `erun_l${String(i + 1).padStart(2, "0")}`);
    vi.mocked(listEvalRuns).mockResolvedValue({
      success: true,
      data: later.map((runId) => storedRound(runId, `verdict of ${runId}`)),
    } as unknown as Awaited<ReturnType<typeof listEvalRuns>>);
    vi.mocked(getChange)
      .mockResolvedValueOnce({ success: true, data: prLinkedChange })
      .mockImplementation(async () => {
        const posts = client.postComment.mock.calls.length;
        if (posts === 0) {
          return {
            success: true,
            data: { ...prLinkedChange, evaluatedSha: "ws-oid", evalRunId: recordedRunId ?? "" },
          };
        }
        const runId = later[Math.min(posts, later.length) - 1] ?? "";
        return { success: true, data: rowOf(runId) };
      });

    const res = await evaluate();
    expect(res.status).toBe(200);
    expect(client.postComment).toHaveBeenCalledTimes(1 + later.length);
    expect(client.postComment.mock.calls.at(-1)?.[0]?.body).toContain("verdict of erun_l12");
    // The last post was read back: one read per post, plus the entry read and
    // the final read that found nothing newer.
    expect(vi.mocked(getChange).mock.calls.length).toBe(1 + later.length + 2);
  });

  it("posts no results for a standing verdict whose round it cannot identify", async () => {
    let recordedRunId: string | undefined;
    vi.mocked(recordReevaluation).mockImplementation(async (_db, _logger, args) => {
      recordedRunId = args.run?.id;
      return { success: true, data: { applied: true, runs: [], dismissedReviewerIds: [] } };
    });
    // Only a round from before rounds carried their run: it may be any run's.
    vi.mocked(listEvalRuns).mockResolvedValue({
      success: true,
      data: [{ ...storedRound("x", "unattributed"), roundId: "2026-12-05T10:00:05.000Z#evr_1" }],
    } as unknown as Awaited<ReturnType<typeof listEvalRuns>>);
    vi.mocked(getChange)
      .mockResolvedValueOnce({ success: true, data: prLinkedChange })
      .mockImplementation(async () => ({
        success: true,
        data:
          client.postComment.mock.calls.length === 0
            ? { ...prLinkedChange, evaluatedSha: "ws-oid", evalRunId: recordedRunId ?? "" }
            : rowOf("erun_later"),
      }));

    const res = await evaluate();
    expect(res.status).toBe(200);
    expect(client.postComment).toHaveBeenCalledTimes(1);
    expect(client.postComment.mock.calls[0]?.[0]?.body).not.toContain("unattributed");
  });

  it("posts nothing when the change cannot be read back after recording", async () => {
    vi.mocked(getChange)
      .mockResolvedValueOnce({ success: true, data: prLinkedChange })
      .mockResolvedValue({ success: false, error: new NotFoundError("Change", "chg_abc123") });

    await evaluate();
    expect(client.postComment).not.toHaveBeenCalled();
    expect(client.updateComment).not.toHaveBeenCalled();
    expect(client.setStatus).not.toHaveBeenCalled();
  });

  it("does not touch GitHub when the change has no linked PR", async () => {
    vi.mocked(getChange).mockResolvedValue({
      success: true,
      data: {
        ...prLinkedChange,
        githubPrNumber: undefined,
        githubPrUrl: undefined,
        githubOwner: undefined,
        githubRepo: undefined,
        githubHeadSha: undefined,
      },
    });

    const res = await evaluate();
    expect(res.status).toBe(200);
    expect(client.postComment).not.toHaveBeenCalled();
    expect(client.setStatus).not.toHaveBeenCalled();
  });

  it("still succeeds when GitHub returns errors (best-effort reporting)", async () => {
    client.postComment.mockResolvedValue({ success: false, error: "GitHub API error: 500" });
    client.setStatus.mockResolvedValue({ success: false, error: "GitHub API error: 500" });

    const res = await evaluate();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { eval: { passed: boolean } };
    expect(body.eval.passed).toBe(true);
  });

  it("still succeeds when the GitHub client throws", async () => {
    client.postComment.mockRejectedValue(new Error("network down"));

    const res = await evaluate();
    expect(res.status).toBe(200);
  });

  it("schedules the GitHub report via waitUntil instead of blocking the response", async () => {
    const scheduled: Promise<unknown>[] = [];
    const executionCtx = {
      waitUntil: vi.fn((p: Promise<unknown>) => scheduled.push(p)),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    const res = await evaluate(executionCtx);
    expect(res.status).toBe(200);

    // The response resolves without awaiting the report — its promise is
    // handed to waitUntil instead of being awaited on the request path.
    expect(executionCtx.waitUntil).toHaveBeenCalledTimes(1);
    expect(scheduled).toHaveLength(1);

    await Promise.all(scheduled);
    expect(client.postComment).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "acme", repo: "api", issue_number: 42 }),
    );
    expect(client.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "acme", repo: "api", sha: "gh-head-sha" }),
    );
  });
});
