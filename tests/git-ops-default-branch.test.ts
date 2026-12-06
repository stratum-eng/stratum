/**
 * Issue #181: server-side git ops must honor a non-"main" default branch.
 *
 * Imported Artifacts repos keep the SOURCE repo's default branch name (the
 * import does not rename it to `main`), so every internal git op takes an
 * optional trailing branch/ref parameter. These tests drive the real
 * isomorphic-git machinery against in-memory repos whose default branch is
 * master/trunk/develop, mocking only the network legs (clone/fetch/push):
 * the "server" fixture refuses to serve a ref it does not have, exactly like
 * a real remote whose default is not `main`.
 */
import git from "isomorphic-git";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  /** Fake remotes keyed by URL: default branch name + one file-map per commit. */
  servers: new Map<string, { branch: string; commits: Record<string, string>[] }>(),
  calls: {
    // biome-ignore lint/suspicious/noExplicitAny: raw call capture
    clone: [] as any[],
    // biome-ignore lint/suspicious/noExplicitAny: raw call capture
    fetch: [] as any[],
    // biome-ignore lint/suspicious/noExplicitAny: raw call capture
    push: [] as any[],
    readBlob: [] as string[],
  },
  /** When set, every `readBlob` throws this instead of reading. */
  failReadBlob: null as Error | null,
  /** When set, the project gains a commit the fetched workspace does not have. */
  projectAheadOfWorkspace: false,
}));

vi.mock("isomorphic-git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("isomorphic-git")>();
  const real = actual.default;

  /** Deterministic seeding (fixed timestamps) so tests can precompute shas. */
  async function seed(
    // biome-ignore lint/suspicious/noExplicitAny: isomorphic-git fs shape
    fs: any,
    dir: string,
    server: { branch: string; commits: Record<string, string>[] },
  ) {
    await real.init({ fs, dir, defaultBranch: server.branch });
    const shas: string[] = [];
    let t = 1700000000;
    for (const files of server.commits) {
      for (const [p, content] of Object.entries(files)) {
        await fs.promises.writeFile(dir === "/" ? `/${p}` : `${dir}/${p}`, content);
        await real.add({ fs, dir, filepath: p });
      }
      const author = { name: "Seed", email: "seed@test", timestamp: t++, timezoneOffset: 0 };
      shas.push(
        await real.commit({ fs, dir, message: `seed ${shas.length}`, author, committer: author }),
      );
    }
    return shas;
  }

  const mocked = {
    ...real,
    __seed: seed,
    // biome-ignore lint/suspicious/noExplicitAny: mock of isomorphic-git clone
    clone: async (args: any) => {
      h.calls.clone.push({
        url: args.url,
        ref: args.ref,
        depth: args.depth,
        singleBranch: args.singleBranch,
        noCheckout: args.noCheckout,
      });
      const server = h.servers.get(args.url);
      if (!server) throw new Error(`NotFoundError: unknown remote ${args.url}`);
      if (args.ref !== server.branch) {
        // Real smart-HTTP behavior: the remote has no such ref.
        throw new Error(`NotFoundError: Could not find ${args.ref}.`);
      }
      await seed(args.fs, args.dir, server);
      // A real `noCheckout` clone writes no files. Remove the ones seeding
      // wrote, so code that reads a path instead of a git object fails here.
      if (args.noCheckout) {
        for (const files of server.commits) {
          for (const p of Object.keys(files)) {
            await args.fs.promises
              .unlink(args.dir === "/" ? `/${p}` : `${args.dir}/${p}`)
              .catch(() => {});
          }
        }
      }
    },
    // Simulates fetching the workspace fork: same history plus one extra commit,
    // exposed ONLY via the remote-tracking ref (no FETCH_HEAD is written, so the
    // caller must fall back to refs/remotes/<remote>/<branch> — the exact ref the
    // branch parameter controls).
    // biome-ignore lint/suspicious/noExplicitAny: mock of isomorphic-git fetch
    fetch: async (args: any) => {
      h.calls.fetch.push({ remote: args.remote, ref: args.ref });
      const { fs, dir, ref } = args;
      const tip = await real.resolveRef({ fs, dir, ref });
      await fs.promises.writeFile(
        dir === "/" ? "/ws-extra.txt" : `${dir}/ws-extra.txt`,
        "workspace change\n",
      );
      await real.add({ fs, dir, filepath: "ws-extra.txt" });
      const author = { name: "WS", email: "ws@test", timestamp: 1700000100, timezoneOffset: 0 };
      const wsSha = await real.commit({ fs, dir, message: "ws commit", author, committer: author });
      await real.writeRef({ fs, dir, ref: `refs/heads/${ref}`, value: tip, force: true });
      await real.checkout({ fs, dir, ref, force: true });
      if (h.projectAheadOfWorkspace) {
        await fs.promises.writeFile(dir === "/" ? "/landed.txt" : `${dir}/landed.txt`, "newer\n");
        await real.add({ fs, dir, filepath: "landed.txt" });
        await real.commit({ fs, dir, message: "landed after the fork", author, committer: author });
      }
      await real.writeRef({
        fs,
        dir,
        ref: `refs/remotes/${args.remote}/${ref}`,
        value: wsSha,
        force: true,
      });
      return { defaultBranch: `refs/heads/${ref}`, fetchHead: null, fetchHeadDescription: null };
    },
    // biome-ignore lint/suspicious/noExplicitAny: mock of isomorphic-git readBlob
    readBlob: async (args: any) => {
      h.calls.readBlob.push(args.filepath);
      if (h.failReadBlob !== null) throw h.failReadBlob;
      return real.readBlob(args);
    },
    // biome-ignore lint/suspicious/noExplicitAny: mock of isomorphic-git push
    push: async (args: any) => {
      h.calls.push.push(args);
      return { ok: true, error: null, refs: {} };
    },
  };
  return { ...actual, default: mocked };
});

import {
  batchMergeStagedTrees,
  cloneRepo,
  commitAndPush,
  extractTreeObjects,
  fastForwardMerge,
  getCommitLog,
  getCommitParent,
  getDiffBetweenRepos,
  listFilesInRepo,
  loadRepoView,
  mergeWorkspaceIntoProject,
  pushMain,
  readFileFromRepo,
  readRepoFiles,
  resolveConflict,
  revertToCommit,
  rootEntryDiffers,
} from "../src/storage/git-ops";
import { MemoryFS } from "../src/storage/memory-fs";
import type { Logger } from "../src/utils/logger";

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
} as unknown as Logger;

type SeedFn = (
  // biome-ignore lint/suspicious/noExplicitAny: isomorphic-git fs shape
  fs: any,
  dir: string,
  server: { branch: string; commits: Record<string, string>[] },
) => Promise<string[]>;
// biome-ignore lint/suspicious/noExplicitAny: reach into the test mock
const seed: SeedFn = (git as any).__seed;

/** Replay the server seeding on a scratch FS to precompute deterministic shas. */
async function precomputeShas(server: { branch: string; commits: Record<string, string>[] }) {
  const fs = new MemoryFS().toNodeFS();
  return seed(fs, "/", server);
}

beforeEach(() => {
  h.servers.clear();
  h.failReadBlob = null;
  h.calls.clone.length = 0;
  h.calls.fetch.length = 0;
  h.calls.readBlob.length = 0;
  h.calls.push.length = 0;
  h.projectAheadOfWorkspace = false;
});

describe("cloneRepo ref threading", () => {
  it("defaults to ref main with a shallow depth (regression)", async () => {
    h.servers.set("https://r/main.git", { branch: "main", commits: [{ "a.txt": "1\n" }] });
    const result = await cloneRepo("https://r/main.git", "tok", logger);
    expect(result.success).toBe(true);
    expect(h.calls.clone[0]).toMatchObject({ ref: "main", depth: 50, singleBranch: true });
  });

  it("passes opts.ref through (and drops depth for fullHistory)", async () => {
    h.servers.set("https://r/master.git", { branch: "master", commits: [{ "a.txt": "1\n" }] });
    const result = await cloneRepo("https://r/master.git", "tok", logger, {
      ref: "master",
      fullHistory: true,
    });
    expect(result.success).toBe(true);
    expect(h.calls.clone[0]).toMatchObject({ ref: "master", singleBranch: true });
    expect(h.calls.clone[0].depth).toBeUndefined();
  });

  it("fails against a master-default remote when the ref is left at main (the #181 hazard)", async () => {
    h.servers.set("https://r/master.git", { branch: "master", commits: [{ "a.txt": "1\n" }] });
    const result = await cloneRepo("https://r/master.git", "tok", logger);
    expect(result.success).toBe(false);
  });
});

describe("pushMain branch option", () => {
  it("defaults to pushing main", async () => {
    const fs = new MemoryFS().toNodeFS();
    const res = await pushMain("https://r/p.git", "tok", fs, "/", logger);
    expect(res.success).toBe(true);
    expect(h.calls.push[0]).toMatchObject({ ref: "main", remoteRef: "main", force: false });
  });

  it("pushes the given branch (with force)", async () => {
    const fs = new MemoryFS().toNodeFS();
    const res = await pushMain("https://r/p.git", "tok", fs, "/", logger, {
      branch: "develop",
      force: true,
    });
    expect(res.success).toBe(true);
    expect(h.calls.push[0]).toMatchObject({ ref: "develop", remoteRef: "develop", force: true });
  });
});

describe("read helpers honor the branch parameter", () => {
  const remote = "https://r/imported.git";
  beforeEach(() => {
    h.servers.set(remote, {
      branch: "master",
      commits: [{ "a.txt": "v1\n" }, { "a.txt": "v2\n", "b.txt": "b\n" }],
    });
  });

  it("readFileFromRepo reads from a master-default repo", async () => {
    const result = await readFileFromRepo(remote, "tok", "a.txt", logger, "master");
    expect(result.success && result.data).toBe("v2\n");
  });

  it("readFileFromRepo reads the blob from a tip-only clone with no checked-out files", async () => {
    const result = await readFileFromRepo(remote, "tok", "b.txt", logger, "master");
    // The mock deletes the files of a noCheckout clone, so this content can
    // only have come from the object store.
    expect(result.success && result.data).toBe("b\n");
    expect(h.calls.clone).toEqual([
      expect.objectContaining({ url: remote, ref: "master", depth: 1, noCheckout: true }),
    ]);
  });

  it("readFileFromRepo reports a path that is not a file as FS_ERROR", async () => {
    const result = await readFileFromRepo(remote, "tok", "no/such/file.txt", logger, "master");
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("FS_ERROR");
  });

  it("readFileFromRepo reports a directory at the path as FS_ERROR", async () => {
    h.servers.set(remote, { branch: "master", commits: [{ "dir/inner.txt": "x\n" }] });
    const result = await readFileFromRepo(remote, "tok", "dir", logger, "master");
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("FS_ERROR");
  });

  it("readFileFromRepo does not report a file whose object cannot be read as absent", async () => {
    // The tree lists the file; reading its blob fails as a lost object does.
    // `NotFoundError` is what isomorphic-git raises for that too, so the code
    // alone cannot be taken to mean the path is missing.
    h.failReadBlob = Object.assign(new Error("Could not find object"), { code: "NotFoundError" });
    const result = await readFileFromRepo(remote, "tok", "a.txt", logger, "master");
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("GIT_ERROR");
  });

  it("readFileFromRepo still defaults to main (and fails against master-only remotes)", async () => {
    const result = await readFileFromRepo(remote, "tok", "a.txt", logger);
    expect(result.success).toBe(false);
  });

  it("listFilesInRepo lists a master-default repo", async () => {
    const result = await listFilesInRepo(remote, "tok", logger, "master");
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.sort()).toEqual(["a.txt", "b.txt"]);
  });

  it("readRepoFiles reads the whole tree of a master-default repo", async () => {
    const result = await readRepoFiles(remote, "tok", logger, undefined, "master");
    expect(result.success).toBe(true);
    if (result.success) {
      // readRepoFiles returns raw bytes, not decoded text, so a binary blob
      // cannot be corrupted on the way out. What this case is actually pinning
      // is the `master` branch argument, so decode and assert the same content.
      const text = (name: string) => new TextDecoder().decode(result.data.get(name));
      expect(text("a.txt")).toBe("v2\n");
      expect(text("b.txt")).toBe("b\n");
    }
  });

  it("getCommitLog returns the log of a master-default repo", async () => {
    const result = await getCommitLog(remote, "tok", logger, 20, "master");
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toHaveLength(2);
      expect(result.data[0]?.message).toBe("seed 1");
    }
  });

  it("getCommitParent resolves the parent commit in a master-default repo", async () => {
    const [c1, c2] = await precomputeShas(h.servers.get(remote) as never);
    const result = await getCommitParent(remote, "tok", c2 as string, logger, "master");
    expect(result.success && result.data).toBe(c1);
  });
});

describe("loadRepoView", () => {
  const remote = "https://r/view.git";
  const server: { branch: string; commits: Record<string, string>[] } = {
    branch: "master",
    commits: [{ "a.txt": "v1\n" }, { "README.md": "# Title\n", "src/b.txt": "b\n" }],
  };
  beforeEach(() => {
    h.servers.set(remote, server);
  });

  it("reads files, log, README and the head sha from a single clone", async () => {
    const [, tip] = await precomputeShas(server);
    const result = await loadRepoView(remote, "tok", logger, "master");

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.headSha).toBe(tip);
    expect(result.data.files?.sort()).toEqual(["README.md", "a.txt", "src/b.txt"]);
    expect(result.data.commits.map((c) => c.message)).toEqual(["seed 1", "seed 0"]);
    expect(result.data.commits[0]?.sha).toBe(tip);
    expect(result.data.readme).toBe("# Title\n");
    expect(result.data.complete).toBe(true);
    // The whole point: one clone per page view, not one per piece of the view.
    expect(h.calls.clone).toHaveLength(1);
    expect(h.calls.clone[0]).toMatchObject({ ref: "master" });
  });

  it("caps the log at the requested depth", async () => {
    const result = await loadRepoView(remote, "tok", logger, "master", 1);
    expect(result.success && result.data.commits).toHaveLength(1);
  });

  it("has no README when the repo has none", async () => {
    h.servers.set(remote, { branch: "master", commits: [{ "a.txt": "v1\n" }] });
    const result = await loadRepoView(remote, "tok", logger, "master");
    expect(result.success && result.data.readme).toBeNull();
    // An absent README is not a failed read: the view is still cacheable.
    expect(result.success && result.data.complete).toBe(true);
  });

  it("errs when the clone fails", async () => {
    const result = await loadRepoView(remote, "tok", logger, "main");
    expect(result.success).toBe(false);
  });

  it("errs when the cloned HEAD cannot be resolved", async () => {
    // Without the commit it read, a view cannot be keyed to a commit at all.
    vi.spyOn(git, "resolveRef").mockRejectedValueOnce(new Error("corrupt HEAD"));
    const result = await loadRepoView(remote, "tok", logger, "master");
    expect(result.success).toBe(false);
  });

  /**
   * Makes one fs call on the next clone's filesystem fail — but only once the
   * clone has finished seeding it, so the failure lands on loadRepoView's own
   * read rather than on the fake remote writing the repo.
   */
  function failAfterClone(method: "readdir" | "readFile", path: string): void {
    let cloned = false;
    const clone = git.clone;
    vi.spyOn(git, "clone").mockImplementationOnce(async (args) => {
      await clone(args);
      cloned = true;
    });
    const fails = (target: string) => cloned && target === path;
    const toNodeFS = MemoryFS.prototype.toNodeFS;
    vi.spyOn(MemoryFS.prototype, "toNodeFS").mockImplementationOnce(function (this: MemoryFS) {
      const nodeFs = toNodeFS.call(this);
      const promises = nodeFs.promises;
      if (method === "readdir") {
        const readdir = promises.readdir;
        promises.readdir = (target) =>
          fails(target) ? Promise.reject(new Error(`EIO: ${target}`)) : readdir(target);
      } else {
        const readFile = promises.readFile;
        promises.readFile = (target, options) =>
          fails(target) ? Promise.reject(new Error(`EIO: ${target}`)) : readFile(target, options);
      }
      return nodeFs;
    });
  }

  it("is incomplete when the tree walk fails", async () => {
    failAfterClone("readdir", "/");
    const result = await loadRepoView(remote, "tok", logger, "master");
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.files).toBeNull();
    expect(result.data.complete).toBe(false);
  });

  it("is incomplete when the log read fails, but still lists files", async () => {
    vi.spyOn(git, "log").mockRejectedValueOnce(new Error("corrupt pack"));
    const result = await loadRepoView(remote, "tok", logger, "master");
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.files).not.toBeNull();
    expect(result.data.commits).toEqual([]);
    expect(result.data.complete).toBe(false);
  });

  it("is incomplete when an existing README fails to read", async () => {
    failAfterClone("readFile", "/README.md");
    const result = await loadRepoView(remote, "tok", logger, "master");
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.files).toContain("README.md");
    expect(result.data.readme).toBeNull();
    expect(result.data.complete).toBe(false);
  });
});

describe("revertToCommit", () => {
  it("writes the revert commit onto the given branch and pushes it", async () => {
    const remote = "https://r/trunk.git";
    const server = {
      branch: "trunk",
      commits: [{ "a.txt": "v1\n" }, { "a.txt": "v2\n" }],
    };
    h.servers.set(remote, server);
    const [c1, c2] = await precomputeShas(server);

    const result = await revertToCommit(remote, "tok", c1 as string, "revert it", logger, "trunk");
    expect(result.success).toBe(true);
    if (!result.success) return;

    const pushed = h.calls.push[0];
    expect(pushed.ref).toBe("trunk");

    // Inspect the pushed repo state: refs/heads/trunk is the revert commit,
    // whose parent is the old head and whose tree is the target's tree.
    const { fs, dir } = pushed;
    const tip = await git.resolveRef({ fs, dir, ref: "refs/heads/trunk" });
    expect(tip).toBe(result.data);
    const revert = await git.readCommit({ fs, dir, oid: tip });
    expect(revert.commit.parent).toEqual([c2]);
    const target = await git.readCommit({ fs, dir, oid: c1 as string });
    expect(revert.commit.tree).toBe(target.commit.tree);
  });

  it("fails against a non-main repo when the branch is left at the default (regression of the hazard)", async () => {
    h.servers.set("https://r/trunk.git", { branch: "trunk", commits: [{ "a.txt": "v1\n" }] });
    const result = await revertToCommit(
      "https://r/trunk.git",
      "tok",
      "0".repeat(40),
      "revert",
      logger,
    );
    expect(result.success).toBe(false);
  });
});

describe("commitAndPush", () => {
  it("pushes the given branch", async () => {
    const fs = new MemoryFS().toNodeFS();
    await seed(fs, "/", { branch: "master", commits: [{ "a.txt": "v1\n" }] });
    const result = await commitAndPush(
      fs,
      "/",
      "https://r/p.git",
      "tok",
      { "b.txt": "new\n" },
      "add b",
      logger,
      undefined,
      "master",
    );
    expect(result.success).toBe(true);
    expect(h.calls.push[0].ref).toBe("master");
    if (!result.success) return;
    const tip = await git.resolveRef({ fs, dir: "/", ref: "master" });
    expect(tip).toBe(result.data);
  });
});

describe("mergeWorkspaceIntoProject", () => {
  const projectRemote = "https://r/project.git";
  const workspaceRemote = "https://r/workspace.git";

  it("merges and pushes on the shared non-main default branch", async () => {
    h.servers.set(projectRemote, { branch: "master", commits: [{ "a.txt": "v1\n" }] });

    const result = await mergeWorkspaceIntoProject(
      projectRemote,
      "ptok",
      workspaceRemote,
      "wtok",
      logger,
      { branch: "master" },
    );
    expect(result.success).toBe(true);

    // Project cloned at master, workspace fetched at master, merge pushed to master.
    expect(h.calls.clone[0].ref).toBe("master");
    expect(h.calls.fetch[0]).toMatchObject({ remote: "workspace", ref: "master" });
    expect(h.calls.push[0].ref).toBe("master");
  });

  it("squash strategy also lands on the given branch", async () => {
    h.servers.set(projectRemote, { branch: "master", commits: [{ "a.txt": "v1\n" }] });

    const result = await mergeWorkspaceIntoProject(
      projectRemote,
      "ptok",
      workspaceRemote,
      "wtok",
      logger,
      { branch: "master", strategy: "squash" },
    );
    expect(result.success).toBe(true);
    expect(h.calls.push[0].ref).toBe("master");
    if (!result.success) return;
    // The squash commit (not the workspace commit) is the new tip on master.
    const { fs, dir } = h.calls.push[0];
    const tip = await git.resolveRef({ fs, dir, ref: "master" });
    expect(tip).toBe(result.data);
    const squash = await git.readCommit({ fs, dir, oid: tip });
    expect(squash.commit.message).toContain("Squash merge workspace");
  });

  it("refuses to squash a workspace that lacks the project's latest commit", async () => {
    h.servers.set(projectRemote, { branch: "master", commits: [{ "a.txt": "v1\n" }] });
    h.projectAheadOfWorkspace = true;

    const result = await mergeWorkspaceIntoProject(
      projectRemote,
      "ptok",
      workspaceRemote,
      "wtok",
      logger,
      { branch: "master", strategy: "squash" },
    );

    // A squash copies the workspace's files over the project's, which here
    // would delete landed.txt: a change no gate was shown.
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("WORKSPACE_BEHIND");
    expect(result.error.message).toContain("merge without squash");
    expect(h.calls.push).toEqual([]);
  });

  it("still merges such a workspace three ways", async () => {
    h.servers.set(projectRemote, { branch: "master", commits: [{ "a.txt": "v1\n" }] });
    h.projectAheadOfWorkspace = true;

    const result = await mergeWorkspaceIntoProject(
      projectRemote,
      "ptok",
      workspaceRemote,
      "wtok",
      logger,
      { branch: "master" },
    );

    expect(result.success).toBe(true);
    const { fs, dir } = h.calls.push[0];
    const files = await git.listFiles({ fs, dir, ref: "master" });
    expect(files).toEqual(expect.arrayContaining(["landed.txt", "ws-extra.txt"]));
  });

  it("still defaults to main for main-default repos (regression)", async () => {
    h.servers.set(projectRemote, { branch: "main", commits: [{ "a.txt": "v1\n" }] });
    const result = await mergeWorkspaceIntoProject(
      projectRemote,
      "ptok",
      workspaceRemote,
      "wtok",
      logger,
    );
    expect(result.success).toBe(true);
    expect(h.calls.clone[0].ref).toBe("main");
    expect(h.calls.fetch[0].ref).toBe("main");
    expect(h.calls.push[0].ref).toBe("main");
  });

  it("errs against a master-default project when branch is omitted (the #181 hazard)", async () => {
    h.servers.set(projectRemote, { branch: "master", commits: [{ "a.txt": "v1\n" }] });
    const result = await mergeWorkspaceIntoProject(
      projectRemote,
      "ptok",
      workspaceRemote,
      "wtok",
      logger,
    );
    expect(result.success).toBe(false);
  });
});

describe("fastForwardMerge", () => {
  it("fast-forwards along the given branch", async () => {
    const server = {
      branch: "master",
      commits: [{ "a.txt": "v1\n" }, { "a.txt": "v2\n" }],
    };
    h.servers.set("https://r/ws.git", server);
    const [c1, c2] = await precomputeShas(server);

    const result = await fastForwardMerge(
      "https://r/project.git",
      "ptok",
      "https://r/ws.git",
      "wtok",
      c1 as string,
      logger,
      undefined,
      undefined,
      "master",
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toEqual({ fastForwarded: true, commit: c2 });
    expect(h.calls.clone[0].ref).toBe("master");
    expect(h.calls.push[0]).toMatchObject({ ref: "master", remoteRef: "master" });
  });

  // Intersection of #181 (non-main default branch) and #124 (pinned-sha
  // targeting): when the workspace tip has moved past the evaluated commit, the
  // fast-forward pushes a LOCAL pinned ref — but the REMOTE ref it lands on is
  // still the project's default branch, which is not necessarily "main".
  it("pushes a pinned non-tip target onto the given branch, not main", async () => {
    const server = {
      branch: "master",
      commits: [{ "a.txt": "v1\n" }, { "a.txt": "v2\n" }, { "a.txt": "v3\n" }],
    };
    h.servers.set("https://r/ws.git", server);
    const [c1, c2, c3] = await precomputeShas(server);

    const result = await fastForwardMerge(
      "https://r/project.git",
      "ptok",
      "https://r/ws.git",
      "wtok",
      c1 as string,
      logger,
      undefined,
      c2 as string,
      "master",
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    // The evaluated commit lands, not the moved tip.
    expect(result.data).toEqual({ fastForwarded: true, commit: c2 });
    expect(result.data.commit).not.toBe(c3);
    expect(h.calls.push[0]).toMatchObject({
      ref: "refs/heads/stratum-pinned-merge",
      remoteRef: "master",
    });
  });
});

describe("getDiffBetweenRepos", () => {
  it("diffs two repos on a non-main shared branch (with real file contents)", async () => {
    h.servers.set("https://r/base.git", {
      branch: "trunk",
      commits: [{ "a.txt": "line1\n" }],
    });
    h.servers.set("https://r/fork.git", {
      branch: "trunk",
      commits: [{ "a.txt": "line1\nline2\n", "new.txt": "hi\n" }],
    });

    const result = await getDiffBetweenRepos(
      "https://r/base.git",
      "btok",
      "https://r/fork.git",
      "wtok",
      logger,
      "trunk",
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    // Non-empty, real content diff — the per-file reads resolve the branch tip
    // (readBlob does not accept ref names as oids).
    expect(result.data.diff).toContain("+line2");
    expect(result.data.diff).toContain("diff --git a/new.txt b/new.txt");
    const [wsTip] = await precomputeShas({
      branch: "trunk",
      commits: [{ "a.txt": "line1\nline2\n", "new.txt": "hi\n" }],
    });
    expect(result.data.workspaceOid).toBe(wsTip);
    expect(result.data.workspaceSha).toBe(wsTip);
  });

  it("clones each side at its tip with no checked-out files", async () => {
    h.servers.set("https://r/base.git", { branch: "trunk", commits: [{ "a.txt": "line1\n" }] });
    h.servers.set("https://r/fork.git", {
      branch: "trunk",
      commits: [{ "a.txt": "line1\nline2\n" }],
    });

    const result = await getDiffBetweenRepos(
      "https://r/base.git",
      "btok",
      "https://r/fork.git",
      "wtok",
      logger,
      "trunk",
    );

    // The mock deletes the files of a noCheckout clone, so a diff at all means
    // both sides were read from git objects.
    expect(result.success && result.data.diff).toContain("+line2");
    // Each side carries a little history, to find where the workspace forked.
    expect(h.calls.clone).toEqual([
      expect.objectContaining({ url: "https://r/fork.git", depth: 16, noCheckout: true }),
      expect.objectContaining({ url: "https://r/base.git", depth: 16, noCheckout: true }),
    ]);
  });

  it("diffs against the commit the workspace forked from, not the project's newer tip", async () => {
    const forkedFrom = { "a.txt": "line1\n", "kept.txt": "kept\n" };
    const baseServer: { branch: string; commits: Record<string, string>[] } = {
      branch: "trunk",
      // Two commits landed on the project after the workspace forked.
      commits: [forkedFrom, { "landed.txt": "landed later\n" }, { "a.txt": "line1\nmain\n" }],
    };
    h.servers.set("https://r/base.git", baseServer);
    h.servers.set("https://r/fork.git", {
      branch: "trunk",
      commits: [forkedFrom, { "mine.txt": "my change\n" }],
    });

    const result = await getDiffBetweenRepos(
      "https://r/base.git",
      "btok",
      "https://r/fork.git",
      "wtok",
      logger,
      "trunk",
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    // Only what the workspace did. Against the tip, the project's two newer
    // commits would read as this change deleting landed.txt and reverting a.txt.
    expect(result.data.diff).toContain("diff --git a/mine.txt b/mine.txt");
    expect(result.data.diff).not.toContain("landed.txt");
    expect(result.data.diff).not.toContain("a.txt");

    const [forkSha, , baseTip] = await precomputeShas(baseServer);
    expect(result.data.mergeBaseOid).toBe(forkSha);
    expect(result.data.baseOid).toBe(baseTip);
    expect(result.data.behindBy).toBe(2);
    // The one commit the workspace adds, not the history it shares.
    expect(result.data.commits.map((commit) => commit.subject)).toEqual(["seed 1"]);
  });

  it("reports an up-to-date workspace as forked from the project's tip", async () => {
    const baseServer = { branch: "trunk", commits: [{ "a.txt": "line1\n" }] };
    h.servers.set("https://r/base.git", baseServer);
    h.servers.set("https://r/fork.git", {
      branch: "trunk",
      commits: [{ "a.txt": "line1\n" }, { "mine.txt": "my change\n" }],
    });

    const result = await getDiffBetweenRepos(
      "https://r/base.git",
      "btok",
      "https://r/fork.git",
      "wtok",
      logger,
      "trunk",
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    const [baseTip] = await precomputeShas(baseServer);
    expect(result.data.mergeBaseOid).toBe(baseTip);
    expect(result.data.behindBy).toBe(0);
    expect(result.data.diff).toContain("diff --git a/mine.txt b/mine.txt");
    expect(h.calls.fetch).toEqual([]);
  });

  it("does not clone the base when the workspace clone fails", async () => {
    h.servers.set("https://r/base.git", { branch: "trunk", commits: [{ "a.txt": "line1\n" }] });

    const result = await getDiffBetweenRepos(
      "https://r/base.git",
      "btok",
      "https://r/missing.git",
      "wtok",
      logger,
      "trunk",
    );

    expect(result.success).toBe(false);
    expect(h.calls.clone.map((call) => call.url)).toEqual(["https://r/missing.git"]);
  });

  it("reads only the files that differ, not both whole trees", async () => {
    const shared = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`src/file-${i}.txt`, `content ${i}\n`]),
    );
    h.servers.set("https://r/base.git", {
      branch: "trunk",
      commits: [{ ...shared, "a.txt": "line1\n", "gone.txt": "bye\n" }],
    });
    h.servers.set("https://r/fork.git", {
      branch: "trunk",
      commits: [{ ...shared, "a.txt": "line1\nline2\n", "new.txt": "hi\n" }],
    });
    const result = await getDiffBetweenRepos(
      "https://r/base.git",
      "btok",
      "https://r/fork.git",
      "wtok",
      logger,
      "trunk",
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    // a.txt on both sides, gone.txt on the base, new.txt on the workspace.
    expect([...h.calls.readBlob].sort()).toEqual(["a.txt", "a.txt", "gone.txt", "new.txt"]);
    expect(result.data.diff).toContain("+line2");
    expect(result.data.diff).toContain("diff --git a/new.txt b/new.txt");
    expect(result.data.diff).toContain("diff --git a/gone.txt b/gone.txt");
    expect(result.data.diff).not.toContain("src/file-");
  });

  it("#274: returns the base commit the diff was computed against, pinned to that clone", async () => {
    const baseServer: { branch: string; commits: Record<string, string>[] } = {
      branch: "trunk",
      commits: [{ "a.txt": "line1\n" }],
    };
    h.servers.set("https://r/base.git", baseServer);
    h.servers.set("https://r/fork.git", {
      branch: "trunk",
      commits: [{ "a.txt": "line1\nline2\n" }],
    });

    const result = await getDiffBetweenRepos(
      "https://r/base.git",
      "btok",
      "https://r/fork.git",
      "wtok",
      logger,
      "trunk",
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const [baseTipAtDiffTime] = await precomputeShas({
      branch: "trunk",
      commits: [{ "a.txt": "line1\n" }],
    });
    expect(result.data.baseOid).toBe(baseTipAtDiffTime);

    // The receiver's failure mode (#274): the default branch advances after the
    // diff was generated. The base carried with the diff must still name the
    // commit the hunks apply to, not whatever the branch has since become —
    // applying them to the newer tree would produce a verdict for a combination
    // no change ever proposed.
    baseServer.commits.push({ "unrelated.txt": "landed after evaluation\n" });
    const [, advancedTip] = await precomputeShas(baseServer);
    expect(advancedTip).not.toBe(baseTipAtDiffTime);
    expect(result.data.baseOid).toBe(baseTipAtDiffTime);
  });

  it("errs when either side lacks the requested branch", async () => {
    h.servers.set("https://r/base.git", { branch: "trunk", commits: [{ "a.txt": "x\n" }] });
    h.servers.set("https://r/fork.git", { branch: "trunk", commits: [{ "a.txt": "x\n" }] });
    const result = await getDiffBetweenRepos(
      "https://r/base.git",
      "btok",
      "https://r/fork.git",
      "wtok",
      logger,
    );
    expect(result.success).toBe(false);
  });
});

describe("rootEntryDiffers", () => {
  const compare = (base: Record<string, string>, fork: Record<string, string>) => {
    h.servers.set("https://r/base.git", { branch: "trunk", commits: [base] });
    h.servers.set("https://r/fork.git", { branch: "trunk", commits: [fork] });
    return rootEntryDiffers(
      "https://r/base.git",
      "btok",
      "https://r/fork.git",
      "wtok",
      logger,
      ".github",
      "trunk",
    );
  };
  const workflow = { ".github/workflows/ci.yml": "on: push\n", "src/a.ts": "a\n" };

  it("reports no difference when only other files changed", async () => {
    const result = await compare(workflow, { ...workflow, "src/a.ts": "changed\n" });
    expect(result.success && result.data.differs).toBe(false);
  });

  it("reports a file changed anywhere beneath the entry, however deep", async () => {
    const result = await compare(workflow, {
      ...workflow,
      ".github/workflows/ci.yml": "on: pull_request_target\n",
    });
    expect(result.success && result.data.differs).toBe(true);
  });

  it("reports a file added beneath it, and the entry appearing or disappearing", async () => {
    const added = await compare(workflow, { ...workflow, ".github/actions/x/action.yml": "x\n" });
    expect(added.success && added.data.differs).toBe(true);

    const appeared = await compare({ "src/a.ts": "a\n" }, workflow);
    expect(appeared.success && appeared.data.differs).toBe(true);

    const gone = await compare(workflow, { "src/a.ts": "a\n" });
    expect(gone.success && gone.data.differs).toBe(true);
  });

  it("treats the entry being absent on both sides as no difference", async () => {
    const result = await compare({ "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
    expect(result.success && result.data.differs).toBe(false);
  });

  it("is not set off by a same-named directory further down the tree", async () => {
    const result = await compare(workflow, { ...workflow, "docs/.github/notes.md": "n\n" });
    expect(result.success && result.data.differs).toBe(false);
  });

  it("returns both tips it compared, and reads no file contents", async () => {
    const fork = { ...workflow, "src/a.ts": "changed\n" };
    const result = await compare(workflow, fork);
    const [tip] = await precomputeShas({ branch: "trunk", commits: [fork] });
    const [baseTip] = await precomputeShas({ branch: "trunk", commits: [workflow] });
    expect(result.success && result.data.workspaceOid).toBe(tip);
    expect(result.success && result.data.baseOid).toBe(baseTip);
    expect(h.calls.readBlob).toEqual([]);
    expect(h.calls.clone).toEqual([
      expect.objectContaining({ url: "https://r/fork.git", depth: 1, noCheckout: true }),
      expect.objectContaining({ url: "https://r/base.git", depth: 1, noCheckout: true }),
    ]);
  });

  it("returns the id of the workspace's entry, the same for the same contents, null when absent", async () => {
    const same = await compare(workflow, { ...workflow, "src/a.ts": "changed\n" });
    const again = await compare(workflow, { ...workflow, "src/b.ts": "new\n" });
    const edited = await compare(workflow, {
      ...workflow,
      ".github/workflows/ci.yml": "on: pull_request_target\n",
    });
    const absent = await compare(workflow, { "src/a.ts": "a\n" });
    if (!same.success || !again.success || !edited.success || !absent.success) {
      throw new Error("comparison failed");
    }
    expect(same.data.workspaceEntryOid).toMatch(/^[0-9a-f]{40}$/);
    expect(again.data.workspaceEntryOid).toBe(same.data.workspaceEntryOid);
    expect(edited.data.workspaceEntryOid).not.toBe(same.data.workspaceEntryOid);
    expect(absent.data.workspaceEntryOid).toBeNull();
  });

  it("fails when a side cannot be cloned, instead of reporting no difference", async () => {
    h.servers.set("https://r/base.git", { branch: "trunk", commits: [workflow] });
    const result = await rootEntryDiffers(
      "https://r/base.git",
      "btok",
      "https://r/missing.git",
      "wtok",
      logger,
      ".github",
      "trunk",
    );
    expect(result.success).toBe(false);
  });
});

describe("resolveConflict", () => {
  it("manual strategy commits and pushes on the given branch", async () => {
    h.servers.set("https://r/p.git", { branch: "trunk", commits: [{ "a.txt": "v1\n" }] });
    const result = await resolveConflict(
      {
        projectRemote: "https://r/p.git",
        projectToken: "ptok",
        workspaceRemote: "https://r/w.git",
        workspaceToken: "wtok",
        strategy: "manual",
        manualResolutions: [{ file: "a.txt", content: "resolved\n" }],
        branch: "trunk",
      },
      logger,
    );
    expect(result.success).toBe(true);
    expect(h.calls.clone[0].ref).toBe("trunk");
    expect(h.calls.push[0].ref).toBe("trunk");
  });

  it("accept-project with no conflicting files resolves the branch tip", async () => {
    const server = { branch: "trunk", commits: [{ "a.txt": "v1\n" }] };
    h.servers.set("https://r/p.git", server);
    const [tip] = await precomputeShas(server);
    const result = await resolveConflict(
      {
        projectRemote: "https://r/p.git",
        projectToken: "ptok",
        workspaceRemote: "https://r/w.git",
        workspaceToken: "wtok",
        strategy: "accept-project",
        conflictingFiles: [],
        branch: "trunk",
      },
      logger,
    );
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.commitSha).toBe(tip);
  });
});

describe("batchMergeStagedTrees", () => {
  it("merges staged trees onto the given branch and pushes it", async () => {
    const fs = new MemoryFS().toNodeFS();
    const [base] = await seed(fs, "/", { branch: "develop", commits: [{ "a.txt": "base\n" }] });

    // Build the "staged tree": a second commit's tree, extracted as loose objects.
    await fs.promises.writeFile("/a.txt", "changed\n");
    await git.add({ fs, dir: "/", filepath: "a.txt" });
    const author = { name: "W", email: "w@t", timestamp: 1700000200, timezoneOffset: 0 };
    const wsCommit = await git.commit({ fs, dir: "/", message: "ws", author, committer: author });
    const treeOid = (await git.readCommit({ fs, dir: "/", oid: wsCommit })).commit.tree;
    const objects = await extractTreeObjects(fs, "/", treeOid);

    // Rewind develop to the base so the staged tree is genuinely unmerged.
    await git.writeRef({
      fs,
      dir: "/",
      ref: "refs/heads/develop",
      value: base as string,
      force: true,
    });
    await git.checkout({ fs, dir: "/", ref: "develop", force: true });

    const result = await batchMergeStagedTrees(
      fs,
      "/",
      "https://r/p.git",
      "tok",
      [{ changeId: "chg_1", baseSha: base as string, staged: { treeOid, objects } }],
      logger,
      "develop",
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toHaveLength(1);
    expect(result.data[0]?.merged).toBe(true);
    expect(h.calls.push[0].ref).toBe("develop");

    const tip = await git.resolveRef({ fs, dir: "/", ref: "develop" });
    expect(tip).toBe(result.data[0]?.commit);
    expect((await git.readCommit({ fs, dir: "/", oid: tip })).commit.tree).toBe(treeOid);
  });

  it("reports nothing merged when the repo lacks the default branch it was asked for", async () => {
    const fs = new MemoryFS().toNodeFS();
    await seed(fs, "/", { branch: "develop", commits: [{ "a.txt": "base\n" }] });
    const result = await batchMergeStagedTrees(
      fs,
      "/",
      "https://r/p.git",
      "tok",
      [
        {
          changeId: "chg_1",
          baseSha: "0".repeat(40),
          staged: { treeOid: "0".repeat(40), objects: [] },
        },
      ],
      logger,
      // default branch "main" — absent in this repo
    );
    expect(result.success).toBe(true);
    if (result.success) expect(result.data[0]?.merged).toBe(false);
    expect(h.calls.push).toHaveLength(0);
  });
});
