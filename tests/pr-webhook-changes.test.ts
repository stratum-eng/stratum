import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../src/utils/errors";
import { createLogger } from "../src/utils/logger";

const logger = createLogger({ component: "test" });

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// These suites run against a stub database with no `push_mirrors` table. The
// layer-mode guards refuse when a project's mirror state cannot be read (#417),
// so the lookup is answered here: none of these projects has a mirror.
vi.mock("../src/storage/push-mirrors", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/push-mirrors")>()),
  pushMirrorMode: vi.fn(async () => "layer" as const),
}));

// The merge or rejection a closed pull request announces (SI-283).
vi.mock("../src/queue/events", () => ({ nudgeEvent: vi.fn(async () => {}) }));

vi.mock("../src/storage/github-bridge", () => ({
  getProjectByGitHubRepo: vi.fn(),
}));

vi.mock("../src/storage/changes", () => ({
  getChangeByGitHubBranch: vi.fn(),
  createChange: vi.fn(),
  updateChangeStatus: vi.fn().mockResolvedValue({ success: true, data: undefined }),
  recordGithubPrLink: vi.fn().mockResolvedValue({ success: true, data: undefined }),
  closeChangeForPullRequest: vi
    .fn()
    .mockResolvedValue({ success: true, data: { transitioned: true, eventId: "evt_closed" } }),
  mergeTransitionOpts: (
    change: { evalScore?: number; evalPassed?: boolean; evalReason?: string },
    mergedAt: string,
  ) => ({
    ...(change?.evalScore !== undefined ? { evalScore: change.evalScore } : {}),
    ...(change?.evalPassed !== undefined ? { evalPassed: change.evalPassed } : {}),
    ...(change?.evalReason !== undefined ? { evalReason: change.evalReason } : {}),
    mergedAt,
  }),
}));

vi.mock("../src/storage/change-reviews", () => ({
  applyExternalChangesRequested: vi.fn().mockResolvedValue({ success: true, data: "evaluating" }),
}));

vi.mock("../src/storage/state", () => ({
  getWorkspace: vi.fn(),
}));

import { handlePullRequest, handlePullRequestReview } from "../src/github/webhooks";
import { nudgeEvent } from "../src/queue/events";
import { applyExternalChangesRequested } from "../src/storage/change-reviews";
import {
  closeChangeForPullRequest,
  createChange,
  getChangeByGitHubBranch,
  recordGithubPrLink,
  updateChangeStatus,
} from "../src/storage/changes";
import { getProjectByGitHubRepo } from "../src/storage/github-bridge";
import { getWorkspace } from "../src/storage/state";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const PROJECT = {
  id: "proj-1",
  name: "my-repo",
  namespace: "@owner",
  slug: "my-repo",
  ownerId: "user-1",
  ownerType: "user" as const,
  remote: "https://artifacts.example.com/repo",
  token: "token123",
  sourceUrl: "https://github.com/owner/repo",
  sourceDefaultBranch: "main",
  createdAt: new Date().toISOString(),
};

const CHANGE = {
  id: "chg-abc123",
  project: "proj-1",
  workspace: "ws-1234",
  status: "open" as const,
  githubBranch: "ws-1234",
  createdAt: new Date().toISOString(),
};

import type { Env } from "../src/types";

function makeEnv(): Env {
  return {
    DB: {} as D1Database,
    STATE: {} as KVNamespace,
    ARTIFACTS: {} as Env["ARTIFACTS"],
  } as unknown as Env;
}

// ---------------------------------------------------------------------------
// getChangeByGitHubBranch unit tests (real implementation, separate D1 mock)
// ---------------------------------------------------------------------------

describe("getChangeByGitHubBranch (real implementation)", () => {
  it("returns the Change when found", async () => {
    const { getChangeByGitHubBranch: realFn } =
      await vi.importActual<typeof import("../src/storage/changes")>("../src/storage/changes");

    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn().mockReturnThis(),
        first: vi.fn().mockResolvedValue({
          id: "chg-1",
          project: "proj-1",
          workspace: "ws-1",
          status: "open",
          agent_id: null,
          eval_score: null,
          eval_passed: null,
          eval_reason: null,
          created_at: new Date().toISOString(),
          merged_at: null,
          github_owner: "owner",
          github_repo: "repo",
          github_branch: "ws-1",
          github_pr_number: null,
          github_pr_url: null,
          github_pr_state: null,
          github_head_sha: null,
          github_comment_id: null,
          promoted_at: null,
          promoted_by: null,
        }),
      })),
    } as unknown as D1Database;

    const result = await realFn(db, logger, { id: "proj-1", displayName: "@o/p" }, "ws-1");
    expect(result).not.toBeNull();
    expect(result?.id).toBe("chg-1");
    expect(result?.githubBranch).toBe("ws-1");
  });

  it("returns null when no row found", async () => {
    const { getChangeByGitHubBranch: realFn } =
      await vi.importActual<typeof import("../src/storage/changes")>("../src/storage/changes");

    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn().mockReturnThis(),
        first: vi.fn().mockResolvedValue(null),
      })),
    } as unknown as D1Database;

    const result = await realFn(
      db,
      logger,
      { id: "proj-1", displayName: "@o/p" },
      "nonexistent-branch",
    );
    expect(result).toBeNull();
  });

  it("returns null on D1 error (does not throw)", async () => {
    const { getChangeByGitHubBranch: realFn } =
      await vi.importActual<typeof import("../src/storage/changes")>("../src/storage/changes");

    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn().mockReturnThis(),
        first: vi.fn().mockRejectedValue(new Error("D1 error")),
      })),
    } as unknown as D1Database;

    const result = await realFn(db, logger, { id: "proj-1", displayName: "@o/p" }, "some-branch");
    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// handlePullRequest tests
// ---------------------------------------------------------------------------

describe("handlePullRequest", () => {
  beforeEach(() => {
    vi.mocked(getProjectByGitHubRepo).mockResolvedValue({
      success: true,
      data: PROJECT,
    } as Awaited<ReturnType<typeof getProjectByGitHubRepo>>);
    vi.mocked(updateChangeStatus).mockResolvedValue({ success: true, data: undefined });
    vi.clearAllMocks();
    vi.mocked(getProjectByGitHubRepo).mockResolvedValue({
      success: true,
      data: PROJECT,
    } as Awaited<ReturnType<typeof getProjectByGitHubRepo>>);
    vi.mocked(updateChangeStatus).mockResolvedValue({ success: true, data: undefined });
  });

  function makePRPayload(action: string, headRef: string, merged = false, sha = "abc1234") {
    return {
      action,
      number: 42,
      pull_request: {
        title: "Test PR",
        body: "",
        state: action === "closed" ? "closed" : "open",
        merged,
        html_url: "https://github.com/owner/repo/pull/42",
        head: { ref: headRef, sha },
        base: { ref: "main" },
        user: { login: "author" },
      },
      repository: { owner: { login: "owner" }, name: "repo" },
    };
  }

  it("records a pull request marked ready, or put back in draft, on GitHub", async () => {
    vi.mocked(getChangeByGitHubBranch).mockResolvedValue(
      CHANGE as Awaited<ReturnType<typeof getChangeByGitHubBranch>>,
    );
    const env = makeEnv();

    await handlePullRequest(env, makePRPayload("ready_for_review", "ws-1234"), logger);
    expect(recordGithubPrLink).toHaveBeenLastCalledWith(env.DB, logger, CHANGE.id, {
      githubPrDraft: false,
    });

    await handlePullRequest(env, makePRPayload("converted_to_draft", "ws-1234"), logger);
    expect(recordGithubPrLink).toHaveBeenLastCalledWith(env.DB, logger, CHANGE.id, {
      githubPrDraft: true,
    });
    // Only the flag moves: the change's status is not touched.
    expect(updateChangeStatus).not.toHaveBeenCalled();
  });

  it("opened with matching workspace creates a Change", async () => {
    vi.mocked(getChangeByGitHubBranch).mockResolvedValue(null);
    vi.mocked(getWorkspace).mockResolvedValue({
      success: true,
      data: {
        name: "ws-1234",
        branchName: "ws-1234",
        remote: "r",
        parent: "proj-1",
        createdAt: new Date().toISOString(),
      },
    });
    vi.mocked(createChange).mockResolvedValue({
      success: true,
      data: CHANGE,
    } as Awaited<ReturnType<typeof createChange>>);

    const env = makeEnv();
    await handlePullRequest(env, makePRPayload("opened", "ws-1234"), logger);

    expect(createChange).toHaveBeenCalledWith(env.DB, logger, {
      project: PROJECT.id,
      projectId: PROJECT.id,
      workspace: "ws-1234",
    });
    expect(updateChangeStatus).toHaveBeenCalled();
  });

  it("routes through the event's GitHub App installation, and drops events with no authorized project", async () => {
    const env = makeEnv();
    await handlePullRequest(
      env,
      { ...makePRPayload("closed", "ws-1234", true), installation: { id: 777 } },
      logger,
    );
    expect(getProjectByGitHubRepo).toHaveBeenCalledWith(env, "owner", "repo", 777, logger);

    vi.mocked(getProjectByGitHubRepo).mockResolvedValueOnce({
      success: false,
      error: new Error("not found"),
    } as unknown as Awaited<ReturnType<typeof getProjectByGitHubRepo>>);
    vi.mocked(closeChangeForPullRequest).mockClear();
    await handlePullRequest(env, makePRPayload("closed", "ws-1234", true), logger);
    expect(getProjectByGitHubRepo).toHaveBeenLastCalledWith(
      env,
      "owner",
      "repo",
      undefined,
      logger,
    );
    expect(closeChangeForPullRequest).not.toHaveBeenCalled();
  });

  // SA-2: the merge gate excludes the change author's own approval, which only
  // works if an author was recorded. The webhook payload names the GitHub PR
  // author, who need not be a Stratum user — but the workspace the PR tracks
  // was created in Stratum, and its owner is the same "user, or an agent's
  // owner" principal the API path records. Without this, every webhook-created
  // change carries a NULL author and its creator can self-approve it.
  it("opened records the workspace owner as the change author", async () => {
    vi.mocked(getChangeByGitHubBranch).mockResolvedValue(null);
    vi.mocked(getWorkspace).mockResolvedValue({
      success: true,
      data: {
        name: "ws-1234",
        branchName: "ws-1234",
        remote: "r",
        parent: "proj-1",
        createdAt: new Date().toISOString(),
        createdByUserId: "user_author",
      },
    });
    vi.mocked(createChange).mockResolvedValue({
      success: true,
      data: CHANGE,
    } as Awaited<ReturnType<typeof createChange>>);

    const env = makeEnv();
    await handlePullRequest(env, makePRPayload("opened", "ws-1234"), logger);

    expect(createChange).toHaveBeenCalledWith(env.DB, logger, {
      project: PROJECT.id,
      projectId: PROJECT.id,
      workspace: "ws-1234",
      createdByUserId: "user_author",
    });
  });

  it("opened with NO matching workspace skips silently (no phantom records)", async () => {
    vi.mocked(getChangeByGitHubBranch).mockResolvedValue(null);
    vi.mocked(getWorkspace).mockResolvedValue({
      success: false,
      error: { message: "not found", code: "NOT_FOUND", statusCode: 404 },
    } as Awaited<ReturnType<typeof getWorkspace>>);

    const env = makeEnv();
    await handlePullRequest(env, makePRPayload("opened", "external-branch"), logger);

    expect(createChange).not.toHaveBeenCalled();
  });

  it("opened with existing Change is idempotent (updates SHA, does not create)", async () => {
    vi.mocked(getChangeByGitHubBranch).mockResolvedValue(CHANGE);

    const env = makeEnv();
    await handlePullRequest(env, makePRPayload("opened", "ws-1234"), logger);

    expect(createChange).not.toHaveBeenCalled();
    // Link-only: re-writing the status would be held back by a pending run.
    expect(updateChangeStatus).not.toHaveBeenCalled();
    expect(recordGithubPrLink).toHaveBeenCalledWith(
      env.DB,
      logger,
      CHANGE.id,
      expect.objectContaining({ githubHeadSha: "abc1234" }),
    );
  });

  it("closed+merged marks the change merged, at GitHub's merge time", async () => {
    vi.mocked(getChangeByGitHubBranch).mockResolvedValue(CHANGE);

    const env = makeEnv();
    const payload = makePRPayload("closed", "ws-1234", true);
    await handlePullRequest(
      env,
      {
        ...payload,
        pull_request: { ...payload.pull_request, merged_at: "2026-12-05T18:56:27Z" },
      },
      logger,
    );

    expect(closeChangeForPullRequest).toHaveBeenCalledWith(
      env.DB,
      logger,
      CHANGE.id,
      { merged: true, mergedAt: "2026-12-05T18:56:27Z" },
      expect.objectContaining({ type: "change.merged" }),
    );
    // The closed state went in the same write as the merge (SI-49).
    expect(recordGithubPrLink).not.toHaveBeenCalledWith(env.DB, logger, CHANGE.id, {
      githubPrState: "closed",
    });
    expect(updateChangeStatus).not.toHaveBeenCalled();
  });

  it("closed+not merged rejects the change through the guarded write", async () => {
    vi.mocked(getChangeByGitHubBranch).mockResolvedValue(CHANGE);

    const env = makeEnv();
    await handlePullRequest(env, makePRPayload("closed", "ws-1234", false), logger);

    expect(closeChangeForPullRequest).toHaveBeenCalledTimes(1);
    expect(closeChangeForPullRequest).toHaveBeenCalledWith(
      env.DB,
      logger,
      CHANGE.id,
      { merged: false },
      expect.objectContaining({ type: "change.rejected" }),
    );
  });

  it("announces a merge on GitHub once, as change.merged with GitHub's merge commit (SI-283)", async () => {
    vi.mocked(getChangeByGitHubBranch).mockResolvedValue(CHANGE);
    const env = makeEnv();
    const payload = makePRPayload("closed", "ws-1234", true);
    const merged = {
      ...payload,
      pull_request: {
        ...payload.pull_request,
        merged_at: "2026-12-05T18:56:27Z",
        merge_commit_sha: "f".repeat(40),
        merged_by: { login: "octocat" },
      },
    };

    await handlePullRequest(env, merged, logger);
    expect(closeChangeForPullRequest).toHaveBeenCalledWith(
      env.DB,
      logger,
      CHANGE.id,
      { merged: true, mergedAt: "2026-12-05T18:56:27Z" },
      {
        type: "change.merged",
        project: CHANGE.project,
        // The fixture change has no project id: the project's own fills in.
        projectId: PROJECT.id,
        payload: {
          changeId: CHANGE.id,
          commit: "f".repeat(40),
          via: "github",
          githubMergedBy: "octocat",
        },
      },
    );
    expect(nudgeEvent).toHaveBeenCalledTimes(1);
    expect(nudgeEvent).toHaveBeenCalledWith(null, "evt_closed", "change.merged", logger);

    // A replay finds the change already merged and announces nothing more.
    vi.mocked(closeChangeForPullRequest).mockResolvedValueOnce({
      success: true,
      data: { transitioned: false, eventId: "evt_unused" },
    });
    await handlePullRequest(env, merged, logger);
    expect(nudgeEvent).toHaveBeenCalledTimes(1);
  });

  it("announces a pull request closed unmerged once, as change.rejected (SI-283)", async () => {
    vi.mocked(getChangeByGitHubBranch).mockResolvedValue(CHANGE);
    const env = makeEnv();

    await handlePullRequest(env, makePRPayload("closed", "ws-1234", false), logger);
    expect(vi.mocked(closeChangeForPullRequest).mock.calls[0]?.[4]).toEqual({
      type: "change.rejected",
      project: CHANGE.project,
      projectId: PROJECT.id,
      payload: { changeId: CHANGE.id, via: "github" },
    });
    expect(nudgeEvent).toHaveBeenCalledTimes(1);
    expect(nudgeEvent).toHaveBeenCalledWith(null, "evt_closed", "change.rejected", logger);

    vi.mocked(closeChangeForPullRequest).mockResolvedValueOnce({
      success: true,
      data: { transitioned: false, eventId: "evt_unused" },
    });
    await handlePullRequest(env, makePRPayload("closed", "ws-1234", false), logger);
    expect(nudgeEvent).toHaveBeenCalledTimes(1);
  });

  it("looks the change up by the project's id and display name (issue #20)", async () => {
    vi.mocked(getChangeByGitHubBranch).mockResolvedValue(CHANGE);

    const env = makeEnv();
    await handlePullRequest(env, makePRPayload("closed", "ws-1234", true), logger);

    expect(getChangeByGitHubBranch).toHaveBeenCalledWith(
      env.DB,
      logger,
      { id: PROJECT.id, displayName: expect.any(String) },
      "ws-1234",
    );
  });
});

// ---------------------------------------------------------------------------
// handlePullRequestReview tests
// ---------------------------------------------------------------------------

describe("handlePullRequestReview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getProjectByGitHubRepo).mockResolvedValue({
      success: true,
      data: PROJECT,
    } as Awaited<ReturnType<typeof getProjectByGitHubRepo>>);
    vi.mocked(getChangeByGitHubBranch).mockResolvedValue(CHANGE);
    vi.mocked(updateChangeStatus).mockResolvedValue({ success: true, data: undefined });
  });

  function makeReviewPayload(reviewState: string, headRef = "ws-1234") {
    return {
      action: "submitted",
      pull_request: { number: 42, head: { ref: headRef } },
      review: { state: reviewState, user: { login: "reviewer" } },
      repository: { owner: { login: "owner" }, name: "repo" },
    };
  }

  it("approved does NOT promote the Change (approval is human-only in Stratum)", async () => {
    const env = makeEnv();
    await handlePullRequestReview(env, makeReviewPayload("approved"), logger);

    // A GitHub approval must never move a Change into a mergeable state (SA-4).
    expect(updateChangeStatus).not.toHaveBeenCalled();
  });

  it("changes_requested updates Change status to needs_changes", async () => {
    const env = makeEnv();
    await handlePullRequestReview(env, makeReviewPayload("changes_requested"), logger);

    expect(updateChangeStatus).toHaveBeenCalledWith(env.DB, logger, CHANGE.id, "needs_changes");
  });

  it("changes_requested during a pending evaluation is held for the run, not dropped", async () => {
    const env = makeEnv();
    vi.mocked(updateChangeStatus).mockResolvedValueOnce({
      success: false,
      error: new AppError("Evaluation pending", "EVALUATION_PENDING", 409),
    });
    await handlePullRequestReview(env, makeReviewPayload("changes_requested"), logger);

    expect(applyExternalChangesRequested).toHaveBeenCalledWith(env.DB, logger, CHANGE.id);
  });

  it("changes_requested that cannot be held surfaces as a failure, not a handled delivery", async () => {
    const env = makeEnv();
    vi.mocked(updateChangeStatus).mockResolvedValueOnce({
      success: false,
      error: new AppError("Evaluation pending", "EVALUATION_PENDING", 409),
    });
    vi.mocked(applyExternalChangesRequested).mockResolvedValueOnce({
      success: false,
      error: new AppError("D1 down", "DATABASE_ERROR", 500),
    });

    await expect(
      handlePullRequestReview(env, makeReviewPayload("changes_requested"), logger),
    ).rejects.toThrow("D1 down");
  });

  it("changes_requested applied directly does not take the held path", async () => {
    const env = makeEnv();
    await handlePullRequestReview(env, makeReviewPayload("changes_requested"), logger);

    expect(applyExternalChangesRequested).not.toHaveBeenCalled();
  });

  it("dismissed makes no status change", async () => {
    const env = makeEnv();
    await handlePullRequestReview(env, makeReviewPayload("dismissed"), logger);

    expect(updateChangeStatus).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// PR-number match (SI-67): the change is found by branch name, so an event from
// another pull request on the same branch must not act on it.
// ---------------------------------------------------------------------------

describe("pull request events for another PR on the change's branch", () => {
  const PROMOTED = { ...CHANGE, githubPrNumber: 42 };
  const OTHER_PR = 7;

  function spyLogger() {
    const debug = vi.fn();
    return {
      log: { ...logger, debug } as typeof logger,
      debug,
    };
  }

  function prPayload(action: string, number: number, merged = false) {
    return {
      action,
      number,
      pull_request: {
        title: "Test PR",
        body: "",
        state: action === "closed" ? "closed" : "open",
        merged,
        merged_at: merged ? "2026-12-05T18:56:27Z" : null,
        html_url: `https://github.com/owner/repo/pull/${number}`,
        head: { ref: "ws-1234", sha: "abc1234" },
        base: { ref: "main" },
        user: { login: "author" },
      },
      repository: { owner: { login: "owner" }, name: "repo" },
    };
  }

  function reviewPayload(number: number) {
    return {
      action: "submitted",
      pull_request: { number, head: { ref: "ws-1234" } },
      review: { state: "changes_requested", user: { login: "reviewer" } },
      repository: { owner: { login: "owner" }, name: "repo" },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getProjectByGitHubRepo).mockResolvedValue({
      success: true,
      data: PROJECT,
    } as Awaited<ReturnType<typeof getProjectByGitHubRepo>>);
    vi.mocked(getChangeByGitHubBranch).mockResolvedValue(PROMOTED);
    vi.mocked(updateChangeStatus).mockResolvedValue({ success: true, data: undefined });
  });

  function expectUntouched() {
    expect(closeChangeForPullRequest).not.toHaveBeenCalled();
    expect(recordGithubPrLink).not.toHaveBeenCalled();
    expect(updateChangeStatus).not.toHaveBeenCalled();
    expect(applyExternalChangesRequested).not.toHaveBeenCalled();
  }

  it.each([
    ["closed as merged", "closed", true],
    ["closed without merging", "closed", false],
    ["converted to draft", "converted_to_draft", false],
    ["marked ready", "ready_for_review", false],
  ] as const)("ignores a %s event from another PR number", async (_label, action, merged) => {
    const { log, debug } = spyLogger();
    await expect(
      handlePullRequest(makeEnv(), prPayload(action, OTHER_PR, merged), log),
    ).resolves.toBeUndefined();

    expectUntouched();
    expect(debug).toHaveBeenCalledWith(
      expect.stringContaining("another pull request"),
      expect.objectContaining({ changeId: CHANGE.id, eventPrNumber: OTHER_PR, changePrNumber: 42 }),
    );
  });

  it("ignores a changes-requested review from another PR number", async () => {
    const { log, debug } = spyLogger();
    await expect(
      handlePullRequestReview(makeEnv(), reviewPayload(OTHER_PR), log),
    ).resolves.toBeUndefined();

    expectUntouched();
    expect(debug).toHaveBeenCalledWith(
      expect.stringContaining("another pull request"),
      expect.objectContaining({ changeId: CHANGE.id, eventPrNumber: OTHER_PR, changePrNumber: 42 }),
    );
  });

  it("still applies each event when the PR number matches", async () => {
    const env = makeEnv();
    await handlePullRequest(env, prPayload("closed", 42, true), logger);
    expect(closeChangeForPullRequest).toHaveBeenLastCalledWith(
      env.DB,
      logger,
      CHANGE.id,
      { merged: true, mergedAt: "2026-12-05T18:56:27Z" },
      expect.objectContaining({ type: "change.merged" }),
    );

    await handlePullRequest(env, prPayload("closed", 42, false), logger);
    expect(closeChangeForPullRequest).toHaveBeenLastCalledWith(
      env.DB,
      logger,
      CHANGE.id,
      { merged: false },
      expect.objectContaining({ type: "change.rejected" }),
    );

    await handlePullRequest(env, prPayload("converted_to_draft", 42), logger);
    expect(recordGithubPrLink).toHaveBeenLastCalledWith(env.DB, logger, CHANGE.id, {
      githubPrDraft: true,
    });

    await handlePullRequestReview(env, reviewPayload(42), logger);
    expect(updateChangeStatus).toHaveBeenCalledWith(env.DB, logger, CHANGE.id, "needs_changes");
  });

  it("still applies each event to a change with no stored PR number", async () => {
    vi.mocked(getChangeByGitHubBranch).mockResolvedValue(CHANGE);
    const env = makeEnv();

    await handlePullRequest(env, prPayload("closed", OTHER_PR, true), logger);
    expect(closeChangeForPullRequest).toHaveBeenLastCalledWith(
      env.DB,
      logger,
      CHANGE.id,
      { merged: true, mergedAt: "2026-12-05T18:56:27Z" },
      expect.objectContaining({ type: "change.merged" }),
    );

    await handlePullRequest(env, prPayload("closed", OTHER_PR, false), logger);
    expect(closeChangeForPullRequest).toHaveBeenLastCalledWith(
      env.DB,
      logger,
      CHANGE.id,
      { merged: false },
      expect.objectContaining({ type: "change.rejected" }),
    );

    await handlePullRequest(env, prPayload("converted_to_draft", OTHER_PR), logger);
    expect(recordGithubPrLink).toHaveBeenLastCalledWith(env.DB, logger, CHANGE.id, {
      githubPrDraft: true,
    });

    await handlePullRequestReview(env, reviewPayload(OTHER_PR), logger);
    expect(updateChangeStatus).toHaveBeenCalledWith(env.DB, logger, CHANGE.id, "needs_changes");
  });

  it.each(["opened", "synchronize"])(
    "ignores %s from another PR number, so it can't take over the link (SI-98)",
    async (action) => {
      const { log, debug } = spyLogger();
      await expect(
        handlePullRequest(makeEnv(), prPayload(action, OTHER_PR), log),
      ).resolves.toBeUndefined();

      expectUntouched();
      expect(createChange).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith(
        expect.stringContaining("another pull request"),
        expect.objectContaining({
          changeId: CHANGE.id,
          event: action,
          eventPrNumber: OTHER_PR,
          changePrNumber: 42,
        }),
      );
    },
  );

  it("still records the head for opened and synchronize on the change's own PR", async () => {
    const env = makeEnv();
    for (const action of ["opened", "synchronize"]) {
      vi.mocked(recordGithubPrLink).mockClear();
      await handlePullRequest(env, prPayload(action, 42), logger);
      expect(recordGithubPrLink).toHaveBeenCalledWith(
        env.DB,
        logger,
        CHANGE.id,
        expect.objectContaining({ githubPrNumber: 42, githubHeadSha: "abc1234" }),
      );
    }
  });

  it("a change with no stored PR number still takes the link from opened or synchronize", async () => {
    vi.mocked(getChangeByGitHubBranch).mockResolvedValue(CHANGE);
    const env = makeEnv();
    await handlePullRequest(env, prPayload("synchronize", OTHER_PR), logger);
    expect(recordGithubPrLink).toHaveBeenCalledWith(
      env.DB,
      logger,
      CHANGE.id,
      expect.objectContaining({ githubPrNumber: OTHER_PR, githubHeadSha: "abc1234" }),
    );
  });
});
