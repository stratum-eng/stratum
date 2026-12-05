import { describe, expect, it, vi } from "vitest";
import {
  type ChangeDiffDeps,
  cacheEvaluatedDiff,
  loadChangeDiff,
} from "../src/services/change-diff";
import { type ChangeDiffEntry, writeChangeDiffCache } from "../src/storage/change-diff-cache";
import type { Env, ProjectEntry } from "../src/types";
import { AppError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { err, ok } from "../src/utils/result";
import { makeFakeKV } from "./helpers/fake-kv";

// The change page reads its diff through the cache (Stratum issue #19): two ref
// advertisements on a hit, the two clones only on a miss.

const logger: Logger = {
  trace: vi.fn(),
  fatal: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
};

const PROJECT = {
  id: "prj_1",
  name: "p",
  slug: "p",
  namespace: "@o",
  ownerId: "usr_o",
  ownerType: "user",
  remote: "https://artifacts.example.com/project",
  createdAt: "2026-01-01T00:00:00.000Z",
  visibility: "public",
} as ProjectEntry;
const WORKSPACE_REMOTE = "https://artifacts.example.com/workspace";

const COMPUTED = {
  diff: "diff --git a/f b/f\n",
  workspaceOid: "ws1",
  workspaceTreeOid: "tree1",
  workspaceSha: "ws1",
  baseOid: "main2",
  mergeBaseOid: "fork1",
  behindBy: 3,
  commits: [{ oid: "ws1", subject: "Fix", authorName: "A", authoredAt: "2026-01-01T00:00:00Z" }],
};

function refs(branches: Record<string, string>) {
  return ok({ branches, tags: {}, peeledTags: {} });
}

function setup(tips: { project?: string; workspace?: string }) {
  const kv = makeFakeKV();
  const env = { STATE: kv, ARTIFACTS: {} } as unknown as Pick<Env, "STATE" | "ARTIFACTS">;
  const computeDiff = vi.fn(async () => ok(COMPUTED));
  const deps = {
    mintToken: vi.fn(async () => ok("tok")),
    readRefs: vi.fn(async (remote: string) => {
      const tip = remote === PROJECT.remote ? tips.project : tips.workspace;
      return tip === undefined
        ? err(new AppError("unreachable", "GIT_ERROR", 502))
        : refs({ main: tip });
    }),
    computeDiff,
  } as unknown as ChangeDiffDeps;
  return { kv, env, deps, computeDiff };
}

const CACHED: ChangeDiffEntry = {
  diff: "diff --git a/cached b/cached\n",
  workspaceOid: "ws1",
  baseOid: "main1",
  mergeBaseOid: "fork1",
  behindBy: 1,
  commits: [],
};

describe("loadChangeDiff", () => {
  it("serves a hit at the project's tip without computing", async () => {
    const { kv, env, deps, computeDiff } = setup({ project: "main1", workspace: "ws1" });
    await writeChangeDiffCache(kv, PROJECT.id, "main", CACHED, logger);
    const waitUntil = vi.fn();

    const result = await loadChangeDiff(
      env,
      logger,
      { project: PROJECT, workspaceRemote: WORKSPACE_REMOTE, waitUntil },
      deps,
    );

    expect(result.success && result.data).toEqual({
      diff: CACHED.diff,
      commits: [],
      behindBy: 1,
      forkPoint: "fork1",
      source: "cache",
      refreshing: false,
    });
    expect(computeDiff).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it("serves a hit behind the project's tip at once and refreshes it once in the background", async () => {
    const { kv, env, deps, computeDiff } = setup({ project: "main2", workspace: "ws1" });
    await writeChangeDiffCache(kv, PROJECT.id, "main", CACHED, logger);
    const background: Promise<unknown>[] = [];
    const waitUntil = vi.fn((p: Promise<unknown>) => {
      background.push(p);
    });
    const args = { project: PROJECT, workspaceRemote: WORKSPACE_REMOTE, waitUntil };
    // Hold the refresh's clones open, as a real one would be, across both views.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    computeDiff.mockImplementationOnce(async () => {
      await gate;
      return ok(COMPUTED);
    });

    const first = await loadChangeDiff(env, logger, args, deps);
    const second = await loadChangeDiff(env, logger, args, deps);
    release();

    expect(first.success && first.data).toMatchObject({
      source: "cache-behind",
      behindBy: 1,
      refreshing: true,
    });
    // The second view did not start the refresh, so it does not promise one.
    expect(second.success && second.data).toMatchObject({
      source: "cache-behind",
      refreshing: false,
    });
    // One claimed refresh for the burst, not one per view.
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(background);
    expect(computeDiff).toHaveBeenCalledTimes(1);

    // The refreshed entry is now at the project's tip, with its new count.
    const third = await loadChangeDiff(env, logger, args, deps);
    expect(third.success && third.data).toMatchObject({ source: "cache", behindBy: 3 });
  });

  it("serves a stale hit without refreshing when there is nowhere to run one", async () => {
    const { kv, env, deps, computeDiff } = setup({ project: "main2", workspace: "ws1" });
    await writeChangeDiffCache(kv, PROJECT.id, "main", CACHED, logger);

    const result = await loadChangeDiff(
      env,
      logger,
      { project: PROJECT, workspaceRemote: WORKSPACE_REMOTE },
      deps,
    );

    expect(result.success && result.data).toMatchObject({
      source: "cache-behind",
      refreshing: false,
    });
    expect(computeDiff).not.toHaveBeenCalled();
  });

  it("serves a hit unverified when the project's tip cannot be read", async () => {
    const { kv, env, deps, computeDiff } = setup({ workspace: "ws1" });
    await writeChangeDiffCache(kv, PROJECT.id, "main", CACHED, logger);

    const result = await loadChangeDiff(
      env,
      logger,
      { project: PROJECT, workspaceRemote: WORKSPACE_REMOTE },
      deps,
    );

    // Nothing shows whether the project has moved, so it is not called current.
    expect(result.success && result.data?.source).toBe("cache-unverified");
    expect(computeDiff).not.toHaveBeenCalled();
  });

  it("computes and stores a miss, so the next view is a hit", async () => {
    const { env, deps, computeDiff } = setup({ project: "main2", workspace: "ws1" });
    const args = { project: PROJECT, workspaceRemote: WORKSPACE_REMOTE };

    const first = await loadChangeDiff(env, logger, args, deps);
    const second = await loadChangeDiff(env, logger, args, deps);

    expect(first.success && first.data).toEqual({
      diff: COMPUTED.diff,
      commits: COMPUTED.commits,
      behindBy: 3,
      forkPoint: "fork1",
      source: "computed",
      refreshing: false,
    });
    expect(second.success && second.data?.source).toBe("cache");
    expect(computeDiff).toHaveBeenCalledTimes(1);
  });

  it("does not serve a cached diff for an older workspace tip", async () => {
    const { kv, env, deps, computeDiff } = setup({ project: "main1", workspace: "ws2" });
    await writeChangeDiffCache(kv, PROJECT.id, "main", CACHED, logger);

    const result = await loadChangeDiff(
      env,
      logger,
      { project: PROJECT, workspaceRemote: WORKSPACE_REMOTE },
      deps,
    );

    expect(result.success && result.data?.source).toBe("computed");
    expect(computeDiff).toHaveBeenCalledTimes(1);
  });

  it("computes when the workspace's tip cannot be read", async () => {
    const { kv, env, deps, computeDiff } = setup({ project: "main1" });
    await writeChangeDiffCache(kv, PROJECT.id, "main", CACHED, logger);

    const result = await loadChangeDiff(
      env,
      logger,
      { project: PROJECT, workspaceRemote: WORKSPACE_REMOTE },
      deps,
    );

    expect(result.success && result.data?.source).toBe("computed");
    expect(computeDiff).toHaveBeenCalledTimes(1);
  });

  it("with compute off, answers null on a miss and starts no refresh on a stale hit", async () => {
    const { kv, env, deps, computeDiff } = setup({ project: "main2", workspace: "ws1" });
    const waitUntil = vi.fn();
    const args = {
      project: PROJECT,
      workspaceRemote: WORKSPACE_REMOTE,
      waitUntil,
      compute: false,
    };

    const miss = await loadChangeDiff(env, logger, args, deps);
    await writeChangeDiffCache(kv, PROJECT.id, "main", CACHED, logger);
    const stale = await loadChangeDiff(env, logger, args, deps);

    expect(miss.success && miss.data).toBeNull();
    expect(stale.success && stale.data?.source).toBe("cache-behind");
    expect(computeDiff).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it("returns the compute error on a miss", async () => {
    const { env, deps, computeDiff } = setup({ project: "main1", workspace: "ws1" });
    computeDiff.mockResolvedValueOnce(
      err(new AppError("clone failed", "GIT_ERROR", 502)) as unknown as Awaited<
        ReturnType<typeof computeDiff>
      >,
    );

    const result = await loadChangeDiff(
      env,
      logger,
      { project: PROJECT, workspaceRemote: WORKSPACE_REMOTE },
      deps,
    );

    expect(result.success).toBe(false);
  });

  it("returns a token error without reading anything", async () => {
    const { env, deps } = setup({ project: "main1", workspace: "ws1" });
    vi.mocked(deps.mintToken).mockResolvedValueOnce(
      err(new AppError("no token", "INTERNAL_ERROR", 500)),
    );

    const result = await loadChangeDiff(
      env,
      logger,
      { project: PROJECT, workspaceRemote: WORKSPACE_REMOTE },
      deps,
    );

    expect(result.success).toBe(false);
    expect(deps.readRefs).not.toHaveBeenCalled();
  });
});

describe("cacheEvaluatedDiff", () => {
  it("stores evaluation's diff so the page's first view is a hit", async () => {
    const { kv, env, deps, computeDiff } = setup({ project: "main2", workspace: "ws1" });

    await cacheEvaluatedDiff(kv, logger, PROJECT, COMPUTED);
    const result = await loadChangeDiff(
      env,
      logger,
      { project: PROJECT, workspaceRemote: WORKSPACE_REMOTE },
      deps,
    );

    expect(result.success && result.data).toMatchObject({ source: "cache", behindBy: 3 });
    expect(computeDiff).not.toHaveBeenCalled();
  });

  it("keys on the project's default branch", async () => {
    const project = { ...PROJECT, sourceDefaultBranch: "trunk" } as ProjectEntry;
    const { kv } = setup({});

    await cacheEvaluatedDiff(kv, logger, project, COMPUTED);

    expect([...kv.store.keys()]).toEqual(["change_diff:v1:prj_1:trunk:ws1"]);
  });
});
