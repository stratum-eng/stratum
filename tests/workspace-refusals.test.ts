/**
 * SI-366: the workspace routes' refusal and failure paths, where agents write
 * code. Every refusal is checked for what it answers and for what it did not
 * do (no token minted, no clone, no push, no entry written), and every failure
 * part-way through a commit, an update or a delete for the state it leaves.
 *
 * Runs through the real application against SQLite with every migration
 * applied and an in-memory KV. Only the git network steps, the bundle reader,
 * the evaluation dispatcher and org membership are stubbed. A few defensive
 * checks that the auth middleware already makes are reached by mounting the
 * workspaces router on its own with a context the test sets.
 */
import { createHash } from "node:crypto";
import { Hono } from "hono";
import git from "isomorphic-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(),
    cloneRepo: vi.fn(),
    commitAndPush: vi.fn(),
    pushWorkspaceBranch: vi.fn(),
    stageWorkspaceTree: vi.fn(),
    updateWorkspaceFromProject: vi.fn(),
    withDiffBuildSlot: vi.fn(),
    deleteStagedTrees: vi.fn(),
  };
});

vi.mock("../src/storage/commit-bundle", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/commit-bundle")>();
  return { ...actual, parseBundle: vi.fn(), scanPack: vi.fn(), applyBundle: vi.fn() };
});

vi.mock("../src/services/evaluation-run", async (importActual) => {
  const actual = await importActual<typeof import("../src/services/evaluation-run")>();
  return { ...actual, dispatchEvaluationRun: vi.fn() };
});

// usr_reader can read the org's projects; usr_orgw and usr_orgw2 can write
// them; everyone else is outside the org.
vi.mock("../src/storage/orgs", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/orgs")>();
  return (await import("./helpers/org-access-mock")).withOrgAccess({
    ...actual,
    getOrgAccessLevel: vi.fn(async (_db: unknown, _logger: unknown, _orgId: string, uid: string) =>
      uid === "usr_reader" ? "read" : uid === "usr_orgw" || uid === "usr_orgw2" ? "write" : "none",
    ),
  });
});

import app from "../src/index";
import { workspacesRouter } from "../src/routes/workspaces";
import { dispatchEvaluationRun } from "../src/services/evaluation-run";
import { createAgent } from "../src/storage/agents";
import { createApiToken } from "../src/storage/api-tokens";
import * as bundles from "../src/storage/commit-bundle";
import { writeFlagDocument } from "../src/storage/flag-store";
import * as gitOps from "../src/storage/git-ops";
import { MemoryFS } from "../src/storage/memory-fs";
import { markWorkspaceDeleting } from "../src/storage/workspace-deletions";
import type { Env, ProjectEntry, WorkspaceEntry } from "../src/types";
import { PROJECT_READ_ONLY_MESSAGE } from "../src/utils/authz";
import { hashToken } from "../src/utils/crypto";
import { AppError, ExternalServiceError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { err, ok } from "../src/utils/result";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const actualGitOps =
  await vi.importActual<typeof import("../src/storage/git-ops")>("../src/storage/git-ops");
const actualBundles = await vi.importActual<typeof import("../src/storage/commit-bundle")>(
  "../src/storage/commit-bundle",
);

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const ORIGIN = "https://stratum.test";
const OWNER = "usr_owner";
const OTHER = "usr_other";
const READER = "usr_reader";
const ORG_WRITER = "usr_orgw";
const ORG_WRITER2 = "usr_orgw2";
const OWNER_TOKEN = fakeCredential("stratum_user_", "0123456789abcdef0123456789abcdef");
const OTHER_TOKEN = fakeCredential("stratum_user_", "f".repeat(32));
const READER_TOKEN = fakeCredential("stratum_user_", "e".repeat(32));
const ORG_WRITER_TOKEN = fakeCredential("stratum_user_", "d".repeat(32));
const ORG_WRITER2_TOKEN = fakeCredential("stratum_user_", "c".repeat(32));

const PROJECT_ID = "0f1e2d3c-4b5a-4978-8765-43210fedcba9";
const OTHER_PROJECT_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const ORG_PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const DIR = "/";
const author = { name: "t", email: "t@x.com", timestamp: 1_700_000_000, timezoneOffset: 0 };

const cloneRepo = vi.mocked(gitOps.cloneRepo);
const commitAndPush = vi.mocked(gitOps.commitAndPush);
const freshRepoToken = vi.mocked(gitOps.freshRepoToken);
const pushWorkspaceBranch = vi.mocked(gitOps.pushWorkspaceBranch);
const stageWorkspaceTree = vi.mocked(gitOps.stageWorkspaceTree);
const updateWorkspace = vi.mocked(gitOps.updateWorkspaceFromProject);
const withDiffBuildSlot = vi.mocked(gitOps.withDiffBuildSlot);
const deleteStagedTrees = vi.mocked(gitOps.deleteStagedTrees);
const parseBundle = vi.mocked(bundles.parseBundle);
const scanPack = vi.mocked(bundles.scanPack);
const applyBundle = vi.mocked(bundles.applyBundle);
const dispatch = vi.mocked(dispatchEvaluationRun);

// ── Environment ──────────────────────────────────────────────────────────

/** Storage faults a test turns on: a matching call rejects. */
interface Faults {
  kvGet: RegExp | null;
  kvPut: RegExp | null;
  kvDelete: RegExp | null;
  kvList: RegExp | null;
  sql: ((sql: string) => boolean) | null;
  batch: ((statements: unknown[]) => Promise<unknown>) | null;
}

let faults: Faults;
let env: Env;
let kvStore: Map<string, string>;
let forkedNames: Set<string>;
let forkError: unknown;
let artifactsDelete: ReturnType<typeof vi.fn>;

function faultyKV(): KVNamespace & { store: Map<string, string> } {
  const kv = makeFakeKV();
  const { get, put, delete: del, list } = kv;
  const down = () => Promise.reject(new Error("kv unavailable at storage-node-7"));
  return Object.assign(kv, {
    get: (key: string) => (faults.kvGet?.test(key) ? down() : get(key)),
    put: (key: string, value: string, opts?: unknown) =>
      faults.kvPut?.test(key)
        ? down()
        : (put as (...a: unknown[]) => Promise<void>)(key, value, opts),
    delete: (key: string) => (faults.kvDelete?.test(key) ? down() : del(key)),
    list: (opts?: { prefix?: string }) =>
      faults.kvList?.test(opts?.prefix ?? "") ? down() : list(opts),
  });
}

function faultyDB(db: D1Database): D1Database {
  const failing = {
    bind: () => failing,
    run: () => Promise.reject(new Error("D1_ERROR: database is locked")),
    all: () => Promise.reject(new Error("D1_ERROR: database is locked")),
    first: () => Promise.reject(new Error("D1_ERROR: database is locked")),
    raw: () => Promise.reject(new Error("D1_ERROR: database is locked")),
  };
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => (faults.sql?.(sql) ? failing : target.prepare(sql));
      }
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) =>
          faults.batch ? faults.batch(statements) : target.batch(statements);
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function project(
  id: string,
  namespace: string,
  slug: string,
  owner: { type: "user" | "org"; id: string },
): ProjectEntry {
  return {
    id,
    name: slug,
    slug,
    namespace,
    ownerId: owner.id,
    ownerType: owner.type,
    remote: `https://acct.artifacts.cloudflare.net/git/${namespace}/${slug}.git`,
    createdAt: "2026-12-01T00:00:00.000Z",
    visibility: "private",
  };
}

const MINE = project(PROJECT_ID, "@owner", "mine", { type: "user", id: OWNER });
const THEIRS = project(OTHER_PROJECT_ID, "@other", "theirs", { type: "user", id: OTHER });
const ORG = project(ORG_PROJECT_ID, "@acme", "repo", { type: "org", id: "org_1" });

function workspace(p: ProjectEntry, name: string, createdBy: string): WorkspaceEntry {
  return {
    name,
    remote: `https://acct.artifacts.cloudflare.net/git/${p.namespace}/${p.slug}-${name}.git`,
    parent: p.id,
    createdAt: "2026-12-01T00:00:00.000Z",
    branchName: name,
    createdByUserId: createdBy,
  };
}

const WS = workspace(MINE, "ws", OWNER);
const wsKey = (projectId: string, name: string) => `workspace:${projectId}:${name}`;

async function putProject(p: ProjectEntry): Promise<void> {
  await env.STATE.put(`project:${p.namespace}:${p.slug}`, JSON.stringify(p));
  await env.STATE.put(
    `project-id:${p.id}`,
    JSON.stringify({ namespace: p.namespace, slug: p.slug }),
  );
}

async function putChange(id: string, ws: string, status: string, baseSha: string | null = null) {
  await env.DB.prepare(
    "INSERT INTO changes (id, project, project_id, workspace, status, created_at, base_sha) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, "@owner/mine", PROJECT_ID, ws, status, new Date().toISOString(), baseSha)
    .run();
}

async function markProjectDeleting(projectId: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO deletion_jobs (id, kind, target, state, created_at) VALUES (?, 'project', ?, 'pending', ?)",
  )
    .bind(`del_${projectId.slice(0, 8)}`, JSON.stringify({ projectId }), new Date().toISOString())
    .run();
}

/** A workspace clone holding one commit with `a.txt` and `run.sh`. */
async function workspaceRepo(): Promise<{ fs: gitOps.NodeFS; head: string; tree: string }> {
  const fs = new MemoryFS().toNodeFS() as unknown as gitOps.NodeFS;
  const gfs = fs as unknown as Parameters<typeof git.init>[0]["fs"];
  await git.init({ fs: gfs, dir: DIR, defaultBranch: "main" });
  for (const [path, text] of Object.entries({
    "a.txt": "one\ntwo\nthree\n",
    "run.sh": "#!/bin/sh\n",
  })) {
    await fs.promises.writeFile(`/${path}`, text);
    await git.add({ fs: gfs, dir: DIR, filepath: path });
  }
  const head = await git.commit({ fs: gfs, dir: DIR, message: "base", author });
  const { commit } = await git.readCommit({ fs: gfs, dir: DIR, oid: head });
  return { fs, head, tree: commit.tree };
}

const NEW_SHA = "9".repeat(40);

async function blobOid(text: string): Promise<string> {
  return (await git.hashBlob({ object: text })).oid;
}

beforeEach(async () => {
  faults = { kvGet: null, kvPut: null, kvDelete: null, kvList: null, sql: null, batch: null };
  forkedNames = new Set();
  forkError = undefined;
  const made = makeSqliteD1();
  const kv = faultyKV();
  kvStore = kv.store;
  artifactsDelete = vi.fn(async () => {});
  env = {
    DB: faultyDB(made.db),
    STATE: kv,
    ARTIFACTS: {
      delete: artifactsDelete,
      get: vi.fn(async (name: string) => {
        if (forkedNames.has(name)) return null;
        return {
          fork: async (forkName: string) => {
            forkedNames.add(forkName);
            if (forkError !== undefined) throw forkError;
            return { remote: `https://acct.artifacts.cloudflare.net/git/@owner/${forkName}.git` };
          },
        };
      }),
    },
  } as unknown as Env;
  for (const [id, username, token] of [
    [OWNER, "owner", OWNER_TOKEN],
    [OTHER, "other", OTHER_TOKEN],
    [READER, "reader", READER_TOKEN],
    [ORG_WRITER, "orgw", ORG_WRITER_TOKEN],
    [ORG_WRITER2, "orgw2", ORG_WRITER2_TOKEN],
  ] as const) {
    await made.db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(token))
      .run();
  }
  for (const p of [MINE, THEIRS, ORG]) await putProject(p);
  await env.STATE.put(wsKey(PROJECT_ID, "ws"), JSON.stringify(WS));
  await env.STATE.put(
    wsKey(OTHER_PROJECT_ID, "tws"),
    JSON.stringify(workspace(THEIRS, "tws", OTHER)),
  );
  await env.STATE.put(
    wsKey(ORG_PROJECT_ID, "orgws"),
    JSON.stringify(workspace(ORG, "orgws", ORG_WRITER)),
  );

  vi.clearAllMocks();
  freshRepoToken.mockResolvedValue(ok("test-artifacts-token"));
  const repo = await workspaceRepo();
  cloneRepo.mockResolvedValue(ok({ fs: repo.fs, dir: DIR }));
  commitAndPush.mockResolvedValue(ok(NEW_SHA));
  pushWorkspaceBranch.mockResolvedValue(ok(undefined));
  stageWorkspaceTree.mockResolvedValue(err(new AppError("not staged", "SKIP", 500)));
  updateWorkspace.mockResolvedValue(
    ok({ status: "up-to-date", head: "a".repeat(40), projectTip: "a".repeat(40) }),
  );
  withDiffBuildSlot.mockImplementation(actualGitOps.withDiffBuildSlot);
  deleteStagedTrees.mockResolvedValue(0);
  parseBundle.mockImplementation(
    () =>
      ({
        refs: [{ name: "refs/heads/main", oid: NEW_SHA }],
        prerequisites: [],
        pack: new Uint8Array(32),
      }) as unknown as ReturnType<typeof bundles.parseBundle>,
  );
  scanPack.mockResolvedValue({ objects: 1, checksum: "0".repeat(40) });
  applyBundle.mockResolvedValue(
    ok({ tip: NEW_SHA, head: repo.head, changed: ["a.txt"], commits: 1 }) as Awaited<
      ReturnType<typeof bundles.applyBundle>
    >,
  );
  dispatch.mockResolvedValue({ mode: "queued" } as Awaited<
    ReturnType<typeof dispatchEvaluationRun>
  >);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Calling the app ──────────────────────────────────────────────────────

interface CallOptions {
  method?: string;
  token?: string | null;
  body?: unknown;
  rawBody?: string;
  ctx?: ExecutionContext;
}

async function call(path: string, opts: CallOptions = {}): Promise<Response> {
  const token = opts.token === undefined ? OWNER_TOKEN : opts.token;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const body = opts.rawBody ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
  return app.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: opts.method ?? "POST",
      headers,
      ...(body !== undefined ? { body } : {}),
    }),
    env,
    opts.ctx,
  );
}

const commit = (body: Record<string, unknown>, token?: string, name = "ws") =>
  call(`/api/workspaces/${name}/commit`, {
    body: { projectId: PROJECT_ID, message: "m", ...body },
    ...(token !== undefined ? { token } : {}),
  });

async function errorOf(res: Response): Promise<{ error: string; code?: string }> {
  return (await res.json()) as { error: string; code?: string };
}

/** Nothing that writes to the workspace's repository ran. */
function expectNoGitWork(): void {
  expect(freshRepoToken).not.toHaveBeenCalled();
  expect(cloneRepo).not.toHaveBeenCalled();
  expect(commitAndPush).not.toHaveBeenCalled();
  expect(pushWorkspaceBranch).not.toHaveBeenCalled();
}

/** The workspace's record is exactly as the test stored it. */
function expectWorkspaceKept(): void {
  expect(JSON.parse(kvStore.get(wsKey(PROJECT_ID, "ws")) ?? "null")).toEqual(WS);
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** The router alone, with the auth context a test sets (for checks the middleware makes first). */
function bare(vars: Record<string, unknown>) {
  const router = new Hono<{ Bindings: Env }>();
  router.use("*", async (c, next) => {
    for (const [key, value] of Object.entries(vars)) {
      (c.set as (key: string, value: unknown) => void)(key, value);
    }
    await next();
  });
  router.route("/api/workspaces", workspacesRouter);
  return (method: string, path: string, body?: unknown) =>
    router.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    );
}

// ── Commit: refused before any git work ─────────────────────────────────

describe("POST /:name/commit refuses a malformed commit before any git work", () => {
  it("refuses a commit that changes nothing", async () => {
    const res = await commit({ files: {} });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toContain("give at least one of");
    expectNoGitWork();
  });

  it("refuses a blank message", async () => {
    const res = await commit({ files: { "a.txt": "x" }, message: "   " });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toBe("message is required");
    expectNoGitWork();
  });

  it("refuses an empty diff", async () => {
    const res = await commit({ diff: "", base: "a".repeat(40) });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toContain("diff must be the text of");
    expectNoGitWork();
  });

  it("refuses a diff sent beside files", async () => {
    const res = await commit({ diff: "x", base: "a".repeat(40), files: { "a.txt": "x" } });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toContain("send diff alone");
  });

  it("refuses a diff with no base, and a sha256 that is not 64 hex digits", async () => {
    const noBase = await commit({ diff: "diff --git a/a b/a\n" });
    expect((await errorOf(noBase)).error).toContain("base is required with diff");
    const badSha = await commit({
      diff: "diff --git a/a b/a\n",
      base: "a".repeat(40),
      sha256: "zz",
    });
    expect(badSha.status).toBe(400);
    expect((await errorOf(badSha)).error).toContain("sha256 must be 64 hex digits");
    expectNoGitWork();
  });

  it("refuses a diff whose sha256 does not match its text", async () => {
    const res = await commit({
      diff: "diff --git a/a.txt b/a.txt\n",
      base: "a".repeat(40),
      sha256: "0".repeat(64),
    });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toContain("arrived changed in transit");
    expectNoGitWork();
  });

  it("says in plain words why a diff could not be read", async () => {
    const res = await commit({ diff: "--- a/a.txt\n+++ b/a.txt\n", base: "a".repeat(40) });
    expect(res.status).toBe(400);
    const { error } = await errorOf(res);
    expect(error).toMatch(/^the diff could not be read: line 1 of the diff should start with/);
    expect(error).toContain("git diff --binary");
    expectNoGitWork();
  });

  it.each([
    ["a parent-directory path", "../outside.txt"],
    ["an absolute path", "/etc/passwd"],
    ["a path inside .git", ".git/config"],
  ])("refuses a diff that writes %s", async (_label, path) => {
    const diff = [
      `diff --git a/${path} b/${path}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${path}`,
      "@@ -0,0 +1 @@",
      "+x",
      "",
    ].join("\n");
    const res = await commit({ diff, base: "a".repeat(40) });
    expect(res.status).toBe(400);
    expectNoGitWork();
  });

  it.each([
    ["files", { files: { "../outside.txt": "x" } }],
    ["files", { files: { "/etc/passwd": "x" } }],
    ["files", { files: { ".git/hooks/post-checkout": "x" } }],
    ["delete", { delete: ["../a.txt"] }],
    ["rename", { rename: { "a.txt": ".git/config" } }],
    ["patch", { patch: { "/a.txt": "@@ -1 +1 @@\n-a\n+b\n" } }],
    ["mode", { mode: { "../run.sh": "100755" } }],
  ])("refuses a path outside the repository in %s", async (_field, body) => {
    const res = await commit(body);
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toMatch(/repo-relative|inside \.git/);
    expectNoGitWork();
  });

  it("refuses a file over the per-file limit, naming the git remote as the way to send it", async () => {
    const res = await commit({ files: { "big.bin": "a".repeat(gitOps.MAX_FILE_BYTES + 1) } });
    expect(res.status).toBe(400);
    const { error } = await errorOf(res);
    expect(error).toContain("file big.bin is");
    expect(error).toContain("per-file limit");
    expectNoGitWork();
  });

  it("refuses a diff over the commit size limit", async () => {
    const res = await commit({ diff: "d".repeat(26 * 1024 * 1024), base: "a".repeat(40) });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toContain("commit payload too large");
    expectNoGitWork();
  });

  it("counts deleted paths and patches against the commit size limit", async () => {
    const longPath = (c: string) => `${c.repeat(13 * 1024 * 1024)}.txt`;
    const deletes = await commit({ delete: [longPath("a"), longPath("b")] });
    expect(deletes.status).toBe(400);
    expect((await errorOf(deletes)).error).toContain("commit payload too large");

    const patch = `@@ -1 +1 @@\n-${"p".repeat(9 * 1024 * 1024)}\n`;
    const patches = await commit({ patch: { "a.txt": patch, "b.txt": patch, "c.txt": patch } });
    expect(patches.status).toBe(400);
    expect((await errorOf(patches)).error).toContain("commit payload too large");
    expectNoGitWork();
  });
});

describe("POST /:name/commit with an upload refuses bad fields before reading it", () => {
  const upload = `upl_${"a".repeat(32)}`;

  it.each([
    ["a base that is not a commit id", { base: "nothex" }, "base must be a commit id"],
    ["an empty ref", { ref: "" }, "ref must be the name of one ref"],
    ["a ref that is not a string", { ref: 7 }, "ref must be the name of one ref"],
    ["an overlong ref", { ref: "r".repeat(256) }, "ref must be the name of one ref"],
  ])("refuses %s", async (_label, extra, message) => {
    const res = await commit({ upload, parts: 1, sha256: "0".repeat(64), ...extra });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toContain(message);
    expectNoGitWork();
  });
});

// ── Commit: who may write ────────────────────────────────────────────────

describe("POST /:name/commit refuses a caller who may not write the workspace", () => {
  const files = { files: { "a.txt": "x" } };

  it("answers 404 for a workspace that was deleted", async () => {
    await env.STATE.delete(wsKey(PROJECT_ID, "ws"));
    const res = await commit(files);
    expect(res.status).toBe(404);
    expectNoGitWork();
  });

  it("answers the same 404 when the workspace's project is gone or cannot be read", async () => {
    await env.STATE.put(
      wsKey(PROJECT_ID, "orphan"),
      JSON.stringify({ ...WS, name: "orphan", parent: "33333333-3333-4333-8333-333333333333" }),
    );
    const gone = await commit(files, undefined, "orphan");
    expect(gone.status).toBe(404);
    expect((await errorOf(gone)).error).toBe("Workspace 'orphan' not found");

    // The id index misses, and the scan that would find the project fails.
    await env.STATE.delete(`project-id:${PROJECT_ID}`);
    faults.kvList = /^project:/;
    const unreadable = await commit(files);
    expect(unreadable.status).toBe(404);
    expect((await errorOf(unreadable)).error).toBe("Workspace 'ws' not found");
    expectNoGitWork();
  });

  it("tells a read-only org member, and their agent, how to get write access", async () => {
    const body = { projectId: ORG_PROJECT_ID, message: "m", files: { "a.txt": "x" } };
    const res = await call("/api/workspaces/orgws/commit", { token: READER_TOKEN, body });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: PROJECT_READ_ONLY_MESSAGE,
      code: "PROJECT_READ_ONLY",
    });

    const agent = await createAgent(env.DB, READER, "builder", logger);
    if (!agent.success) throw agent.error;
    const viaAgent = await call("/api/workspaces/orgws/commit", {
      token: agent.data.plaintext,
      body,
    });
    expect(viaAgent.status).toBe(403);
    expect((await errorOf(viaAgent)).code).toBe("PROJECT_READ_ONLY");
    expectNoGitWork();
  });

  it("answers 404 to an org writer committing to another member's workspace", async () => {
    const res = await call("/api/workspaces/orgws/commit", {
      token: ORG_WRITER2_TOKEN,
      body: { projectId: ORG_PROJECT_ID, message: "m", files: { "a.txt": "x" } },
    });
    expect(res.status).toBe(404);
    expectNoGitWork();
  });

  it("answers 404 to a user, and to their agent, committing to a workspace of another user's project", async () => {
    const res = await commit(files, OTHER_TOKEN);
    expect(res.status).toBe(404);
    expect((await errorOf(res)).error).toBe("Workspace 'ws' not found");

    const agent = await createAgent(env.DB, OTHER, "builder", logger);
    if (!agent.success) throw agent.error;
    const viaAgent = await commit(files, agent.data.plaintext);
    expect(viaAgent.status).toBe(404);

    // The owner naming the other project's id finds nothing of theirs either.
    const crossed = await call("/api/workspaces/tws/commit", {
      body: { projectId: OTHER_PROJECT_ID, message: "m", files: { "a.txt": "x" } },
    });
    expect(crossed.status).toBe(404);
    expectNoGitWork();
  });

  it("refuses a commit to a locked workspace", async () => {
    await putChange("chg_rejected", "ws", "rejected");
    const res = await commit(files);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect((await errorOf(res)).code).toBe("WORKSPACE_LOCKED");
    expectNoGitWork();
  });
});

// ── Commit: failures part-way ────────────────────────────────────────────

describe("POST /:name/commit failing part-way leaves the workspace as it was", () => {
  it("answers a bare 500 when the write token cannot be minted, and clones nothing", async () => {
    freshRepoToken.mockResolvedValue(
      err(new ExternalServiceError("Artifacts", "token mint failed for acct-1234")),
    );
    const res = await commit({ files: { "a.txt": "x" } });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error", requestId: expect.any(String) });
    expect(cloneRepo).not.toHaveBeenCalled();
    expect(commitAndPush).not.toHaveBeenCalled();
    expectWorkspaceKept();
  });

  it("stops at a failed clone without pushing, staging or naming the cause", async () => {
    cloneRepo.mockResolvedValue(
      err(
        new ExternalServiceError(
          "Git",
          "Failed to clone repository",
          new Error("ECONNRESET 10.0.0.7"),
        ),
      ),
    );
    const res = await commit({ files: { "a.txt": "x" } });
    expect(res.ok).toBe(false);
    const text = await res.text();
    expect(text).not.toContain("10.0.0.7");
    expect(text).not.toContain("test-artifacts-token");
    expect(commitAndPush).not.toHaveBeenCalled();
    expect(stageWorkspaceTree).not.toHaveBeenCalled();
    expectWorkspaceKept();
  });

  it("stops at a failed push without staging the tree it did not land", async () => {
    commitAndPush.mockResolvedValue(
      err(
        new ExternalServiceError("Git", "Failed to push to remote", new Error("503 from 10.0.0.7")),
      ),
    );
    await writeFlagDocument(env.STATE, "repo-do-enabled", { value: true });
    env.REPO_OBJECTS = { put: vi.fn(), delete: vi.fn() } as unknown as R2Bucket;
    const res = await commit({ files: { "a.txt": "x" } });
    expect(res.ok).toBe(false);
    expect(await res.text()).not.toContain("10.0.0.7");
    expect(stageWorkspaceTree).not.toHaveBeenCalled();
    expectWorkspaceKept();
  });

  it("refuses a mode for a path that is neither in the workspace nor in the commit", async () => {
    const res = await commit({ mode: { "missing.sh": "100755" } });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toContain("missing.sh is not a file in the workspace");
    expect(commitAndPush).not.toHaveBeenCalled();
  });

  it("commits even when staging its tree for the merge path fails", async () => {
    await writeFlagDocument(env.STATE, "repo-do-enabled", { value: true });
    env.REPO_OBJECTS = { put: vi.fn(), delete: vi.fn() } as unknown as R2Bucket;
    const res = await commit({ files: { "a.txt": "x" } });
    expect(res.status).toBe(200);
    expect(stageWorkspaceTree).toHaveBeenCalledTimes(1);
    expect(env.REPO_OBJECTS.put).not.toHaveBeenCalled();
  });

  it("stages the tree and its sha-keyed copy when no delete is under way", async () => {
    await writeFlagDocument(env.STATE, "repo-do-enabled", { value: true });
    stageWorkspaceTree.mockResolvedValue(
      ok({ treeOid: "t".repeat(40), objectCount: 3, value: new Uint8Array([1, 2, 3]) }),
    );
    const bucket = { put: vi.fn(async () => undefined), delete: vi.fn(async () => undefined) };
    env.REPO_OBJECTS = bucket as unknown as R2Bucket;
    const res = await commit({ files: { "a.txt": "x" } });
    expect(res.status).toBe(200);
    expect(bucket.put).toHaveBeenCalledWith(
      gitOps.stagedTreeShaKey(PROJECT_ID, "ws", NEW_SHA),
      new Uint8Array([1, 2, 3]),
    );
    expect(bucket.delete).not.toHaveBeenCalled();
  });

  it.each([
    ["Error", (m: string) => new Error(m)],
    ["string", (m: string) => m],
  ])(
    "commits, then takes back trees staged while the workspace was being deleted (%s failures)",
    async (_kind, failure) => {
      await writeFlagDocument(env.STATE, "repo-do-enabled", { value: true });
      stageWorkspaceTree.mockResolvedValue(
        ok({ treeOid: "t".repeat(40), objectCount: 3, value: new Uint8Array([1, 2, 3]) }),
      );
      const reject = (m: string) => vi.fn(() => Promise.reject(failure(m)));
      const bucket = { put: reject("sha put"), delete: reject("bucket delete") };
      const stub = { stageTree: reject("stage tree"), gcStagedTrees: reject("gc") };
      env.REPO_OBJECTS = bucket as unknown as R2Bucket;
      (env as unknown as Record<string, unknown>).REPO_DO = {
        idFromName: () => "do-id",
        get: () => stub,
      };
      // A delete of this workspace started while the commit was in flight.
      await markWorkspaceDeleting(env.DB, wsKey(PROJECT_ID, "ws"), WS.createdAt);

      const res = await commit({ files: { "a.txt": "x" } });
      expect(res.status).toBe(200);
      expect((await res.json()) as { commit: string }).toMatchObject({ commit: NEW_SHA });
      expect(bucket.put).toHaveBeenCalledTimes(1);
      expect(stub.stageTree).toHaveBeenCalledTimes(1);
      expect(bucket.delete).toHaveBeenCalledWith([
        gitOps.stagedTreeKey(PROJECT_ID, "ws"),
        gitOps.stagedTreeShaKey(PROJECT_ID, "ws", NEW_SHA),
      ]);
      expect(stub.gcStagedTrees).toHaveBeenCalledWith(["ws"]);
    },
  );
});

// ── Commit: a whole git diff against the real workspace head ────────────

describe("POST /:name/commit with a diff", () => {
  const edit = async (from: string, to: string) =>
    [
      "diff --git a/a.txt b/a.txt",
      `index ${(await blobOid("one\ntwo\nthree\n")).slice(0, 7)}..${(await blobOid(`one\n${to}\nthree\n`)).slice(0, 7)} 100644`,
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,3 +1,3 @@",
      " one",
      `-${from}`,
      `+${to}`,
      " three",
      "",
    ].join("\n");

  async function repoHead(): Promise<{ head: string; tree: string }> {
    const repo = await workspaceRepo();
    cloneRepo.mockResolvedValue(ok({ fs: repo.fs, dir: DIR }));
    return { head: repo.head, tree: repo.tree };
  }

  it("lands a diff made against the head, cloning without a checkout", async () => {
    const { head: base } = await repoHead();
    const res = await commit({ diff: await edit("two", "TWO"), base });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { commit: string; filesChanged: string[]; diff: unknown };
    expect(body.commit).toBe(NEW_SHA);
    expect(body.filesChanged).toEqual(["a.txt"]);
    expect(cloneRepo.mock.calls[0]?.[3]).toMatchObject({ noCheckout: true });
    expect(commitAndPush).toHaveBeenCalledTimes(1);
  });

  it("accepts the head's tree as the base", async () => {
    const { tree } = await repoHead();
    const res = await commit({ diff: await edit("two", "TWO"), base: tree.slice(0, 12) });
    expect(res.status).toBe(200);
  });

  it("refuses a stale base with 409 STALE_BASE and pushes nothing", async () => {
    await repoHead();
    const res = await commit({ diff: await edit("two", "TWO"), base: "b".repeat(40) });
    expect(res.status).toBe(409);
    const body = await errorOf(res);
    expect(body.code).toBe("STALE_BASE");
    expect(body.error).toContain("the workspace head is commit");
    expect(commitAndPush).not.toHaveBeenCalled();
    expectWorkspaceKept();
  });

  it("says which file a diff that does not apply fails on, and pushes nothing", async () => {
    const { head: base } = await repoHead();
    const res = await commit({ diff: await edit("zwei", "TWO"), base });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toContain("a.txt");
    expect(commitAndPush).not.toHaveBeenCalled();
  });

  it("answers 500 when the workspace head cannot be read", async () => {
    cloneRepo.mockResolvedValue(ok({ fs: new MemoryFS().toNodeFS(), dir: DIR }));
    const res = await commit({ diff: await edit("two", "TWO"), base: "a".repeat(40) });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error", requestId: expect.any(String) });
    expect(commitAndPush).not.toHaveBeenCalled();
  });

  it("stops at a failed push and stages nothing", async () => {
    const { head: base } = await repoHead();
    commitAndPush.mockResolvedValue(
      err(new ExternalServiceError("Git", "Failed to push to remote")),
    );
    const res = await commit({ diff: await edit("two", "TWO"), base });
    expect(res.ok).toBe(false);
    expect(stageWorkspaceTree).not.toHaveBeenCalled();
  });

  it("answers with what landed, read back from the commit", async () => {
    const { head: base } = await repoHead();
    commitAndPush.mockImplementation(async (fs, dir, _remote, _token, _writes, message) =>
      ok(await git.commit({ fs: fs as never, dir, message, author })),
    );
    const res = await commit({ diff: await edit("two", "TWO"), base });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { landed?: { paths: Array<{ path: string }> } };
    expect(body.landed?.paths.map((p) => p.path)).toEqual(["a.txt"]);
  });

  it("answers a bare 500 when the staged index cannot be read back, and pushes nothing", async () => {
    const repo = await workspaceRepo();
    const promises = new Proxy(repo.fs.promises, {
      get(target, prop) {
        const value = Reflect.get(target, prop) as unknown;
        if (typeof value !== "function") return value;
        if (prop !== "readFile") return value.bind(target);
        return (path: string, ...rest: unknown[]) =>
          String(path).endsWith(".git/index")
            ? Promise.reject(new Error("EIO reading /var/stratum/index"))
            : value.call(target, path, ...rest);
      },
    });
    cloneRepo.mockResolvedValue(ok({ fs: { ...repo.fs, promises } as gitOps.NodeFS, dir: DIR }));
    const res = await commit({ diff: await edit("two", "TWO"), base: repo.head });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error", requestId: expect.any(String) });
    expect(commitAndPush).not.toHaveBeenCalled();
  });
});

// ── Commit parts and uploads ─────────────────────────────────────────────

describe("POST /:name/commit-parts", () => {
  const part = (body: Record<string, unknown>, token?: string, name = "ws") =>
    call(`/api/workspaces/${name}/commit-parts`, {
      body: {
        projectId: PROJECT_ID,
        kind: "diff",
        part: 1,
        data: "x",
        sha256: sha256("x"),
        ...body,
      },
      ...(token !== undefined ? { token } : {}),
    });

  it.each([
    ["a bad workspace name", {}, "bad.name", "invalid workspace name"],
    ["a project id that is not a UUID", { projectId: "p1" }, "ws", "projectId must be a UUID"],
    ["an upload id it did not issue", { upload: "nope" }, "ws", "upload must be the id"],
    ["an unknown kind", { kind: "tarball" }, "ws", 'kind must be "diff"'],
    ["a part that is not a number", { part: "1" }, "ws", "part must be the part's number"],
    ["data that is not text", { data: 5 }, "ws", "data must be the part's text"],
    ["no sha256", { sha256: undefined }, "ws", "sha256 must be the sha256"],
  ])("refuses %s", async (_label, body, name, message) => {
    const res = await part(body, undefined, name);
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toContain(message);
  });

  it("refuses a part body over the size limit", async () => {
    const res = await call("/api/workspaces/ws/commit-parts", {
      rawBody: JSON.stringify({ projectId: PROJECT_ID, data: "x".repeat(7 * 1024 * 1024) }),
    });
    expect(res.status).toBe(413);
  });

  it("refuses a caller who may not write the workspace, a read-only member included", async () => {
    expect((await part({}, OTHER_TOKEN)).status).toBe(404);
    const reader = await part({ projectId: ORG_PROJECT_ID }, READER_TOKEN, "orgws");
    expect(reader.status).toBe(403);
    expect((await errorOf(reader)).code).toBe("PROJECT_READ_ONLY");
  });

  it("answers 404 for an upload that does not exist, and 400 for a part it cannot take", async () => {
    const missing = await part({ upload: `upl_${"b".repeat(32)}` });
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).code).toBe("NOT_FOUND");

    const mismatched = await part({ sha256: "0".repeat(64) });
    expect(mismatched.status).toBe(400);
  });

  it("answers a bare 500 when the part cannot be stored", async () => {
    faults.sql = (sql) => sql.includes("INSERT OR IGNORE INTO commit_upload_parts");
    const res = await part({});
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error", requestId: expect.any(String) });
  });
});

describe("POST /:name/commit finishing an upload", () => {
  async function upload(kind: "diff" | "bundle", data: string): Promise<string> {
    const res = await call("/api/workspaces/ws/commit-parts", {
      body: { projectId: PROJECT_ID, kind, part: 1, data, sha256: sha256(data) },
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { upload: string }).upload;
  }

  const finish = (id: string, body: Record<string, unknown>) =>
    commit({ upload: id, parts: 1, message: undefined, ...body });

  const BUNDLE = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const bundleText = Buffer.from(BUNDLE).toString("base64");

  async function uploadRows(id: string): Promise<number> {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM commit_upload_parts WHERE upload_id = ?",
    )
      .bind(id)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  it("answers 404 for an upload that is not there and 400 for a wrong part count", async () => {
    const missing = await finish(`upl_${"c".repeat(32)}`, { sha256: "0".repeat(64) });
    expect(missing.status).toBe(404);

    const id = await upload("diff", "diff --git a/a b/a\n");
    const short = await finish(id, { parts: 2, sha256: "0".repeat(64) });
    expect(short.status).toBe(400);
    expectNoGitWork();
  });

  it("answers a bare 500 when the upload cannot be read", async () => {
    const id = await upload("diff", "diff --git a/a b/a\n");
    faults.sql = (sql) => sql.includes("commit_upload_parts");
    const res = await finish(id, { sha256: "0".repeat(64) });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error", requestId: expect.any(String) });
    expectNoGitWork();
  });

  it("refuses a diff upload with no message or no base", async () => {
    const text = "diff --git a/a b/a\n";
    const id = await upload("diff", text);
    const noMessage = await finish(id, { sha256: sha256(text), base: "a".repeat(40) });
    expect(noMessage.status).toBe(400);
    expect((await errorOf(noMessage)).error).toBe("message is required");

    const id2 = await upload("diff", text);
    const noBase = await finish(id2, { sha256: sha256(text), message: "m" });
    expect(noBase.status).toBe(400);
    expect((await errorOf(noBase)).error).toContain("base is required with a diff upload");
    expectNoGitWork();
  });

  it("lands an uploaded diff and uses the upload up", async () => {
    const repo = await workspaceRepo();
    cloneRepo.mockResolvedValue(ok({ fs: repo.fs, dir: DIR }));
    const text = [
      "diff --git a/a.txt b/a.txt",
      `index ${(await blobOid("one\ntwo\nthree\n")).slice(0, 7)}..${(await blobOid("one\nTWO\nthree\n")).slice(0, 7)} 100644`,
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,3 +1,3 @@",
      " one",
      "-two",
      "+TWO",
      " three",
      "",
    ].join("\n");
    const id = await upload("diff", text);
    const res = await finish(id, { sha256: sha256(text), base: repo.head, message: "m" });
    expect(res.status).toBe(200);
    expect(await uploadRows(id)).toBe(0);
  });

  it("refuses a bundle upload that is not base64, or whose sha256 does not match", async () => {
    const notBase64 = await upload("bundle", "!!!!");
    const res = await finish(notBase64, { sha256: "0".repeat(64) });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toContain("not valid base64");

    const id = await upload("bundle", bundleText);
    const changed = await finish(id, { sha256: "0".repeat(64) });
    expect(changed.status).toBe(400);
    expect((await errorOf(changed)).error).toContain("the bundle arrived changed in transit");
    expectNoGitWork();
  });

  it("says why a bundle could not be read", async () => {
    parseBundle.mockImplementation(actualBundles.parseBundle);
    const id = await upload("bundle", bundleText);
    const res = await finish(id, { sha256: sha256(BUNDLE) });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toMatch(/^the bundle could not be read: /);
    expectNoGitWork();
  });

  it("answers a bare 500 for an unexpected failure reading a bundle", async () => {
    parseBundle.mockImplementation(() => {
      throw new Error("reader fault at 0xdeadbeef");
    });
    const id = await upload("bundle", bundleText);
    const res = await finish(id, { sha256: sha256(BUNDLE) });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("0xdeadbeef");
    expectNoGitWork();
  });

  it("lands a bundle, pushes the branch, and uses the upload up", async () => {
    const id = await upload("bundle", bundleText);
    const res = await finish(id, { sha256: sha256(BUNDLE), ref: "refs/heads/main" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { commit: string; bundle: unknown };
    expect(body.commit).toBe(NEW_SHA);
    expect(applyBundle.mock.calls[0]?.[2]).toMatchObject({
      ref: "refs/heads/main",
      branch: "main",
    });
    expect(pushWorkspaceBranch).toHaveBeenCalledTimes(1);
    expect(await uploadRows(id)).toBe(0);
  });

  it("lets an agent send and finish its own upload, and answers with what landed", async () => {
    const repo = await workspaceRepo();
    cloneRepo.mockResolvedValue(ok({ fs: repo.fs, dir: DIR }));
    applyBundle.mockResolvedValue(
      ok({ tip: repo.head, head: repo.head, changed: [], commits: 0 }) as Awaited<
        ReturnType<typeof bundles.applyBundle>
      >,
    );
    const agent = await createAgent(env.DB, OWNER, "builder", logger);
    if (!agent.success) throw agent.error;
    const sent = await call("/api/workspaces/ws/commit-parts", {
      token: agent.data.plaintext,
      body: {
        projectId: PROJECT_ID,
        kind: "bundle",
        part: 1,
        data: bundleText,
        sha256: sha256(bundleText),
      },
    });
    expect(sent.status).toBe(200);
    const { upload: id } = (await sent.json()) as { upload: string };

    // The upload is the agent's: its owner's own token cannot finish it.
    const byOwner = await finish(id, { sha256: sha256(BUNDLE) });
    expect(byOwner.status).toBe(404);

    const res = await call("/api/workspaces/ws/commit", {
      token: agent.data.plaintext,
      body: { projectId: PROJECT_ID, upload: id, parts: 1, sha256: sha256(BUNDLE) },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty("landed");
  });

  it.each([
    ["a bundle it refuses", new AppError("not a fast-forward", "INVALID_INPUT", 422), 400],
    ["a workspace that moved", new AppError("the workspace moved", "WORKSPACE_MOVED", 409), 409],
    ["a failure", new AppError("index write failed at /tmp/x", "FS_ERROR", 500), 500],
  ])("keeps the upload and pushes nothing for %s", async (_label, error, status) => {
    applyBundle.mockResolvedValue(err(error));
    const id = await upload("bundle", bundleText);
    const res = await finish(id, { sha256: sha256(BUNDLE) });
    expect(res.status).toBe(status);
    if (status === 500)
      expect(await res.json()).toEqual({ error: "Internal error", requestId: expect.any(String) });
    expect(pushWorkspaceBranch).not.toHaveBeenCalled();
    expect(await uploadRows(id)).toBe(1);
  });

  it("keeps the upload and stages nothing when the bundle's push fails", async () => {
    pushWorkspaceBranch.mockResolvedValue(err(new ExternalServiceError("Git", "Failed to push")));
    const id = await upload("bundle", bundleText);
    const res = await finish(id, { sha256: sha256(BUNDLE) });
    expect(res.ok).toBe(false);
    expect(stageWorkspaceTree).not.toHaveBeenCalled();
    expect(await uploadRows(id)).toBe(1);
  });
});

// ── Create and list ──────────────────────────────────────────────────────

describe("POST /:namespace/:slug/workspaces", () => {
  const create = (body: unknown, token?: string, path = "@owner/mine") =>
    call(`/api/workspaces/${path}/workspaces`, {
      body,
      ...(token !== undefined ? { token } : {}),
    });

  it("answers 404 for a project that does not exist and a bare 500 for one that cannot be read", async () => {
    expect((await create({ name: "n" }, undefined, "@owner/nothing")).status).toBe(404);
    kvStore.set("project:@owner:mine", "{not json");
    const res = await create({ name: "n" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error", requestId: expect.any(String) });
    expect(forkedNames.size).toBe(0);
  });

  it("tells a read-only org member, and their agent, how to get write access", async () => {
    const res = await create({ name: "mine2" }, READER_TOKEN, "@acme/repo");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: PROJECT_READ_ONLY_MESSAGE,
      code: "PROJECT_READ_ONLY",
    });
    const agent = await createAgent(env.DB, READER, "builder", logger);
    if (!agent.success) throw agent.error;
    const viaAgent = await create({ name: "mine2" }, agent.data.plaintext, "@acme/repo");
    expect((await errorOf(viaAgent)).code).toBe("PROJECT_READ_ONLY");
    expect(forkedNames.size).toBe(0);
  });

  it("refuses a user, and their agent, on another user's private project", async () => {
    const res = await create({ name: "n" }, OTHER_TOKEN);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Project access denied" });
    const agent = await createAgent(env.DB, OTHER, "builder", logger);
    if (!agent.success) throw agent.error;
    expect((await create({ name: "n" }, agent.data.plaintext)).status).toBe(403);
    expect(forkedNames.size).toBe(0);
  });

  it("answers 404 to a token bound to another project", async () => {
    const bound = await createApiToken(env.DB, logger, {
      userId: OWNER,
      name: "bound",
      scope: "read_write",
      binding: { kind: "project", projectId: OTHER_PROJECT_ID },
    });
    if (!bound.success) throw bound.error;
    const res = await create({ name: "n" }, bound.data.plaintext);
    expect(res.status).toBe(404);
    expect((await errorOf(res)).error).toBe("Project '@owner/mine' not found");
    expect(forkedNames.size).toBe(0);
  });

  it("refuses a project that is being deleted", async () => {
    await markProjectDeleting(PROJECT_ID);
    const res = await create({ name: "n" });
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe("TARGET_DELETING");
    expect(forkedNames.size).toBe(0);
  });

  it("names the workspace itself when there is no body", async () => {
    const res = await call("/api/workspaces/@owner/mine/workspaces", { rawBody: "" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { workspace: string }).workspace).toMatch(/^ws-\d+$/);
  });

  it("refuses a body that is not JSON with a 400 INVALID_BODY, forking nothing (SI-414)", async () => {
    const res = await call("/api/workspaces/@owner/mine/workspaces", { rawBody: "{not json" });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe("INVALID_BODY");
    expect(forkedNames.size).toBe(0);
  });

  it("refuses a body over its size limit", async () => {
    const res = await create({ name: "n", pad: "x".repeat(1024 * 1024 + 1) });
    expect(res.status).toBe(413);
    expect(forkedNames.size).toBe(0);
  });

  it("answers 502 when the fork fails for a reason other than the name", async () => {
    forkError = "upstream said no";
    const res = await create({ name: "fresh" });
    expect(res.status).toBe(502);
    expect((await errorOf(res)).code).toBe("ARTIFACTS_ERROR");
    expect(kvStore.has(wsKey(PROJECT_ID, "fresh"))).toBe(false);
  });

  it("answers a bare 500 and records nothing when the entry cannot be written", async () => {
    faults.kvPut = /^workspace:/;
    const res = await create({ name: "fresh" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error", requestId: expect.any(String) });
    expect(kvStore.has(wsKey(PROJECT_ID, "fresh"))).toBe(false);
  });

  it("records an agent's workspace under its owner, with the agent as provenance", async () => {
    const agent = await createAgent(env.DB, OWNER, "builder", logger);
    if (!agent.success) throw agent.error;
    const res = await create({ name: "by-agent" }, agent.data.plaintext);
    expect(res.status).toBe(201);
    const entry = JSON.parse(kvStore.get(wsKey(PROJECT_ID, "by-agent")) ?? "{}") as WorkspaceEntry;
    expect(entry.createdByUserId).toBe(OWNER);
    expect(entry.createdByAgentId).toBe(agent.data.agent.id);
  });
});

describe("GET /:namespace/:slug/workspaces", () => {
  const list = (token = OWNER_TOKEN) =>
    call("/api/workspaces/@owner/mine/workspaces", { method: "GET", token });

  it("lists the project's workspaces to a writer", async () => {
    const res = await list();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { workspaces: Array<{ name: string; path: string }> };
    expect(body.workspaces).toEqual([
      { name: "ws", createdAt: WS.createdAt, path: "/@owner/mine/workspaces/ws" },
    ]);
  });

  it("answers 404 to anyone who cannot write the project", async () => {
    expect((await list(OTHER_TOKEN)).status).toBe(404);
  });

  it("answers a bare 500 when the list cannot be read", async () => {
    faults.kvList = /^workspace:/;
    const res = await list();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error", requestId: expect.any(String) });
  });
});

// ── Remote credential ────────────────────────────────────────────────────

describe("POST /:namespace/:slug/workspaces/:name/remote-credential refusals", () => {
  const mint = (path: string, opts: CallOptions = {}) =>
    call(`/api/workspaces/${path}/remote-credential`, opts);

  async function credentialCount(): Promise<number> {
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens").first<{
      n: number;
    }>();
    return row?.n ?? 0;
  }

  it("refuses a bad workspace name and an oversized body", async () => {
    expect((await mint("@owner/mine/workspaces/bad.name")).status).toBe(400);
    const big = await mint("@owner/mine/workspaces/ws", {
      rawBody: `{"pad":"${"x".repeat(2048)}"}`,
    });
    expect(big.status).toBe(413);
    expect(await credentialCount()).toBe(0);
  });

  it("answers 404 when the project or the workspace cannot be read", async () => {
    kvStore.set(wsKey(PROJECT_ID, "ws"), "{not json");
    expect((await mint("@owner/mine/workspaces/ws")).status).toBe(404);
    kvStore.set("project:@owner:mine", "{not json");
    expect((await mint("@owner/mine/workspaces/ws")).status).toBe(404);
    expect(await credentialCount()).toBe(0);
  });

  it("answers 404 to a read-only member and to an org writer on another member's workspace", async () => {
    expect((await mint("@acme/repo/workspaces/orgws", { token: READER_TOKEN })).status).toBe(404);
    expect((await mint("@acme/repo/workspaces/orgws", { token: ORG_WRITER2_TOKEN })).status).toBe(
      404,
    );
    expect(await credentialCount()).toBe(0);
  });

  it("answers 404 for a project that does not exist", async () => {
    expect((await mint("@owner/nothing/workspaces/ws")).status).toBe(404);
  });

  it("names the default branch and the workspace's name when it has no branch name of its own", async () => {
    const { branchName: _dropped, ...legacy } = WS;
    await env.STATE.put(wsKey(PROJECT_ID, "ws"), JSON.stringify(legacy));
    const res = await mint("@owner/mine/workspaces/ws", { body: {} });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { branches: string[] }).branches).toEqual(["main", "ws"]);
  });

  it("refuses to mint for a project being deleted", async () => {
    await markProjectDeleting(PROJECT_ID);
    const res = await mint("@owner/mine/workspaces/ws");
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe("TARGET_DELETING");
    expect(await credentialCount()).toBe(0);
  });
});

// ── Update ───────────────────────────────────────────────────────────────

describe("POST /:namespace/:slug/workspaces/:name/update refusals and failures", () => {
  const update = (path = "@owner/mine/workspaces/ws", opts: CallOptions = {}) =>
    call(`/api/workspaces/${path}/update`, opts);

  it("refuses a bad name and answers 404 when the project or workspace cannot be read", async () => {
    expect((await update("@owner/mine/workspaces/bad.name")).status).toBe(400);
    kvStore.set(wsKey(PROJECT_ID, "ws"), "{not json");
    expect((await update()).status).toBe(404);
    kvStore.set("project:@owner:mine", "{not json");
    expect((await update()).status).toBe(404);
    expect(updateWorkspace).not.toHaveBeenCalled();
  });

  it("answers 404 to a read-only member, a stranger and an org writer on another member's workspace", async () => {
    expect((await update("@acme/repo/workspaces/orgws", { token: READER_TOKEN })).status).toBe(404);
    expect((await update(undefined, { token: OTHER_TOKEN })).status).toBe(404);
    expect((await update("@acme/repo/workspaces/orgws", { token: ORG_WRITER2_TOKEN })).status).toBe(
      404,
    );
    expect(updateWorkspace).not.toHaveBeenCalled();
  });

  it("answers 404 for a project that does not exist", async () => {
    expect((await update("@owner/nothing/workspaces/ws")).status).toBe(404);
  });

  it("refuses to update in a project being deleted", async () => {
    await markProjectDeleting(PROJECT_ID);
    const res = await update();
    expect(res.status).toBe(409);
    expect(updateWorkspace).not.toHaveBeenCalled();
  });

  it.each([
    ["the workspace's", WS.remote],
    ["the project's", MINE.remote],
  ])("answers a bare 500 when %s token cannot be minted", async (_label, remote) => {
    freshRepoToken.mockImplementation(async (_artifacts, r) =>
      r === remote ? err(new ExternalServiceError("Artifacts", "mint failed")) : ok("tok"),
    );
    const res = await update();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error", requestId: expect.any(String) });
    expect(updateWorkspace).not.toHaveBeenCalled();
  });

  it("asks the caller to retry when another diff build holds the slot", async () => {
    withDiffBuildSlot.mockImplementation(async (_logger, _build, busy) => busy());
    const res = await update();
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("30");
    expect((await errorOf(res)).code).toBe("DIFF_BUILD_BUSY");
    expect(updateWorkspace).not.toHaveBeenCalled();
  });

  it("answers a bare 500 when the merge fails", async () => {
    updateWorkspace.mockResolvedValue(
      err(new ExternalServiceError("Git", "fetch failed at 10.0.0.7")),
    );
    const res = await update();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error", requestId: expect.any(String) });
  });

  it("says so when git cannot name the clashing files", async () => {
    updateWorkspace.mockResolvedValue(
      ok({ status: "conflict", head: "a".repeat(40), projectTip: "c".repeat(40), conflicts: [] }),
    );
    const res = await update();
    expect(res.status).toBe(409);
    expect((await errorOf(res)).error).toContain("Git could not name the clashing files");
  });

  it("marks the evaluations incomplete when the open changes cannot be read", async () => {
    faults.sql = (sql) => sql.startsWith("SELECT * FROM changes WHERE workspace = ?");
    const upToDate = await update();
    expect(upToDate.status).toBe(200);
    expect(await upToDate.json()).toMatchObject({
      status: "up_to_date",
      evaluationsIncomplete: true,
    });

    updateWorkspace.mockResolvedValue(
      ok({
        status: "fast-forwarded",
        previousHead: "a".repeat(40),
        head: "b".repeat(40),
        projectTip: "b".repeat(40),
      }),
    );
    const forwarded = await update();
    expect(forwarded.status).toBe(200);
    const body = (await forwarded.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: "fast_forwarded", evaluationsIncomplete: true });
    expect(body).not.toHaveProperty("landed");
  });

  it("reports each change it could not evaluate again, and why", async () => {
    updateWorkspace.mockResolvedValue(
      ok({
        status: "merged",
        previousHead: "a".repeat(40),
        head: "b".repeat(40),
        projectTip: "c".repeat(40),
      }),
    );
    await putChange("chg_skip", "ws", "needs_changes");
    faults.batch = async () => {
      throw new Error("D1_ERROR: batch failed");
    };
    const failed = await update();
    expect(failed.status).toBe(200);
    expect(((await failed.json()) as { evaluations: unknown[] }).evaluations).toEqual([
      {
        changeId: "chg_skip",
        status: "skipped",
        reason: expect.stringContaining("could not be started"),
      },
    ]);

    // The change closed between the listing and the start of its run.
    faults.batch = async () => [{ results: [], success: true, meta: { changes: 0 } }];
    const raced = await update();
    expect(((await raced.json()) as { evaluations: unknown[] }).evaluations).toEqual([
      { changeId: "chg_skip", status: "skipped", reason: expect.stringContaining("closed") },
    ]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("reports an inline evaluation that could not finish, and one handed to waitUntil", async () => {
    updateWorkspace.mockResolvedValue(
      ok({
        status: "merged",
        previousHead: "a".repeat(40),
        head: "b".repeat(40),
        projectTip: "c".repeat(40),
      }),
    );
    await putChange("chg_a", "ws", "needs_changes");
    dispatch.mockResolvedValue({
      mode: "inline",
      result: { success: false, error: new Error("judge down") },
    } as unknown as Awaited<ReturnType<typeof dispatchEvaluationRun>>);
    const inline = await update();
    expect(((await inline.json()) as { evaluations: unknown[] }).evaluations).toEqual([
      expect.objectContaining({ changeId: "chg_a", status: "failed" }),
    ]);

    dispatch.mockResolvedValue({ mode: "inline", result: { success: true } } as unknown as Awaited<
      ReturnType<typeof dispatchEvaluationRun>
    >);
    await env.DB.prepare("UPDATE changes SET status = 'needs_changes' WHERE id = 'chg_a'").run();
    const inlineOk = await update();
    expect(((await inlineOk.json()) as { evaluations: unknown[] }).evaluations).toEqual([
      expect.objectContaining({ changeId: "chg_a", status: "evaluating" }),
    ]);

    await env.DB.prepare("UPDATE changes SET status = 'needs_changes' WHERE id = 'chg_a'").run();
    const waited: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => void waited.push(p),
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;
    const background = await update(undefined, { ctx });
    expect(((await background.json()) as { evaluations: unknown[] }).evaluations).toEqual([
      expect.objectContaining({ changeId: "chg_a", status: "evaluating" }),
    ]);
    expect(waited.length).toBeGreaterThan(0);
    await Promise.allSettled(waited);
  });
});

// ── Delete ───────────────────────────────────────────────────────────────

describe("DELETE /:namespace/:slug/workspaces/:name refusals and failures", () => {
  const remove = (path = "@owner/mine/workspaces/ws", token = OWNER_TOKEN) =>
    call(`/api/workspaces/${path}`, { method: "DELETE", token });

  it("refuses a bad name and answers 404 when the project cannot be read", async () => {
    expect((await remove("@owner/mine/workspaces/bad.name")).status).toBe(400);
    kvStore.set("project:@owner:mine", "{not json");
    expect((await remove()).status).toBe(404);
    expect(artifactsDelete).not.toHaveBeenCalled();
  });

  it("answers a bare 500 when the workspace cannot be read, and deletes nothing", async () => {
    kvStore.set(wsKey(PROJECT_ID, "ws"), "{not json");
    const res = await remove();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error", requestId: expect.any(String) });
    expect(artifactsDelete).not.toHaveBeenCalled();
  });

  it("answers 404 to a read-only member, a stranger and an org writer on another member's workspace", async () => {
    expect((await remove("@acme/repo/workspaces/orgws", READER_TOKEN)).status).toBe(404);
    expect((await remove(undefined, OTHER_TOKEN)).status).toBe(404);
    expect((await remove("@acme/repo/workspaces/orgws", ORG_WRITER2_TOKEN)).status).toBe(404);
    expect(kvStore.has(wsKey(ORG_PROJECT_ID, "orgws"))).toBe(true);
    expectWorkspaceKept();
    expect(artifactsDelete).not.toHaveBeenCalled();
  });

  it("answers 404 for a project that does not exist", async () => {
    expect((await remove("@owner/nothing/workspaces/ws")).status).toBe(404);
  });

  it("refuses to delete in a project being deleted", async () => {
    await markProjectDeleting(PROJECT_ID);
    expect((await remove()).status).toBe(409);
    expectWorkspaceKept();
  });

  it("answers a bare 500 and keeps the workspace when its entry cannot be removed", async () => {
    faults.kvDelete = /^workspace:/;
    const res = await remove();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error", requestId: expect.any(String) });
    expectWorkspaceKept();
    expect(artifactsDelete).not.toHaveBeenCalled();
    const marks = await env.DB.prepare("SELECT COUNT(*) AS n FROM workspace_deletions").first<{
      n: number;
    }>();
    expect(marks?.n).toBe(0);
  });

  it("puts the entry back when the second open-change check cannot run", async () => {
    let checks = 0;
    faults.sql = (sql) =>
      sql.startsWith("SELECT * FROM changes WHERE workspace = ?") && ++checks === 2;
    const res = await remove();
    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe("WORKSPACE_DELETE_UNAVAILABLE");
    expectWorkspaceKept();
    expect(artifactsDelete).not.toHaveBeenCalled();
  });

  it("puts the entry back when the repository delete fails and the repository is still there", async () => {
    artifactsDelete.mockImplementation(() => Promise.reject("backend timeout"));
    const res = await remove();
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
    expectWorkspaceKept();
  });

  it.each([
    ["an Error and a string", new Error("r2 down"), "do down"],
    ["a string and an Error", "r2 down", new Error("do down")],
  ])(
    "still deletes when the staged trees and the hot index cannot be cleared (%s)",
    async (_label, r2, doFailure) => {
      env.REPO_OBJECTS = {} as unknown as R2Bucket;
      deleteStagedTrees.mockImplementation(() => Promise.reject(r2));
      (env as unknown as Record<string, unknown>).REPO_DO = {
        idFromName: () => "do-id",
        get: () => ({ gcStagedTrees: () => Promise.reject(doFailure) }),
      };
      const res = await remove();
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ deleted: true, workspace: "ws" });
      expect(kvStore.has(wsKey(PROJECT_ID, "ws"))).toBe(false);
    },
  );

  it("says the audit row is missing when an agent's delete could not record it", async () => {
    const agent = await createAgent(env.DB, OWNER, "builder", logger);
    if (!agent.success) throw agent.error;
    faults.sql = (sql) => sql.includes("INSERT INTO audit_log");
    const res = await remove(undefined, agent.data.plaintext);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ deleted: true, auditRecorded: false });
  });
});

describe("DELETE /:name (by project id) refusals", () => {
  const remove = (query: string) => call(`/api/workspaces/ws${query}`, { method: "DELETE" });

  it("requires a project id", async () => {
    const res = await remove("");
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toBe("projectId query parameter is required");
  });

  it("refuses a project id that is not a UUID", async () => {
    const res = await remove("?projectId=not-a-uuid");
    expect(res.status).toBe(400);
    expect((await errorOf(res)).error).toBe("projectId must be a UUID");
  });

  it("answers 404 when the workspace's project is gone or cannot be read", async () => {
    await env.STATE.put(
      wsKey(PROJECT_ID, "ws"),
      JSON.stringify({ ...WS, parent: "33333333-3333-4333-8333-333333333333" }),
    );
    expect((await remove(`?projectId=${PROJECT_ID}`)).status).toBe(404);
    await env.STATE.put(wsKey(PROJECT_ID, "ws"), JSON.stringify(WS));
    await env.STATE.delete(`project-id:${PROJECT_ID}`);
    faults.kvList = /^project:/;
    expect((await remove(`?projectId=${PROJECT_ID}`)).status).toBe(404);
    expect(artifactsDelete).not.toHaveBeenCalled();
  });
});

// ── Checks the auth middleware makes first, held again in the router ─────

describe("the router's own checks, behind the auth middleware's", () => {
  it.each([
    ["POST", "/api/workspaces/@owner/mine/workspaces"],
    ["POST", "/api/workspaces/@owner/mine/workspaces/ws/remote-credential"],
    ["POST", "/api/workspaces/@owner/mine/workspaces/ws/update"],
    ["POST", "/api/workspaces/ws/commit-parts"],
    ["POST", "/api/workspaces/ws/commit"],
    ["DELETE", "/api/workspaces/@owner/mine/workspaces/ws"],
    ["DELETE", `/api/workspaces/ws?projectId=${PROJECT_ID}`],
  ])("refuses an unauthenticated %s %s", async (method, path) => {
    const res = await bare({})(method, path, method === "POST" ? {} : undefined);
    expect(res.status).toBe(401);
    expectNoGitWork();
  });

  it.each([
    [
      "POST",
      "/api/workspaces/@owner/mine/workspaces/ws/remote-credential",
      "mint a push credential",
    ],
    ["POST", "/api/workspaces/@owner/mine/workspaces/ws/update", "update a workspace"],
    ["DELETE", "/api/workspaces/@owner/mine/workspaces/ws", "delete a workspace"],
  ])("refuses a read-only credential on %s %s", async (method, path, what) => {
    const res = await bare({ userId: OWNER, authVia: "token", tokenScope: "read" })(
      method,
      path,
      method === "POST" ? {} : undefined,
    );
    expect(res.status).toBe(403);
    const body = await errorOf(res);
    expect(body.code).toBe("TOKEN_SCOPE_INSUFFICIENT");
    expect(body.error).toContain(what);
    expectWorkspaceKept();
  });

  it("refuses to mint a push credential from a credential that names no principal it can bind", async () => {
    const res = await bare({ agentOwnerId: OWNER, authVia: "token" })(
      "POST",
      "/api/workspaces/@owner/mine/workspaces/ws/remote-credential",
      {},
    );
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe("TOKEN_REQUIRED");
  });
});

describe("POST /:name/merge", () => {
  it("is gone, and points to the changes API", async () => {
    const res = await call("/api/workspaces/ws/merge", { body: {} });
    expect(res.status).toBe(410);
    expect((await errorOf(res)).error).toContain("/api/projects/:namespace/:slug/changes");
    expectNoGitWork();
  });
});
