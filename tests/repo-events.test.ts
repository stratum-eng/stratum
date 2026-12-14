import { describe, expect, it, vi } from "vitest";
import {
  type RepoEventDeps,
  comparableSourceUrl,
  handleRepoEvent,
  parseRepoImportedEvent,
  parseRepoPushedEvent,
  startPushEvaluation,
} from "../src/events/repo-events";
import { cacheEvaluatedDiff } from "../src/services/change-diff";
import { claimChangeDiffRefresh, readChangeDiffCache } from "../src/storage/change-diff-cache";
import { writeRepoSnapshot } from "../src/storage/repo-snapshot";
import type { Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const HOST = "https://acct.artifacts.cloudflare.net/git/stratum-prod";
const A = "a".repeat(40);
const B = "b".repeat(40);

const PROJECT: ProjectEntry = {
  id: "proj-1",
  name: "app",
  slug: "app",
  namespace: "@acme",
  ownerId: "usr_1",
  ownerType: "user",
  remote: `${HOST}/acme__app.git`,
  createdAt: "2026-12-01T00:00:00.000Z",
};

function pushed(repoName: string, ref = "refs/heads/main", after = A) {
  return {
    type: "cf.artifacts.repo.pushed",
    source: { type: "artifacts.repo", namespace: "stratum-prod", repoName },
    payload: { ref, before: "0".repeat(40), after, commits: [] },
    metadata: { eventSchemaVersion: 1 },
  };
}

function diffData(workspaceOid: string) {
  return {
    diff: "diff --git a/x b/x\n",
    workspaceOid,
    workspaceTreeOid: "t".repeat(40),
    workspaceSha: workspaceOid,
    baseOid: "c".repeat(40),
    mergeBaseOid: "c".repeat(40),
    behindBy: 0,
    commits: [],
  };
}

function setup(opts: { changeStatus?: string; project?: Partial<ProjectEntry> } = {}) {
  const kv = makeFakeKV();
  const { db, raw } = makeSqliteD1();
  const project = { ...PROJECT, ...opts.project };
  kv.store.set(`project:${project.namespace}:${project.slug}`, JSON.stringify(project));
  kv.store.set(
    `workspace:${project.id}:fix-retries`,
    JSON.stringify({
      name: "fix-retries",
      remote: `${HOST}/fix-retries.git`,
      parent: project.id,
      createdAt: "2026-12-10T00:00:00.000Z",
    }),
  );
  if (opts.changeStatus) {
    raw
      .prepare(
        "INSERT INTO changes (id, project, project_id, workspace, status) VALUES ('chg_1', '@acme/app', ?, 'fix-retries', ?)",
      )
      .run(project.id, opts.changeStatus);
  }
  const deps = {
    workspaceDiff: vi.fn(async () => ({ success: true as const, data: diffData(A) })),
    // The real write, so a second event sees the cache.
    cacheEvaluatedDiff: vi.fn(cacheEvaluatedDiff),
    writeSnapshotFromRepo: vi.fn(async () => ({ fileCount: 3, persisted: true })),
    requestPushMirror: vi.fn(async () => {}),
    readLiveTip: vi.fn(async (): Promise<string | null> => null),
    finishImport: vi.fn(async (): Promise<"completed" | "cancelled" | "failed"> => "completed"),
  };
  const env = { STATE: kv, DB: db, ARTIFACTS: {} } as unknown as Env;
  return { env, kv, raw, deps: deps as unknown as RepoEventDeps & typeof deps };
}

describe("parseRepoPushedEvent", () => {
  it("reads the documented pushed event", () => {
    expect(parseRepoPushedEvent(pushed("acme__app"))).toEqual({
      repoName: "acme__app",
      ref: "refs/heads/main",
      after: A,
    });
  });

  it("ignores other event types and malformed fields", () => {
    expect(parseRepoPushedEvent({ ...pushed("x"), type: "cf.artifacts.repo.cloned" })).toBeNull();
    expect(parseRepoPushedEvent(pushed("../etc"))).toBeNull();
    expect(parseRepoPushedEvent(pushed("ok", "main"))).toBeNull();
    expect(parseRepoPushedEvent(pushed("ok", "refs/heads/main", "not-a-sha"))).toBeNull();
    expect(parseRepoPushedEvent(pushed("ok", `refs/${"x".repeat(2000)}`))).toBeNull();
    expect(parseRepoPushedEvent(null)).toBeNull();
    expect(parseRepoPushedEvent("cf.artifacts.repo.pushed")).toBeNull();
  });
});

describe("handleRepoEvent: a project push", () => {
  it("rewrites the snapshot and requests the push mirror for the default branch", async () => {
    const { env, deps } = setup();
    const outcome = await handleRepoEvent(env, pushed("acme__app"), deps, logger);
    expect(outcome).toEqual({ kind: "project", projectId: "proj-1", snapshot: true, mirror: true });
    expect(deps.writeSnapshotFromRepo).toHaveBeenCalledWith(
      env.STATE,
      env.ARTIFACTS,
      { remote: PROJECT.remote, namespace: "@acme", slug: "app", defaultBranch: "main" },
      logger,
      // Never a clone on a push: that holds the whole repository in the Worker.
      { cloneFallback: false },
    );
    expect(deps.requestPushMirror).toHaveBeenCalledWith(env, logger, "proj-1", "repo push event");
  });

  it("follows the project's own default branch", async () => {
    const { env, deps } = setup({ project: { sourceDefaultBranch: "trunk" } });
    const main = await handleRepoEvent(env, pushed("acme__app"), deps, logger);
    expect(main.kind).toBe("ignored");
    const trunk = await handleRepoEvent(env, pushed("acme__app", "refs/heads/trunk"), deps, logger);
    expect(trunk.kind).toBe("project");
  });

  it("ignores another branch, a tag and a project whose import is running", async () => {
    const { env, deps } = setup();
    for (const ref of ["refs/heads/feature", "refs/tags/v1"]) {
      expect((await handleRepoEvent(env, pushed("acme__app", ref), deps, logger)).kind).toBe(
        "ignored",
      );
    }
    const importing = setup({ project: { importCompleted: false } });
    const outcome = await handleRepoEvent(
      importing.env,
      pushed("acme__app"),
      importing.deps,
      logger,
    );
    expect(outcome).toEqual({ kind: "ignored", reason: "project import still running" });
    expect(importing.deps.writeSnapshotFromRepo).not.toHaveBeenCalled();
    expect(importing.deps.requestPushMirror).not.toHaveBeenCalled();
    expect(deps.writeSnapshotFromRepo).not.toHaveBeenCalled();
    expect(deps.requestPushMirror).not.toHaveBeenCalled();
  });

  /** A snapshot write that stores `sha` as the head, then answers `persisted`. */
  function storing(kv: ReturnType<typeof setup>["kv"], sha: string, persisted = true) {
    return async () => {
      await writeRepoSnapshot(
        kv,
        PROJECT,
        {
          files: [],
          commits: [{ sha, message: sha.slice(0, 1), author: "x", timestamp: "" }],
          readme: null,
        } as never,
        logger,
      );
      return { fileCount: 0, persisted };
    };
  }

  it("writes again when an older instance stored its snapshot after a newer one", async () => {
    const { env, kv, deps } = setup();
    // This instance's first write landed on the older tip A while the branch
    // is at B; the second reads B.
    deps.writeSnapshotFromRepo
      .mockImplementationOnce(storing(kv, A))
      .mockImplementationOnce(storing(kv, B));
    deps.readLiveTip.mockResolvedValue(B);
    await handleRepoEvent(env, pushed("acme__app", "refs/heads/main", A), deps, logger);
    expect(deps.readLiveTip).toHaveBeenCalledWith(env, PROJECT.remote, "main", logger);
    expect(deps.writeSnapshotFromRepo).toHaveBeenCalledTimes(2);
  });

  it("checks again after a rewrite, and stops after three writes (SI-152)", async () => {
    const { env, kv, deps } = setup();
    // Every write is overtaken: the snapshot keeps landing on A.
    deps.writeSnapshotFromRepo.mockImplementation(storing(kv, A));
    deps.readLiveTip.mockResolvedValue(B);
    const outcome = await handleRepoEvent(env, pushed("acme__app"), deps, logger);
    expect(deps.writeSnapshotFromRepo).toHaveBeenCalledTimes(3);
    expect(outcome).toMatchObject({ kind: "project", snapshot: true });
  });

  it("reports a snapshot KV write that failed, and still requests the mirror (SI-152)", async () => {
    const { env, kv, deps } = setup();
    deps.writeSnapshotFromRepo.mockImplementation(storing(kv, B, false));
    deps.readLiveTip.mockResolvedValue(B);
    const outcome = await handleRepoEvent(env, pushed("acme__app"), deps, logger);
    expect(outcome).toMatchObject({ kind: "project", snapshot: false, mirror: true });
    expect(deps.requestPushMirror).toHaveBeenCalledTimes(1);
  });

  it("writes once when the stored snapshot is already the live tip", async () => {
    const { env, kv, deps } = setup();
    deps.writeSnapshotFromRepo.mockImplementation(async () => {
      await writeRepoSnapshot(
        kv,
        PROJECT,
        {
          files: [],
          commits: [{ sha: B, message: "b", author: "x", timestamp: "" }],
          readme: null,
        } as never,
        logger,
      );
      return { fileCount: 0, persisted: true };
    });
    deps.readLiveTip.mockResolvedValue(B);
    await handleRepoEvent(env, pushed("acme__app", "refs/heads/main", A), deps, logger);
    expect(deps.writeSnapshotFromRepo).toHaveBeenCalledTimes(1);
  });

  it("does nothing when the stored project's remote is a different repo", async () => {
    const { env, deps } = setup({ project: { remote: `${HOST}/someone-else.git` } });
    const outcome = await handleRepoEvent(env, pushed("acme__app"), deps, logger);
    expect(outcome.kind).toBe("ignored");
    expect(deps.requestPushMirror).not.toHaveBeenCalled();
  });

  it("is safe to repeat: a duplicate event repeats only idempotent work", async () => {
    const { env, deps } = setup();
    await handleRepoEvent(env, pushed("acme__app"), deps, logger);
    await handleRepoEvent(env, pushed("acme__app"), deps, logger);
    expect(deps.writeSnapshotFromRepo).toHaveBeenCalledTimes(2);
    expect(deps.requestPushMirror).toHaveBeenCalledTimes(2);
  });
});

describe("handleRepoEvent: a workspace push", () => {
  it("gives the refresh claim back once the diff is cached, so the page can claim it (SI-152)", async () => {
    const { env, kv, deps } = setup({ changeStatus: "open" });
    await handleRepoEvent(env, pushed("fix-retries"), deps, logger);
    expect(await claimChangeDiffRefresh(kv, "proj-1", "main", A, logger)).toBe(true);
  });

  it("builds and stores the open change's diff, so the page's first view is a hit", async () => {
    const { env, kv, deps } = setup({ changeStatus: "open" });
    const outcome = await handleRepoEvent(env, pushed("fix-retries"), deps, logger);
    expect(outcome).toEqual({
      kind: "workspace",
      projectId: "proj-1",
      workspace: "fix-retries",
      diff: "built",
    });
    expect(deps.workspaceDiff).toHaveBeenCalledWith(env, logger, {
      project: expect.objectContaining({ id: "proj-1" }),
      workspaceRemote: `${HOST}/fix-retries.git`,
    });
    expect(await readChangeDiffCache(kv, "proj-1", "main", A, logger)).not.toBeNull();
  });

  it("does not build twice for a duplicated event", async () => {
    const { env, deps } = setup({ changeStatus: "open" });
    await handleRepoEvent(env, pushed("fix-retries"), deps, logger);
    const again = await handleRepoEvent(env, pushed("fix-retries"), deps, logger);
    expect(again).toMatchObject({ diff: "cached" });
    expect(deps.workspaceDiff).toHaveBeenCalledTimes(1);
  });

  it("reads the live tips, so an older event arriving late caches the current diff", async () => {
    const { env, kv, deps } = setup({ changeStatus: "open" });
    deps.workspaceDiff.mockResolvedValue({ success: true, data: diffData(B) });
    await handleRepoEvent(env, pushed("fix-retries", "refs/heads/main", A), deps, logger);
    expect(await readChangeDiffCache(kv, "proj-1", "main", B, logger)).not.toBeNull();
  });

  it("leaves an evaluating change to its evaluation, which stores the same diff", async () => {
    const { env, deps } = setup({ changeStatus: "evaluating" });
    const outcome = await handleRepoEvent(env, pushed("fix-retries"), deps, logger);
    expect(outcome).toMatchObject({ diff: "skipped" });
    expect(deps.workspaceDiff).not.toHaveBeenCalled();
  });

  it("finds the owning project past any number of stale same-named rows elsewhere", async () => {
    const { env, kv, raw, deps } = setup({ changeStatus: "open" });
    // Newer unfinished changes from a same-named workspace in six other
    // projects, whose stored workspace is not this repo.
    for (let i = 0; i < 6; i++) {
      raw
        .prepare(
          "INSERT INTO changes (id, project, project_id, workspace, status, created_at) VALUES (?, ?, ?, 'fix-retries', 'open', '2026-01-01 00:00:00')",
        )
        .run(`chg_old_${i}`, `@other/p${i}`, `proj-old-${i}`);
    }
    raw.prepare("UPDATE changes SET created_at = '2025-01-01 00:00:00' WHERE id = 'chg_1'").run();
    const outcome = await handleRepoEvent(env, pushed("fix-retries"), deps, logger);
    expect(outcome).toMatchObject({ kind: "workspace", projectId: "proj-1", diff: "built" });
    expect(await readChangeDiffCache(kv, "proj-1", "main", A, logger)).not.toBeNull();
  });

  it("does nothing for a workspace with no unfinished change, or an unknown repo", async () => {
    const merged = setup({ changeStatus: "merged" });
    expect(
      (await handleRepoEvent(merged.env, pushed("fix-retries"), merged.deps, logger)).kind,
    ).toBe("ignored");
    const none = setup();
    expect((await handleRepoEvent(none.env, pushed("nobody"), none.deps, logger)).kind).toBe(
      "ignored",
    );
    expect(merged.deps.workspaceDiff).not.toHaveBeenCalled();
  });

  it("skips quietly when the diff cannot be built; the page builds it on view", async () => {
    const { env, kv, deps } = setup({ changeStatus: "open" });
    deps.workspaceDiff.mockResolvedValue({
      success: false,
      error: Object.assign(new Error("boom"), { code: "GIT_ERROR" }),
    } as never);
    const outcome = await handleRepoEvent(env, pushed("fix-retries"), deps, logger);
    expect(outcome).toMatchObject({ diff: "skipped" });
    expect(await readChangeDiffCache(kv, "proj-1", "main", A, logger)).toBeNull();
  });

  it("ignores an event that is not a push", async () => {
    const { env, deps } = setup({ changeStatus: "open" });
    const outcome = await handleRepoEvent(env, { type: "cf.artifacts.repo.fetched" }, deps, logger);
    expect(outcome.kind).toBe("ignored");
  });
});

describe("RepoEventsWorkflow", () => {
  it("handles the event payload in one retried step", async () => {
    const { RepoEventsWorkflow } = await import("../src/workflows/repo-events");
    const { env } = setup();
    const workflow = new RepoEventsWorkflow({} as ExecutionContext, env);
    const step = {
      do: vi.fn(async (_name: string, _config: unknown, callback: () => Promise<unknown>) =>
        callback(),
      ),
    };
    const outcome = await workflow.run(
      {
        payload: { type: "cf.artifacts.repo.cloned" },
        timestamp: new Date(),
        instanceId: "i",
        workflowName: "stratum-repo-events",
      },
      step as never,
    );
    expect(outcome).toEqual({ kind: "ignored", reason: "not an event this handler reads" });
    expect(step.do).toHaveBeenCalledTimes(1);
    expect(step.do.mock.calls[0]?.[1]).toMatchObject({ retries: { limit: 2 } });
  });
});

// --- SI-150: evaluate on push ---------------------------------------------------

describe("handleRepoEvent: evaluateOnPush", () => {
  function evalSetup(
    opts: { evaluatedSha?: string; status?: string; enabled?: boolean; live?: string | null } = {},
  ) {
    const ctx = setup({ changeStatus: opts.status ?? "accepted" });
    ctx.raw
      .prepare(
        "UPDATE changes SET created_by_user_id = 'usr_author', evaluated_sha = ? WHERE id = 'chg_1'",
      )
      .run(opts.evaluatedSha ?? B);
    const send = vi.fn(async () => {});
    const env = { ...ctx.env, EVALUATION_QUEUE: { send } } as unknown as Env;
    const evaluateOnPushEnabled = vi.fn(async () => opts.enabled ?? true);
    const startPushEvaluation = vi.fn(async () => true);
    ctx.deps.readLiveTip.mockResolvedValue(opts.live === undefined ? A : opts.live);
    const deps = { ...ctx.deps, evaluateOnPushEnabled, startPushEvaluation };
    return { ...ctx, env, send, deps };
  }

  it("starts an evaluation of the pushed revision for the change's author when the policy asks", async () => {
    const { env, deps } = evalSetup();
    const outcome = await handleRepoEvent(env, pushed("fix-retries"), deps, logger);
    expect(outcome).toEqual({
      kind: "workspace",
      projectId: "proj-1",
      workspace: "fix-retries",
      diff: "skipped",
      evaluation: "started",
    });
    expect(deps.startPushEvaluation).toHaveBeenCalledWith(env, logger, "chg_1", "usr_author");
    // The evaluation builds and stores the diff itself.
    expect(deps.workspaceDiff).not.toHaveBeenCalled();
  });

  it("is off unless the base branch's policy turns it on", async () => {
    const { env, deps } = evalSetup({ enabled: false });
    const outcome = await handleRepoEvent(env, pushed("fix-retries"), deps, logger);
    expect(outcome).toMatchObject({ diff: "built" });
    expect(outcome).not.toHaveProperty("evaluation");
    expect(deps.startPushEvaluation).not.toHaveBeenCalled();
  });

  it("spends nothing on a revision already evaluated, or a change already being evaluated", async () => {
    const same = evalSetup({ evaluatedSha: A });
    await handleRepoEvent(same.env, pushed("fix-retries"), same.deps, logger);
    expect(same.deps.startPushEvaluation).not.toHaveBeenCalled();
    expect(same.deps.evaluateOnPushEnabled).not.toHaveBeenCalled();
    const running = evalSetup({ status: "evaluating" });
    await handleRepoEvent(running.env, pushed("fix-retries"), running.deps, logger);
    expect(running.deps.startPushEvaluation).not.toHaveBeenCalled();
  });

  it("leaves a stale event to the later push: the workspace has moved past it", async () => {
    const { env, deps } = evalSetup({ live: B });
    await handleRepoEvent(env, pushed("fix-retries", "refs/heads/main", A), deps, logger);
    expect(deps.startPushEvaluation).not.toHaveBeenCalled();
  });

  it("starts nothing without an evaluation queue", async () => {
    const ctx = evalSetup();
    const env = { ...ctx.env, EVALUATION_QUEUE: undefined } as unknown as Env;
    await handleRepoEvent(env, pushed("fix-retries"), ctx.deps, logger);
    expect(ctx.deps.startPushEvaluation).not.toHaveBeenCalled();
    expect(ctx.deps.evaluateOnPushEnabled).not.toHaveBeenCalled();
  });

  it("begins a run in the author's name and queues it", async () => {
    const { env, raw, send } = evalSetup();
    expect(await startPushEvaluation(env, logger, "chg_1", "usr_author")).toBe(true);
    const row = raw
      .prepare("SELECT status, eval_requested_by, eval_run_id FROM changes WHERE id = 'chg_1'")
      .get() as { status: string; eval_requested_by: string; eval_run_id: string };
    expect(row).toMatchObject({ status: "evaluating", eval_requested_by: "usr_author" });
    expect(send).toHaveBeenCalledWith({
      type: "change.evaluate",
      changeId: "chg_1",
      runId: row.eval_run_id,
    });
  });

  it("does not begin a run on a change that finished in the meantime", async () => {
    const { env, raw, send } = evalSetup({ status: "merged" });
    expect(await startPushEvaluation(env, logger, "chg_1", "usr_author")).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(
      (raw.prepare("SELECT status FROM changes WHERE id = 'chg_1'").get() as { status: string })
        .status,
    ).toBe("merged");
  });
});

// --- SI-150: imported events ---------------------------------------------------

const SOURCE = "https://github.com/acme/app";

function imported(
  repoName: string,
  payload: Record<string, unknown> = { sourceUrl: `${SOURCE}.git`, branch: "main" },
  eventTimestamp = "2026-12-12T10:05:00.000Z",
) {
  return {
    type: "cf.artifacts.repo.imported",
    source: { type: "artifacts", namespace: "stratum-prod", repoName },
    payload: { repoId: "r1", defaultBranch: "main", ...payload },
    metadata: { eventSchemaVersion: 1, eventTimestamp },
  };
}

function importSetup(
  job: { status: string; startedAt?: string; branch?: string; sourceUrl?: string } | null,
  failure?: string,
) {
  const ctx = setup({ project: { importCompleted: false } });
  if (job) {
    const started = job.startedAt ?? "2026-12-12T10:00:00.000Z";
    ctx.raw
      .prepare(
        "INSERT INTO import_jobs (id, project_id, namespace, slug, status, source_url, branch, started_at, updated_at, version) VALUES ('imp_1', 'proj-1', '@acme', 'app', ?, ?, ?, ?, ?, 1)",
      )
      .run(job.status, job.sourceUrl ?? SOURCE, job.branch ?? "main", started, started);
  }
  if (failure) {
    ctx.raw
      .prepare(
        "INSERT INTO failed_imports (import_id, namespace, slug, error_type, error_message) VALUES ('imp_1', '@acme', 'app', ?, 'x')",
      )
      .run(failure);
  }
  ctx.deps.readLiveTip.mockResolvedValue(A);
  const status = () =>
    (
      ctx.raw.prepare("SELECT status FROM import_jobs WHERE id = 'imp_1'").get() as {
        status: string;
      }
    ).status;
  return { ...ctx, status };
}

describe("parseRepoImportedEvent", () => {
  it("reads the documented imported event", () => {
    expect(parseRepoImportedEvent(imported("acme__app"))).toEqual({
      repoName: "acme__app",
      sourceUrl: `${SOURCE}.git`,
      branch: "main",
      sentAt: Date.parse("2026-12-12T10:05:00.000Z"),
    });
  });

  it("refuses an event without its source, branch or time, other types and bad names", () => {
    expect(parseRepoImportedEvent(imported("acme__app", { sourceUrl: 7 }))).toBeNull();
    expect(parseRepoImportedEvent(imported("acme__app", { branch: "" }))).toBeNull();
    expect(parseRepoImportedEvent(imported("acme__app", { sourceUrl: SOURCE }))).toBeNull();
    expect(parseRepoImportedEvent(imported("acme__app", undefined, "x"))).toBeNull();
    expect(
      parseRepoImportedEvent({ ...imported("acme__app"), type: "cf.artifacts.repo.created" }),
    ).toBeNull();
    expect(parseRepoImportedEvent(imported("../etc"))).toBeNull();
    expect(parseRepoImportedEvent(null)).toBeNull();
  });
});

describe("comparableSourceUrl", () => {
  it("compares what names the repository", () => {
    expect(comparableSourceUrl("https://GitHub.com/acme/app.git/")).toBe("github.com/acme/app");
    expect(comparableSourceUrl("https://someone@github.com/acme/app?x=1#y")).toBe(
      "github.com/acme/app",
    );
    expect(comparableSourceUrl("git@github.com:acme/app.git")).toBeNull();
    expect(comparableSourceUrl("file:///etc/passwd")).toBeNull();
  });
});

describe("handleRepoEvent: a project import (SI-150)", () => {
  it("finishes an import whose job gave up waiting, once, after claiming its row", async () => {
    const { env, deps, status } = importSetup({ status: "failed" }, "TIMEOUT");
    const outcome = await handleRepoEvent(env, imported("acme__app"), deps, logger);
    expect(outcome).toEqual({ kind: "import", projectId: "proj-1", action: "completed" });
    expect(deps.readLiveTip).toHaveBeenCalledWith(env, PROJECT.remote, "main", logger);
    expect(deps.finishImport).toHaveBeenCalledWith(env, {
      importId: "imp_1",
      project: expect.objectContaining({ id: "proj-1" }),
      remote: PROJECT.remote,
      githubUrl: SOURCE,
      sourceUrl: SOURCE,
      branch: "main",
      startedAt: Date.parse("2026-12-12T10:00:00.000Z"),
    });
    expect(status()).toBe("processing");
    // A second delivery finds the row claimed and leaves it alone.
    const again = await handleRepoEvent(env, imported("acme__app"), deps, logger);
    expect(again).toEqual({ kind: "import", projectId: "proj-1", action: "running" });
    expect(deps.finishImport).toHaveBeenCalledTimes(1);
  });

  it("leaves a running import to its job, and a settled one alone", async () => {
    const running = importSetup({ status: "cloning", startedAt: new Date().toISOString() });
    const soon = imported("acme__app", undefined, new Date(Date.now() + 60_000).toISOString());
    expect(await handleRepoEvent(running.env, soon, running.deps, logger)).toEqual({
      kind: "import",
      projectId: "proj-1",
      action: "running",
    });
    for (const settled of ["completed", "cancelled"]) {
      const s = importSetup({ status: settled });
      const outcome = await handleRepoEvent(s.env, imported("acme__app"), s.deps, logger);
      expect(outcome.kind).toBe("ignored");
      expect(s.deps.finishImport).not.toHaveBeenCalled();
    }
    expect(running.deps.finishImport).not.toHaveBeenCalled();
  });

  it("ignores a project already imported, an unknown repo and a project with no job", async () => {
    const done = setup();
    expect((await handleRepoEvent(done.env, imported("acme__app"), done.deps, logger)).kind).toBe(
      "ignored",
    );
    const none = importSetup(null);
    expect((await handleRepoEvent(none.env, imported("acme__app"), none.deps, logger)).kind).toBe(
      "ignored",
    );
    expect((await handleRepoEvent(none.env, imported("other__repo"), none.deps, logger)).kind).toBe(
      "ignored",
    );
    expect(none.deps.finishImport).not.toHaveBeenCalled();
  });

  it("does not take over an import refused after the repo was imported", async () => {
    const { env, deps, status } = importSetup({ status: "failed" }, "UNSUPPORTED_CONTENT");
    const outcome = await handleRepoEvent(env, imported("acme__app"), deps, logger);
    expect(outcome.kind).toBe("ignored");
    expect(status()).toBe("failed");
  });

  it("checks the event against the job: its age, branch and source", async () => {
    const cases = [
      imported("acme__app", { sourceUrl: SOURCE, branch: "main" }, "2026-12-12T09:00:00.000Z"),
      imported("acme__app", { sourceUrl: SOURCE, branch: "dev" }),
      imported("acme__app", { sourceUrl: "https://github.com/evil/app", branch: "main" }),
    ];
    for (const event of cases) {
      const { env, deps, status } = importSetup({ status: "failed" }, "TIMEOUT");
      expect((await handleRepoEvent(env, event, deps, logger)).kind).toBe("ignored");
      expect(deps.finishImport).not.toHaveBeenCalled();
      expect(status()).toBe("failed");
    }
  });

  it("treats a job stalled past the threshold as failed, so it can be finished", async () => {
    const { env, deps } = importSetup({ status: "cloning" });
    const outcome = await handleRepoEvent(env, imported("acme__app"), deps, logger);
    expect(outcome).toEqual({ kind: "import", projectId: "proj-1", action: "completed" });
  });

  it("leaves a stalled job alone when the event is not about it", async () => {
    const { env, deps, status } = importSetup({ status: "cloning" });
    const stale = imported(
      "acme__app",
      { sourceUrl: SOURCE, branch: "main" },
      "2026-12-12T09:00:00.000Z",
    );
    expect((await handleRepoEvent(env, stale, deps, logger)).kind).toBe("ignored");
    expect(status()).toBe("cloning");
  });

  it("hands the claim back when a newer import starts before it lands", async () => {
    const { env, deps, raw, status } = importSetup({ status: "failed" }, "TIMEOUT");
    deps.readLiveTip.mockImplementation(async () => {
      raw
        .prepare(
          "INSERT INTO import_jobs (id, project_id, namespace, slug, status, source_url, branch, started_at, updated_at, version) VALUES ('imp_2', 'proj-1', '@acme', 'app', 'cloning', ?, 'main', '2026-12-12T10:06:00.000Z', '2026-12-12T10:06:00.000Z', 1)",
        )
        .run(SOURCE);
      return A;
    });
    const outcome = await handleRepoEvent(env, imported("acme__app"), deps, logger);
    expect(outcome.kind).toBe("ignored");
    expect(deps.finishImport).not.toHaveBeenCalled();
    expect(status()).toBe("failed");
  });

  it("does nothing when the imported branch cannot be read now", async () => {
    const { env, deps, status } = importSetup({ status: "failed" }, "TIMEOUT");
    deps.readLiveTip.mockResolvedValue(null);
    expect((await handleRepoEvent(env, imported("acme__app"), deps, logger)).kind).toBe("ignored");
    expect(status()).toBe("failed");
  });

  it("marks the import failed again when finishing it throws", async () => {
    const { env, deps, status } = importSetup({ status: "failed" }, "TIMEOUT");
    deps.finishImport.mockRejectedValue(new Error("KV down"));
    const outcome = await handleRepoEvent(env, imported("acme__app"), deps, logger);
    expect(outcome).toEqual({ kind: "import", projectId: "proj-1", action: "failed" });
    expect(status()).toBe("failed");
  });
});

describe("RepoEventsWorkflow: import events", () => {
  it("looks again after a sleep while the import job still holds the import", async () => {
    const { RepoEventsWorkflow } = await import("../src/workflows/repo-events");
    const { env } = importSetup({ status: "cloning", startedAt: new Date().toISOString() });
    const workflow = new RepoEventsWorkflow({} as ExecutionContext, env);
    const step = {
      do: vi.fn(async (_name: string, _config: unknown, callback: () => Promise<unknown>) =>
        callback(),
      ),
      sleep: vi.fn(async () => {}),
    };
    const outcome = await workflow.run(
      {
        payload: imported("acme__app", undefined, new Date(Date.now() + 60_000).toISOString()),
        timestamp: new Date(),
        instanceId: "i",
        workflowName: "stratum-repo-events",
      },
      step as never,
    );
    expect(outcome).toEqual({ kind: "import", projectId: "proj-1", action: "running" });
    expect(step.do).toHaveBeenCalledTimes(4);
    expect(step.sleep.mock.calls.map((c) => (c as unknown[])[1])).toEqual([
      "3 minutes",
      "7 minutes",
      "12 minutes",
    ]);
    const names = step.do.mock.calls.map((c) => c[0]);
    expect(new Set(names).size).toBe(names.length);
  });
});
