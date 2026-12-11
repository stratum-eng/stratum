/**
 * SI-110: `applyCommitEdits` stages deletes and renames, `commitAndPush`
 * commits them with the writes in one commit (the order the commit route runs
 * them in), and `stratum_commit` exposes them over MCP.
 *
 * The git work is real (isomorphic-git over an in-memory repo); only the push
 * is stubbed, since it is the one network leg. The assertions read the
 * resulting commit's tree, which is what the push would have sent.
 */
import git from "isomorphic-git";
import { beforeEach, describe, expect, it, vi } from "vitest";

const pushes = vi.hoisted(() => ({ count: 0 }));

vi.mock("isomorphic-git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("isomorphic-git")>();
  const real = actual.default;
  return {
    ...actual,
    default: {
      ...real,
      push: vi.fn(async () => {
        pushes.count++;
        return { ok: true, refs: {} };
      }),
    },
  };
});

import type { StratumClient } from "../src/mcp/client";
import { buildTools } from "../src/mcp/tools";
import { type CommitEdits, applyCommitEdits } from "../src/storage/commit-edits";
import { type NodeFS, commitAndPush } from "../src/storage/git-ops";
import { MemoryFS } from "../src/storage/memory-fs";
import { commitPathProblem, isGitDirPath } from "../src/utils/commit-paths";
import { createLogger } from "../src/utils/logger";

const logger = createLogger({ component: "test" });
const REMOTE = "https://r/ws.git";
const author = { name: "Seed", email: "seed@test", timestamp: 1700000000, timezoneOffset: 0 };

/** A repo with one commit holding the given files; `exec` paths get mode 100755. */
async function seed(
  files: Record<string, string | Uint8Array>,
  exec: string[] = [],
): Promise<NodeFS> {
  const fs = new MemoryFS().toNodeFS();
  await git.init({ fs, dir: "/", defaultBranch: "main" });
  for (const [path, content] of Object.entries(files)) {
    await fs.promises.writeFile(`/${path}`, content);
    if (exec.includes(path)) {
      const oid = await git.writeBlob({
        fs,
        dir: "/",
        blob: typeof content === "string" ? new TextEncoder().encode(content) : content,
      });
      await git.updateIndex({ fs, dir: "/", filepath: path, oid, mode: 0o100755, add: true });
    } else {
      await git.add({ fs, dir: "/", filepath: path });
    }
  }
  await git.commit({ fs, dir: "/", message: "seed", author, committer: author });
  return fs;
}

/** Every file in a commit's tree, with its blob id and mode. */
async function treeOf(
  fs: NodeFS,
  oid: string,
): Promise<Map<string, { oid: string; mode: number }>> {
  const out = new Map<string, { oid: string; mode: number }>();
  await git.walk({
    fs,
    dir: "/",
    trees: [git.TREE({ ref: oid })],
    map: async (filepath, [entry]) => {
      if (entry && (await entry.type()) === "blob") {
        out.set(filepath, { oid: await entry.oid(), mode: await entry.mode() });
      }
      return true;
    },
  });
  return out;
}

async function headTree(fs: NodeFS) {
  return treeOf(fs, await git.resolveRef({ fs, dir: "/", ref: "HEAD" }));
}

/** What the commit route does: stage the edits, then commit them with the writes. */
async function commit(fs: NodeFS, files: Record<string, string>, edits: CommitEdits) {
  const staged = await applyCommitEdits(fs, "/", files, edits, logger);
  if (!staged.success) return staged;
  return commitAndPush(fs, "/", REMOTE, "tok", files, "m", logger, undefined, "main");
}

beforeEach(() => {
  pushes.count = 0;
});

describe("commitPathProblem", () => {
  it("accepts a consistent commit", () => {
    expect(
      commitPathProblem({
        files: { "src/a.ts": "x", ".gitignore": "y", "docs/.github-notes.md": "z" },
        delete: ["old/b.ts", ".github/workflows/old.yml"],
        rename: { "c.ts": "d.ts", "e/f.ts": "g/h.ts" },
      }),
    ).toBeNull();
  });

  it("refuses a created file that another created path needs as a directory", () => {
    expect(commitPathProblem({ files: { d: "x", "d/x": "y" }, delete: [], rename: {} })).toContain(
      "used as a directory",
    );
    expect(
      commitPathProblem({ files: { d: "x" }, delete: [], rename: { "a.txt": "d/a.txt" } }),
    ).toContain("used as a directory");
  });

  it("treats only a whole .git segment, in any case, as the git directory", () => {
    expect(isGitDirPath(".git")).toBe(true);
    expect(isGitDirPath(".git/config")).toBe(true);
    expect(isGitDirPath("vendor/lib/.Git/HEAD")).toBe(true);
    expect(isGitDirPath(".gitignore")).toBe(false);
    expect(isGitDirPath(".github/workflows/ci.yml")).toBe(false);
    expect(isGitDirPath("a.git/b")).toBe(false);
  });
});

describe("deletes and renames in a commit", () => {
  it("deletes, renames and writes in one commit", async () => {
    const fs = await seed({
      "keep.txt": "keep\n",
      "gone.txt": "bye\n",
      "dir/old-name.txt": "moved\n",
      "dir/also-gone.txt": "bye\n",
    });
    const before = await headTree(fs);

    const result = await commit(
      fs,
      { "new.txt": "hello\n" },
      {
        delete: ["gone.txt", "dir/also-gone.txt"],
        rename: { "dir/old-name.txt": "other/new-name.txt" },
      },
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(pushes.count).toBe(1);

    const tree = await treeOf(fs, result.data);
    expect([...tree.keys()].sort()).toEqual(["keep.txt", "new.txt", "other/new-name.txt"]);
    // A rename moves the same blob: no bytes passed through a string.
    expect(tree.get("other/new-name.txt")?.oid).toBe(before.get("dir/old-name.txt")?.oid);
    expect(tree.get("keep.txt")?.oid).toBe(before.get("keep.txt")?.oid);
  });

  it("commits a delete with no writes", async () => {
    const fs = await seed({ "a.txt": "a\n", "tests/node-sqlite.d.ts": "declare module 'x';\n" });
    const result = await commit(
      fs,
      {},
      {
        delete: ["tests/node-sqlite.d.ts"],
      },
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect([...(await treeOf(fs, result.data)).keys()]).toEqual(["a.txt"]);
  });

  it("keeps a binary file's bytes and an executable bit across a rename", async () => {
    const bytes = new Uint8Array([0, 159, 146, 150, 255, 10, 0]);
    const fs = await seed({ "logo.png": bytes, "run.sh": "#!/bin/sh\necho hi\n" }, ["run.sh"]);
    const before = await headTree(fs);
    expect(before.get("run.sh")?.mode).toBe(0o100755);

    const result = await commit(
      fs,
      {},
      {
        rename: { "logo.png": "assets/logo.png", "run.sh": "bin/run.sh" },
      },
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    const tree = await treeOf(fs, result.data);
    expect(tree.get("assets/logo.png")?.oid).toBe(before.get("logo.png")?.oid);
    expect(tree.get("bin/run.sh")).toEqual(before.get("run.sh"));
    const { blob } = await git.readBlob({
      fs,
      dir: "/",
      oid: tree.get("assets/logo.png")?.oid as string,
    });
    expect([...blob]).toEqual([...bytes]);
  });

  it.each([
    ["a missing delete", { delete: ["nope.txt"] }, "not a file in the workspace"],
    ["a directory as a delete", { delete: ["dir"] }, "not a file in the workspace"],
    ["a missing rename source", { rename: { "nope.txt": "b.txt" } }, "not a file in the workspace"],
    ["a rename onto an existing file", { rename: { "a.txt": "dir/b.txt" } }, "already exists"],
    ["a rename onto a directory", { rename: { "a.txt": "dir" } }, "clashes"],
    ["a rename under an existing file", { rename: { "a.txt": "dir/b.txt/c.txt" } }, "clashes"],
  ])("refuses %s and pushes nothing", async (_label, edits, message) => {
    const fs = await seed({ "a.txt": "a\n", "dir/b.txt": "b\n" });
    const head = await git.resolveRef({ fs, dir: "/", ref: "HEAD" });
    const result = await commit(fs, {}, edits);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("INVALID_INPUT");
      expect(result.error.message).toContain(message);
    }
    expect(pushes.count).toBe(0);
    expect(await git.resolveRef({ fs, dir: "/", ref: "HEAD" })).toBe(head);
  });

  it("lets a write reuse a path a delete freed in the same commit", async () => {
    // `dir/` holds one file; deleting it frees `dir` for a file of that name.
    const fs = await seed({ "a.txt": "a\n", "dir/only.txt": "x\n" });
    const result = await commit(fs, { dir: "now a file\n" }, { delete: ["dir/only.txt"] });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect([...(await treeOf(fs, result.data)).keys()].sort()).toEqual(["a.txt", "dir"]);
  });

  it("refuses a .git path and a path named twice at the choke point, before any git work", async () => {
    // An empty fs: the refusal has to come before anything reads it.
    const fs = {} as NodeFS;
    for (const edits of [
      { delete: [".git/HEAD"] },
      { delete: ["a.txt"], rename: { "a.txt": "b.txt" } },
    ]) {
      const result = await commit(fs, {}, edits);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.code).toBe("INVALID_INPUT");
    }
    const written = await commit(fs, { ".git/config": "x" }, {});
    expect(written.success).toBe(false);
    expect(pushes.count).toBe(0);
  });

  it("deletes protected config like any other file, so the diff still names it", async () => {
    // Protected-config handling reads the change's diff, whose header names a
    // deleted file on its old side; the commit only has to really delete it.
    const fs = await seed({ ".stratum/policy.yaml": "evaluators: []\n", "a.txt": "a\n" });
    const result = await commit(fs, {}, { delete: [".stratum/policy.yaml"] });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect((await treeOf(fs, result.data)).has(".stratum/policy.yaml")).toBe(false);
  });
});

describe("stratum_commit over MCP", () => {
  function commitTool(commitToWorkspace: ReturnType<typeof vi.fn>) {
    const client = { commitToWorkspace } as unknown as StratumClient;
    const tool = buildTools(client).find((t) => t.name === "stratum_commit");
    if (!tool) throw new Error("stratum_commit is missing");
    return tool;
  }

  it("passes deletes and renames through to the API", async () => {
    const commitToWorkspace = vi.fn(async () => ({ workspace: "ws", commit: "abc" }));
    const result = await commitTool(commitToWorkspace).handler({
      workspace: "ws",
      project_id: "p",
      message: "m",
      files: {},
      delete: ["old.txt"],
      rename: { "a.txt": "b.txt" },
    });
    expect(result.isError).toBeUndefined();
    expect(commitToWorkspace).toHaveBeenCalledWith("ws", "p", {}, "m", {
      delete: ["old.txt"],
      rename: { "a.txt": "b.txt" },
    });
  });

  it("sends a files-only commit exactly as before", async () => {
    const commitToWorkspace = vi.fn(async () => ({ workspace: "ws", commit: "abc" }));
    await commitTool(commitToWorkspace).handler({
      workspace: "ws",
      project_id: "p",
      message: "m",
      files: { "a.txt": "x" },
    });
    expect(commitToWorkspace).toHaveBeenCalledWith("ws", "p", { "a.txt": "x" }, "m", {});
  });

  it("refuses a commit with nothing in it as an argument problem", async () => {
    const commitToWorkspace = vi.fn();
    const result = await commitTool(commitToWorkspace).handler({
      workspace: "ws",
      project_id: "p",
      message: "m",
      files: {},
      delete: [],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Invalid arguments for stratum_commit");
    expect(commitToWorkspace).not.toHaveBeenCalled();
  });
});
