/**
 * SI-110: a workspace commit answers with what it actually changed, read back
 * from the commit, so a caller can check the result against what it meant to
 * send. The git work is real (isomorphic-git over an in-memory repo); only the
 * push is stubbed.
 */
import git from "isomorphic-git";
import { describe, expect, it, vi } from "vitest";

const clone = vi.hoisted(() => ({ fs: null as unknown }));

vi.mock("isomorphic-git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("isomorphic-git")>();
  return {
    ...actual,
    default: { ...actual.default, push: vi.fn(async () => ({ ok: true, refs: {} })) },
  };
});

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "secret?expires=9999999999" })),
    cloneRepo: vi.fn(async () => ({ success: true, data: { fs: clone.fs, dir: "/" } })),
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
import {
  applyCommitEdits,
  applyCommitModes,
  applyCommitPatches,
} from "../src/storage/commit-edits";
import { commitLanded } from "../src/storage/commit-landed";
import { type NodeFS, commitAndPush } from "../src/storage/git-ops";
import { MemoryFS } from "../src/storage/memory-fs";
import type { Env, ProjectEntry } from "../src/types";
import { createLogger } from "../src/utils/logger";

const logger = createLogger({ component: "test" });
const author = { name: "Seed", email: "seed@test", timestamp: 1700000000, timezoneOffset: 0 };

async function seed(files: Record<string, string>): Promise<{ fs: NodeFS; head: string }> {
  const fs = new MemoryFS().toNodeFS();
  await git.init({ fs, dir: "/", defaultBranch: "main" });
  for (const [path, contents] of Object.entries(files)) {
    await fs.promises.writeFile(`/${path}`, contents);
    await git.add({ fs, dir: "/", filepath: path });
  }
  const head = await git.commit({ fs, dir: "/", message: "seed", author, committer: author });
  return { fs, head };
}

/** What the commit route does, in its order, then the read-back. */
async function commitAndRead(
  fs: NodeFS,
  input: {
    files?: Record<string, string>;
    patch?: Record<string, string>;
    rename?: Record<string, string>;
    delete?: string[];
    mode?: Record<string, string>;
  },
) {
  const files = input.files ?? {};
  const patched = await applyCommitPatches(fs, "/", input.patch ?? {}, logger);
  if (!patched.success) throw patched.error;
  const writes = { ...files, ...patched.data };
  const staged = await applyCommitEdits(
    fs,
    "/",
    files,
    { delete: input.delete ?? [], rename: input.rename ?? {} },
    logger,
  );
  if (!staged.success) throw staged.error;
  const moded = await applyCommitModes(fs, "/", writes, input.mode ?? {}, logger);
  if (!moded.success) throw moded.error;
  const commit = await commitAndPush(fs, "/", "https://r/ws.git", "tok", writes, "m", logger);
  if (!commit.success) throw commit.error;
  const landed = await commitLanded(fs, "/", commit.data, logger, [
    ...Object.keys(writes),
    ...Object.values(input.rename ?? {}),
    ...Object.keys(input.mode ?? {}),
  ]);
  if (!landed.success) throw landed.error;
  return { commit: commit.data, landed: landed.data };
}

const blobId = async (contents: string) =>
  (await git.hashBlob({ object: new TextEncoder().encode(contents) })).oid;

describe("what a commit landed", () => {
  it("lists every write, patch, delete, rename and mode with blob ids a caller can check", async () => {
    const { fs } = await seed({
      "keep.txt": "same\n",
      "edit.txt": "one\ntwo\n",
      "gone.txt": "bye\n",
      "old/name.sh": "echo hi\n",
      "lock.json": "a\nb\nc\n",
    });
    const { commit, landed } = await commitAndRead(fs, {
      files: { "edit.txt": "one\nTWO\n", "new/file.txt": "hello\n" },
      patch: { "lock.json": "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n" },
      delete: ["gone.txt"],
      rename: { "old/name.sh": "bin/name.sh" },
      mode: { "bin/name.sh": "100755" },
    });

    const { commit: object } = await git.readCommit({ fs, dir: "/", oid: commit });
    expect(landed.tree).toBe(object.tree);
    expect(landed.paths).toEqual([
      {
        path: "bin/name.sh",
        change: "added",
        oid: await blobId("echo hi\n"),
        size: 8,
        mode: "100755",
      },
      {
        path: "edit.txt",
        change: "modified",
        oid: await blobId("one\nTWO\n"),
        size: 8,
        mode: "100644",
      },
      { path: "gone.txt", change: "deleted" },
      {
        path: "lock.json",
        change: "modified",
        oid: await blobId("a\nB\nc\n"),
        size: 6,
        mode: "100644",
      },
      {
        path: "new/file.txt",
        change: "added",
        oid: await blobId("hello\n"),
        size: 6,
        mode: "100644",
      },
      { path: "old/name.sh", change: "deleted" },
    ]);
  });

  it("reports a mode change alone as a modified path with the same blob", async () => {
    const { fs } = await seed({ "run.sh": "echo a\n" });
    const { landed } = await commitAndRead(fs, { mode: { "run.sh": "100755" } });
    expect(landed.paths).toEqual([
      {
        path: "run.sh",
        change: "modified",
        oid: await blobId("echo a\n"),
        size: 7,
        mode: "100755",
      },
    ]);
  });

  it("lists each file of a directory the commit removed", async () => {
    const { fs } = await seed({ "d/a.txt": "a\n", "d/sub/b.txt": "b\n", "top.txt": "t\n" });
    const { landed } = await commitAndRead(fs, { delete: ["d/a.txt", "d/sub/b.txt"] });
    expect(landed.paths).toEqual([
      { path: "d/a.txt", change: "deleted" },
      { path: "d/sub/b.txt", change: "deleted" },
    ]);
  });

  it("lists a submodule (gitlink) path with its commit id and no size", async () => {
    const { fs, head } = await seed({ "top.txt": "t\n" });
    const sub = "a".repeat(40);
    await git.updateIndex({
      fs,
      dir: "/",
      filepath: "vendor/lib",
      oid: sub,
      mode: 0o160000,
      add: true,
    });
    const added = await git.commit({
      fs,
      dir: "/",
      message: "sub",
      author,
      committer: author,
      parent: [head],
    });
    const landedAdd = await commitLanded(fs, "/", added, logger);
    if (!landedAdd.success) throw landedAdd.error;
    expect(landedAdd.data.paths).toEqual([
      { path: "vendor/lib", change: "added", oid: sub, mode: "160000" },
    ]);

    await git.remove({ fs, dir: "/", filepath: "vendor/lib" });
    const removed = await git.commit({ fs, dir: "/", message: "unsub", author, committer: author });
    const landedRemove = await commitLanded(fs, "/", removed, logger);
    if (!landedRemove.success) throw landedRemove.error;
    expect(landedRemove.data.paths).toEqual([{ path: "vendor/lib", change: "deleted" }]);
  });

  it("leaves out a requested path the commit does not hold, and fails on any other read error", async () => {
    const { fs, head } = await seed({ "top.txt": "t\n" });
    const missing = await commitLanded(fs, "/", head, logger, ["no/such/dir/file.txt"]);
    if (!missing.success) throw missing.error;
    expect(missing.data.paths.map((entry) => entry.path)).toEqual(["top.txt"]);

    // top.txt is a file, so reading it as a directory is not a missing path.
    const broken = await commitLanded(fs, "/", head, logger, ["top.txt/inner"]);
    expect(broken.success).toBe(false);
  });

  it("counts every path of a root commit as added", async () => {
    const { fs, head } = await seed({ "a.txt": "a\n", "b/c.txt": "c\n" });
    const landed = await commitLanded(fs, "/", head, logger);
    expect(landed.success).toBe(true);
    if (!landed.success) return;
    expect(landed.data.paths.map((p) => [p.path, p.change])).toEqual([
      ["a.txt", "added"],
      ["b/c.txt", "added"],
    ]);
  });

  it("lists a write the workspace already held as unchanged, with its blob", async () => {
    const { fs } = await seed({ "a.txt": "same\n", "deep/dir/b.sh": "run\n", "c.txt": "c\n" });
    const { landed } = await commitAndRead(fs, {
      files: { "a.txt": "same\n", "deep/dir/b.sh": "run\n", "c.txt": "C\n" },
    });
    expect(landed.paths).toEqual([
      { path: "a.txt", change: "unchanged", oid: await blobId("same\n"), size: 5, mode: "100644" },
      { path: "c.txt", change: "modified", oid: await blobId("C\n"), size: 2, mode: "100644" },
      {
        path: "deep/dir/b.sh",
        change: "unchanged",
        oid: await blobId("run\n"),
        size: 4,
        mode: "100644",
      },
    ]);
  });
});

describe("the commit route's answer", () => {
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

  it("includes what landed: the tree id and each changed path", async () => {
    const { fs } = await seed({ "a.txt": "a\n", "b.txt": "b\n" });
    clone.fs = fs;
    const res = await app.fetch(
      new Request("http://localhost/api/workspaces/myws/commit", {
        method: "POST",
        headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: PROJECT_ID,
          message: "m",
          files: { "c.txt": "c\n" },
          delete: ["b.txt"],
        }),
      }),
      await seededEnv(),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      commit: string;
      landed: { tree: string; paths: Array<{ path: string; change: string; oid?: string }> };
    };
    const { commit } = await git.readCommit({ fs, dir: "/", oid: body.commit });
    expect(body.landed.tree).toBe(commit.tree);
    expect(body.landed.paths).toEqual([
      { path: "b.txt", change: "deleted" },
      { path: "c.txt", change: "added", oid: await blobId("c\n"), size: 2, mode: "100644" },
    ]);
  });
});
