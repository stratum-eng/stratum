/**
 * SI-372: what the workspace routes answer when Stratum's side fails.
 *
 * - A commit whose clone or push the workspace's repository failed is a 502
 *   with the same plain message, not a 400: an agent reads a 400 as "your
 *   request was wrong" and never retries an outage. Refusals of what was sent
 *   stay 4xx.
 * - Every answer carries the request id the route logged with, as
 *   `X-Request-Id`, and a 5xx carries it in its body too.
 * - A create whose record could not be written deletes the fork it made.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authMiddleware } from "../src/middleware/auth";
import { requestIdMiddleware } from "../src/middleware/request-id";
import { workspacesRouter } from "../src/routes/workspaces";
import type { Env, ProjectEntry } from "../src/types";
import { AppError, ExternalServiceError } from "../src/utils/errors";
import { fakeCredential } from "./helpers/fake-credential";

const OWNER_TOKEN = fakeCredential("stratum_user_", "a".repeat(32));

vi.mock("../src/storage/users", () => ({
  getUserByToken: vi.fn(async () => ({
    success: true,
    data: { id: "user_owner", email: "o@x.io", username: "owner" },
  })),
  getUser: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));
vi.mock("../src/storage/agents", () => ({
  getAgentByToken: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));
vi.mock("../src/utils/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/authz")>()),
  canWriteProject: vi.fn(async () => true),
  canWriteWorkspace: vi.fn(async () => true),
}));
vi.mock("../src/services/workspace-lock", () => ({
  workspaceLockRefusal: vi.fn(async () => null),
}));
// Records the request id each route logger was made with, so a test can check
// the one in the answer is the one the failure was logged under.
const loggedRequestIds = vi.hoisted(() => [] as string[]);
vi.mock("../src/utils/logger", async (importActual) => {
  const actual = await importActual<typeof import("../src/utils/logger")>();
  return {
    ...actual,
    createLogger: (context: Record<string, unknown> = {}) => {
      if (typeof context.requestId === "string") loggedRequestIds.push(context.requestId);
      return actual.createLogger(context);
    },
  };
});
vi.mock("../src/storage/deletion", () => ({ isTargetDeleting: vi.fn(async () => false) }));
vi.mock("../src/queue/events", () => ({ emitEvent: vi.fn(async () => undefined) }));
vi.mock("../src/storage/git-ops", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/git-ops")>()),
  freshRepoToken: vi.fn(async () => ({ success: true, data: "tok" })),
  cloneRepo: vi.fn(async () => ({ success: true, data: { fs: {}, dir: "/" } })),
  commitAndPush: vi.fn(async () => ({ success: true, data: "abc123" })),
  pushWorkspaceBranch: vi.fn(async () => ({ success: true, data: undefined })),
}));
vi.mock("../src/storage/index-from-tree", () => ({
  writeIndexFromTree: vi.fn(async () => undefined),
}));
vi.mock("../src/storage/commit-diff", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/commit-diff")>()),
  checkDiffBase: vi.fn(async () => ({ success: true, data: undefined })),
  stageCommitDiff: vi.fn(async () => ({
    success: true,
    data: { added: [], modified: ["a.txt"], deleted: [], renamed: {}, modes: {} },
  })),
}));
vi.mock("../src/storage/commit-uploads", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/commit-uploads")>()),
  takeUpload: vi.fn(async () => ({ success: true, data: { kind: "bundle", text: "AQID" } })),
  deleteUpload: vi.fn(async () => undefined),
}));
vi.mock("../src/storage/commit-bundle", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/commit-bundle")>()),
  decodeBundleBase64: vi.fn(() => new Uint8Array([1, 2, 3])),
  parseBundle: vi.fn(() => ({ pack: new Uint8Array() })),
  scanPack: vi.fn(async () => ({ checksum: "c".repeat(40) })),
  applyBundle: vi.fn(async () => ({
    success: true,
    data: { tip: "b".repeat(40), head: "a".repeat(40), changed: [], commits: 1 },
  })),
}));

import { deleteUpload } from "../src/storage/commit-uploads";
import { cloneRepo, commitAndPush, pushWorkspaceBranch } from "../src/storage/git-ops";

const PROJECT_ID = "0f1e2d3c-4b5a-4978-8765-43210fedcba9";
const HOST = "https://acct.artifacts.cloudflare.net/git/stratum";
const WS_REMOTE = `${HOST}/myws.git`;
const UPLOAD_ID = `upl_${"1".repeat(32)}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const PROJECT: ProjectEntry = {
  id: PROJECT_ID,
  name: "repo",
  slug: "repo",
  namespace: "@owner",
  ownerId: "user_owner",
  ownerType: "user",
  remote: `${HOST}/owner-repo.git`,
  createdAt: new Date().toISOString(),
  visibility: "private",
};

interface KVOptions {
  /** Writes of keys with this prefix throw. */
  failPut?: string;
  /** The failing write lands before it throws. */
  landThenFail?: boolean;
  /**
   * After a failed write, reads of keys with the `failPut` prefix fail: by
   * throwing, or by answering an entry that cannot be parsed.
   */
  rereadFails?: "throw" | "corrupt";
  /** After a failed write, the re-read finds a record that names another repository. */
  rereadFindsOther?: boolean;
}

/** KV over a Map, failing as {@link KVOptions} says. */
function makeKV(opts: KVOptions = {}): KVNamespace {
  const store = new Map<string, string>();
  let putFailed = false;
  return {
    get: async (key: string) => {
      if (putFailed && opts.failPut && key.startsWith(opts.failPut)) {
        if (opts.rereadFails === "throw") throw new Error(`kv read failed near ${key}`);
        if (opts.rereadFails === "corrupt") return "{not json";
        if (opts.rereadFindsOther) {
          const name = key.slice(key.lastIndexOf(":") + 1);
          return JSON.stringify({
            name,
            remote: `${HOST}/someone-else.git`,
            parent: PROJECT_ID,
            createdAt: new Date().toISOString(),
            createdByUserId: "user_other",
          });
        }
      }
      return store.get(key) ?? null;
    },
    put: async (key: string, value: string) => {
      if (opts.failPut && key.startsWith(opts.failPut)) {
        if (opts.landThenFail) store.set(key, value);
        putFailed = true;
        throw new Error(`kv write failed near ${key}`);
      }
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async ({ prefix }: { prefix?: string } = {}) => ({
      keys: [...store.keys()]
        .filter((k) => (prefix ? k.startsWith(prefix) : true))
        .map((name) => ({ name })),
      list_complete: true,
      cacheStatus: null,
    }),
  } as unknown as KVNamespace;
}

function makeArtifacts(deleteError?: Error) {
  const fork = vi.fn(async (name: string) => ({ name, remote: `${HOST}/${name}.git` }));
  const binding = {
    get: vi.fn(async (name: string) => (name === "owner-repo" ? { name, fork } : null)),
    delete: vi.fn(async () => {
      if (deleteError) throw deleteError;
      return true;
    }),
  };
  return binding;
}

async function makeEnv(opts: KVOptions & { deleteError?: Error } = {}) {
  const artifacts = makeArtifacts(opts.deleteError);
  const env = {
    ARTIFACTS: artifacts as unknown as Env["ARTIFACTS"],
    STATE: makeKV(opts),
    DB: {} as D1Database,
  } as Env;
  await env.STATE.put(`project:${PROJECT.namespace}:${PROJECT.slug}`, JSON.stringify(PROJECT));
  return { env, artifacts };
}

async function seedWorkspace(env: Env): Promise<void> {
  await env.STATE.put(
    `workspace:${PROJECT_ID}:myws`,
    JSON.stringify({
      name: "myws",
      remote: WS_REMOTE,
      parent: PROJECT_ID,
      createdAt: new Date().toISOString(),
      createdByUserId: "user_owner",
    }),
  );
}

function makeApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", authMiddleware);
  app.route("/api/workspaces", workspacesRouter);
  return app;
}

async function commit(env: Env, body: Record<string, unknown>): Promise<Response> {
  return await makeApp().fetch(
    new Request("http://localhost/api/workspaces/myws/commit", {
      method: "POST",
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: PROJECT_ID, message: "m", ...body }),
    }),
    env,
  );
}

async function create(env: Env, name: string): Promise<Response> {
  return await makeApp().fetch(
    new Request("http://localhost/api/workspaces/@owner/repo/workspaces", {
      method: "POST",
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    }),
    env,
  );
}

const DIFF = [
  "diff --git a/a.txt b/a.txt",
  "index 45b983b..2f3c1a5 100644",
  "--- a/a.txt",
  "+++ b/a.txt",
  "@@ -1 +1 @@",
  "-hi",
  "+ho",
  "",
].join("\n");

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

const pushFailed = () => new ExternalServiceError("Git", "Failed to push to remote");

/** The body, checked to carry the same request id as the header. */
async function bodyWithId(res: Response): Promise<Record<string, unknown>> {
  const id = res.headers.get("X-Request-Id");
  expect(id).toMatch(UUID);
  const body = (await res.json()) as Record<string, unknown>;
  expect(body.requestId).toBe(id);
  return body;
}

beforeEach(() => {
  // Back to each mock's own implementation, dropping any one-off answer a test
  // queued and did not use.
  vi.resetAllMocks();
  loggedRequestIds.length = 0;
});

describe("a commit's clone or push failing on Stratum's side (SI-372)", () => {
  it("answers a failed clone with 502 and the same plain message", async () => {
    const { env } = await makeEnv();
    await seedWorkspace(env);
    vi.mocked(cloneRepo).mockResolvedValueOnce({
      success: false,
      error: new ExternalServiceError("Git", "Failed to clone repository", new Error("internal")),
    });
    const res = await commit(env, { files: { "a.txt": "hi" } });
    expect(res.status).toBe(502);
    const body = await bodyWithId(res);
    expect(body).toMatchObject({
      error: "Git error: Failed to clone repository",
      code: "ARTIFACTS_ERROR",
    });
    expect(JSON.stringify(body)).not.toContain("internal");
    expect(commitAndPush).not.toHaveBeenCalled();
  });

  it("answers a failed push on the files path with 502", async () => {
    const { env } = await makeEnv();
    await seedWorkspace(env);
    vi.mocked(commitAndPush).mockResolvedValueOnce({ success: false, error: pushFailed() });
    const res = await commit(env, { files: { "a.txt": "hi" } });
    expect(res.status).toBe(502);
    expect(await bodyWithId(res)).toMatchObject({
      error: "Git error: Failed to push to remote",
      code: "ARTIFACTS_ERROR",
    });
  });

  it("answers a failed push on the diff path with 502", async () => {
    const { env } = await makeEnv();
    await seedWorkspace(env);
    vi.mocked(commitAndPush).mockResolvedValueOnce({ success: false, error: pushFailed() });
    const res = await commit(env, { diff: DIFF, base: "a".repeat(40) });
    expect(res.status).toBe(502);
    expect(await bodyWithId(res)).toMatchObject({
      error: "Git error: Failed to push to remote",
      code: "ARTIFACTS_ERROR",
    });
  });

  it("answers a bundle's failed branch push with 502 and keeps the upload for a retry", async () => {
    const { env } = await makeEnv();
    await seedWorkspace(env);
    vi.mocked(pushWorkspaceBranch).mockResolvedValueOnce({ success: false, error: pushFailed() });
    const res = await commit(env, {
      upload: UPLOAD_ID,
      parts: 1,
      sha256: await sha256Hex(new Uint8Array([1, 2, 3])),
    });
    expect(res.status).toBe(502);
    expect(await bodyWithId(res)).toMatchObject({
      error: "Git error: Failed to push to remote",
      code: "ARTIFACTS_ERROR",
    });
    expect(deleteUpload).not.toHaveBeenCalled();
  });

  it("keeps refusing what was sent with a 4xx", async () => {
    const { env } = await makeEnv();
    await seedWorkspace(env);
    vi.mocked(commitAndPush).mockResolvedValueOnce({
      success: false,
      error: new AppError("File big.bin exceeds maximum size of 10 MB", "INVALID_INPUT", 422),
    });
    const res = await commit(env, { files: { "big.bin": "x" } });
    expect(res.status).toBe(400);
    expect(res.headers.get("X-Request-Id")).toMatch(UUID);
    // Only a 5xx body carries the id.
    expect(await res.json()).toEqual({ error: "File big.bin exceeds maximum size of 10 MB" });
  });

  it("keeps a failed stage of a sent path as a 400", async () => {
    const { env } = await makeEnv();
    await seedWorkspace(env);
    vi.mocked(commitAndPush).mockResolvedValueOnce({
      success: false,
      error: new ExternalServiceError("Git", "Failed to stage file: a.txt"),
    });
    const res = await commit(env, { files: { "a.txt": "hi" } });
    expect(res.status).toBe(400);
  });
});

describe("request ids on workspace answers (SI-372)", () => {
  it("puts the request id in a 500's body and header, with the message unchanged", async () => {
    const env = {
      ARTIFACTS: makeArtifacts() as unknown as Env["ARTIFACTS"],
      STATE: makeKV(),
      DB: {} as D1Database,
    } as Env;
    await env.STATE.put("project:@owner:repo", "{not json");
    const res = await create(env, "fresh");
    expect(res.status).toBe(500);
    const text = await res.clone().text();
    expect(text).not.toContain("project:");
    const body = await bodyWithId(res);
    expect(body).toEqual({ error: "Internal error", requestId: body.requestId });
    // The id the route logged the failure under.
    expect(loggedRequestIds).toContain(body.requestId);
  });

  it("gives each request its own id", async () => {
    const { env } = await makeEnv();
    await seedWorkspace(env);
    vi.mocked(cloneRepo).mockResolvedValue({
      success: false,
      error: new ExternalServiceError("Git", "Failed to clone repository"),
    });
    const a = await commit(env, { files: { "a.txt": "hi" } });
    const b = await commit(env, { files: { "a.txt": "hi" } });
    expect(a.headers.get("X-Request-Id")).not.toBe(b.headers.get("X-Request-Id"));
  });

  it("replaces a 5xx body's own request id, so the body and header match", async () => {
    const app = new Hono<{ Bindings: Env }>();
    app.use("*", requestIdMiddleware);
    app.get("/boom", (c) => c.json({ error: "Internal error", requestId: "stale-id" }, 500));
    const res = await app.fetch(new Request("http://localhost/boom"), {} as Env);
    expect(res.status).toBe(500);
    const body = await bodyWithId(res);
    expect(body).toEqual({ error: "Internal error", requestId: res.headers.get("X-Request-Id") });
    expect(body.requestId).not.toBe("stale-id");
  });

  it("puts the header on a success too", async () => {
    const { env } = await makeEnv();
    const res = await create(env, "fresh");
    expect(res.status).toBe(201);
    expect(res.headers.get("X-Request-Id")).toMatch(UUID);
    expect(await res.json()).not.toHaveProperty("requestId");
  });
});

describe("a create whose workspace record could not be written (SI-372)", () => {
  it("deletes the fork it made when the re-read finds no record, and answers 500", async () => {
    const { env, artifacts } = await makeEnv({ failPut: "workspace:" });
    const res = await create(env, "fresh");
    expect(res.status).toBe(500);
    const body = await bodyWithId(res);
    expect(body.error).toBe("Internal error");
    expect(JSON.stringify(body)).not.toContain("kv write failed");
    expect(artifacts.delete).toHaveBeenCalledTimes(1);
    expect(artifacts.delete).toHaveBeenCalledWith("fresh");
  });

  it("still answers 500 when the fork cannot be deleted", async () => {
    const { env, artifacts } = await makeEnv({
      failPut: "workspace:",
      deleteError: new Error("artifacts down"),
    });
    const res = await create(env, "fresh");
    expect(res.status).toBe(500);
    const body = await bodyWithId(res);
    expect(body.error).toBe("Internal error");
    expect(JSON.stringify(body)).not.toContain("artifacts down");
    expect(artifacts.delete).toHaveBeenCalledTimes(1);
  });

  it("keeps the fork when the record landed despite the failed write", async () => {
    const { env, artifacts } = await makeEnv({ failPut: "workspace:", landThenFail: true });
    const res = await create(env, "fresh");
    expect(res.status).toBe(500);
    expect(artifacts.delete).not.toHaveBeenCalled();
  });

  it("keeps the fork when the re-read finds a record naming another repository", async () => {
    const { env, artifacts } = await makeEnv({ failPut: "workspace:", rereadFindsOther: true });
    const res = await create(env, "fresh");
    expect(res.status).toBe(500);
    expect((await bodyWithId(res)).error).toBe("Internal error");
    expect(artifacts.delete).not.toHaveBeenCalled();
  });

  it("keeps the fork when the record cannot be re-read", async () => {
    const { env, artifacts } = await makeEnv({ failPut: "workspace:", rereadFails: "throw" });
    const res = await create(env, "fresh");
    expect(res.status).toBe(500);
    const body = await bodyWithId(res);
    expect(body.error).toBe("Internal error");
    expect(JSON.stringify(body)).not.toContain("kv read failed");
    expect(artifacts.delete).not.toHaveBeenCalled();
  });

  it("keeps the fork when the re-read answers anything but not found", async () => {
    const { env, artifacts } = await makeEnv({ failPut: "workspace:", rereadFails: "corrupt" });
    const res = await create(env, "fresh");
    expect(res.status).toBe(500);
    expect((await bodyWithId(res)).error).toBe("Internal error");
    expect(artifacts.delete).not.toHaveBeenCalled();
  });

  it("deletes nothing when the record is written", async () => {
    const { env, artifacts } = await makeEnv();
    expect((await create(env, "fresh")).status).toBe(201);
    expect(artifacts.delete).not.toHaveBeenCalled();
  });
});
