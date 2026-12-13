/**
 * Authorization on the workspace write/delete endpoints. These previously had
 * NO project-write check: any authenticated caller who knew a project id and a
 * workspace name could push commits into, or delete, another tenant's workspace.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authMiddleware } from "../src/middleware/auth";
import { workspacesRouter } from "../src/routes/workspaces";
import type { Env } from "../src/types";

vi.mock("../src/storage/users", () => ({
  getUserByToken: vi.fn(async (_db: unknown, token: string) =>
    token === "stratum_user_writer000000000000000000"
      ? { success: true, data: { id: "user_writer", email: "w@x.com", username: "w" } }
      : { success: true, data: { id: "user_reader", email: "r@x.com", username: "r" } },
  ),
  getUser: vi.fn(async () => ({ success: false, error: { message: "nf" } })),
}));
vi.mock("../src/storage/agents", () => ({
  getAgentByToken: vi.fn(async () => ({ success: false, error: { message: "nf" } })),
}));

vi.mock("../src/storage/state", () => ({
  getProjectById: vi.fn(),
  getWorkspace: vi.fn(),
  deleteWorkspace: vi.fn(async () => ({ success: true, data: undefined })),
  setWorkspace: vi.fn(),
  getProjectByPath: vi.fn(),
  listWorkspaces: vi.fn(),
}));
vi.mock("../src/utils/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/authz")>()),
  canWriteProject: vi.fn(),
  canWriteWorkspace: vi.fn(),
  canReadProject: vi.fn(),
}));
vi.mock("../src/storage/git-ops", () => ({
  MAX_FILE_BYTES: 10 * 1024 * 1024,
  artifactsRepoNameFromRemote: vi.fn(() => "fork-repo"),
  cloneRepo: vi.fn(async () => ({ success: true, data: { fs: {}, dir: "/" } })),
  commitAndPush: vi.fn(async () => ({ success: true, data: "sha_new" })),
  freshRepoToken: vi.fn(async () => ({ success: true, data: "tok" })),
  stageWorkspaceTree: vi.fn(),
  stagedTreeKey: (projectId: string, workspace: string) => `repos/${projectId}/ws/${workspace}`,
  stagedTreeShaKey: (projectId: string, workspace: string, sha: string) =>
    `staged-sha/${projectId}/${workspace}/${sha}`,
}));
vi.mock("../src/queue/events", () => ({ emitEvent: vi.fn(async () => undefined) }));
vi.mock("../src/storage/staged-tree-fence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/storage/staged-tree-fence")>()),
  stagedTreeOwnerGone: vi.fn(async () => false),
}));

import { commitAndPush, stageWorkspaceTree } from "../src/storage/git-ops";
import { stagedTreeOwnerGone } from "../src/storage/staged-tree-fence";
import { getProjectById, getWorkspace } from "../src/storage/state";
import { canWriteProject, canWriteWorkspace } from "../src/utils/authz";

const WRITER = { Authorization: "Bearer stratum_user_writer000000000000000000" };
const READER = { Authorization: "Bearer stratum_user_reader000000000000000000" };
// A UUID-shaped project id — the commit/delete routes validate the shape (S7).
const PROJECT_ID = "0f1e2d3c-4b5a-4978-8765-43210fedcba9";

function makeApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", authMiddleware);
  app.route("/api/workspaces", workspacesRouter);
  return app;
}

// No change rows and no audit table to speak of: the delete route checks for
// open changes (SI-154) and records an audit row, both through this stub.
const NO_ROWS_DB = {
  prepare: () => {
    const stmt = {
      bind: () => stmt,
      all: async () => ({ results: [] }),
      first: async () => null,
      run: async () => ({ success: true }),
    };
    return stmt;
  },
} as unknown as D1Database;

function makeEnv(): Env {
  return {
    ARTIFACTS: { delete: vi.fn(async () => undefined) } as unknown as Env["ARTIFACTS"],
    STATE: {} as KVNamespace,
    DB: NO_ROWS_DB,
  } as unknown as Env;
}

const project = {
  id: PROJECT_ID,
  name: "repo",
  slug: "repo",
  namespace: "@owner",
  ownerId: "user_writer",
  ownerType: "user" as const,
  remote: "https://artifacts.example.com/repos/fork-repo",
  createdAt: "2026-01-01T00:00:00.000Z",
};
const workspace = {
  name: "fix-bug",
  remote: "https://artifacts.example.com/repos/fork-repo",
  parent: PROJECT_ID,
  branchName: "fix-bug",
  createdAt: "2026-01-01T00:00:00.000Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getProjectById).mockResolvedValue({ success: true, data: project });
  vi.mocked(getWorkspace).mockResolvedValue({ success: true, data: workspace });
  // Default: caller has workspace-level write; individual tests override.
  vi.mocked(canWriteWorkspace).mockResolvedValue(true);
});

describe("POST /api/workspaces/:name/commit — authorization", () => {
  const body = { projectId: PROJECT_ID, message: "m", files: { "a.txt": "hi" } };

  it("404s a caller without project write access (no existence leak); never pushes", async () => {
    vi.mocked(canWriteProject).mockResolvedValue(false);
    const res = await makeApp().fetch(
      new Request("http://localhost/api/workspaces/fix-bug/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...READER },
        body: JSON.stringify(body),
      }),
      makeEnv(),
    );
    expect(res.status).toBe(404);
    expect(commitAndPush).not.toHaveBeenCalled();
  });

  it("allows a writer to commit", async () => {
    vi.mocked(canWriteProject).mockResolvedValue(true);
    const res = await makeApp().fetch(
      new Request("http://localhost/api/workspaces/fix-bug/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...WRITER },
        body: JSON.stringify(body),
      }),
      makeEnv(),
    );
    expect(res.status).toBe(200);
    expect(commitAndPush).toHaveBeenCalled();
  });

  it("#124: stages the tip tree under BOTH the latest key and an immutable sha-keyed copy", async () => {
    vi.mocked(canWriteProject).mockResolvedValue(true);
    const stagedValue = new Uint8Array([1, 2, 3]);
    vi.mocked(stageWorkspaceTree).mockResolvedValue({
      success: true,
      data: { treeOid: "t".repeat(40), objectCount: 1, value: stagedValue },
      // biome-ignore lint/suspicious/noExplicitAny: minimal stage result stub
    } as any);
    const puts: { key: string; value: unknown }[] = [];
    const stageTree = vi.fn(async () => {});
    const env = {
      ...makeEnv(),
      REPO_DO_ENABLED: "true",
      REPO_OBJECTS: {
        put: vi.fn(async (key: string, value: unknown) => {
          puts.push({ key, value });
        }),
      },
      REPO_DO: { idFromName: (n: string) => n, get: () => ({ stageTree }) },
    } as unknown as Env;

    const res = await makeApp().fetch(
      new Request("http://localhost/api/workspaces/fix-bug/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...WRITER },
        body: JSON.stringify(body),
      }),
      env,
    );
    expect(res.status).toBe(200);

    // Latest-tip staging (existing behavior) ...
    expect(vi.mocked(stageWorkspaceTree).mock.calls[0]?.[1]).toBe(`repos/${PROJECT_ID}/ws/fix-bug`);
    // ... plus the sha-keyed copy of the same value, keyed by the new commit sha.
    expect(puts).toEqual([{ key: `staged-sha/${PROJECT_ID}/fix-bug/sha_new`, value: stagedValue }]);
    // The DO hot index is still seeded.
    expect(stageTree).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["is being deleted", async () => true],
    ["can't be checked", async () => Promise.reject(new Error("d1 down"))],
  ])(
    "SI-197: takes back the staged trees and hot-index copy when the workspace %s after the writes",
    async (_label, gone) => {
      vi.mocked(canWriteProject).mockResolvedValue(true);
      vi.mocked(stagedTreeOwnerGone).mockImplementationOnce(gone as () => Promise<boolean>);
      vi.mocked(stageWorkspaceTree).mockResolvedValue({
        success: true,
        data: { treeOid: "t".repeat(40), objectCount: 1, value: new Uint8Array([1]) },
        // biome-ignore lint/suspicious/noExplicitAny: minimal stage result stub
      } as any);
      const deleted: unknown[] = [];
      const stageTree = vi.fn(async () => {});
      const gcStagedTrees = vi.fn(async () => {});
      const env = {
        ...makeEnv(),
        REPO_DO_ENABLED: "true",
        REPO_OBJECTS: {
          put: vi.fn(async () => {}),
          delete: vi.fn(async (keys: unknown) => {
            deleted.push(keys);
          }),
        },
        REPO_DO: { idFromName: (n: string) => n, get: () => ({ stageTree, gcStagedTrees }) },
      } as unknown as Env;

      const res = await makeApp().fetch(
        new Request("http://localhost/api/workspaces/fix-bug/commit", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...WRITER },
          body: JSON.stringify(body),
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(vi.mocked(stagedTreeOwnerGone).mock.calls[0]?.slice(1)).toEqual([
        project,
        `workspace:${PROJECT_ID}:fix-bug`,
        workspace.createdAt,
      ]);
      expect(deleted).toEqual([
        [`repos/${PROJECT_ID}/ws/fix-bug`, `staged-sha/${PROJECT_ID}/fix-bug/sha_new`],
      ]);
      // The hot index was seeded before the check, so it is cleared after it.
      expect(stageTree).toHaveBeenCalledTimes(1);
      expect(gcStagedTrees).toHaveBeenCalledWith(["fix-bug"]);
      expect(stageTree.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(stagedTreeOwnerGone).mock.invocationCallOrder[0] ?? 0,
      );
    },
  );

  it("rejects an oversized file map before doing any work", async () => {
    vi.mocked(canWriteProject).mockResolvedValue(true);
    const files: Record<string, string> = {};
    for (let i = 0; i < 2001; i++) files[`f${i}.txt`] = "x";
    const res = await makeApp().fetch(
      new Request("http://localhost/api/workspaces/fix-bug/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...WRITER },
        body: JSON.stringify({ projectId: PROJECT_ID, message: "m", files }),
      }),
      makeEnv(),
    );
    expect(res.status).toBe(400);
    expect(commitAndPush).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/workspaces/:name — authorization", () => {
  it("404s a caller without project write access (no existence leak); never deletes", async () => {
    vi.mocked(canWriteProject).mockResolvedValue(false);
    const env = makeEnv();
    const res = await makeApp().fetch(
      new Request(`http://localhost/api/workspaces/fix-bug?projectId=${PROJECT_ID}`, {
        method: "DELETE",
        headers: { ...READER },
      }),
      env,
    );
    expect(res.status).toBe(404);
    expect(
      (env.ARTIFACTS as unknown as { delete: ReturnType<typeof vi.fn> }).delete,
    ).not.toHaveBeenCalled();
  });

  it("allows a writer to delete, targeting the remote-derived repo name", async () => {
    vi.mocked(canWriteProject).mockResolvedValue(true);
    const env = makeEnv();
    const res = await makeApp().fetch(
      new Request(`http://localhost/api/workspaces/fix-bug?projectId=${PROJECT_ID}`, {
        method: "DELETE",
        headers: { ...WRITER },
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(
      (env.ARTIFACTS as unknown as { delete: ReturnType<typeof vi.fn> }).delete,
    ).toHaveBeenCalledWith("fork-repo");
  });
});
