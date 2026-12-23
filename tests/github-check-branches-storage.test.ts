/**
 * The `stratum/checks/<change id>` branches Stratum pushes to a project's
 * GitHub mirror (SI-430): every function of src/storage/github-check-branches.ts
 * against a real SQLite D1.
 *
 * Covered: creating the branch record on the first push, reusing it on the
 * next (a new generation, the pull request kept only for the same repository),
 * and cleaning it up once the change is closed, with a cleanup acting only on
 * the push it selected.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GITHUB_CHECKS_BRANCH_PREFIX,
  getGitHubCheckBranch,
  getGitHubCheckBranchStillToClose,
  githubChecksBranch,
  listActiveGitHubCheckBranchesBySha,
  listActiveGitHubCheckBranchesForProject,
  listGitHubCheckBranchesAwaitingResults,
  listGitHubCheckBranchesToClose,
  MAX_GITHUB_CHECK_CLEANUP_ATTEMPTS,
  recordGitHubCheckCleanup,
  recordGitHubCheckPullRequest,
  recordGitHubCheckPush,
  touchGitHubCheckBranch,
} from "../src/storage/github-check-branches";
import type { Logger } from "../src/utils/logger";
import { makeSparseD1, makeThrowingD1 } from "./helpers/failing-d1";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

const PROJECT = "prj_alpha";
const OTHER_PROJECT = "prj_beta";
const SHA_1 = "a".repeat(40);
const SHA_2 = "b".repeat(40);
const WORKFLOWS = [".github/workflows/ci.yml"];

let db: D1Database;
let raw: Raw;

function addChange(id: string, status: string): void {
  raw
    .prepare(
      "INSERT INTO changes (id, project, workspace, status, project_id) VALUES (?, ?, ?, ?, ?)",
    )
    .run(id, "alpha", "ws", status, PROJECT);
}

function setChangeStatus(id: string, status: string): void {
  raw.prepare("UPDATE changes SET status = ? WHERE id = ?").run(status, id);
}

function addCheck(changeId: string, revision: string, status: string, source: string | null): void {
  const now = new Date().toISOString();
  raw
    .prepare(
      `INSERT INTO checks (id, change_id, project_id, revision, name, attempt, status, secret_ref,
                           created_at, updated_at, deadline_at, source)
       VALUES (?, ?, ?, ?, 'ci', 1, ?, 'ref', ?, ?, ?, ?)`,
    )
    .run(
      `chk_${changeId}_${revision.slice(0, 4)}`,
      changeId,
      PROJECT,
      revision,
      status,
      now,
      now,
      now,
      source,
    );
}

async function push(
  changeId: string,
  headSha: string,
  extra: Partial<Parameters<typeof recordGitHubCheckPush>[2]> = {},
): Promise<void> {
  const result = await recordGitHubCheckPush(db, logger, {
    changeId,
    projectId: PROJECT,
    repoOwner: "acme",
    repoName: "widgets",
    headSha,
    workflows: WORKFLOWS,
    ...extra,
  });
  if (!result.success) throw result.error;
}

async function branch(changeId: string) {
  const result = await getGitHubCheckBranch(db, logger, changeId);
  if (!result.success) throw result.error;
  return result.data;
}

async function toClose(limit = 10): Promise<string[]> {
  const result = await listGitHubCheckBranchesToClose(db, logger, limit);
  if (!result.success) throw result.error;
  return result.data.map((entry) => entry.changeId);
}

beforeEach(() => {
  ({ db, raw } = makeSqliteD1());
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("the branch name", () => {
  it("is the prefix and the change id", () => {
    expect(GITHUB_CHECKS_BRANCH_PREFIX).toBe("stratum/checks/");
    expect(githubChecksBranch("chg_123")).toBe("stratum/checks/chg_123");
  });
});

describe("creating a change's branch", () => {
  it("records the first push as generation 1, active, with its workflows and deadline", async () => {
    await push("chg_1", SHA_1, { deadlineMs: 600_000, now: "2026-12-01T00:00:00.000Z" });
    expect(await branch("chg_1")).toEqual({
      changeId: "chg_1",
      projectId: PROJECT,
      repoOwner: "acme",
      repoName: "widgets",
      branch: "stratum/checks/chg_1",
      headSha: SHA_1,
      workflows: WORKFLOWS,
      state: "active",
      cleanupAttempts: 0,
      generation: 1,
      deadlineMs: 600_000,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
  });

  it("answers null for a change with no branch", async () => {
    expect(await branch("chg_none")).toBeNull();
  });

  it("remembers the draft pull request opened from it", async () => {
    await push("chg_1", SHA_1);
    expect((await recordGitHubCheckPullRequest(db, logger, "chg_1", 17)).success).toBe(true);
    expect((await branch("chg_1"))?.prNumber).toBe(17);
  });

  it("reads a workflows column that is not a list of strings as no workflows", async () => {
    await push("chg_1", SHA_1);
    raw
      .prepare("UPDATE github_check_branches SET workflows = ? WHERE change_id = 'chg_1'")
      .run("{bad json");
    expect((await branch("chg_1"))?.workflows).toEqual([]);
    raw
      .prepare("UPDATE github_check_branches SET workflows = ? WHERE change_id = 'chg_1'")
      .run("[1, 2]");
    expect((await branch("chg_1"))?.workflows).toEqual([]);
    raw
      .prepare("UPDATE github_check_branches SET workflows = ? WHERE change_id = 'chg_1'")
      .run('"one"');
    expect((await branch("chg_1"))?.workflows).toEqual([]);
  });
});

describe("reusing a change's branch", () => {
  beforeEach(async () => {
    await push("chg_1", SHA_1, { deadlineMs: 600_000 });
    await recordGitHubCheckPullRequest(db, logger, "chg_1", 17);
  });

  it("repoints it at the new commit as a new generation, keeping the pull request", async () => {
    await push("chg_1", SHA_2, { workflows: [".github/workflows/test.yml"] });
    const entry = await branch("chg_1");
    expect(entry).toMatchObject({
      headSha: SHA_2,
      generation: 2,
      prNumber: 17,
      workflows: [".github/workflows/test.yml"],
      state: "active",
    });
    // No deadline at this push: back to the default.
    expect(entry?.deadlineMs).toBeUndefined();
  });

  it("forgets the pull request when the mirror moved to another repository", async () => {
    await push("chg_1", SHA_2, { repoOwner: "acme", repoName: "widgets-new" });
    const entry = await branch("chg_1");
    expect(entry?.repoName).toBe("widgets-new");
    expect(entry?.prNumber).toBeUndefined();
    await push("chg_1", SHA_1, { repoOwner: "globex", repoName: "widgets-new" });
    expect((await branch("chg_1"))?.repoOwner).toBe("globex");
  });

  it("reopens a closed branch, clearing its cleanup state, for a change evaluated again", async () => {
    addChange("chg_1", "rejected");
    const selected = await branch("chg_1");
    if (!selected) throw new Error("missing");
    await recordGitHubCheckCleanup(db, logger, selected, { closed: false, error: "GitHub 502" });
    await recordGitHubCheckCleanup(db, logger, selected, { closed: true });
    expect((await branch("chg_1"))?.state).toBe("closed");

    setChangeStatus("chg_1", "open");
    await push("chg_1", SHA_2);
    const reopened = await branch("chg_1");
    expect(reopened).toMatchObject({ state: "active", cleanupAttempts: 0, generation: 2 });
    expect(reopened?.lastError).toBeUndefined();
  });
});

describe("finding branches", () => {
  beforeEach(async () => {
    await push("chg_b", SHA_1);
    await push("chg_a", SHA_1);
    await push("chg_c", SHA_2);
    await recordGitHubCheckPush(db, logger, {
      changeId: "chg_other",
      projectId: OTHER_PROJECT,
      repoOwner: "globex",
      repoName: "x",
      headSha: SHA_1,
      workflows: [],
    });
  });

  it("finds a project's open branches for a commit, by change id", async () => {
    const result = await listActiveGitHubCheckBranchesBySha(db, logger, PROJECT, SHA_1);
    expect(result.success && result.data.map((entry) => entry.changeId)).toEqual([
      "chg_a",
      "chg_b",
    ]);
  });

  it("lists every open branch of a project, and none once closed", async () => {
    const all = await listActiveGitHubCheckBranchesForProject(db, logger, PROJECT);
    expect(all.success && all.data.map((entry) => entry.changeId)).toEqual([
      "chg_a",
      "chg_b",
      "chg_c",
    ]);
    addChange("chg_a", "merged");
    const selected = await branch("chg_a");
    if (!selected) throw new Error("missing");
    await recordGitHubCheckCleanup(db, logger, selected, { closed: true });
    const after = await listActiveGitHubCheckBranchesForProject(db, logger, PROJECT);
    expect(after.success && after.data.map((entry) => entry.changeId)).toEqual(["chg_b", "chg_c"]);
    const bySha = await listActiveGitHubCheckBranchesBySha(db, logger, PROJECT, SHA_1);
    expect(bySha.success && bySha.data.map((entry) => entry.changeId)).toEqual(["chg_b"]);
  });

  it("lists branches still waiting on a GitHub Actions check of the pushed commit", async () => {
    addCheck("chg_a", SHA_1, "queued", "github_actions");
    addCheck("chg_b", SHA_1, "passed", "github_actions");
    addCheck("chg_c", SHA_2, "running", null); // not from GitHub
    addCheck("chg_other", SHA_2, "running", "github_actions"); // not the pushed commit
    const result = await listGitHubCheckBranchesAwaitingResults(db, logger, 10);
    expect(result.success && result.data.map((entry) => entry.changeId)).toEqual(["chg_a"]);
  });

  it("moves a branch to the back of the sweep's queue when touched", async () => {
    raw.prepare("UPDATE github_check_branches SET updated_at = '2026-01-01T00:00:00.000Z'").run();
    addCheck("chg_a", SHA_1, "queued", "github_actions");
    addCheck("chg_b", SHA_1, "running", "github_actions");
    raw
      .prepare(
        "UPDATE github_check_branches SET updated_at = '2026-01-02T00:00:00.000Z' WHERE change_id = 'chg_b'",
      )
      .run();
    const first = await listGitHubCheckBranchesAwaitingResults(db, logger, 1);
    expect(first.success && first.data.map((entry) => entry.changeId)).toEqual(["chg_a"]);
    await touchGitHubCheckBranch(db, logger, "chg_a");
    const next = await listGitHubCheckBranchesAwaitingResults(db, logger, 1);
    expect(next.success && next.data.map((entry) => entry.changeId)).toEqual(["chg_b"]);
  });
});

describe("cleaning up the branch of a closed change", () => {
  beforeEach(async () => {
    for (const [id, status] of [
      ["chg_open", "open"],
      ["chg_merged", "merged"],
      ["chg_rejected", "rejected"],
      ["chg_reverted", "reverted"],
    ] as const) {
      addChange(id, status);
      await push(id, SHA_1);
    }
    await push("chg_gone", SHA_1); // its change row was deleted
  });

  it("selects merged, rejected, reverted and deleted changes, never an open one", async () => {
    expect((await toClose()).sort()).toEqual([
      "chg_gone",
      "chg_merged",
      "chg_rejected",
      "chg_reverted",
    ]);
    expect(await toClose(2)).toHaveLength(2);
  });

  it("closes the branch the cleanup selected", async () => {
    const selected = await branch("chg_merged");
    if (!selected) throw new Error("missing");
    const still = await getGitHubCheckBranchStillToClose(db, logger, selected);
    expect(still.success && still.data?.changeId).toBe("chg_merged");
    expect(await recordGitHubCheckCleanup(db, logger, selected, { closed: true })).toEqual({
      success: true,
      data: true,
    });
    const closed = await branch("chg_merged");
    expect(closed?.state).toBe("closed");
    expect(await toClose()).not.toContain("chg_merged");
    expect(await getGitHubCheckBranchStillToClose(db, logger, selected)).toEqual({
      success: true,
      data: null,
    });
    // Closing again is a no-op.
    expect(await recordGitHubCheckCleanup(db, logger, selected, { closed: true })).toEqual({
      success: true,
      data: false,
    });
  });

  it("leaves alone a branch a new evaluation pushed to after the cleanup selected it", async () => {
    const selected = await branch("chg_rejected");
    if (!selected) throw new Error("missing");
    setChangeStatus("chg_rejected", "open");
    await push("chg_rejected", SHA_2);
    setChangeStatus("chg_rejected", "rejected");
    expect(await getGitHubCheckBranchStillToClose(db, logger, selected)).toEqual({
      success: true,
      data: null,
    });
    expect(await recordGitHubCheckCleanup(db, logger, selected, { closed: true })).toEqual({
      success: true,
      data: false,
    });
    expect((await branch("chg_rejected"))?.state).toBe("active");
  });

  it("leaves alone a branch whose change was reopened", async () => {
    const selected = await branch("chg_reverted");
    if (!selected) throw new Error("missing");
    setChangeStatus("chg_reverted", "open");
    const still = await getGitHubCheckBranchStillToClose(db, logger, selected);
    expect(still).toEqual({ success: true, data: null });
  });

  it("matches a branch with no recorded commit by that absence", async () => {
    raw
      .prepare("UPDATE github_check_branches SET head_sha = NULL WHERE change_id = 'chg_gone'")
      .run();
    const selected = await branch("chg_gone");
    if (!selected) throw new Error("missing");
    expect(selected.headSha).toBeUndefined();
    const still = await getGitHubCheckBranchStillToClose(db, logger, selected);
    expect(still.success && still.data?.changeId).toBe("chg_gone");
    expect((await recordGitHubCheckCleanup(db, logger, selected, { closed: true })).success).toBe(
      true,
    );
    expect((await branch("chg_gone"))?.state).toBe("closed");
  });

  it("counts failed attempts, then closes the row keeping the last error", async () => {
    const selected = await branch("chg_merged");
    if (!selected) throw new Error("missing");
    for (let attempt = 1; attempt < MAX_GITHUB_CHECK_CLEANUP_ATTEMPTS; attempt++) {
      await recordGitHubCheckCleanup(db, logger, selected, {
        closed: false,
        error: `fail ${attempt}`,
      });
      const entry = await branch("chg_merged");
      expect(entry).toMatchObject({
        state: "active",
        cleanupAttempts: attempt,
        lastError: `fail ${attempt}`,
      });
    }
    const long = "x".repeat(800);
    expect(
      await recordGitHubCheckCleanup(db, logger, selected, { closed: false, error: long }),
    ).toEqual({
      success: true,
      data: true,
    });
    const given = await branch("chg_merged");
    expect(given?.state).toBe("closed");
    expect(given?.cleanupAttempts).toBe(MAX_GITHUB_CHECK_CLEANUP_ATTEMPTS);
    expect(given?.lastError).toHaveLength(500);
    expect(await toClose()).not.toContain("chg_merged");
  });

  it("clears the earlier error when a later attempt succeeds", async () => {
    const selected = await branch("chg_merged");
    if (!selected) throw new Error("missing");
    await recordGitHubCheckCleanup(db, logger, selected, { closed: false, error: "GitHub 502" });
    await recordGitHubCheckCleanup(db, logger, selected, { closed: true });
    const entry = await branch("chg_merged");
    expect(entry?.state).toBe("closed");
    expect(entry?.lastError).toBeUndefined();
    expect(entry?.cleanupAttempts).toBe(1);
  });
});

describe("when D1 fails", () => {
  for (const thrown of [new Error("D1 down"), "plain string failure"]) {
    const label = thrown instanceof Error ? "an Error" : "a non-Error";

    it(`returns the error for ${label}`, async () => {
      const failing = makeThrowingD1(thrown);
      const selected = { changeId: "chg_1", generation: 1, headSha: SHA_1 };
      const results = [
        await recordGitHubCheckPush(failing, logger, {
          changeId: "chg_1",
          projectId: PROJECT,
          repoOwner: "acme",
          repoName: "widgets",
          headSha: SHA_1,
          workflows: [],
        }),
        await recordGitHubCheckPullRequest(failing, logger, "chg_1", 1),
        await getGitHubCheckBranch(failing, logger, "chg_1"),
        await listActiveGitHubCheckBranchesBySha(failing, logger, PROJECT, SHA_1),
        await listActiveGitHubCheckBranchesForProject(failing, logger, PROJECT),
        await listGitHubCheckBranchesAwaitingResults(failing, logger, 5),
        await listGitHubCheckBranchesToClose(failing, logger, 5),
        await getGitHubCheckBranchStillToClose(failing, logger, selected),
        await getGitHubCheckBranchStillToClose(failing, logger, {
          changeId: "chg_1",
          generation: 1,
        }),
        await recordGitHubCheckCleanup(failing, logger, selected, { closed: true }),
        await recordGitHubCheckCleanup(
          failing,
          logger,
          { changeId: "chg_1", generation: 1 },
          {
            closed: false,
            error: "x",
          },
        ),
      ];
      const text = thrown instanceof Error ? thrown.message : thrown;
      for (const result of results) {
        expect(result.success).toBe(false);
        if (result.success) continue;
        expect(result.error).toBeInstanceOf(Error);
        expect(result.error.message).toBe(text);
      }
      expect(logger.error).toHaveBeenCalledTimes(results.length);
    });

    it(`touches best-effort, warning on ${label}`, async () => {
      await expect(
        touchGitHubCheckBranch(makeThrowingD1(thrown), logger, "chg_1"),
      ).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(
        "Could not touch a GitHub checks branch",
        expect.objectContaining({ changeId: "chg_1" }),
      );
    });
  }

  it("reads a cleanup write with no change count as not applied", async () => {
    const result = await recordGitHubCheckCleanup(
      makeSparseD1({ meta: {} }),
      logger,
      { changeId: "chg_1", generation: 1, headSha: SHA_1 },
      { closed: true },
    );
    expect(result).toEqual({ success: true, data: false });
  });
});
