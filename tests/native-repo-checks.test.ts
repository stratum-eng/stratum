import git from "isomorphic-git";
import { describe, expect, it, vi } from "vitest";
import { type NodeFS, collectRepoTags, scanForSubmoduleContent } from "../src/storage/git-ops";
import { MemoryFS } from "../src/storage/memory-fs";
import { TREE_TOO_LARGE } from "../src/storage/native-reads";
import {
  MAX_SUBMODULE_SCAN_TREES,
  parseTagObject,
  resolveTagDetailsNative,
  rootEntryDiffersNative,
  scanForSubmoduleContentNative,
} from "../src/storage/native-repo-checks";
import type { ArtifactsNamespace, ArtifactsTreeEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const remoteFor = (name: string) => `https://acct.artifacts.cloudflare.net/git/ns/${name}.git`;
const DIR = "/"; // git-ops reads a clone at "/", so the scan parity test needs the same
const author = { name: "t", email: "t@x.com", timestamp: 1_700_000_000, timezoneOffset: 0 };
const tagger = { name: "Tag Ger", email: "tag@x.com", timestamp: 1_700_000_100, timezoneOffset: 0 };

type Mode = "permissive" | "strict";

/**
 * An Artifacts binding over real isomorphic-git repositories in memory, keyed
 * by repo name. `readBlob` is `strict` as documented (null for an object that
 * is not a blob) or `permissive` (any object's content), so the tag code is
 * tested against both runtimes.
 */
function bindingOver(repos: Record<string, NodeFS>, readBlobMode: Mode = "strict") {
  return {
    get: vi.fn(async (name: string) => {
      const fs = repos[name];
      if (!fs) throw new Error(`no repo ${name}`);
      const readCommit = async (hash: string) => {
        try {
          // isomorphic-git peels a tag to its commit here; the binding is not
          // documented to, so this fake returns null for anything not a commit.
          const { type } = await git.readObject({ fs, dir: DIR, oid: hash, format: "content" });
          if (type !== "commit") return null;
          const { commit } = await git.readCommit({ fs, dir: DIR, oid: hash });
          return {
            hash,
            treeHash: commit.tree,
            message: commit.message,
            author: { name: commit.author.name, email: commit.author.email },
            committer: { name: commit.committer.name, email: commit.committer.email },
            parents: commit.parent,
            authoredAt: commit.author.timestamp,
            committedAt: commit.committer.timestamp,
          };
        } catch {
          return null;
        }
      };
      return {
        info: async () => ({ name, remote: remoteFor(name), defaultBranch: "main" }),
        log: async ({ ref }: { ref: string }) => {
          try {
            const oid = await git.resolveRef({ fs, dir: DIR, ref });
            const commit = await readCommit(oid);
            return commit ? [commit] : [];
          } catch {
            return [];
          }
        },
        readCommit,
        readTree: async (hash: string): Promise<ArtifactsTreeEntry[] | null> => {
          try {
            const { tree } = await git.readTree({ fs, dir: DIR, oid: hash });
            return tree.map((entry) => ({
              name: entry.path,
              mode: entry.mode.replace(/^0+/, ""),
              hash: entry.oid,
              type:
                entry.type === "tree"
                  ? "tree"
                  : entry.type === "commit"
                    ? "gitlink"
                    : entry.mode === "100755"
                      ? "exec"
                      : entry.mode === "120000"
                        ? "symlink"
                        : "blob",
            }));
          } catch {
            return null;
          }
        },
        readBlob: async (hash: string) => {
          try {
            const obj = await git.readObject({ fs, dir: DIR, oid: hash, format: "content" });
            if (readBlobMode === "strict" && obj.type !== "blob") return null;
            return new Blob([obj.object as Uint8Array]);
          } catch {
            return null;
          }
        },
      };
    }),
  } as unknown as ArtifactsNamespace;
}

async function newRepo(files: Record<string, string>): Promise<{ fs: NodeFS; tip: string }> {
  const fs = new MemoryFS().toNodeFS() as unknown as NodeFS;
  await git.init({ fs, dir: DIR, defaultBranch: "main" });
  for (const [path, content] of Object.entries(files)) {
    const parent = path.split("/").slice(0, -1).join("/");
    // biome-ignore lint/suspicious/noExplicitAny: isomorphic-git fs shape
    if (parent) await (fs as any).promises.mkdir(`/${parent}`, { recursive: true });
    // biome-ignore lint/suspicious/noExplicitAny: isomorphic-git fs shape
    await (fs as any).promises.writeFile(`/${path}`, content);
    await git.add({ fs, dir: DIR, filepath: path });
  }
  const tip = await git.commit({ fs, dir: DIR, message: "c", author });
  return { fs, tip };
}

describe("rootEntryDiffersNative", () => {
  it("reports no difference when the entry's oid and mode match", async () => {
    const files = { ".github/workflows/ci.yml": "on: push\n", "a.txt": "a" };
    const base = await newRepo(files);
    const ws = await newRepo({ ...files, "a.txt": "changed" });
    const artifacts = bindingOver({ base: base.fs, ws: ws.fs });
    const result = await rootEntryDiffersNative(
      artifacts,
      remoteFor("base"),
      remoteFor("ws"),
      logger,
      ".github",
    );
    expect(result.success && result.data).toMatchObject({
      differs: false,
      workspaceOid: ws.tip,
      baseOid: base.tip,
    });
  });

  it("reports a difference anywhere under the entry", async () => {
    const base = await newRepo({ ".github/workflows/ci.yml": "on: push\n" });
    const ws = await newRepo({ ".github/workflows/ci.yml": "on: pull_request\n" });
    const artifacts = bindingOver({ base: base.fs, ws: ws.fs });
    const result = await rootEntryDiffersNative(
      artifacts,
      remoteFor("base"),
      remoteFor("ws"),
      logger,
      ".github",
    );
    expect(result.success && result.data.differs).toBe(true);
    expect(result.success && result.data.workspaceEntryOid).toMatch(/^[0-9a-f]{40}$/);
  });

  it("reports a difference when only one side has the entry", async () => {
    const base = await newRepo({ "a.txt": "a" });
    const ws = await newRepo({ "a.txt": "a", ".github/x.yml": "x" });
    const artifacts = bindingOver({ base: base.fs, ws: ws.fs });
    const result = await rootEntryDiffersNative(
      artifacts,
      remoteFor("base"),
      remoteFor("ws"),
      logger,
      ".github",
    );
    expect(result.success && result.data.differs).toBe(true);
  });

  it("fails, so the caller clones, when a branch has no commits", async () => {
    const base = await newRepo({ "a.txt": "a" });
    const artifacts = bindingOver({ base: base.fs, ws: base.fs });
    const result = await rootEntryDiffersNative(
      artifacts,
      remoteFor("base"),
      remoteFor("ws"),
      logger,
      ".github",
      "trunk",
    );
    expect(result.success).toBe(false);
  });

  it("fails for a remote that is not an Artifacts repo", async () => {
    const base = await newRepo({ "a.txt": "a" });
    const artifacts = bindingOver({ base: base.fs });
    const result = await rootEntryDiffersNative(
      artifacts,
      remoteFor("base"),
      "https://github.com/acme/ws.git",
      logger,
      ".github",
    );
    expect(result.success).toBe(false);
  });
});

/** A commit whose tree holds a gitlink at `vendor/lib`, written object by object. */
async function repoWithGitlink(withGitmodules: boolean): Promise<NodeFS> {
  const fs = new MemoryFS().toNodeFS() as unknown as NodeFS;
  await git.init({ fs, dir: DIR, defaultBranch: "main" });
  const blob = await git.writeBlob({ fs, dir: DIR, blob: new TextEncoder().encode("x") });
  const vendor = await git.writeTree({
    fs,
    dir: DIR,
    tree: [
      { mode: "160000", path: "lib", oid: "a".repeat(40), type: "commit" },
      { mode: "100644", path: ".gitmodules", oid: blob, type: "blob" },
    ],
  });
  const root = await git.writeTree({
    fs,
    dir: DIR,
    tree: [
      { mode: "040000", path: "vendor", oid: vendor, type: "tree" },
      { mode: "100644", path: "README.md", oid: blob, type: "blob" },
      ...(withGitmodules
        ? [{ mode: "100644", path: ".gitmodules", oid: blob, type: "blob" as const }]
        : []),
    ],
  });
  const commit = await git.writeCommit({
    fs,
    dir: DIR,
    commit: { message: "c\n", tree: root, parent: [], author, committer: author },
  });
  await git.writeRef({ fs, dir: DIR, ref: "refs/heads/main", value: commit, force: true });
  return fs;
}

describe("scanForSubmoduleContentNative", () => {
  it("finds the same gitlinks and root .gitmodules as the clone scan", async () => {
    for (const withGitmodules of [true, false]) {
      const fs = await repoWithGitlink(withGitmodules);
      const artifacts = bindingOver({ r: fs });
      const native = await scanForSubmoduleContentNative(artifacts, remoteFor("r"), "main", logger);
      const clone = await scanForSubmoduleContent(fs, "main", logger);
      if (!native.success) throw native.error;
      if (!clone.success) throw clone.error;
      expect(native.data).toEqual(clone.data);
      expect(native.data).toEqual({ gitlinkPaths: ["vendor/lib"], hasGitmodules: withGitmodules });
    }
  });

  it("reports nothing for a repository without submodules", async () => {
    const { fs } = await newRepo({ "src/a.ts": "a", "README.md": "r" });
    const artifacts = bindingOver({ r: fs });
    const native = await scanForSubmoduleContentNative(artifacts, remoteFor("r"), "main", logger);
    expect(native).toEqual({ success: true, data: { gitlinkPaths: [], hasGitmodules: false } });
  });

  it("is TREE_TOO_LARGE past the folder cap, which the import does not clone for", async () => {
    const tree = (depth: number): ArtifactsTreeEntry[] => [
      { name: `d${depth}`, mode: "40000", hash: `t${depth + 1}`, type: "tree" },
    ];
    const artifacts = {
      get: async () => ({
        info: async () => ({ name: "r", remote: remoteFor("r"), defaultBranch: "main" }),
        log: async () => [{ hash: "c".repeat(40), treeHash: "t0" }],
        readTree: async (hash: string) => tree(Number(hash.slice(1))),
      }),
    } as unknown as ArtifactsNamespace;
    const native = await scanForSubmoduleContentNative(artifacts, remoteFor("r"), "main", logger);
    expect(native.success).toBe(false);
    if (native.success) return;
    expect(native.error.code).toBe(TREE_TOO_LARGE);
    expect(MAX_SUBMODULE_SCAN_TREES).toBe(2_000);
  });

  it("fails rather than reporting a scan with a hole in it when a tree is missing", async () => {
    const artifacts = {
      get: async () => ({
        info: async () => ({ name: "r", remote: remoteFor("r"), defaultBranch: "main" }),
        log: async () => [{ hash: "c".repeat(40), treeHash: "root" }],
        readTree: async (hash: string) =>
          hash === "root" ? [{ name: "src", mode: "40000", hash: "gone", type: "tree" }] : null,
      }),
    } as unknown as ArtifactsNamespace;
    const native = await scanForSubmoduleContentNative(artifacts, remoteFor("r"), "main", logger);
    expect(native.success).toBe(false);
  });
});

/** A repository with lightweight, annotated, signed-looking and nested tags. */
async function taggedRepo() {
  const { fs, tip } = await newRepo({ "a.txt": "one" });
  await git.tag({ fs, dir: DIR, ref: "light", object: tip });
  await git.annotatedTag({
    fs,
    dir: DIR,
    ref: "ann",
    object: tip,
    message: "Release one\n\nWith a body.\n",
    tagger,
  });
  await git.annotatedTag({
    fs,
    dir: DIR,
    ref: "signed",
    object: tip,
    message: "Signed\n",
    tagger,
    gpgsig: "-----BEGIN PGP SIGNATURE-----\n\nabc\n-----END PGP SIGNATURE-----",
  });
  const annOid = await git.resolveRef({ fs, dir: DIR, ref: "refs/tags/ann" });
  await git.annotatedTag({
    fs,
    dir: DIR,
    ref: "nested",
    object: annOid,
    message: "outer\n",
    tagger,
  });
  const names = ["ann", "light", "nested", "signed"];
  const oids = await Promise.all(
    names.map((name) => git.resolveRef({ fs, dir: DIR, ref: `refs/tags/${name}` })),
  );
  return { fs, tip, names, oids };
}

describe("resolveTagDetailsNative", () => {
  it("describes every tag exactly as the clone does when the binding hands over tag objects", async () => {
    const { fs, oids } = await taggedRepo();
    const artifacts = bindingOver({ r: fs }, "permissive");
    const native = await resolveTagDetailsNative(artifacts, remoteFor("r"), oids, logger);
    expect(native.success).toBe(true);
    if (!native.success) return;
    const clone = await collectRepoTags(fs, DIR, logger);
    expect(clone).toHaveLength(4);
    for (const tag of clone) {
      const { name: _name, oid, unresolvable: _u, ...details } = tag;
      expect(native.data.get(oid)).toEqual(details);
    }
    const signed = clone.find((tag) => tag.name === "signed");
    expect(signed?.message).toBe("Signed");
  });

  it("resolves lightweight tags and leaves annotated ones to the clone when readBlob refuses tag objects", async () => {
    const { fs, tip, names, oids } = await taggedRepo();
    const artifacts = bindingOver({ r: fs }, "strict");
    const native = await resolveTagDetailsNative(artifacts, remoteFor("r"), oids, logger);
    expect(native.success).toBe(true);
    if (!native.success) return;
    const light = oids[names.indexOf("light")] as string;
    expect([...native.data.keys()]).toEqual([light]);
    expect(native.data.get(light)).toEqual({ annotated: false, targetSha: tip });
  });

  it("never takes a blob that looks like a tag object for an annotated tag", async () => {
    const { fs, tip } = await newRepo({ "a.txt": "one" });
    const fake = new TextEncoder().encode(
      `object ${tip}\ntype commit\ntag v9\ntagger Mallory <m@x.com> 1 +0000\n\nforged\n`,
    );
    const blob = await git.writeBlob({ fs, dir: DIR, blob: fake });
    const artifacts = bindingOver({ r: fs }, "permissive");
    const native = await resolveTagDetailsNative(artifacts, remoteFor("r"), [blob], logger);
    expect(native.success && native.data.size).toBe(0);
  });

  it("leaves a tag whose target commit is missing to the clone", async () => {
    const { fs } = await newRepo({ "a.txt": "one" });
    const oid = await git.writeTag({
      fs,
      dir: DIR,
      tag: { object: "d".repeat(40), type: "commit", tag: "far", tagger, message: "m\n" },
    });
    const artifacts = bindingOver({ r: fs }, "permissive");
    const native = await resolveTagDetailsNative(artifacts, remoteFor("r"), [oid], logger);
    expect(native.success && native.data.size).toBe(0);
  });

  it("fails as a whole only when the binding does", async () => {
    const artifacts = {
      get: async () => {
        throw new Error("binding down");
      },
    } as unknown as ArtifactsNamespace;
    const native = await resolveTagDetailsNative(
      artifacts,
      remoteFor("r"),
      ["a".repeat(40)],
      logger,
    );
    expect(native.success).toBe(false);
  });
});

describe("parseTagObject", () => {
  it("lets the first of a repeated header win, as git does", () => {
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    const parsed = parseTagObject(`object ${a}\nobject ${b}\ntype commit\ntag t\n\nm\n`);
    expect(parsed?.object).toBe(a);
  });

  it("rejects a body without an object or type header", () => {
    expect(parseTagObject("type commit\ntag t\n\nm\n")).toBeNull();
    expect(parseTagObject(`object ${"a".repeat(40)}\ntag t\n\nm\n`)).toBeNull();
    expect(parseTagObject("object not-a-sha\ntype commit\n\nm\n")).toBeNull();
  });
});
