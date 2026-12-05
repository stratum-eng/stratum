/**
 * GET /changes/:id reads its diff through the change-diff cache (Stratum
 * issue #19): the first view of a workspace tip computes it, later views only
 * read the two repositories' refs.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import type { Change, Env, ProjectEntry } from "../src/types";

// ---------------------------------------------------------------------------
// Rate-limit and analytics pass-through
// ---------------------------------------------------------------------------

vi.mock("../src/middleware/rate-limit", () => ({
  rateLimitMiddleware: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
  checkImportRateLimit: vi.fn(async () => ({ allowed: true })),
  recordImportAttempt: vi.fn(),
  importRateLimitMiddleware: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
  releaseImportLock: vi.fn(),
}));

vi.mock("../src/middleware/analytics", () => ({
  analyticsMiddleware: vi.fn(async (_c: unknown, next: () => Promise<void>) => next()),
}));

const mockGetDiffBetweenRepos = vi.fn();
const mockReadAdvertisedRefs = vi.fn();

vi.mock("../src/storage/git-ops", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/storage/git-ops")>();
  return {
    ...original,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "tok" })),
    readAdvertisedRefs: (...args: unknown[]) => mockReadAdvertisedRefs(...args),
    getDiffBetweenRepos: (...args: unknown[]) => mockGetDiffBetweenRepos(...args),
  };
});

// ---------------------------------------------------------------------------
// Storage mocks — controllable per test; every other export keeps its original
// implementation so unrelated routes still import cleanly.
// ---------------------------------------------------------------------------

const mockGetChange = vi.fn();
const mockListEvalRuns = vi.fn();
const mockListComments = vi.fn();
const mockListReviews = vi.fn();
const mockGetChangeCostSummary = vi.fn();
const mockGetProvenance = vi.fn();

vi.mock("../src/storage/changes", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/storage/changes")>();
  return {
    ...original,
    getChange: (...args: unknown[]) => mockGetChange(...args),
  };
});

vi.mock("../src/storage/eval-runs", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/storage/eval-runs")>();
  return {
    ...original,
    listEvalRuns: (...args: unknown[]) => mockListEvalRuns(...args),
  };
});

vi.mock("../src/storage/change-reviews", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/storage/change-reviews")>();
  return {
    ...original,
    listComments: (...args: unknown[]) => mockListComments(...args),
    listReviews: (...args: unknown[]) => mockListReviews(...args),
  };
});

vi.mock("../src/storage/costs", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/storage/costs")>();
  return {
    ...original,
    getChangeCostSummary: (...args: unknown[]) => mockGetChangeCostSummary(...args),
  };
});

vi.mock("../src/storage/provenance", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/storage/provenance")>();
  return {
    ...original,
    getProvenance: (...args: unknown[]) => mockGetProvenance(...args),
  };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async ({ prefix }: { prefix?: string } = {}) => ({
      keys: [...store.keys()]
        .filter((k) => !prefix || k.startsWith(prefix))
        .map((name) => ({ name })),
      list_complete: true,
      cursor: "",
    }),
    getWithMetadata: async () => ({ value: null, metadata: null }),
  } as unknown as KVNamespace;
}

function makeEnv(kv: KVNamespace): Env {
  return {
    ARTIFACTS: {
      create: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
      list: vi.fn(),
      import: vi.fn(),
    } as unknown as Env["ARTIFACTS"],
    STATE: kv,
    DB: {
      prepare: vi.fn(() => ({
        bind: vi.fn().mockReturnThis(),
        run: vi.fn().mockResolvedValue({ success: true, results: [], meta: {} }),
        all: vi.fn().mockResolvedValue({ results: [] }),
        first: vi.fn().mockResolvedValue(null),
      })),
    } as unknown as D1Database,
    IMPORT_QUEUE: {
      send: vi.fn(),
      sendBatch: vi.fn(),
    } as unknown as Queue,
  };
}

const PROJECT: ProjectEntry = {
  id: "proj-001",
  name: "my-project",
  slug: "my-project",
  namespace: "@owner",
  ownerId: "user_owner",
  ownerType: "user",
  remote: "https://artifacts.example.com/repos/owner-my-project",
  createdAt: "2026-01-01T00:00:00.000Z",
  visibility: "public",
};

function seedProject(kv: KVNamespace, project: ProjectEntry): void {
  // The change-detail route resolves the project via getProject(change.project),
  // i.e. the legacy name key.
  void (kv as unknown as { put: (k: string, v: string) => Promise<void> }).put(
    `project:${project.name}`,
    JSON.stringify(project),
  );
}

function makeChange(overrides: Partial<Change> = {}): Change {
  return {
    id: "chg_19",
    project: "my-project",
    workspace: "fix-bug",
    status: "accepted",
    evalScore: 0.92,
    evalPassed: true,
    evalReason: "All checks passed",
    createdAt: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

function getRequest(path: string): Request {
  return new Request(`http://localhost${path}`, { method: "GET" });
}

/** An execution context whose `waitUntil` work a test can wait for. */
function executionContext(): { ctx: ExecutionContext; settle: () => Promise<unknown> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
    passThroughOnException: () => undefined,
    props: {},
  } as unknown as ExecutionContext;
  return { ctx, settle: () => Promise.all(pending) };
}

const WORKSPACE_REMOTE = "https://artifacts.example.com/repos/owner-my-project-fix-bug";

const DIFF = [
  "diff --git a/src/cached-file.ts b/src/cached-file.ts",
  "--- a/src/cached-file.ts",
  "+++ b/src/cached-file.ts",
  "@@ -1 +1 @@",
  "-old",
  "+new",
  "",
].join("\n");

function tips(project: string, workspace: string): void {
  mockReadAdvertisedRefs.mockImplementation(async (remote: string) => ({
    success: true,
    data: {
      branches: { main: remote === PROJECT.remote ? project : workspace },
      tags: {},
      peeledTags: {},
    },
  }));
}

describe("GET /changes/:id reads the diff through the cache", () => {
  let env: Env;
  let kv: KVNamespace;

  beforeEach(async () => {
    vi.clearAllMocks();
    kv = makeKV();
    env = makeEnv(kv);
    seedProject(kv, PROJECT);
    await kv.put(
      `workspace:${PROJECT.id}:fix-bug`,
      JSON.stringify({
        name: "fix-bug",
        remote: WORKSPACE_REMOTE,
        parent: "my-project",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    mockGetChange.mockResolvedValue({ success: true, data: makeChange() });
    mockListEvalRuns.mockResolvedValue({ success: true, data: [] });
    mockListComments.mockResolvedValue({ success: true, data: [] });
    mockListReviews.mockResolvedValue({ success: true, data: [] });
    mockGetChangeCostSummary.mockResolvedValue({ success: true, data: [] });
    mockGetProvenance.mockResolvedValue({
      success: false,
      error: { message: "Provenance not found", code: "NOT_FOUND" },
    });
    mockGetDiffBetweenRepos.mockResolvedValue({
      success: true,
      data: {
        diff: DIFF,
        workspaceOid: "ws1",
        workspaceTreeOid: "tree1",
        workspaceSha: "ws1",
        baseOid: "main1",
        mergeBaseOid: "fork1",
        behindBy: 0,
        commits: [],
      },
    });
    tips("main1", "ws1");
  });

  it("computes the diff on the first view and serves later views from the cache", async () => {
    const first = await app.fetch(getRequest("/changes/chg_19"), env);
    expect(first.status).toBe(200);
    expect(await first.text()).toContain("src/cached-file.ts");
    expect(mockGetDiffBetweenRepos).toHaveBeenCalledTimes(1);

    const second = await app.fetch(getRequest("/changes/chg_19"), env);
    expect(second.status).toBe(200);
    expect(await second.text()).toContain("src/cached-file.ts");
    expect(mockGetDiffBetweenRepos).toHaveBeenCalledTimes(1);
  });

  it("computes again once the workspace has a new tip", async () => {
    await app.fetch(getRequest("/changes/chg_19"), env);
    tips("main1", "ws2");

    const res = await app.fetch(getRequest("/changes/chg_19"), env);

    expect(res.status).toBe(200);
    expect(mockGetDiffBetweenRepos).toHaveBeenCalledTimes(2);
  });

  it("refreshes a diff read at an older project tip, and says so until it lands", async () => {
    // A force-push or project commits the workspace already has can move the
    // fork point, so a stale entry is never presented as current.
    const fresh = await app.fetch(getRequest("/changes/chg_19"), env);
    expect(await fresh.text()).not.toContain("may be out of date");
    tips("main2", "ws1");
    mockGetDiffBetweenRepos.mockResolvedValue({
      success: true,
      data: {
        diff: DIFF,
        workspaceOid: "ws1",
        workspaceTreeOid: "tree1",
        workspaceSha: "ws1",
        baseOid: "main2",
        mergeBaseOid: "fork1",
        behindBy: 1,
        commits: [],
      },
    });
    const ctx = executionContext();

    const stale = await app.fetch(getRequest("/changes/chg_19"), env, ctx.ctx);

    expect(stale.status).toBe(200);
    const html = await stale.text();
    expect(html).toContain("src/cached-file.ts");
    expect(html).toContain("Stratum is refreshing it");
    await ctx.settle();
    expect(mockGetDiffBetweenRepos).toHaveBeenCalledTimes(2);

    const refreshed = await app.fetch(getRequest("/changes/chg_19"), env, executionContext().ctx);
    const after = await refreshed.text();
    expect(after).not.toContain("may be out of date");
    expect(after).toContain("1 commit behind");
    expect(mockGetDiffBetweenRepos).toHaveBeenCalledTimes(2);
  });

  it("does not promise a refresh it has nowhere to run", async () => {
    await app.fetch(getRequest("/changes/chg_19"), env);
    tips("main2", "ws1");

    // No execution context: no waitUntil, so no refresh starts.
    const res = await app.fetch(getRequest("/changes/chg_19"), env);

    const html = await res.text();
    expect(html).toContain("has moved since this diff was computed, so it may be out of");
    expect(html).not.toContain("Stratum is refreshing it");
    expect(mockGetDiffBetweenRepos).toHaveBeenCalledTimes(1);
  });

  it("says a cached diff may be out of date when the project's tip cannot be read", async () => {
    await app.fetch(getRequest("/changes/chg_19"), env);
    mockReadAdvertisedRefs.mockImplementation(async (remote: string) =>
      remote === PROJECT.remote
        ? { success: false, error: { message: "unreachable", code: "GIT_ERROR" } }
        : { success: true, data: { branches: { main: "ws1" }, tags: {}, peeledTags: {} } },
    );

    const res = await app.fetch(getRequest("/changes/chg_19"), env);

    const html = await res.text();
    expect(html).toContain("src/cached-file.ts");
    expect(html).toContain("Stratum could not check whether main has moved");
    expect(mockGetDiffBetweenRepos).toHaveBeenCalledTimes(1);
  });

  it("never builds the diff while the change is evaluating, and says it is coming", async () => {
    // Its evaluation is building the same diff; a second build in the isolate
    // is what exceeded its memory (Cloudflare error 1102).
    mockGetChange.mockResolvedValue({ success: true, data: makeChange({ status: "evaluating" }) });

    const res = await app.fetch(getRequest("/changes/chg_19"), env);

    expect(res.status).toBe(200);
    expect(mockGetDiffBetweenRepos).not.toHaveBeenCalled();
    expect(await res.text()).toContain("The diff appears here once the evaluation finishes");
  });

  it("still serves a cached diff to a change being evaluated again", async () => {
    await app.fetch(getRequest("/changes/chg_19"), env);
    mockGetChange.mockResolvedValue({ success: true, data: makeChange({ status: "evaluating" }) });

    const res = await app.fetch(getRequest("/changes/chg_19"), env);

    expect(await res.text()).toContain("src/cached-file.ts");
    expect(mockGetDiffBetweenRepos).toHaveBeenCalledTimes(1);
  });

  it("still renders the page when the diff cannot be loaded", async () => {
    mockGetDiffBetweenRepos.mockResolvedValue({
      success: false,
      error: { message: "clone failed", code: "GIT_ERROR" },
    });

    const res = await app.fetch(getRequest("/changes/chg_19"), env);

    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("src/cached-file.ts");
  });
});
