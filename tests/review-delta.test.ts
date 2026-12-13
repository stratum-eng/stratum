/**
 * The diff a follow-up push adds since the last AI review (SI-36), and the
 * histories where it must not stand for a review of the change.
 */
import { describe, expect, it } from "vitest";
import { MemoryFS } from "../src/storage/memory-fs";
import { buildReviewDelta } from "../src/storage/review-delta";
import type { ArtifactsNamespace } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { type Calls, type CommitSpec, fakeRepo, writeHistory } from "./helpers/fake-artifacts-repo";

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
} as unknown as Logger;

const WORKSPACE = "https://acct.artifacts.cloudflare.net/git/stratum-test/workspace.git";

async function workspace(commits: CommitSpec[]) {
  const fs = new MemoryFS().toNodeFS();
  const oids = await writeHistory(fs, commits, "main");
  const calls: Calls = { log: 0, readCommit: 0, readTree: 0, readBlob: 0 };
  const repo = fakeRepo(fs, WORKSPACE, calls);
  const artifacts = { get: async () => repo } as unknown as ArtifactsNamespace;
  const oid = (label: string) => oids.get(label) as string;
  return { artifacts, oid, calls };
}

const FORK: CommitSpec = {
  label: "fork",
  tree: { "README.md": "hello\n", src: { "a.ts": "export const a = 1;\n" } },
  parents: [],
};
const REVIEWED: CommitSpec = {
  label: "reviewed",
  tree: {
    "README.md": "hello\n",
    src: { "a.ts": "export const a = 1;\n", "b.ts": "export const b = 2;\n" },
  },
  parents: ["fork"],
};

describe("buildReviewDelta", () => {
  it("answers only the commits after the reviewed one", async () => {
    const { artifacts, oid } = await workspace([
      FORK,
      REVIEWED,
      {
        label: "fix",
        tree: {
          "README.md": "hello\n",
          src: { "a.ts": "export const a = 1;\n", "b.ts": "export const b = 3;\n" },
        },
        parents: ["reviewed"],
      },
      {
        label: "more",
        tree: {
          "README.md": "hello\n",
          src: {
            "a.ts": "export const a = 1;\n",
            "b.ts": "export const b = 3;\n",
            "c.ts": "export const c = 4;\n",
          },
        },
        parents: ["fix"],
      },
    ]);
    const delta = await buildReviewDelta(artifacts, WORKSPACE, logger, {
      reviewedSha: oid("reviewed"),
      tipSha: oid("more"),
      forkPointSha: oid("fork"),
    });
    expect(delta.kind).toBe("delta");
    if (delta.kind !== "delta") return;
    expect(delta.commits).toBe(2);
    expect(delta.diff).toContain("diff --git a/src/b.ts b/src/b.ts");
    expect(delta.diff).toContain("-export const b = 2;");
    expect(delta.diff).toContain("+export const b = 3;");
    expect(delta.diff).toContain("diff --git a/src/c.ts b/src/c.ts");
    // Reviewed already, and unchanged since: not in the delta.
    expect(delta.diff).not.toContain("a.ts");
  });

  it("reviews the whole change after a rebase", async () => {
    const { artifacts, oid } = await workspace([
      FORK,
      REVIEWED,
      { label: "rewritten", tree: REVIEWED.tree, parents: ["fork"] },
      {
        label: "tip",
        tree: { ...REVIEWED.tree, "NOTES.md": "n\n" },
        parents: ["rewritten"],
      },
    ]);
    const delta = await buildReviewDelta(artifacts, WORKSPACE, logger, {
      reviewedSha: oid("reviewed"),
      tipSha: oid("tip"),
      forkPointSha: oid("fork"),
    });
    expect(delta).toEqual({
      kind: "full",
      why: "the reviewed commit is not an ancestor of the new tip",
    });
  });

  it("across a catch-up merge, answers only the change's own new files (SI-145)", async () => {
    const { artifacts, oid } = await workspace([
      FORK,
      REVIEWED,
      // The project moved on: a new LICENSE and an edit to README.md.
      {
        label: "main2",
        tree: { ...FORK.tree, "README.md": "hello again\n", LICENSE: "x\n" },
        parents: ["fork"],
      },
      {
        label: "merge",
        tree: { ...REVIEWED.tree, "README.md": "hello again\n", LICENSE: "x\n" },
        parents: ["reviewed", "main2"],
      },
      // Then a one-line fix of the change's own file.
      {
        label: "fix",
        tree: {
          "README.md": "hello again\n",
          LICENSE: "x\n",
          src: { "a.ts": "export const a = 1;\n", "b.ts": "export const b = 3;\n" },
        },
        parents: ["merge"],
      },
    ]);
    const delta = await buildReviewDelta(artifacts, WORKSPACE, logger, {
      reviewedSha: oid("reviewed"),
      tipSha: oid("fix"),
      forkPointSha: oid("main2"),
    });
    expect(delta.kind).toBe("delta");
    if (delta.kind !== "delta") return;
    expect(delta.acrossMerge).toBe(true);
    // The merge and the fix are the change's; the project's commit is not.
    expect(delta.commits).toBe(2);
    expect(delta.diff).toContain("+export const b = 3;");
    // What came in from the project is left out.
    expect(delta.diff).not.toContain("LICENSE");
    expect(delta.diff).not.toContain("README.md");
  });

  it("across a catch-up merge alone, the delta is empty", async () => {
    const { artifacts, oid } = await workspace([
      FORK,
      REVIEWED,
      { label: "main2", tree: { ...FORK.tree, LICENSE: "x\n" }, parents: ["fork"] },
      {
        label: "merge",
        tree: { ...REVIEWED.tree, LICENSE: "x\n" },
        parents: ["reviewed", "main2"],
      },
    ]);
    const delta = await buildReviewDelta(artifacts, WORKSPACE, logger, {
      reviewedSha: oid("reviewed"),
      tipSha: oid("merge"),
      forkPointSha: oid("main2"),
    });
    expect(delta).toEqual({ kind: "delta", diff: "", commits: 1, acrossMerge: true });
  });

  it("across a merge, keeps a file an earlier finding names even when put back as the project has it", async () => {
    const { artifacts, oid } = await workspace([
      FORK,
      REVIEWED,
      { label: "main2", tree: { ...FORK.tree, LICENSE: "x\n" }, parents: ["fork"] },
      {
        label: "merge",
        tree: { ...REVIEWED.tree, LICENSE: "x\n" },
        parents: ["reviewed", "main2"],
      },
      // The fix removes src/b.ts again: the change no longer touches it.
      {
        label: "fix",
        tree: { ...FORK.tree, LICENSE: "x\n" },
        parents: ["merge"],
      },
    ]);
    const args = { reviewedSha: oid("reviewed"), tipSha: oid("fix"), forkPointSha: oid("main2") };
    const without = await buildReviewDelta(artifacts, WORKSPACE, logger, args);
    expect(without.kind === "delta" && without.diff).toBe("");
    const withFinding = await buildReviewDelta(artifacts, WORKSPACE, logger, {
      ...args,
      findingPaths: ["src/b.ts"],
    });
    expect(withFinding.kind).toBe("delta");
    if (withFinding.kind !== "delta") return;
    expect(withFinding.diff).toContain("-export const b = 2;");
    expect(withFinding.diff).not.toContain("LICENSE");
  });

  it("reviews the whole change when the new fork point is not in its history", async () => {
    const { artifacts, oid } = await workspace([
      FORK,
      REVIEWED,
      { label: "fix", tree: { ...REVIEWED.tree, "NOTES.md": "n\n" }, parents: ["reviewed"] },
    ]);
    const delta = await buildReviewDelta(artifacts, WORKSPACE, logger, {
      reviewedSha: oid("reviewed"),
      tipSha: oid("fix"),
      forkPointSha: "d".repeat(40),
    });
    expect(delta).toEqual({ kind: "full", why: "the new fork point is beyond the history read" });
  });

  it("reviews the whole change for a re-run on the same tip", async () => {
    const { artifacts, oid, calls } = await workspace([FORK, REVIEWED]);
    const delta = await buildReviewDelta(artifacts, WORKSPACE, logger, {
      reviewedSha: oid("reviewed"),
      tipSha: oid("reviewed"),
      forkPointSha: oid("fork"),
    });
    expect(delta.kind).toBe("full");
    expect(calls.readCommit).toBe(0);
  });

  it("reviews the whole change when the native read fails or is not bound", async () => {
    const broken = {
      get: async () => {
        throw new Error("binding unavailable");
      },
    } as unknown as ArtifactsNamespace;
    const args = { reviewedSha: "a".repeat(40), tipSha: "b".repeat(40), forkPointSha: "c" };
    const failed = await buildReviewDelta(broken, WORKSPACE, logger, args);
    expect(failed.kind).toBe("full");
    const unbound = await buildReviewDelta(undefined, WORKSPACE, logger, args);
    expect(unbound).toEqual({ kind: "full", why: "no Artifacts binding" });
  });

  it("shows a file whose mode changed although its bytes did not", async () => {
    const { artifacts, oid } = await workspace([
      FORK,
      REVIEWED,
      {
        label: "exec",
        tree: {
          ...REVIEWED.tree,
          src: {
            "a.ts": { content: "export const a = 1;\n", mode: "100755" },
            "b.ts": "export const b = 2;\n",
          },
          "NOTES.md": "n\n",
        },
        parents: ["reviewed"],
      },
    ]);
    const delta = await buildReviewDelta(artifacts, WORKSPACE, logger, {
      reviewedSha: oid("reviewed"),
      tipSha: oid("exec"),
      forkPointSha: oid("fork"),
    });
    expect(delta.kind).toBe("delta");
    if (delta.kind !== "delta") return;
    expect(delta.diff).toContain(
      "diff --git a/src/a.ts b/src/a.ts\nold mode 100644\nnew mode 100755",
    );
  });

  it("reviews the whole change when the new commits add a submodule", async () => {
    const { artifacts, oid } = await workspace([
      FORK,
      REVIEWED,
      {
        label: "sub",
        tree: { ...REVIEWED.tree, vendor: { gitlink: "c".repeat(40) } },
        parents: ["reviewed"],
      },
    ]);
    const delta = await buildReviewDelta(artifacts, WORKSPACE, logger, {
      reviewedSha: oid("reviewed"),
      tipSha: oid("sub"),
      forkPointSha: oid("fork"),
    });
    expect(delta).toEqual({ kind: "full", why: "the change uses git submodules" });
  });

  it("reviews the whole change when the reviewed commit's path to the fork point is beyond the history read (SI-153)", async () => {
    // The fork point is an ancestor of the reviewed commit, 70 commits down,
    // but a merge brings it within the window from the tip. Read from the
    // reviewed commit alone it looks unreached, which must not pass for a
    // catch-up merge: the fix puts src/a.ts back as the fork point has it,
    // and a delta filtered as across a merge would leave that out.
    const chain: CommitSpec[] = [];
    let parent = "fork";
    for (let i = 0; i < 70; i++) {
      chain.push({
        label: `c${i}`,
        tree: {
          "README.md": "hello\n",
          src: { "a.ts": "export const a = 2;\n" },
          [`c${i}.md`]: "c\n",
        },
        parents: [parent],
      });
      parent = `c${i}`;
    }
    const top = {
      "README.md": "hello\n",
      src: { "a.ts": "export const a = 2;\n" },
      "c69.md": "c\n",
    };
    const { artifacts, oid } = await workspace([
      FORK,
      ...chain,
      { label: "reviewed", tree: top, parents: ["c69"] },
      { label: "merge", tree: top, parents: ["reviewed", "fork"] },
      {
        label: "fix",
        tree: { ...top, src: { "a.ts": "export const a = 1;\n" } },
        parents: ["merge"],
      },
    ]);
    const delta = await buildReviewDelta(artifacts, WORKSPACE, logger, {
      reviewedSha: oid("reviewed"),
      tipSha: oid("fix"),
      forkPointSha: oid("fork"),
    });
    expect(delta).toEqual({
      kind: "full",
      why: "the fork point is beyond the history read from the reviewed commit",
    });
  });

  it("reviews the whole change when it cannot count the new commits exactly", async () => {
    // A side branch longer than the history read joins at the tip.
    const side: CommitSpec[] = [];
    let parent = "fork";
    for (let i = 0; i < 70; i++) {
      side.push({ label: `s${i}`, tree: { ...FORK.tree, [`s${i}.md`]: "s\n" }, parents: [parent] });
      parent = `s${i}`;
    }
    const { artifacts, oid } = await workspace([
      FORK,
      REVIEWED,
      ...side,
      {
        label: "merge",
        tree: { ...REVIEWED.tree, "s69.md": "s\n" },
        parents: ["reviewed", "s69"],
      },
    ]);
    const delta = await buildReviewDelta(artifacts, WORKSPACE, logger, {
      reviewedSha: oid("reviewed"),
      tipSha: oid("merge"),
      forkPointSha: oid("fork"),
    });
    expect(delta).toEqual({
      kind: "full",
      why: "the new commits reach past the history read",
    });
  });
});
