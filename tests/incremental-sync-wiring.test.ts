import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env, Message, MessageBatch, ProjectEntry, SyncJobMessage } from "../src/types";
import { AppError } from "../src/utils/errors";

// ---------------------------------------------------------------------------
// #190 wiring: sync call sites (queue consumer + daily cron) must go through
// the incremental syncFromGitHub for existing projects and must NOT re-run the
// destructive importFromGitHub path. artifactsRepoNameFromRemote stays REAL so
// the gate between the two paths is exercised for real.
// ---------------------------------------------------------------------------

// These suites run against a stub database with no `push_mirrors` table. The
// layer-mode guards refuse when a project's mirror state cannot be read (#417),
// so the lookup is answered here: none of these projects has a mirror.
vi.mock("../src/storage/push-mirrors", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/push-mirrors")>()),
  pushMirrorMode: vi.fn(async () => "layer" as const),
}));

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    importFromGitHub: vi.fn(),
    syncFromGitHub: vi.fn(),
  };
});

vi.mock("../src/storage/deletion", () => ({
  isTargetDeleting: vi.fn(async () => false),
}));

vi.mock("../src/storage/imports", () => ({
  // The job a message names is never gone here (SI-370).
  isImportJobGone: vi.fn(async () => false),
  isImportCancelled: vi.fn(async () => false),
  updateImportStatus: vi.fn(async () => ({ success: true, data: undefined })),
  deleteImportJob: vi.fn(async () => ({ success: true, data: undefined })),
}));

vi.mock("../src/storage/metrics", () => ({
  recordImportStarted: vi.fn(async () => {}),
  recordImportCompleted: vi.fn(async () => {}),
  recordImportFailed: vi.fn(async () => {}),
  recordImportCancelled: vi.fn(async () => {}),
}));

vi.mock("../src/storage/repo-snapshot", () => ({
  writeSnapshotFromRepo: vi.fn(async () => ({ success: true, data: undefined })),
}));

const projects = new Map<string, ProjectEntry>();

vi.mock("../src/storage/state", () => ({
  getProjectByPath: vi.fn(async (_kv: unknown, namespace: string, slug: string) => {
    const project = projects.get(`${namespace}/${slug}`);
    return project
      ? { success: true, data: project }
      : { success: false, error: new Error("not found") };
  }),
  setProject: vi.fn(async (_kv: unknown, project: ProjectEntry) => {
    projects.set(`${project.namespace}/${project.slug}`, project);
    return { success: true, data: project };
  }),
  listProjects: vi.fn(async () => ({ success: true, data: [...projects.values()] })),
}));

vi.mock("../src/storage/sync", () => ({
  recordSyncHistory: vi.fn(async () => {}),
  settleSyncStatus: vi.fn(async () => {}),
  setSyncInProgress: vi.fn(async () => ({ success: true, data: undefined })),
  getProjectProvider: vi.fn(() => null),
  getProjectSourceUrl: vi.fn((project: ProjectEntry) => project.sourceUrl || project.githubUrl),
  // Daily cron gates on an update check first; default to "updates available"
  // so the sync/import routing under test actually runs.
  checkForSyncUpdates: vi.fn(async () => ({
    success: true,
    data: { hasUpdates: true, latestCommit: "sha_latest", commitsBehind: 1 },
  })),
  updateProjectAfterSync: vi.fn(async () => ({ success: true, data: undefined })),
  updateProjectSyncError: vi.fn(async () => ({ success: true, data: undefined })),
}));

vi.mock("../src/storage/git-providers", () => ({
  getProviderFromUrl: vi.fn(() => null),
  buildAuthConfig: vi.fn(() => undefined),
  getProvider: vi.fn(),
  parseRepoUrl: vi.fn(() => null),
}));

vi.mock("../src/queue/events", () => ({
  emitEvent: vi.fn(async () => {}),
}));

vi.mock("../src/github/pr-reconcile", () => ({
  reconcilePromotedChanges: vi.fn(async () => 0),
}));

import { reconcilePromotedChanges } from "../src/github/pr-reconcile";
import { handleImportQueue } from "../src/queue/import-queue";
import { processSyncJob as processFallbackSyncJob } from "../src/routes/projects";
import { syncAllProjects } from "../src/routes/sync";
import { importFromGitHub, syncFromGitHub } from "../src/storage/git-ops";
import { isImportCancelled, updateImportStatus } from "../src/storage/imports";
import { pushMirrorMode } from "../src/storage/push-mirrors";
import { writeSnapshotFromRepo } from "../src/storage/repo-snapshot";
import { setProject } from "../src/storage/state";
import {
  recordSyncHistory,
  setSyncInProgress,
  settleSyncStatus,
  updateProjectAfterSync,
  updateProjectSyncError,
} from "../src/storage/sync";
import type { Logger } from "../src/utils/logger";

const noopLogger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => noopLogger),
} as unknown as Logger;

const ARTIFACTS_REMOTE = "https://acct.artifacts.cloudflare.net/git/stratum-prod/test__repo.git";
const LEGACY_REMOTE = "https://artifacts.example.com/repos/test__repo";
const GITHUB_URL = "https://github.com/test/repo";

function makeProject(overrides: Partial<ProjectEntry> = {}): ProjectEntry {
  return {
    id: "proj_1",
    name: "repo",
    slug: "repo",
    namespace: "@test",
    ownerId: "user_1",
    ownerType: "user",
    remote: ARTIFACTS_REMOTE,
    createdAt: new Date().toISOString(),
    githubUrl: GITHUB_URL,
    importCompleted: true,
    autoSyncEnabled: true,
    ...overrides,
  };
}

function makeEnv(): Env {
  return {
    ARTIFACTS: {
      create: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
      list: vi.fn(),
      import: vi.fn(),
    } as unknown as Env["ARTIFACTS"],
    STATE: {} as KVNamespace,
    DB: {} as D1Database,
    EVENTS_QUEUE: { send: vi.fn() } as unknown as Queue,
  } as unknown as Env;
}

function makeSyncMessage(overrides: Partial<SyncJobMessage> = {}): Message<SyncJobMessage> {
  const body: SyncJobMessage = {
    type: "github.sync",
    importId: "sync_1",
    projectId: "proj_1",
    namespace: "@test",
    slug: "repo",
    githubUrl: GITHUB_URL,
    branch: "main",
    depth: 10,
    timestamp: new Date().toISOString(),
    trigger: "webhook",
    ...overrides,
  };
  return {
    id: "msg_1",
    timestamp: new Date().toISOString(),
    body,
    ack: vi.fn(),
    retry: vi.fn(),
  } as unknown as Message<SyncJobMessage>;
}

function makeBatch(messages: Message<SyncJobMessage>[]): MessageBatch<SyncJobMessage> {
  return {
    queue: "stratum-imports",
    messages,
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as unknown as MessageBatch<SyncJobMessage>;
}

beforeEach(() => {
  projects.clear();
  vi.mocked(importFromGitHub).mockReset();
  vi.mocked(syncFromGitHub).mockReset();
  vi.mocked(setProject).mockClear();
  vi.mocked(recordSyncHistory).mockClear();
  vi.mocked(settleSyncStatus).mockClear();
  vi.mocked(setSyncInProgress).mockClear();
  vi.mocked(writeSnapshotFromRepo).mockClear();
  vi.mocked(updateImportStatus).mockClear();
  vi.mocked(updateProjectSyncError).mockClear();
  vi.mocked(updateProjectAfterSync).mockClear();
  vi.mocked(reconcilePromotedChanges).mockClear();
});

describe("queue consumer sync jobs (webhook + manual sync)", () => {
  it("syncs an existing project incrementally, keeping the same remote", async () => {
    const project = makeProject();
    projects.set("@test/repo", project);
    vi.mocked(syncFromGitHub).mockResolvedValue({
      success: true,
      data: { status: "fast-forwarded", commit: "newsha" },
    });

    const env = makeEnv();
    const msg = makeSyncMessage();
    await handleImportQueue(makeBatch([msg]), env);

    expect(syncFromGitHub).toHaveBeenCalledWith(
      env.ARTIFACTS,
      ARTIFACTS_REMOTE,
      GITHUB_URL,
      expect.anything(),
      "main",
    );
    // The destructive re-import path must not run for existing projects.
    expect(importFromGitHub).not.toHaveBeenCalled();
    expect(env.ARTIFACTS.delete).not.toHaveBeenCalled();

    const updated = projects.get("@test/repo");
    expect(updated?.remote).toBe(ARTIFACTS_REMOTE);
    expect(updated?.lastSyncStatus).toBe("success");
    expect(recordSyncHistory).toHaveBeenCalledWith(
      env.DB,
      expect.objectContaining({ status: "success", trigger: "webhook" }),
      expect.anything(),
    );
    expect(writeSnapshotFromRepo).toHaveBeenCalledWith(
      env.STATE,
      env.ARTIFACTS,
      expect.objectContaining({ remote: ARTIFACTS_REMOTE }),
      expect.anything(),
    );
    // Promoted changes whose pull requests closed are caught up (issue #20).
    expect(reconcilePromotedChanges).toHaveBeenCalledWith(
      env,
      expect.anything(),
      expect.objectContaining({ id: project.id, lastSyncStatus: "success" }),
    );
    expect(msg.ack).toHaveBeenCalled();
  });

  it("falls back to full import only when the project has no Artifacts remote", async () => {
    const project = makeProject({ remote: LEGACY_REMOTE });
    projects.set("@test/repo", project);
    vi.mocked(importFromGitHub).mockResolvedValue({
      success: true,
      data: { remote: ARTIFACTS_REMOTE, token: "tok" } as never,
    });

    const env = makeEnv();
    const msg = makeSyncMessage();
    await handleImportQueue(makeBatch([msg]), env);

    expect(syncFromGitHub).not.toHaveBeenCalled();
    expect(importFromGitHub).toHaveBeenCalledWith(
      env.ARTIFACTS,
      "test__repo",
      GITHUB_URL,
      expect.anything(),
      "main",
      10,
    );
    // The import result's remote is adopted in this (first-import) case.
    expect(projects.get("@test/repo")?.remote).toBe(ARTIFACTS_REMOTE);
    expect(msg.ack).toHaveBeenCalled();
  });

  it("records a failed sync (diverged history) without deleting or re-importing", async () => {
    const project = makeProject();
    projects.set("@test/repo", project);
    vi.mocked(syncFromGitHub).mockResolvedValue({
      success: false,
      error: new AppError("Sync aborted: source history has diverged", "SYNC_DIVERGED", 409),
    });

    const env = makeEnv();
    const msg = makeSyncMessage();
    await handleImportQueue(makeBatch([msg]), env);

    expect(importFromGitHub).not.toHaveBeenCalled();
    expect(env.ARTIFACTS.delete).not.toHaveBeenCalled();
    const updated = projects.get("@test/repo");
    expect(updated?.remote).toBe(ARTIFACTS_REMOTE);
    expect(updated?.lastSyncStatus).toBe("failed");
    expect(updated?.lastSyncError).toContain("diverged");
    expect(recordSyncHistory).toHaveBeenCalledWith(
      env.DB,
      expect.objectContaining({ status: "failed" }),
      expect.anything(),
    );
    // The in-progress flag set when the job was queued is cleared, or every
    // later push and manual sync would stand aside for this one.
    expect(settleSyncStatus).toHaveBeenCalledWith(
      env.STATE,
      "@test",
      "repo",
      { status: "failed", error: expect.stringContaining("diverged") },
      expect.anything(),
    );
    expect(reconcilePromotedChanges).not.toHaveBeenCalled();
    expect(msg.ack).toHaveBeenCalled();
    expect(msg.retry).not.toHaveBeenCalled();
  });

  it("claims the sync again when the job starts, before it does any work", async () => {
    projects.set("@test/repo", makeProject());
    vi.mocked(syncFromGitHub).mockResolvedValue({
      success: true,
      data: { status: "fast-forwarded", commit: "newsha" },
    });
    const env = makeEnv();
    await handleImportQueue(makeBatch([makeSyncMessage()]), env);
    expect(setSyncInProgress).toHaveBeenCalledWith(
      env.STATE,
      "@test",
      "repo",
      expect.anything(),
      "sync_1",
    );
    expect(vi.mocked(setSyncInProgress).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(syncFromGitHub).mock.invocationCallOrder[0] ?? 0,
    );
  });

  describe("a sync job that throws", () => {
    const delivery = (attempts: number) =>
      Object.assign(makeSyncMessage(), { attempts }) as Message<SyncJobMessage>;

    beforeEach(() => {
      projects.set("@test/repo", makeProject());
      vi.mocked(syncFromGitHub).mockRejectedValue(new Error("artifacts unreachable"));
    });

    it("keeps its claim while the queue will deliver it again", async () => {
      const env = makeEnv();
      const msg = delivery(1);
      await handleImportQueue(makeBatch([msg]), env);
      expect(msg.retry).toHaveBeenCalled();
      expect(settleSyncStatus).not.toHaveBeenCalled();
    });

    it("releases its claim on the last delivery, when nothing else would", async () => {
      const env = makeEnv();
      const msg = delivery(4);
      await handleImportQueue(makeBatch([msg]), env);
      expect(msg.retry).toHaveBeenCalled();
      expect(settleSyncStatus).toHaveBeenCalledWith(
        env.STATE,
        "@test",
        "repo",
        { status: "failed", error: "artifacts unreachable" },
        expect.anything(),
      );
    });
  });

  describe("a sync job for a project whose mirror state has changed", () => {
    beforeEach(() => {
      projects.set("@test/repo", makeProject());
    });

    it("releases its claim when it is dropped because the project now mirrors to GitHub", async () => {
      vi.mocked(pushMirrorMode).mockResolvedValueOnce("forge");
      const env = makeEnv();
      const msg = makeSyncMessage();
      await handleImportQueue(makeBatch([msg]), env);
      expect(syncFromGitHub).not.toHaveBeenCalled();
      expect(msg.ack).toHaveBeenCalled();
      expect(settleSyncStatus).toHaveBeenCalledWith(
        env.STATE,
        "@test",
        "repo",
        { status: "abandoned" },
        expect.anything(),
      );
    });

    it("releases its claim when the mirror state is still unreadable on the last delivery", async () => {
      vi.mocked(pushMirrorMode).mockResolvedValue("unknown");
      const env = makeEnv();
      const early = Object.assign(makeSyncMessage(), { attempts: 2 }) as Message<SyncJobMessage>;
      await handleImportQueue(makeBatch([early]), env);
      expect(early.retry).toHaveBeenCalled();
      expect(settleSyncStatus).not.toHaveBeenCalled();

      const last = Object.assign(makeSyncMessage(), { attempts: 4 }) as Message<SyncJobMessage>;
      await handleImportQueue(makeBatch([last]), env);
      expect(last.retry).toHaveBeenCalled();
      expect(settleSyncStatus).toHaveBeenCalledWith(
        env.STATE,
        "@test",
        "repo",
        expect.objectContaining({ status: "failed" }),
        expect.anything(),
      );
      vi.mocked(pushMirrorMode).mockResolvedValue("layer");
    });
  });

  describe("a sync job that ends without syncing", () => {
    const abandoned = (env: ReturnType<typeof makeEnv>) =>
      expect(settleSyncStatus).toHaveBeenCalledWith(
        env.STATE,
        "@test",
        "repo",
        { status: "abandoned" },
        expect.anything(),
      );
    // A cancelled job releases only its own claim, or one that names no job,
    // never a newer sync's (SI-370).
    const cancelled = (env: ReturnType<typeof makeEnv>) =>
      expect(settleSyncStatus).toHaveBeenCalledWith(
        env.STATE,
        "@test",
        "repo",
        { status: "abandoned", claimedBy: "sync_1", releaseUnnamed: true },
        expect.anything(),
      );

    it("releases its claim when it was cancelled before it started", async () => {
      projects.set("@test/repo", makeProject());
      vi.mocked(isImportCancelled).mockResolvedValueOnce(true);
      const env = makeEnv();
      const msg = makeSyncMessage();
      await handleImportQueue(makeBatch([msg]), env);
      expect(syncFromGitHub).not.toHaveBeenCalled();
      expect(msg.ack).toHaveBeenCalled();
      cancelled(env);
    });

    it("releases its claim when it was cancelled while the sync was failing", async () => {
      projects.set("@test/repo", makeProject());
      vi.mocked(syncFromGitHub).mockResolvedValue({
        success: false,
        error: new AppError("clone interrupted", "GIT_ERROR", 500),
      });
      // Not cancelled when the job starts; cancelled by the time the sync returns.
      vi.mocked(isImportCancelled).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const env = makeEnv();
      const msg = makeSyncMessage();
      await handleImportQueue(makeBatch([msg]), env);
      expect(msg.ack).toHaveBeenCalled();
      cancelled(env);
      expect(settleSyncStatus).not.toHaveBeenCalledWith(
        env.STATE,
        "@test",
        "repo",
        expect.objectContaining({ status: "failed" }),
        expect.anything(),
      );
    });

    it("releases the claim when the project at that path is no longer the one it was queued for", async () => {
      projects.set("@test/repo", makeProject({ id: "proj_other" }));
      const env = makeEnv();
      const msg = makeSyncMessage();
      await handleImportQueue(makeBatch([msg]), env);
      expect(syncFromGitHub).not.toHaveBeenCalled();
      abandoned(env);
    });
  });

  it("clears the in-progress flag when a sync succeeds", async () => {
    projects.set("@test/repo", makeProject());
    vi.mocked(syncFromGitHub).mockResolvedValue({
      success: true,
      data: { status: "fast-forwarded", commit: "newsha" },
    });
    const env = makeEnv();
    await handleImportQueue(makeBatch([makeSyncMessage()]), env);
    expect(settleSyncStatus).toHaveBeenCalledWith(
      env.STATE,
      "@test",
      "repo",
      expect.objectContaining({ status: "success" }),
      expect.anything(),
    );
  });
});

describe("syncAllProjects (daily cron)", () => {
  it("syncs existing projects incrementally and legacy projects via import", async () => {
    projects.set("@test/repo", makeProject({ sourceDefaultBranch: "develop" }));
    projects.set(
      "@test/legacy",
      makeProject({ id: "proj_2", slug: "legacy", name: "legacy", remote: LEGACY_REMOTE }),
    );
    projects.set(
      "@test/no-github",
      makeProject({ id: "proj_3", slug: "no-github", name: "no-github", githubUrl: undefined }),
    );
    vi.mocked(syncFromGitHub).mockResolvedValue({
      success: true,
      data: { status: "up-to-date", commit: "sha" },
    });
    vi.mocked(importFromGitHub).mockResolvedValue({
      success: true,
      data: { remote: ARTIFACTS_REMOTE, token: "tok" } as never,
    });

    const env = makeEnv();
    const result = await syncAllProjects(env);

    expect(result).toEqual({ synced: 2, failed: 0, skipped: 0 });
    expect(syncFromGitHub).toHaveBeenCalledTimes(1);
    expect(syncFromGitHub).toHaveBeenCalledWith(
      env.ARTIFACTS,
      ARTIFACTS_REMOTE,
      GITHUB_URL,
      expect.anything(),
      "develop",
    );
    expect(importFromGitHub).toHaveBeenCalledTimes(1);
    expect(importFromGitHub).toHaveBeenCalledWith(
      env.ARTIFACTS,
      "test__legacy",
      GITHUB_URL,
      expect.anything(),
      "main",
      // The cron passes no depth; syncOrImportProject forwards it as undefined
      // so importFromGitHub applies its own default.
      undefined,
    );
    // Snapshots refreshed against the surviving remotes.
    expect(writeSnapshotFromRepo).toHaveBeenCalledWith(
      env.STATE,
      env.ARTIFACTS,
      expect.objectContaining({ remote: ARTIFACTS_REMOTE, slug: "repo" }),
      expect.anything(),
    );
    // The legacy project's newly imported Artifacts remote must be persisted —
    // otherwise the next cron run still sees LEGACY_REMOTE and re-runs the
    // destructive full import against an already-existing target.
    expect(updateProjectAfterSync).toHaveBeenCalledWith(
      env.STATE,
      expect.objectContaining({ slug: "legacy", remote: ARTIFACTS_REMOTE }),
      expect.anything(),
      expect.anything(),
    );
  });

  it("counts a diverged incremental sync as failed without re-importing", async () => {
    projects.set("@test/repo", makeProject());
    vi.mocked(syncFromGitHub).mockResolvedValue({
      success: false,
      error: new AppError("diverged", "SYNC_DIVERGED", 409),
    });

    const env = makeEnv();
    const result = await syncAllProjects(env);

    expect(result).toEqual({ synced: 0, failed: 1, skipped: 0 });
    expect(importFromGitHub).not.toHaveBeenCalled();
    expect(env.ARTIFACTS.delete).not.toHaveBeenCalled();
    expect(writeSnapshotFromRepo).not.toHaveBeenCalled();
  });

  it("counts a thrown sync as failed and continues", async () => {
    projects.set("@test/repo", makeProject());
    vi.mocked(syncFromGitHub).mockRejectedValue(new Error("boom"));

    const result = await syncAllProjects(makeEnv());

    expect(result).toEqual({ synced: 0, failed: 1, skipped: 0 });
  });
});

describe("projects route processSyncJob (queue-less fallback)", () => {
  it("syncs incrementally into the existing repo", async () => {
    const project = makeProject();
    vi.mocked(syncFromGitHub).mockResolvedValue({
      success: true,
      data: { status: "merged", commit: "mergesha" },
    });

    const env = makeEnv();
    await processFallbackSyncJob(env, project, "sync_1", GITHUB_URL, "main", noopLogger, 10);

    expect(syncFromGitHub).toHaveBeenCalledWith(
      env.ARTIFACTS,
      ARTIFACTS_REMOTE,
      GITHUB_URL,
      expect.anything(),
      "main",
    );
    expect(importFromGitHub).not.toHaveBeenCalled();
    expect(writeSnapshotFromRepo).toHaveBeenCalledWith(
      env.STATE,
      env.ARTIFACTS,
      expect.objectContaining({ remote: ARTIFACTS_REMOTE }),
      expect.anything(),
    );
    expect(updateImportStatus).toHaveBeenCalledWith(
      env.DB,
      "@test",
      "repo",
      "completed",
      expect.anything(),
      expect.any(String),
    );
  });

  it("records a diverged sync as failed without importing or deleting", async () => {
    const project = makeProject();
    vi.mocked(syncFromGitHub).mockResolvedValue({
      success: false,
      error: new AppError("Sync aborted: diverged", "SYNC_DIVERGED", 409),
    });

    const env = makeEnv();
    await processFallbackSyncJob(env, project, "sync_1", GITHUB_URL, "main", noopLogger, 10);

    expect(importFromGitHub).not.toHaveBeenCalled();
    expect(env.ARTIFACTS.delete).not.toHaveBeenCalled();
    expect(updateProjectSyncError).toHaveBeenCalledWith(
      env.STATE,
      project,
      expect.stringContaining("diverged"),
      expect.anything(),
    );
    expect(updateImportStatus).toHaveBeenCalledWith(
      env.DB,
      "@test",
      "repo",
      "failed",
      expect.anything(),
      expect.stringContaining("diverged"),
    );
    expect(writeSnapshotFromRepo).not.toHaveBeenCalled();
  });

  it("carries the caller's depth into the fallback import rather than a hardcoded 10", async () => {
    // This path hardcoded `const depth = 10`, so a project imported with full
    // history was silently re-imported shallow whenever the queue was absent.
    // 0 is the value that matters: it means full history, and it is what a
    // `?? DEFAULT_CLONE_DEPTH` fallback would eat.
    const project = makeProject({ remote: LEGACY_REMOTE });
    vi.mocked(importFromGitHub).mockResolvedValue({
      success: true,
      data: { remote: ARTIFACTS_REMOTE, token: "tok" } as never,
    });

    const env = makeEnv();
    await processFallbackSyncJob(env, project, "sync_1", GITHUB_URL, "main", noopLogger, 0);

    expect(importFromGitHub).toHaveBeenCalledWith(
      env.ARTIFACTS,
      "test__repo",
      GITHUB_URL,
      expect.anything(),
      "main",
      0,
    );
  });

  it("falls back to full import for a project without an Artifacts remote", async () => {
    const project = makeProject({ remote: LEGACY_REMOTE });
    vi.mocked(importFromGitHub).mockResolvedValue({
      success: true,
      data: { remote: ARTIFACTS_REMOTE, token: "tok" } as never,
    });

    const env = makeEnv();
    await processFallbackSyncJob(env, project, "sync_1", GITHUB_URL, "main", noopLogger, 10);

    expect(syncFromGitHub).not.toHaveBeenCalled();
    expect(importFromGitHub).toHaveBeenCalledWith(
      env.ARTIFACTS,
      "test__repo",
      GITHUB_URL,
      expect.anything(),
      "main",
      10,
    );
    expect(writeSnapshotFromRepo).toHaveBeenCalledWith(
      env.STATE,
      env.ARTIFACTS,
      expect.objectContaining({ remote: ARTIFACTS_REMOTE }),
      expect.anything(),
    );
    // The newly imported Artifacts remote must be persisted — otherwise the
    // next sync still sees LEGACY_REMOTE and re-runs the destructive full
    // import against an already-existing target.
    expect(updateProjectAfterSync).toHaveBeenCalledWith(
      env.STATE,
      expect.objectContaining({ remote: ARTIFACTS_REMOTE }),
      expect.anything(),
      expect.anything(),
    );
  });
});
