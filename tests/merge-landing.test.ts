/**
 * Landing leases and the merge barrier (SI-300): a merge freeze waits out a
 * merge whose final push is already under way, and stops every merge after.
 *
 * `RepoDO` against an in-memory stand-in for its storage, with
 * `blockConcurrencyWhile` serializing as the runtime does. The freeze itself
 * is stubbed here; the route and the real database are in
 * tests/merge-freeze.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/storage/changes", () => ({
  getChange: vi.fn(),
  markChangeMerged: vi.fn(async () => ({ success: true, data: { transitioned: true } })),
  mergeTransitionOpts: (_change: unknown, mergedAt: string) => ({ mergedAt }),
}));
vi.mock("../src/storage/merge-freezes", () => ({
  frozenMergeOutcome: vi.fn(async () => null),
}));
vi.mock("../src/storage/state", () => ({
  getProject: vi.fn(),
  getWorkspace: vi.fn(),
}));
vi.mock("../src/storage/deletion", () => ({
  isTargetDeleting: vi.fn(async () => false),
}));
vi.mock("../src/storage/git-ops", () => ({
  freshRepoToken: vi.fn(async () => ({ success: true, data: "tok" })),
  fastForwardMerge: vi.fn(),
  mergeWorkspaceIntoProject: vi.fn(),
  cloneRepo: vi.fn(async () => ({ success: true, data: { fs: {}, dir: "/" } })),
  batchMergeStagedTrees: vi.fn(),
  loadStagedTree: vi.fn(async () => null),
  stagedTreeKey: (projectId: string, workspace: string) => `repos/${projectId}/ws/${workspace}`,
  stagedTreeShaKey: (projectId: string, workspace: string, sha: string) =>
    `staged-sha/${projectId}/${workspace}/${sha}`,
}));
vi.mock("../src/storage/provenance", () => ({
  recordProvenance: vi.fn(async () => ({ success: true, data: undefined })),
}));
vi.mock("../src/storage/metrics", () => ({
  recordCommitMetrics: vi.fn(async () => ({ success: true, data: undefined })),
  commitPhasesFromSpans: (spans: Record<string, number>) => spans,
}));

import {
  LANDING_KEY_PREFIX,
  LANDING_LEASE_TTL_MS,
  SETTLE_MAX_WAIT_MS,
  beginMergeLanding,
  finishMergeLanding,
  isFreezeCode,
  repoDoStub,
} from "../src/queue/merge-landing";
import { MergeQueue } from "../src/queue/merge-queue";
import { RepoDO } from "../src/queue/repo-do";
import { getChange, markChangeMerged } from "../src/storage/changes";
import {
  batchMergeStagedTrees,
  loadStagedTree,
  mergeWorkspaceIntoProject,
} from "../src/storage/git-ops";
import { type FrozenMergeOutcome, frozenMergeOutcome } from "../src/storage/merge-freezes";
import { getProject, getWorkspace } from "../src/storage/state";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeDoState } from "./helpers/fake-do-state";

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const FROZEN: FrozenMergeOutcome = {
  success: false,
  code: "MERGE_FROZEN",
  error: "Merges are frozen on this project. A project admin can lift the freeze.",
};

/** A promise and the function that settles it. */
function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Whether a promise has settled, without waiting for it. */
async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  return done;
}

const makeCtx = makeDoState;

const leases = (store: Map<string, unknown>) =>
  [...store.keys()].filter((key) => key.startsWith(LANDING_KEY_PREFIX));

const env = { DB: {}, STATE: {}, ARTIFACTS: {} } as unknown as Env;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(frozenMergeOutcome).mockResolvedValue(null);
  vi.mocked(getChange).mockResolvedValue({
    success: true,
    data: { id: "chg_1", project: "acme/web", workspace: "ws_1", status: "approved" },
    // biome-ignore lint/suspicious/noExplicitAny: minimal Change stub
  } as any);
  vi.mocked(getProject).mockResolvedValue({
    success: true,
    data: { id: "proj_1", remote: "https://artifacts/acme-web.git" },
    // biome-ignore lint/suspicious/noExplicitAny: minimal Project stub
  } as any);
  vi.mocked(getWorkspace).mockResolvedValue({
    success: true,
    data: { remote: "https://artifacts/acme-web-ws1.git" },
    // biome-ignore lint/suspicious/noExplicitAny: minimal Workspace stub
  } as any);
  vi.mocked(mergeWorkspaceIntoProject).mockResolvedValue({ success: true, data: "merge-commit" });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("RepoDO landing leases", () => {
  it("stores a lease before it reads the freeze, and drops it on endLanding", async () => {
    const { ctx, store } = makeCtx();
    const repo = new RepoDO(ctx, env);
    let leasesAtRead: string[] = [];
    vi.mocked(frozenMergeOutcome).mockImplementationOnce(async () => {
      leasesAtRead = leases(store);
      return null;
    });
    const begun = await repo.beginLanding("proj_1");
    if (!("token" in begun)) throw new Error("expected a lease");
    expect(leasesAtRead).toEqual([`${LANDING_KEY_PREFIX}${begun.token}`]);
    expect(frozenMergeOutcome).toHaveBeenCalledWith(env.DB, expect.anything(), "proj_1");
    await repo.endLanding(begun.token);
    expect(leases(store)).toEqual([]);
  });

  it("refuses a lease once merges are frozen, and keeps none", async () => {
    const { ctx, store } = makeCtx();
    const repo = new RepoDO(ctx, env);
    vi.mocked(frozenMergeOutcome).mockResolvedValueOnce(FROZEN);
    expect(await repo.beginLanding("proj_1")).toEqual(FROZEN);
    expect(leases(store)).toEqual([]);
  });
});

describe("RepoDO.settleMerges", () => {
  it("answers at once when nothing is landing", async () => {
    const { ctx } = makeCtx();
    expect(await new RepoDO(ctx, env).settleMerges()).toEqual({ settled: true, pending: 0 });
  });

  it("waits for a merge that was landing, then a merge after it is refused as frozen", async () => {
    const { ctx, store } = makeCtx();
    const repo = new RepoDO(ctx, env);
    const begun = await repo.beginLanding("proj_1");
    if (!("token" in begun)) throw new Error("expected a lease");

    // The freeze is written now; the barrier is called after it.
    vi.mocked(frozenMergeOutcome).mockResolvedValue(FROZEN);
    const settling = repo.settleMerges();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await isSettled(settling)).toBe(false);

    // A merge that starts now reads the freeze and stops; the barrier does
    // not wait for it.
    expect(await repo.beginLanding("proj_1")).toEqual(FROZEN);

    await repo.endLanding(begun.token);
    expect(await settling).toEqual({ settled: true, pending: 0 });
    expect(leases(store)).toEqual([]);
  });

  it("waits out an advance in flight under blockConcurrencyWhile, and the next one is refused", async () => {
    const { ctx } = makeCtx();
    const repo = new RepoDO(ctx, env);
    const push = deferred<{ success: true; data: string }>();
    vi.mocked(mergeWorkspaceIntoProject).mockImplementationOnce(() => push.promise);

    const landing = repo.advance("chg_1");
    await vi.waitFor(() => expect(mergeWorkspaceIntoProject).toHaveBeenCalledTimes(1));
    // Frozen while that merge pushes.
    vi.mocked(frozenMergeOutcome).mockResolvedValue(FROZEN);
    const settling = repo.settleMerges();
    expect(await isSettled(settling)).toBe(false);

    push.resolve({ success: true, data: "merge-commit" });
    expect(await landing).toMatchObject({ success: true, commit: "merge-commit" });
    expect(await settling).toEqual({ settled: true, pending: 0 });

    expect(await repo.advance("chg_1")).toEqual(FROZEN);
    expect(mergeWorkspaceIntoProject).toHaveBeenCalledTimes(1);
  });

  it("waits only for the leases held when it started", async () => {
    const { ctx } = makeCtx();
    const repo = new RepoDO(ctx, env);
    const first = await repo.beginLanding("proj_1");
    if (!("token" in first)) throw new Error("expected a lease");
    const settling = repo.settleMerges();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Taken after the barrier looked. Behind a real freeze it would have read
    // the freeze and stopped; either way the barrier does not wait on it.
    const later = await repo.beginLanding("proj_1");
    expect("token" in later).toBe(true);
    await repo.endLanding(first.token);
    expect(await settling).toEqual({ settled: true, pending: 0 });
  });

  it("gives up after its limit and says how many are still landing", async () => {
    const { ctx, store } = makeCtx();
    const repo = new RepoDO(ctx, env);
    await repo.beginLanding("proj_1");
    expect(await repo.settleMerges(120)).toEqual({ settled: false, pending: 1 });
    // The barrier changed nothing: the lease is still there.
    expect(leases(store)).toHaveLength(1);
  });

  it("caps the wait at its own limit, and treats a negative one as none", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    const { ctx } = makeCtx();
    const repo = new RepoDO(ctx, env);
    await repo.beginLanding("proj_1");
    expect(await repo.settleMerges(-5)).toEqual({ settled: false, pending: 1 });

    // Asked for ten times the cap: it answers at the cap. The lease is inside
    // its TTL, so it still counts all the way there.
    const settling = repo.settleMerges(10 * SETTLE_MAX_WAIT_MS);
    await vi.advanceTimersByTimeAsync(SETTLE_MAX_WAIT_MS + 200);
    expect(await settling).toEqual({ settled: false, pending: 1 });
  });

  it("drops a lease past its TTL, whose holder died, rather than waiting on it", async () => {
    const { ctx, store } = makeCtx();
    store.set(`${LANDING_KEY_PREFIX}dead`, Date.now() - LANDING_LEASE_TTL_MS - 1);
    store.set(`${LANDING_KEY_PREFIX}garbled`, "not a time");
    expect(await new RepoDO(ctx, env).settleMerges()).toEqual({ settled: true, pending: 0 });
    expect(leases(store)).toEqual([]);
  });
});

describe("RepoDO.mergeViaR2 under a lease", () => {
  const TREE = "e".repeat(40);
  let r2env: Env;

  beforeEach(() => {
    r2env = { ...env, REPO_OBJECTS: { delete: vi.fn(async () => {}) } } as unknown as Env;
    vi.mocked(getChange).mockResolvedValue({
      success: true,
      data: {
        id: "chg_1",
        project: "acme/web",
        workspace: "ws_1",
        status: "approved",
        baseSha: "base1",
        evaluatedTreeOid: TREE,
      },
      // biome-ignore lint/suspicious/noExplicitAny: minimal Change stub
    } as any);
    vi.mocked(loadStagedTree).mockResolvedValue({ treeOid: TREE, objects: [] });
  });

  it("holds the lease through the push and the status write, then drops it", async () => {
    const { ctx, store } = makeCtx();
    const repo = new RepoDO(ctx, r2env);
    let leasesAtPush: string[] = [];
    let leasesAtRecord: string[] = [];
    vi.mocked(batchMergeStagedTrees).mockImplementationOnce(async () => {
      leasesAtPush = leases(store);
      return { success: true, data: [{ changeId: "chg_1", merged: true, commit: "r2-commit" }] };
    });
    vi.mocked(markChangeMerged).mockImplementationOnce(async () => {
      leasesAtRecord = leases(store);
      return { success: true, data: { transitioned: true } };
    });
    expect(await repo.mergeViaR2("chg_1")).toMatchObject({ success: true, commit: "r2-commit" });
    expect(leasesAtPush).toHaveLength(1);
    expect(leasesAtRecord).toEqual(leasesAtPush);
    expect(leases(store)).toEqual([]);
  });

  it("drops the lease when the push fails", async () => {
    const { ctx, store } = makeCtx();
    vi.mocked(batchMergeStagedTrees).mockResolvedValueOnce({
      success: false,
      // biome-ignore lint/suspicious/noExplicitAny: minimal error stub
      error: new Error("push rejected") as any,
    });
    const outcome = await new RepoDO(ctx, r2env).mergeViaR2("chg_1");
    expect(outcome).toMatchObject({ success: false, error: "push rejected" });
    expect(leases(store)).toEqual([]);
  });

  it("keeps the lease when the push landed but the status write failed, and warns", async () => {
    const { ctx, store } = makeCtx();
    vi.mocked(batchMergeStagedTrees).mockResolvedValueOnce({
      success: true,
      data: [{ changeId: "chg_1", merged: true, commit: "r2-commit" }],
    });
    vi.mocked(markChangeMerged).mockResolvedValueOnce({
      success: false,
      // biome-ignore lint/suspicious/noExplicitAny: minimal error stub
      error: new Error("D1 unavailable") as any,
    });
    const outcome = await new RepoDO(ctx, r2env).mergeViaR2("chg_1");
    expect(outcome).toMatchObject({ success: false, error: "D1 unavailable" });
    // main moved, but the change is not recorded: the lease stays until its TTL.
    expect(leases(store)).toHaveLength(1);
    expect(await new RepoDO(ctx, r2env).settleMerges(0)).toEqual({ settled: false, pending: 1 });
  });

  it("keeps the lease when the status write throws after the push", async () => {
    const { ctx, store } = makeCtx();
    vi.mocked(batchMergeStagedTrees).mockResolvedValueOnce({
      success: true,
      data: [{ changeId: "chg_1", merged: true, commit: "r2-commit" }],
    });
    vi.mocked(markChangeMerged).mockRejectedValueOnce(new Error("D1 threw"));
    await expect(new RepoDO(ctx, r2env).mergeViaR2("chg_1")).rejects.toThrow("D1 threw");
    expect(leases(store)).toHaveLength(1);
  });

  it("stops for a freeze at its turn, before the batch", async () => {
    const { ctx, store } = makeCtx();
    vi.mocked(frozenMergeOutcome).mockResolvedValue(FROZEN);
    expect(await new RepoDO(ctx, r2env).mergeViaR2("chg_1")).toEqual(FROZEN);
    expect(batchMergeStagedTrees).not.toHaveBeenCalled();
    expect(leases(store)).toEqual([]);
  });
});

describe("beginMergeLanding", () => {
  function envWith(stub: unknown): Env {
    return {
      ...env,
      REPO_DO: { idFromName: (name: string) => name, get: () => stub },
    } as unknown as Env;
  }

  it("reads the freeze alone when REPO_DO is not bound", async () => {
    const open = await beginMergeLanding(env, logger, "proj_1");
    expect(open.ok).toBe(true);
    if (open.ok) await open.landing.end();

    vi.mocked(frozenMergeOutcome).mockResolvedValueOnce(FROZEN);
    expect(await beginMergeLanding(env, logger, "proj_1")).toEqual({ ok: false, outcome: FROZEN });
    expect(repoDoStub(env, "proj_1")).toBeUndefined();
  });

  it("takes the lease from the project's RepoDO, and ends it", async () => {
    const { ctx, store } = makeCtx();
    const repo = new RepoDO(ctx, env);
    const begun = await beginMergeLanding(envWith(repo), logger, "proj_1");
    if (!begun.ok) throw new Error("expected a lease");
    expect(leases(store)).toHaveLength(1);
    await begun.landing.end();
    expect(leases(store)).toEqual([]);
  });

  it("passes on the RepoDO's refusal", async () => {
    const stub = { beginLanding: vi.fn(async () => FROZEN), endLanding: vi.fn() };
    expect(await beginMergeLanding(envWith(stub), logger, "proj_1")).toEqual({
      ok: false,
      outcome: FROZEN,
    });
  });

  it("refuses the merge when the lease cannot be taken", async () => {
    const stub = {
      beginLanding: vi.fn(async () => {
        throw new Error("DO unreachable");
      }),
      endLanding: vi.fn(),
    };
    const begun = await beginMergeLanding(envWith(stub), logger, "proj_1");
    expect(begun).toMatchObject({ ok: false, outcome: { code: "MERGE_FREEZE_UNVERIFIABLE" } });
    expect(logger.error).toHaveBeenCalled();
  });

  it("never throws from end, and leaves a lease it could not end to its TTL", async () => {
    const stub = {
      beginLanding: vi.fn(async () => ({ token: "t1" })),
      endLanding: vi.fn(async () => {
        throw new Error("DO unreachable");
      }),
    };
    const begun = await beginMergeLanding(envWith(stub), logger, "proj_1");
    if (!begun.ok) throw new Error("expected a lease");
    await expect(begun.landing.end()).resolves.toBeUndefined();
    expect(stub.endLanding).toHaveBeenCalledWith("t1");
    expect(logger.warn).toHaveBeenCalled();
  });

  it("finishMergeLanding ends the lease unless the merge pushed and was not recorded", async () => {
    const end = vi.fn(async () => {});
    await finishMergeLanding({ end }, logger, { pushed: false, recorded: false });
    expect(end).toHaveBeenCalledTimes(1);
    await finishMergeLanding({ end }, logger, { pushed: true, recorded: true });
    expect(end).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalled();

    await finishMergeLanding({ end }, logger, { pushed: true, recorded: false }, { changeId: "c" });
    expect(end).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("keeping its landing lease"),
      expect.objectContaining({ changeId: "c", leaseTtlMs: LANDING_LEASE_TTL_MS }),
    );
  });

  it("knows the freeze's own codes", () => {
    expect(isFreezeCode("MERGE_FROZEN")).toBe(true);
    expect(isFreezeCode("MERGE_FREEZE_UNVERIFIABLE")).toBe(true);
    expect(isFreezeCode("STALE_WORKSPACE")).toBe(false);
    expect(isFreezeCode(undefined)).toBe(false);
  });
});

describe("MergeQueue under a lease", () => {
  it("takes a lease on the project's RepoDO just before its push, and holds it until recorded", async () => {
    const { ctx, store } = makeCtx();
    const repo = new RepoDO(ctx, env);
    const queueEnv = {
      ...env,
      REPO_DO: { idFromName: (name: string) => name, get: () => repo },
    } as unknown as Env;
    let leasesAtPush: string[] = [];
    let leasesAtRecord: string[] = [];
    vi.mocked(mergeWorkspaceIntoProject).mockImplementationOnce(async () => {
      leasesAtPush = leases(store);
      return { success: true, data: "merge-commit" };
    });
    vi.mocked(markChangeMerged).mockImplementationOnce(async () => {
      leasesAtRecord = leases(store);
      return { success: true, data: { transitioned: true } };
    });
    const queue = new MergeQueue({} as DurableObjectState, queueEnv);
    expect(await queue.merge("chg_1")).toMatchObject({ success: true, commit: "merge-commit" });
    expect(leasesAtPush).toHaveLength(1);
    expect(leasesAtRecord).toEqual(leasesAtPush);
    expect(leases(store)).toEqual([]);
  });

  it("stops at the lease when frozen, and drops the lease when the push fails", async () => {
    const { ctx, store } = makeCtx();
    const queueEnv = {
      ...env,
      REPO_DO: { idFromName: (name: string) => name, get: () => new RepoDO(ctx, env) },
    } as unknown as Env;
    const queue = new MergeQueue({} as DurableObjectState, queueEnv);

    vi.mocked(frozenMergeOutcome).mockResolvedValueOnce(FROZEN);
    expect(await queue.merge("chg_1")).toEqual(FROZEN);
    expect(mergeWorkspaceIntoProject).not.toHaveBeenCalled();

    vi.mocked(mergeWorkspaceIntoProject).mockResolvedValueOnce({
      success: false,
      // biome-ignore lint/suspicious/noExplicitAny: minimal error stub
      error: Object.assign(new Error("stale"), { code: "STALE_WORKSPACE" }) as any,
    });
    expect(await queue.merge("chg_1")).toEqual({
      success: false,
      error: "stale",
      code: "STALE_WORKSPACE",
    });
    expect(markChangeMerged).not.toHaveBeenCalled();
    expect(leases(store)).toEqual([]);
  });

  it("keeps the lease when the push landed but the change was not recorded", async () => {
    const { ctx, store } = makeCtx();
    const queueEnv = {
      ...env,
      REPO_DO: { idFromName: (name: string) => name, get: () => new RepoDO(ctx, env) },
    } as unknown as Env;
    const queue = new MergeQueue({} as DurableObjectState, queueEnv);
    vi.mocked(markChangeMerged).mockResolvedValueOnce({
      success: false,
      // biome-ignore lint/suspicious/noExplicitAny: minimal error stub
      error: new Error("D1 unavailable") as any,
    });
    expect(await queue.merge("chg_1")).toEqual({ success: false, error: "D1 unavailable" });
    expect(leases(store)).toHaveLength(1);

    // A status write that throws after the push keeps its lease too.
    vi.mocked(markChangeMerged).mockRejectedValueOnce(new Error("D1 threw"));
    expect(await queue.merge("chg_1")).toMatchObject({ success: false, error: "D1 threw" });
    expect(leases(store)).toHaveLength(2);
  });
});
