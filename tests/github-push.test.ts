/**
 * Pushing a change to GitHub with only the objects GitHub lacks (SI-95).
 *
 * Both repositories are real git servers in memory behind `globalThis.fetch`:
 * the workspace fork (Artifacts) the clone comes from, and the GitHub
 * repository the branch goes to. Commits are deterministic, so the same calls
 * on both give them a shared history, as layer mode's sync does.
 */
import git from "isomorphic-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DeepenFetch, cloneRepo, createHttpClient } from "../src/storage/git-ops";
import { MAX_REMOTE_CHECKS, type RemoteHas, pushMissingToGitHub } from "../src/storage/github-push";
import type { Logger } from "../src/utils/logger";
import { ok } from "../src/utils/result";
import { FakeGitRemote } from "./helpers/fake-git-server";

const WORKSPACE_URL = "https://artifacts.test/ws.git";
const GITHUB_URL = "https://github.test/acme/app.git";
const BRANCH = "refs/heads/stratum/chg_1";

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
} as unknown as Logger;

let workspace: FakeGitRemote;
let github: FakeGitRemote;

function serveAll(): void {
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host === "artifacts.test") return workspace.serve(url, init);
    if (url.host === "github.test") return github.serve(url, init);
    return new Response("not found", { status: 404 });
  });
}

/** Whether GitHub holds a commit, as the REST API would answer. */
function githubHas(): { has: RemoteHas; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    has: async (oid) => {
      asked.push(oid);
      return (await github.repo.parents(oid)) === null ? "no" : "yes";
    },
  };
}

/** Every object reachable from `oid` in `repo`; throws if one is missing. */
async function closure(remote: FakeGitRemote, oid: string): Promise<Set<string>> {
  const { fs, dir } = remote.repo;
  const seen = new Set<string>();
  const walkTree = async (tree: string): Promise<void> => {
    if (seen.has(tree)) return;
    seen.add(tree);
    for (const entry of (await git.readTree({ fs, dir, oid: tree })).tree) {
      if (entry.type === "tree") await walkTree(entry.oid);
      else {
        await git.readBlob({ fs, dir, oid: entry.oid });
        seen.add(entry.oid);
      }
    }
  };
  const pending = [oid];
  for (let c = pending.pop(); c !== undefined; c = pending.pop()) {
    if (seen.has(c)) continue;
    seen.add(c);
    const { commit } = await git.readCommit({ fs, dir, oid: c });
    await walkTree(commit.tree);
    pending.push(...commit.parent);
  }
  return seen;
}

async function shallowClone(depth: number) {
  const clone = await cloneRepo(WORKSPACE_URL, "token", logger, { depth, noCheckout: true });
  if (!clone.success) throw clone.error;
  const { fs, dir } = clone.data;
  // The fake server has no deepen-relative (Artifacts does), so this asks for
  // the whole new window from the tip, which ends at the same boundary.
  let window = depth;
  const deepen: DeepenFetch = async (increment) => {
    window += increment;
    await git.fetch({
      fs,
      http: createHttpClient(),
      dir,
      ref: "main",
      singleBranch: true,
      depth: window,
    });
    return ok(undefined);
  };
  return { fs, dir, deepen };
}

/** Gives both repositories the same `count` commits of history. */
async function sharedHistory(count: number): Promise<string> {
  for (let i = 0; i < count; i++) {
    await workspace.repo.commit(`shared ${i}`);
    await github.repo.commit(`shared ${i}`);
  }
  return github.repo.tip();
}

beforeEach(async () => {
  workspace = new FakeGitRemote();
  github = new FakeGitRemote();
  await workspace.init();
  await github.init();
  serveAll();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("pushMissingToGitHub", () => {
  it("sends only the change commit and what it adds when GitHub's main is the base", async () => {
    const base = await sharedHistory(6);
    const tip = await workspace.repo.commit("the change");
    const { fs, dir, deepen } = await shallowClone(10);
    const { has, asked } = githubHas();

    const pushed = await pushMissingToGitHub(
      fs,
      dir,
      { url: GITHUB_URL, remoteRef: BRANCH, localRef: "main", token: "t", remoteHas: has, deepen },
      logger,
    );

    expect(pushed.success).toBe(true);
    if (!pushed.success) return;
    // The base is advertised (GitHub's main), so nobody had to be asked.
    expect(asked).toEqual([]);
    // One commit, its root tree, and the one new file. Not the six files it shares.
    expect(pushed.data).toMatchObject({ commits: 1, objects: 3, upToDate: false });
    expect(await github.repo.ref(BRANCH)).toBe(tip);
    expect(github.updates).toEqual([{ ref: BRANCH, oldOid: "0".repeat(40), newOid: tip }]);
    // GitHub can read the whole branch: nothing it needed was left out.
    await expect(closure(github, tip)).resolves.toContain(base);
  });

  it("stops at a commit GitHub has even when GitHub's main has moved past it", async () => {
    const base = await sharedHistory(6);
    // Merged on GitHub after the workspace forked: no tip GitHub advertises
    // is in the workspace's history any more.
    await github.repo.commit("merged on GitHub since");
    const tip = await workspace.repo.commit("the change");
    const { fs, dir, deepen } = await shallowClone(10);
    const { has, asked } = githubHas();

    const pushed = await pushMissingToGitHub(
      fs,
      dir,
      { url: GITHUB_URL, remoteRef: BRANCH, localRef: "main", token: "t", remoteHas: has, deepen },
      logger,
    );

    expect(pushed.success).toBe(true);
    if (!pushed.success) return;
    expect(asked).toEqual([base]);
    expect(pushed.data).toMatchObject({ commits: 1, objects: 3, remoteChecks: 1 });
    expect(await github.repo.ref(BRANCH)).toBe(tip);
    await closure(github, tip);
  });

  it("deepens a clone too shallow to reach a commit GitHub has", async () => {
    await sharedHistory(3);
    await workspace.repo.commit("change 1");
    await workspace.repo.commit("change 2");
    const tip = await workspace.repo.commit("change 3");
    const { fs, dir, deepen } = await shallowClone(1);

    const pushed = await pushMissingToGitHub(
      fs,
      dir,
      {
        url: GITHUB_URL,
        remoteRef: BRANCH,
        localRef: "main",
        token: "t",
        remoteHas: githubHas().has,
        deepen,
        startDepth: 1,
      },
      logger,
    );

    expect(pushed.success).toBe(true);
    if (!pushed.success) return;
    expect(pushed.data.commits).toBe(3);
    expect(pushed.data.deepenRounds).toBeGreaterThan(0);
    // The deepening fetches went to the workspace, never to GitHub.
    expect(workspace.fetches.length).toBeGreaterThan(1);
    expect(github.fetches).toEqual([]);
    await closure(github, tip);
  });

  it("sends both sides of a merge GitHub has never seen", async () => {
    await sharedHistory(3);
    const side = await workspace.repo.commit("Stratum-only commit");
    await workspace.repo.commit("change on top");
    const tip = await workspace.repo.commit("merge", "Test Author", [side]);
    const { fs, dir, deepen } = await shallowClone(10);

    const pushed = await pushMissingToGitHub(
      fs,
      dir,
      {
        url: GITHUB_URL,
        remoteRef: BRANCH,
        localRef: "main",
        token: "t",
        remoteHas: githubHas().has,
        deepen,
      },
      logger,
    );

    expect(pushed.success).toBe(true);
    if (!pushed.success) return;
    expect(pushed.data.commits).toBe(3);
    await closure(github, tip);
  });

  it("sends nothing when the branch already points at the tip", async () => {
    await sharedHistory(3);
    const tip = await workspace.repo.commit("the change");
    const { fs, dir, deepen } = await shallowClone(10);
    const args = {
      url: GITHUB_URL,
      remoteRef: BRANCH,
      localRef: "main",
      token: "t",
      remoteHas: githubHas().has,
      deepen,
    };
    expect((await pushMissingToGitHub(fs, dir, args, logger)).success).toBe(true);

    const again = await pushMissingToGitHub(fs, dir, args, logger);

    expect(again).toMatchObject({ success: true, data: { upToDate: true, objects: 0 } });
    expect(github.pushCount()).toBe(1);
    expect(await github.repo.ref(BRANCH)).toBe(tip);
  });

  it("moves an existing branch, naming its current value as the old one", async () => {
    await sharedHistory(3);
    const first = await workspace.repo.commit("first revision");
    const { fs, dir, deepen } = await shallowClone(10);
    const args = {
      url: GITHUB_URL,
      remoteRef: BRANCH,
      localRef: "main",
      token: "t",
      remoteHas: githubHas().has,
      deepen,
    };
    expect((await pushMissingToGitHub(fs, dir, args, logger)).success).toBe(true);
    const second = await workspace.repo.commit("follow-up");
    const next = await shallowClone(10);

    const pushed = await pushMissingToGitHub(
      next.fs,
      next.dir,
      { ...args, deepen: next.deepen },
      logger,
    );

    expect(pushed).toMatchObject({ success: true, data: { commits: 1 } });
    expect(github.updates.at(-1)).toEqual({ ref: BRANCH, oldOid: first, newOid: second });
  });

  it("falls back when GitHub cannot be asked", async () => {
    await sharedHistory(3);
    await github.repo.commit("merged on GitHub since");
    await workspace.repo.commit("the change");
    const { fs, dir, deepen } = await shallowClone(10);

    const pushed = await pushMissingToGitHub(
      fs,
      dir,
      {
        url: GITHUB_URL,
        remoteRef: BRANCH,
        localRef: "main",
        token: "t",
        remoteHas: async () => "unknown",
        deepen,
      },
      logger,
    );

    expect(pushed).toMatchObject({ success: false, error: { kind: "needs-full-history" } });
    expect(github.pushCount()).toBe(0);
  });

  it("falls back instead of asking GitHub without end", async () => {
    // Histories that never meet: every commit is "no".
    for (let i = 0; i < MAX_REMOTE_CHECKS + 5; i++) await workspace.repo.commit(`ws ${i}`);
    await github.repo.commit("unrelated");
    const { fs, dir, deepen } = await shallowClone(100);
    const { has, asked } = githubHas();

    const pushed = await pushMissingToGitHub(
      fs,
      dir,
      { url: GITHUB_URL, remoteRef: BRANCH, localRef: "main", token: "t", remoteHas: has, deepen },
      logger,
    );

    expect(pushed).toMatchObject({ success: false, error: { kind: "needs-full-history" } });
    expect(asked.length).toBe(MAX_REMOTE_CHECKS);
    expect(github.pushCount()).toBe(0);
  });

  it("falls back at the clone's edge when it may not deepen", async () => {
    await sharedHistory(3);
    await workspace.repo.commit("change 1");
    await workspace.repo.commit("change 2");
    const { fs, dir } = await shallowClone(1);

    const pushed = await pushMissingToGitHub(
      fs,
      dir,
      {
        url: GITHUB_URL,
        remoteRef: BRANCH,
        localRef: "main",
        token: "t",
        remoteHas: githubHas().has,
      },
      logger,
    );

    expect(pushed).toMatchObject({ success: false, error: { kind: "needs-full-history" } });
    expect(github.pushCount()).toBe(0);
  });

  it("reports GitHub's refusal of the ref", async () => {
    await sharedHistory(3);
    await workspace.repo.commit("the change");
    github.rejectWith = "protected branch hook declined";
    const { fs, dir, deepen } = await shallowClone(10);

    const pushed = await pushMissingToGitHub(
      fs,
      dir,
      {
        url: GITHUB_URL,
        remoteRef: BRANCH,
        localRef: "main",
        token: "t",
        remoteHas: githubHas().has,
        deepen,
      },
      logger,
    );

    expect(pushed).toMatchObject({
      success: false,
      error: { kind: "rejected", reason: "protected branch hook declined" },
    });
  });

  it("reports GitHub being unreachable as an error, not a refusal", async () => {
    await sharedHistory(3);
    await workspace.repo.commit("the change");
    const { fs, dir, deepen } = await shallowClone(10);
    github.down = 503;

    const pushed = await pushMissingToGitHub(
      fs,
      dir,
      {
        url: GITHUB_URL,
        remoteRef: BRANCH,
        localRef: "main",
        token: "t",
        remoteHas: githubHas().has,
        deepen,
      },
      logger,
    );

    expect(pushed).toMatchObject({ success: false, error: { kind: "error" } });
  });
});
