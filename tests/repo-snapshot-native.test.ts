import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactsNamespace } from "../src/types";
import type { Logger } from "../src/utils/logger";

const { mockClone, mockToken } = vi.hoisted(() => ({
  mockClone: vi.fn(),
  mockToken: vi.fn(),
}));

vi.mock("../src/storage/git-ops", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/git-ops")>()),
  cloneRepo: mockClone,
  freshRepoToken: mockToken,
}));

const { writeSnapshotFromRepo } = await import("../src/storage/repo-snapshot");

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
const project = { remote: REMOTE, namespace: "@owner", slug: "repo", defaultBranch: "trunk" };

function kv() {
  const puts = new Map<string, string>();
  return {
    puts,
    store: {
      put: vi.fn(async (key: string, value: string) => {
        puts.set(key, value);
      }),
    } as unknown as KVNamespace,
  };
}

function binding(readme: string, opts: { failLog?: boolean } = {}) {
  const logRefs: string[] = [];
  const artifacts = {
    get: async () => ({
      info: async () => ({ name: "owner__repo", remote: REMOTE, defaultBranch: "trunk" }),
      log: async ({ ref }: { ref: string }) => {
        logRefs.push(ref);
        if (opts.failLog) throw new Error("binding down");
        return [
          {
            hash: "c".repeat(40),
            treeHash: "root",
            message: "Second\n",
            author: { name: "A", email: "a@x.com" },
            committer: { name: "A", email: "a@x.com" },
            parents: ["d".repeat(40)],
            authoredAt: 20,
            committedAt: 20,
          },
          {
            hash: "d".repeat(40),
            treeHash: "old",
            message: "First",
            author: { name: "A", email: "a@x.com" },
            committer: { name: "A", email: "a@x.com" },
            parents: [],
            authoredAt: 10,
            committedAt: 10,
          },
        ];
      },
      readTree: async (hash: string) =>
        hash === "root"
          ? [
              { name: "README.md", mode: "100644", hash: "b1", type: "blob" },
              { name: "src", mode: "40000", hash: "t-src", type: "tree" },
              { name: "vendor", mode: "160000", hash: "g1", type: "gitlink" },
            ]
          : [{ name: "a.ts", mode: "100644", hash: "b2", type: "blob" }],
      readFile: async ({ path }: { path: string }) =>
        path === "README.md" ? new Blob([readme]) : null,
    }),
  } as unknown as ArtifactsNamespace;
  return { artifacts, logRefs };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockToken.mockResolvedValue({ success: true, data: "tok" });
  mockClone.mockResolvedValue({ success: false, error: new Error("clone reached") });
});

describe("writeSnapshotFromRepo native read (SI-42)", () => {
  it("writes the snapshot from native reads without cloning", async () => {
    const { artifacts, logRefs } = binding("# Hello\n");
    const { puts, store } = kv();
    const result = await writeSnapshotFromRepo(store, artifacts, project, logger);
    expect(result).toEqual({ fileCount: 2, persisted: true });
    expect(mockClone).not.toHaveBeenCalled();
    expect(mockToken).not.toHaveBeenCalled();
    expect(logRefs).toEqual(["trunk"]);
    const snapshot = JSON.parse([...puts.values()][0] as string);
    expect(snapshot).toMatchObject({
      v: 1,
      readme: "# Hello\n",
      readmeTruncated: false,
      commits: [
        { sha: "c".repeat(40), message: "Second", author: "A <a@x.com>", timestamp: 20 },
        { sha: "d".repeat(40), message: "First", author: "A <a@x.com>", timestamp: 10 },
      ],
    });
    expect([...snapshot.files].sort()).toEqual(["README.md", "src/a.ts"]);
  });

  it("truncates a README over 100 KB, as the clone path does", async () => {
    const { artifacts } = binding("x".repeat(150 * 1024));
    const { puts, store } = kv();
    await writeSnapshotFromRepo(store, artifacts, project, logger);
    const snapshot = JSON.parse([...puts.values()][0] as string);
    expect(snapshot.readme).toHaveLength(100 * 1024);
    expect(snapshot.readmeTruncated).toBe(true);
  });

  it("falls back to the clone, not an empty snapshot, when the native view has no file list", async () => {
    vi.resetModules();
    vi.doMock("../src/storage/artifacts-reads", () => ({
      readRepoViewNative: async () => ({
        success: true,
        data: { headSha: "c".repeat(40), files: null, commits: [], readme: null, complete: false },
      }),
    }));
    const fresh = await import("../src/storage/repo-snapshot");
    const { store, puts } = kv();
    const result = await fresh.writeSnapshotFromRepo(store, binding("").artifacts, project, logger);
    vi.doUnmock("../src/storage/artifacts-reads");
    expect(result).toBeNull();
    expect(mockClone).toHaveBeenCalledTimes(1);
    expect(puts.size).toBe(0);
  });

  it("does not clone, and leaves the snapshot alone, for a tree too large to list (SI-349)", async () => {
    vi.resetModules();
    vi.doMock("../src/storage/artifacts-reads", () => ({
      TREE_TOO_LARGE: "ARTIFACTS_TREE_TOO_LARGE",
      readRepoViewNative: async () => ({
        success: false,
        error: Object.assign(new Error("too large"), { code: "ARTIFACTS_TREE_TOO_LARGE" }),
      }),
    }));
    const fresh = await import("../src/storage/repo-snapshot");
    const { store, puts } = kv();
    const result = await fresh.writeSnapshotFromRepo(store, binding("").artifacts, project, logger);
    vi.doUnmock("../src/storage/artifacts-reads");
    expect(result).toBeNull();
    expect(mockClone).not.toHaveBeenCalled();
    expect(mockToken).not.toHaveBeenCalled();
    expect(puts.size).toBe(0);
  });

  it("falls back to the clone when the native read fails", async () => {
    const { artifacts } = binding("# Hello\n", { failLog: true });
    const { store } = kv();
    const result = await writeSnapshotFromRepo(store, artifacts, project, logger);
    expect(result).toBeNull();
    expect(mockClone).toHaveBeenCalledTimes(1);
    expect(mockClone.mock.calls[0]?.[3]).toEqual({ ref: "trunk" });
  });

  it("never clones, and leaves the snapshot alone, with cloneFallback false (SI-43)", async () => {
    const { artifacts } = binding("# Hello\n", { failLog: true });
    const { store, puts } = kv();
    const result = await writeSnapshotFromRepo(store, artifacts, project, logger, {
      cloneFallback: false,
    });
    expect(result).toBeNull();
    expect(mockClone).not.toHaveBeenCalled();
    expect(puts.size).toBe(0);
  });
});
