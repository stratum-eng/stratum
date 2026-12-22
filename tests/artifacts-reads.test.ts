import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FILE_TOO_LARGE,
  getCommitLogPreferNative,
  isArtifactsMemoryLimit,
  kvTagDetailCache,
  kvTreeListingCache,
  listFilesInRepoPreferNative,
  loadRepoViewPreferNative,
  readFileBytesNative,
  readFileFromRepoPreferNative,
  readRepoViewNative,
  TREE_LISTING_MAX_BYTES,
  TREE_TOO_LARGE,
} from "../src/storage/artifacts-reads";
import {
  getCommitLog,
  listFilesInRepo,
  loadRepoView,
  readFileFromRepo,
} from "../src/storage/git-ops";
import { MAX_TREE_ENTRIES, MAX_WALK_TREES } from "../src/storage/native-reads";
import type {
  ArtifactsCommitMetadata,
  ArtifactsNamespace,
  ArtifactsRepo,
  ArtifactsTreeEntry,
} from "../src/types";
import type { Logger } from "../src/utils/logger";

vi.mock("../src/storage/git-ops", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    loadRepoView: vi.fn(),
    readFileFromRepo: vi.fn(),
    getCommitLog: vi.fn(),
    listFilesInRepo: vi.fn(),
  };
});

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
} as unknown as Logger;

/** Untyped here for the same reason as in the source: this repo's `lib` is ES2022. */
const DISPOSE = (Symbol as unknown as { dispose: symbol }).dispose;

const REMOTE = "https://acct.artifacts.cloudflare.net/git/stratum-prod/owner__repo.git";
const HEAD = "a".repeat(40);
const ROOT = "1".repeat(40);

const hash = (n: number): string => n.toString(16).padStart(40, "0");
const entry = (
  name: string,
  type: ArtifactsTreeEntry["type"],
  h: string = hash(name.length),
): ArtifactsTreeEntry => ({ name, type, hash: h, mode: type === "tree" ? "40000" : "100644" });

function commit(
  sha: string,
  overrides: Partial<ArtifactsCommitMetadata> = {},
): ArtifactsCommitMetadata {
  return {
    hash: sha,
    treeHash: ROOT,
    message: "Initial commit\n",
    author: { name: "Ada", email: "ada@example.com" },
    committer: { name: "Ada", email: "ada@example.com" },
    parents: [],
    authoredAt: 1_700_000_000,
    committedAt: 1_700_000_000,
    ...overrides,
  };
}

type FakeRepo = {
  [K in "info" | "log" | "readTree" | "readFile"]: ReturnType<typeof vi.fn>;
} & { disposed: number };

/** A fake repo stub serving `trees` by hash, with a README blob. */
function fakeArtifacts(
  trees: Record<string, ArtifactsTreeEntry[]>,
  opts: { log?: ArtifactsCommitMetadata[]; readme?: string | null } = {},
): { artifacts: ArtifactsNamespace; repo: FakeRepo; getName: () => string | undefined } {
  let requested: string | undefined;
  const repo = {
    disposed: 0,
    info: vi.fn(async () => ({ name: "owner__repo", remote: REMOTE, defaultBranch: "main" })),
    log: vi.fn(async () => opts.log ?? [commit(HEAD)]),
    readTree: vi.fn(async (h: string) => trees[h] ?? null),
    readFile: vi.fn(async ({ path }: { ref: string; path: string }) => {
      const root = trees[ROOT] ?? [];
      if (!root.some((e) => e.name === path && e.type !== "tree")) return null;
      const text = opts.readme === undefined ? "# Hello" : opts.readme;
      return text === null ? null : new Blob([text]);
    }),
    [DISPOSE]() {
      repo.disposed++;
    },
  };
  const artifacts = {
    get: vi.fn(async (name: string) => {
      requested = name;
      return repo as unknown as ArtifactsRepo;
    }),
  } as unknown as ArtifactsNamespace;
  return { artifacts, repo: repo as unknown as FakeRepo, getName: () => requested };
}

describe("readRepoViewNative", () => {
  it("reads files, commits and README without cloning, and disposes the stub", async () => {
    const SRC = hash(100);
    const LIB = hash(101);
    const { artifacts, repo, getName } = fakeArtifacts({
      [ROOT]: [
        entry("README.md", "blob"),
        entry("run.sh", "exec"),
        entry("link", "symlink"),
        entry("vendor", "gitlink"),
        entry("src", "tree", SRC),
      ],
      [SRC]: [entry("index.ts", "blob"), entry("lib", "tree", LIB)],
      [LIB]: [entry("util.ts", "blob")],
    });

    const result = await readRepoViewNative(artifacts, REMOTE, logger, "main");

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(getName()).toBe("owner__repo");
    expect(repo.log).toHaveBeenCalledWith({ ref: "main", limit: 20 });
    expect(result.data.headSha).toBe(HEAD);
    // Submodules contribute no paths, matching a clone's checkout walk.
    expect([...(result.data.files ?? [])].sort()).toEqual(
      ["README.md", "link", "run.sh", "src/index.ts", "src/lib/util.ts"].sort(),
    );
    expect(result.data.commits).toEqual([
      {
        sha: HEAD,
        message: "Initial commit",
        author: "Ada <ada@example.com>",
        timestamp: 1_700_000_000,
      },
    ]);
    expect(result.data.readme).toBe("# Hello");
    expect(result.data.complete).toBe(true);
    expect(repo.disposed).toBe(1);
  });

  it("is complete without a README when the repo has none", async () => {
    const { artifacts } = fakeArtifacts({ [ROOT]: [entry("a.txt", "blob")] });

    const result = await readRepoViewNative(artifacts, REMOTE, logger);

    expect(result.success && result.data).toMatchObject({ readme: null, complete: true });
  });

  it("logs a README read that fails, rather than dropping it silently", async () => {
    const warn = vi.fn();
    const { artifacts, repo } = fakeArtifacts({ [ROOT]: [entry("README.md", "blob")] });
    repo.readFile.mockRejectedValue(new Error("INTERNAL_ERROR"));

    const result = await readRepoViewNative(artifacts, REMOTE, { ...logger, warn } as Logger);

    expect(result.success && result.data).toMatchObject({ readme: null, complete: false });
    expect(warn).toHaveBeenCalledWith(
      "Failed to read README for native repo view",
      expect.objectContaining({ error: "INTERNAL_ERROR" }),
    );
  });

  it("marks the view incomplete when an existing README does not read", async () => {
    const { artifacts } = fakeArtifacts({ [ROOT]: [entry("readme.md", "blob")] }, { readme: null });

    const result = await readRepoViewNative(artifacts, REMOTE, logger);

    expect(result.success && result.data).toMatchObject({ readme: null, complete: false });
  });

  it("fails for a branch with no commits, as the clone path does", async () => {
    // The page shows Sync Now for a failed read but not for an empty repo, so
    // an unresolvable branch must not come back as a successful empty view.
    const { artifacts, repo } = fakeArtifacts({}, { log: [] });

    const result = await readRepoViewNative(artifacts, REMOTE, logger, "gone");

    expect(result.success).toBe(false);
    expect(repo.readTree).not.toHaveBeenCalled();
  });

  it("fails rather than listing a tree with a hole in it", async () => {
    const { artifacts, repo } = fakeArtifacts({
      [ROOT]: [entry("src", "tree", hash(100))],
    });

    const result = await readRepoViewNative(artifacts, REMOTE, logger);

    expect(result.success).toBe(false);
    expect(repo.disposed).toBe(1);
  });

  it("is TREE_TOO_LARGE past the walk's folder cap (SI-349)", async () => {
    // No recursive listing on this fake, so the walk reads it and stops at
    // its folder cap: the root plus MAX_WALK_TREES folders is one too many.
    const dirs = Array.from({ length: MAX_WALK_TREES }, (_, i) =>
      entry(`d${i}`, "tree", hash(1000 + i)),
    );
    const trees: Record<string, ArtifactsTreeEntry[]> = { [ROOT]: dirs };
    for (const d of dirs) trees[d.hash] = [entry("f.txt", "blob")];
    const { artifacts } = fakeArtifacts(trees);

    const result = await readRepoViewNative(artifacts, REMOTE, logger);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe(TREE_TOO_LARGE);
      expect(result.error.statusCode).toBe(413);
    }
  });

  it("refuses a repo from another namespace that shares the remote's repo name", async () => {
    const { artifacts, repo } = fakeArtifacts({ [ROOT]: [entry("a.txt", "blob")] });
    repo.info.mockResolvedValue({
      name: "owner__repo",
      remote: "https://acct.artifacts.cloudflare.net/git/stratum-staging/owner__repo.git",
      defaultBranch: "main",
    });

    const result = await readRepoViewNative(artifacts, REMOTE, logger);

    expect(result.success).toBe(false);
  });

  it("reports a runtime without the read API as an error and still disposes the stub", async () => {
    const { artifacts, repo } = fakeArtifacts({});
    repo.log.mockRejectedValue(new TypeError("repo.log is not a function"));

    const result = await readRepoViewNative(artifacts, REMOTE, logger);

    expect(result.success).toBe(false);
    expect(repo.disposed).toBe(1);
  });
});

function memoryKV(): { kv: KVNamespace; store: Map<string, string> } {
  const store = new Map<string, string>();
  const kv = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
  } as unknown as KVNamespace;
  return { kv, store };
}

describe("readRepoViewNative with a tree listing cache", () => {
  const SRC = hash(100);
  const DOCS = hash(200);
  const baseTrees = (): Record<string, ArtifactsTreeEntry[]> => ({
    [ROOT]: [entry("src", "tree", SRC), entry("docs", "tree", DOCS), entry("a.txt", "blob")],
    [SRC]: [entry("index.ts", "blob")],
    [DOCS]: [entry("guide.md", "blob")],
  });

  it("reads no tree for a root tree it has already listed", async () => {
    const { kv } = memoryKV();
    const treeCache = kvTreeListingCache(kv, "proj_1", logger);
    const first = fakeArtifacts(baseTrees());
    await readRepoViewNative(first.artifacts, REMOTE, logger, "main", { treeCache });
    // One listing attempt (this fake has none), then the walk's three folders.
    expect(first.repo.readTree).toHaveBeenCalledTimes(4);

    const second = fakeArtifacts(baseTrees());
    const result = await readRepoViewNative(second.artifacts, REMOTE, logger, "main", {
      treeCache,
    });

    expect(second.repo.readTree).not.toHaveBeenCalled();
    expect([...(result.success ? (result.data.files ?? []) : [])].sort()).toEqual([
      "a.txt",
      "docs/guide.md",
      "src/index.ts",
    ]);
  });

  it("lists a new root tree after a push, and stores it under the new root", async () => {
    const { kv } = memoryKV();
    const treeCache = kvTreeListingCache(kv, "proj_1", logger);
    await readRepoViewNative(fakeArtifacts(baseTrees()).artifacts, REMOTE, logger, "main", {
      treeCache,
    });

    const NEW_ROOT = hash(300);
    const NEW_SRC = hash(301);
    const pushed = fakeArtifacts(
      {
        [NEW_ROOT]: [
          entry("src", "tree", NEW_SRC),
          entry("docs", "tree", DOCS),
          entry("a.txt", "blob"),
        ],
        [NEW_SRC]: [entry("index.ts", "blob"), entry("new.ts", "blob")],
        [DOCS]: [entry("guide.md", "blob")],
      },
      { log: [commit("b".repeat(40), { treeHash: NEW_ROOT })] },
    );

    const result = await readRepoViewNative(pushed.artifacts, REMOTE, logger, "main", {
      treeCache,
    });

    expect(result.success && result.data.files).toContain("src/new.ts");
    expect(result.success && result.data.files).toContain("docs/guide.md");
    expect(await treeCache.get(NEW_ROOT)).toContain("src/new.ts");
  });

  it("holds a cached listing to the entry cap, as a fresh one is (SI-349)", async () => {
    const treeCache = {
      get: async () => new Array<string>(MAX_TREE_ENTRIES + 1).fill("a.txt"),
      put: vi.fn(async () => undefined),
    };
    const { artifacts } = fakeArtifacts(baseTrees());

    const result = await readRepoViewNative(artifacts, REMOTE, logger, "main", { treeCache });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe(TREE_TOO_LARGE);
  });

  it("treats a cached listing with an unsafe path as a miss", async () => {
    const { kv } = memoryKV();
    const treeCache = kvTreeListingCache(kv, "proj_1", logger);
    await treeCache.put(ROOT, ["../escape.txt"]);
    const { artifacts } = fakeArtifacts(baseTrees());

    const result = await readRepoViewNative(artifacts, REMOTE, logger, "main", { treeCache });

    expect(result.success && result.data.files).not.toContain("../escape.txt");
    expect(result.success && result.data.files).toContain("src/index.ts");
  });

  it("defers listing writes to waitUntil when given one", async () => {
    const { kv, store } = memoryKV();
    const deferred: Promise<unknown>[] = [];
    const { artifacts } = fakeArtifacts(baseTrees());

    await readRepoViewNative(artifacts, REMOTE, logger, "main", {
      treeCache: kvTreeListingCache(kv, "proj_1", logger),
      waitUntil: (p) => deferred.push(p),
    });

    expect(deferred).toHaveLength(1);
    await Promise.all(deferred);
    // The root tree's listing only (SI-349).
    expect(store.size).toBe(1);
  });

  it("reads a README whose name is not the usual spelling", async () => {
    const { artifacts, repo } = fakeArtifacts(
      { [ROOT]: [entry("readme.md", "blob")] },
      { readme: "lower" },
    );

    const result = await readRepoViewNative(artifacts, REMOTE, logger);

    expect(result.success && result.data).toMatchObject({ readme: "lower", complete: true });
    expect(repo.readFile).toHaveBeenCalledWith({ ref: HEAD, path: "readme.md" });
  });
});

describe("kvTreeListingCache", () => {
  it("keeps projects apart even for the same tree hash", async () => {
    const { kv } = memoryKV();
    await kvTreeListingCache(kv, "proj_a", logger).put(ROOT, ["secret.txt"]);

    expect(await kvTreeListingCache(kv, "proj_b", logger).get(ROOT)).toBeNull();
    expect(await kvTreeListingCache(kv, "proj_a", logger).get(ROOT)).toEqual(["secret.txt"]);
  });

  it("does not store a listing over the size cap", async () => {
    const { kv, store } = memoryKV();
    await kvTreeListingCache(kv, "proj_1", logger).put(ROOT, ["x".repeat(TREE_LISTING_MAX_BYTES)]);
    expect(store.size).toBe(0);
  });

  it("treats a corrupt entry or a KV failure as a miss", async () => {
    const { kv, store } = memoryKV();
    const cache = kvTreeListingCache(kv, "proj_1", logger);
    await cache.put(ROOT, ["a"]);
    store.set([...store.keys()][0] as string, "{not json");
    expect(await cache.get(ROOT)).toBeNull();

    const broken = {
      get: async () => {
        throw new Error("kv down");
      },
      put: async () => {
        throw new Error("kv down");
      },
    } as unknown as KVNamespace;
    const brokenCache = kvTreeListingCache(broken, "proj_1", logger);
    expect(await brokenCache.get(ROOT)).toBeNull();
    await expect(brokenCache.put(ROOT, ["a"])).resolves.toBeUndefined();
  });
});

describe("kvTagDetailCache", () => {
  const OID = "d".repeat(40);
  const TARGET = "e".repeat(40);

  it("returns what it stored, and nothing for another project", async () => {
    const { kv } = memoryKV();
    const details = {
      annotated: true,
      targetSha: TARGET,
      message: "release one",
      tagger: "t <t@x.com>",
      timestamp: 7,
    };
    await kvTagDetailCache(kv, "proj_1", logger).put(OID, details);

    expect(await kvTagDetailCache(kv, "proj_1", logger).get(OID)).toEqual(details);
    expect(await kvTagDetailCache(kv, "proj_2", logger).get(OID)).toBeNull();
  });

  it("stores a lightweight tag, which has no message or tagger", async () => {
    const { kv } = memoryKV();
    const cache = kvTagDetailCache(kv, "proj_1", logger);
    await cache.put(OID, { annotated: false, targetSha: OID });
    expect(await cache.get(OID)).toEqual({ annotated: false, targetSha: OID });
  });

  it("treats a malformed entry as a miss", async () => {
    const { kv, store } = memoryKV();
    const cache = kvTagDetailCache(kv, "proj_1", logger);
    await cache.put(OID, { annotated: false, targetSha: OID });
    const [key] = [...store.keys()] as [string];
    const valid = { annotated: true, targetSha: TARGET };

    for (const bad of [
      "not json",
      "[]",
      "null",
      JSON.stringify({ targetSha: TARGET }),
      JSON.stringify({ annotated: true }),
      JSON.stringify({ ...valid, message: 1 }),
      JSON.stringify({ ...valid, tagger: 1 }),
      JSON.stringify({ ...valid, timestamp: "x" }),
    ]) {
      store.set(key, bad);
      expect(await cache.get(OID)).toBeNull();
    }
  });

  it("does not store an oversized message", async () => {
    const { kv, store } = memoryKV();
    await kvTagDetailCache(kv, "proj_1", logger).put(OID, {
      annotated: true,
      targetSha: TARGET,
      message: "x".repeat(70_000),
    });
    expect(store.size).toBe(0);
  });

  it("measures the size limit in bytes, not characters", async () => {
    const { kv, store } = memoryKV();
    // 30,000 characters, 90,000 bytes of UTF-8.
    await kvTagDetailCache(kv, "proj_1", logger).put(OID, {
      annotated: true,
      targetSha: TARGET,
      message: "\u6f22".repeat(30_000),
    });
    expect(store.size).toBe(0);
  });

  it("survives a KV that throws on read and on write", async () => {
    const kv = {
      get: async () => {
        throw new Error("kv down");
      },
      put: async () => {
        throw new Error("kv down");
      },
    } as unknown as KVNamespace;
    const cache = kvTagDetailCache(kv, "proj_1", logger);
    expect(await cache.get(OID)).toBeNull();
    await expect(cache.put(OID, { annotated: false, targetSha: OID })).resolves.toBeUndefined();
  });
});

describe("loadRepoViewPreferNative", () => {
  beforeEach(() => {
    vi.mocked(loadRepoView).mockReset();
  });

  it("does not clone when the native read succeeds", async () => {
    const { artifacts } = fakeArtifacts({ [ROOT]: [entry("a.txt", "blob")] });

    const result = await loadRepoViewPreferNative(artifacts, REMOTE, "tok", logger, "main");

    expect(result.success).toBe(true);
    expect(vi.mocked(loadRepoView)).not.toHaveBeenCalled();
  });

  it("answers TREE_TOO_LARGE without cloning (SI-349)", async () => {
    const dirs = Array.from({ length: MAX_WALK_TREES }, (_, i) =>
      entry(`d${i}`, "tree", hash(1000 + i)),
    );
    const trees: Record<string, ArtifactsTreeEntry[]> = { [ROOT]: dirs };
    for (const d of dirs) trees[d.hash] = [];
    const { artifacts } = fakeArtifacts(trees);

    const result = await loadRepoViewPreferNative(artifacts, REMOTE, "tok", logger, "main");

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe(TREE_TOO_LARGE);
    expect(vi.mocked(loadRepoView)).not.toHaveBeenCalled();
  });

  it("falls back to a clone when the native read fails", async () => {
    const { artifacts, repo } = fakeArtifacts({});
    repo.log.mockRejectedValue(new Error("INTERNAL_ERROR"));
    vi.mocked(loadRepoView).mockResolvedValue({
      success: true,
      data: { headSha: HEAD, files: ["CLONED.md"], commits: [], readme: null, complete: true },
    });

    const result = await loadRepoViewPreferNative(artifacts, REMOTE, "tok", logger, "dev");

    expect(vi.mocked(loadRepoView)).toHaveBeenCalledWith(REMOTE, "tok", logger, "dev");
    expect(result.success && result.data.files).toEqual(["CLONED.md"]);
  });
});

describe("single-purpose native readers", () => {
  beforeEach(() => {
    vi.mocked(readFileFromRepo).mockReset();
    vi.mocked(getCommitLog).mockReset();
    vi.mocked(listFilesInRepo).mockReset();
  });

  it("reads a file natively, and reports a missing one as FS_ERROR without cloning", async () => {
    const { artifacts } = fakeArtifacts({ [ROOT]: [entry("README.md", "blob")] });

    const found = await readFileFromRepoPreferNative(artifacts, REMOTE, "tok", "README.md", logger);
    const missing = await readFileFromRepoPreferNative(artifacts, REMOTE, "tok", "nope.ts", logger);

    expect(found).toEqual({ success: true, data: "# Hello" });
    expect(missing.success).toBe(false);
    if (!missing.success) expect(missing.error.code).toBe("FS_ERROR");
    expect(vi.mocked(readFileFromRepo)).not.toHaveBeenCalled();
  });

  it("reads a fully qualified branch as the branch, for files, logs and listings (SI-356)", async () => {
    const { artifacts, repo } = fakeArtifacts({ [ROOT]: [entry("README.md", "blob")] });

    const found = await readFileFromRepoPreferNative(
      artifacts,
      REMOTE,
      "tok",
      "README.md",
      logger,
      "refs/heads/main",
    );
    expect(found).toEqual({ success: true, data: "# Hello" });
    expect(repo.readFile).toHaveBeenCalledWith({ ref: "main", path: "README.md" });

    await getCommitLogPreferNative(artifacts, REMOTE, "tok", logger, 5, "refs/heads/main");
    expect(repo.log).toHaveBeenLastCalledWith({ ref: "main", limit: 5 });

    await listFilesInRepoPreferNative(artifacts, REMOTE, "tok", logger, "HEAD");
    expect(repo.log).toHaveBeenLastCalledWith({ ref: "main", limit: 1 });
    expect(vi.mocked(readFileFromRepo)).not.toHaveBeenCalled();
  });

  it("falls back to a clone for a file when the native read fails", async () => {
    const { artifacts, repo } = fakeArtifacts({});
    repo.readFile.mockRejectedValue(new Error("INTERNAL_ERROR"));
    vi.mocked(readFileFromRepo).mockResolvedValue({ success: true, data: "cloned" });

    const result = await readFileFromRepoPreferNative(
      artifacts,
      REMOTE,
      "tok",
      "a.ts",
      logger,
      "dev",
    );

    expect(result).toEqual({ success: true, data: "cloned" });
    expect(vi.mocked(readFileFromRepo)).toHaveBeenCalledWith(REMOTE, "tok", "a.ts", logger, "dev");
  });

  it("reads a file's bytes natively, and refuses one over the limit without reading it (SI-127)", async () => {
    const { artifacts, repo } = fakeArtifacts({ [ROOT]: [entry("README.md", "blob")] });

    const found = await readFileBytesNative(artifacts, REMOTE, "README.md", logger, "main", 100);
    expect(found).toEqual({
      success: true,
      data: { kind: "bytes", data: new TextEncoder().encode("# Hello") },
    });
    const missing = await readFileBytesNative(artifacts, REMOTE, "nope", logger, "main", 100);
    expect(missing).toEqual({ success: true, data: { kind: "not-found" } });

    const big = new Blob(["x".repeat(101)]);
    const arrayBuffer = vi.spyOn(big, "arrayBuffer");
    repo.readFile.mockResolvedValueOnce(big);
    const oversize = await readFileBytesNative(artifacts, REMOTE, "big", logger, "main", 100);
    expect(oversize).toEqual({ success: true, data: { kind: "oversize", size: 101 } });
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it("reports a failed native read of a file's bytes as an error, with no clone", async () => {
    const { artifacts, repo } = fakeArtifacts({});
    repo.readFile.mockRejectedValue(new Error("INTERNAL_ERROR"));

    const read = await readFileBytesNative(artifacts, REMOTE, "a.bin", logger, "dev", 3);

    expect(read.success).toBe(false);
    expect(vi.mocked(readFileFromRepo)).not.toHaveBeenCalled();
  });

  it("refuses a file over storage's memory limit without cloning for it (SI-68)", async () => {
    const { artifacts, repo } = fakeArtifacts({});
    repo.readFile.mockRejectedValue(
      Object.assign(new Error("The operation exceeds service memory limits."), {
        code: 10402,
      }),
    );

    for (const result of [
      await readFileFromRepoPreferNative(artifacts, REMOTE, "tok", "big.bin", logger),
      await readFileBytesNative(artifacts, REMOTE, "big.bin", logger, "main", 100),
    ]) {
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(FILE_TOO_LARGE);
        expect(result.error.statusCode).toBe(413);
        // Nothing of the binding's own message or the remote reaches the caller.
        expect(result.error.message).not.toContain("service memory");
        expect(result.error.message).not.toContain(REMOTE);
      }
    }
    expect(vi.mocked(readFileFromRepo)).not.toHaveBeenCalled();
  });

  it("never reads more history than the 50 commits the clone path returned", async () => {
    const { artifacts, repo } = fakeArtifacts({});

    await getCommitLogPreferNative(artifacts, REMOTE, "tok", logger, 1000, "main");

    expect(repo.log).toHaveBeenCalledWith({ ref: "main", limit: 50 });
  });

  it("reads the commit log natively", async () => {
    const { artifacts, repo } = fakeArtifacts({});

    const result = await getCommitLogPreferNative(artifacts, REMOTE, "tok", logger, 1, "main");

    expect(repo.log).toHaveBeenCalledWith({ ref: "main", limit: 1 });
    expect(result.success && result.data[0]?.sha).toBe(HEAD);
    expect(vi.mocked(getCommitLog)).not.toHaveBeenCalled();
  });

  it("leaves an unresolvable ref to the clone path, whose error callers rely on", async () => {
    const { artifacts } = fakeArtifacts({}, { log: [] });
    vi.mocked(getCommitLog).mockResolvedValue({ success: true, data: [] });

    await getCommitLogPreferNative(artifacts, REMOTE, "tok", logger, 1, "gone");

    expect(vi.mocked(getCommitLog)).toHaveBeenCalledWith(REMOTE, "tok", logger, 1, "gone");
  });

  it("answers TREE_TOO_LARGE for a file list without cloning (SI-349)", async () => {
    const dirs = Array.from({ length: MAX_WALK_TREES }, (_, i) =>
      entry(`d${i}`, "tree", hash(1000 + i)),
    );
    const trees: Record<string, ArtifactsTreeEntry[]> = { [ROOT]: dirs };
    for (const d of dirs) trees[d.hash] = [];
    const { artifacts } = fakeArtifacts(trees);

    const result = await listFilesInRepoPreferNative(artifacts, REMOTE, "tok", logger);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe(TREE_TOO_LARGE);
    expect(vi.mocked(listFilesInRepo)).not.toHaveBeenCalled();
  });

  it("lists files natively", async () => {
    const { artifacts } = fakeArtifacts({ [ROOT]: [entry("a.txt", "blob")] });

    const result = await listFilesInRepoPreferNative(artifacts, REMOTE, "tok", logger);

    expect(result).toEqual({ success: true, data: ["a.txt"] });
    expect(vi.mocked(listFilesInRepo)).not.toHaveBeenCalled();
  });

  // Every reader opens its repo through withArtifactsRepo, so every one must
  // refuse a same-named repo from another namespace — never serve its content.
  const OTHER_NAMESPACE =
    "https://acct.artifacts.cloudflare.net/git/stratum-staging/owner__repo.git";
  const mismatched = () => {
    const fake = fakeArtifacts({ [ROOT]: [entry("README.md", "blob")] });
    fake.repo.info.mockResolvedValue({
      name: "owner__repo",
      remote: OTHER_NAMESPACE,
      defaultBranch: "main",
    });
    return fake;
  };

  it("does not serve a file from a same-named repo in another namespace", async () => {
    vi.mocked(readFileFromRepo).mockResolvedValue({ success: true, data: "from the clone" });

    const result = await readFileFromRepoPreferNative(
      mismatched().artifacts,
      REMOTE,
      "tok",
      "README.md",
      logger,
    );

    expect(result).toEqual({ success: true, data: "from the clone" });
    expect(vi.mocked(readFileFromRepo)).toHaveBeenCalledTimes(1);
  });

  it("does not serve a commit log from a same-named repo in another namespace", async () => {
    vi.mocked(getCommitLog).mockResolvedValue({ success: true, data: [] });

    const result = await getCommitLogPreferNative(mismatched().artifacts, REMOTE, "tok", logger);

    expect(result).toEqual({ success: true, data: [] });
    expect(vi.mocked(getCommitLog)).toHaveBeenCalledTimes(1);
  });

  it("does not serve a file listing from a same-named repo in another namespace", async () => {
    vi.mocked(listFilesInRepo).mockResolvedValue({ success: true, data: [] });

    const result = await listFilesInRepoPreferNative(mismatched().artifacts, REMOTE, "tok", logger);

    expect(result).toEqual({ success: true, data: [] });
    expect(vi.mocked(listFilesInRepo)).toHaveBeenCalledTimes(1);
  });
});

describe("isArtifactsMemoryLimit (SI-68)", () => {
  it("reads Artifacts' documented MEMORY_LIMIT code from the error or its message", () => {
    expect(isArtifactsMemoryLimit(Object.assign(new Error("x"), { code: 10402 }))).toBe(true);
    expect(isArtifactsMemoryLimit(Object.assign(new Error("x"), { code: "MEMORY_LIMIT" }))).toBe(
      true,
    );
    expect(isArtifactsMemoryLimit(new Error("MEMORY_LIMIT: too big"))).toBe(true);
    expect(isArtifactsMemoryLimit(new Error("failed with code 10402"))).toBe(true);
  });

  it("does not read any other failure as one", () => {
    expect(isArtifactsMemoryLimit(new Error("INTERNAL_ERROR"))).toBe(false);
    expect(isArtifactsMemoryLimit(new Error("timeout after 104020ms"))).toBe(false);
    expect(isArtifactsMemoryLimit(Object.assign(new Error("x"), { code: 10400 }))).toBe(false);
    expect(isArtifactsMemoryLimit("MEMORY_LIMIT")).toBe(false);
    expect(isArtifactsMemoryLimit(null)).toBe(false);
  });
});
