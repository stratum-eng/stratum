/**
 * S7 (#130): input validation on the workspace commit/delete surface —
 * projectId must be a UUID, workspace names must be slugs (both are
 * interpolated into KV keys), and commit file maps must be repo-relative and
 * size-capped (guards mirrored from resolveConflict into commitAndPush so
 * every caller gets them).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { type NodeFS, commitAndPush } from "../src/storage/git-ops";
import type { Env, ProjectEntry } from "../src/types";
import { createLogger } from "../src/utils/logger";

// Keep commitAndPush REAL (its own guards are under test); stub the pieces
// that would touch the network. All route-level rejections below must happen
// BEFORE any git work, proven via cloneRepo never being called.
vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "secret?expires=9999999999" })),
    cloneRepo: vi.fn(async () => ({ success: true, data: { fs: {}, dir: "/tmp/x" } })),
    stageWorkspaceTree: vi.fn(async () => ({ success: false, error: { message: "skip" } })),
  };
});

const OWNER_TOKEN = "stratum_user_owner000000000000000000";

vi.mock("../src/storage/users", () => ({
  getUserByToken: vi.fn(async (_db: unknown, token: string) => {
    if (token === OWNER_TOKEN)
      return { success: true, data: { id: "user_owner", email: "o@x.io", username: "owner" } };
    return { success: false, error: { message: "not found" } };
  }),
  getUser: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));

vi.mock("../src/storage/agents", () => ({
  getAgentByToken: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));

import { cloneRepo } from "../src/storage/git-ops";

const PROJECT_ID = "0f1e2d3c-4b5a-4978-8765-43210fedcba9";
const ARTIFACTS_REMOTE = "https://acct.artifacts.cloudflare.net/git/@owner/repo.git";
const WS_REMOTE = "https://acct.artifacts.cloudflare.net/git/@owner/myws.git";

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
        .filter((k) => (prefix ? k.startsWith(prefix) : true))
        .map((name) => ({ name })),
      list_complete: true,
      cacheStatus: null,
    }),
  } as unknown as KVNamespace;
}

async function makeSeededEnv(): Promise<Env> {
  const env = {
    ARTIFACTS: { delete: vi.fn(async () => true) } as unknown as Env["ARTIFACTS"],
    STATE: makeKV(),
    DB: {} as D1Database,
  } as Env;
  const project: ProjectEntry = {
    id: PROJECT_ID,
    name: "repo",
    slug: "repo",
    namespace: "@owner",
    ownerId: "user_owner",
    ownerType: "user",
    remote: ARTIFACTS_REMOTE,
    createdAt: new Date().toISOString(),
    visibility: "private",
  };
  await env.STATE.put(`project:${project.namespace}:${project.slug}`, JSON.stringify(project));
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
  return env;
}

function commitReq(
  overrides: {
    name?: string;
    projectId?: unknown;
    files?: Record<string, string> | null;
    delete?: unknown;
    rename?: unknown;
    patch?: unknown;
    mode?: unknown;
    message?: string;
  } = {},
): Request {
  return new Request(`http://localhost/api/workspaces/${overrides.name ?? "myws"}/commit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      projectId: "projectId" in overrides ? overrides.projectId : PROJECT_ID,
      message: overrides.message ?? "m",
      // `files: null` leaves the key out, for a delete- or rename-only commit.
      ...(overrides.files === null ? {} : { files: overrides.files ?? { "a.txt": "hi" } }),
      ...("delete" in overrides ? { delete: overrides.delete } : {}),
      ...("rename" in overrides ? { rename: overrides.rename } : {}),
      ...("patch" in overrides ? { patch: overrides.patch } : {}),
      ...("mode" in overrides ? { mode: overrides.mode } : {}),
    }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("S7 — commit route identifier validation", () => {
  it.each([
    ["legacy-style id", "proj_1"],
    ["kv separator injection", "a:b"],
    ["uuid with extra", `${PROJECT_ID}:extra`],
    ["number", 42],
    ["null", null],
  ])("rejects a non-UUID projectId (%s) with 400 before any git work", async (_label, pid) => {
    const env = await makeSeededEnv();
    const res = await app.fetch(commitReq({ projectId: pid }), env);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("UUID");
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  it("rejects a non-slug workspace name (colon) with 400", async () => {
    const env = await makeSeededEnv();
    const res = await app.fetch(commitReq({ name: "a%3Ab" }), env);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("workspace name");
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  it("rejects an over-long workspace name with 400", async () => {
    const env = await makeSeededEnv();
    const res = await app.fetch(commitReq({ name: "x".repeat(65) }), env);
    expect(res.status).toBe(400);
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  it.each([
    ["dot-dot traversal", "../evil.txt"],
    ["nested traversal", "src/../../evil.txt"],
    ["absolute path", "/etc/passwd"],
    // A trailing `..` has no following separator, so the old
    // `path.includes("../")` substring test let all three through.
    ["bare dot-dot", ".."],
    ["dot-slash dot-dot", "./.."],
    ["trailing dot-dot segment", "dir/.."],
  ])("rejects a traversal-shaped file key (%s) before cloning", async (_label, key) => {
    const env = await makeSeededEnv();
    const res = await app.fetch(commitReq({ files: { [key]: "x" } }), env);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("repo-relative");
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  // 9 MiB of U+4E00: 9M UTF-16 code units (under the 25 MiB cap by string
  // length) but 27 MiB of UTF-8 (over it). Counting `.length` let this through.
  it("rejects a MULTIBYTE payload whose UTF-8 size exceeds the cap", async () => {
    const env = await makeSeededEnv();
    // Spread across files that each sit UNDER the per-file cap, so this
    // exercises the AGGREGATE accounting rather than the per-file guard:
    // 3 x 3M chars = 9M UTF-16 units (under 25 MiB by string length) but
    // 3 x 9 MiB = 27 MiB of UTF-8 (over it).
    //
    // 27 MiB, not 36: the pre-parse body cap added for #264 rejects anything
    // over 32 MiB with a 413 before the body is even parsed, which would mask
    // this aggregate check. Sitting between the two caps keeps each one tested
    // by the band it actually governs.
    const cjk: Record<string, string> = {};
    for (let i = 0; i < 3; i++) cjk[`cjk${i}.txt`] = "一".repeat(3 * 1024 * 1024);
    const res = await app.fetch(commitReq({ files: cjk }), env);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("too large");
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  // The per-file cap lives at the commitAndPush choke point; before this it was
  // not surfaced here, so a single oversized file minted a token and cloned the
  // repo before being refused — the work this block exists to prevent.
  it("rejects an oversized SINGLE file before cloning, not just the aggregate", async () => {
    const env = await makeSeededEnv();
    // Over the 10 MiB per-file cap, but well under the 25 MiB aggregate.
    const res = await app.fetch(
      commitReq({ files: { "big.bin": "x".repeat(11 * 1024 * 1024) } }),
      env,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("per-file");
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  it("counts path keys toward the aggregate budget", async () => {
    const env = await makeSeededEnv();
    // Values are tiny; the KEYS alone exceed the aggregate cap.
    const files: Record<string, string> = {};
    for (let i = 0; i < 30; i++) files[`${"k".repeat(1024 * 1024)}${i}.txt`] = "x";
    const res = await app.fetch(commitReq({ files }), env);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("too large");
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  it("counts the commit message toward the aggregate budget", async () => {
    const env = await makeSeededEnv();
    const res = await app.fetch(
      commitReq({ files: { "a.txt": "x" }, message: "m".repeat(26 * 1024 * 1024) }),
      env,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("too large");
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  // The aggregate guard used to live only INSIDE the file loop, so an empty
  // file map skipped it entirely and an oversized message reached the token
  // mint and the clone. The message-budget test above missed this because its
  // one-entry map made the loop run.
  it("counts the message when there are NO files at all", async () => {
    const env = await makeSeededEnv();
    const res = await app.fetch(
      commitReq({ files: {}, message: "m".repeat(26 * 1024 * 1024) }),
      env,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("too large");
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  it("rejects a payload over the total byte cap before cloning", async () => {
    const env = await makeSeededEnv();
    // Three 9 MiB files: each under the per-file cap, 27 MiB in aggregate —
    // over the 25 MiB aggregate cap but under the 32 MiB pre-parse cap, so the
    // 413 path does not mask this one.
    const files: Record<string, string> = {};
    for (let i = 0; i < 3; i++) files[`big${i}.bin`] = "x".repeat(9 * 1024 * 1024);
    const res = await app.fetch(commitReq({ files }), env);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("too large");
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });
});

describe("S7 — delete route identifier validation", () => {
  function deleteReq(name: string, projectId: string): Request {
    return new Request(`http://localhost/api/workspaces/${name}?projectId=${projectId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
    });
  }

  it("rejects a non-UUID projectId with 400; nothing deleted", async () => {
    const env = await makeSeededEnv();
    const res = await app.fetch(deleteReq("myws", "proj_1"), env);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("UUID");
    expect(
      (env.ARTIFACTS as unknown as { delete: ReturnType<typeof vi.fn> }).delete,
    ).not.toHaveBeenCalled();
    expect(await env.STATE.get(`workspace:${PROJECT_ID}:myws`)).not.toBeNull();
  });

  it("rejects a non-slug workspace name with 400", async () => {
    const env = await makeSeededEnv();
    const res = await app.fetch(deleteReq("a%3Ab", PROJECT_ID), env);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("workspace name");
  });
});

describe("S7 — commitAndPush guards (every caller, not just the route)", () => {
  const logger = createLogger({ component: "test" });
  // Guards run before any fs/git access, so an empty stub suffices.
  const fs = {} as NodeFS;

  it.each([
    ["dot-dot traversal", "../evil.txt"],
    ["nested traversal", "a/../../b.txt"],
    ["absolute path", "/etc/passwd"],
    ["bare dot-dot", ".."],
    ["dot-slash dot-dot", "./.."],
    ["trailing dot-dot segment", "dir/.."],
  ])("refuses %s with INVALID_INPUT 422", async (_label, key) => {
    const result = await commitAndPush(fs, "/", WS_REMOTE, "tok", { [key]: "x" }, "msg", logger);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("INVALID_INPUT");
      expect(result.error.statusCode).toBe(422);
      expect(result.error.message).toContain("traversal");
    }
  });

  it.each([
    ["the index", ".git/index"],
    ["a ref", ".git/refs/heads/main"],
    ["the config, any case", ".GIT/config"],
    ["a nested .git", "vendor/.git/HEAD"],
  ])("refuses a write inside .git (%s) with INVALID_INPUT 422", async (_label, key) => {
    const result = await commitAndPush(fs, "/", WS_REMOTE, "tok", { [key]: "x" }, "msg", logger);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("INVALID_INPUT");
      expect(result.error.statusCode).toBe(422);
      expect(result.error.message).toContain(".git");
    }
  });

  it("refuses a single file over 10 MB with INVALID_INPUT 422", async () => {
    const result = await commitAndPush(
      fs,
      "/",
      WS_REMOTE,
      "tok",
      { "big.bin": "x".repeat(10 * 1024 * 1024 + 1) },
      "msg",
      logger,
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("INVALID_INPUT");
      expect(result.error.message).toContain("maximum size");
    }
  });

  it("accepts ordinary repo-relative paths (guard does not overfire)", async () => {
    // A benign map passes the guards and then fails on the stub fs — proving
    // the rejection above came from the guard, not the stub.
    const result = await commitAndPush(
      fs,
      "/",
      WS_REMOTE,
      "tok",
      { "src/ok..txt": "x", "docs/..hidden": "y" },
      "msg",
      logger,
    );
    if (!result.success) {
      expect(result.error.code).not.toBe("INVALID_INPUT");
    }
  });
});

describe("SI-110 — commit route deletes and renames", () => {
  it.each([
    ["delete traversal", { delete: ["../x"] }, "repo-relative"],
    ["rename source traversal", { rename: { "../x": "y" } }, "repo-relative"],
    ["rename target traversal", { rename: { "a.txt": "/etc/passwd" } }, "repo-relative"],
    ["delete inside .git", { delete: [".git/HEAD"] }, ".git"],
    ["delete .git in another case", { delete: ["sub/.GIT/config"] }, ".git"],
    ["write inside .git", { files: { ".git/config": "x" } }, ".git"],
    ["rename into .git", { rename: { "a.txt": ".git/hooks/pre-push" } }, ".git"],
    ["written and deleted", { files: { "a.txt": "x" }, delete: ["a.txt"] }, "both written"],
    ["deleted twice", { delete: ["a.txt", "a.txt"] }, "twice"],
    ["renamed and deleted", { delete: ["a.txt"], rename: { "a.txt": "b.txt" } }, "both renamed"],
    [
      "renamed onto a written path",
      { files: { "b.txt": "x" }, rename: { "a.txt": "b.txt" } },
      "both renamed",
    ],
    [
      "two renames to one target",
      { rename: { "a.txt": "c.txt", "b.txt": "c.txt" } },
      "same target",
    ],
    ["chained rename", { rename: { "a.txt": "b.txt", "b.txt": "c.txt" } }, "chained"],
    ["rename onto itself", { rename: { "a.txt": "a.txt" } }, "same path"],
    ["empty segment", { delete: ["a//b.txt"] }, "empty"],
    ["delete not an array", { delete: "a.txt" }, "delete must be an array"],
    ["delete with a non-string", { delete: ["a.txt", 3] }, "delete must be an array"],
    ["rename not a map", { rename: ["a.txt", "b.txt"] }, "rename must be an object"],
  ])("refuses %s before cloning", async (_label, body, message) => {
    const env = await makeSeededEnv();
    const res = await app.fetch(commitReq({ files: null, ...body }), env);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(message);
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  it("still requires files when there is nothing to delete or rename", async () => {
    const env = await makeSeededEnv();
    const res = await app.fetch(commitReq({ files: null, delete: [] }), env);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("files must be an object");
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  it.each([
    ["only an empty files map", { files: {} }],
    ["empty edit containers", { files: {}, patch: {}, delete: [], rename: {}, mode: {} }],
    ["empty edits and no files", { files: null, delete: [], rename: {} }],
  ])("refuses a commit with %s before cloning (SI-117)", async (_label, body) => {
    const env = await makeSeededEnv();
    const res = await app.fetch(commitReq(body), env);
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/at least one|files must be an object/);
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  it("counts deletes and renames against the 2,000-path cap", async () => {
    const env = await makeSeededEnv();
    const files: Record<string, string> = {};
    for (let i = 0; i < 1000; i++) files[`f${i}.txt`] = "x";
    const deletes = Array.from({ length: 999 }, (_, i) => `d${i}.txt`);
    const res = await app.fetch(
      commitReq({ files, delete: deletes, rename: { "r.txt": "s.txt", "t.txt": "u.txt" } }),
      env,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("too many files");
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  it("lets a delete-only commit past validation to the clone", async () => {
    const env = await makeSeededEnv();
    // The stub clone hands back an empty fs, so the commit then fails; what
    // matters is that a body with no `files` reached the git work at all.
    await app.fetch(commitReq({ files: null, delete: ["old.txt"] }), env);
    expect(vi.mocked(cloneRepo)).toHaveBeenCalledTimes(1);
  });
});
