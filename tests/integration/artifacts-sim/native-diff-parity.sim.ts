/**
 * SI-412: the change diff read natively from the Artifacts binding, against
 * the clone diff, with both reading repositories in the local Artifacts
 * simulator rather than the hand-written fake
 * (`tests/helpers/fake-artifacts-namespace.ts`).
 *
 * Each case: create a project repo through the binding, push a fixture
 * history to it with real `git`, fork a workspace through
 * `forkArtifactsRepo`, push the workspace's change with real `git`, then ask
 * both diff paths and require the same answer, field for field and the diff
 * text byte for byte. Run with `npm run test:artifacts-sim`; see README.md.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDiffBetweenRepos } from "../../../src/storage/git-ops";
import {
  getDiffBetweenReposNative,
  NATIVE_DIFF_UNAVAILABLE,
} from "../../../src/storage/native-diff";
import { forkArtifactsRepo } from "../../../src/storage/rpc-dispose";
import type { Logger } from "../../../src/utils/logger";
import { productionRemote, type Simulator, startSimulator, type WorkTree } from "./simulator";

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
} as unknown as Logger;

let sim: Simulator;

beforeAll(async () => {
  sim = await startSimulator();
}, 60_000);

afterAll(async () => {
  await sim?.dispose();
});

interface Scenario {
  /** Builds the project's history in the work tree; it is pushed as `main`. */
  project(tree: WorkTree): Promise<void>;
  /** The workspace's change, committed on top of the project's tip. */
  workspace(tree: WorkTree): Promise<void>;
  /** Commits the project gains after the workspace forked, if any. */
  projectAfterFork?(tree: WorkTree): Promise<void>;
}

/** Runs one scenario through the simulator; answers both diffs and the shas pushed. */
async function bothWays(label: string, scenario: Scenario) {
  const projectName = `${label}-project`;
  const workspaceName = `${label}-workspace`;
  const tree = await sim.workTree(label);

  const project = await sim.artifacts.create(projectName);
  await scenario.project(tree);
  const forkedFrom = await tree.head();
  await tree.push(project.remote, project.token);

  // Forked through the same helper the workspace routes use.
  const { remote: workspaceRemote } = await forkArtifactsRepo(
    sim.artifacts,
    projectName,
    workspaceName,
  );
  const workspaceToken = (await (await sim.artifacts.get(workspaceName)).createToken("write", 3600))
    .plaintext;
  await scenario.workspace(tree);
  const workspaceTip = await tree.head();
  await tree.push(workspaceRemote, workspaceToken);

  let projectTip = forkedFrom;
  if (scenario.projectAfterFork) {
    await tree.git(["checkout", "-q", "--detach", forkedFrom]);
    await scenario.projectAfterFork(tree);
    projectTip = await tree.head();
    await tree.push(project.remote, project.token);
  }

  const native = await getDiffBetweenReposNative(
    sim.productionShaped,
    productionRemote(projectName),
    productionRemote(workspaceName),
    logger,
  );
  const cloned = await getDiffBetweenRepos(
    project.remote,
    project.token,
    workspaceRemote,
    workspaceToken,
    logger,
  );
  return { native, cloned, forkedFrom, workspaceTip, projectTip };
}

/** Both paths succeeded with the same answer; answers it. */
function sameAnswer(result: Awaited<ReturnType<typeof bothWays>>) {
  const { native, cloned } = result;
  if (!native.success) throw new Error(`native diff failed: ${native.error.message}`);
  if (!cloned.success) throw new Error(`clone diff failed: ${cloned.error.message}`);
  expect(native.data).toEqual(cloned.data);
  // Byte-identical, not just equal after normalising.
  expect(Buffer.from(native.data.diff).equals(Buffer.from(cloned.data.diff))).toBe(true);
  // And it is the history real git pushed.
  expect(native.data.workspaceOid).toBe(result.workspaceTip);
  expect(native.data.baseOid).toBe(result.projectTip);
  return native.data;
}

const lines = (n: number, tag: string) =>
  `${Array.from({ length: n }, (_, i) => `${tag} line ${i}`).join("\n")}\n`;

/** A small project with a few commits of history. */
async function fixtureProject(tree: WorkTree): Promise<void> {
  tree.write("README.md", "# Fixture\n");
  tree.write("src/index.ts", lines(30, "index"));
  await tree.commit("Initial commit");
  tree.write("src/lib/a.ts", "export const a = 1;\n");
  tree.write("docs/old-name.md", lines(12, "guide"));
  await tree.commit("Add lib and docs");
  tree.write("src/legacy.ts", lines(8, "legacy"));
  tree.write("assets/logo.bin", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff, 0xfe]));
  await tree.commit("Add legacy code and a binary asset");
}

describe("native diff parity against the local Artifacts binding (SI-412)", () => {
  it("a renamed file", async () => {
    const result = await bothWays("rename", {
      project: fixtureProject,
      workspace: async (tree) => {
        await tree.git(["mv", "docs/old-name.md", "docs/new-name.md"]);
        await tree.commit("Rename the guide");
      },
    });
    const data = sameAnswer(result);
    expect(data.diff).toContain("docs/old-name.md");
    expect(data.diff).toContain("docs/new-name.md");
    expect(data.behindBy).toBe(0);
    expect(data.mergeBaseOid).toBe(result.forkedFrom);
    expect(data.commits.map((commit) => commit.subject)).toEqual(["Rename the guide"]);
  });

  it("a binary file added and one changed", async () => {
    const result = await bothWays("binary", {
      project: fixtureProject,
      workspace: async (tree) => {
        tree.write("assets/logo.bin", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02, 0x80]));
        tree.write("assets/icon.bin", new Uint8Array([0x00, 0x00, 0xc3, 0x28, 0xa0, 0xa1, 0x0a]));
        await tree.commit("Update the logo, add an icon");
      },
    });
    const data = sameAnswer(result);
    expect(data.diff).toContain("assets/logo.bin");
    expect(data.diff).toContain("assets/icon.bin");
  });

  it("a deleted file", async () => {
    const result = await bothWays("deleted", {
      project: fixtureProject,
      workspace: async (tree) => {
        await tree.git(["rm", "-q", "src/legacy.ts"]);
        tree.write("src/index.ts", `${lines(30, "index")}// legacy removed\n`);
        await tree.commit("Remove legacy code");
      },
    });
    const data = sameAnswer(result);
    expect(data.diff).toContain("src/legacy.ts");
    expect(data.diff).toContain("legacy removed");
  });

  it("a workspace behind its project", async () => {
    const result = await bothWays("behind", {
      project: fixtureProject,
      workspace: async (tree) => {
        tree.write("src/lib/a.ts", "export const a = 2;\n");
        await tree.commit("Bump a");
      },
      projectAfterFork: async (tree) => {
        tree.write("src/lib/b.ts", "export const b = 1;\n");
        await tree.commit("Project adds b");
        tree.write("README.md", "# Fixture\n\nMoved on.\n");
        await tree.commit("Project edits the readme");
      },
    });
    const data = sameAnswer(result);
    expect(data.behindBy).toBe(2);
    expect(data.mergeBaseOid).toBe(result.forkedFrom);
    expect(data.baseOid).not.toBe(data.mergeBaseOid);
    // Only the workspace's own change: nothing the project gained since.
    expect(data.diff).toContain("src/lib/a.ts");
    expect(data.diff).not.toContain("src/lib/b.ts");
    expect(data.diff).not.toContain("Moved on.");
  });

  it("a submodule is refused the same way", async () => {
    const result = await bothWays("submodule", {
      project: fixtureProject,
      workspace: async (tree) => {
        tree.write(
          ".gitmodules",
          '[submodule "vendor/lib"]\n\tpath = vendor/lib\n\turl = https://example.invalid/lib.git\n',
        );
        await tree.git(["add", ".gitmodules"]);
        // A gitlink entry, as `git submodule add` would record, without cloning
        // anything. Committed from the index: `git add -A` would drop it, since
        // nothing is checked out at vendor/lib.
        await tree.git([
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${"a".repeat(40)},vendor/lib`,
        ]);
        await tree.git(["commit", "-q", "-m", "Add a submodule"]);
      },
    });
    const { native, cloned } = result;
    if (native.success || cloned.success) throw new Error("expected both paths to refuse");
    // The native path answered itself; it did not hand off to the clone path.
    expect(native.error.code).not.toBe(NATIVE_DIFF_UNAVAILABLE);
    expect(native.error.code).toBe("SUBMODULES_UNSUPPORTED");
    expect(native.error.code).toBe(cloned.error.code);
    expect(native.error.message).toBe(cloned.error.message);
    expect(native.error.message).toContain("vendor/lib");
  });
});
