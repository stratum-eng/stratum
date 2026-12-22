/**
 * The recursive tree listing (SI-349): `listTreeNative` against a fake repo
 * that serves the binding's path-and-ref listing with paging, `incomplete` and
 * `truncated`, or lacks it, and the readers switched to it (repo view and file
 * list, submodule scan, deploy tree).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_FILES, MAX_FILE_BYTES } from "../src/deploy/limits";
import { deployLimitFailure, readDeployTreeNative } from "../src/deploy/native-tree";
import {
  TREE_TOO_LARGE,
  listFilesInRepoPreferNative,
  readRepoViewNative,
} from "../src/storage/artifacts-reads";
import { listFilesInRepo } from "../src/storage/git-ops";
import {
  LIST_TREE_MAX_DEPTH,
  LIST_TREE_PAGE_SIZE,
  type ListedTreeEntry,
  MAX_LIST_TREE_PAGES,
  MAX_TREE_ENTRIES,
  TreeTooLargeError,
  UnsafeTreePathError,
  isSafeTreeName,
  isSafeTreePath,
  listTreeNative,
  resetTreeListingMethodLog,
} from "../src/storage/native-reads";
import { scanForSubmoduleContentNative } from "../src/storage/native-repo-checks";
import type {
  ArtifactsNamespace,
  ArtifactsRepo,
  ArtifactsTreeEntry,
  ArtifactsTreeListingOptions,
  ArtifactsTreePathEntry,
} from "../src/types";
import type { Logger } from "../src/utils/logger";

vi.mock("../src/storage/git-ops", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/git-ops")>();
  return { ...actual, listFilesInRepo: vi.fn(), loadRepoView: vi.fn() };
});

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const REMOTE = "https://acct.artifacts.cloudflare.net/git/ns/owner__repo.git";
const COMMIT = "c".repeat(40);
const MiB = 1024 * 1024;

type Leaf = string | { exec: string } | { symlink: string } | { gitlink: true } | { size: number };
type Node = { [name: string]: Node | Leaf };

const isLeaf = (value: Node | Leaf): value is Leaf =>
  typeof value === "string" ||
  "exec" in value ||
  "symlink" in value ||
  "gitlink" in value ||
  ("size" in value && typeof value.size === "number");

function leafEntry(name: string, id: string, leaf: Leaf): ArtifactsTreeEntry & { size?: number } {
  if (typeof leaf === "string") {
    return { name, mode: "100644", hash: id, type: "blob", size: leaf.length };
  }
  if ("exec" in leaf)
    return { name, mode: "100755", hash: id, type: "exec", size: leaf.exec.length };
  if ("symlink" in leaf) {
    return { name, mode: "120000", hash: id, type: "symlink", size: leaf.symlink.length };
  }
  if ("gitlink" in leaf) return { name, mode: "160000", hash: id, type: "gitlink" };
  return { name, mode: "100644", hash: id, type: "blob", size: leaf.size };
}

type FakeOptions = {
  /** Which listing the runtime has: the SDK's name, the docs' overload, or none. */
  method?: "readTreeAtPath" | "readTree" | "both" | "none";
  /** With method "none": how `readTree` answers options (an older runtime). */
  oldOverload?: "throw" | "null" | "array";
  /** Entries per page, at most the `limit` asked for. */
  pageSize?: number;
  /** Pages (from 0) answered with `incomplete: true`. */
  incompletePages?: number[];
  /** Folders deeper than this are left out, and the last page says `truncated`. */
  depthLimit?: number;
  /** Replaces the listing's entries (for crafted ones). */
  rewrite?: (entries: ArtifactsTreePathEntry[]) => ArtifactsTreePathEntry[];
};

/**
 * A repo over `root`: `readTree(hash)` serves each folder by id (its path),
 * and the listing serves the same tree depth first, paged by offset.
 */
function fakeRepo(root: Node, opts: FakeOptions = {}) {
  const trees = new Map<string, ArtifactsTreeEntry[]>();
  const blobs = new Map<string, number>();
  const build = (node: Node, id: string) => {
    const entries: ArtifactsTreeEntry[] = [];
    for (const [name, child] of Object.entries(node)) {
      const childId = `${id}/${name}`;
      if (isLeaf(child)) {
        const { size, ...entry } = leafEntry(name, childId, child);
        entries.push(entry);
        blobs.set(childId, size ?? 0);
      } else {
        build(child, childId);
        entries.push({ name, mode: "40000", hash: childId, type: "tree" });
      }
    }
    trees.set(id, entries);
  };
  build(root, "root");

  const flatten = (
    node: Node,
    id: string,
    prefix: string,
    depth: number,
  ): { entries: ArtifactsTreePathEntry[]; truncated: boolean } => {
    const out: ArtifactsTreePathEntry[] = [];
    let truncated = false;
    for (const [name, child] of Object.entries(node)) {
      const childId = `${id}/${name}`;
      const path = `${prefix}${name}`;
      if (isLeaf(child)) {
        const { size, ...entry } = leafEntry(name, childId, child);
        out.push({ ...entry, path, ...(size !== undefined ? { size } : {}) });
      } else {
        out.push({ name, path, mode: "40000", hash: childId, type: "tree" });
        if (opts.depthLimit !== undefined && depth >= opts.depthLimit) {
          truncated = true;
          continue;
        }
        const nested = flatten(child, childId, `${path}/`, depth + 1);
        out.push(...nested.entries);
        truncated ||= nested.truncated;
      }
    }
    return { entries: out, truncated };
  };

  const listingCalls: ArtifactsTreeListingOptions[] = [];
  const listing = vi.fn(async (o: ArtifactsTreeListingOptions) => {
    listingCalls.push(o);
    if (o.ref !== COMMIT) return null;
    let node: Node = root;
    let id = "root";
    for (const segment of o.path ? o.path.split("/") : []) {
      const child = node[segment];
      if (child === undefined || isLeaf(child)) return null;
      node = child;
      id = `${id}/${segment}`;
    }
    const flat = flatten(node, id, "", 1);
    const all = opts.rewrite ? opts.rewrite(flat.entries) : flat.entries;
    const offset = o.cursor ? Number(o.cursor) : 0;
    const size = Math.min(o.limit ?? 1000, opts.pageSize ?? Number.POSITIVE_INFINITY);
    const page = all.slice(offset, offset + size);
    const more = offset + size < all.length;
    const pageIndex = Math.floor(offset / size);
    return {
      treeHash: id,
      path: o.path ?? "",
      truncated: more || flat.truncated,
      ...(opts.incompletePages?.includes(pageIndex) ? { incomplete: true } : {}),
      entries: page,
      ...(more ? { cursor: String(offset + size) } : {}),
    };
  });

  const method = opts.method ?? "readTreeAtPath";
  const byHash = async (hash: string) => trees.get(hash) ?? null;
  const readTree = vi.fn(async (arg: string | ArtifactsTreeListingOptions) => {
    if (typeof arg === "string") return byHash(arg);
    if (method === "readTree" || method === "both") return listing(arg);
    if (opts.oldOverload === "null") return null;
    if (opts.oldOverload === "array") return trees.get("root") ?? [];
    throw new Error("INVALID_INPUT: hash must be a 40-character hex string");
  });
  let blobReads = 0;
  const repo = {
    info: async () => ({ name: "owner__repo", remote: REMOTE, defaultBranch: "main" }),
    log: vi.fn(async () => [
      {
        hash: COMMIT,
        treeHash: "root",
        message: "m",
        author: { name: "A", email: "a@x.com" },
        committer: { name: "A", email: "a@x.com" },
        parents: [],
        authoredAt: 1,
        committedAt: 1,
      },
    ]),
    readCommit: vi.fn(async (hash: string) =>
      hash === COMMIT ? { hash: COMMIT, treeHash: "root" } : null,
    ),
    readTree,
    readFile: vi.fn(async () => null),
    readBlob: vi.fn(async (hash: string) => {
      const size = blobs.get(hash);
      if (size === undefined) return null;
      return {
        size,
        arrayBuffer: async () => {
          blobReads++;
          return new Uint8Array(Math.min(size, 16)).buffer;
        },
      } as unknown as Blob;
    }),
    ...(method === "readTreeAtPath" || method === "both" ? { readTreeAtPath: listing } : {}),
  };
  const artifacts = { get: async () => repo } as unknown as ArtifactsNamespace;
  return {
    repo: repo as unknown as ArtifactsRepo,
    artifacts,
    listing,
    listingCalls,
    readTree,
    blobReads: () => blobReads,
  };
}

/** The corpus the listing must agree with the walk on. */
const CORPUS: Node = {
  "README.md": "# hi",
  "run.sh": { exec: "#!/bin/sh" },
  link: { symlink: "README.md" },
  vendor: { gitlink: true },
  a: { b: { c: { "deep.txt": "deep" } } },
  src: { "index.ts": "x", lib: { "util.ts": "y" } },
};

const withoutSize = (entries: readonly ListedTreeEntry[]) =>
  entries.map(({ size: _size, ...rest }) => rest);

beforeEach(() => {
  vi.clearAllMocks();
  resetTreeListingMethodLog();
});

describe("listTreeNative", () => {
  it("lists the corpus the same as the folder walk, symlink, executable and depth included", async () => {
    const listed = await listTreeNative(fakeRepo(CORPUS).repo, { commitHash: COMMIT });
    const walked = await listTreeNative(fakeRepo(CORPUS, { method: "none" }).repo, {
      commitHash: COMMIT,
    });

    expect(listed?.via).toBe("listing");
    expect(walked?.via).toBe("walk");
    expect(withoutSize(listed?.entries ?? [])).toEqual(walked?.entries);
    const byPath = new Map(listed?.entries.map((e) => [e.path, e]));
    expect(byPath.get("run.sh")).toMatchObject({ mode: "100755", type: "exec" });
    expect(byPath.get("link")).toMatchObject({ mode: "120000", type: "symlink" });
    expect(byPath.get("vendor")).toMatchObject({ mode: "160000", type: "gitlink" });
    expect(byPath.get("a/b/c/deep.txt")).toMatchObject({ type: "blob", size: 4 });
  });

  it("pins the listing to the commit and asks for the binding's maximums", async () => {
    const { repo, listingCalls } = fakeRepo(CORPUS);
    await listTreeNative(repo, { commitHash: COMMIT });
    expect(listingCalls[0]).toEqual({
      ref: COMMIT,
      path: "",
      recursive: true,
      limit: LIST_TREE_PAGE_SIZE,
      maxDepth: LIST_TREE_MAX_DEPTH,
    });
  });

  it("pages a 2,000+ entry repo with the cursor and matches the walk", async () => {
    const big: Node = {};
    for (let d = 0; d < 25; d++) {
      const dir: Node = {};
      for (let f = 0; f < 100; f++) dir[`f${f}.txt`] = "x";
      big[`d${d}`] = dir;
    }
    const { repo, listingCalls } = fakeRepo(big);
    const listed = await listTreeNative(repo, { commitHash: COMMIT });
    const walked = await listTreeNative(fakeRepo(big, { method: "none" }).repo, {
      commitHash: COMMIT,
    });

    expect(listed?.entries).toHaveLength(2_525);
    expect(listingCalls).toHaveLength(3);
    expect(listingCalls.map((c) => c.cursor)).toEqual([undefined, "1000", "2000"]);
    expect(withoutSize(listed?.entries ?? [])).toEqual(walked?.entries);
  });

  it("uses the readTree overload when the runtime has no readTreeAtPath, and says so once", async () => {
    const { repo, readTree } = fakeRepo(CORPUS, { method: "readTree" });
    const first = await listTreeNative(repo, { commitHash: COMMIT, logger });
    await listTreeNative(repo, { commitHash: COMMIT, logger });

    expect(first?.via).toBe("listing");
    expect(readTree.mock.calls.every(([arg]) => typeof arg === "object")).toBe(true);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith("Artifacts tree listing method", {
      method: "readTree",
    });
  });

  it("prefers readTreeAtPath when the runtime has both", async () => {
    const { repo, readTree, listing } = fakeRepo(CORPUS, { method: "both" });
    await listTreeNative(repo, { commitHash: COMMIT, logger });
    expect(listing).toHaveBeenCalledTimes(1);
    expect(readTree).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith("Artifacts tree listing method", {
      method: "readTreeAtPath",
    });
  });

  it.each(["throw", "null", "array"] as const)(
    "walks when the method is missing (an older runtime's overload answers %s)",
    async (oldOverload) => {
      const { repo } = fakeRepo(CORPUS, { method: "none", oldOverload });
      const result = await listTreeNative(repo, { commitHash: COMMIT, logger });
      expect(result?.via).toBe("walk");
      expect(result?.entries.map((e) => e.path)).toContain("a/b/c/deep.txt");
    },
  );

  it("logs that no listing exists when the overload throws", async () => {
    const { repo } = fakeRepo(CORPUS, { method: "none" });
    await listTreeNative(repo, { commitHash: COMMIT, logger });
    expect(logger.info).toHaveBeenCalledWith("Artifacts tree listing method", { method: "none" });
  });

  it("fails when the repo has neither the listing nor readTree", async () => {
    const { repo } = fakeRepo(CORPUS, { method: "none" });
    const bare = { ...repo, readTree: undefined } as unknown as ArtifactsRepo;
    const result = await listByListingOnly(bare);
    expect(result).toBeInstanceOf(Error);
  });

  it("walks instead of trusting an incomplete page", async () => {
    const big: Node = {};
    for (let f = 0; f < 1_500; f++) big[`f${f}`] = "x";
    const { repo, readTree } = fakeRepo(big, { incompletePages: [1] });
    const result = await listTreeNative(repo, { commitHash: COMMIT });
    expect(result?.via).toBe("walk");
    expect(result?.entries).toHaveLength(1_500);
    expect(readTree).toHaveBeenCalledWith("root");
  });

  it("walks when the last page says a folder was deeper than the listing goes", async () => {
    let deep: Node = { "bottom.txt": "x" };
    for (let i = 0; i < 70; i++) deep = { [`l${i}`]: deep };
    const { repo } = fakeRepo(deep, { depthLimit: LIST_TREE_MAX_DEPTH });
    const result = await listTreeNative(repo, { commitHash: COMMIT });
    expect(result?.via).toBe("walk");
    expect(result?.entries.some((e) => e.path.endsWith("/bottom.txt"))).toBe(true);
  });

  it("answers null for a folder that is not there, confirmed by the walk", async () => {
    const { repo } = fakeRepo(CORPUS);
    expect(await listTreeNative(repo, { commitHash: COMMIT, path: "nope" })).toBeNull();
    expect(await listTreeNative(repo, { commitHash: COMMIT, path: "README.md" })).toBeNull();
  });

  it("answers null for a commit that is not there", async () => {
    const { repo } = fakeRepo(CORPUS);
    expect(await listTreeNative(repo, { commitHash: "e".repeat(40) })).toBeNull();
  });

  it("lists a folder with paths relative to it, and a trailing slash is the same folder", async () => {
    const { repo } = fakeRepo(CORPUS);
    const result = await listTreeNative(repo, { commitHash: COMMIT, path: "src/" });
    expect(result?.entries.map((e) => e.path)).toEqual(["index.ts", "lib", "lib/util.ts"]);
  });

  it("refuses a ref that is not a full commit hash", async () => {
    const { repo } = fakeRepo(CORPUS);
    for (const ref of ["main", "HEAD", "refs/heads/main", "C".repeat(40)]) {
      await expect(listTreeNative(repo, { commitHash: ref })).rejects.toThrow(
        "needs a full commit hash",
      );
    }
  });

  it("refuses an unsafe folder to list", async () => {
    const { repo } = fakeRepo(CORPUS);
    await expect(listTreeNative(repo, { commitHash: COMMIT, path: "../x" })).rejects.toThrow(
      UnsafeTreePathError,
    );
  });

  it("is TREE_TOO_LARGE past the entry cap, with what it listed so far", async () => {
    const { repo } = hugeRepo(MAX_TREE_ENTRIES + 1);
    const error = await listTreeNative(repo, { commitHash: COMMIT }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TreeTooLargeError);
    expect((error as TreeTooLargeError).reason).toBe("entries");
    expect((error as TreeTooLargeError).partial).toHaveLength(MAX_TREE_ENTRIES + 1);
  });

  it("lists exactly the cap", async () => {
    const { repo } = hugeRepo(MAX_TREE_ENTRIES);
    const result = await listTreeNative(repo, { commitHash: COMMIT });
    expect(result?.entries).toHaveLength(MAX_TREE_ENTRIES);
  });

  it("is TREE_TOO_LARGE when a binding keeps answering with a cursor", async () => {
    let n = 0;
    const repo = {
      readTreeAtPath: vi.fn(async () => ({
        treeHash: "t",
        path: "",
        truncated: true,
        entries: [],
        cursor: `c${n++}`,
      })),
    } as unknown as ArtifactsRepo;
    const error = await listTreeNative(repo, { commitHash: COMMIT }).catch((e: unknown) => e);
    expect((error as TreeTooLargeError).reason).toBe("pages");
    expect(repo.readTreeAtPath).toHaveBeenCalledTimes(MAX_LIST_TREE_PAGES);
  });

  it("fails on a repeated cursor, a lost tree or a malformed later page", async () => {
    const pages = (second: unknown) => {
      let call = 0;
      return {
        readTreeAtPath: async () =>
          call++ === 0
            ? { treeHash: "t", path: "", truncated: true, entries: [], cursor: "x" }
            : second,
      } as unknown as ArtifactsRepo;
    };
    await expect(
      listTreeNative(
        pages({ treeHash: "t", path: "", truncated: true, entries: [], cursor: "x" }),
        { commitHash: COMMIT },
      ),
    ).rejects.toThrow("repeated a cursor");
    await expect(listTreeNative(pages(null), { commitHash: COMMIT })).rejects.toThrow(
      "lost its tree",
    );
    await expect(listTreeNative(pages([]), { commitHash: COMMIT })).rejects.toThrow(
      "malformed page",
    );
  });

  it("fails when a later page throws, rather than walking half a listing", async () => {
    let call = 0;
    const repo = {
      readTreeAtPath: async () => {
        if (call++ > 0) throw new Error("upstream down");
        return { treeHash: "t", path: "", truncated: true, entries: [], cursor: "x" };
      },
    } as unknown as ArtifactsRepo;
    await expect(listTreeNative(repo, { commitHash: COMMIT })).rejects.toThrow("upstream down");
  });

  it("refuses a malformed entry", async () => {
    const { repo } = fakeRepo(CORPUS, {
      rewrite: (entries) => [...entries, { path: "x" } as unknown as ArtifactsTreePathEntry],
    });
    await expect(listTreeNative(repo, { commitHash: COMMIT })).rejects.toThrow("malformed entry");
  });

  it.each([
    ["a `..` path", "a/../escape"],
    ["a path into .git", ".git/config"],
    ["a folded .git", "sub/.GIT./hooks"],
    ["a leading slash", "/etc/passwd"],
    ["an empty segment", "a//b"],
  ])("refuses %s from the listing", async (_label, path) => {
    const { repo } = fakeRepo(CORPUS, {
      rewrite: (entries) => [
        ...entries,
        {
          name: path.split("/").pop() ?? "",
          path,
          mode: "100644",
          hash: "h",
          type: "blob",
        },
      ],
    });
    await expect(listTreeNative(repo, { commitHash: COMMIT })).rejects.toThrow(UnsafeTreePathError);
  });

  it("refuses an entry whose name is not its path's last segment", async () => {
    const { repo } = fakeRepo(CORPUS, {
      rewrite: (entries) => [
        ...entries,
        { name: "other", path: "src/x", mode: "100644", hash: "h", type: "blob" },
      ],
    });
    await expect(listTreeNative(repo, { commitHash: COMMIT })).rejects.toThrow(UnsafeTreePathError);
  });

  it("refuses a `..` name in the walk too", async () => {
    const { repo } = fakeRepo({ ok: "x", "..": "escape" }, { method: "none" });
    await expect(listTreeNative(repo, { commitHash: COMMIT })).rejects.toThrow(UnsafeTreePathError);
  });

  it("refuses a walk past its folder cap", async () => {
    const wide: Node = {};
    for (let i = 0; i < 10; i++) wide[`d${i}`] = {};
    const { repo } = fakeRepo(wide, { method: "none" });
    const error = await listTreeNative(repo, { commitHash: COMMIT, maxWalkTrees: 5 }).catch(
      (e: unknown) => e,
    );
    expect((error as TreeTooLargeError).reason).toBe("folders");
  });

  it("refuses a walk past its entry cap", async () => {
    const { repo } = fakeRepo(CORPUS, { method: "none" });
    const error = await listTreeNative(repo, { commitHash: COMMIT, maxEntries: 3 }).catch(
      (e: unknown) => e,
    );
    expect((error as TreeTooLargeError).reason).toBe("entries");
  });

  it("does not walk into a mode 160000 entry listed as a folder", async () => {
    const { repo } = fakeRepo(CORPUS, { method: "none" });
    const read = repo.readTree as (a: unknown) => Promise<ArtifactsTreeEntry[] | null>;
    const reads: unknown[] = [];
    const crafted = {
      ...repo,
      readTree: async (arg: unknown) => {
        reads.push(arg);
        const entries = await read(arg);
        // The binding calls the submodule a folder, and its hash is a real tree.
        return arg === "root" && entries
          ? entries.map((e) =>
              e.name === "src" ? { ...e, mode: "160000", type: "tree" as const } : e,
            )
          : entries;
      },
    } as unknown as ArtifactsRepo;
    const listing = await listTreeNative(crafted, { commitHash: COMMIT });
    expect(listing?.entries.find((e) => e.path === "src")?.type).toBe("gitlink");
    expect(listing?.entries.some((e) => e.path.startsWith("src/"))).toBe(false);
    expect(reads).not.toContain("root/src");
    // Nor is a path through it read as a folder.
    expect(await listTreeNative(crafted, { commitHash: COMMIT, path: "src/lib" })).toBeNull();
  });

  it("fails a walk that reaches a missing tree", async () => {
    const { repo } = fakeRepo(CORPUS, { method: "none" });
    const holed = {
      ...repo,
      readTree: async (arg: unknown) =>
        arg === "root/src" ? null : (repo.readTree as (a: unknown) => unknown)(arg),
    } as unknown as ArtifactsRepo;
    await expect(listTreeNative(holed, { commitHash: COMMIT })).rejects.toThrow("missing");
    await expect(listTreeNative(holed, { commitHash: COMMIT, path: "src/lib" })).rejects.toThrow(
      "missing",
    );
  });
});

describe("isSafeTreeName / isSafeTreePath", () => {
  it("refuses what a checkout would refuse or escape with", () => {
    for (const name of ["", ".", "..", "a/b", "a\0b", ".git", ".GIT", ".git. ", "GIT~1"]) {
      expect(isSafeTreeName(name)).toBe(false);
    }
    for (const name of [".github", ".gitignore", "git", "...x", "a b"]) {
      expect(isSafeTreeName(name)).toBe(true);
    }
    expect(isSafeTreePath("")).toBe(false);
    expect(isSafeTreePath("x".repeat(4097))).toBe(false);
    expect(isSafeTreePath(".github/workflows/ci.yml")).toBe(true);
  });
});

describe("the repo view and file list over the listing", () => {
  it("lists the same files as the walk, submodules left out", async () => {
    const listed = await readRepoViewNative(fakeRepo(CORPUS).artifacts, REMOTE, logger);
    const walked = await readRepoViewNative(
      fakeRepo(CORPUS, { method: "none" }).artifacts,
      REMOTE,
      logger,
    );
    const files = listed.success ? listed.data.files : null;
    expect(files).toEqual(walked.success ? walked.data.files : undefined);
    expect(files).toEqual([
      "README.md",
      "a/b/c/deep.txt",
      "link",
      "run.sh",
      "src/index.ts",
      "src/lib/util.ts",
    ]);
  });

  it("reads no folder one by one when the listing serves", async () => {
    const { artifacts, readTree } = fakeRepo(CORPUS);
    const result = await readRepoViewNative(artifacts, REMOTE, logger);
    expect(result.success).toBe(true);
    expect(readTree).not.toHaveBeenCalled();
  });

  it("is TREE_TOO_LARGE over the entry cap, and the file list does not clone", async () => {
    const { artifacts } = hugeRepo(MAX_TREE_ENTRIES + 1);
    const result = await listFilesInRepoPreferNative(artifacts, REMOTE, "tok", logger);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe(TREE_TOO_LARGE);
      expect(result.error.statusCode).toBe(413);
    }
    expect(vi.mocked(listFilesInRepo)).not.toHaveBeenCalled();
  });

  it("fails, rather than listing it, a tree with a `..` path", async () => {
    const { artifacts } = fakeRepo(CORPUS, {
      rewrite: (entries) => [
        ...entries,
        { name: "x", path: "../x", mode: "100644", hash: "h", type: "blob" },
      ],
    });
    const result = await readRepoViewNative(artifacts, REMOTE, logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).not.toBe(TREE_TOO_LARGE);
  });
});

describe("the submodule scan over the listing", () => {
  it("refuses a gitlink anywhere and a root .gitmodules", async () => {
    const { artifacts } = fakeRepo({
      ".gitmodules": "[submodule]",
      deep: { er: { lib: { gitlink: true } } },
      vendor: { gitlink: true },
    });
    const result = await scanForSubmoduleContentNative(artifacts, REMOTE, "main", logger);
    expect(result).toEqual({
      success: true,
      data: { gitlinkPaths: ["deep/er/lib", "vendor"], hasGitmodules: true },
    });
  });

  it("refuses a mode 160000 entry whatever type it is listed with", async () => {
    const { artifacts } = fakeRepo(CORPUS, {
      rewrite: (entries) =>
        entries.map((e) => (e.path === "vendor" ? { ...e, type: "blob" as const } : e)),
    });
    const result = await scanForSubmoduleContentNative(artifacts, REMOTE, "main", logger);
    expect(result.success && result.data.gitlinkPaths).toEqual(["vendor"]);
  });

  it("does not count a .gitmodules below the root, or a folder named .gitmodules", async () => {
    const { artifacts } = fakeRepo({ sub: { ".gitmodules": "x" }, ".gitmodules": { a: "x" } });
    const result = await scanForSubmoduleContentNative(artifacts, REMOTE, "main", logger);
    expect(result).toEqual({ success: true, data: { gitlinkPaths: [], hasGitmodules: false } });
  });

  it("matches the walk's report", async () => {
    const listed = await scanForSubmoduleContentNative(
      fakeRepo(CORPUS).artifacts,
      REMOTE,
      "main",
      logger,
    );
    const walked = await scanForSubmoduleContentNative(
      fakeRepo(CORPUS, { method: "none" }).artifacts,
      REMOTE,
      "main",
      logger,
    );
    expect(listed).toEqual(walked);
    expect(listed.success && listed.data.gitlinkPaths).toEqual(["vendor"]);
  });

  it("still refuses a gitlink it saw before the entry cap", async () => {
    const { artifacts } = hugeRepo(MAX_TREE_ENTRIES + 1, { firstIsGitlink: true });
    const result = await scanForSubmoduleContentNative(artifacts, REMOTE, "main", logger);
    expect(result.success && result.data.gitlinkPaths).toEqual(["a-submodule"]);
  });

  it("is TREE_TOO_LARGE over the entry cap with nothing to refuse", async () => {
    const { artifacts } = hugeRepo(MAX_TREE_ENTRIES + 1);
    const result = await scanForSubmoduleContentNative(artifacts, REMOTE, "main", logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe(TREE_TOO_LARGE);
  });
});

describe("the deploy tree over the listing", () => {
  const CONFIG = [".stratum/policy.yaml"];

  it("refuses a file over 32 MiB by its listed size, reading no blob", async () => {
    const fake = fakeRepo({ dist: { "index.html": "hi", "huge.bin": { size: 33 * MiB } } });
    const result = await readDeployTreeNative(
      fake.artifacts,
      REMOTE,
      COMMIT,
      CONFIG,
      () => ["dist"],
      logger,
    );
    if (!result.success) throw result.error;
    expect(deployLimitFailure(result.data, "dist")).toBe(
      `"huge.bin" is ${33 * MiB} bytes, over the ${MAX_FILE_BYTES}-byte per-file deploy limit`,
    );
    expect(fake.repo.readBlob).not.toHaveBeenCalled();
    expect(fake.readTree).not.toHaveBeenCalled();
  });

  it("reads the files under a dir, sizes and all, with one listing", async () => {
    const fake = fakeRepo({ dist: { "index.html": "hi", css: { "a.css": "body{}" } }, x: "y" });
    const result = await readDeployTreeNative(
      fake.artifacts,
      REMOTE,
      COMMIT,
      CONFIG,
      () => ["dist"],
      logger,
    );
    if (!result.success) throw result.error;
    expect([...result.data.keys()].sort()).toEqual(["dist/css/a.css", "dist/index.html"]);
    expect(fake.listingCalls).toHaveLength(1);
    expect(fake.listingCalls[0]?.path).toBe("dist");
  });

  it("treats a dir no tree path can spell as empty", async () => {
    const fake = fakeRepo({ dist: { "index.html": "hi" } });
    const result = await readDeployTreeNative(
      fake.artifacts,
      REMOTE,
      COMMIT,
      CONFIG,
      () => ["./dist"],
      logger,
    );
    if (!result.success) throw result.error;
    expect(result.data.size).toBe(0);
    expect(fake.listing).not.toHaveBeenCalled();
  });

  it.each([
    ["too many files", () => manyEntries({ files: MAX_FILES + 1 }), "too many files"],
    ["too many folders", () => manyEntries({ dirs: MAX_FILES + 1 }), "too many directories"],
    [
      "past the listing cap, mostly files",
      () => manyEntries({ files: 2 * MAX_FILES + 1 }),
      "too many files",
    ],
    [
      "past the listing cap, mostly folders",
      () => manyEntries({ dirs: MAX_FILES + 100, files: MAX_FILES - 50 }),
      "too many directories",
    ],
    [
      "past the listing cap, all submodules",
      () => manyEntries({ gitlinks: 2 * MAX_FILES + 1 }),
      "too many files",
    ],
  ])("records %s as the deploy limit it crossed", async (_label, dist, reason) => {
    const fake = fakeRepo({ dist: dist() });
    const result = await readDeployTreeNative(
      fake.artifacts,
      REMOTE,
      COMMIT,
      CONFIG,
      () => ["dist"],
      logger,
    );
    if (!result.success) throw result.error;
    expect(deployLimitFailure(result.data, "dist")).toContain(reason);
    expect(fake.repo.readBlob).not.toHaveBeenCalled();
  });
});

/** A folder of `dirs` empty folders, then `files` files, then `gitlinks` submodules. */
function manyEntries(counts: { dirs?: number; files?: number; gitlinks?: number }): Node {
  const node: Node = {};
  const pad = (i: number) => String(i).padStart(5, "0");
  for (let i = 0; i < (counts.dirs ?? 0); i++) node[`d${pad(i)}`] = {};
  for (let i = 0; i < (counts.files ?? 0); i++) node[`f${pad(i)}`] = "x";
  for (let i = 0; i < (counts.gitlinks ?? 0); i++) node[`g${pad(i)}`] = { gitlink: true };
  return node;
}

/**
 * A flat repo of `count` files, listed page by page without building the tree,
 * so a listing past {@link MAX_TREE_ENTRIES} stays cheap.
 */
function hugeRepo(count: number, opts: { firstIsGitlink?: boolean } = {}) {
  const entryAt = (i: number): ArtifactsTreePathEntry =>
    i === 0 && opts.firstIsGitlink
      ? { name: "a-submodule", path: "a-submodule", mode: "160000", hash: "g", type: "gitlink" }
      : {
          name: `f${String(i).padStart(7, "0")}`,
          path: `f${String(i).padStart(7, "0")}`,
          mode: "100644",
          hash: "b",
          type: "blob",
          size: 1,
        };
  const readTreeAtPath = vi.fn(async (o: ArtifactsTreeListingOptions) => {
    const offset = o.cursor ? Number(o.cursor) : 0;
    const end = Math.min(offset + (o.limit ?? 1000), count);
    const entries: ArtifactsTreePathEntry[] = [];
    for (let i = offset; i < end; i++) entries.push(entryAt(i));
    const more = end < count;
    return {
      treeHash: "root",
      path: "",
      truncated: more,
      entries,
      ...(more ? { cursor: String(end) } : {}),
    };
  });
  const repo = {
    info: async () => ({ name: "owner__repo", remote: REMOTE, defaultBranch: "main" }),
    log: async () => [
      {
        hash: COMMIT,
        treeHash: "root",
        message: "m",
        author: { name: "A", email: "a@x.com" },
        authoredAt: 1,
      },
    ],
    readTree: vi.fn(async () => null),
    readFile: vi.fn(async () => null),
    readTreeAtPath,
  };
  return {
    repo: repo as unknown as ArtifactsRepo,
    artifacts: { get: async () => repo } as unknown as ArtifactsNamespace,
  };
}

/** `listTreeNative` on a repo with no listing and no `readTree`: the walk fails. */
async function listByListingOnly(repo: ArtifactsRepo): Promise<unknown> {
  return listTreeNative(repo, { commitHash: COMMIT, rootTree: "root" }).catch((e: unknown) => e);
}
