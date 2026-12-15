/**
 * SI-110: patch entries in a workspace commit. A unified diff per path is
 * applied to the file as the workspace has it, so a large file (a lockfile)
 * can change without its whole contents passing through one tool call.
 *
 * The git work is real (isomorphic-git over an in-memory repo); only the push
 * is stubbed. The route tests stub the network legs the same way
 * `commit-input-validation.test.ts` does and prove each refusal comes before
 * any git work.
 */
import { createHash } from "node:crypto";
import { createPatch } from "diff";
import git from "isomorphic-git";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const pushes = vi.hoisted(() => ({ count: 0 }));

vi.mock("isomorphic-git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("isomorphic-git")>();
  return {
    ...actual,
    default: {
      ...actual.default,
      push: vi.fn(async () => {
        pushes.count++;
        return { ok: true, refs: {} };
      }),
    },
  };
});

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "secret?expires=9999999999" })),
    cloneRepo: vi.fn(async () => ({ success: true, data: { fs: {}, dir: "/tmp/x" } })),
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

import app from "../src/index";
import type { StratumClient } from "../src/mcp/client";
import { buildTools } from "../src/mcp/tools";
import { applyCommitEdits, applyCommitPatches } from "../src/storage/commit-edits";
import { type NodeFS, cloneRepo, commitAndPush } from "../src/storage/git-ops";
import { MemoryFS } from "../src/storage/memory-fs";
import type { Env, ProjectEntry } from "../src/types";
import { commitPathProblem } from "../src/utils/commit-paths";
import { createLogger } from "../src/utils/logger";

const logger = createLogger({ component: "test" });
const author = { name: "Seed", email: "seed@test", timestamp: 1700000000, timezoneOffset: 0 };

async function seed(files: Record<string, string | Uint8Array>): Promise<NodeFS> {
  const fs = new MemoryFS().toNodeFS();
  await git.init({ fs, dir: "/", defaultBranch: "main" });
  for (const [path, content] of Object.entries(files)) {
    await fs.promises.writeFile(`/${path}`, content);
    await git.add({ fs, dir: "/", filepath: path });
  }
  await git.commit({ fs, dir: "/", message: "seed", author, committer: author });
  return fs;
}

async function readAt(fs: NodeFS, oid: string, path: string): Promise<string> {
  const { blob } = await git.readBlob({ fs, dir: "/", oid, filepath: path });
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(blob);
}

/** What the commit route does: resolve patches, stage edits, commit. */
async function commit(
  fs: NodeFS,
  files: Record<string, string>,
  patch: Record<string, string>,
  edits: { delete?: string[] } = {},
) {
  const patched = await applyCommitPatches(fs, "/", patch, logger);
  if (!patched.success) return patched;
  const staged = await applyCommitEdits(fs, "/", files, edits, logger);
  if (!staged.success) return staged;
  return commitAndPush(
    fs,
    "/",
    "https://r/ws.git",
    "tok",
    { ...files, ...patched.data },
    "m",
    logger,
  );
}

beforeEach(() => {
  pushes.count = 0;
  vi.mocked(cloneRepo).mockClear();
});

describe("patch entries", () => {
  const lock = `${Array.from({ length: 400 }, (_, i) => `  "pkg-${i}": "1.0.${i}",`).join("\n")}\n`;

  it("applies a git-style diff to a large file, sending only the hunk", async () => {
    const fs = await seed({ "package-lock.json": lock, "a.txt": "a\n" });
    const next = lock.replace('"pkg-200": "1.0.200"', '"pkg-200": "2.0.0"');
    const diff = createPatch("package-lock.json", lock, next)
      .replace("--- package-lock.json", "--- a/package-lock.json")
      .replace("+++ package-lock.json", "+++ b/package-lock.json");
    expect(diff.length).toBeLessThan(lock.length / 10);

    const result = await commit(fs, {}, { "package-lock.json": diff }, { delete: ["a.txt"] });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(pushes.count).toBe(1);
    expect(await readAt(fs, result.data, "package-lock.json")).toBe(next);
  });

  it("applies bare hunks with no headers", async () => {
    const fs = await seed({ "f.txt": "one\ntwo\nthree\n" });
    const result = await commit(fs, {}, { "f.txt": "@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n" });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(await readAt(fs, result.data, "f.txt")).toBe("one\nTWO\nthree\n");
  });

  it("applies one file's section of real git diff output", async () => {
    // Exactly what `git diff` printed for this edit, extended headers and the
    // no-final-newline marker included.
    const fs = await seed({ "f.txt": "one\ntwo\nthree" });
    const gitDiff = [
      "diff --git a/f.txt b/f.txt",
      "index 54d55bf..a9beb14 100644",
      "--- a/f.txt",
      "+++ b/f.txt",
      "@@ -1,3 +1,3 @@",
      " one",
      "-two",
      "+TWO",
      " three",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    const result = await commit(fs, {}, { "f.txt": gitDiff });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(await readAt(fs, result.data, "f.txt")).toBe("one\nTWO\nthree");
  });

  it("reads a header path git quoted, as git diff prints a non-ASCII name (SI-148)", async () => {
    const fs = await seed({ "café.txt": "one\n" });
    const gitDiff = [
      'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
      "index 5626abf..d35a5f4 100644",
      '--- "a/caf\\303\\251.txt"',
      '+++ "b/caf\\303\\251.txt"',
      "@@ -1 +1 @@",
      "-one",
      "+ONE",
      "",
    ].join("\n");
    const result = await commit(fs, {}, { "café.txt": gitDiff });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(await readAt(fs, result.data, "café.txt")).toBe("ONE\n");
  });

  it("keeps an executable file executable", async () => {
    const fs = new MemoryFS().toNodeFS();
    await git.init({ fs, dir: "/", defaultBranch: "main" });
    await fs.promises.writeFile("/run.sh", "echo a\n", { mode: 0o755 } as never);
    await git.add({ fs, dir: "/", filepath: "run.sh" });
    await git.commit({ fs, dir: "/", message: "seed", author, committer: author });
    const result = await commit(fs, {}, { "run.sh": "@@ -1 +1 @@\n-echo a\n+echo b\n" });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const { tree } = await git.readTree({ fs, dir: "/", oid: result.data });
    expect(tree.find((e) => e.path === "run.sh")?.mode).toBe("100755");
  });

  it("keeps a byte-order mark and a missing final newline", async () => {
    const bom = String.fromCharCode(0xfeff);
    const base = `${bom}first\nsecond`;
    const fs = await seed({ "bom.txt": base });
    const next = `${bom}first\nSECOND`;
    const result = await commit(fs, {}, { "bom.txt": createPatch("bom.txt", base, next) });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(await readAt(fs, result.data, "bom.txt")).toBe(next);
  });

  it.each([
    [
      "context that does not match",
      { "f.txt": "@@ -1,2 +1,2 @@\n nope\n-two\n+TWO\n" },
      "does not apply",
    ],
    [
      "a file that is not tracked",
      { "new.txt": "@@ -0,0 +1 @@\n+x\n" },
      "not a file in the workspace",
    ],
    ["a directory", { dir: "@@ -1 +1 @@\n-x\n+y\n" }, "not a file in the workspace"],
    ["text with no hunks", { "f.txt": "just some text\n" }, "exactly one file"],
    [
      "two files in one entry",
      { "f.txt": `${createPatch("f.txt", "one\n", "1\n")}${createPatch("g.txt", "a\n", "b\n")}` },
      "exactly one file",
    ],
    [
      "a header naming another file",
      { "f.txt": createPatch("g.txt", "one\ntwo\nthree\n", "one\n2\nthree\n") },
      "names another file",
    ],
    ["a binary file", { "bin.dat": "@@ -1 +1 @@\n-x\n+y\n" }, "not a UTF-8 text file"],
  ])("refuses %s and pushes nothing", async (_label, patch, message) => {
    const fs = await seed({
      "f.txt": "one\ntwo\nthree\n",
      "dir/inner.txt": "x\n",
      "bin.dat": new Uint8Array([120, 0, 10]),
    });
    const result = await commit(fs, {}, patch);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("INVALID_INPUT");
      expect(result.error.message).toContain(message);
    }
    expect(pushes.count).toBe(0);
  });

  it("refuses a path that is patched and written, deleted or renamed", () => {
    const patch = { "a.txt": "@@ -1 +1 @@\n-a\n+b\n" };
    const none = { files: {}, delete: [], rename: {} };
    expect(commitPathProblem({ ...none, files: { "a.txt": "x" }, patch })).toContain("patched");
    expect(commitPathProblem({ ...none, delete: ["a.txt"], patch })).toContain("patched");
    expect(commitPathProblem({ ...none, rename: { "a.txt": "b.txt" }, patch })).toContain(
      "patched",
    );
    expect(commitPathProblem({ ...none, rename: { "c.txt": "a.txt" }, patch })).toContain(
      "patched",
    );
    expect(commitPathProblem({ ...none, patch: { ".git/config": "x" } })).toContain(".git");
    expect(commitPathProblem({ ...none, patch: { "../x": "x" } })).toContain("repo-relative");
  });
});

describe("commit route patch validation", () => {
  const PROJECT_ID = "0f1e2d3c-4b5a-4978-8765-43210fedcba9";

  async function seededEnv(): Promise<Env> {
    const store = new Map<string, string>();
    const env = {
      ARTIFACTS: { delete: vi.fn(async () => true) },
      STATE: {
        get: async (key: string) => store.get(key) ?? null,
        put: async (key: string, value: string) => {
          store.set(key, value);
        },
        delete: async (key: string) => {
          store.delete(key);
        },
        list: async ({ prefix }: { prefix?: string } = {}) => ({
          keys: [...store.keys()]
            .filter((k) => k.startsWith(prefix ?? ""))
            .map((name) => ({ name })),
          list_complete: true,
          cacheStatus: null,
        }),
      },
      DB: {},
    } as unknown as Env;
    const project: ProjectEntry = {
      id: PROJECT_ID,
      name: "repo",
      slug: "repo",
      namespace: "@owner",
      ownerId: "user_owner",
      ownerType: "user",
      remote: "https://acct.artifacts.cloudflare.net/git/@owner/repo.git",
      createdAt: new Date().toISOString(),
      visibility: "private",
    };
    await env.STATE.put("project:@owner:repo", JSON.stringify(project));
    await env.STATE.put(
      `workspace:${PROJECT_ID}:myws`,
      JSON.stringify({
        name: "myws",
        remote: "https://acct.artifacts.cloudflare.net/git/@owner/myws.git",
        parent: PROJECT_ID,
        createdAt: new Date().toISOString(),
        createdByUserId: "user_owner",
      }),
    );
    return env;
  }

  function req(body: Record<string, unknown>): Request {
    return new Request("http://localhost/api/workspaces/myws/commit", {
      method: "POST",
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: PROJECT_ID, message: "m", ...body }),
    });
  }

  it.each([
    ["patch not a map", { patch: ["x"] }, "patch must be an object"],
    ["patch inside .git", { patch: { ".git/config": "x" } }, ".git"],
    ["patched and written", { files: { "a.txt": "x" }, patch: { "a.txt": "y" } }, "patched"],
    ["mode not a map", { mode: ["100755"] }, "mode must be an object"],
    ["a mode that is not a file mode", { mode: { "a.sh": "777" } }, "100755"],
    [
      "a patch over the per-file cap",
      { patch: { "a.txt": "x".repeat(10 * 1024 * 1024 + 1) } },
      "per-file",
    ],
  ])("refuses %s before cloning", async (_label, body, message) => {
    const res = await app.fetch(req(body), await seededEnv());
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(message);
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  const DIFF =
    "diff --git a/f.txt b/f.txt\nindex 7898192..6178079 100644\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-a\n+b\n";

  it.each([
    [
      "a diff with files",
      { diff: DIFF, base: "abc1234", files: { "a.txt": "x" } },
      "send diff alone",
    ],
    [
      "a diff with patch",
      { diff: DIFF, base: "abc1234", patch: { "a.txt": "x" } },
      "send diff alone",
    ],
    ["a diff without a base", { diff: DIFF }, "base is required"],
    ["a diff with a malformed base", { diff: DIFF, base: "main" }, "base is required"],
    ["a malformed sha256", { diff: DIFF, base: "abc1234", sha256: "xyz" }, "64 hex"],
    [
      "a diff whose sha256 does not match",
      { diff: DIFF, base: "abc1234", sha256: "0".repeat(64) },
      "changed in transit",
    ],
    ["a diff that is not git output", { diff: "hello\n", base: "abc1234" }, "could not be read"],
    [
      "a diff with a broken hunk",
      { diff: DIFF.replace("@@ -1 +1 @@", "@@ -1,2 +1 @@"), base: "abc1234" },
      "hunk 1",
    ],
    [
      "a diff path that escapes the repo",
      {
        diff: "diff --git a/../x b/../x\nnew file mode 100644\nindex 0000000..e69de29\n",
        base: "abc1234",
      },
      "repo-relative",
    ],
  ])("refuses %s before cloning", async (_label, body, message) => {
    const res = await app.fetch(req(body), await seededEnv());
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(message);
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  it("lets a diff with a matching sha256 past validation to the clone", async () => {
    const sha256 = createHash("sha256").update(DIFF, "utf8").digest("hex");
    await app.fetch(req({ diff: DIFF, base: "abc1234", sha256 }), await seededEnv());
    expect(vi.mocked(cloneRepo)).toHaveBeenCalledTimes(1);
    // A diff is applied to the index alone, so nothing is checked out (SI-45).
    expect(vi.mocked(cloneRepo).mock.calls[0]?.[3]).toMatchObject({ noCheckout: true });
  });

  it.each([
    [
      "an upload with a diff",
      { upload: `upl_${"a".repeat(32)}`, parts: 1, sha256: "0".repeat(64), diff: DIFF },
      "send upload alone",
    ],
    [
      "a malformed upload id",
      { upload: "upl_x", parts: 1, sha256: "0".repeat(64) },
      "upload must be",
    ],
    [
      "an upload without parts",
      { upload: `upl_${"a".repeat(32)}`, sha256: "0".repeat(64) },
      "parts is required",
    ],
    [
      "an upload without a sha256",
      { upload: `upl_${"a".repeat(32)}`, parts: 1 },
      "sha256 is required",
    ],
  ])("refuses %s before cloning", async (_label, body, message) => {
    const res = await app.fetch(req(body), await seededEnv());
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(message);
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
  });

  function partReq(body: Record<string, unknown>): Request {
    return new Request("http://localhost/api/workspaces/myws/commit-parts", {
      method: "POST",
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: PROJECT_ID, kind: "diff", ...body }),
    });
  }
  const hash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

  it("takes a diff in parts and lets the finished upload past validation to the clone", async () => {
    const env = await seededEnv();
    (env as unknown as { DB: D1Database }).DB = makeSqliteD1().db;
    const [one, two] = [DIFF.slice(0, 40), DIFF.slice(40)];
    const first = await app.fetch(partReq({ part: 1, data: one, sha256: hash(one) }), env);
    expect(first.status).toBe(200);
    const { upload } = (await first.json()) as { upload: string };
    const missing = await app.fetch(
      req({ upload, parts: 2, sha256: hash(DIFF), base: "abc1234" }),
      env,
    );
    expect(missing.status).toBe(400);
    expect(await missing.text()).toContain("missing part 2 of 2");
    const second = await app.fetch(partReq({ upload, part: 2, data: two, sha256: hash(two) }), env);
    expect(((await second.json()) as { received: number[] }).received).toEqual([1, 2]);
    const wrong = await app.fetch(
      req({ upload, parts: 2, sha256: "0".repeat(64), base: "abc1234" }),
      env,
    );
    expect(await wrong.text()).toContain("changed in transit");
    expect(vi.mocked(cloneRepo)).not.toHaveBeenCalled();
    await app.fetch(req({ upload, parts: 2, sha256: hash(DIFF), base: "abc1234" }), env);
    expect(vi.mocked(cloneRepo)).toHaveBeenCalledTimes(1);
  });

  it("refuses a part whose data does not match its sha256", async () => {
    const env = await seededEnv();
    (env as unknown as { DB: D1Database }).DB = makeSqliteD1().db;
    const res = await app.fetch(partReq({ part: 1, data: "abc", sha256: hash("abd") }), env);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("arrived changed in transit");
  });

  it("lets a patch-only commit past validation to the clone", async () => {
    await app.fetch(req({ patch: { "a.txt": "@@ -1 +1 @@\n-a\n+b\n" } }), await seededEnv());
    expect(vi.mocked(cloneRepo)).toHaveBeenCalledTimes(1);
    // A patch reads the file it changes from the checked-out copy.
    expect(vi.mocked(cloneRepo).mock.calls[0]?.[3]).not.toHaveProperty("noCheckout");
  });
});

describe("stratum_commit patch over MCP", () => {
  it("passes patch entries through to the API", async () => {
    const commitToWorkspace = vi.fn(async () => ({ workspace: "ws", commit: "abc" }));
    const tool = buildTools({ commitToWorkspace } as unknown as StratumClient).find(
      (t) => t.name === "stratum_commit",
    );
    const patch = { "a.txt": "@@ -1 +1 @@\n-a\n+b\n" };
    const result = await tool?.handler({
      workspace: "ws",
      project_id: "p",
      message: "m",
      files: {},
      patch,
    });
    expect(result?.isError).toBeUndefined();
    expect(commitToWorkspace).toHaveBeenCalledWith("ws", "p", {}, "m", { patch });
  });
});
