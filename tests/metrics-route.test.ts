/**
 * The instance metrics API (src/routes/metrics.ts), driven through the real
 * auth middleware with the router mounted where src/index.ts mounts it
 * (/api/admin/metrics), the way tests/webhooks-route-branches.test.ts drives
 * the webhook routes. For each endpoint: who may call it (and who is refused),
 * the empty case, a normal case, query clamping, and storage failures (SI-306).
 *
 * Admin is the real `isAdminRequest`: the X-Admin-API-Key header against
 * ADMIN_API_KEY, or a signed-in user whose email is ADMIN_EMAIL. Only the
 * storage and git layers below the routes are mocked.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authMiddleware } from "../src/middleware/auth";
import type { CredentialBinding, Env, User } from "../src/types";
import { AppError, NotFoundError } from "../src/utils/errors";

vi.mock("../src/storage/metrics", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/metrics")>();
  return {
    ...actual,
    getMetricsSummary: vi.fn(),
    getQueueDepth: vi.fn(),
    getCommitMetrics: vi.fn(),
  };
});
vi.mock("../src/storage/users", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/users")>();
  return { ...actual, getUserByToken: vi.fn(), getUser: vi.fn() };
});
vi.mock("../src/storage/api-tokens", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/api-tokens")>();
  return { ...actual, resolveApiToken: vi.fn(), touchApiTokenLastUsed: vi.fn(async () => {}) };
});
vi.mock("../src/storage/audit", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/audit")>();
  return { ...actual, recordAudit: vi.fn(async () => {}) };
});
vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    initAndPush: vi.fn(),
    cloneRepo: vi.fn(),
    commitAndPush: vi.fn(),
    batchMergeWorkspaces: vi.fn(),
    mergeStagedCommits: vi.fn(),
  };
});

import { metricsRouter } from "../src/routes/metrics";
import { resolveApiToken } from "../src/storage/api-tokens";
import {
  batchMergeWorkspaces,
  cloneRepo,
  commitAndPush,
  initAndPush,
  mergeStagedCommits,
  type NodeFS,
} from "../src/storage/git-ops";
import {
  type CommitMetricsSummary,
  getCommitMetrics,
  getMetricsSummary,
  getQueueDepth,
  type ImportMetricsSummary,
} from "../src/storage/metrics";
import { getUser, getUserByToken } from "../src/storage/users";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeR2 } from "./helpers/fake-r2";

// ---------------------------------------------------------------------------
// Identities. Built at runtime so no token- or secret-shaped literal sits here.

const ADMIN_KEY = fakeCredential("adm_", "k".repeat(32));
const WRONG_KEY = fakeCredential("adm_", "j".repeat(32));
const ADMIN_EMAIL = "ops@example.com";
const BEARER = { Authorization: `Bearer ${fakeCredential("stratum_user_", "0".repeat(32))}` };
const KEY_HEADER = { "X-Admin-API-Key": ADMIN_KEY };

const ADMIN_USER: User = {
  id: "user_admin",
  email: ADMIN_EMAIL,
  username: "ops",
  tokenHash: "h",
  createdAt: "2026-01-01T00:00:00.000Z",
};
const OTHER_USER: User = { ...ADMIN_USER, id: "user_mallory", email: "m@example.com" };

/** The signed-in caller is `user`, resolved through the legacy token path. */
function signInAs(user: User) {
  vi.mocked(getUserByToken).mockResolvedValue({ success: true, data: user });
  vi.mocked(getUser).mockImplementation(async (_db, id) =>
    id === user.id
      ? { success: true, data: user }
      : { success: false, error: new NotFoundError("User", id) },
  );
}

/** The signed-in caller holds a scoped API token for `user`. */
function signInWithScopedToken(
  user: User,
  scope: "read" | "read_write",
  binding: CredentialBinding,
) {
  vi.mocked(resolveApiToken).mockResolvedValue({
    success: true,
    data: { user, scope, binding, tokenId: "tok_1" },
  });
  vi.mocked(getUser).mockResolvedValue({ success: true, data: user });
}

// ---------------------------------------------------------------------------
// Fixtures.

function emptySummary(): ImportMetricsSummary {
  const zero = { started: 0, completed: 0, failed: 0, cancelled: 0 };
  return {
    totalStarted: 0,
    totalCompleted: 0,
    totalFailed: 0,
    totalCancelled: 0,
    successRate: 0,
    failureRate: 0,
    averageDurationMs: 0,
    last24h: { ...zero },
    last7d: { ...zero },
    last30d: { ...zero },
    errorTypes: [],
  };
}

const stat = { avg: 100, p50: 90, p95: 200, count: 3 };
const COMMITS: CommitMetricsSummary = {
  count: 3,
  outcomes: { fast_forward: 2, cold_fallback: 1, squash: 0 },
  total: stat,
  phases: {
    tokenMintMs: stat,
    projectCloneMs: stat,
    workspaceFetchMs: stat,
    mergeMs: stat,
    pushMs: stat,
    refAdvanceMs: stat,
    d1UpdateMs: stat,
    provenanceMs: stat,
  },
};

function storageError(message = "d1 unavailable") {
  return { success: false as const, error: new AppError(message, "STORAGE_ERROR", 500) };
}

type CloneResult = Awaited<ReturnType<typeof cloneRepo>>;
type PushResult = Awaited<ReturnType<typeof commitAndPush>>;
const cloneOk = (): CloneResult =>
  ({ success: true, data: { fs: makeRecordingFs().fs, dir: "/" } }) as CloneResult;
const pushOk = (): PushResult => ({ success: true, data: "b".repeat(40) }) as PushResult;

// ---------------------------------------------------------------------------
// Bindings.

interface HealthDb {
  db: D1Database;
  binds: unknown[][];
  sqls: string[];
  setRow(row: { count: number } | null): void;
  fail(): void;
}

/**
 * A D1 that answers only the health route's own `import_metrics` count. Any
 * other query (the auth middleware's scoped-token lookup) throws, which the
 * middleware treats as "no such token" and falls through to the legacy path.
 */
function makeHealthDb(): HealthDb {
  let row: { count: number } | null = { count: 0 };
  let failing = false;
  const binds: unknown[][] = [];
  const sqls: string[] = [];
  const db = {
    prepare(sql: string) {
      if (!sql.includes("FROM import_metrics")) throw new Error("unexpected query in test");
      sqls.push(sql);
      return {
        bind(...args: unknown[]) {
          binds.push(args);
          return {
            first: async () => {
              if (failing) throw new Error("D1_ERROR: no such table");
              return row;
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  return {
    db,
    binds,
    sqls,
    setRow: (r) => {
      row = r;
    },
    fail: () => {
      failing = true;
    },
  };
}

interface BenchStub {
  benchAdvance: ReturnType<typeof vi.fn>;
  benchStats: ReturnType<typeof vi.fn>;
}

function makeRepoDo() {
  const stubs = new Map<string, BenchStub>();
  const stubFor = (name: string): BenchStub => {
    let stub = stubs.get(name);
    if (!stub) {
      stub = {
        benchAdvance: vi.fn(async () => ({ ok: true })),
        benchStats: vi.fn(async () => ({
          head: undefined,
          batches: 0,
          landed: 0,
          conflictsResolved: 0,
          treeSize: 0,
        })),
      };
      stubs.set(name, stub);
    }
    return stub;
  };
  const namespace = {
    idFromName: vi.fn((name: string) => ({ name })),
    get: vi.fn((id: { name: string }) => stubFor(id.name)),
  } as unknown as DurableObjectNamespace;
  return { namespace, stubFor };
}

function makeArtifacts() {
  const created: string[] = [];
  const deleted: string[] = [];
  const ns = {
    create: vi.fn(async (name: string) => {
      created.push(name);
      return {
        remote: `https://artifacts.example.com/git/${name}.git`,
        token: fakeCredential("art_", name),
      };
    }),
    delete: vi.fn(async (name: string) => {
      deleted.push(name);
      return true;
    }),
  };
  return { ns, created, deleted };
}

/** A NodeFS stand-in that records what the R2 flow's loader writes. */
function makeRecordingFs() {
  const files = new Map<string, Uint8Array>();
  const dirs: string[] = [];
  const fs = {
    promises: {
      writeFile: async (path: string, data: Uint8Array) => {
        files.set(path, data);
      },
      mkdir: async (path: string) => {
        dirs.push(path);
      },
    },
  } as unknown as NodeFS;
  return { fs, files, dirs };
}

let health: HealthDb;
let repoDo: ReturnType<typeof makeRepoDo>;
let artifacts: ReturnType<typeof makeArtifacts>;
let r2: ReturnType<typeof makeFakeR2>;
let queueMetrics: ReturnType<typeof vi.fn>;

function baseEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: health.db,
    STATE: {} as KVNamespace,
    ADMIN_API_KEY: ADMIN_KEY,
    ADMIN_EMAIL,
    REPO_DO: repoDo.namespace,
    REPO_OBJECTS: r2,
    ARTIFACTS: artifacts.ns,
    ...overrides,
  } as unknown as Env;
}

function importQueue() {
  return { metrics: queueMetrics } as unknown as Env["IMPORT_QUEUE"];
}

function makeApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", authMiddleware);
  app.route("/api/admin/metrics", metricsRouter);
  return app;
}

function send(path: string, init: RequestInit = {}, env: Env = baseEnv()) {
  return makeApp().fetch(new Request(`http://localhost/api/admin/metrics${path}`, init), env);
}

function get(path: string, headers: Record<string, string> = KEY_HEADER, env?: Env) {
  return send(path, { headers }, env);
}

function post(path: string, headers: Record<string, string> = KEY_HEADER, env?: Env) {
  return send(path, { method: "POST", headers }, env);
}

/** Freeze `Date` (only) for the duration of `fn`. */
async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  health = makeHealthDb();
  repoDo = makeRepoDo();
  artifacts = makeArtifacts();
  r2 = makeFakeR2();
  queueMetrics = vi.fn();

  vi.mocked(resolveApiToken).mockResolvedValue({
    success: false,
    error: new NotFoundError("API token", "x"),
  });
  vi.mocked(getUserByToken).mockResolvedValue({
    success: false,
    error: new NotFoundError("User", "token"),
  });
  vi.mocked(getUser).mockResolvedValue({ success: false, error: new NotFoundError("User", "x") });

  vi.mocked(getMetricsSummary).mockResolvedValue({ success: true, data: emptySummary() });
  vi.mocked(getQueueDepth).mockResolvedValue({ success: true, data: 0 });
  vi.mocked(getCommitMetrics).mockResolvedValue({ success: true, data: COMMITS });

  vi.mocked(initAndPush).mockResolvedValue({ success: true, data: "a".repeat(40) });
  vi.mocked(cloneRepo).mockImplementation(async () => cloneOk());
  vi.mocked(commitAndPush).mockImplementation(async () => pushOk());
});

// ---------------------------------------------------------------------------
// Access. Every endpoint takes the same gate, so each is checked against the
// same callers.

const ENDPOINTS: Array<{ method: "GET" | "POST"; path: string }> = [
  { method: "GET", path: "" },
  { method: "GET", path: "/health" },
  { method: "POST", path: "/bench" },
  { method: "GET", path: "/bench-stats" },
  { method: "POST", path: "/artifacts-bench" },
  { method: "POST", path: "/realflow-bench" },
  { method: "POST", path: "/r2flow-bench" },
];

/** Nothing below the gate ran: no storage read, no DO, no Artifacts, no R2. */
function expectNothingTouched() {
  expect(getMetricsSummary).not.toHaveBeenCalled();
  expect(getQueueDepth).not.toHaveBeenCalled();
  expect(getCommitMetrics).not.toHaveBeenCalled();
  expect(health.binds).toHaveLength(0);
  expect(repoDo.namespace.idFromName).not.toHaveBeenCalled();
  expect(artifacts.ns.create).not.toHaveBeenCalled();
  expect(r2.store.size).toBe(0);
}

describe.each(ENDPOINTS)("$method /api/admin/metrics$path access", ({ method, path }) => {
  const call = (headers: Record<string, string>, env?: Env) =>
    method === "GET" ? get(path, headers, env) : post(path, headers, env);

  it("401s an anonymous caller", async () => {
    const res = await call({});
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "Admin access required" });
    expectNothingTouched();
  });

  it("401s a wrong admin key", async () => {
    const res = await call({ "X-Admin-API-Key": WRONG_KEY });
    expect(res.status).toBe(401);
    expectNothingTouched();
  });

  it("401s an admin key when ADMIN_API_KEY is not configured (fails closed)", async () => {
    const res = await call(KEY_HEADER, baseEnv({ ADMIN_API_KEY: undefined }));
    expect(res.status).toBe(401);
    expectNothingTouched();
  });

  it("401s a signed-in user who is not the admin", async () => {
    signInAs(OTHER_USER);
    const res = await call(BEARER);
    expect(res.status).toBe(401);
    expectNothingTouched();
  });

  it("401s the admin's own account when ADMIN_EMAIL is not configured", async () => {
    signInAs(ADMIN_USER);
    const res = await call(BEARER, baseEnv({ ADMIN_EMAIL: undefined }));
    expect(res.status).toBe(401);
    expectNothingTouched();
  });

  it("401s when the admin's user row cannot be read (fails closed)", async () => {
    signInAs(ADMIN_USER);
    vi.mocked(getUser).mockResolvedValue(storageError());
    const res = await call(BEARER);
    expect(res.status).toBe(401);
    expectNothingTouched();
  });

  it("401s a bearer token that resolves to no account, before routing", async () => {
    const res = await call(BEARER);
    expect(res.status).toBe(401);
    expectNothingTouched();
  });

  it("403s the admin's token when it is bound to one project", async () => {
    signInWithScopedToken(ADMIN_USER, "read_write", { kind: "project", projectId: "proj_1" });
    const res = await call(BEARER);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "TOKEN_BINDING_EXCLUDES_ROUTE" });
    expectNothingTouched();
  });

  it("403s an org-bound token even when the admin key rides along", async () => {
    signInWithScopedToken(ADMIN_USER, "read_write", { kind: "org", orgId: "org_1" });
    const res = await call({ ...BEARER, ...KEY_HEADER });
    // The binding refusal runs before the route reads the key.
    expect(res.status).toBe(403);
    expectNothingTouched();
  });
});

describe("POST endpoints refuse a read-only admin token", () => {
  it.each(ENDPOINTS.filter((e) => e.method === "POST"))("$path", async ({ path }) => {
    signInWithScopedToken(ADMIN_USER, "read", { kind: "unbound" });
    const res = await post(path, BEARER);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "TOKEN_SCOPE_INSUFFICIENT" });
    expectNothingTouched();
  });
});

describe("admin access is granted to", () => {
  it("the admin key", async () => {
    const res = await get("");
    expect(res.status).toBe(200);
  });

  it("the account whose email is ADMIN_EMAIL", async () => {
    signInAs(ADMIN_USER);
    const res = await get("", BEARER);
    expect(res.status).toBe(200);
  });

  it("a read-only, unbound admin token on the read endpoints", async () => {
    signInWithScopedToken(ADMIN_USER, "read", { kind: "unbound" });
    expect((await get("", BEARER)).status).toBe(200);
    expect((await get("/health", BEARER)).status).toBe(200);
  });

  it("the admin key even when a non-admin user is also signed in", async () => {
    signInAs(OTHER_USER);
    const res = await get("", { ...BEARER, ...KEY_HEADER });
    expect(res.status).toBe(200);
  });
});

describe("routing", () => {
  it("404s a path the router does not define", async () => {
    const res = await get("/nope");
    expect(res.status).toBe(404);
  });

  it("404s a method the router does not define for a path", async () => {
    const res = await send("/health", { method: "DELETE", headers: KEY_HEADER });
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// GET /api/admin/metrics

describe("GET /api/admin/metrics", () => {
  it("answers an empty instance with zeros and no queue backlog", async () => {
    const res = await get("");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      commits: { count: 3 },
      totals: { started: 0, completed: 0, failed: 0, cancelled: 0 },
      rates: { success: 0, failure: 0 },
      performance: { averageDurationMs: 0, averageDurationFormatted: "0ms" },
      queue: { activeImports: 0 },
      errors: { byType: [], totalRecentErrors: 0 },
    });
    expect(body.queue).not.toHaveProperty("backlogCount");
    expect(typeof body.timestamp).toBe("string");
  });

  it("reports a busy instance, summing error types and reading the import queue", async () => {
    vi.mocked(getMetricsSummary).mockResolvedValue({
      success: true,
      data: {
        ...emptySummary(),
        totalStarted: 10,
        totalCompleted: 7,
        totalFailed: 2,
        totalCancelled: 1,
        successRate: 70,
        failureRate: 20,
        averageDurationMs: 4500,
        last24h: { started: 2, completed: 1, failed: 1, cancelled: 0 },
        errorTypes: [
          { errorType: "clone_failed", count: 3 },
          { errorType: "timeout", count: 4 },
        ],
      },
    });
    vi.mocked(getQueueDepth).mockResolvedValue({ success: true, data: 5 });
    queueMetrics.mockResolvedValue({
      backlogCount: 12,
      backlogBytes: 2048,
      oldestMessageTimestamp: new Date("2026-12-17T11:59:00.000Z"),
    });

    const body = await at("2026-12-17T12:00:00.000Z", async () => {
      const res = await get("", KEY_HEADER, baseEnv({ IMPORT_QUEUE: importQueue() }));
      expect(res.status).toBe(200);
      return res.json();
    });
    expect(body).toMatchObject({
      timestamp: "2026-12-17T12:00:00.000Z",
      totals: { started: 10, completed: 7, failed: 2, cancelled: 1 },
      rates: { success: 70, failure: 20 },
      performance: { averageDurationMs: 4500, averageDurationFormatted: "4.5s" },
      timeWindows: { last24h: { started: 2, completed: 1, failed: 1, cancelled: 0 } },
      queue: {
        activeImports: 5,
        backlogCount: 12,
        backlogBytes: 2048,
        oldestMessageAgeSeconds: 60,
      },
      errors: { totalRecentErrors: 7 },
    });
  });

  it.each([
    [999, "999ms"],
    [59_999, "60.0s"],
    [90_000, "1.5m"],
    [2 * 60 * 60 * 1000, "2.0h"],
  ])("formats an average of %ims as %s", async (ms, formatted) => {
    vi.mocked(getMetricsSummary).mockResolvedValue({
      success: true,
      data: { ...emptySummary(), averageDurationMs: ms },
    });
    const res = await get("");
    expect(await res.json()).toMatchObject({
      performance: { averageDurationFormatted: formatted },
    });
  });

  it("omits the message age when the queue has no oldest message", async () => {
    queueMetrics.mockResolvedValue({ backlogCount: 0, backlogBytes: 0 });
    const res = await get("", KEY_HEADER, baseEnv({ IMPORT_QUEUE: importQueue() }));
    const body = (await res.json()) as { queue: Record<string, unknown> };
    expect(body.queue).toMatchObject({ backlogCount: 0, backlogBytes: 0 });
    expect(body.queue.oldestMessageAgeSeconds).toBeUndefined();
  });

  it("still answers, without the backlog, when the import queue's metrics call fails", async () => {
    queueMetrics.mockRejectedValue(new Error("queue metrics unavailable"));
    const res = await get("", KEY_HEADER, baseEnv({ IMPORT_QUEUE: importQueue() }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { queue: Record<string, unknown> };
    expect(body.queue).toEqual({ activeImports: 0 });
  });

  it("still answers when the queue's metrics call throws a non-Error", async () => {
    queueMetrics.mockRejectedValue("nope");
    const res = await get("", KEY_HEADER, baseEnv({ IMPORT_QUEUE: importQueue() }));
    expect(res.status).toBe(200);
  });

  it("omits the commits block, but still answers, when commit metrics fail", async () => {
    vi.mocked(getCommitMetrics).mockResolvedValue(storageError("commit_metrics missing"));
    const res = await get("");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { commits?: unknown };
    expect(body.commits).toBeUndefined();
  });

  it("500s with a fixed body when the summary read fails", async () => {
    vi.mocked(getMetricsSummary).mockResolvedValue(storageError("SQLITE_ERROR near import_"));
    const res = await get("");
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("SQLITE");
    expect(getQueueDepth).not.toHaveBeenCalled();
  });

  it("500s with a fixed body when the queue depth read fails", async () => {
    vi.mocked(getQueueDepth).mockResolvedValue(storageError("SQLITE_ERROR near import_jobs"));
    const res = await get("");
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("SQLITE");
    expect(getCommitMetrics).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// GET /api/admin/metrics/health

describe("GET /api/admin/metrics/health", () => {
  it("answers zeros on an empty instance", async () => {
    health.setRow(null);
    const res = await get("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: "ok",
      recentFailures24h: 0,
      activeImports: 0,
    });
  });

  it("counts failures since 24 hours ago and reports active imports", async () => {
    health.setRow({ count: 4 });
    vi.mocked(getQueueDepth).mockResolvedValue({ success: true, data: 2 });
    const body = await at("2026-12-17T12:00:00.000Z", async () => {
      const res = await get("/health");
      expect(res.status).toBe(200);
      return res.json();
    });
    expect(body).toEqual({
      status: "ok",
      timestamp: "2026-12-17T12:00:00.000Z",
      recentFailures24h: 4,
      activeImports: 2,
    });
    // The window is bound as a parameter, never spliced into the SQL.
    expect(health.binds).toEqual([["2026-12-16T12:00:00.000Z"]]);
    // datetime(?) puts the ISO boundary in the column's own format (SI-376).
    expect(health.sqls[0]).toContain("recorded_at >= datetime(?)");
  });

  it("ignores query parameters (nothing in the request reaches the query)", async () => {
    const res = await get("/health?since=1970-01-01'%20OR%201=1--&limit=999999");
    expect(res.status).toBe(200);
    expect(health.binds).toHaveLength(1);
    expect(String(health.binds[0]?.[0])).not.toContain("OR");
  });

  it("reports zero active imports when the queue depth read fails", async () => {
    health.setRow({ count: 1 });
    vi.mocked(getQueueDepth).mockResolvedValue(storageError());
    const res = await get("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ recentFailures24h: 1, activeImports: 0 });
  });

  it("500s with a fixed body when the failure count query throws", async () => {
    health.fail();
    const res = await get("/health");
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("D1_ERROR");
  });
});

// ---------------------------------------------------------------------------
// POST /api/admin/metrics/bench

describe("POST /api/admin/metrics/bench", () => {
  it("writes one blob to R2 and advances the default bench repo through the DO", async () => {
    const res = await post("/bench");
    expect(res.status).toBe(200);
    const { blob } = (await res.json()) as { blob: string };
    expect(blob).toMatch(/^[0-9a-f]{40}$/);
    // "blob 256\0" header + 256 random bytes by default.
    expect(r2.store.get(`objects/${blob}`)?.length).toBe("blob 256\0".length + 256);
    expect(repoDo.namespace.idFromName).toHaveBeenCalledWith("bench-repo");
    expect(repoDo.stubFor("bench-repo").benchAdvance).toHaveBeenCalledWith("shared.txt", blob);
  });

  it("uses the repo and path the caller names", async () => {
    const res = await post("/bench?repo=r1&path=dir/a.txt&bytes=8");
    expect(res.status).toBe(200);
    const { blob } = (await res.json()) as { blob: string };
    expect(r2.store.get(`objects/${blob}`)?.length).toBe("blob 8\0".length + 8);
    expect(repoDo.stubFor("r1").benchAdvance).toHaveBeenCalledWith("dir/a.txt", blob);
  });

  it.each([
    ["0", 1],
    ["-5", 1],
    ["abc", 256],
    ["", 256],
    ["65536", 65_536],
    // Above what crypto.getRandomValues fills in one call: clamped, not a 500.
    ["100000", 65_536],
    ["999999999", 65_536],
  ])("clamps bytes=%s to %i", async (raw, expected) => {
    const res = await post(`/bench?bytes=${raw}`);
    expect(res.status).toBe(200);
    const { blob } = (await res.json()) as { blob: string };
    expect(r2.store.get(`objects/${blob}`)?.length).toBe(`blob ${expected}\0`.length + expected);
  });

  it("500s when REPO_DO is not bound", async () => {
    const res = await post("/bench", KEY_HEADER, baseEnv({ REPO_DO: undefined }));
    expect(res.status).toBe(500);
    expect(r2.store.size).toBe(0);
  });

  it("500s when REPO_OBJECTS is not bound", async () => {
    const res = await post("/bench", KEY_HEADER, baseEnv({ REPO_OBJECTS: undefined }));
    expect(res.status).toBe(500);
    expect(repoDo.namespace.idFromName).not.toHaveBeenCalled();
  });

  it("500s, without advancing the ref, when the R2 write fails", async () => {
    const failing = { put: vi.fn(() => Promise.reject(new Error("R2 down"))) };
    const res = await post(
      "/bench",
      KEY_HEADER,
      baseEnv({ REPO_OBJECTS: failing as unknown as R2Bucket }),
    );
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("R2 down");
    expect(repoDo.namespace.idFromName).not.toHaveBeenCalled();
  });

  it("500s with a fixed body when the DO's advance throws", async () => {
    repoDo.stubFor("bench-repo").benchAdvance.mockRejectedValue(new Error("DO overloaded"));
    const res = await post("/bench");
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("DO overloaded");
  });

  it("500s when the DO's advance throws a non-Error", async () => {
    repoDo.stubFor("bench-repo").benchAdvance.mockRejectedValue("nope");
    const res = await post("/bench");
    expect(res.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// GET /api/admin/metrics/bench-stats

describe("GET /api/admin/metrics/bench-stats", () => {
  it("reads an untouched bench repo's zero counters", async () => {
    const res = await get("/bench-stats");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      batches: 0,
      landed: 0,
      conflictsResolved: 0,
      treeSize: 0,
    });
    expect(repoDo.namespace.idFromName).toHaveBeenCalledWith("bench-repo");
  });

  it("reads the named repo's counters", async () => {
    const stats = {
      head: "c".repeat(40),
      batches: 3,
      landed: 30,
      conflictsResolved: 1,
      treeSize: 12,
    };
    repoDo.stubFor("r9").benchStats.mockResolvedValue(stats);
    const res = await get("/bench-stats?repo=r9");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(stats);
  });

  it("500s when REPO_DO is not bound", async () => {
    const res = await get("/bench-stats", KEY_HEADER, baseEnv({ REPO_DO: undefined }));
    expect(res.status).toBe(500);
  });

  it("500s when the DO read throws", async () => {
    repoDo.stubFor("bench-repo").benchStats.mockRejectedValue(new Error("DO reset"));
    const res = await get("/bench-stats");
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("DO reset");
  });
});

// ---------------------------------------------------------------------------
// POST /api/admin/metrics/artifacts-bench

describe("POST /api/admin/metrics/artifacts-bench", () => {
  it("runs the defaults: 20 pushes of one file, then deletes the disposable repo", async () => {
    const res = await post("/artifacts-bench");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ iterations: 20, batch: 1, bytes: 256 });
    expect(body.pushLatencyMs).toMatchObject({
      p50: expect.any(Number),
      p95: expect.any(Number),
      p99: expect.any(Number),
      min: expect.any(Number),
    });
    expect(commitAndPush).toHaveBeenCalledTimes(20);
    expect(artifacts.created).toHaveLength(1);
    expect(artifacts.created[0]).toMatch(/^artifacts-bench-[0-9a-f]{8}$/);
    expect(artifacts.deleted).toEqual(artifacts.created);
  });

  it("lands `batch` files per push with `bytes` of payload each", async () => {
    const res = await post("/artifacts-bench?iterations=2&batch=3&bytes=5");
    expect(res.status).toBe(200);
    expect(commitAndPush).toHaveBeenCalledTimes(2);
    const changes = vi.mocked(commitAndPush).mock.calls[1]?.[4] as Record<string, string>;
    expect(Object.keys(changes)).toEqual(["benchf0.txt", "benchf1.txt", "benchf2.txt"]);
    expect(changes["benchf2.txt"]).toBe("i=1 b=2 xxxxx");
  });

  it("clamps iterations up to 200, and batch and bytes up from below 1", async () => {
    const res = await post("/artifacts-bench?iterations=100000&batch=0&bytes=-1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ iterations: 200, batch: 1, bytes: 1 });
    expect(commitAndPush).toHaveBeenCalledTimes(200);
  });

  it("clamps batch to 256 and bytes to 100000", async () => {
    const res = await post("/artifacts-bench?iterations=1&batch=9999&bytes=10000000");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ iterations: 1, batch: 256, bytes: 100_000 });
  });

  it("500s with a fixed body when the repo cannot be created, and deletes nothing", async () => {
    artifacts.ns.create.mockRejectedValueOnce(new Error("quota exceeded for account 123"));
    const res = await post("/artifacts-bench");
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("account 123");
    expect(artifacts.ns.delete).not.toHaveBeenCalled();
  });

  it("500s when create throws a non-Error", async () => {
    artifacts.ns.create.mockRejectedValueOnce("nope");
    const res = await post("/artifacts-bench");
    expect(res.status).toBe(500);
  });

  it("500s when the seed push fails, and still deletes the repo", async () => {
    vi.mocked(initAndPush).mockResolvedValue(storageError("seed rejected"));
    const res = await post("/artifacts-bench");
    expect(res.status).toBe(500);
    expect(cloneRepo).not.toHaveBeenCalled();
    expect(artifacts.deleted).toEqual(artifacts.created);
  });

  it("500s when the warm clone fails, and still deletes the repo", async () => {
    vi.mocked(cloneRepo).mockResolvedValue(storageError("clone refused"));
    const res = await post("/artifacts-bench");
    expect(res.status).toBe(500);
    expect(commitAndPush).not.toHaveBeenCalled();
    expect(artifacts.deleted).toEqual(artifacts.created);
  });

  it("reports an aborted run with what completed when a push fails mid-way", async () => {
    vi.mocked(commitAndPush)
      .mockResolvedValueOnce(pushOk())
      .mockResolvedValueOnce(storageError("non-fast-forward"));
    const res = await post("/artifacts-bench?iterations=5");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      aborted: true,
      error: "non-fast-forward",
      completed: 1,
      pushMs: [expect.any(Number)],
    });
    expect(artifacts.deleted).toEqual(artifacts.created);
  });

  it("still answers when deleting the disposable repo fails", async () => {
    artifacts.ns.delete.mockRejectedValueOnce(new Error("delete failed"));
    const res = await post("/artifacts-bench?iterations=1");
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// POST /api/admin/metrics/realflow-bench

describe("POST /api/admin/metrics/realflow-bench", () => {
  function mergeOk(landed: string[], conflicted: string[] = []) {
    vi.mocked(batchMergeWorkspaces).mockResolvedValue({
      success: true,
      data: {
        commit: "d".repeat(40),
        landed,
        conflicted,
        timings: { cloneMs: 10, fetchMs: 40, mergeMs: 20, pushMs: 30, totalMs: 100 },
      },
    });
  }

  it("forks 25 workspaces by default, merges them once, and deletes every repo", async () => {
    mergeOk(Array.from({ length: 25 }, (_u, i) => `c${i}`));
    const res = await post("/realflow-bench");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      n: 25,
      landed: 25,
      conflicted: 0,
      effectiveCommitsPerSec: 250,
      fetchMsPerWorkspace: 1.6,
    });
    // One project + 25 workspaces, all cleaned up.
    expect(artifacts.created).toHaveLength(26);
    expect(new Set(artifacts.deleted)).toEqual(new Set(artifacts.created));
    expect(vi.mocked(batchMergeWorkspaces).mock.calls[0]?.[2]).toHaveLength(25);
  });

  it.each([
    ["0", 1],
    ["abc", 25],
    ["500", 50],
  ])("clamps n=%s to %i", async (raw, expected) => {
    mergeOk(["c0"]);
    const res = await post(`/realflow-bench?n=${raw}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ n: expected });
    expect(artifacts.created).toHaveLength(expected + 1);
  });

  it("drops workspaces whose setup failed and reports conflicts", async () => {
    vi.mocked(cloneRepo).mockResolvedValueOnce(storageError("clone failed"));
    vi.mocked(commitAndPush).mockResolvedValueOnce(storageError("push failed"));
    mergeOk(["c2"], ["c3"]);
    const res = await post("/realflow-bench?n=4");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ n: 2, landed: 1, conflicted: 1 });
    expect(new Set(artifacts.deleted)).toEqual(new Set(artifacts.created));
  });

  it("500s when no workspace could be set up, and cleans up", async () => {
    vi.mocked(cloneRepo).mockResolvedValue(storageError("clone failed"));
    const res = await post("/realflow-bench?n=3");
    expect(res.status).toBe(500);
    expect(batchMergeWorkspaces).not.toHaveBeenCalled();
    expect(new Set(artifacts.deleted)).toEqual(new Set(artifacts.created));
  });

  it("500s when the seed push fails", async () => {
    vi.mocked(initAndPush).mockResolvedValue(storageError("seed rejected"));
    const res = await post("/realflow-bench?n=2");
    expect(res.status).toBe(500);
    expect(artifacts.deleted).toEqual(artifacts.created);
  });

  it("500s when the batch merge fails", async () => {
    vi.mocked(batchMergeWorkspaces).mockResolvedValue(storageError("merge failed"));
    const res = await post("/realflow-bench?n=2");
    expect(res.status).toBe(500);
    expect(new Set(artifacts.deleted)).toEqual(new Set(artifacts.created));
  });

  it("500s with a fixed body when Artifacts throws, and deletes what it created", async () => {
    const createDefault = artifacts.ns.create.getMockImplementation();
    artifacts.ns.create.mockImplementation(async (name: string) => {
      if (name.startsWith("realflow-w-")) throw new Error("rate limited on internal-host-7");
      return (createDefault as (n: string) => Promise<{ remote: string; token: string }>)(name);
    });
    const res = await post("/realflow-bench?n=1");
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("internal-host-7");
    expect(artifacts.created).toHaveLength(1);
    expect(artifacts.deleted).toEqual(artifacts.created);
  });

  it("500s when Artifacts throws a non-Error, and tolerates a failing delete", async () => {
    artifacts.ns.create.mockRejectedValueOnce("nope");
    artifacts.ns.delete.mockRejectedValue(new Error("delete failed"));
    const res = await post("/realflow-bench?n=1");
    expect(res.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// POST /api/admin/metrics/r2flow-bench

describe("POST /api/admin/metrics/r2flow-bench", () => {
  /** Run the route's own loader against a recording FS, then report a result. */
  function mergeRunsLoader(landedCount: number, conflictedCount = 0) {
    const recorded = makeRecordingFs();
    vi.mocked(mergeStagedCommits).mockImplementation(async (_remote, _token, oids, load) => {
      await load(recorded.fs, "/.git");
      return {
        success: true,
        data: {
          commit: "e".repeat(40),
          landed: oids.slice(0, landedCount),
          conflicted: oids.slice(landedCount, landedCount + conflictedCount),
          timings: { cloneMs: 5, loadMs: 10, mergeMs: 20, pushMs: 15, totalMs: 50 },
        },
      };
    });
    return recorded;
  }

  it("stages n packs in R2, loads every object into the clone, and cleans R2 up", async () => {
    const recorded = mergeRunsLoader(3);
    const res = await post("/r2flow-bench?n=3");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      n: 3,
      landed: 3,
      conflicted: 0,
      objectsLoaded: 9,
      r2GetsAtLoad: 3,
      effectiveCommitsPerSec: 60,
      timings: { totalMs: 50, r2GetMs: expect.any(Number), placeMs: expect.any(Number) },
    });
    // Three objects per change (blob, tree, commit), each at its fanned-out path.
    expect(recorded.files.size).toBe(9);
    for (const path of recorded.files.keys()) {
      expect(path).toMatch(/^\/\.git\/objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/);
    }
    expect(vi.mocked(mergeStagedCommits).mock.calls[0]?.[2]).toHaveLength(3);
    // Every staged pack was deleted again, and the project repo too.
    expect(r2.store.size).toBe(0);
    expect(artifacts.deleted).toEqual(artifacts.created);
  });

  it("defaults to 25 changes and clamps n to 50", async () => {
    mergeRunsLoader(0);
    expect(await (await post("/r2flow-bench")).json()).toMatchObject({ n: 25 });
    mergeRunsLoader(0);
    expect(await (await post("/r2flow-bench?n=1000")).json()).toMatchObject({ n: 50 });
  });

  it("skips a staged pack that is missing from R2 at load time", async () => {
    const recorded = makeRecordingFs();
    vi.mocked(mergeStagedCommits).mockImplementation(async (_remote, _token, oids, load) => {
      // Something removed pack 0 between staging and load.
      for (const key of [...r2.store.keys()]) if (key.endsWith("/0")) r2.store.delete(key);
      await load(recorded.fs, "/.git");
      return {
        success: true,
        data: {
          commit: "e".repeat(40),
          landed: [],
          conflicted: oids,
          timings: { cloneMs: 1, loadMs: 1, mergeMs: 1, pushMs: 1, totalMs: 1000 },
        },
      };
    });
    const res = await post("/r2flow-bench?n=2");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ landed: 0, conflicted: 2 });
    expect(recorded.files.size).toBe(3);
  });

  it("500s when REPO_OBJECTS is not bound, before creating anything", async () => {
    const res = await post("/r2flow-bench", KEY_HEADER, baseEnv({ REPO_OBJECTS: undefined }));
    expect(res.status).toBe(500);
    expect(artifacts.ns.create).not.toHaveBeenCalled();
  });

  it("500s when the seed push fails, and cleans up", async () => {
    vi.mocked(initAndPush).mockResolvedValue(storageError("seed rejected"));
    const res = await post("/r2flow-bench?n=2");
    expect(res.status).toBe(500);
    expect(mergeStagedCommits).not.toHaveBeenCalled();
    expect(artifacts.deleted).toEqual(artifacts.created);
  });

  it("500s when the staged merge fails, and still deletes the staged packs", async () => {
    vi.mocked(mergeStagedCommits).mockResolvedValue(storageError("push rejected"));
    const res = await post("/r2flow-bench?n=2");
    expect(res.status).toBe(500);
    expect(r2.store.size).toBe(0);
  });

  it("500s with a fixed body when the project repo cannot be created", async () => {
    artifacts.ns.create.mockRejectedValueOnce(new Error("quota exceeded for account 123"));
    const res = await post("/r2flow-bench?n=1");
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("account 123");
  });

  it("500s when Artifacts throws a non-Error, and tolerates a failing cleanup", async () => {
    artifacts.ns.create.mockRejectedValueOnce("nope");
    artifacts.ns.delete.mockRejectedValue(new Error("delete failed"));
    const res = await post("/r2flow-bench?n=1");
    expect(res.status).toBe(500);
  });
});
