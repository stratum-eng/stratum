import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkoutInSandbox } from "../src/evaluation/sandbox-checkout";
import type { EvalPolicy } from "../src/evaluation/types";
import { runPostMergeCheck } from "../src/merge/post-merge";
import { emitEvent } from "../src/queue/events";
import { updateChangeStatus } from "../src/storage/changes";
import { freshRepoToken, getCommitParent, revertToCommit } from "../src/storage/git-ops";
import type { Env, ProjectEntry, SandboxInstance } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

vi.mock("../src/evaluation/sandbox-checkout", () => ({ checkoutInSandbox: vi.fn() }));

vi.mock("../src/storage/git-ops", () => ({
  getCommitParent: vi.fn(),
  revertToCommit: vi.fn(),
  freshRepoToken: vi.fn(async (_artifacts: unknown, _remote: string, _scope: string) => ({
    success: true,
    data: "minted-token",
  })),
}));

vi.mock("../src/storage/changes", () => ({
  updateChangeStatus: vi.fn().mockResolvedValue({ success: true, data: undefined }),
  markChangeMerged: vi.fn().mockResolvedValue({ success: true, data: { transitioned: true } }),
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

vi.mock("../src/queue/events", () => ({
  emitEvent: vi.fn().mockResolvedValue(undefined),
}));

const mockLogger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => mockLogger),
};

const project = {
  id: "proj_1",
  name: "my-project",
  slug: "my-project",
  namespace: "@user",
  ownerId: "user_1",
  ownerType: "user",
  remote: "https://example.com/repo.git",
  token: "tok",
  createdAt: "2026-01-01T00:00:00.000Z",
} as ProjectEntry;

function makeSandboxEnv(runResult: { exitCode: number; stdout: string; stderr: string }): {
  env: Env;
  run: ReturnType<typeof vi.fn>;
  destroyed: { value: boolean };
} {
  const destroyed = { value: false };
  const run = vi.fn().mockResolvedValue(runResult);
  const sandbox: SandboxInstance = {
    writeFile: vi.fn().mockResolvedValue(undefined),
    run,
    destroy: vi.fn().mockImplementation(async () => {
      destroyed.value = true;
    }),
  };
  const env = {
    DB: {} as D1Database,
    SANDBOX: { create: vi.fn().mockResolvedValue(sandbox) },
  } as unknown as Env;
  return { env, run, destroyed };
}

const policyWith = (merge: EvalPolicy["merge"]): EvalPolicy => ({ evaluators: [], merge });

describe("runPostMergeCheck", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkoutInSandbox).mockResolvedValue({
      exitCode: 0,
      output: "",
      present: new Set(),
    });
    vi.mocked(getCommitParent).mockResolvedValue({ success: true, data: "sha_premerge" });
    vi.mocked(revertToCommit).mockResolvedValue({ success: true, data: "sha_revert" });
    vi.mocked(updateChangeStatus).mockResolvedValue({ success: true, data: undefined });
    vi.mocked(emitEvent).mockResolvedValue(undefined);
  });

  it("skips when no post-merge command is configured", async () => {
    const { env } = makeSandboxEnv({ exitCode: 0, stdout: "", stderr: "" });
    const result = await runPostMergeCheck(
      env,
      project,
      { changeId: "chg_1", mergeCommit: "sha_merge", policy: policyWith(undefined) },
      mockLogger,
    );
    expect(result.status).toBe("skipped");
  });

  it("skips when the sandbox binding is absent", async () => {
    const env = { DB: {} as D1Database } as unknown as Env;
    const result = await runPostMergeCheck(
      env,
      project,
      {
        changeId: "chg_1",
        mergeCommit: "sha_merge",
        policy: policyWith({ postMergeCommand: "npm test" }),
      },
      mockLogger,
    );
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("Sandbox");
  });

  it("passes when the command exits 0 and destroys the sandbox", async () => {
    const { env, run, destroyed } = makeSandboxEnv({ exitCode: 0, stdout: "ok", stderr: "" });
    const result = await runPostMergeCheck(
      env,
      project,
      {
        changeId: "chg_1",
        mergeCommit: "sha_merge",
        policy: policyWith({ postMergeCommand: "npm test" }),
      },
      mockLogger,
    );
    expect(result.status).toBe("passed");
    expect(run).toHaveBeenCalledWith("npm test", { timeout: 60_000 });
    expect(destroyed.value).toBe(true);
    expect(revertToCommit).not.toHaveBeenCalled();
  });

  it("reverts the merge, marks the change reverted, and emits an event on failure", async () => {
    const { env } = makeSandboxEnv({ exitCode: 1, stdout: "2 failed", stderr: "" });
    const result = await runPostMergeCheck(
      env,
      project,
      {
        changeId: "chg_1",
        mergeCommit: "sha_merge",
        policy: policyWith({ postMergeCommand: "npm test" }),
      },
      mockLogger,
    );

    expect(result.status).toBe("reverted");
    expect(result.revertCommit).toBe("sha_revert");
    expect(getCommitParent).toHaveBeenCalledWith(
      project.remote,
      "minted-token",
      "sha_merge",
      mockLogger,
      "main",
    );
    expect(revertToCommit).toHaveBeenCalledWith(
      project.remote,
      "minted-token",
      "sha_premerge",
      expect.stringContaining("Revert merge"),
      mockLogger,
      "main",
    );
    expect(updateChangeStatus).toHaveBeenCalledWith(
      env.DB,
      mockLogger,
      "chg_1",
      "reverted",
      expect.objectContaining({ evalReason: expect.stringContaining("reverted") }),
    );
    expect(emitEvent).toHaveBeenCalledWith(
      env.DB,
      null,
      expect.objectContaining({ type: "change.reverted", revertCommit: "sha_revert" }),
      { type: "system" },
      mockLogger,
      project.id,
    );
  });

  it("reports failed without reverting when autoRevert is disabled", async () => {
    const { env } = makeSandboxEnv({ exitCode: 1, stdout: "boom", stderr: "" });
    const result = await runPostMergeCheck(
      env,
      project,
      {
        changeId: "chg_1",
        mergeCommit: "sha_merge",
        policy: policyWith({ postMergeCommand: "npm test", autoRevert: false }),
      },
      mockLogger,
    );
    expect(result.status).toBe("failed");
    expect(result.reason).toContain("boom");
    expect(revertToCommit).not.toHaveBeenCalled();
  });

  it("reports failed with combined reason when the revert itself fails", async () => {
    const { env } = makeSandboxEnv({ exitCode: 1, stdout: "tests failed", stderr: "" });
    vi.mocked(revertToCommit).mockResolvedValue({
      success: false,
      error: new Error("push rejected") as never,
    });
    const result = await runPostMergeCheck(
      env,
      project,
      {
        changeId: "chg_1",
        mergeCommit: "sha_merge",
        policy: policyWith({ postMergeCommand: "npm test" }),
      },
      mockLogger,
    );
    expect(result.status).toBe("failed");
    expect(result.reason).toContain("tests failed");
    expect(result.reason).toContain("push rejected");
  });

  it("checks the merge commit out in the sandbox with a read token, minting no write token when it passes (SI-139)", async () => {
    const { env } = makeSandboxEnv({ exitCode: 0, stdout: "ok", stderr: "" });
    await runPostMergeCheck(
      env,
      project,
      {
        changeId: "chg_1",
        mergeCommit: "sha_merge",
        policy: policyWith({ postMergeCommand: "npm test" }),
      },
      mockLogger,
    );
    expect(checkoutInSandbox).toHaveBeenCalledWith(
      expect.anything(),
      { remote: project.remote, token: "minted-token", commit: "sha_merge" },
      { timeout: 60_000 },
    );
    expect(vi.mocked(freshRepoToken).mock.calls.map((call) => call[2])).toEqual(["read"]);
  });

  it("mints a write token only to revert (SI-139)", async () => {
    const { env } = makeSandboxEnv({ exitCode: 1, stdout: "", stderr: "boom" });
    await runPostMergeCheck(
      env,
      project,
      {
        changeId: "chg_1",
        mergeCommit: "sha_merge",
        policy: policyWith({ postMergeCommand: "npm test" }),
      },
      mockLogger,
    );
    expect(vi.mocked(freshRepoToken).mock.calls.map((call) => call[2])).toEqual(["read", "write"]);
  });

  it("skips without running or reverting when the merge cannot be checked out (SI-139)", async () => {
    vi.mocked(checkoutInSandbox).mockResolvedValue({
      exitCode: 128,
      output: "fatal: reference is not a tree",
      present: new Set(),
    });
    const { env, run, destroyed } = makeSandboxEnv({ exitCode: 0, stdout: "", stderr: "" });
    const result = await runPostMergeCheck(
      env,
      project,
      {
        changeId: "chg_1",
        mergeCommit: "sha_merge",
        policy: policyWith({ postMergeCommand: "npm test" }),
      },
      mockLogger,
    );
    expect(result).toEqual({
      status: "skipped",
      reason: "Could not check out the merge: fatal: reference is not a tree",
    });
    expect(run).not.toHaveBeenCalled();
    expect(revertToCommit).not.toHaveBeenCalled();
    expect(destroyed.value).toBe(true);
  });

  it("skips without reverting when the checkout refuses its inputs (SI-139)", async () => {
    vi.mocked(checkoutInSandbox).mockRejectedValue(
      new Error("Checkout commit must be a full commit id"),
    );
    const { env, destroyed } = makeSandboxEnv({ exitCode: 0, stdout: "", stderr: "" });
    const result = await runPostMergeCheck(
      env,
      project,
      {
        changeId: "chg_1",
        mergeCommit: "sha_merge",
        policy: policyWith({ postMergeCommand: "npm test" }),
      },
      mockLogger,
    );
    expect(result.status).toBe("skipped");
    expect(revertToCommit).not.toHaveBeenCalled();
    expect(destroyed.value).toBe(true);
  });

  it("honors a custom timeout", async () => {
    const { env, run } = makeSandboxEnv({ exitCode: 0, stdout: "", stderr: "" });
    await runPostMergeCheck(
      env,
      project,
      {
        changeId: "chg_1",
        mergeCommit: "sha_merge",
        policy: policyWith({ postMergeCommand: "make check", postMergeTimeoutMs: 120_000 }),
      },
      mockLogger,
    );
    expect(run).toHaveBeenCalledWith("make check", { timeout: 120_000 });
  });
});

describe("runPostMergeCheck cost attribution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkoutInSandbox).mockResolvedValue({
      exitCode: 0,
      output: "",
      present: new Set(),
    });
  });

  /** Real SQLite with the production migrations, so the row is really written. */
  function sandboxEnvWithDb(): { env: Env; raw: ReturnType<typeof makeSqliteD1>["raw"] } {
    const { db, raw } = makeSqliteD1();
    const sandbox: SandboxInstance = {
      writeFile: vi.fn().mockResolvedValue(undefined),
      run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "" }),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    const env = {
      DB: db,
      SANDBOX: { create: vi.fn().mockResolvedValue(sandbox) },
    } as unknown as Env;
    return { env, raw };
  }

  it("bills the sandbox run and the checkout to the project's owner", async () => {
    // This is the one metered path outside the evaluators: a post-merge command
    // is sandbox time somebody pays for.
    const { env, raw } = sandboxEnvWithDb();
    const result = await runPostMergeCheck(
      env,
      project,
      {
        changeId: "chg_1",
        mergeCommit: "sha_merge",
        policy: policyWith({ postMergeCommand: "npm test" }),
      },
      mockLogger,
    );

    expect(result.status).toBe("passed");
    const rows = raw
      .prepare(
        "SELECT kind, owner_id, owner_type, source, change_id FROM cost_records ORDER BY kind",
      )
      .all() as unknown as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.kind)).toEqual(["git_ops", "sandbox_ms"]);
    for (const row of rows) {
      expect(row.owner_id).toBe("user_1");
      expect(row.owner_type).toBe("user");
      // Sandbox time is always the operator's compute; BYOK is an LLM concept.
      expect(row.source).toBe("platform");
      expect(row.change_id).toBe("chg_1");
    }
  });

  it("records the run unattributed rather than skipping it when the owner is unnameable", async () => {
    const { env, raw } = sandboxEnvWithDb();
    const ownerless = { ...project, ownerId: "" } as ProjectEntry;
    const result = await runPostMergeCheck(
      env,
      ownerless,
      {
        changeId: "chg_1",
        mergeCommit: "sha_merge",
        policy: policyWith({ postMergeCommand: "npm test" }),
      },
      mockLogger,
    );

    expect(result.status).toBe("passed");
    const rows = raw.prepare("SELECT owner_id FROM cost_records").all() as unknown as Array<{
      owner_id: string | null;
    }>;
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.owner_id).toBeNull();
  });
});
