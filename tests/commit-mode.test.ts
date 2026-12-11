/**
 * SI-110: file modes in a workspace commit. `mode` sets a path's mode to
 * "100755" or "100644", so the executable bit can land with a write, a patch,
 * a rename or on its own. The git work is real (isomorphic-git over an
 * in-memory repo); only the push is stubbed.
 */
import git from "isomorphic-git";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

import type { StratumClient } from "../src/mcp/client";
import { buildTools } from "../src/mcp/tools";
import {
  applyCommitEdits,
  applyCommitModes,
  applyCommitPatches,
} from "../src/storage/commit-edits";
import { type NodeFS, commitAndPush } from "../src/storage/git-ops";
import { MemoryFS } from "../src/storage/memory-fs";
import { commitPathProblem } from "../src/utils/commit-paths";
import { createLogger } from "../src/utils/logger";

const logger = createLogger({ component: "test" });
const author = { name: "Seed", email: "seed@test", timestamp: 1700000000, timezoneOffset: 0 };

async function seed(files: Record<string, { contents: string; mode?: number }>): Promise<NodeFS> {
  const fs = new MemoryFS().toNodeFS();
  await git.init({ fs, dir: "/", defaultBranch: "main" });
  for (const [path, { contents, mode }] of Object.entries(files)) {
    await fs.promises.writeFile(`/${path}`, contents, mode !== undefined ? { mode } : undefined);
    await git.add({ fs, dir: "/", filepath: path });
  }
  await git.commit({ fs, dir: "/", message: "seed", author, committer: author });
  return fs;
}

/** What the commit route does, in its order. */
async function commit(
  fs: NodeFS,
  input: {
    files?: Record<string, string>;
    patch?: Record<string, string>;
    rename?: Record<string, string>;
    delete?: string[];
    mode: Record<string, string>;
  },
) {
  const files = input.files ?? {};
  const patched = await applyCommitPatches(fs, "/", input.patch ?? {}, logger);
  if (!patched.success) return patched;
  const writes = { ...files, ...patched.data };
  const staged = await applyCommitEdits(
    fs,
    "/",
    files,
    { delete: input.delete ?? [], rename: input.rename ?? {} },
    logger,
  );
  if (!staged.success) return staged;
  const moded = await applyCommitModes(fs, "/", writes, input.mode, logger);
  if (!moded.success) return moded;
  return commitAndPush(fs, "/", "https://r/ws.git", "tok", writes, "m", logger);
}

async function entry(fs: NodeFS, commitOid: string, path: string) {
  const segments = path.split("/");
  let oid = commitOid;
  for (const [index, name] of segments.entries()) {
    const { tree } = await git.readTree({ fs, dir: "/", oid });
    const found = tree.find((e) => e.path === name);
    if (!found) return undefined;
    if (index === segments.length - 1) return found;
    oid = found.oid;
  }
  return undefined;
}

beforeEach(() => {
  pushes.count = 0;
});

describe("file modes", () => {
  it("writes a new file as executable", async () => {
    const fs = await seed({ "a.txt": { contents: "a\n" } });
    const result = await commit(fs, {
      files: { "bin/run.sh": "echo hi\n", "plain.txt": "x\n" },
      mode: { "bin/run.sh": "100755" },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect((await entry(fs, result.data, "bin/run.sh"))?.mode).toBe("100755");
    expect((await entry(fs, result.data, "plain.txt"))?.mode).toBe("100644");
  });

  it("keeps a rename's bytes and sets the mode asked for", async () => {
    const fs = await seed({ "s.sh": { contents: "echo hi\n" } });
    const before = await git.resolveRef({ fs, dir: "/", ref: "HEAD" });
    const oid = (await entry(fs, before, "s.sh"))?.oid;
    const result = await commit(fs, {
      rename: { "s.sh": "bin/s.sh" },
      mode: { "bin/s.sh": "100755" },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const moved = await entry(fs, result.data, "bin/s.sh");
    expect(moved?.mode).toBe("100755");
    expect(moved?.oid).toBe(oid);
    expect(await entry(fs, result.data, "s.sh")).toBeUndefined();
  });

  it("changes only the mode of an untouched file", async () => {
    const fs = await seed({
      "tool.sh": { contents: "echo t\n" },
      "old.sh": { contents: "x\n", mode: 0o755 },
    });
    const result = await commit(fs, { mode: { "tool.sh": "100755", "old.sh": "100644" } });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect((await entry(fs, result.data, "tool.sh"))?.mode).toBe("100755");
    expect((await entry(fs, result.data, "old.sh"))?.mode).toBe("100644");
  });

  it("takes the executable bit off a file it rewrites", async () => {
    const fs = await seed({ "run.sh": { contents: "echo a\n", mode: 0o755 } });
    const result = await commit(fs, {
      patch: { "run.sh": "@@ -1 +1 @@\n-echo a\n+echo b\n" },
      mode: { "run.sh": "100644" },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect((await entry(fs, result.data, "run.sh"))?.mode).toBe("100644");
  });

  it("refuses a mode for a path that is neither written nor tracked, and pushes nothing", async () => {
    const fs = await seed({ "a.txt": { contents: "a\n" } });
    const result = await commit(fs, { mode: { "nope.sh": "100755" } });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toContain("cannot be given a mode");
    expect(pushes.count).toBe(0);
  });

  it("refuses a bad value, a deleted path and a renamed-away path", () => {
    const none = { files: {}, delete: [], rename: {} };
    expect(commitPathProblem({ ...none, mode: { "a.sh": "755" } })).toContain('"100755"');
    expect(commitPathProblem({ ...none, mode: { "a.sh": "120000" } })).toContain('"100644"');
    expect(commitPathProblem({ ...none, delete: ["a.sh"], mode: { "a.sh": "100755" } })).toContain(
      "delete",
    );
    expect(
      commitPathProblem({ ...none, rename: { "a.sh": "b.sh" }, mode: { "a.sh": "100755" } }),
    ).toContain("new path");
    expect(commitPathProblem({ ...none, mode: { ".git/hooks/x": "100755" } })).toContain(".git");
  });
});

describe("stratum_commit mode over MCP", () => {
  it("passes modes through to the API", async () => {
    const commitToWorkspace = vi.fn(async () => ({ workspace: "ws", commit: "abc" }));
    const tool = buildTools({ commitToWorkspace } as unknown as StratumClient).find(
      (t) => t.name === "stratum_commit",
    );
    const mode = { "run.sh": "100755" };
    const result = await tool?.handler({
      workspace: "ws",
      project_id: "p",
      message: "m",
      files: {},
      mode,
    });
    expect(result?.isError).toBeUndefined();
    expect(commitToWorkspace).toHaveBeenCalledWith("ws", "p", {}, "m", { mode });
  });
});
