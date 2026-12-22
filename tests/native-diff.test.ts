/**
 * The change diff from the Artifacts binding's native reads, against the clone
 * path it replaces.
 *
 * Every repository here is a real isomorphic-git repository in memory. The
 * binding is a fake that answers `log`, `readCommit`, `readTree` and
 * `readBlob` from that repository's objects; the clone path gets the same
 * repository written into its clone. The two are then asked for the same diff
 * and must answer the same, field for field and byte for byte.
 */
import git from "isomorphic-git";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDiffBetweenRepos, type NodeFS } from "../src/storage/git-ops";
import { MemoryFS } from "../src/storage/memory-fs";
import {
  compareTrees,
  DiffReadBudget,
  getDiffBetweenReposNative,
  getDiffBetweenReposPreferNative,
  MAX_DIFF_BLOB_READS,
  NATIVE_DIFF_UNAVAILABLE,
  pendingDiffBuilds,
} from "../src/storage/native-diff";
import type {
  ArtifactsCommitMetadata,
  ArtifactsNamespace,
  ArtifactsRepo,
  ArtifactsTreeEntry,
} from "../src/types";
import type { Logger } from "../src/utils/logger";

vi.mock("isomorphic-git", async (importActual) => {
  const actual = await importActual<typeof import("isomorphic-git")>();
  return { ...actual, default: { ...actual.default, clone: vi.fn(), fetch: vi.fn() } };
});

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
} as unknown as Logger;

const remoteOf = (name: string) =>
  `https://acct.artifacts.cloudflare.net/git/stratum-test/${name}.git`;
const BASE = remoteOf("project");
const WORKSPACE = remoteOf("workspace");

// ---------------------------------------------------------------------------
// Building repositories

type FileSpec = string | Uint8Array | { content: string | Uint8Array; mode: string };
/** A tree as a nested object: a string or bytes is a file, an object a directory. */
type TreeSpec = { [name: string]: FileSpec | TreeSpec | { gitlink: string } };

/** One commit: its tree, its parents (by label), its message. */
interface CommitSpec {
  label: string;
  tree: TreeSpec;
  parents: string[];
}

function isFile(value: unknown): value is FileSpec {
  return (
    typeof value === "string" ||
    value instanceof Uint8Array ||
    (typeof value === "object" && value !== null && "mode" in value && "content" in value)
  );
}

async function writeTree(fs: NodeFS, spec: TreeSpec): Promise<string> {
  const entries: { mode: string; path: string; oid: string; type: "blob" | "tree" | "commit" }[] =
    [];
  for (const [name, value] of Object.entries(spec)) {
    if (typeof value === "object" && value !== null && "gitlink" in value) {
      entries.push({ mode: "160000", path: name, oid: value.gitlink as string, type: "commit" });
    } else if (isFile(value)) {
      const { content, mode } =
        typeof value === "string" || value instanceof Uint8Array
          ? { content: value, mode: "100644" }
          : value;
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
      const oid = await git.writeBlob({ fs, dir: "/", blob: bytes });
      entries.push({ mode, path: name, oid, type: "blob" });
    } else {
      const oid = await writeTree(fs, value as TreeSpec);
      entries.push({ mode: "040000", path: name, oid, type: "tree" });
    }
  }
  return git.writeTree({ fs, dir: "/", tree: entries });
}

/** Write a history into `fs`; returns each commit's oid by label. Deterministic. */
async function writeHistory(
  fs: NodeFS,
  commits: CommitSpec[],
  branch: string,
): Promise<Map<string, string>> {
  await git.init({ fs, dir: "/", defaultBranch: branch });
  const oids = new Map<string, string>();
  let t = 1_700_000_000;
  for (const commit of commits) {
    const tree = await writeTree(fs, commit.tree);
    const who = { name: "Ada", email: "ada@test", timestamp: t++, timezoneOffset: 0 };
    const oid = await git.writeCommit({
      fs,
      dir: "/",
      commit: {
        tree,
        parent: commit.parents.map((label) => oids.get(label) as string),
        author: who,
        committer: who,
        message: `${commit.label}\n\nBody of ${commit.label}.\n`,
      },
    });
    oids.set(commit.label, oid);
  }
  const tip = commits[commits.length - 1] as CommitSpec;
  await git.writeRef({
    fs,
    dir: "/",
    ref: `refs/heads/${branch}`,
    value: oids.get(tip.label) as string,
    force: true,
  });
  return oids;
}

// ---------------------------------------------------------------------------
// The fake binding

const typeOf = (mode: string): ArtifactsTreeEntry["type"] => {
  if (mode === "040000" || mode === "40000") return "tree";
  if (mode === "160000") return "gitlink";
  if (mode === "120000") return "symlink";
  if (mode === "100755") return "exec";
  return "blob";
};

type Calls = { log: number; readCommit: number; readTree: number; readBlob: number };

function fakeRepo(fs: NodeFS, remote: string, calls: Calls, failOn?: keyof Calls): ArtifactsRepo {
  const readCommit = async (hash: string): Promise<ArtifactsCommitMetadata | null> => {
    try {
      const { commit } = await git.readCommit({ fs, dir: "/", oid: hash });
      return {
        hash,
        treeHash: commit.tree,
        message: commit.message.replace(/\n$/, ""),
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
  const fail = (method: keyof Calls) => {
    calls[method]++;
    if (failOn === method) throw new Error(`${method} is not supported`);
  };
  return {
    name: remote,
    remote,
    info: async () => ({ name: remote, remote, defaultBranch: "main" }),
    log: async ({ ref = "main", limit = 50 } = {}) => {
      fail("log");
      let oid: string;
      try {
        oid = await git.resolveRef({ fs, dir: "/", ref });
      } catch {
        return [];
      }
      const out: ArtifactsCommitMetadata[] = [];
      for (let next: string | undefined = oid; next && out.length < limit; ) {
        const commit = await readCommit(next);
        if (!commit) break;
        out.push(commit);
        next = commit.parents[0];
      }
      return out;
    },
    readCommit: async (hash) => {
      fail("readCommit");
      return readCommit(hash);
    },
    readTree: async (hash) => {
      fail("readTree");
      try {
        const { tree } = await git.readTree({ fs, dir: "/", oid: hash });
        return tree.map((entry) => ({
          name: entry.path,
          mode: entry.mode === "040000" ? "40000" : entry.mode,
          hash: entry.oid,
          type: typeOf(entry.mode),
        }));
      } catch {
        return null;
      }
    },
    readBlob: async (hash) => {
      fail("readBlob");
      try {
        const { blob } = await git.readBlob({ fs, dir: "/", oid: hash });
        return new Blob([blob]);
      } catch {
        return null;
      }
    },
    readFile: async () => null,
    createToken: async () => ({ plaintext: "t", expiresAt: 0 }),
    fork: async () => ({ name: "", remote: "", token: "" }),
  };
}

interface Scenario {
  branch?: string;
  base: CommitSpec[];
  workspace: CommitSpec[];
}

/** The two repositories as the binding sees them, and the clone path wired to them. */
async function setUp(scenario: Scenario, failOn?: keyof Calls) {
  const branch = scenario.branch ?? "main";
  const calls: Calls = { log: 0, readCommit: 0, readTree: 0, readBlob: 0 };
  const repos = new Map<string, ArtifactsRepo>();
  const oids = new Map<string, string>();
  for (const [remote, commits] of [
    [BASE, scenario.base],
    [WORKSPACE, scenario.workspace],
  ] as const) {
    const fs = new MemoryFS().toNodeFS();
    for (const [label, oid] of await writeHistory(fs, commits, branch)) oids.set(label, oid);
    const name = remote
      .split("/")
      .pop()
      ?.replace(/\.git$/, "") as string;
    repos.set(name, fakeRepo(fs, remote, calls, failOn));
  }
  const artifacts = {
    get: async (name: string) => {
      const repo = repos.get(name);
      if (!repo) throw new Error(`no repo ${name}`);
      return repo;
    },
  } as unknown as ArtifactsNamespace;

  // The clone path: a "clone" writes the whole history into the clone's fs.
  vi.mocked(git.clone).mockImplementation(async (opts: unknown) => {
    const { fs, url } = opts as { fs: NodeFS; url: string };
    await writeHistory(fs, url === BASE ? scenario.base : scenario.workspace, branch);
  });
  vi.mocked(git.fetch).mockImplementation(async () => {
    throw new Error("the clone holds the whole history; nothing to fetch");
  });

  return { artifacts, calls, oids, branch };
}

async function bothWays(scenario: Scenario) {
  const { artifacts, calls, oids, branch } = await setUp(scenario);
  const native = await getDiffBetweenReposNative(artifacts, BASE, WORKSPACE, logger, branch);
  const cloned = await getDiffBetweenRepos(BASE, "b", WORKSPACE, "w", logger, branch);
  return { native, cloned, calls, oids };
}

beforeEach(() => {
  vi.mocked(git.clone).mockReset();
  vi.mocked(git.fetch).mockReset();
});

// ---------------------------------------------------------------------------
// Fixtures

const lines = (n: number, tag: string) =>
  Array.from({ length: n }, (_, i) => `${tag} line ${i}`).join("\n");

const project: TreeSpec = {
  "README.md": "# Project\n",
  src: {
    "index.ts": `${lines(40, "index")}\n`,
    lib: { "a.ts": "export const a = 1;\n", "b.ts": "export const b = 2;\n" },
    "untouched.ts": "unchanged\n",
  },
  docs: { "guide.md": "Guide\n" },
  "run.sh": { content: "#!/bin/sh\necho hi\n", mode: "100755" },
  "link.txt": { content: "README.md", mode: "120000" },
};

/** A linear run of commits, each with its own tree. */
function linear(prefix: string, trees: TreeSpec[], onto: string[] = []): CommitSpec[] {
  let parents = onto;
  return trees.map((tree, i) => {
    const commit = { label: `${prefix}${i}`, tree, parents };
    parents = [commit.label];
    return commit;
  });
}

const fork = linear("p", [{ "README.md": "# Project\n" }, project]);

describe("native change diff matches the clone path", () => {
  const scenarios: [string, Scenario][] = [
    [
      "edits, additions and deletions in nested directories",
      {
        base: fork,
        workspace: [
          ...fork,
          {
            label: "w0",
            parents: ["p1"],
            tree: {
              ...project,
              src: {
                ...(project.src as TreeSpec),
                "index.ts": `${lines(40, "index").replace("index line 20", "changed")}\nend\n`,
                lib: { "a.ts": "export const a = 10;\n", "c.ts": "new\n" },
              },
              docs: {},
              "new-top.md": "fresh\n",
            },
          },
        ],
      },
    ],
    [
      "a workspace behind its project, diffed against where it forked",
      {
        base: [
          ...fork,
          {
            label: "p2",
            parents: ["p1"],
            tree: { ...project, "landed.txt": "landed later\n" },
          },
          {
            label: "p3",
            parents: ["p2"],
            tree: { ...project, "landed.txt": "landed later\n", "README.md": "# New\n" },
          },
        ],
        workspace: [
          ...fork,
          { label: "w0", parents: ["p1"], tree: { ...project, "mine.txt": "mine\n" } },
          {
            label: "w1",
            parents: ["w0"],
            tree: { ...project, "mine.txt": "mine, again\n" },
          },
        ],
      },
    ],
    [
      "mode changes, a new executable and a symlink retargeted",
      {
        base: fork,
        workspace: [
          ...fork,
          {
            label: "w0",
            parents: ["p1"],
            tree: {
              ...project,
              "README.md": { content: "# Project\n", mode: "100755" },
              "tool.sh": { content: "#!/bin/sh\n", mode: "100755" },
              "link.txt": { content: "docs/guide.md", mode: "120000" },
            },
          },
        ],
      },
    ],
    [
      "a file that becomes a directory and a directory that becomes a file",
      {
        base: fork,
        workspace: [
          ...fork,
          {
            label: "w0",
            parents: ["p1"],
            tree: {
              ...project,
              "README.md": { "index.md": "now a directory\n" },
              docs: "now a file\n",
            },
          },
        ],
      },
    ],
    [
      "a binary file changed",
      {
        base: [
          ...fork,
          {
            label: "p2",
            parents: ["p1"],
            tree: { ...project, "logo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]) },
          },
        ],
        workspace: [
          ...fork,
          {
            label: "p2",
            parents: ["p1"],
            tree: { ...project, "logo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]) },
          },
          {
            label: "w0",
            parents: ["p2"],
            tree: { ...project, "logo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9, 0xff]) },
          },
        ],
      },
    ],
    [
      "the project merged into the workspace along the way",
      {
        base: [
          ...fork,
          { label: "p2", parents: ["p1"], tree: { ...project, "landed.txt": "landed\n" } },
        ],
        workspace: [
          ...fork,
          { label: "w0", parents: ["p1"], tree: { ...project, "mine.txt": "mine\n" } },
          { label: "p2", parents: ["p1"], tree: { ...project, "landed.txt": "landed\n" } },
          {
            label: "w1",
            parents: ["w0", "p2"],
            tree: { ...project, "landed.txt": "landed\n", "mine.txt": "mine\n" },
          },
        ],
      },
    ],
    [
      "histories that share nothing",
      {
        base: fork,
        workspace: linear("u", [{ "other.txt": "unrelated\n" }]),
      },
    ],
    [
      "a workspace further ahead than the first history window",
      {
        base: fork,
        workspace: [
          ...fork,
          ...linear(
            "w",
            Array.from({ length: 20 }, (_, i) => ({ ...project, "step.txt": `step ${i}\n` })),
            ["p1"],
          ),
        ],
      },
    ],
    [
      "an imported project on a branch other than main",
      {
        branch: "trunk",
        base: fork,
        workspace: [
          ...fork,
          { label: "w0", parents: ["p1"], tree: { ...project, "README.md": "# Trunk\n" } },
        ],
      },
    ],
  ];

  it.each(scenarios)("%s", async (_name, scenario) => {
    const { native, cloned } = await bothWays(scenario);
    expect(cloned.success).toBe(true);
    expect(native).toEqual(cloned);
  });

  it("a large diff: hundreds of files across many directories", async () => {
    const big = (tag: string): TreeSpec =>
      Object.fromEntries(
        Array.from({ length: 30 }, (_, d) => [
          `pkg${d}`,
          Object.fromEntries(
            Array.from({ length: 12 }, (_, f) => [
              `file${f}.ts`,
              `${lines(60, `${tag}${d}.${f}`)}\n`,
            ]),
          ),
        ]),
      );
    const baseTree = { ...project, packages: big("old") };
    const workspaceTree = { ...project, packages: { ...big("new"), pkg0: {} } };
    const history = linear("p", [{ "README.md": "# Project\n" }, baseTree]);
    const { native, cloned, calls } = await bothWays({
      base: history,
      workspace: [...history, { label: "w0", parents: ["p1"], tree: workspaceTree }],
    });
    expect(cloned.success).toBe(true);
    expect(native).toEqual(cloned);
    expect(native.success && native.data.diff.length).toBeGreaterThan(500_000);
    // Only the changed directories were read: the root, `packages`, and the 30
    // package directories on each side (one of them emptied), never `src` or `docs`.
    expect(calls.readTree).toBeLessThanOrEqual(2 + 2 + 30 + 30);
    // Builds the same 360-file diff twice (native and cloned). Under coverage on
    // CI that takes over vitest's 5 s default, so it gets more headroom.
  }, 30_000);

  it("reads only the directories on changed paths", async () => {
    const { native, calls } = await bothWays({
      base: fork,
      workspace: [
        ...fork,
        {
          label: "w0",
          parents: ["p1"],
          tree: { ...project, docs: { "guide.md": "Guide, edited\n" } },
        },
      ],
    });
    expect(native.success && native.data.diff).toContain("+Guide, edited");
    // Root and docs on each side; src and its subtrees are equal by id.
    expect(calls.readTree).toBe(4);
    expect(calls.readBlob).toBe(2);
  });
});

describe("native change diff refuses what the clone path refuses", () => {
  it("rejects a submodule the workspace adds, without cloning", async () => {
    const { artifacts } = await setUp({
      base: fork,
      workspace: [
        ...fork,
        {
          label: "w0",
          parents: ["p1"],
          tree: { ...project, vendor: { lib: { gitlink: "a".repeat(40) } } },
        },
      ],
    });
    const result = await getDiffBetweenReposPreferNative(
      artifacts,
      BASE,
      "b",
      WORKSPACE,
      "w",
      logger,
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("SUBMODULES_UNSUPPORTED");
      expect(result.error.message).toContain("vendor/lib");
    }
    expect(git.clone).not.toHaveBeenCalled();
  });

  it("rejects a .gitmodules at the workspace's root, without cloning", async () => {
    const { artifacts } = await setUp({
      base: fork,
      workspace: [
        ...fork,
        { label: "w0", parents: ["p1"], tree: { ...project, ".gitmodules": "[submodule]\n" } },
      ],
    });
    const result = await getDiffBetweenReposPreferNative(
      artifacts,
      BASE,
      "b",
      WORKSPACE,
      "w",
      logger,
    );
    expect(!result.success && result.error.code).toBe("SUBMODULES_UNSUPPORTED");
    expect(git.clone).not.toHaveBeenCalled();
  });
});

describe("falling back to the clone path", () => {
  const scenario: Scenario = {
    base: fork,
    workspace: [
      ...fork,
      { label: "w0", parents: ["p1"], tree: { ...project, "mine.txt": "mine\n" } },
    ],
  };

  it("serves the diff natively when it can, with no clone", async () => {
    const { artifacts } = await setUp(scenario);
    const result = await getDiffBetweenReposPreferNative(
      artifacts,
      BASE,
      "b",
      WORKSPACE,
      "w",
      logger,
    );
    expect(result.success && result.data.diff).toContain("+mine");
    expect(git.clone).not.toHaveBeenCalled();
  });

  it.each(["log", "readCommit", "readTree", "readBlob"] as const)(
    "clones when the binding's %s fails, and answers the same",
    async (method) => {
      const { artifacts } = await setUp(scenario, method);
      const native = await getDiffBetweenReposNative(artifacts, BASE, WORKSPACE, logger);
      // readCommit is only needed past the first-parent log, which this
      // history never leaves; every other method is.
      if (method !== "readCommit") {
        expect(!native.success && native.error.code).toBe(NATIVE_DIFF_UNAVAILABLE);
      }
      const result = await getDiffBetweenReposPreferNative(
        artifacts,
        BASE,
        "b",
        WORKSPACE,
        "w",
        logger,
      );
      const cloned = await getDiffBetweenRepos(BASE, "b", WORKSPACE, "w", logger);
      expect(result).toEqual(cloned);
      expect(result.success && result.data.diff).toContain("+mine");
    },
  );

  it("clones without reading any blob when the diff needs more reads than the budget (SI-49)", async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i <= MAX_DIFF_BLOB_READS; i++) many[`f${i}.txt`] = `${i}\n`;
    const { artifacts, calls } = await setUp({
      base: fork,
      workspace: [...fork, { label: "w0", parents: ["p1"], tree: { ...project, ...many } }],
    });
    const native = await getDiffBetweenReposNative(artifacts, BASE, WORKSPACE, logger);
    expect(!native.success && native.error.code).toBe(NATIVE_DIFF_UNAVAILABLE);
    expect(calls.readBlob).toBe(0);
  });

  it("clones when the branch has no commits in the binding", async () => {
    const { artifacts } = await setUp({ ...scenario, branch: "trunk" });
    const native = await getDiffBetweenReposNative(artifacts, BASE, WORKSPACE, logger, "main");
    expect(!native.success && native.error.code).toBe(NATIVE_DIFF_UNAVAILABLE);
  });

  it("clones when there is no binding", async () => {
    await setUp(scenario);
    const result = await getDiffBetweenReposPreferNative(
      undefined,
      BASE,
      "b",
      WORKSPACE,
      "w",
      logger,
    );
    expect(result.success && result.data.diff).toContain("+mine");
    expect(git.clone).toHaveBeenCalledTimes(2);
  });

  it("builds one diff at a time per isolate, so two clone fallbacks never overlap", async () => {
    await setUp(scenario);
    const cloneImpl = vi.mocked(git.clone).getMockImplementation();
    let inFlight = 0;
    let maxInFlight = 0;
    vi.mocked(git.clone).mockImplementation(async (opts) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return await cloneImpl?.(opts);
      } finally {
        inFlight--;
      }
    });
    const first = getDiffBetweenReposPreferNative(undefined, BASE, "b", WORKSPACE, "w", logger);
    const second = getDiffBetweenReposPreferNative(undefined, BASE, "b", WORKSPACE, "w", logger);
    expect(pendingDiffBuilds()).toBe(2);
    const [a, b] = await Promise.all([first, second]);
    expect(a.success && a.data.diff).toContain("+mine");
    expect(b).toEqual(a);
    expect(git.clone).toHaveBeenCalledTimes(4);
    // Each build clones two repositories one after the other; a second build
    // in the same isolate waits rather than adding its clones on top.
    expect(maxInFlight).toBe(1);
    expect(pendingDiffBuilds()).toBe(0);
  });

  it("does not let a failed diff build hold up the next one", async () => {
    await setUp(scenario);
    const cloneImpl = vi.mocked(git.clone).getMockImplementation();
    vi.mocked(git.clone).mockImplementationOnce(async () => {
      throw new Error("clone failed");
    });
    const first = getDiffBetweenReposPreferNative(undefined, BASE, "b", WORKSPACE, "w", logger);
    vi.mocked(git.clone).mockImplementation(async (opts) => cloneImpl?.(opts));
    const second = getDiffBetweenReposPreferNative(undefined, BASE, "b", WORKSPACE, "w", logger);
    const [a, b] = await Promise.all([first, second]);
    expect(a.success).toBe(false);
    expect(b.success && b.data.diff).toContain("+mine");
    expect(pendingDiffBuilds()).toBe(0);
  });

  it("gives up natively past its read budget", async () => {
    const { artifacts } = await setUp(scenario);
    const workspaceRepo = await artifacts.get("workspace");
    const baseRepo = await artifacts.get("project");
    const [workspaceTip] = await workspaceRepo.log({ limit: 1 });
    const [baseTip] = await baseRepo.log({ limit: 1 });
    await expect(
      compareTrees(
        workspaceRepo,
        baseRepo,
        workspaceTip?.treeHash as string,
        baseTip?.treeHash as string,
        new DiffReadBudget(1, "tree"),
      ),
    ).rejects.toThrow("more than 1 tree reads");
  });
});
