/**
 * Failure and refusal paths of the git operations module (SI-368).
 *
 * Nothing in isomorphic-git is mocked by default here: every repository is a
 * real git repository in memory, served over smart HTTP by
 * `helpers/fake-git-server.ts` behind a stubbed `fetch`. A test that needs one
 * git call to fail spies on that one call and restores it afterwards, so the
 * rest of the operation still runs against real objects.
 */
import git, { Errors as GitErrors } from "isomorphic-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  batchMergeStagedTrees,
  batchMergeWorkspaces,
  cloneRepo,
  commitAndPush,
  extractTreeObjects,
  initAndPush,
  loadStagedTree,
  MergeConflictError,
  mergeStagedCommits,
  mergeWorkspaceIntoProject,
  type NodeFS,
  pushBranchFastForward,
  pushWorkspaceBranch,
  STALE_STAGED_TREE_REASON,
  type StagedTreeItem,
  stageWorkspaceTree,
} from "../src/storage/git-ops";
import { placeLooseObject } from "../src/storage/object-loader";
import { commitFiles, copyRepository } from "./helpers/fake-artifacts-namespace";
import { BAD_TOKEN, FakeGitNetwork, quietLogger, TOKEN } from "./helpers/fake-git-network";
import { FakeGitRemote } from "./helpers/fake-git-server";
import { makeFakeR2 } from "./helpers/fake-r2";

let net: FakeGitNetwork;
const logger = quietLogger;
const urlOf = (name: string) => net.urlOf(name);
const repo = (name: string) => net.repo(name);
const forkOf = (from: FakeGitRemote, name: string) => net.forkOf(from, name);
const clone = (name: string) => net.clone(name);

beforeEach(() => {
  net = new FakeGitNetwork();
  vi.stubGlobal("fetch", vi.fn(net.fetch));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("cloneRepo failures", () => {
  it("reports a refused credential as a clone failure carrying the 401", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "init");

    const result = await cloneRepo(urlOf("project"), BAD_TOKEN, logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("EXTERNAL_SERVICE_ERROR");
    expect(result.error.message).toContain("Failed to clone repository");
    const cause = (result.error as { cause?: { code?: string; data?: { statusCode?: number } } })
      .cause;
    expect(cause?.code).toBe("HttpError");
    expect(cause?.data?.statusCode).toBe(401);
  });

  it("reports a repository that does not exist as a clone failure carrying the 404", async () => {
    const result = await cloneRepo(urlOf("missing"), TOKEN, logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    const cause = (result.error as { cause?: { data?: { statusCode?: number } } }).cause;
    expect(cause?.data?.statusCode).toBe(404);
  });

  it("reports a dropped connection as a clone failure", async () => {
    await repo("project");
    net.networkDown = true;

    const result = await cloneRepo(urlOf("project"), TOKEN, logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to clone repository");
    expect((result.error as { cause?: unknown }).cause).toBeInstanceOf(TypeError);
  });

  it("reports a remote answering 503 as a clone failure", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "init");
    project.down = 503;

    const result = await cloneRepo(urlOf("project"), TOKEN, logger);

    expect(result.success).toBe(false);
  });

  it("fails a clone of a branch the remote does not have", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "init");

    const result = await cloneRepo(urlOf("project"), TOKEN, logger, { ref: "develop" });

    expect(result.success).toBe(false);
  });
});

describe("initAndPush", () => {
  it("pushes the root commit to an empty repository", async () => {
    const project = await repo("project");

    const result = await initAndPush(
      urlOf("project"),
      TOKEN,
      { "README.md": "# hi" },
      "init",
      logger,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(await project.repo.tip()).toBe(result.data);
  });

  it("reports a refused credential with the push's own cause", async () => {
    const project = await repo("project");

    const result = await initAndPush(urlOf("project"), BAD_TOKEN, { "a.txt": "a" }, "init", logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toMatch(/Failed to push to remote: .*401/);
    expect(await project.repo.ref("refs/heads/main")).toBeUndefined();
  });

  it("reports a push the remote refuses (a hook) as a failure", async () => {
    const project = await repo("project");
    project.rejectWith = "pre-receive hook declined";

    const result = await initAndPush(urlOf("project"), TOKEN, { "a.txt": "a" }, "init", logger);

    expect(result.success).toBe(false);
    expect(await project.repo.ref("refs/heads/main")).toBeUndefined();
  });

  it("refuses to push over a repository that already has history", async () => {
    const project = await repo("project");
    const existing = await commitFiles(project, { "kept.txt": "kept" }, "existing");

    const result = await initAndPush(urlOf("project"), TOKEN, { "a.txt": "a" }, "init", logger);

    expect(result.success).toBe(false);
    expect(await project.repo.tip()).toBe(existing);
  });

  it("stops at a file whose path runs through another file", async () => {
    await repo("project");

    const result = await initAndPush(
      urlOf("project"),
      TOKEN,
      { a: "a file", "a/b.txt": "under a file" },
      "init",
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("ENOTDIR");
    expect(net.remotes.get("project")?.pushCount()).toBe(0);
  });

  it("reports a repository it could not initialize", async () => {
    vi.spyOn(git, "init").mockRejectedValueOnce(new Error("disk full"));

    const result = await initAndPush(urlOf("project"), TOKEN, { "a.txt": "a" }, "init", logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toBe("Git error: Failed to initialize repository: disk full");
  });

  it("reports a non-Error thrown while initializing", async () => {
    vi.spyOn(git, "init").mockRejectedValueOnce("plain string");

    const result = await initAndPush(urlOf("project"), TOKEN, { "a.txt": "a" }, "init", logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("plain string");
  });

  it("reports a file it could not stage", async () => {
    vi.spyOn(git, "add").mockRejectedValueOnce(new Error("index locked"));

    const result = await initAndPush(urlOf("project"), TOKEN, { "a.txt": "a" }, "init", logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to stage file: a.txt");
  });

  it("reports a commit it could not write", async () => {
    vi.spyOn(git, "commit").mockRejectedValueOnce(new Error("no author"));

    const result = await initAndPush(urlOf("project"), TOKEN, { "a.txt": "a" }, "init", logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to commit");
  });

  it("reports a push failure that is not an Error", async () => {
    await repo("project");
    vi.spyOn(git, "push").mockRejectedValueOnce("socket hang up");

    const result = await initAndPush(urlOf("project"), TOKEN, { "a.txt": "a" }, "init", logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to push to remote: socket hang up");
  });
});

describe("commitAndPush failures", () => {
  it("refuses to write over a directory with a file", async () => {
    const project = await repo("project");
    await commitFiles(project, { "src/a.ts": "a" }, "init");
    const { fs, dir } = await clone("project");

    const result = await commitAndPush(fs, dir, urlOf("project"), TOKEN, { src: "x" }, "m", logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("FS_ERROR");
    expect(project.pushCount()).toBe(0);
  });

  it("reports a file it could not stage", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "init");
    const { fs, dir } = await clone("project");
    vi.spyOn(git, "add").mockRejectedValueOnce(new Error("index locked"));

    const result = await commitAndPush(
      fs,
      dir,
      urlOf("project"),
      TOKEN,
      { "b.txt": "b" },
      "m",
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to stage file: b.txt");
  });

  it("reports a push the remote rejected as non-fast-forward", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "init");
    const { fs, dir } = await clone("project");
    // Someone else lands a commit after the clone was taken.
    await commitFiles(project, { "other.txt": "other" }, "elsewhere", 1_700_000_100);

    const result = await commitAndPush(
      fs,
      dir,
      urlOf("project"),
      TOKEN,
      { "b.txt": "b" },
      "m",
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    const cause = (result.error as { cause?: { code?: string; data?: { reason?: string } } }).cause;
    expect(cause?.code).toBe("PushRejectedError");
    expect(cause?.data?.reason).toBe("not-fast-forward");
  });
});

describe("pushBranchFastForward", () => {
  async function cloneWithLocalCommit(name: string) {
    const remote = await repo(name);
    await commitFiles(remote, { "a.txt": "a" }, "init");
    const local = await clone(name);
    await local.fs.promises.writeFile("/b.txt", "b");
    await git.add({ fs: local.fs, dir: local.dir, filepath: "b.txt" });
    await git.commit({
      fs: local.fs,
      dir: local.dir,
      message: "local",
      author: { name: "T", email: "t@example.com", timestamp: 1_700_000_500, timezoneOffset: 0 },
    });
    return { remote, ...local };
  }

  it("reports a ref the remote's hook refused as rejected, with the hook's reason", async () => {
    const { remote, fs, dir } = await cloneWithLocalCommit("project");
    const before = await remote.repo.tip();
    remote.rejectWith = "protected branch hook declined";

    const result = await pushBranchFastForward(
      urlOf("project"),
      TOKEN,
      fs,
      dir,
      "main",
      logger,
      10_000,
    );

    expect(result).toEqual({
      success: true,
      data: {
        status: "rejected",
        detail: expect.stringContaining("protected branch hook declined"),
      },
    });
    expect(await remote.repo.tip()).toBe(before);
  });

  it("reports a remote that moved past the local branch as rejected", async () => {
    const { remote, fs, dir } = await cloneWithLocalCommit("project");
    await commitFiles(remote, { "c.txt": "c" }, "moved", 1_700_000_900);

    const result = await pushBranchFastForward(
      urlOf("project"),
      TOKEN,
      fs,
      dir,
      "main",
      logger,
      10_000,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.status).toBe("rejected");
  });

  it("returns an error, not a rejection, when the remote cannot be reached", async () => {
    const { fs, dir } = await cloneWithLocalCommit("project");
    net.networkDown = true;

    const result = await pushBranchFastForward(
      urlOf("project"),
      TOKEN,
      fs,
      dir,
      "main",
      logger,
      10_000,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to push the branch");
  });

  it("returns PUSH_TIMEOUT when the push outlasts its budget", async () => {
    const { fs, dir } = await cloneWithLocalCommit("project");
    net.beforeRequest = () => new Promise(() => {});

    const result = await pushBranchFastForward(
      urlOf("project"),
      TOKEN,
      fs,
      dir,
      "main",
      logger,
      20,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("PUSH_TIMEOUT");
    expect(result.error.statusCode).toBe(504);
  });
});

describe("pushWorkspaceBranch", () => {
  it("pushes the branch as it stands in the clone", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "init");
    const { fs, dir } = await clone("project");
    await fs.promises.writeFile("/b.txt", "b");
    await git.add({ fs, dir, filepath: "b.txt" });
    const sha = await git.commit({
      fs,
      dir,
      message: "bundle",
      author: { name: "T", email: "t@example.com", timestamp: 1_700_000_500, timezoneOffset: 0 },
    });

    const result = await pushWorkspaceBranch(fs, dir, urlOf("project"), TOKEN, "main", logger);

    expect(result.success).toBe(true);
    expect(await project.repo.tip()).toBe(sha);
  });

  it("reports a refused push", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "init");
    const { fs, dir } = await clone("project");

    const result = await pushWorkspaceBranch(fs, dir, urlOf("project"), BAD_TOKEN, "main", logger);

    // Nothing to send is still a push: the advertisement is asked for first.
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to push to remote");
  });
});

describe("mergeWorkspaceIntoProject failures", () => {
  async function projectAndWorkspace() {
    const project = await repo("project");
    await commitFiles(project, { "shared.txt": "base\n" }, "base");
    const workspace = await forkOf(project, "workspace");
    return { project, workspace };
  }

  it("fails when the project cannot be cloned", async () => {
    await projectAndWorkspace();

    const result = await mergeWorkspaceIntoProject(
      urlOf("project"),
      BAD_TOKEN,
      urlOf("workspace"),
      TOKEN,
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to clone repository");
  });

  it("fails when the workspace cannot be fetched", async () => {
    await projectAndWorkspace();

    const result = await mergeWorkspaceIntoProject(
      urlOf("project"),
      TOKEN,
      urlOf("workspace"),
      BAD_TOKEN,
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to fetch workspace");
  });

  it("fails closed when the pinned workspace sha is not in the workspace", async () => {
    await projectAndWorkspace();

    const result = await mergeWorkspaceIntoProject(
      urlOf("project"),
      TOKEN,
      urlOf("workspace"),
      TOKEN,
      logger,
      { workspaceSha: "1".repeat(40) },
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("no longer present in the workspace");
  });

  it("refuses a workspace whose tip moved since evaluation", async () => {
    const { project } = await projectAndWorkspace();
    const evaluated = await project.repo.tip();
    await commitFiles(net.remotes.get("workspace") as FakeGitRemote, { "w.txt": "w" }, "later");

    const result = await mergeWorkspaceIntoProject(
      urlOf("project"),
      TOKEN,
      urlOf("workspace"),
      TOKEN,
      logger,
      { expectedWorkspaceSha: evaluated },
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("STALE_WORKSPACE");
    expect(result.error.statusCode).toBe(409);
  });

  it("refuses to squash a workspace that is behind the project", async () => {
    const { project, workspace } = await projectAndWorkspace();
    await commitFiles(project, { "p.txt": "project only" }, "project moved", 1_700_000_200);
    await commitFiles(workspace, { "w.txt": "workspace only" }, "workspace change", 1_700_000_300);
    const projectTip = await project.repo.tip();

    const result = await mergeWorkspaceIntoProject(
      urlOf("project"),
      TOKEN,
      urlOf("workspace"),
      TOKEN,
      logger,
      { strategy: "squash" },
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("WORKSPACE_BEHIND");
    expect(await project.repo.tip()).toBe(projectTip);
  });

  it("reports a content conflict with the conflicting paths and pushes nothing", async () => {
    const { project, workspace } = await projectAndWorkspace();
    await commitFiles(project, { "shared.txt": "project\n" }, "project edit", 1_700_000_200);
    await commitFiles(workspace, { "shared.txt": "workspace\n" }, "workspace edit", 1_700_000_300);
    const projectTip = await project.repo.tip();

    const result = await mergeWorkspaceIntoProject(
      urlOf("project"),
      TOKEN,
      urlOf("workspace"),
      TOKEN,
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(MergeConflictError);
    expect((result.error as MergeConflictError).conflictingFiles).toEqual(["shared.txt"]);
    expect(await project.repo.tip()).toBe(projectTip);
    expect(project.pushCount()).toBe(0);
  });

  it("reports a merge error that is not a conflict as an operational failure", async () => {
    await projectAndWorkspace();
    vi.spyOn(git, "merge").mockRejectedValueOnce(new Error("object store corrupt"));

    const result = await mergeWorkspaceIntoProject(
      urlOf("project"),
      TOKEN,
      urlOf("workspace"),
      TOKEN,
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).not.toBeInstanceOf(MergeConflictError);
    expect(result.error.message).toContain("Merge failed: object store corrupt");
  });

  it("reports a conflict shape git cannot list file by file without paths", async () => {
    await projectAndWorkspace();
    vi.spyOn(git, "merge").mockRejectedValueOnce(new GitErrors.MergeNotSupportedError());

    const result = await mergeWorkspaceIntoProject(
      urlOf("project"),
      TOKEN,
      urlOf("workspace"),
      TOKEN,
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(MergeConflictError);
    expect((result.error as MergeConflictError).conflictingFiles).toEqual([]);
  });

  it("reports a push the project refused after a clean merge", async () => {
    const { project, workspace } = await projectAndWorkspace();
    await commitFiles(project, { "p.txt": "p" }, "project change", 1_700_000_200);
    await commitFiles(workspace, { "w.txt": "w" }, "workspace change", 1_700_000_300);
    project.rejectWith = "pre-receive hook declined";

    const result = await mergeWorkspaceIntoProject(
      urlOf("project"),
      TOKEN,
      urlOf("workspace"),
      TOKEN,
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to push merge result");
  });

  it("answers an empty merge (nothing new in the workspace) with the unchanged tip", async () => {
    const { project } = await projectAndWorkspace();
    const tip = await project.repo.tip();

    const result = await mergeWorkspaceIntoProject(
      urlOf("project"),
      TOKEN,
      urlOf("workspace"),
      TOKEN,
      logger,
    );

    expect(result).toEqual({ success: true, data: tip });
    expect(await project.repo.tip()).toBe(tip);
  });

  it("reports a merge that returned no commit as a failure", async () => {
    await projectAndWorkspace();
    vi.spyOn(git, "merge").mockResolvedValueOnce({} as Awaited<ReturnType<typeof git.merge>>);

    const result = await mergeWorkspaceIntoProject(
      urlOf("project"),
      TOKEN,
      urlOf("workspace"),
      TOKEN,
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Merge produced no commit OID");
  });
});

describe("batchMergeWorkspaces", () => {
  it("lands distinct workspaces, records a conflicting one, and pushes once", async () => {
    const project = await repo("project");
    await commitFiles(project, { "shared.txt": "base\n" }, "base");
    const a = await forkOf(project, "ws-a");
    const b = await forkOf(project, "ws-b");
    await commitFiles(a, { "a.txt": "a" }, "a", 1_700_000_100);
    await commitFiles(b, { "shared.txt": "b\n" }, "b", 1_700_000_200);
    await commitFiles(project, { "shared.txt": "project\n" }, "project", 1_700_000_300);

    const result = await batchMergeWorkspaces(
      urlOf("project"),
      TOKEN,
      [
        { changeId: "chg_a", remote: urlOf("ws-a"), token: TOKEN },
        { changeId: "chg_b", remote: urlOf("ws-b"), token: TOKEN },
      ],
      logger,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.landed).toEqual(["chg_a"]);
    expect(result.data.conflicted).toEqual(["chg_b"]);
    expect(await project.repo.tip()).toBe(result.data.commit);
    expect(project.pushCount()).toBe(1);
  });

  it("fails when the project cannot be cloned", async () => {
    const result = await batchMergeWorkspaces(urlOf("missing"), TOKEN, [], logger);
    expect(result.success).toBe(false);
  });

  it("fails the whole batch when one workspace cannot be fetched", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "base");
    await forkOf(project, "ws-a");

    const result = await batchMergeWorkspaces(
      urlOf("project"),
      TOKEN,
      [
        { changeId: "chg_a", remote: urlOf("ws-a"), token: TOKEN },
        { changeId: "chg_gone", remote: urlOf("ws-gone"), token: TOKEN },
      ],
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Concurrent workspace fetch failed");
    expect(project.pushCount()).toBe(0);
  });

  it("fails when a workspace remote cannot be added", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "base");
    vi.spyOn(git, "addRemote").mockRejectedValueOnce(new Error("bad remote"));

    const result = await batchMergeWorkspaces(
      urlOf("project"),
      TOKEN,
      [{ changeId: "chg_a", remote: urlOf("ws-a"), token: TOKEN }],
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to add workspace remote");
  });

  it("counts a workspace whose fetched tip cannot be resolved as conflicted", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "base");
    const ws = await forkOf(project, "ws-a");
    await commitFiles(ws, { "b.txt": "b" }, "b", 1_700_000_100);
    const realResolve = git.resolveRef;
    vi.spyOn(git, "resolveRef").mockImplementation((args) =>
      args.ref === "refs/remotes/ws0/main"
        ? Promise.reject(new GitErrors.NotFoundError(args.ref))
        : realResolve(args),
    );

    const result = await batchMergeWorkspaces(
      urlOf("project"),
      TOKEN,
      [{ changeId: "chg_a", remote: urlOf("ws-a"), token: TOKEN }],
      logger,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.conflicted).toEqual(["chg_a"]);
  });

  it("reports a head it cannot resolve after merging", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "base");
    const realResolve = git.resolveRef;
    vi.spyOn(git, "resolveRef").mockImplementation((args) =>
      args.ref === "main"
        ? Promise.reject(new GitErrors.NotFoundError(args.ref))
        : realResolve(args),
    );

    const result = await batchMergeWorkspaces(urlOf("project"), TOKEN, [], logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to resolve head after merges");
  });

  it("reports a refused batch push", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "base");
    const ws = await forkOf(project, "ws-a");
    await commitFiles(ws, { "b.txt": "b" }, "b", 1_700_000_100);
    project.rejectWith = "hook declined";

    const result = await batchMergeWorkspaces(
      urlOf("project"),
      TOKEN,
      [{ changeId: "chg_a", remote: urlOf("ws-a"), token: TOKEN }],
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Batch push failed");
  });
});

describe("mergeStagedCommits", () => {
  /** A commit made in a workspace, whose objects the merge loads itself. */
  async function stagedCommit(project: FakeGitRemote, files: Record<string, string>, at: number) {
    const ws = new FakeGitRemote();
    await ws.init();
    await copyRepository(project, ws);
    const oid = await commitFiles(ws, files, `staged ${at}`, at);
    const objects: { oid: string; bytes: Uint8Array }[] = [];
    const { commit } = await git.readCommit({ fs: ws.repo.fs, dir: "/", oid });
    const wrapped = async (o: string) =>
      (await git.readObject({ fs: ws.repo.fs, dir: "/", oid: o, format: "wrapped" }))
        .object as Uint8Array;
    objects.push({ oid, bytes: await wrapped(oid) });
    const walk = async (tree: string) => {
      objects.push({ oid: tree, bytes: await wrapped(tree) });
      for (const entry of (await git.readTree({ fs: ws.repo.fs, dir: "/", oid: tree })).tree) {
        if (entry.type === "tree") await walk(entry.oid);
        else objects.push({ oid: entry.oid, bytes: await wrapped(entry.oid) });
      }
    };
    await walk(commit.tree);
    return { oid, objects };
  }

  it("merges staged commits, records a conflicting one, and pushes once", async () => {
    const project = await repo("project");
    await commitFiles(project, { "shared.txt": "base\n" }, "base");
    const clean = await stagedCommit(project, { "new.txt": "new" }, 1_700_000_100);
    const clash = await stagedCommit(project, { "shared.txt": "staged\n" }, 1_700_000_200);
    await commitFiles(project, { "shared.txt": "project\n" }, "project", 1_700_000_300);

    const result = await mergeStagedCommits(
      urlOf("project"),
      TOKEN,
      [clean.oid, clash.oid],
      async (fs, gitdir) => {
        for (const o of [...clean.objects, ...clash.objects]) {
          await placeLooseObject(fs, gitdir, o.oid, o.bytes);
        }
      },
      logger,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.landed).toEqual([clean.oid]);
    expect(result.data.conflicted).toEqual([clash.oid]);
    expect(await project.repo.tip()).toBe(result.data.commit);
  });

  it("fails when the project cannot be cloned", async () => {
    const result = await mergeStagedCommits(urlOf("missing"), TOKEN, [], async () => {}, logger);
    expect(result.success).toBe(false);
  });

  it("fails when the staged objects cannot be loaded", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "base");

    const result = await mergeStagedCommits(
      urlOf("project"),
      TOKEN,
      [],
      async () => {
        throw new Error("R2 unavailable");
      },
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to load staged objects");
  });

  it("fails when main cannot be checked out after a merge", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "base");
    const staged = await stagedCommit(project, { "b.txt": "b" }, 1_700_000_100);
    vi.spyOn(git, "checkout").mockRejectedValueOnce(new Error("worktree locked"));

    const result = await mergeStagedCommits(
      urlOf("project"),
      TOKEN,
      [staged.oid],
      async (fs, gitdir) => {
        for (const o of staged.objects) await placeLooseObject(fs, gitdir, o.oid, o.bytes);
      },
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to checkout main after merge");
  });

  it("reports a head it cannot resolve", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "base");
    const realResolve = git.resolveRef;
    vi.spyOn(git, "resolveRef").mockImplementation((args) =>
      args.ref === "main"
        ? Promise.reject(new GitErrors.NotFoundError(args.ref))
        : realResolve(args),
    );

    const result = await mergeStagedCommits(urlOf("project"), TOKEN, [], async () => {}, logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to resolve head");
  });

  it("reports a refused push", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "base");
    project.down = 500;
    // The clone has to succeed first: let it through, then take the remote down.
    let cloned = false;
    net.beforeRequest = async (url) => {
      if (url.searchParams.get("service") === "git-receive-pack") cloned = true;
      project.down = cloned ? 500 : null;
    };

    const result = await mergeStagedCommits(urlOf("project"), TOKEN, [], async () => {}, logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Staged batch push failed");
  });
});

describe("stageWorkspaceTree and loadStagedTree", () => {
  it("stages a commit's tree and reads it back", async () => {
    const project = await repo("project");
    const sha = await commitFiles(project, { "a.txt": "a", "dir/b.txt": "b" }, "base");
    const { fs, dir } = await clone("project");
    const bucket = makeFakeR2();

    const staged = await stageWorkspaceTree(bucket, "k", fs, dir, sha, logger);

    expect(staged.success).toBe(true);
    if (!staged.success) return;
    const loaded = await loadStagedTree(bucket, "k");
    expect(loaded?.treeOid).toBe(staged.data.treeOid);
    expect(loaded?.objects).toHaveLength(staged.data.objectCount);
  });

  it("reads nothing for a key that was never staged", async () => {
    expect(await loadStagedTree(makeFakeR2(), "absent")).toBeNull();
  });

  it("fails on a commit that is not in the clone", async () => {
    const project = await repo("project");
    await commitFiles(project, { "a.txt": "a" }, "base");
    const { fs, dir } = await clone("project");

    const result = await stageWorkspaceTree(makeFakeR2(), "k", fs, dir, "2".repeat(40), logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to read commit for staging");
  });

  it("fails when a tree object cannot be read", async () => {
    const project = await repo("project");
    const sha = await commitFiles(project, { "a.txt": "a" }, "base");
    const { fs, dir } = await clone("project");
    vi.spyOn(git, "readTree").mockRejectedValueOnce(new GitErrors.NotFoundError("tree"));

    const result = await stageWorkspaceTree(makeFakeR2(), "k", fs, dir, sha, logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to extract tree objects");
  });

  it("reports a bucket that refuses the write", async () => {
    const project = await repo("project");
    const sha = await commitFiles(project, { "a.txt": "a" }, "base");
    const { fs, dir } = await clone("project");
    const bucket = makeFakeR2();
    vi.spyOn(bucket, "put").mockRejectedValueOnce(new Error("R2 503"));

    const result = await stageWorkspaceTree(bucket, "k", fs, dir, sha, logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("STORAGE_ERROR");
  });

  it("refuses a truncated staged value", async () => {
    const bucket = makeFakeR2();
    await bucket.put("k", new Uint8Array(10));
    await expect(loadStagedTree(bucket, "k")).rejects.toThrow(/truncated/);
  });
});

describe("batchMergeStagedTrees failures", () => {
  /** A project, a clone of it, and one staged item per workspace change. */
  async function stagedBatch(changes: Record<string, string>[]) {
    const project = await repo("project");
    const base = await commitFiles(project, { "shared.txt": "base\n" }, "base");
    const items: StagedTreeItem[] = [];
    for (const [i, files] of changes.entries()) {
      const ws = await forkOf(project, `ws-${i}`);
      const sha = await commitFiles(ws, files, `change ${i}`, 1_700_000_100 + i);
      const { commit } = await git.readCommit({ fs: ws.repo.fs, dir: "/", oid: sha });
      const objects = await extractTreeObjects(ws.repo.fs as unknown as NodeFS, "/", commit.tree);
      items.push({
        changeId: `chg_${i}`,
        baseSha: base,
        staged: { treeOid: commit.tree, objects },
      });
    }
    await commitFiles(project, { "shared.txt": "project\n" }, "project moved", 1_700_000_900);
    const { fs, dir } = await clone("project");
    return { project, fs, dir, items };
  }

  it("refuses an item whose staged tree is not the evaluated one, merging the rest", async () => {
    const { project, fs, dir, items } = await stagedBatch([{ "a.txt": "a" }, { "b.txt": "b" }]);
    (items[1] as StagedTreeItem).expectedTreeOid = "7".repeat(40);

    const result = await batchMergeStagedTrees(fs, dir, urlOf("project"), TOKEN, items, logger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data[0]).toMatchObject({ changeId: "chg_0", merged: true });
    expect(result.data[1]).toEqual({
      changeId: "chg_1",
      merged: false,
      reason: STALE_STAGED_TREE_REASON,
    });
    expect(await project.repo.tip()).toBe(result.data[0]?.commit);
  });

  it("restores the branch after a conflicting item and pushes nothing if none merged", async () => {
    const { project, fs, dir, items } = await stagedBatch([{ "shared.txt": "ws\n" }]);
    const before = await project.repo.tip();

    const result = await batchMergeStagedTrees(fs, dir, urlOf("project"), TOKEN, items, logger);

    expect(result).toEqual({ success: true, data: [{ changeId: "chg_0", merged: false }] });
    expect(await git.resolveRef({ fs, dir, ref: "main" })).toBe(before);
    expect(project.pushCount()).toBe(0);
  });

  it("counts an item as not merged when the branch cannot be checkpointed", async () => {
    const { fs, dir, items } = await stagedBatch([{ "a.txt": "a" }]);
    vi.spyOn(git, "resolveRef").mockRejectedValueOnce(new GitErrors.NotFoundError("main"));

    const result = await batchMergeStagedTrees(fs, dir, urlOf("project"), TOKEN, items, logger);

    expect(result).toEqual({ success: true, data: [{ changeId: "chg_0", merged: false }] });
  });

  it("aborts the batch when the branch cannot be restored after a conflict", async () => {
    const { fs, dir, items } = await stagedBatch([{ "shared.txt": "ws\n" }, { "a.txt": "a" }]);
    vi.spyOn(git, "writeRef").mockRejectedValueOnce(new Error("ref locked"));

    const result = await batchMergeStagedTrees(fs, dir, urlOf("project"), TOKEN, items, logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to restore ref after conflict");
  });

  it("aborts the batch when the worktree cannot be restored after a conflict", async () => {
    const { fs, dir, items } = await stagedBatch([{ "shared.txt": "ws\n" }]);
    // The merge itself fails before its own checkout, so the next checkout is the restore.
    vi.spyOn(git, "checkout").mockRejectedValueOnce(new Error("worktree locked"));

    const result = await batchMergeStagedTrees(fs, dir, urlOf("project"), TOKEN, items, logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to checkout after conflict restore");
  });

  it("reports a refused push for a batch that merged", async () => {
    const { project, fs, dir, items } = await stagedBatch([{ "a.txt": "a" }]);
    project.rejectWith = "hook declined";

    const result = await batchMergeStagedTrees(fs, dir, urlOf("project"), TOKEN, items, logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Batch push failed");
  });
});
