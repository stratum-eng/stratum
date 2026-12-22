/**
 * The clone-free commit prototype (SI-46, ADR 014): trees rewritten from
 * native folder reads, a pack of whole objects and a receive-pack v1 request
 * with the old oid as its compare-and-swap.
 *
 * Two layers: the in-memory fake Artifacts repository (isomorphic-git
 * underneath) checks oids, object counts, reads and refusals; then, where
 * `git` is installed, real git builds the base repository, answers the folder
 * reads, takes the request through `git receive-pack --stateless-rpc` and
 * checks the result with `git fsck`.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { packObjectCount } from "../src/services/push-limits";
import {
  buildCloneFreeCommit,
  DEFAULT_MAX_REQUEST_BYTES,
  type FileChange,
  gitTreeOrder,
  receivePackRequest,
  type TreeReader,
} from "../src/storage/clone-free-commit";
import { scanPack } from "../src/storage/commit-bundle";
import { blobObject } from "../src/storage/git-objects";
import type { NodeFS } from "../src/storage/git-ops";
import { MemoryFS } from "../src/storage/memory-fs";
import type { ArtifactsTreeEntry } from "../src/types";
import { parseReceivePackRequest, ZERO_OID } from "../src/utils/git-protocol";
import { type Calls, fakeRepo, type TreeSpec, writeHistory } from "./helpers/fake-artifacts-repo";

// The real encoder, wrapped so a test can count how many blobs were encoded.
vi.mock("../src/storage/git-objects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/git-objects")>();
  return { ...actual, blobObject: vi.fn(actual.blobObject) };
});

const REMOTE = "https://acct.artifacts.cloudflare.net/git/stratum-test/ws.git";

const BASE_TREE: TreeSpec = {
  "README.md": "# demo\n",
  "foo.txt": "a file that sorts before the folder foo\n",
  foo: { bar: "bar\n" },
  run: { content: "#!/bin/sh\necho hi\n", mode: "100755" },
  src: {
    "index.ts": "export {};\n",
    lib: { "a.ts": "export const a = 1;\n", "b.ts": "export const b = 2;\n" },
  },
  docs: { "guide.md": "guide\n" },
};

/** The base repository, a reader over it, and the expected oid of any tree spec. */
async function setup() {
  const fs: NodeFS = new MemoryFS().toNodeFS();
  const oids = await writeHistory(fs, [{ label: "base", tree: BASE_TREE, parents: [] }], "main");
  const calls: Calls = { log: 0, readCommit: 0, readTree: 0, readBlob: 0 };
  const repo = fakeRepo(fs, REMOTE, calls);
  const base = oids.get("base") as string;
  const baseTree = (await repo.readCommit(base))?.treeHash as string;
  calls.readCommit = 0;
  /** The root tree oid git writes for `spec`, in a repository of its own. */
  const expectTree = async (spec: TreeSpec) => {
    const other: NodeFS = new MemoryFS().toNodeFS();
    const written = await writeHistory(other, [{ label: "x", tree: spec, parents: [] }], "main");
    const r = fakeRepo(other, REMOTE, { log: 0, readCommit: 0, readTree: 0, readBlob: 0 });
    return (await r.readCommit(written.get("x") as string))?.treeHash;
  };
  return { repo, calls, base, baseTree, expectTree };
}

const changes = (entries: [string, FileChange][]) => new Map(entries);

const input = (base: string, tree: string, c: Map<string, FileChange>) => ({
  base: { commit: base, tree },
  ref: "refs/heads/main",
  changes: c,
  message: "edit",
  timestamp: 1_700_000_100,
});

describe("buildCloneFreeCommit", () => {
  it("rewrites only the folders on changed paths, with git's oids", async () => {
    const { repo, calls, base, baseTree, expectTree } = await setup();
    const built = await buildCloneFreeCommit(
      repo,
      input(
        base,
        baseTree,
        changes([
          ["src/lib/a.ts", { content: "export const a = 42;\n" }],
          ["src/new/c.ts", { content: "export const c = 3;\n" }],
          ["docs/guide.md", { delete: true }],
        ]),
      ),
    );
    expect(built.success).toBe(true);
    if (!built.success) return;
    // `docs` held one file: deleting it removes the folder.
    const { docs: _gone, ...withoutDocs } = BASE_TREE;
    const expectedTree = await expectTree({
      ...withoutDocs,
      src: {
        "index.ts": "export {};\n",
        lib: { "a.ts": "export const a = 42;\n", "b.ts": "export const b = 2;\n" },
        new: { "c.ts": "export const c = 3;\n" },
      },
    });
    expect(built.data.tree).toBe(expectedTree);
    // Two new blobs; trees: root, src, src/lib, src/new; one commit.
    expect(built.data.objects).toEqual({ blobs: 2, trees: 4, commits: 1, total: 7 });
    // Read: root, src, src/lib, docs. Not foo, not src/new (new), never a blob.
    expect(built.data.treeReads).toBe(4);
    expect(calls.readTree).toBe(4);
    expect(calls.readBlob).toBe(0);
  });

  it("orders a file `foo.txt` before the folder `foo`, as git does", async () => {
    const { repo, base, baseTree, expectTree } = await setup();
    const built = await buildCloneFreeCommit(
      repo,
      input(base, baseTree, changes([["foo/baz", { content: "baz\n" }]])),
    );
    if (!built.success) throw built.error;
    expect(built.data.tree).toBe(
      await expectTree({ ...BASE_TREE, foo: { bar: "bar\n", baz: "baz\n" } }),
    );
    expect(
      [
        { mode: "40000", name: "foo", oid: "0".repeat(40) },
        { mode: "100644", name: "foo.txt", oid: "0".repeat(40) },
      ]
        .sort(gitTreeOrder)
        .map((e) => e.name),
    ).toEqual(["foo.txt", "foo"]);
  });

  it("keeps an executable bit on a rewrite and sends no blob for a mode-only change", async () => {
    const { repo, base, baseTree, expectTree } = await setup();
    const rewrite = await buildCloneFreeCommit(
      repo,
      input(base, baseTree, changes([["run", { content: "#!/bin/sh\necho bye\n" }]])),
    );
    if (!rewrite.success) throw rewrite.error;
    expect(rewrite.data.tree).toBe(
      await expectTree({ ...BASE_TREE, run: { content: "#!/bin/sh\necho bye\n", mode: "100755" } }),
    );
    const chmod = await buildCloneFreeCommit(
      repo,
      input(base, baseTree, changes([["README.md", { content: "# demo\n", mode: "100755" }]])),
    );
    if (!chmod.success) throw chmod.error;
    expect(chmod.data.objects).toEqual({ blobs: 0, trees: 1, commits: 1, total: 2 });
    expect(chmod.data.tree).toBe(
      await expectTree({ ...BASE_TREE, "README.md": { content: "# demo\n", mode: "100755" } }),
    );
  });

  it("turns a file into a folder only when the same commit deletes the file", async () => {
    const { repo, base, baseTree, expectTree } = await setup();
    const blocked = await buildCloneFreeCommit(
      repo,
      input(base, baseTree, changes([["foo.txt/x", { content: "x\n" }]])),
    );
    expect(blocked.success).toBe(false);
    const allowed = await buildCloneFreeCommit(
      repo,
      input(
        base,
        baseTree,
        changes([
          ["foo.txt", { delete: true }],
          ["foo.txt/x", { content: "x\n" }],
        ]),
      ),
    );
    if (!allowed.success) throw allowed.error;
    expect(allowed.data.tree).toBe(await expectTree({ ...BASE_TREE, "foo.txt": { x: "x\n" } }));
  });

  it("refuses writing over a folder, deleting what is not there, and a no-op", async () => {
    const { repo, base, baseTree } = await setup();
    const cases: [string, FileChange][][] = [
      [["src", { content: "x" }]],
      [["src", { delete: true }]],
      [["missing.txt", { delete: true }]],
      [["README.md", { content: "# demo\n" }]],
    ];
    const codes: string[] = [];
    for (const c of cases) {
      const r = await buildCloneFreeCommit(repo, input(base, baseTree, changes(c)));
      expect(r.success).toBe(false);
      if (!r.success) codes.push(r.error.code);
    }
    expect(codes).toEqual(["INVALID_INPUT", "INVALID_INPUT", "INVALID_INPUT", "NOTHING_TO_COMMIT"]);
  });

  it("refuses traversal, .git, empty and '.' segments before reading anything", async () => {
    const { repo, calls, base, baseTree } = await setup();
    for (const path of [
      "../x",
      "a/../b",
      "/abs",
      ".git/config",
      "a/.GIT/hooks",
      "a//b",
      "a/",
      "",
      "./a",
      "a/./b",
      "a\0b",
    ]) {
      const r = await buildCloneFreeCommit(
        repo,
        input(base, baseTree, changes([[path, { content: "x" }]])),
      );
      expect(r.success, path).toBe(false);
      if (!r.success) expect(r.error.code).toBe("INVALID_INPUT");
    }
    expect(calls.readTree).toBe(0);
  });

  it("stops at the folder-read budget and reports a missing tree", async () => {
    const { repo, base, baseTree } = await setup();
    const many = await buildCloneFreeCommit(repo, {
      ...input(base, baseTree, changes([["src/lib/a.ts", { content: "1" }]])),
      maxTreeReads: 2,
    });
    expect(!many.success && many.error.code).toBe("TOO_MANY_TREES");
    const missing = await buildCloneFreeCommit(
      repo,
      input(base, "1".repeat(40), changes([["a", { content: "1" }]])),
    );
    expect(!missing.success && missing.error.code).toBe("EXTERNAL_SERVICE_ERROR");
  });

  describe("push budgets, enforced while building", () => {
    beforeEach(() => {
      vi.mocked(blobObject).mockClear();
    });

    it("refuses files whose total is over the byte cap before reading or encoding any", async () => {
      const { repo, calls, base, baseTree } = await setup();
      // 40 files of 1 MiB each (one shared buffer, so the test holds 1 MiB):
      // each is under the per-file limit, together they pass the 32 MiB default.
      const mib = new Uint8Array(1024 * 1024).fill(0x61);
      const c = changes(
        Array.from({ length: 40 }, (_, i): [string, FileChange] => [
          `big/${i}.bin`,
          { content: mib },
        ]),
      );
      const r = await buildCloneFreeCommit(repo, input(base, baseTree, c));
      expect(DEFAULT_MAX_REQUEST_BYTES).toBe(32 * 1024 * 1024);
      expect(!r.success && r.error.code).toBe("PUSH_TOO_LARGE");
      expect(!r.success && r.error.message).toMatch(/40 written files .* over the 32 MiB limit/);
      expect(blobObject).not.toHaveBeenCalled();
      expect(calls.readTree).toBe(0);
    });

    it("takes a smaller byte cap and counts a string's bytes, not its characters", async () => {
      const { repo, calls, base, baseTree } = await setup();
      // 300 characters, 900 bytes in UTF-8.
      const c = changes([["wide.txt", { content: "€".repeat(300) }]]);
      const r = await buildCloneFreeCommit(repo, {
        ...input(base, baseTree, c),
        maxRequestBytes: 800,
      });
      expect(!r.success && r.error.code).toBe("PUSH_TOO_LARGE");
      expect(blobObject).not.toHaveBeenCalled();
      expect(calls.readTree).toBe(0);
    });

    it("refuses on the pack's running size when the folders push it over", async () => {
      const { repo, base, baseTree } = await setup();
      // One tiny file passes the estimate, but the commit and the three
      // rewritten folders on its path do not fit in 400 bytes.
      const r = await buildCloneFreeCommit(repo, {
        ...input(base, baseTree, changes([["src/lib/c.ts", { content: "c" }]])),
        maxRequestBytes: 400,
      });
      expect(!r.success && r.error.code).toBe("PUSH_TOO_LARGE");
      expect(!r.success && r.error.message).toMatch(/pack is over/);
      const fits = await buildCloneFreeCommit(
        repo,
        input(base, baseTree, changes([["src/lib/c.ts", { content: "c" }]])),
      );
      expect(fits.success).toBe(true);
    });

    it("refuses as soon as the object count passes the limit", async () => {
      const { repo, base, baseTree } = await setup();
      const c = changes(
        Array.from({ length: 20 }, (_, i): [string, FileChange] => [
          `src/new/${i}.ts`,
          { content: `export const n = ${i};\n` },
        ]),
      );
      const r = await buildCloneFreeCommit(repo, { ...input(base, baseTree, c), maxObjects: 5 });
      expect(!r.success && r.error.code).toBe("PUSH_TOO_LARGE");
      expect(!r.success && r.error.message).toMatch(/over 5 objects/);
      // Four blobs and the commit make five; the fifth blob passes the limit
      // and the build stops there, without encoding the other fifteen.
      expect(blobObject).toHaveBeenCalledTimes(5);
    });

    it("stops sibling folders built in parallel once the object limit trips", async () => {
      const { repo, base, baseTree } = await setup();
      // Ten new folders of ten files each are built side by side.
      const c = changes(
        Array.from({ length: 100 }, (_, i): [string, FileChange] => [
          `wide/d${i % 10}/f${i}.ts`,
          { content: `export const n = ${i};\n` },
        ]),
      );
      const r = await buildCloneFreeCommit(repo, { ...input(base, baseTree, c), maxObjects: 5 });
      expect(!r.success && r.error.code).toBe("PUSH_TOO_LARGE");
      // Once one folder trips the limit, each sibling finishes at most the
      // encode it was awaiting and keeps nothing: far fewer than 100 encodes.
      expect(vi.mocked(blobObject).mock.calls.length).toBeLessThanOrEqual(5 + 10);
    });

    it("refuses budget options that are not whole positive numbers", async () => {
      const { repo, base, baseTree } = await setup();
      const c = changes([["a", { content: "1" }]]);
      for (const bad of [
        { maxObjects: Number.NaN },
        { maxObjects: 0 },
        { maxObjects: 2.5 },
        { maxRequestBytes: Number.NaN },
        { maxRequestBytes: Number.POSITIVE_INFINITY },
        { maxRequestBytes: -1 },
      ]) {
        const r = await buildCloneFreeCommit(repo, { ...input(base, baseTree, c), ...bad });
        expect(r.success, JSON.stringify(bad)).toBe(false);
        expect(!r.success && r.error.message).toMatch(/must be a whole number of at least 1/);
      }
      expect(blobObject).not.toHaveBeenCalled();
    });

    it("never raises the caps above Artifacts' limits", async () => {
      const { repo, base, baseTree } = await setup();
      const mib = new Uint8Array(1024 * 1024);
      const c = changes(
        Array.from({ length: 70 }, (_, i): [string, FileChange] => [
          `big/${i}.bin`,
          { content: mib },
        ]),
      );
      const r = await buildCloneFreeCommit(repo, {
        ...input(base, baseTree, c),
        maxRequestBytes: 1024 * 1024 * 1024,
      });
      expect(!r.success && r.error.message).toMatch(/over the 64 MiB limit/);
      expect(blobObject).not.toHaveBeenCalled();
    });
  });

  it("refuses a base without an old oid or a ref that is not a branch", async () => {
    const { repo, baseTree } = await setup();
    const c = changes([["a", { content: "1" }]]);
    for (const bad of [
      input(ZERO_OID, baseTree, c),
      input("abc", baseTree, c),
      { ...input("a".repeat(40), baseTree, c), ref: "refs/tags/v1" },
      { ...input("a".repeat(40), baseTree, c), ref: "refs/heads/../x" },
    ]) {
      const r = await buildCloneFreeCommit(repo, bad);
      expect(r.success).toBe(false);
    }
    expect(() =>
      receivePackRequest(
        { oldOid: ZERO_OID, newOid: "a".repeat(40), ref: "refs/heads/main" },
        new Uint8Array(),
      ),
    ).toThrow(/old oid/);
  });

  it("builds a receive-pack v1 request: one CAS command, then a checked pack", async () => {
    const { repo, base, baseTree } = await setup();
    const built = await buildCloneFreeCommit(
      repo,
      input(
        base,
        baseTree,
        changes([
          ["src/lib/b.ts", { content: "export const b = 3;\n" }],
          ["big.bin", { content: new Uint8Array(70_000).fill(7) }],
        ]),
      ),
    );
    if (!built.success) throw built.error;
    const parsed = parseReceivePackRequest(built.data.requestBody);
    if (!parsed.success) throw parsed.error;
    expect(parsed.data.commands).toEqual([
      { oldOid: base, newOid: built.data.commit, ref: "refs/heads/main" },
    ]);
    expect(parsed.data.capabilities).toEqual(["report-status"]);
    expect(packObjectCount(built.data.requestBody, parsed.data.packOffset)).toBe(
      built.data.objects.total,
    );
    const pack = built.data.requestBody.subarray(parsed.data.packOffset);
    expect(pack).toEqual(built.data.pack);
    // Two blobs; trees: root, src, src/lib; one commit.
    expect(built.data.objects).toEqual({ blobs: 2, trees: 3, commits: 1, total: 6 });
    expect((await scanPack(pack)).objects).toBe(6);
  });
});

// ---------------------------------------------------------------------------
// Against real git

function hasGit(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Ada",
  GIT_AUTHOR_EMAIL: "ada@test",
  GIT_COMMITTER_NAME: "Ada",
  GIT_COMMITTER_EMAIL: "ada@test",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

describe.skipIf(!hasGit())("buildCloneFreeCommit against real git", () => {
  const run = (cwd: string, args: string[], input?: string) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...GIT_ENV, PATH: process.env.PATH },
      ...(input !== undefined ? { input } : {}),
    });

  /** Folder reads answered by `git ls-tree`, as Artifacts' `readTree` answers them. */
  const gitReader = (repoDir: string, count: { reads: number }): TreeReader => ({
    async readTree(hash) {
      count.reads++;
      const out = run(repoDir, ["ls-tree", "-z", hash]);
      return out
        .split("\0")
        .filter((line) => line.length > 0)
        .map((line): ArtifactsTreeEntry => {
          const [meta, name] = line.split("\t") as [string, string];
          const [mode, kind, oid] = meta.split(" ") as [string, string, string];
          const type =
            kind === "tree"
              ? "tree"
              : kind === "commit"
                ? "gitlink"
                : mode === "120000"
                  ? "symlink"
                  : mode === "100755"
                    ? "exec"
                    : "blob";
          return { name, mode, hash: oid, type };
        });
    },
  });

  /** POST the body to `git receive-pack --stateless-rpc`; its report-status text. */
  const receivePack = (dir: string, remote: string, body: Uint8Array): string => {
    const bodyPath = join(dir, "body.b64");
    let binary = "";
    for (const byte of body) binary += String.fromCharCode(byte);
    writeFileSync(bodyPath, btoa(binary));
    return execFileSync(
      "sh",
      ["-c", 'base64 -d "$1" | git receive-pack --stateless-rpc "$2"', "sh", bodyPath, remote],
      {
        encoding: "utf8",
        // receive-pack explains a lost CAS on stderr too; the report is on stdout.
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...GIT_ENV, PATH: process.env.PATH },
      },
    );
  };

  it("lands through receive-pack, matches git write-tree, passes fsck, and loses a stale CAS", () =>
    (async () => {
      const dir = mkdtempSync(join(tmpdir(), "clone-free-"));
      try {
        const work = join(dir, "work");
        const remote = join(dir, "remote.git");
        run(dir, ["init", "-q", "-b", "main", work]);
        const files: Record<string, string> = {
          "README.md": "# demo\n",
          "foo.txt": "file\n",
          "foo/bar": "bar\n",
          "src/index.ts": "export {};\n",
          "src/lib/a.ts": "export const a = 1;\n",
          "docs/guide.md": "guide\n",
        };
        for (const [path, content] of Object.entries(files)) {
          const parent = path.split("/").slice(0, -1).join("/");
          if (parent) execFileSync("mkdir", ["-p", join(work, parent)], { stdio: "ignore" });
          writeFileSync(join(work, path), content);
        }
        run(work, ["add", "-A"]);
        run(work, ["commit", "-q", "-m", "base"]);
        run(dir, ["init", "-q", "--bare", "-b", "main", remote]);
        run(work, ["push", "-q", remote, "main"]);
        const base = run(remote, ["rev-parse", "main"]).trim();
        const baseTree = run(remote, ["rev-parse", "main^{tree}"]).trim();

        const edits = changes([
          ["src/lib/a.ts", { content: "export const a = 2;\n" }],
          ["foo/baz", { content: "baz\n" }],
          ["docs/guide.md", { delete: true }],
          ["tools/run.sh", { content: "#!/bin/sh\n", mode: "100755" }],
        ]);
        const count = { reads: 0 };
        const built = await buildCloneFreeCommit(gitReader(remote, count), {
          ...input(base, baseTree, edits),
          author: { name: "Ada", email: "ada@test" },
        });
        if (!built.success) throw built.error;

        const report = receivePack(dir, remote, built.data.requestBody);
        expect(report).toContain("unpack ok");
        expect(report).toContain("ok refs/heads/main");
        expect(run(remote, ["rev-parse", "main"]).trim()).toBe(built.data.commit);
        run(remote, ["fsck", "--strict", "--no-dangling"]);

        // The same edits through git's own index.
        writeFileSync(join(work, "src/lib/a.ts"), "export const a = 2;\n");
        writeFileSync(join(work, "foo/baz"), "baz\n");
        run(work, ["rm", "-q", "docs/guide.md"]);
        execFileSync("mkdir", ["-p", join(work, "tools")], { stdio: "ignore" });
        writeFileSync(join(work, "tools/run.sh"), "#!/bin/sh\n");
        run(work, ["add", "-A"]);
        run(work, ["update-index", "--chmod=+x", "tools/run.sh"]);
        expect(run(work, ["write-tree"]).trim()).toBe(built.data.tree);

        // A second commit built on the same, now stale, base: the ref moved,
        // so receive-pack refuses the update and the ref stays put.
        const stale = await buildCloneFreeCommit(gitReader(remote, count), {
          ...input(base, baseTree, changes([["README.md", { content: "# other\n" }]])),
        });
        if (!stale.success) throw stale.error;
        const refused = receivePack(dir, remote, stale.data.requestBody);
        expect(refused).toContain("ng refs/heads/main");
        expect(run(remote, ["rev-parse", "main"]).trim()).toBe(built.data.commit);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    })());
});
