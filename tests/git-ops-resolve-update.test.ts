/**
 * Refusal and failure paths of conflict resolution, workspace updates, squash
 * merges and the single-purpose clone readers (SI-368).
 *
 * Real git throughout: repositories live in memory behind a stubbed `fetch`
 * (`helpers/fake-git-network.ts`). A test that needs one git call to fail
 * spies on that call alone.
 */
import git, { Errors as GitErrors } from "isomorphic-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildManualResolutionDiff,
  createHttpClient,
  getCommitLog,
  getCommitParent,
  importFromGitHub,
  mergeProjectTipIntoWorkspace,
  readFileFromRepo,
  resolveConflict,
  revertToCommit,
  squashMerge,
  updateWorkspaceFromProject,
} from "../src/storage/git-ops";
import type { ArtifactsNamespace } from "../src/types";
import { ok } from "../src/utils/result";
import { commitFiles } from "./helpers/fake-artifacts-namespace";
import {
  BAD_TOKEN,
  FakeGitNetwork,
  GOOD_PASSWORD,
  isPushAdvertisement,
  quietLogger as logger,
  TOKEN,
} from "./helpers/fake-git-network";
import type { FakeGitRemote } from "./helpers/fake-git-server";

let net: FakeGitNetwork;
const urlOf = (name: string) => net.urlOf(name);

beforeEach(() => {
  net = new FakeGitNetwork();
  vi.stubGlobal("fetch", vi.fn(net.fetch));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A project with one shared file, and a workspace forked from it. */
async function projectAndWorkspace() {
  const project = await net.repo("project");
  await commitFiles(project, { "shared.txt": "base\n", "other.txt": "other\n" }, "base");
  const workspace = await net.forkOf(project, "workspace");
  return { project, workspace };
}

/** A project holding more files than a resolution will touch (over 500). */
async function oversizedProject(name: string): Promise<FakeGitRemote> {
  const project = await net.repo(name);
  const files: Record<string, string> = {};
  for (let i = 0; i < 501; i++) files[`f/${i}.txt`] = `${i}`;
  await commitFiles(project, files, "many files");
  return project;
}

// The real functions, captured before any test spies on them.
const realClone = git.clone;
const realResolveRef = git.resolveRef;

/**
 * Runs `arm` the moment the next clone has finished. A failure meant for the
 * code after a clone has to be installed then: isomorphic-git's clone goes
 * through some of the same exported functions, and a failure it swallowed
 * would leave a broken clone rather than exercise the path under test.
 */
function afterNextClone(arm: () => void) {
  vi.spyOn(git, "clone").mockImplementationOnce(async (a) => {
    const done = await realClone(a);
    arm();
    return done;
  });
}

/** Makes the first `git.resolveRef` of `ref` after the next clone fail. */
function failResolveRefAfterClone(ref: string) {
  afterNextClone(() => {
    let fired = false;
    vi.spyOn(git, "resolveRef").mockImplementation((a) => {
      if (fired || a.ref !== ref) return realResolveRef(a);
      fired = true;
      return Promise.reject(new GitErrors.NotFoundError(a.ref));
    });
  });
}

/** Moves a repository's main once, the moment a push asks for its refs. */
function moveOnPush(name: string, files: Record<string, string>) {
  let moved = false;
  net.beforeRequest = async (url) => {
    if (moved || !isPushAdvertisement(url) || !url.pathname.startsWith(`/${name}.git/`)) return;
    moved = true;
    await commitFiles(
      net.remotes.get(name) as FakeGitRemote,
      files,
      "landed meanwhile",
      1_700_009_000,
    );
  };
}

describe("resolveConflict: manual", () => {
  it("refuses paths that leave the clone or reach into .git", async () => {
    for (const file of ["../escape.txt", "a/../../b", ".git/config", "src/.git/hooks/x"]) {
      const result = await resolveConflict(
        {
          projectRemote: urlOf("project"),
          projectToken: TOKEN,
          workspaceRemote: urlOf("workspace"),
          workspaceToken: TOKEN,
          strategy: "manual",
          manualResolutions: [{ file, content: "x" }],
        },
        logger,
      );
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error.code).toBe("INVALID_INPUT");
      expect(result.error.statusCode).toBe(422);
    }
  });

  it("fails when the project cannot be cloned", async () => {
    await projectAndWorkspace();

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: BAD_TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "manual",
        manualResolutions: [{ file: "shared.txt", content: "resolved\n" }],
      },
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to clone repository");
  });

  it("refuses with STALE_PROJECT when the project is not at the evaluated base", async () => {
    const { project } = await projectAndWorkspace();
    const before = await project.repo.tip();

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "manual",
        manualResolutions: [{ file: "shared.txt", content: "resolved\n" }],
        expectedBaseSha: "3".repeat(40),
      },
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("STALE_PROJECT");
    expect(await project.repo.tip()).toBe(before);
  });

  it("refuses with STALE_PROJECT when the project moves between the pin and the push", async () => {
    const { project } = await projectAndWorkspace();
    const base = await project.repo.tip();
    moveOnPush("project", { "late.txt": "late" });

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "manual",
        manualResolutions: [{ file: "shared.txt", content: "resolved\n" }],
        expectedBaseSha: base,
      },
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("STALE_PROJECT");
  });

  it("reports the same move as a push failure when no base was pinned", async () => {
    await projectAndWorkspace();
    moveOnPush("project", { "late.txt": "late" });

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "manual",
        manualResolutions: [{ file: "shared.txt", content: "resolved\n" }],
      },
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("EXTERNAL_SERVICE_ERROR");
  });

  it("refuses to resolve in a repository over the file limit", async () => {
    await oversizedProject("project");

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "manual",
        manualResolutions: [{ file: "f/1.txt", content: "x" }],
      },
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toBe("Repository has 501 files (max 500)");
  });
});

describe("resolveConflict: accept-project", () => {
  it("re-stages the project's side of the conflicting files and pushes", async () => {
    const { project } = await projectAndWorkspace();
    const before = await project.repo.tip();

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "accept-project",
        conflictingFiles: ["shared.txt", "gone.txt"],
      },
      logger,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(await project.repo.tip()).toBe(result.data.commitSha);
    expect(await project.repo.parents(result.data.commitSha)).toEqual([before]);
  });

  it("answers with the current head when no conflicting file exists on the project", async () => {
    const { project } = await projectAndWorkspace();
    const tip = await project.repo.tip();

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "accept-project",
        conflictingFiles: ["only-in-workspace.txt"],
      },
      logger,
    );

    expect(result).toEqual({ success: true, data: { commitSha: tip } });
    expect(project.pushCount()).toBe(0);
  });

  it("fails when the project cannot be cloned", async () => {
    const result = await resolveConflict(
      {
        projectRemote: urlOf("absent"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "accept-project",
      },
      logger,
    );
    expect(result.success).toBe(false);
  });

  it("refuses a repository over the file limit", async () => {
    await oversizedProject("project");

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "accept-project",
        conflictingFiles: ["f/1.txt"],
      },
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.statusCode).toBe(422);
  });

  it("reports a push the project refused", async () => {
    const { project } = await projectAndWorkspace();
    project.rejectWith = "protected branch";

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "accept-project",
        conflictingFiles: ["shared.txt"],
      },
      logger,
    );

    expect(result.success).toBe(false);
  });

  it("reports a head it cannot resolve when there is nothing to re-stage", async () => {
    await projectAndWorkspace();
    failResolveRefAfterClone("main");

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "accept-project",
        conflictingFiles: [],
      },
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("GIT_ERROR");
  });
});

describe("resolveConflict: accept-workspace", () => {
  it("applies the workspace's version of the conflicting files", async () => {
    const { project, workspace } = await projectAndWorkspace();
    await commitFiles(workspace, { "shared.txt": "workspace\n" }, "ws", 1_700_000_100);

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "accept-workspace",
        conflictingFiles: ["shared.txt"],
      },
      logger,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    const { blob } = await git.readBlob({
      fs: project.repo.fs,
      dir: "/",
      oid: result.data.commitSha,
      filepath: "shared.txt",
    });
    expect(new TextDecoder().decode(blob)).toBe("workspace\n");
  });

  it("applies every project file the workspace has when no conflict list is given", async () => {
    const { project, workspace } = await projectAndWorkspace();
    await commitFiles(workspace, { "other.txt": "ws other\n" }, "ws", 1_700_000_100);

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "accept-workspace",
      },
      logger,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(await project.repo.tip()).toBe(result.data.commitSha);
  });

  it("answers with the project head when none of the files exist in the workspace", async () => {
    const { project } = await projectAndWorkspace();
    const tip = await project.repo.tip();

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "accept-workspace",
        conflictingFiles: ["nowhere.txt"],
      },
      logger,
    );

    expect(result).toEqual({ success: true, data: { commitSha: tip } });
  });

  it("reports a project head it cannot resolve when nothing applies", async () => {
    await projectAndWorkspace();
    failResolveRefAfterClone("main");

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "accept-workspace",
        conflictingFiles: ["nowhere.txt"],
      },
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("GIT_ERROR");
  });

  it("fails when the workspace cannot be cloned", async () => {
    await projectAndWorkspace();

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: BAD_TOKEN,
        strategy: "accept-workspace",
      },
      logger,
    );

    expect(result.success).toBe(false);
  });

  it("fails when the project cannot be cloned", async () => {
    const result = await resolveConflict(
      {
        projectRemote: urlOf("absent"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "accept-workspace",
      },
      logger,
    );
    expect(result.success).toBe(false);
  });

  it("refuses a project over the file limit", async () => {
    await oversizedProject("project");

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "accept-workspace",
      },
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.statusCode).toBe(422);
  });

  it("reports a push the project refused", async () => {
    const { project, workspace } = await projectAndWorkspace();
    await commitFiles(workspace, { "shared.txt": "workspace\n" }, "ws", 1_700_000_100);
    project.rejectWith = "hook declined";

    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "accept-workspace",
        conflictingFiles: ["shared.txt"],
      },
      logger,
    );

    expect(result.success).toBe(false);
  });
});

describe("resolveConflict: unknown strategy", () => {
  it("is refused as invalid input", async () => {
    const result = await resolveConflict(
      {
        projectRemote: urlOf("project"),
        projectToken: TOKEN,
        workspaceRemote: urlOf("workspace"),
        workspaceToken: TOKEN,
        strategy: "accept-both" as "manual",
      },
      logger,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toBe("Unknown strategy: accept-both");
  });
});

describe("updateWorkspaceFromProject", () => {
  const args = (overrides: Partial<Parameters<typeof updateWorkspaceFromProject>[0]> = {}) => ({
    workspaceRemote: urlOf("workspace"),
    workspaceToken: TOKEN,
    projectRemote: urlOf("project"),
    projectToken: TOKEN,
    branch: "main",
    message: "Update workspace from project",
    ...overrides,
  });

  it("fast-forwards a workspace with nothing of its own", async () => {
    const { project, workspace } = await projectAndWorkspace();
    const previous = await workspace.repo.tip();
    const tip = await commitFiles(project, { "new.txt": "new" }, "project", 1_700_000_100);

    const result = await updateWorkspaceFromProject(args(), logger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({
      status: "fast-forwarded",
      previousHead: previous,
      head: tip,
      projectTip: tip,
    });
    expect(await workspace.repo.tip()).toBe(tip);
  });

  it("merges a project change into a workspace that has its own", async () => {
    const { project, workspace } = await projectAndWorkspace();
    const tip = await commitFiles(project, { "p.txt": "p" }, "project", 1_700_000_100);
    const own = await commitFiles(workspace, { "w.txt": "w" }, "workspace", 1_700_000_200);

    const result = await updateWorkspaceFromProject(args(), logger);

    expect(result.success).toBe(true);
    if (!result.success || result.data.status !== "merged") throw new Error("not merged");
    expect(await workspace.repo.parents(result.data.head)).toEqual([own, tip]);
  });

  it("is up to date when the workspace already has the project's tip", async () => {
    const { workspace } = await projectAndWorkspace();
    await commitFiles(workspace, { "w.txt": "w" }, "workspace", 1_700_000_200);
    const head = await workspace.repo.tip();

    const result = await updateWorkspaceFromProject(args(), logger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ status: "up-to-date", head });
    expect(workspace.pushCount()).toBe(0);
  });

  it("reports a conflict with its paths and pushes nothing", async () => {
    const { project, workspace } = await projectAndWorkspace();
    await commitFiles(project, { "shared.txt": "project\n" }, "project", 1_700_000_100);
    const head = await commitFiles(workspace, { "shared.txt": "ws\n" }, "ws", 1_700_000_200);

    const result = await updateWorkspaceFromProject(args(), logger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ status: "conflict", head, conflicts: ["shared.txt"] });
    expect(workspace.pushCount()).toBe(0);
  });

  it("fails when the workspace cannot be cloned", async () => {
    await projectAndWorkspace();
    const result = await updateWorkspaceFromProject(args({ workspaceToken: BAD_TOKEN }), logger);
    expect(result.success).toBe(false);
  });

  it("fails when the project's branch cannot be fetched", async () => {
    await projectAndWorkspace();

    const result = await updateWorkspaceFromProject(args({ projectToken: BAD_TOKEN }), logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to fetch main from the project");
  });

  it("refuses with WORKSPACE_MOVED when the workspace moves before the push", async () => {
    const { project, workspace } = await projectAndWorkspace();
    await commitFiles(project, { "p.txt": "p" }, "project", 1_700_000_100);
    moveOnPush("workspace", { "racing.txt": "racing" });

    const result = await updateWorkspaceFromProject(args(), logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("WORKSPACE_MOVED");
    expect(result.error.statusCode).toBe(409);
    expect(workspace.overwrites).toEqual([]);
  });

  it("reports any other push failure", async () => {
    const { project, workspace } = await projectAndWorkspace();
    await commitFiles(project, { "p.txt": "p" }, "project", 1_700_000_100);
    workspace.rejectWith = "pre-receive hook declined";

    const result = await updateWorkspaceFromProject(args(), logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to push the updated workspace");
  });

  it("reports a workspace head it cannot resolve", async () => {
    await projectAndWorkspace();
    failResolveRefAfterClone("main");

    const result = await updateWorkspaceFromProject(args(), logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to resolve the workspace's head");
  });

  it("reports a project remote it cannot add", async () => {
    await projectAndWorkspace();
    vi.spyOn(git, "addRemote").mockRejectedValueOnce(new Error("config locked"));

    const result = await updateWorkspaceFromProject(args(), logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to add the project remote");
  });

  it("reports a fetched project tip it cannot resolve", async () => {
    await projectAndWorkspace();
    const real = git.resolveRef;
    vi.spyOn(git, "resolveRef").mockImplementation((a) =>
      a.ref === "refs/remotes/project/main"
        ? Promise.reject(new GitErrors.NotFoundError(a.ref))
        : real(a),
    );

    const result = await updateWorkspaceFromProject(args(), logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to resolve the project's main");
  });

  describe("with a merge base outside the shallow window", () => {
    /** Base, then three commits on each side: depth 1 sees no common commit. */
    async function divergedDeep() {
      const { project, workspace } = await projectAndWorkspace();
      project.deepenRelative = true;
      workspace.deepenRelative = true;
      for (let i = 0; i < 3; i++) {
        await commitFiles(project, { [`p${i}.txt`]: `${i}` }, `p${i}`, 1_700_000_100 + i);
        await commitFiles(workspace, { [`w${i}.txt`]: `${i}` }, `w${i}`, 1_700_000_200 + i);
      }
      return { project, workspace };
    }

    it("deepens both sides until the base shows, then merges", async () => {
      const { workspace } = await divergedDeep();

      const result = await updateWorkspaceFromProject(args({ depth: 1, maxDepth: 16 }), logger);

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.data.status).toBe("merged");
      if (result.data.status !== "merged") return;
      expect(await workspace.repo.tip()).toBe(result.data.head);
    });

    it("reports a conflict without paths once the window reaches its cap", async () => {
      const { workspace } = await divergedDeep();
      const head = await workspace.repo.tip();

      const result = await updateWorkspaceFromProject(args({ depth: 1, maxDepth: 2 }), logger);

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.data).toMatchObject({ status: "conflict", head, conflicts: [] });
    });

    it("fails when deepening the project's history fails", async () => {
      await divergedDeep();
      let fetches = 0;
      net.beforeRequest = async (url) => {
        if (url.pathname.startsWith("/project.git/") && url.pathname.endsWith("git-upload-pack")) {
          fetches++;
          if (fetches > 1) throw new TypeError("connection reset");
        }
      };

      const result = await updateWorkspaceFromProject(args({ depth: 1, maxDepth: 16 }), logger);

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.message).toContain("more of the project's history");
    });

    it("fails when deepening the workspace's history fails", async () => {
      await divergedDeep();
      let fetches = 0;
      net.beforeRequest = async (url) => {
        if (
          url.pathname.startsWith("/workspace.git/") &&
          url.pathname.endsWith("git-upload-pack")
        ) {
          fetches++;
          if (fetches > 1) throw new TypeError("connection reset");
        }
      };

      const result = await updateWorkspaceFromProject(args({ depth: 1, maxDepth: 16 }), logger);

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.message).toContain("Failed to fetch more history");
    });
  });

  it("reports unrelated histories, which no fetch can join, as a conflict", async () => {
    const project = await net.repo("project");
    await commitFiles(project, { "p.txt": "p" }, "project root");
    const workspace = await net.repo("workspace");
    const head = await commitFiles(workspace, { "w.txt": "w" }, "workspace root", 1_700_000_500);

    const result = await updateWorkspaceFromProject(args(), logger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ status: "conflict", head, conflicts: [] });
  });
});

describe("mergeProjectTipIntoWorkspace edge cases", () => {
  async function setup() {
    const { project, workspace } = await projectAndWorkspace();
    const projectTip = await commitFiles(project, { "p.txt": "p" }, "project", 1_700_000_100);
    const { fs, dir } = await net.clone("workspace");
    return { fs, dir, projectTip, workspace };
  }

  const noDeepen = { workspace: async () => ok(undefined), project: async () => ok(undefined) };
  const mergeArgs = (projectTip: string) => ({
    branch: "main",
    projectTip,
    projectRef: "refs/remotes/project/main",
    message: "m",
    startDepth: 1,
    maxDepth: 1,
    deepen: noDeepen,
  });

  it("treats a merge that wrote no commit as a conflict", async () => {
    const { fs, dir, projectTip } = await setup();
    vi.spyOn(git, "merge").mockResolvedValueOnce({} as Awaited<ReturnType<typeof git.merge>>);

    const result = await mergeProjectTipIntoWorkspace(fs, dir, mergeArgs(projectTip), logger);

    expect(result).toEqual({ success: true, data: { kind: "conflict", conflicts: [] } });
  });

  it("reads the head when an already-merged answer carries no commit", async () => {
    const { fs, dir, projectTip, workspace } = await setup();
    vi.spyOn(git, "merge").mockResolvedValueOnce({
      alreadyMerged: true,
    } as Awaited<ReturnType<typeof git.merge>>);

    const result = await mergeProjectTipIntoWorkspace(fs, dir, mergeArgs(projectTip), logger);

    expect(result).toEqual({
      success: true,
      data: { kind: "up-to-date", commit: await workspace.repo.tip() },
    });
  });

  it("fails when that head cannot be read", async () => {
    const { fs, dir, projectTip } = await setup();
    vi.spyOn(git, "merge").mockResolvedValueOnce({
      alreadyMerged: true,
    } as Awaited<ReturnType<typeof git.merge>>);
    vi.spyOn(git, "resolveRef").mockRejectedValueOnce(new GitErrors.NotFoundError("main"));

    const result = await mergeProjectTipIntoWorkspace(fs, dir, mergeArgs(projectTip), logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to resolve main after merge");
  });

  it("reports a merge error that is not a conflict", async () => {
    const { fs, dir, projectTip } = await setup();
    vi.spyOn(git, "merge").mockRejectedValueOnce("object store corrupt");

    const result = await mergeProjectTipIntoWorkspace(fs, dir, mergeArgs(projectTip), logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Merge failed: object store corrupt");
  });

  it("drops non-string paths from a conflict and sorts the rest", async () => {
    const { fs, dir, projectTip } = await setup();
    const conflict = new GitErrors.MergeConflictError(["b.txt", "a.txt", "b.txt"], [], [], []);
    (conflict.data as { filepaths: unknown[] }).filepaths.push(7);
    vi.spyOn(git, "merge").mockRejectedValueOnce(conflict);

    const result = await mergeProjectTipIntoWorkspace(fs, dir, mergeArgs(projectTip), logger);

    expect(result).toEqual({
      success: true,
      data: { kind: "conflict", conflicts: ["a.txt", "b.txt"] },
    });
  });
});

describe("squashMerge failures", () => {
  /** A project clone with a workspace commit fetched into it. */
  async function squashSetup() {
    const { project, workspace } = await projectAndWorkspace();
    const wsSha = await commitFiles(
      workspace,
      { "shared.txt": "workspace\n", "added.txt": "added" },
      "ws",
      1_700_000_100,
    );
    // Delete other.txt in the workspace so the squash has a removal to make.
    await git.remove({ fs: workspace.repo.fs, dir: "/", filepath: "other.txt" });
    const who = { name: "T", email: "t@example.com", timestamp: 1_700_000_200, timezoneOffset: 0 };
    const finalSha = await git.commit({
      fs: workspace.repo.fs,
      dir: "/",
      message: "drop other",
      author: who,
      committer: who,
    });
    const { fs, dir } = await net.clone("project");
    await git.addRemote({ fs, dir, remote: "workspace", url: urlOf("workspace") });
    await git.fetch({
      fs,
      http: createHttpClient(),
      dir,
      remote: "workspace",
      ref: "main",
      singleBranch: true,
      onAuth: () => ({ username: "x", password: GOOD_PASSWORD }),
    });
    return { project, fs, dir, wsSha, finalSha };
  }

  const run = (s: Awaited<ReturnType<typeof squashSetup>>, sha = s.finalSha) =>
    squashMerge(
      s.fs,
      s.dir,
      sha,
      urlOf("project"),
      TOKEN,
      { name: "A", email: "a@example.com" },
      logger,
    );

  it("squashes changed, added and removed files into one commit", async () => {
    const s = await squashSetup();

    const result = await run(s);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(await s.project.repo.tip()).toBe(result.data);
    const files = await git.listFiles({ fs: s.project.repo.fs, dir: "/", ref: result.data });
    expect(files.sort()).toEqual(["added.txt", "shared.txt"]);
  });

  it("fails when the workspace commit is not in the clone", async () => {
    const s = await squashSetup();
    const result = await run(s, "4".repeat(40));
    expect(result.success).toBe(false);
  });

  it("reports a changed file it cannot read", async () => {
    const s = await squashSetup();
    vi.spyOn(git, "readBlob").mockRejectedValueOnce(new GitErrors.NotFoundError("blob"));

    const result = await run(s);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to read file");
  });

  it("reports a changed file it cannot stage", async () => {
    const s = await squashSetup();
    vi.spyOn(git, "add").mockRejectedValueOnce(new Error("index locked"));

    const result = await run(s);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to stage file");
  });

  it("reports a removed file it cannot drop from the index", async () => {
    const s = await squashSetup();
    vi.spyOn(git, "remove").mockRejectedValueOnce(new Error("index locked"));

    const result = await run(s);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to remove file: other.txt");
  });

  it("reports a worktree file it cannot unlink", async () => {
    const s = await squashSetup();
    const realUnlink = s.fs.promises.unlink.bind(s.fs.promises);
    vi.spyOn(s.fs.promises, "unlink").mockImplementation(async (path: string) => {
      if (path.endsWith("/other.txt")) throw new Error("EPERM: read-only");
      return realUnlink(path);
    });

    const result = await run(s);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toBe("Failed to unlink file: other.txt");
  });

  it("reports a write it cannot make", async () => {
    const s = await squashSetup();
    vi.spyOn(s.fs.promises, "writeFile").mockRejectedValueOnce(new Error("ENOSPC"));

    const result = await run(s);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("FS_ERROR");
  });

  it("reports a commit it cannot write", async () => {
    const s = await squashSetup();
    vi.spyOn(git, "commit").mockRejectedValueOnce(new Error("no author"));

    const result = await run(s);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to commit squash merge");
  });

  it("reports a push the project refused", async () => {
    const s = await squashSetup();
    s.project.rejectWith = "hook declined";

    const result = await run(s);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("Failed to push squash merge");
  });

  it("answers an empty squash with the branch tip, and fails if that cannot be read", async () => {
    const { project } = await projectAndWorkspace();
    const tip = await project.repo.tip();
    const { fs, dir } = await net.clone("project");

    const empty = await squashMerge(
      fs,
      dir,
      tip,
      urlOf("project"),
      TOKEN,
      { name: "A", email: "a@e.com" },
      logger,
    );
    expect(empty).toEqual({ success: true, data: tip });

    vi.spyOn(git, "resolveRef").mockRejectedValueOnce(new GitErrors.NotFoundError("main"));
    const broken = await squashMerge(
      fs,
      dir,
      tip,
      urlOf("project"),
      TOKEN,
      { name: "A", email: "a@e.com" },
      logger,
    );
    expect(broken.success).toBe(false);
  });
});

describe("single-clone readers", () => {
  it("getCommitParent: the first parent, a root commit, a missing commit, a failed clone", async () => {
    const project = await net.repo("project");
    const root = await commitFiles(project, { "a.txt": "a" }, "root");
    const child = await commitFiles(project, { "b.txt": "b" }, "child", 1_700_000_100);

    expect(await getCommitParent(urlOf("project"), TOKEN, child, logger)).toEqual({
      success: true,
      data: root,
    });
    const rootResult = await getCommitParent(urlOf("project"), TOKEN, root, logger);
    expect(rootResult.success).toBe(false);
    if (!rootResult.success) expect(rootResult.error.message).toContain("has no parent");
    const missing = await getCommitParent(urlOf("project"), TOKEN, "5".repeat(40), logger);
    expect(missing.success).toBe(false);
    expect((await getCommitParent(urlOf("project"), BAD_TOKEN, child, logger)).success).toBe(false);
  });

  it("getCommitLog: the log, and a log it cannot read", async () => {
    const project = await net.repo("project");
    await commitFiles(project, { "a.txt": "a" }, "first");

    const log = await getCommitLog(urlOf("project"), TOKEN, logger);
    expect(log.success && log.data.map((c) => c.message)).toEqual(["first"]);

    afterNextClone(() => {
      vi.spyOn(git, "log").mockRejectedValueOnce(new Error("pack corrupt"));
    });
    const broken = await getCommitLog(urlOf("project"), TOKEN, logger);
    expect(!broken.success && broken.error.message).toContain("Failed to get commit log");
    expect((await getCommitLog(urlOf("absent"), TOKEN, logger)).success).toBe(false);
  });

  it("revertToCommit: reverts to an older tree, and reports each failure", async () => {
    const project = await net.repo("project");
    const first = await commitFiles(project, { "a.txt": "a" }, "first");
    await commitFiles(project, { "a.txt": "changed" }, "second", 1_700_000_100);

    const reverted = await revertToCommit(urlOf("project"), TOKEN, first, "Revert", logger);
    expect(reverted.success).toBe(true);
    if (!reverted.success) return;
    const { blob } = await git.readBlob({
      fs: project.repo.fs,
      dir: "/",
      oid: reverted.data,
      filepath: "a.txt",
    });
    expect(new TextDecoder().decode(blob)).toBe("a");

    expect((await revertToCommit(urlOf("absent"), TOKEN, first, "R", logger)).success).toBe(false);
    expect(
      (await revertToCommit(urlOf("project"), TOKEN, "6".repeat(40), "R", logger)).success,
    ).toBe(false);

    failResolveRefAfterClone("HEAD");
    const headless = await revertToCommit(urlOf("project"), TOKEN, first, "R", logger);
    expect(!headless.success && headless.error.message).toContain("Failed to resolve HEAD");

    afterNextClone(() => {
      vi.spyOn(git, "writeCommit").mockRejectedValueOnce(new Error("disk full"));
    });
    const unwritten = await revertToCommit(urlOf("project"), TOKEN, first, "R", logger);
    expect(!unwritten.success && unwritten.error.message).toContain(
      "Failed to write revert commit",
    );

    afterNextClone(() => {
      vi.spyOn(git, "writeRef").mockRejectedValueOnce(new Error("ref locked"));
    });
    const unmoved = await revertToCommit(urlOf("project"), TOKEN, first, "R", logger);
    expect(!unmoved.success && unmoved.error.message).toContain("Failed to update ref");

    project.rejectWith = "hook declined";
    const refused = await revertToCommit(urlOf("project"), TOKEN, first, "R", logger);
    expect(refused.success).toBe(false);
    if (!refused.success) expect(refused.error.message).toContain("Failed to push revert commit");
  });

  it("readFileFromRepo: tells an absent file from one it could not read", async () => {
    const project = await net.repo("project");
    await commitFiles(project, { "dir/a.txt": "a" }, "first");

    const found = await readFileFromRepo(urlOf("project"), TOKEN, "dir/a.txt", logger);
    expect(found).toEqual({ success: true, data: "a" });

    for (const absentPath of ["nope.txt", "dir/nope.txt", "dir", "dir/a.txt/deeper"]) {
      const absent = await readFileFromRepo(urlOf("project"), TOKEN, absentPath, logger);
      expect(absent.success).toBe(false);
      if (!absent.success) expect(absent.error.code).toBe("FS_ERROR");
    }

    failResolveRefAfterClone("main");
    const unresolved = await readFileFromRepo(urlOf("project"), TOKEN, "dir/a.txt", logger);
    expect(unresolved.success).toBe(false);
    if (!unresolved.success) expect(unresolved.error.code).toBe("GIT_ERROR");

    afterNextClone(() => {
      vi.spyOn(git, "readBlob").mockRejectedValueOnce(new Error("corrupt object"));
      vi.spyOn(git, "readTree").mockRejectedValueOnce(new Error("corrupt tree"));
    });
    const unreadable = await readFileFromRepo(urlOf("project"), TOKEN, "dir/a.txt", logger);
    expect(unreadable.success).toBe(false);
    if (!unreadable.success) expect(unreadable.error.code).toBe("GIT_ERROR");
  });

  it("buildManualResolutionDiff: diffs against the branch tip, new files as additions", async () => {
    const project = await net.repo("project");
    const base = await commitFiles(project, { "a.txt": "old\n" }, "first");

    const result = await buildManualResolutionDiff(
      urlOf("project"),
      TOKEN,
      [
        { file: "a.txt", content: "new\n" },
        { file: "b.txt", content: "added\n" },
      ],
      "main",
      logger,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.baseSha).toBe(base);
    expect(result.data.diff).toContain("-old");
    expect(result.data.diff).toContain("+new");
    expect(result.data.diff).toContain("+added");
  });

  it("buildManualResolutionDiff: fails on a failed clone or an unresolvable tip", async () => {
    const project = await net.repo("project");
    await commitFiles(project, { "a.txt": "old\n" }, "first");
    const resolution = [{ file: "a.txt", content: "new\n" }];

    expect(
      (await buildManualResolutionDiff(urlOf("absent"), TOKEN, resolution, "main", logger)).success,
    ).toBe(false);

    failResolveRefAfterClone("main");
    const unresolved = await buildManualResolutionDiff(
      urlOf("project"),
      TOKEN,
      resolution,
      "main",
      logger,
    );
    expect(unresolved.success).toBe(false);
    if (!unresolved.success) expect(unresolved.error.code).toBe("GIT_ERROR");
  });
});

describe("importFromGitHub", () => {
  const created = {
    name: "repo",
    remote: "https://acct.artifacts.cloudflare.net/git/ns/repo.git",
    token: "t",
  };

  function artifacts(importImpl: ArtifactsNamespace["import"]) {
    return {
      import: vi.fn(importImpl),
      delete: vi.fn(async () => true),
    } as unknown as ArtifactsNamespace & {
      import: ReturnType<typeof vi.fn>;
      delete: ReturnType<typeof vi.fn>;
    };
  }

  it("imports, asking for full history when depth is 0", async () => {
    const binding = artifacts(async () => created);

    const result = await importFromGitHub(
      binding,
      "repo",
      "https://github.com/o/r",
      logger,
      "main",
      0,
    );

    expect(result).toEqual({ success: true, data: created });
    expect(binding.import).toHaveBeenCalledWith({
      source: { url: "https://github.com/o/r", branch: "main" },
      target: { name: "repo" },
    });
  });

  it("deletes a repository left behind and retries until the delete is visible", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const binding = artifacts(async () => {
      calls++;
      if (calls <= 2) throw new Error("Repository 'repo' already exists");
      return created;
    });

    const pending = importFromGitHub(binding, "repo", "https://github.com/o/r", logger);
    await vi.advanceTimersByTimeAsync(3000 + 5000);
    const result = await pending;

    expect(result).toEqual({ success: true, data: created });
    expect(binding.delete).toHaveBeenCalledWith("repo");
    expect(calls).toBe(3);
  });

  it("gives up after the last retry still finds the repository", async () => {
    vi.useFakeTimers();
    const binding = artifacts(async () => {
      throw new Error("Repository 'repo' already exists");
    });

    const pending = importFromGitHub(binding, "repo", "https://github.com/o/r", logger);
    await vi.advanceTimersByTimeAsync(3000 + 5000 + 8000);
    const result = await pending;

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("already exists");
    expect(binding.import).toHaveBeenCalledTimes(4);
  });

  it("stops retrying at an error that is not about the repository existing", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const binding = artifacts(async () => {
      calls++;
      throw new Error(calls === 1 ? "already exists" : "source repository not found");
    });

    const pending = importFromGitHub(binding, "repo", "https://github.com/o/r", logger);
    await vi.advanceTimersByTimeAsync(3000);
    const result = await pending;

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("source repository not found");
    expect(calls).toBe(2);
  });

  it("fails an import that outlasts its timeout", async () => {
    vi.useFakeTimers();
    const binding = artifacts(() => new Promise(() => {}));

    const pending = importFromGitHub(
      binding,
      "repo",
      "https://github.com/o/r",
      logger,
      "main",
      10,
      50,
    );
    await vi.advanceTimersByTimeAsync(60);
    const result = await pending;

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("timed out after 50ms");
  });

  it("passes an application error through, and names a non-Error failure generically", async () => {
    const { AppError } = await import("../src/utils/errors");
    const appError = new AppError("quota exceeded", "QUOTA", 429);
    const failing = artifacts(async () => {
      throw appError;
    });
    const result = await importFromGitHub(failing, "repo", "https://github.com/o/r", logger);
    expect(result).toEqual({ success: false, error: appError });

    const odd = artifacts(async () => {
      throw "boom";
    });
    const oddResult = await importFromGitHub(odd, "repo", "https://github.com/o/r", logger);
    expect(oddResult.success).toBe(false);
    if (!oddResult.success) expect(oddResult.error.message).toContain("Import failed");
  });
});
