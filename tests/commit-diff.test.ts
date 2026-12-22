/**
 * SI-138: a whole `git diff --binary` in one workspace commit. The fixture is
 * real git output, with the base and result tree ids git wrote, for a 45-file
 * change: 36 edits, a new text file, a new binary file, a binary delta, a
 * deletion, a rename with an edit, a mode change, a CRLF file and a file with
 * no final newline. The git work is real (isomorphic-git over an in-memory
 * repo); only the push is stubbed.
 */
import { createHash } from "node:crypto";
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
  applyDelta,
  checkDiffBase,
  diffPathProblem,
  parseGitDiff,
  sha256Hex,
  stageCommitDiff,
} from "../src/storage/commit-diff";
import { commitAndPush, type NodeFS } from "../src/storage/git-ops";
import { applyHunks, HunkBudget, MAX_LINE_COMPARISONS, parseHunks } from "../src/storage/hunks";
import { MemoryFS } from "../src/storage/memory-fs";
import { createLogger } from "../src/utils/logger";
import fixture from "./helpers/fixtures/commit-diff-40-files.json";

const logger = createLogger({ component: "test" });
const author = { name: "Seed", email: "seed@test", timestamp: 1700000000, timezoneOffset: 0 };

async function seed(
  files: Record<string, { bytes: Uint8Array | string; mode?: number }>,
): Promise<{ fs: NodeFS; head: string }> {
  const fs = new MemoryFS().toNodeFS();
  await git.init({ fs, dir: "/", defaultBranch: "main" });
  for (const [path, { bytes, mode }] of Object.entries(files)) {
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const parent = `/${parts.slice(0, depth).join("/")}`;
      await fs.promises.mkdir(parent).catch(() => undefined);
    }
    await fs.promises.writeFile(`/${path}`, bytes, mode !== undefined ? { mode } : undefined);
    await git.add({ fs, dir: "/", filepath: path });
  }
  const head = await git.commit({ fs, dir: "/", message: "seed", author, committer: author });
  return { fs, head };
}

/**
 * The fixture's base tree, built the way the script that made it built it
 * (git then recorded `fixture.baseTree` for exactly these files).
 */
function seedFixture() {
  const files: Record<string, { bytes: Uint8Array | string; mode?: number }> = {};
  for (let n = 0; n < 36; n++) {
    const name = `src/lib/mod${String(n).padStart(2, "0")}.ts`;
    let text = "";
    for (let k = 0; k < 30; k++) text += `export const v${n}_${k} = ${k};\n`;
    files[name] = { bytes: text };
  }
  files["README.md"] = { bytes: "# Title\n\nSome text.\n\n\nMore text.\n" };
  files["docs/old-name.md"] = { bytes: "line one\nline two\nline three\n" };
  files["bin/run.sh"] = { bytes: "#!/bin/sh\necho hi\n", mode: 0o644 };
  files["nonl.txt"] = { bytes: "a\nb\nlast without newline" };
  files["gone.txt"] = { bytes: "bye\n" };
  files["logo.bin"] = { bytes: Uint8Array.from({ length: 4000 }, (_, i) => (i * 31 + 7) % 256) };
  files["crlf.txt"] = { bytes: "one\r\ntwo\r\n" };
  return seed(files);
}

/**
 * The fixture's 36 module edits, rebuilt the way git printed them (the index
 * line holds each blob id abbreviated to 7), after the other files' sections.
 */
async function fixtureDiff(): Promise<string> {
  let diff = fixture.diffWithoutModules;
  for (let n = 0; n < 36; n++) {
    const name = `src/lib/mod${String(n).padStart(2, "0")}.ts`;
    const lines = Array.from({ length: 30 }, (_, k) => `export const v${n}_${k} = ${k};`);
    const before = `${lines.join("\n")}\n`;
    lines[10] = `export const v${n}_10 = 999;`;
    const after = `${lines.join("\n")}\n`;
    const oid = async (text: string) =>
      (await git.hashBlob({ object: new TextEncoder().encode(text) })).oid.slice(0, 7);
    diff += [
      `diff --git a/${name} b/${name}`,
      `index ${await oid(before)}..${await oid(after)} 100644`,
      `--- a/${name}`,
      `+++ b/${name}`,
      `@@ -8,7 +8,7 @@ export const v${n}_6 = 6;`,
      ...[7, 8, 9].map((k) => ` export const v${n}_${k} = ${k};`),
      `-export const v${n}_10 = 10;`,
      `+export const v${n}_10 = 999;`,
      ...[11, 12, 13].map((k) => ` export const v${n}_${k} = ${k};`),
      "",
    ].join("\n");
  }
  return diff;
}

/** What the commit route does with a diff, in its order. */
async function commitDiff(fs: NodeFS, diff: string) {
  const staged = await stageCommitDiff(fs, "/", parseGitDiff(diff), logger);
  if (!staged.success) return staged;
  const committed = await commitAndPush(fs, "/", "https://r/ws.git", "tok", {}, "m", logger);
  if (!committed.success) return committed;
  return { success: true as const, data: { commit: committed.data, summary: staged.data } };
}

async function treeOf(fs: NodeFS, commit: string): Promise<string> {
  return (await git.readCommit({ fs, dir: "/", oid: commit })).commit.tree;
}

async function readAt(fs: NodeFS, commit: string, path: string): Promise<string> {
  const { blob } = await git.readBlob({ fs, dir: "/", oid: commit, filepath: path });
  return new TextDecoder().decode(blob);
}

beforeEach(() => {
  pushes.count = 0;
});

describe("a whole git diff in one commit", () => {
  it("rebuilds the fixture's diff exactly as git printed it", async () => {
    expect(await sha256Hex(await fixtureDiff())).toBe(fixture.diffSha256);
  });

  it("lands real git output for 45 files and matches the tree git wrote", async () => {
    const { fs, head } = await seedFixture();
    expect(await treeOf(fs, head)).toBe(fixture.baseTree);

    const result = await commitDiff(fs, await fixtureDiff());
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(pushes.count).toBe(1);
    expect(await treeOf(fs, result.data.commit)).toBe(fixture.expectedTree);
    const { summary } = result.data;
    expect(summary.deleted).toEqual(["gone.txt"]);
    expect(summary.renamed).toEqual({ "docs/old-name.md": "docs/new-name.md" });
    expect(summary.modes).toMatchObject({ "bin/run.sh": "100755" });
    expect(summary.added.sort()).toEqual(["added.md", "new.bin"]);
    expect(summary.modified).toContain("logo.bin");
  });

  it("checks the diff's base: the head commit or its tree, never another", async () => {
    const { fs, head } = await seedFixture();
    expect((await checkDiffBase(fs, "/", head, logger)).success).toBe(true);
    expect((await checkDiffBase(fs, "/", head.slice(0, 7), logger)).success).toBe(true);
    expect((await checkDiffBase(fs, "/", fixture.baseTree, logger)).success).toBe(true);
    const stale = await checkDiffBase(fs, "/", "0123456789abcdef", logger);
    expect(stale.success).toBe(false);
    if (stale.success) return;
    expect(stale.error.statusCode).toBe(409);
    expect(stale.error.code).toBe("STALE_BASE");
    expect(stale.error.message).toContain(head);
  });

  it("hashes the diff text as sha256sum does", async () => {
    const diff = await fixtureDiff();
    expect(await sha256Hex(diff)).toBe(createHash("sha256").update(diff, "utf8").digest("hex"));
  });

  it("refuses a hunk with a dropped context line, naming the file, hunk and line", async () => {
    // Drop the first context line of README.md's hunk.
    const lines = (await fixtureDiff()).split("\n");
    const readme = lines.indexOf("+++ b/README.md");
    expect(readme).toBeGreaterThan(0);
    lines.splice(readme + 2, 1);
    const broken = lines.join("\n");
    expect(() => parseGitDiff(broken)).toThrow(/README\.md, hunk 1 \(@@ -1,6 \+1,6 @@\)/);
    expect(() => parseGitDiff(broken)).toThrow(/line \d+ of the diff/);
    expect(() => parseGitDiff(broken)).toThrow(/missing or extra line/);
    expect(pushes.count).toBe(0);
  });

  it("refuses a diff whose result differs from the blob git recorded", async () => {
    const { fs } = await seedFixture();
    const drifted = (await fixtureDiff()).replace("+line 2\n", "+line two\n");
    const result = await commitDiff(fs, drifted);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("docs/new-name.md");
    expect(result.error.message).toContain("different file than the one it was made from");
    expect(pushes.count).toBe(0);
  });

  it("refuses a file that is not the version the diff was made from", async () => {
    const { fs } = await seedFixture();
    await fs.promises.writeFile("/gone.txt", "changed\n");
    await git.add({ fs, dir: "/", filepath: "gone.txt" });
    await git.commit({ fs, dir: "/", message: "drift", author, committer: author });
    const result = await commitDiff(fs, await fixtureDiff());
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toMatch(/gone\.txt.*made from version/);
    expect(pushes.count).toBe(0);
  });
});

describe("refusals that name the cause", () => {
  // A git blob id, as `git hash-object` gives it, cut to 7 digits.
  const oid7 = (text: string) => {
    const bytes = Buffer.from(text, "utf8");
    return createHash("sha1")
      .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]))
      .digest("hex")
      .slice(0, 7);
  };
  const diffFor = (path: string, body: string, before = "", after = "x") =>
    [
      `diff --git a/${path} b/${path}`,
      `index ${oid7(before)}..${oid7(after)} 100644`,
      `--- a/${path}`,
      `+++ b/${path}`,
      body,
    ].join("\n");

  it("names a trailing-whitespace difference", async () => {
    const { fs } = await seed({ "f.txt": { bytes: "a\nb \nc\n" } });
    const result = await commitDiff(
      fs,
      diffFor("f.txt", "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n", "a\nb \nc\n"),
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("f.txt, hunk 1 (@@ -1,3 +1,3 @@) does not apply");
    expect(result.error.message).toContain("Line 7 of the diff");
    expect(result.error.message).toContain("trailing-whitespace");
  });

  it("names a CRLF difference", async () => {
    const { fs } = await seed({ "f.txt": { bytes: "a\r\nb\r\n" } });
    const result = await commitDiff(
      fs,
      diffFor("f.txt", "@@ -1,2 +1,2 @@\n a\n-b\n+B\n", "a\r\nb\r\n"),
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("CRLF");
  });

  it("names a missing no-newline-at-end marker", async () => {
    const { fs } = await seed({ "f.txt": { bytes: "a\nb" } });
    const result = await commitDiff(fs, diffFor("f.txt", "@@ -1,2 +1,2 @@\n a\n-b\n+B\n", "a\nb"));
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("No newline at end of file");
  });

  it("says when the context matches nowhere", async () => {
    const { fs } = await seed({ "f.txt": { bytes: "a\nb\nc\n" } });
    const result = await commitDiff(
      fs,
      diffFor("f.txt", "@@ -1,2 +1,2 @@\n x\n-y\n+z\n", "a\nb\nc\n"),
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("matches nowhere in the file");
  });

  it("applies a hunk whose lines moved, as git apply does", async () => {
    const { fs } = await seed({ "f.txt": { bytes: "new\nnew\na\nb\nc\n" } });
    const result = await commitDiff(
      fs,
      diffFor(
        "f.txt",
        "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n",
        "new\nnew\na\nb\nc\n",
        "new\nnew\na\nB\nc\n",
      ),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(await readAt(fs, result.data.commit, "f.txt")).toBe("new\nnew\na\nB\nc\n");
  });

  it("tries a later place when the first match breaks the end-of-file rules (SI-148)", async () => {
    // The context first matches at line 1, but the hunk says its last old line
    // ends the file, so only the copy at line 3 can be it.
    const { fs } = await seed({ "f.txt": { bytes: "a\nb\na\nb" } });
    const result = await commitDiff(
      fs,
      diffFor(
        "f.txt",
        "@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n",
        "a\nb\na\nb",
        "a\nb\na\nc",
      ),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(await readAt(fs, result.data.commit, "f.txt")).toBe("a\nb\na\nc");
  });

  it("keys the summary by path with no prototype, so __proto__ is a path (SI-148)", async () => {
    const { fs } = await seed({ "keep.txt": { bytes: "k\n" } });
    const result = await commitDiff(
      fs,
      [
        "diff --git a/__proto__ b/__proto__",
        "new file mode 100755",
        `index 0000000..${oid7("x\n")}`,
        "--- /dev/null",
        "+++ b/__proto__",
        "@@ -0,0 +1 @@",
        "+x",
        "",
      ].join("\n"),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(Object.keys(result.data.summary.modes)).toEqual(["__proto__"]);
    // biome-ignore lint/suspicious/noProto: reads the own "__proto__" key the diff named, not the prototype
    expect(result.data.summary.modes.__proto__).toBe("100755");
  });

  it("refuses a binary delta that ends inside a copy's declared bytes (SI-148)", () => {
    // Source and target 4 bytes; a copy that declares an offset byte and a
    // size byte, followed by the offset alone.
    expect(() => applyDelta(new Uint8Array(4), Uint8Array.from([4, 4, 0x91, 0]))).toThrow(
      /truncated/,
    );
  });

  it("stops a hunk search that would spend too much CPU", async () => {
    const { fs } = await seed({ "f.txt": { bytes: "x\n".repeat(10_000) } });
    const old = `${" x\n".repeat(3000)}-y\n`;
    const result = await commitDiff(
      fs,
      diffFor("f.txt", `@@ -1,3001 +1,3000 @@\n${old}`, "x\n".repeat(10_000)),
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("took too long");
  });

  it("refuses quickly when a header names a line far past the end", async () => {
    const { fs } = await seed({ "f.txt": { bytes: "a\nb\n" } });
    const started = Date.now();
    const result = await commitDiff(
      fs,
      diffFor("f.txt", "@@ -900000000,2 +900000000,2 @@\n x\n-y\n+z\n", "a\nb\n"),
    );
    expect(result.success).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("refuses a backslash line that is not a no-newline marker", () => {
    expect(() =>
      parseGitDiff(diffFor("f.txt", "@@ -1,2 +1,2 @@\n a\n-b\n\\garbage\n+B\n")),
    ).toThrow(/is not a "\\ No newline at end of file" marker/);
  });

  it("refuses a base shorter than 7 hex digits, whatever the route checked", async () => {
    const { fs } = await seed({ "f.txt": { bytes: "a\n" } });
    for (const base of ["", "a", "abc"]) {
      const result = await checkDiffBase(fs, "/", base, logger);
      expect(result.success).toBe(false);
    }
  });

  it("refuses a no-newline marker on a new line that is not the file's last", async () => {
    const { fs } = await seed({ "f.txt": { bytes: "a\nb\nc\n" } });
    const result = await commitDiff(
      fs,
      diffFor("f.txt", "@@ -1,2 +1,2 @@\n a\n-b\n+B\n\\ No newline at end of file\n", "a\nb\nc\n"),
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("does not reach the end of the file");
  });

  it("refuses more lines after a no-newline marker on the same side", () => {
    expect(() =>
      parseGitDiff(diffFor("f.txt", "@@ -1,2 +1,2 @@\n-a\n+A\n\\ No newline at end of file\n b\n")),
    ).toThrow(/follows a "\\ No newline at end of file" marker on the same side/);
  });

  it("does not read the diff's final newline as an empty context line", () => {
    expect(() => parseGitDiff(diffFor("f.txt", "@@ -1,2 +1,2 @@\n-a\n+b\n"))).toThrow(
      /fewer lines than its header counts/,
    );
  });

  it("keeps an empty context line whose space was stripped at the end of the diff", () => {
    const diffs = parseGitDiff(diffFor("f.txt", "@@ -1,2 +1,2 @@\n-a\n+b\n\n"));
    expect(diffs[0]?.hunks[0]?.oldLines).toEqual(["a", ""]);
  });

  it("names the hunk that no longer matches when the file changed since the diff", async () => {
    const { fs } = await seed({ "f.txt": { bytes: "a\nb \nc\n" } });
    const result = await commitDiff(
      fs,
      diffFor("f.txt", "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n", "a\nb\nc\n"),
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("trailing-whitespace");
    expect(result.error.message).toContain("the diff was made from version");
  });

  it("refuses a content change with no index line", () => {
    expect(() =>
      parseGitDiff("diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-a\n+b\n"),
    ).toThrow(/has no `index` line/);
  });

  it("stops reading files past the commit's file limit", () => {
    const section = (n: number) =>
      `diff --git a/f${n} b/f${n}\nnew file mode 100644\nindex 0000000..e69de29\n`;
    expect(() => parseGitDiff(section(1) + section(2) + section(3), 2)).toThrow(
      /more than 2 files/,
    );
  });

  it("does not read the next file as reverse binary data", () => {
    const text =
      "diff --git a/b.bin b/b.bin\nnew file mode 100644\nindex 0000000..e69de29\nGIT binary patch\nliteral 0\nHcmV?d00001\n\nliteral 0\nHcmV?d00001\n" +
      "diff --git a/c.txt b/c.txt\nnew file mode 100644\nindex 0000000..e69de29\n";
    expect(() => parseGitDiff(text)).toThrow(/not ended by an empty line/);
  });

  it("refuses a new file under another new file, whatever sorts between them", () => {
    const section = (path: string) =>
      `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..e69de29\n`;
    const diffs = parseGitDiff(section("docs") + section("docs-old") + section("docs/index.md"));
    expect(diffPathProblem(diffs)).toContain("docs/index.md");
  });

  it("caps line comparisons across every file in a request", () => {
    const budget = new HunkBudget();
    budget.spent = MAX_LINE_COMPARISONS;
    const { hunks } = parseHunks("f.txt", ["@@ -1 +1 @@", "-a", "+b"], 0);
    expect(() => applyHunks("f.txt", "a\n", hunks, budget)).toThrow(/took too long/);
  });

  it("applies a hunk with very many lines", () => {
    const lines = Array.from({ length: 300_000 }, (_, n) => `+${n}`);
    const { hunks } = parseHunks("f.txt", ["@@ -0,0 +1,300000 @@", ...lines], 0);
    expect(applyHunks("f.txt", "", hunks).split("\n")).toHaveLength(300_001);
  });

  it("refuses a binary change sent without its data", () => {
    expect(() =>
      parseGitDiff(
        "diff --git a/x.png b/x.png\nindex 1111111..2222222 100644\nBinary files a/x.png and b/x.png differ\n",
      ),
    ).toThrow(/git diff --binary/);
  });

  it("refuses text that is not a git diff", () => {
    expect(() => parseGitDiff("--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+b\n")).toThrow(
      /should start with "diff --git"/,
    );
  });
});

describe("paths, symlinks and submodules", () => {
  it("refuses paths that escape the repo or touch .git", () => {
    for (const path of ["../x", ".git/config", "a/./b"]) {
      const diffs = parseGitDiff(
        `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..e69de29\n`,
      );
      expect(diffPathProblem(diffs)).not.toBeNull();
    }
  });

  it("reads a quoted path and refuses a control character in it", () => {
    const diffs = parseGitDiff(
      'diff --git "a/a\\001b" "b/a\\001b"\nnew file mode 100644\nindex 0000000..e69de29\n',
    );
    expect(diffs[0]?.newPath).toBe("a\u0001b");
    expect(diffPathProblem(diffs)).toContain("control character");
  });

  it("reads a quoted path that holds a character outside the BMP", () => {
    const diffs = parseGitDiff(
      'diff --git "a/x\u{1F600}y \\"q\\"" "b/x\u{1F600}y \\"q\\""\nnew file mode 100644\nindex 0000000..e69de29\n',
    );
    expect(diffs[0]?.newPath).toBe('x\u{1F600}y "q"');
  });

  it("refuses a diff that makes a symlink", async () => {
    const { fs } = await seed({ "f.txt": { bytes: "a\n" } });
    const diff = [
      "diff --git a/link b/link",
      "new file mode 120000",
      "index 0000000..ab12cd3",
      "--- /dev/null",
      "+++ b/link",
      "@@ -0,0 +1 @@",
      "+/etc/passwd",
      "\\ No newline at end of file",
    ].join("\n");
    const result = await commitDiff(fs, diff);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("not symlinks or submodules");
    expect(pushes.count).toBe(0);
  });

  it("refuses a new file under a tracked symlink", async () => {
    const { fs } = await seed({ "f.txt": { bytes: "a\n" } });
    const linkOid = await git.writeBlob({ fs, dir: "/", blob: new TextEncoder().encode("/tmp") });
    await git.updateIndex({
      fs,
      dir: "/",
      filepath: "link",
      oid: linkOid,
      mode: 0o120000,
      add: true,
    });
    await git.commit({ fs, dir: "/", message: "link", author, committer: author });
    const diff = [
      "diff --git a/link/x b/link/x",
      "new file mode 100644",
      "index 0000000..78981922",
      "--- /dev/null",
      "+++ b/link/x",
      "@@ -0,0 +1 @@",
      "+a",
    ].join("\n");
    const result = await commitDiff(fs, diff);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("clashes with a directory or file");
  });

  it("refuses a file named twice", () => {
    const one = "diff --git a/f b/f\nnew file mode 100644\nindex 0000000..e69de29\n";
    expect(diffPathProblem(parseGitDiff(one + one))).toContain("appears twice");
  });
});

describe("stratum_commit diff over MCP", () => {
  it("passes diff, base and sha256 through to the API", async () => {
    const commitToWorkspace = vi.fn(async () => ({ workspace: "ws", commit: "abc" }));
    const tool = buildTools({ commitToWorkspace } as unknown as StratumClient).find(
      (t) => t.name === "stratum_commit",
    );
    const diff = await fixtureDiff();
    const result = await tool?.handler({
      workspace: "ws",
      project_id: "p",
      message: "m",
      files: {},
      diff,
      base: "abc1234",
      sha256: "f".repeat(64),
    });
    expect(result?.isError).toBeUndefined();
    expect(commitToWorkspace).toHaveBeenCalledWith("ws", "p", {}, "m", {
      diff,
      base: "abc1234",
      sha256: "f".repeat(64),
    });
  });

  it("refuses a diff sent with other entries", async () => {
    const commitToWorkspace = vi.fn();
    const tool = buildTools({ commitToWorkspace } as unknown as StratumClient).find(
      (t) => t.name === "stratum_commit",
    );
    const result = await tool?.handler({
      workspace: "ws",
      project_id: "p",
      message: "m",
      files: { "a.txt": "x" },
      diff: "diff --git a/f b/f\n",
      base: "abc1234",
    });
    expect(result?.isError).toBe(true);
    expect(commitToWorkspace).not.toHaveBeenCalled();
  });

  it("refuses a diff without a base", async () => {
    const commitToWorkspace = vi.fn();
    const tool = buildTools({ commitToWorkspace } as unknown as StratumClient).find(
      (t) => t.name === "stratum_commit",
    );
    const result = await tool?.handler({
      workspace: "ws",
      project_id: "p",
      message: "m",
      files: {},
      diff: "diff --git a/f b/f\n",
    });
    expect(result?.isError).toBe(true);
    expect(commitToWorkspace).not.toHaveBeenCalled();
  });
});
