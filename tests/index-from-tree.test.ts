/**
 * The index written from a tree, with no checkout (SI-45), is the index git
 * itself would have: real `git` reads it, finds it equal to HEAD, and builds
 * the same tree from it; isomorphic-git commits from it unchanged.
 */
import { execFileSync } from "node:child_process";
import * as nodeFs from "node:fs";
import git from "isomorphic-git";
import { afterEach, describe, expect, it } from "vitest";
import { parseGitDiff, stageCommitDiff } from "../src/storage/commit-diff";
import type { NodeFS } from "../src/storage/git-ops";
import { encodeIndex, writeIndexFromTree } from "../src/storage/index-from-tree";
import type { Logger } from "../src/utils/logger";

const logger = {
  trace: () => {},
  fatal: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
} as unknown as Logger;

/** No user or system git config: a contributor's settings must not decide a test. */
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

const repos: string[] = [];
const fs = nodeFs as unknown as NodeFS;

function run(repo: string, args: string[], input?: string): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: GIT_ENV,
    ...(input !== undefined ? { input } : {}),
  }).trim();
}

afterEach(() => {
  for (const dir of repos.splice(0)) execFileSync("rm", ["-rf", dir], { encoding: "utf8" });
});

/**
 * A repo whose HEAD tree has nested directories, an executable, a symlink, a
 * submodule, non-ASCII and quoted names, and paths whose byte order differs
 * from a per-directory order (`a-b`, `a.b`, `a/b`). Then its index and working
 * tree are removed, as a clone with no checkout leaves them.
 */
function repoWithoutCheckout(): string {
  const dir = execFileSync("mktemp", ["-d"], { encoding: "utf8" }).trim();
  repos.push(dir);
  run(dir, ["init", "--quiet", "--initial-branch=main"]);
  const blob = (content: string) => run(dir, ["hash-object", "-w", "--stdin"], content);
  const add = (mode: string, oid: string, path: string) =>
    run(dir, ["update-index", "--add", "--cacheinfo", `${mode},${oid},${path}`]);
  add("100644", blob("readme\n"), "README.md");
  add("100755", blob("#!/bin/sh\necho hi\n"), "scripts/run.sh");
  add("120000", blob("README.md"), "link-to-readme");
  add("100644", blob("dash\n"), "a-b");
  add("100644", blob("dot\n"), "a.b");
  add("100644", blob("slash\n"), "a/b");
  add("100644", blob("deep\n"), "src/lib/deep/file.ts");
  add("100644", blob("café\n"), "docs/café.md");
  add("100644", blob("quoted\n"), 'docs/with "quotes" and spaces.txt');
  add("160000", "1111111111111111111111111111111111111111", "vendor/sub");
  run(dir, ["commit", "--quiet", "-m", "base"]);
  nodeFs.rmSync(`${dir}/.git/index`);
  return dir;
}

describe("writeIndexFromTree", () => {
  it("writes the index git would have, with no file checked out", async () => {
    const dir = repoWithoutCheckout();

    const count = await writeIndexFromTree(fs, dir);

    expect(count).toBe(10);
    // git reads it (it checks the trailer), lists exactly HEAD's entries, and
    // sees no staged difference from HEAD.
    const listed = run(dir, ["ls-files", "--stage", "-z"]).split("\0").filter(Boolean);
    const tree = run(dir, ["ls-tree", "-r", "-z", "HEAD"]).split("\0").filter(Boolean);
    expect(listed.map((line) => line.replace(" 0\t", "\t"))).toEqual(
      tree.map((line) => line.replace(/ (blob|commit) /, " ")),
    );
    run(dir, ["diff", "--cached", "--quiet", "HEAD"]);
    expect(run(dir, ["write-tree"])).toBe(run(dir, ["rev-parse", "HEAD^{tree}"]));
    // Nothing was written to the working tree.
    expect(nodeFs.readdirSync(dir)).toEqual([".git"]);
  });

  it("lets isomorphic-git commit an index change on top of it", async () => {
    const dir = repoWithoutCheckout();
    await writeIndexFromTree(fs, dir);

    const oid = await git.writeBlob({ fs, dir, blob: new TextEncoder().encode("new\n") });
    await git.updateIndex({ fs, dir, filepath: "src/lib/new.ts", oid, mode: 0o100644, add: true });
    await git.remove({ fs, dir, filepath: "a.b" });
    const commit = await git.commit({
      fs,
      dir,
      message: "edit",
      author: { name: "t", email: "t@example.com" },
    });

    expect(run(dir, ["rev-parse", "HEAD"])).toBe(commit);
    expect(run(dir, ["diff", "--name-status", "HEAD~1", "HEAD"]).split("\n")).toEqual([
      "D\ta.b",
      "A\tsrc/lib/new.ts",
    ]);
    // Every other entry, the symlink, executable and submodule included, is unchanged.
    expect(run(dir, ["ls-tree", "-r", "HEAD", "scripts", "link-to-readme", "vendor"])).toBe(
      run(dir, ["ls-tree", "-r", "HEAD~1", "scripts", "link-to-readme", "vendor"]),
    );
  });

  it("applies a git diff to it and commits the same tree git apply makes", async () => {
    const dir = repoWithoutCheckout();
    await writeIndexFromTree(fs, dir);
    // The diff, from a checked-out copy of the same commit.
    const copy = execFileSync("mktemp", ["-d"], { encoding: "utf8" }).trim();
    repos.push(copy);
    execFileSync("git", ["clone", "--quiet", dir, copy], { env: GIT_ENV });
    nodeFs.writeFileSync(`${copy}/README.md`, "readme\nmore\n");
    nodeFs.writeFileSync(`${copy}/src/lib/added.ts`, "export {};\n");
    nodeFs.rmSync(`${copy}/a-b`);
    run(copy, ["mv", "docs/café.md", "docs/cafe.md"]);
    run(copy, ["add", "-A"]);
    run(copy, ["commit", "--quiet", "-m", "edit"]);
    const diff = `${run(copy, ["diff", "--binary", "HEAD~1", "HEAD"])}\n`;

    const staged = await stageCommitDiff(fs, dir, parseGitDiff(diff), logger);
    expect(staged.success).toBe(true);
    await git.commit({ fs, dir, message: "edit", author: { name: "t", email: "t@example.com" } });

    expect(run(dir, ["rev-parse", "HEAD^{tree}"])).toBe(run(copy, ["rev-parse", "HEAD^{tree}"]));
    expect(nodeFs.readdirSync(dir)).toEqual([".git"]);
  });

  it("writes an empty index for an empty tree", async () => {
    const bytes = await encodeIndex([]);
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("DIRC");
    expect(bytes.length).toBe(12 + 20);
  });

  it("refuses an id that is not a full SHA-1", async () => {
    await expect(encodeIndex([{ path: "a", oid: "abc", mode: 0o100644 }])).rejects.toThrow(
      /not a SHA-1 object id/,
    );
  });
});
