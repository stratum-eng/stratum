/**
 * The import queue's failure paths (SI-365), run against the real SQLite D1
 * harness so every status write, failure record and sync-history row lands in
 * the real schema: a sync retried after a transient failure, a permanent
 * failure marking the job failed with its reason, the SI-308 pin keeping one
 * job's writes off its siblings, a late message for an older job writing that
 * job and not the newest one (SI-370), and the submodule scan skipped for a tree too
 * large to list (TREE_TOO_LARGE). The Artifacts import itself, the tree reads
 * and the snapshot are stubbed; nothing here touches the network.
 */
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/services/project-sync", () => ({
  importProjectSource: vi.fn(),
  syncOrImportProject: vi.fn(),
}));
vi.mock("../src/storage/native-repo-checks", () => ({
  scanForSubmoduleContentNative: vi.fn(),
}));
vi.mock("../src/storage/git-ops", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/git-ops")>()),
  cloneRepo: vi.fn(),
  freshRepoToken: vi.fn(),
  scanForSubmoduleContent: vi.fn(),
}));
vi.mock("../src/storage/import-finalize", () => ({ finalizeImportSnapshot: vi.fn() }));
vi.mock("../src/storage/repo-snapshot", () => ({ writeSnapshotFromRepo: vi.fn() }));
vi.mock("../src/github/pr-reconcile", () => ({ reconcilePromotedChanges: vi.fn() }));
vi.mock("../src/storage/deletion", () => ({ isTargetDeleting: vi.fn(async () => false) }));
vi.mock("../src/storage/push-mirrors", () => ({ pushMirrorMode: vi.fn(async () => "layer") }));
vi.mock("../src/queue/events", () => ({ emitEvent: vi.fn() }));
vi.mock("../src/github/issue-import", async (importActual) => ({
  ...(await importActual<typeof import("../src/github/issue-import")>()),
  processIssueImportMessage: vi.fn(),
}));
vi.mock("../src/storage/github-issue-import", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/github-issue-import")>()),
  recordIssueImportProgress: vi.fn(),
}));
vi.mock("../src/storage/imports", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/imports")>();
  return {
    ...actual,
    // Pass-throughs, so a test can step in at one checkpoint.
    isImportCancelled: vi.fn(actual.isImportCancelled),
    updateImportStatus: vi.fn(actual.updateImportStatus),
  };
});

import { processIssueImportMessage } from "../src/github/issue-import";
import { handleImportQueue } from "../src/queue/import-queue";
import { importProjectSource, syncOrImportProject } from "../src/services/project-sync";
import { isTargetDeleting } from "../src/storage/deletion";
import { cloneRepo, freshRepoToken, scanForSubmoduleContent } from "../src/storage/git-ops";
import { recordIssueImportProgress } from "../src/storage/github-issue-import";
import {
  createImportJob,
  getImportById,
  getImportProgress,
  isImportCancelled,
  updateImportStatus,
} from "../src/storage/imports";
import { TREE_TOO_LARGE } from "../src/storage/native-reads";
import { scanForSubmoduleContentNative } from "../src/storage/native-repo-checks";
import { pushMirrorMode } from "../src/storage/push-mirrors";
import { getProjectByPath, setProject } from "../src/storage/state";
import { getSyncStatus, setSyncInProgress } from "../src/storage/sync";
import type {
  Env,
  ImportJobMessage,
  IssueImportJobMessage,
  Message,
  MessageBatch,
  ProjectEntry,
  SyncJobMessage,
} from "../src/types";
import { AppError } from "../src/utils/errors";
import { createLogger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

// ============================================================================
// Harness
// ============================================================================

const logger = createLogger({ component: "import-queue-failures-test" });
const NAMESPACE = "@acme";
const SLUG = "widgets";
const PROJECT_ID = "prj_widgets";
const REMOTE = "https://artifacts.example.com/git/acme/widgets.git";
const SOURCE_URL = "https://github.com/acme/widgets";

/** D1 binds a boolean as 1/0; node:sqlite refuses one, so convert as D1 does. */
function withD1Booleans(db: D1Database): D1Database {
  // The harness's statements are plain objects, so a spread keeps their methods.
  type Stmt = { bind: (...args: unknown[]) => Stmt };
  const wrap = (stmt: Stmt): Stmt => ({
    ...stmt,
    bind: (...args: unknown[]) =>
      wrap(stmt.bind(...args.map((a) => (typeof a === "boolean" ? Number(a) : a)))),
  });
  return {
    prepare: (sql: string) => wrap(db.prepare(sql) as unknown as Stmt),
    batch: (statements: D1PreparedStatement[]) => db.batch(statements),
  } as unknown as D1Database;
}

const open: DatabaseSync[] = [];
let raw: DatabaseSync;
let env: Env;

function makeEnv(): Env {
  const handle = makeSqliteD1();
  open.push(handle.raw);
  raw = handle.raw;
  return {
    DB: withD1Booleans(handle.db),
    STATE: makeFakeKV(),
    ARTIFACTS: {} as Env["ARTIFACTS"],
    EVENTS_QUEUE: { send: vi.fn(), sendBatch: vi.fn() },
  } as unknown as Env;
}

function project(overrides: Partial<ProjectEntry> = {}): ProjectEntry {
  return {
    id: PROJECT_ID,
    name: SLUG,
    slug: SLUG,
    namespace: NAMESPACE,
    ownerId: "usr_owner",
    ownerType: "user",
    remote: REMOTE,
    createdAt: "2026-12-01T00:00:00.000Z",
    sourceUrl: SOURCE_URL,
    ...overrides,
  };
}

async function seedProject(overrides: Partial<ProjectEntry> = {}): Promise<ProjectEntry> {
  const entry = project(overrides);
  const saved = await setProject(env.STATE, entry, logger);
  if (!saved.success) throw saved.error;
  return entry;
}

async function seedJob(id: string, startedAt?: string): Promise<void> {
  const created = await createImportJob(
    env.DB,
    {
      id,
      projectId: PROJECT_ID,
      namespace: NAMESPACE,
      slug: SLUG,
      sourceUrl: SOURCE_URL,
      branch: "main",
    },
    logger,
  );
  if (!created.success) throw created.error;
  if (startedAt) {
    raw.prepare("UPDATE import_jobs SET started_at = ? WHERE id = ?").run(startedAt, id);
  }
}

function importMessage(overrides: Partial<ImportJobMessage> = {}): ImportJobMessage {
  return {
    type: "github.import",
    importId: "imp_1",
    projectId: PROJECT_ID,
    namespace: NAMESPACE,
    slug: SLUG,
    githubUrl: SOURCE_URL,
    branch: "main",
    depth: 10,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

function syncMessage(overrides: Partial<SyncJobMessage> = {}): SyncJobMessage {
  return {
    type: "github.sync",
    importId: "imp_1",
    projectId: PROJECT_ID,
    namespace: NAMESPACE,
    slug: SLUG,
    githubUrl: SOURCE_URL,
    branch: "main",
    depth: 10,
    timestamp: new Date().toISOString(),
    trigger: "webhook",
    ...overrides,
  };
}

type TestMessage = Message<unknown> & {
  ack: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
};

function message(body: unknown, attempts = 1): TestMessage {
  return {
    id: `msg_${attempts}`,
    timestamp: new Date(),
    body,
    attempts,
    ack: vi.fn(),
    retry: vi.fn(),
  } as unknown as TestMessage;
}

async function deliver(msg: TestMessage): Promise<void> {
  const batch = {
    queue: "stratum-imports",
    messages: [msg],
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as unknown as MessageBatch<ImportJobMessage | SyncJobMessage | IssueImportJobMessage>;
  await handleImportQueue(batch, env);
}

async function job(id: string) {
  const result = await getImportById(env.DB, id, logger);
  if (!result.success || !result.data) throw new Error(`no job ${id}`);
  return result.data;
}

function failedImports() {
  return raw
    .prepare(
      "SELECT import_id, error_type, error_message, source_url, branch FROM failed_imports ORDER BY id",
    )
    .all() as Array<{
    import_id: string | null;
    error_type: string;
    error_message: string;
    source_url: string;
    branch: string;
  }>;
}

function syncHistory() {
  return raw
    .prepare("SELECT status, error_message, trigger, synced_commit FROM sync_history ORDER BY id")
    .all() as Array<{
    status: string;
    error_message: string | null;
    trigger: string;
    synced_commit: string | null;
  }>;
}

async function syncStatus() {
  const result = await getSyncStatus(env.STATE, NAMESPACE, SLUG, logger);
  if (!result.success) throw result.error;
  return result.data;
}

beforeEach(() => {
  env = makeEnv();
  vi.mocked(importProjectSource).mockResolvedValue({
    success: true,
    data: { remote: REMOTE },
  } as Awaited<ReturnType<typeof importProjectSource>>);
  vi.mocked(syncOrImportProject).mockResolvedValue({ remote: REMOTE } as Awaited<
    ReturnType<typeof syncOrImportProject>
  >);
  vi.mocked(scanForSubmoduleContentNative).mockResolvedValue({
    success: true,
    data: { gitlinkPaths: [], hasGitmodules: false },
  });
});

afterEach(() => {
  for (const db of open.splice(0)) db.close();
  // Back to each mock's own implementation, so one test's answers do not leak.
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

// ============================================================================
// Permanent failures
// ============================================================================

describe("an import that fails for good", () => {
  it("marks the job failed with its reason, records it, and does not retry", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(importProjectSource).mockResolvedValue({
      success: false,
      error: new Error("Repository not found (404)"),
    } as Awaited<ReturnType<typeof importProjectSource>>);

    const msg = message(importMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    const failed = await job("imp_1");
    expect(failed.status).toBe("failed");
    expect(failed.completedAt).toBeTruthy();
    expect(failed.logs.at(-1)).toMatchObject({
      level: "error",
      message: "Import failed: Repository not found (404)",
    });
    expect(failedImports()).toEqual([
      {
        import_id: "imp_1",
        error_type: "NOT_FOUND",
        error_message: "Repository not found (404)",
        source_url: SOURCE_URL,
        branch: "main",
      },
    ]);
  });

  it("marks the job failed with the thrown reason when the import throws", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(importProjectSource).mockRejectedValue("artifacts unreachable");

    const msg = message(importMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    const failed = await job("imp_1");
    expect(failed.status).toBe("failed");
    expect(failed.logs.at(-1)?.message).toBe("Import failed: artifacts unreachable");
    expect(failedImports()[0]?.error_type).toBe("UNKNOWN_ERROR");
  });

  it.each([
    ["Network error talking to GitHub", "NETWORK_ERROR"],
    ["The request timed out", "TIMEOUT"],
    ["Authentication required", "AUTH_ERROR"],
    ["Unauthorized", "AUTH_ERROR"],
    ["GitHub API error: 403", "AUTH_ERROR"],
    ["Branch not found", "NOT_FOUND"],
    ["Hit the rate limit", "RATE_LIMITED"],
    ["GitHub API error: 429", "RATE_LIMITED"],
    ["Submodules are not supported", "UNSUPPORTED_CONTENT"],
    ["Out of disk", "STORAGE_ERROR"],
    ["Quota exceeded", "STORAGE_ERROR"],
    ["git pack was malformed", "GIT_ERROR"],
    ["Operation cancelled upstream", "CANCELLED"],
    ["Something odd", "UNKNOWN_ERROR"],
  ])("classifies %j as %s", async (reason, errorType) => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(importProjectSource).mockResolvedValue({
      success: false,
      error: new Error(reason),
    } as Awaited<ReturnType<typeof importProjectSource>>);

    await deliver(message(importMessage()));

    expect(failedImports()).toEqual([expect.objectContaining({ error_type: errorType })]);
    expect((await job("imp_1")).logs.at(-1)?.message).toBe(`Import failed: ${reason}`);
  });

  it("still marks the job failed when the failure record cannot be written", async () => {
    await seedProject();
    await seedJob("imp_1");
    raw.exec("DROP TABLE failed_imports");
    vi.mocked(importProjectSource).mockResolvedValue({
      success: false,
      error: new Error("clone failed"),
    } as Awaited<ReturnType<typeof importProjectSource>>);

    const msg = message(importMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect((await job("imp_1")).status).toBe("failed");
  });

  it("fails the import when the project entry cannot be written after the clone", async () => {
    await seedProject();
    await seedJob("imp_1");
    const kv = env.STATE as KVNamespace & { put: (...args: unknown[]) => Promise<void> };
    kv.put = vi.fn(async () => {
      throw new Error("KV write refused");
    });

    const msg = message(importMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    const failed = await job("imp_1");
    expect(failed.status).toBe("failed");
    expect(failed.logs.at(-1)?.message).toBe(
      `Failed to update project: Failed to set project '${NAMESPACE}/${SLUG}'`,
    );
  });

  it("rejects submodule content found by the clone fallback", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(scanForSubmoduleContentNative).mockResolvedValue({
      success: false,
      error: new AppError("read API down", "ARTIFACTS_READ_FAILED", 502),
    });
    vi.mocked(freshRepoToken).mockResolvedValue({ success: true, data: "read-token" });
    vi.mocked(cloneRepo).mockResolvedValue({
      success: true,
      data: { fs: {} },
    } as Awaited<ReturnType<typeof cloneRepo>>);
    vi.mocked(scanForSubmoduleContent).mockResolvedValue({
      success: true,
      data: { gitlinkPaths: ["vendor/lib"], hasGitmodules: true },
    });

    const msg = message(importMessage());
    await deliver(msg);

    expect(cloneRepo).toHaveBeenCalledWith(REMOTE, "read-token", expect.anything(), {
      ref: "main",
    });
    expect((await job("imp_1")).status).toBe("failed");
    expect(failedImports()[0]?.error_type).toBe("UNSUPPORTED_CONTENT");
  });
});

// ============================================================================
// Transient failures and retries
// ============================================================================

describe("a sync that fails for a moment", () => {
  function stubLatestCommit(sha: string) {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL) =>
        new Response(
          JSON.stringify({
            sha,
            commit: { message: "m", author: { name: "a", email: "e", date: "d" } },
            html_url: "u",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("is retried, keeps its claim, and completes on the next delivery", async () => {
    await seedProject();
    await seedJob("imp_1");
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger);
    vi.mocked(syncOrImportProject).mockRejectedValueOnce(new Error("connection reset"));

    const first = message(syncMessage(), 1);
    await deliver(first);

    expect(first.retry).toHaveBeenCalledOnce();
    expect(first.ack).not.toHaveBeenCalled();
    expect((await job("imp_1")).logs.at(-1)?.message).toBe("Sync failed: connection reset");
    // The claim stays while another delivery is coming.
    expect((await syncStatus())?.lastSyncStatus).toBe("in_progress");
    expect(failedImports()[0]).toMatchObject({ error_type: "NETWORK_ERROR" });

    const fetchMock = stubLatestCommit("c0ffee");
    const second = message(syncMessage(), 2);
    await deliver(second);

    expect(second.ack).toHaveBeenCalledOnce();
    expect(second.retry).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.github.com/repos/acme/widgets/commits/main",
    );
    const done = await job("imp_1");
    expect(done.status).toBe("completed");
    expect(await syncStatus()).toMatchObject({
      lastSyncStatus: "success",
      lastSyncedCommit: "c0ffee",
    });
    const entry = await getProjectByPath(env.STATE, NAMESPACE, SLUG, logger);
    expect(entry.success && entry.data).toMatchObject({
      lastSyncStatus: "success",
      lastSyncedCommit: "c0ffee",
    });
    expect(syncHistory()).toEqual([
      expect.objectContaining({ status: "failed", error_message: "connection reset" }),
      expect.objectContaining({ status: "success", synced_commit: "c0ffee", trigger: "webhook" }),
    ]);
  });

  it("releases the claim as failed on the last delivery", async () => {
    await seedProject();
    await seedJob("imp_1");
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger);
    vi.mocked(syncOrImportProject).mockRejectedValue(new Error("connection reset"));

    const last = message(syncMessage(), 4);
    await deliver(last);

    expect(last.retry).toHaveBeenCalledOnce();
    expect(await syncStatus()).toMatchObject({
      lastSyncStatus: "failed",
      lastSyncError: "connection reset",
    });
  });

  it("is retried while the mirror state cannot be read, and gives up on the last delivery", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(pushMirrorMode).mockResolvedValue("unknown");

    const early = message(syncMessage(), 1);
    await deliver(early);
    expect(early.retry).toHaveBeenCalledOnce();
    expect((await syncStatus())?.lastSyncStatus).toBe("in_progress");
    expect(syncOrImportProject).not.toHaveBeenCalled();

    const last = message(syncMessage(), 4);
    await deliver(last);
    expect(last.retry).toHaveBeenCalledOnce();
    expect(await syncStatus()).toMatchObject({
      lastSyncStatus: "failed",
      lastSyncError: "Sync gave up: the project's mirror state could not be read",
    });
  });

  it("is dropped, not retried, once the project mirrors to GitHub", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(pushMirrorMode).mockResolvedValue("forge");

    const msg = message(syncMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect((await job("imp_1")).status).toBe("cancelled");
    expect((await syncStatus())?.lastSyncStatus).toBe("idle");
  });

  it("marks a sync that fails for good failed with its reason, without a retry", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(syncOrImportProject).mockResolvedValue({
      remote: REMOTE,
      error: new Error("Branch not found on the source"),
    } as Awaited<ReturnType<typeof syncOrImportProject>>);

    const msg = message(syncMessage({ trigger: undefined }));
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect((await job("imp_1")).logs.at(-1)?.message).toBe(
      "Sync failed: Branch not found on the source",
    );
    expect(await syncStatus()).toMatchObject({
      lastSyncStatus: "failed",
      lastSyncError: "Branch not found on the source",
    });
    const entry = await getProjectByPath(env.STATE, NAMESPACE, SLUG, logger);
    expect(entry.success && entry.data).toMatchObject({
      lastSyncStatus: "failed",
      lastSyncError: "Branch not found on the source",
    });
    expect(syncHistory()).toEqual([
      expect.objectContaining({ status: "failed", trigger: "manual" }),
    ]);
  });

  it("goes on when the syncing status cannot be written, and survives a failed project write", async () => {
    await seedProject({ sourceUrl: "https://example.com/not/a-provider" });
    await seedJob("imp_1");
    vi.mocked(updateImportStatus).mockResolvedValueOnce({
      success: false,
      error: new AppError("CHECK constraint failed", "STORAGE_ERROR", 500),
    });
    const kv = env.STATE as KVNamespace & { put: (...args: unknown[]) => Promise<void> };
    const realPut = kv.put.bind(kv);
    let projectWrites = 0;
    kv.put = vi.fn(async (key: unknown, value: unknown) => {
      if (String(key).startsWith("project:") && ++projectWrites === 1) {
        throw new Error("KV write refused");
      }
      return realPut(key as string, value as string);
    });

    const msg = message(
      syncMessage({ type: "git.sync", githubUrl: "https://example.com/not/a-provider" }),
    );
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect((await job("imp_1")).status).toBe("completed");
    expect((await syncStatus())?.lastSyncStatus).toBe("success");
  });

  it("settles as cancelled when the user cancelled while it threw", async () => {
    await seedProject();
    await seedJob("imp_1");
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger);
    vi.mocked(syncOrImportProject).mockImplementation(async () => {
      raw.prepare("UPDATE import_jobs SET status = 'cancelling' WHERE id = 'imp_1'").run();
      throw new Error("aborted mid-fetch");
    });

    const msg = message(syncMessage());
    await deliver(msg);

    expect(msg.retry).toHaveBeenCalledOnce();
    const row = raw.prepare("SELECT id FROM import_jobs WHERE id = 'imp_1'").get();
    expect(row).toBeUndefined();
    expect((await syncStatus())?.lastSyncStatus).toBe("idle");
    expect(failedImports()).toEqual([]);
  });

  it("settles as cancelled when the user cancelled while it failed", async () => {
    await seedProject();
    await seedJob("imp_1");
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger);
    vi.mocked(syncOrImportProject).mockImplementation(async () => {
      raw.prepare("UPDATE import_jobs SET status = 'cancelling' WHERE id = 'imp_1'").run();
      return { remote: REMOTE, error: new Error("aborted") } as Awaited<
        ReturnType<typeof syncOrImportProject>
      >;
    });

    const msg = message(syncMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect((await syncStatus())?.lastSyncStatus).toBe("idle");
    expect(failedImports()).toEqual([]);
  });

  it("releases the claim when the sync was cancelled before it started", async () => {
    await seedProject();
    await seedJob("imp_1");
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger);
    raw.prepare("UPDATE import_jobs SET status = 'cancelling' WHERE id = 'imp_1'").run();

    const msg = message(syncMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(syncOrImportProject).not.toHaveBeenCalled();
    expect((await syncStatus())?.lastSyncStatus).toBe("idle");
  });
});

describe("an issue-import page that cannot record its outcome", () => {
  const issueMessage = {
    type: "github.issues.import",
    runId: "run_1",
    projectId: PROJECT_ID,
    namespace: NAMESPACE,
    slug: SLUG,
    page: 2,
    timestamp: new Date().toISOString(),
  };

  it("is retried when the page reports a failure", async () => {
    vi.mocked(processIssueImportMessage).mockResolvedValue({
      success: false,
      error: new AppError("db down", "STORAGE_ERROR", 500),
    });
    const msg = message(issueMessage, 1);
    await deliver(msg);
    expect(msg.retry).toHaveBeenCalledOnce();
    expect(recordIssueImportProgress).not.toHaveBeenCalled();
  });

  it("is retried when the page throws", async () => {
    vi.mocked(processIssueImportMessage).mockRejectedValue("kaput");
    const msg = message(issueMessage, 2);
    await deliver(msg);
    expect(msg.retry).toHaveBeenCalledOnce();
  });

  it("fails the run after the last attempt instead of retrying", async () => {
    vi.mocked(processIssueImportMessage).mockRejectedValue(new Error("kaput"));
    const msg = message(issueMessage, 3);
    await deliver(msg);
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(recordIssueImportProgress).toHaveBeenCalledWith(env.DB, expect.anything(), "run_1", {
      status: "failed",
      message: "The import stopped after repeated internal errors",
    });
  });

  it("is acked once the page records its outcome", async () => {
    vi.mocked(processIssueImportMessage).mockResolvedValue({
      success: true,
      data: {} as never,
    });
    const msg = message(issueMessage, 1);
    await deliver(msg);
    expect(msg.ack).toHaveBeenCalledOnce();
  });
});

// ============================================================================
// Superseded jobs (SI-308)
// ============================================================================

describe("a project with an older job beside the running one", () => {
  async function seedSiblings() {
    await seedProject();
    await seedJob("imp_old", "2020-01-01T00:00:00.000Z");
    await seedJob("imp_new");
    raw
      .prepare(
        "UPDATE import_jobs SET status = 'completed', completed_at = '2020-01-01T00:05:00.000Z' WHERE id = 'imp_old'",
      )
      .run();
    return job("imp_old");
  }

  it("writes the running import's statuses to the newest job only, leaving the older one as it was", async () => {
    const before = await seedSiblings();
    vi.mocked(importProjectSource).mockResolvedValue({
      success: false,
      error: new Error("clone failed"),
    } as Awaited<ReturnType<typeof importProjectSource>>);

    await deliver(message(importMessage({ importId: "imp_new" })));

    expect((await job("imp_new")).status).toBe("failed");
    expect(await job("imp_old")).toEqual(before);
  });

  it("writes a completed sync to the newest job only, leaving the older one as it was", async () => {
    const before = await seedSiblings();

    await deliver(message(syncMessage({ importId: "imp_new" })));

    expect((await job("imp_new")).status).toBe("completed");
    expect(await job("imp_old")).toEqual(before);
  });

  it("drops an import whose project was replaced, touching neither job", async () => {
    const before = await seedSiblings();
    const newer = await job("imp_new");

    const msg = message(importMessage({ importId: "imp_old", projectId: "prj_replaced" }));
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(importProjectSource).not.toHaveBeenCalled();
    expect(await job("imp_old")).toEqual(before);
    expect(await job("imp_new")).toEqual(newer);
    expect(failedImports()).toEqual([]);
  });

  it("drops a sync whose project was replaced and releases the claim", async () => {
    await seedSiblings();
    const newer = await job("imp_new");
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger);

    const msg = message(syncMessage({ importId: "imp_old", projectId: "prj_replaced" }));
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(syncOrImportProject).not.toHaveBeenCalled();
    expect(await job("imp_new")).toEqual(newer);
    expect((await syncStatus())?.lastSyncStatus).toBe("idle");
  });
});

// ============================================================================
// A late message for an older job (SI-370)
// ============================================================================

describe("a late message for an older job of the same path", () => {
  /** imp_old, then imp_new, both still queued: imp_new is the newest. */
  async function seedOlderAndNewer() {
    await seedProject();
    await seedJob("imp_old", "2020-01-01T00:00:00.000Z");
    await seedJob("imp_new");
    return job("imp_new");
  }

  it("marks the older job failed and leaves the newer job as it was when its import fails", async () => {
    const newer = await seedOlderAndNewer();
    vi.mocked(importProjectSource).mockResolvedValue({
      success: false,
      error: new Error("clone failed"),
    } as Awaited<ReturnType<typeof importProjectSource>>);

    const msg = message(importMessage({ importId: "imp_old" }));
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(await job("imp_new")).toEqual(newer);
    const older = await job("imp_old");
    expect(older.status).toBe("failed");
    expect(older.completedAt).toBeTruthy();
    expect(older.logs.at(-1)).toMatchObject({
      level: "error",
      message: "Import failed: clone failed",
    });
    expect(failedImports()).toEqual([expect.objectContaining({ import_id: "imp_old" })]);
  });

  it("marks the older job failed and leaves the newer job as it was when its import throws", async () => {
    const newer = await seedOlderAndNewer();
    vi.mocked(importProjectSource).mockRejectedValue(new Error("artifacts unreachable"));

    await deliver(message(importMessage({ importId: "imp_old" })));

    expect(await job("imp_new")).toEqual(newer);
    expect((await job("imp_old")).status).toBe("failed");
  });

  it("writes a retried sync's failure to the older job only", async () => {
    const newer = await seedOlderAndNewer();
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger);
    vi.mocked(syncOrImportProject).mockRejectedValue(new Error("connection reset"));

    const retried = message(syncMessage({ importId: "imp_old" }), 2);
    await deliver(retried);

    expect(retried.retry).toHaveBeenCalledOnce();
    expect(await job("imp_new")).toEqual(newer);
    const older = await job("imp_old");
    expect(older.status).toBe("failed");
    expect(older.logs.at(-1)?.message).toBe("Sync failed: connection reset");
    expect(failedImports()).toEqual([expect.objectContaining({ import_id: "imp_old" })]);
  });

  it("writes a sync that fails for good to the older job only", async () => {
    const newer = await seedOlderAndNewer();
    vi.mocked(syncOrImportProject).mockResolvedValue({
      remote: REMOTE,
      error: new Error("Branch not found on the source"),
    } as Awaited<ReturnType<typeof syncOrImportProject>>);

    await deliver(message(syncMessage({ importId: "imp_old" })));

    expect(await job("imp_new")).toEqual(newer);
    expect((await job("imp_old")).status).toBe("failed");
  });

  it("writes a completed import to the older job only", async () => {
    const newer = await seedOlderAndNewer();

    await deliver(message(importMessage({ importId: "imp_old" })));

    expect(await job("imp_new")).toEqual(newer);
    expect((await job("imp_old")).status).toBe("completed");
  });

  it("does not act on a cancel of the newer job, or delete it", async () => {
    await seedOlderAndNewer();
    raw.prepare("UPDATE import_jobs SET status = 'cancelling' WHERE id = 'imp_new'").run();
    const newer = await job("imp_new");
    vi.mocked(importProjectSource).mockResolvedValue({
      success: false,
      error: new Error("clone failed"),
    } as Awaited<ReturnType<typeof importProjectSource>>);

    await deliver(message(importMessage({ importId: "imp_old" })));

    expect(importProjectSource).toHaveBeenCalledOnce();
    expect(await job("imp_new")).toEqual(newer);
    expect((await job("imp_old")).status).toBe("failed");
  });

  it("clears only its own row when its older job was cancelled", async () => {
    const newer = await seedOlderAndNewer();
    raw.prepare("UPDATE import_jobs SET status = 'cancelling' WHERE id = 'imp_old'").run();

    const msg = message(importMessage({ importId: "imp_old" }));
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(importProjectSource).not.toHaveBeenCalled();
    expect(raw.prepare("SELECT id FROM import_jobs WHERE id = 'imp_old'").get()).toBeUndefined();
    expect(await job("imp_new")).toEqual(newer);
  });

  it("writes nothing when its job is gone, rather than writing the newest job", async () => {
    const newer = await seedOlderAndNewer();
    raw.prepare("DELETE FROM import_jobs WHERE id = 'imp_old'").run();
    vi.mocked(importProjectSource).mockResolvedValue({
      success: false,
      error: new Error("clone failed"),
    } as Awaited<ReturnType<typeof importProjectSource>>);

    await deliver(message(importMessage({ importId: "imp_old" })));

    expect(await job("imp_new")).toEqual(newer);
  });
});

// ============================================================================
// A message whose own job is gone (SI-370 review)
// ============================================================================

describe("a message whose own job is gone", () => {
  /** Every row of the tables a run of the queue writes. */
  function written() {
    return {
      jobs: raw.prepare("SELECT * FROM import_jobs ORDER BY id").all(),
      metrics: raw.prepare("SELECT * FROM import_metrics").all(),
      failed: failedImports(),
      history: syncHistory(),
    };
  }

  /** The project and its newer job; the message's own job, imp_old, is deleted. */
  async function seedDeletedJob() {
    const entry = await seedProject();
    await seedJob("imp_old", "2020-01-01T00:00:00.000Z");
    await seedJob("imp_new");
    raw.prepare("DELETE FROM import_jobs WHERE id = 'imp_old'").run();
    return entry;
  }

  /** The project and a job of the same id, but at another path. */
  async function seedJobOnAnotherPath() {
    const entry = await seedProject();
    const created = await createImportJob(
      env.DB,
      {
        id: "imp_other",
        projectId: "prj_other",
        namespace: "@someone-else",
        slug: "gadgets",
        sourceUrl: "https://github.com/someone-else/gadgets",
        branch: "main",
      },
      logger,
    );
    if (!created.success) throw created.error;
    return entry;
  }

  async function expectNothingDone(
    msg: TestMessage,
    before: ReturnType<typeof written>,
    entry: ProjectEntry,
  ) {
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(importProjectSource).not.toHaveBeenCalled();
    expect(syncOrImportProject).not.toHaveBeenCalled();
    expect(written()).toEqual(before);
    const stored = await getProjectByPath(env.STATE, NAMESPACE, SLUG, logger);
    expect(stored.success && stored.data).toEqual(entry);
  }

  it("does no import and writes nothing when its job was deleted", async () => {
    const entry = await seedDeletedJob();
    const before = written();

    const msg = message(importMessage({ importId: "imp_old" }));
    await deliver(msg);

    await expectNothingDone(msg, before, entry);
  });

  it("does no sync and writes nothing when its job was deleted, leaving the claim", async () => {
    const entry = await seedDeletedJob();
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger);
    const claim = await syncStatus();
    const before = written();

    const msg = message(syncMessage({ importId: "imp_old" }));
    await deliver(msg);

    await expectNothingDone(msg, before, entry);
    expect(await syncStatus()).toEqual(claim);
  });

  it("releases its own claim, made when it was queued, when its job was deleted", async () => {
    const entry = await seedDeletedJob();
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger, "imp_old");
    const before = written();

    const msg = message(syncMessage({ importId: "imp_old" }));
    await deliver(msg);

    await expectNothingDone(msg, before, entry);
    const status = await syncStatus();
    expect(status?.lastSyncStatus).toBe("idle");
    expect(status?.claimedBy).toBeUndefined();
  });

  it("leaves a newer sync's claim when its job was deleted", async () => {
    const entry = await seedDeletedJob();
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger, "imp_new");
    const claim = await syncStatus();
    const before = written();

    const msg = message(syncMessage({ importId: "imp_old" }));
    await deliver(msg);

    await expectNothingDone(msg, before, entry);
    expect(await syncStatus()).toEqual(claim);
  });

  it("does no import and writes nothing when its job is on another path", async () => {
    const entry = await seedJobOnAnotherPath();
    const before = written();

    const msg = message(importMessage({ importId: "imp_other" }));
    await deliver(msg);

    await expectNothingDone(msg, before, entry);
  });

  it("does no sync and writes nothing when its job is on another path", async () => {
    const entry = await seedJobOnAnotherPath();
    const before = written();

    const msg = message(syncMessage({ importId: "imp_other" }));
    await deliver(msg);

    await expectNothingDone(msg, before, entry);
  });

  it("stops without completing when its job is deleted during the import", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(importProjectSource).mockImplementation(async () => {
      raw.prepare("DELETE FROM import_jobs WHERE id = 'imp_1'").run();
      return { success: true, data: { remote: REMOTE } } as Awaited<
        ReturnType<typeof importProjectSource>
      >;
    });

    const msg = message(importMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    const entry = await getProjectByPath(env.STATE, NAMESPACE, SLUG, logger);
    expect(entry.success && entry.data?.importCompleted).toBeUndefined();
    expect(failedImports()).toEqual([]);
    expect(raw.prepare("SELECT id FROM import_jobs").all()).toEqual([]);
  });

  it("acks rather than retries a sync that threw after its job was deleted, releasing its claim", async () => {
    await seedProject();
    await seedJob("imp_1");
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger);
    vi.mocked(syncOrImportProject).mockImplementation(async () => {
      raw.prepare("DELETE FROM import_jobs WHERE id = 'imp_1'").run();
      throw new Error("connection reset");
    });

    const msg = message(syncMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(failedImports()).toEqual([]);
    expect(syncHistory()).toEqual([]);
    // The claim the job made when it started is its own, so it goes.
    expect((await syncStatus())?.lastSyncStatus).toBe("idle");
  });

  it("releases its own claim when its job is deleted while the sync fails", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(syncOrImportProject).mockImplementation(async () => {
      raw.prepare("DELETE FROM import_jobs WHERE id = 'imp_1'").run();
      return {
        remote: REMOTE,
        error: new AppError("clone interrupted", "GIT_ERROR", 500),
      } as Awaited<ReturnType<typeof syncOrImportProject>>;
    });

    const msg = message(syncMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(failedImports()).toEqual([]);
    expect(syncHistory()).toEqual([]);
    const status = await syncStatus();
    expect(status?.lastSyncStatus).toBe("idle");
    expect(status?.claimedBy).toBeUndefined();
  });

  it("leaves a newer sync's claim when its job is deleted while the sync fails", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(syncOrImportProject).mockImplementation(async () => {
      raw.prepare("DELETE FROM import_jobs WHERE id = 'imp_1'").run();
      await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger, "imp_2");
      return {
        remote: REMOTE,
        error: new AppError("clone interrupted", "GIT_ERROR", 500),
      } as Awaited<ReturnType<typeof syncOrImportProject>>;
    });

    const msg = message(syncMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    const status = await syncStatus();
    expect(status?.lastSyncStatus).toBe("in_progress");
    expect(status?.claimedBy).toBe("imp_2");
  });

  it("leaves a newer sync's claim when its job is deleted and the sync throws", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(syncOrImportProject).mockImplementation(async () => {
      raw.prepare("DELETE FROM import_jobs WHERE id = 'imp_1'").run();
      await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger, "imp_2");
      throw new Error("connection reset");
    });

    const msg = message(syncMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    const status = await syncStatus();
    expect(status?.lastSyncStatus).toBe("in_progress");
    expect(status?.claimedBy).toBe("imp_2");
  });
});

describe("a cancelled sync beside a newer sync's claim", () => {
  /** imp_old, cancelled, and the newer imp_new at the same path. */
  async function seedCancelledOlder() {
    await seedProject();
    await seedJob("imp_old", "2020-01-01T00:00:00.000Z");
    await seedJob("imp_new");
    raw.prepare("UPDATE import_jobs SET status = 'cancelling' WHERE id = 'imp_old'").run();
    return job("imp_new");
  }

  /**
   * The sync cancels part-way: imp_old is marked cancelled and the claim is
   * written over, for `claimant` or for no job, before the sync fails or throws.
   */
  function cancelMidSync(how: "fails" | "throws", claimant?: string) {
    vi.mocked(syncOrImportProject).mockImplementation(async () => {
      raw.prepare("UPDATE import_jobs SET status = 'cancelling' WHERE id = 'imp_old'").run();
      await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger, claimant);
      if (how === "throws") throw new Error("aborted mid-fetch");
      return { remote: REMOTE, error: new Error("aborted") } as Awaited<
        ReturnType<typeof syncOrImportProject>
      >;
    });
  }

  it("leaves a newer sync's claim in progress when cancelled before it started", async () => {
    const newer = await seedCancelledOlder();
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger, "imp_new");
    const claim = await syncStatus();

    const msg = message(syncMessage({ importId: "imp_old" }));
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(syncOrImportProject).not.toHaveBeenCalled();
    expect(await syncStatus()).toEqual(claim);
    expect(await job("imp_new")).toEqual(newer);
  });

  it("releases its own claim when cancelled before it started", async () => {
    await seedCancelledOlder();
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger, "imp_old");

    const msg = message(syncMessage({ importId: "imp_old" }));
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    const status = await syncStatus();
    expect(status?.lastSyncStatus).toBe("idle");
    expect(status?.claimedBy).toBeUndefined();
  });

  it("releases a claim that names no job when cancelled before it started", async () => {
    await seedCancelledOlder();
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger);

    const msg = message(syncMessage({ importId: "imp_old" }));
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect((await syncStatus())?.lastSyncStatus).toBe("idle");
  });

  it.each(["fails", "throws"] as const)(
    "leaves a newer sync's claim in progress when cancelled while the sync %s",
    async (how) => {
      await seedProject();
      await seedJob("imp_old");
      cancelMidSync(how, "imp_new");

      const msg = message(syncMessage({ importId: "imp_old" }));
      await deliver(msg);

      expect(failedImports()).toEqual([]);
      const status = await syncStatus();
      expect(status?.lastSyncStatus).toBe("in_progress");
      expect(status?.claimedBy).toBe("imp_new");
    },
  );

  it.each(["fails", "throws"] as const)(
    "releases its own claim when cancelled while the sync %s",
    async (how) => {
      await seedProject();
      await seedJob("imp_old");
      cancelMidSync(how, "imp_old");

      const msg = message(syncMessage({ importId: "imp_old" }));
      await deliver(msg);

      const status = await syncStatus();
      expect(status?.lastSyncStatus).toBe("idle");
      expect(status?.claimedBy).toBeUndefined();
    },
  );

  it.each(["fails", "throws"] as const)(
    "releases a claim that names no job when cancelled while the sync %s",
    async (how) => {
      await seedProject();
      await seedJob("imp_old");
      cancelMidSync(how);

      const msg = message(syncMessage({ importId: "imp_old" }));
      await deliver(msg);

      expect((await syncStatus())?.lastSyncStatus).toBe("idle");
    },
  );
});

describe("updateImportStatus with a job id", () => {
  it("refuses a job on another path and writes nothing", async () => {
    await seedJob("imp_1");
    const before = await job("imp_1");

    const result = await updateImportStatus(
      env.DB,
      "@someone-else",
      SLUG,
      "failed",
      logger,
      "Import failed: nope",
      "imp_1",
    );

    expect(result.success).toBe(false);
    expect(await job("imp_1")).toEqual(before);
  });

  it("writes the newest job for the path when no id is given", async () => {
    await seedJob("imp_old", "2020-01-01T00:00:00.000Z");
    await seedJob("imp_new");

    const result = await updateImportStatus(env.DB, NAMESPACE, SLUG, "failed", logger, "x");

    expect(result.success && result.data.id).toBe("imp_new");
    expect((await job("imp_old")).status).toBe("queued");
  });
});

// ============================================================================
// The submodule scan and TREE_TOO_LARGE
// ============================================================================

describe("the submodule scan after an import", () => {
  it("skips the scan without cloning for a tree too large to list, and completes", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(scanForSubmoduleContentNative).mockResolvedValue({
      success: false,
      error: new AppError("tree too large to list", TREE_TOO_LARGE, 413),
    });

    const msg = message(importMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(freshRepoToken).not.toHaveBeenCalled();
    expect(cloneRepo).not.toHaveBeenCalled();
    expect((await job("imp_1")).status).toBe("completed");
    const entry = await getProjectByPath(env.STATE, NAMESPACE, SLUG, logger);
    expect(entry.success && entry.data?.importCompleted).toBe(true);
  });

  it("says in the import's result that the scan was skipped for size (SI-358)", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(scanForSubmoduleContentNative).mockResolvedValue({
      success: false,
      error: new AppError("tree too large to list", TREE_TOO_LARGE, 413),
    });

    await deliver(message(importMessage()));

    const row = raw.prepare("SELECT * FROM import_jobs WHERE id = 'imp_1'").get() as Record<
      string,
      unknown
    >;
    expect(JSON.stringify(row)).toContain("submodule scan was skipped");
  });

  it.each([
    [
      "the read token cannot be minted",
      () => {
        vi.mocked(freshRepoToken).mockResolvedValue({
          success: false,
          error: new AppError("no token", "TOKEN", 500),
        });
      },
    ],
    [
      "the clone fails",
      () => {
        vi.mocked(freshRepoToken).mockResolvedValue({ success: true, data: "t" });
        vi.mocked(cloneRepo).mockResolvedValue({
          success: false,
          error: new AppError("clone failed", "CLONE", 500),
        } as Awaited<ReturnType<typeof cloneRepo>>);
      },
    ],
    [
      "the tree walk fails",
      () => {
        vi.mocked(freshRepoToken).mockResolvedValue({ success: true, data: "t" });
        vi.mocked(cloneRepo).mockResolvedValue({
          success: true,
          data: { fs: {} },
        } as Awaited<ReturnType<typeof cloneRepo>>);
        vi.mocked(scanForSubmoduleContent).mockResolvedValue({
          success: false,
          error: new AppError("walk failed", "WALK", 500),
        });
      },
    ],
    [
      "the read throws",
      () => {
        vi.mocked(freshRepoToken).mockRejectedValue("boom");
      },
    ],
  ])("lets the import through unscanned when %s", async (_label, arrange) => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(scanForSubmoduleContentNative).mockResolvedValue({
      success: false,
      error: new AppError("read API down", "ARTIFACTS_READ_FAILED", 502),
    });
    arrange();

    await deliver(message(importMessage()));

    expect((await job("imp_1")).status).toBe("completed");
  });
});

// ============================================================================
// Cancellation checkpoints and dropped jobs
// ============================================================================

describe("an import cancelled part-way", () => {
  /** Answer "not cancelled" until the given checkpoint, then flag the job. */
  function cancelAtCheck(n: number) {
    let calls = 0;
    vi.mocked(isImportCancelled).mockImplementation(async (db, namespace, slug, log) => {
      calls++;
      if (calls === n) {
        raw.prepare("UPDATE import_jobs SET status = 'cancelling' WHERE id = 'imp_1'").run();
      }
      const { isImportCancelled: actual } =
        await vi.importActual<typeof import("../src/storage/imports")>("../src/storage/imports");
      return actual(db, namespace, slug, log);
    });
  }

  it.each([
    ["right after it starts cloning", 2],
    ["once the clone is in", 3],
    ["during the submodule scan", 4],
    ["just before it completes", 5],
  ])("ends cancelled when cancelled %s", async (_label, checkpoint) => {
    await seedProject();
    await seedJob("imp_1");
    cancelAtCheck(checkpoint);

    const msg = message(importMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(raw.prepare("SELECT id FROM import_jobs WHERE id = 'imp_1'").get()).toBeUndefined();
    expect(failedImports()).toEqual([]);
    const entry = await getProjectByPath(env.STATE, NAMESPACE, SLUG, logger);
    expect(entry.success && entry.data?.importCompleted).toBeUndefined();
  });

  it("ends cancelled, not failed, when cancelled while the import failed", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(importProjectSource).mockImplementation(async () => {
      raw.prepare("UPDATE import_jobs SET status = 'cancelling' WHERE id = 'imp_1'").run();
      return { success: false, error: new Error("aborted") } as Awaited<
        ReturnType<typeof importProjectSource>
      >;
    });

    const msg = message(importMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(failedImports()).toEqual([]);
  });

  it("ends cancelled, not failed, when cancelled while the import threw", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(importProjectSource).mockImplementation(async () => {
      raw.prepare("UPDATE import_jobs SET status = 'cancelling' WHERE id = 'imp_1'").run();
      throw new Error("aborted");
    });

    const msg = message(importMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(raw.prepare("SELECT id FROM import_jobs WHERE id = 'imp_1'").get()).toBeUndefined();
    expect(failedImports()).toEqual([]);
  });

  it("skips an import whose owner is being deleted", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(isTargetDeleting).mockResolvedValueOnce(true);

    const msg = message(importMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(importProjectSource).not.toHaveBeenCalled();
    expect((await job("imp_1")).status).toBe("queued");
  });

  it("skips a sync whose owner is being deleted and releases the claim", async () => {
    await seedProject();
    await seedJob("imp_1");
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger);
    vi.mocked(isTargetDeleting).mockResolvedValueOnce(true);

    const msg = message(syncMessage());
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(syncOrImportProject).not.toHaveBeenCalled();
    expect((await syncStatus())?.lastSyncStatus).toBe("idle");
  });

  it("acks a sync for a project that no longer exists", async () => {
    const msg = message(syncMessage());
    await deliver(msg);
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(syncOrImportProject).not.toHaveBeenCalled();
  });
});

// ============================================================================
// Malformed messages
// ============================================================================

describe("a message the queue cannot read", () => {
  it.each([
    ["null", null],
    ["a string", "github.import"],
    ["an unknown type", { type: "github.export" }],
    ["an import missing its branch", { ...importMessage(), branch: undefined }],
    ["an import with an unparsable URL", { ...importMessage(), githubUrl: "not a url" }],
    ["a sync missing its slug", { ...syncMessage(), slug: 7 }],
    ["a sync with no URL at all", { ...syncMessage(), githubUrl: undefined }],
    ["a sync with an unparsable URL", { ...syncMessage(), githubUrl: "::" }],
  ])("is acked without being processed: %s", async (_label, body) => {
    const msg = message(body);
    await deliver(msg);
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(importProjectSource).not.toHaveBeenCalled();
    expect(syncOrImportProject).not.toHaveBeenCalled();
  });

  it("syncs from sourceUrl with the default depth when the message has no depth", async () => {
    await seedProject();
    await seedJob("imp_1");
    const body = {
      ...syncMessage({ type: "git.sync", provider: "gitlab", trigger: "auto" }),
      githubUrl: undefined,
      sourceUrl: "https://gitlab.com/acme/tools/widgets",
      depth: "deep",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("[]", { status: 200 })),
    );

    const msg = message(body);
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(syncOrImportProject).toHaveBeenCalledWith(
      env.ARTIFACTS,
      expect.objectContaining({ sourceUrl: "https://gitlab.com/acme/tools/widgets", depth: 10 }),
      expect.anything(),
    );
    expect(syncHistory()).toEqual([
      expect.objectContaining({ status: "success", trigger: "auto" }),
    ]);
  });

  it("reads the newest job for the path when reporting progress", async () => {
    await seedProject();
    await seedJob("imp_1");
    await deliver(message(importMessage()));
    const latest = await getImportProgress(env.DB, NAMESPACE, SLUG, logger);
    expect(latest.success && latest.data?.status).toBe("completed");
  });
});

describe("the D1 sync claim (SI-377)", () => {
  function claimRow(): { claimed_by: string; claimed_at_ms: number } | undefined {
    return raw
      .prepare("SELECT claimed_by, claimed_at_ms FROM sync_claims WHERE namespace = ? AND slug = ?")
      .get(NAMESPACE, SLUG) as { claimed_by: string; claimed_at_ms: number } | undefined;
  }

  function putClaim(jobId: string, atMs: number): void {
    raw
      .prepare(
        "INSERT OR REPLACE INTO sync_claims (namespace, slug, claimed_by, claimed_at_ms) VALUES (?, ?, ?, ?)",
      )
      .run(NAMESPACE, SLUG, jobId, atMs);
  }

  function failSync(during?: () => void | Promise<void>) {
    vi.mocked(syncOrImportProject).mockImplementation(async () => {
      await during?.();
      return { remote: REMOTE, error: new Error("fetch failed") } as Awaited<
        ReturnType<typeof syncOrImportProject>
      >;
    });
  }

  it("takes the claim when the job starts, and gives it back when the sync ends", async () => {
    await seedProject();
    await seedJob("imp_1");
    let heldDuringSync: string | undefined;
    failSync(() => {
      heldDuringSync = claimRow()?.claimed_by;
    });

    await deliver(message(syncMessage()));

    expect(heldDuringSync).toBe("imp_1");
    expect(claimRow()).toBeUndefined();
  });

  it("writes how the sync ended while it still holds the claim, then releases it", async () => {
    await seedProject();
    await seedJob("imp_1");
    failSync();
    // When the terminal status is written, no newer sync can have taken the
    // project yet, so its "in progress" can't be written over.
    const claimWhenSettled: Array<string | undefined> = [];
    const put = env.STATE.put.bind(env.STATE);
    vi.spyOn(env.STATE, "put").mockImplementation(async (key, value, options) => {
      if (key.startsWith("sync-status:") && String(value).includes('"failed"')) {
        claimWhenSettled.push(claimRow()?.claimed_by);
      }
      return put(key, value, options);
    });

    await deliver(message(syncMessage()));

    expect(claimWhenSettled).toEqual(["imp_1"]);
    expect(claimRow()).toBeUndefined();
  });

  it("leaves another job's live claim alone when it starts, and when it ends", async () => {
    await seedProject();
    await seedJob("imp_1");
    const at = Date.now();
    putClaim("imp_other", at);
    failSync();

    await deliver(message(syncMessage()));

    expect(claimRow()).toEqual({ claimed_by: "imp_other", claimed_at_ms: at });
  });

  it("leaves the status of the job holding the claim alone when it starts without it", async () => {
    await seedProject();
    await seedJob("imp_1");
    putClaim("imp_other", Date.now());
    await setSyncInProgress(env.STATE, NAMESPACE, SLUG, logger, "imp_other");
    let claimedByDuringSync: string | undefined;
    failSync(async () => {
      claimedByDuringSync = (await syncStatus())?.claimedBy;
    });

    await deliver(message(syncMessage()));

    expect(claimedByDuringSync).toBe("imp_other");
    expect(await syncStatus()).toMatchObject({
      lastSyncStatus: "in_progress",
      claimedBy: "imp_other",
    });
  });

  it("takes over a claim older than any sync could run", async () => {
    await seedProject();
    await seedJob("imp_1");
    putClaim("imp_dead", Date.now() - 31 * 60 * 1000);
    let heldDuringSync: string | undefined;
    failSync(() => {
      heldDuringSync = claimRow()?.claimed_by;
    });

    await deliver(message(syncMessage()));

    expect(heldDuringSync).toBe("imp_1");
    expect(claimRow()).toBeUndefined();
  });

  // The race this issue closes: a newer sync takes the claim after the older
  // job's last look and before its release. The release names its own job, so
  // it no longer matches and the newer claim stays.
  it.each(["fails", "is cancelled"] as const)(
    "keeps a newer sync's claim taken while the older sync ran, when the older one %s",
    async (how) => {
      await seedProject();
      await seedJob("imp_old");
      failSync(() => {
        if (how === "is cancelled") {
          raw.prepare("UPDATE import_jobs SET status = 'cancelling' WHERE id = 'imp_old'").run();
        }
        putClaim("imp_new", Date.now());
      });

      await deliver(message(syncMessage({ importId: "imp_old" })));

      expect(claimRow()?.claimed_by).toBe("imp_new");
    },
  );

  // An older job that ran or waited past its claim's lifetime: a newer sync
  // took the project and wrote its own "in progress". The older job's ending
  // must not write over the status the newer sync owns.
  it("leaves the status to a newer sync that took the claim while the older one ran", async () => {
    await seedProject();
    await seedJob("imp_old");
    failSync(() => {
      putClaim("imp_new", Date.now());
    });
    await deliver(message(syncMessage({ importId: "imp_old" })));

    expect(claimRow()?.claimed_by).toBe("imp_new");
    expect((await syncStatus())?.lastSyncStatus).not.toBe("failed");
  });

  it("writes the status and releases when its own claim lapsed and nobody took it", async () => {
    await seedProject();
    await seedJob("imp_1");
    failSync(() => {
      raw.prepare("DELETE FROM sync_claims").run();
    });

    await deliver(message(syncMessage()));

    expect((await syncStatus())?.lastSyncStatus).toBe("failed");
    expect(claimRow()).toBeUndefined();
  });

  it("still writes the status when the claim can't be read at the end", async () => {
    await seedProject();
    await seedJob("imp_1");
    const prepare = env.DB.prepare.bind(env.DB);
    failSync(() => {
      vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
        if (sql.includes("INSERT INTO sync_claims")) throw new Error("D1 unavailable");
        return prepare(sql);
      });
    });

    await deliver(message(syncMessage()));

    expect((await syncStatus())?.lastSyncStatus).toBe("failed");
  });
});

// ============================================================================
// A catch-up sync after a missed push (SI-380)
// ============================================================================

describe("a sync started by the hourly missed-push check (SI-380)", () => {
  function historyWithReason() {
    return raw
      .prepare("SELECT status, trigger, reason, error_message FROM sync_history ORDER BY id")
      .all() as Array<{
      status: string;
      trigger: string;
      reason: string | null;
      error_message: string | null;
    }>;
  }

  function stubHead(sha: string) {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              sha,
              commit: { message: "m", author: { name: "a", email: "e", date: "d" } },
              html_url: "u",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
  }

  it("records its success as auto with the reason missed webhook", async () => {
    await seedProject();
    await seedJob("imp_1");
    stubHead("c0ffee");

    const msg = message(syncMessage({ trigger: "auto", reason: "missed webhook" }));
    await deliver(msg);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(historyWithReason()).toEqual([
      { status: "success", trigger: "auto", reason: "missed webhook", error_message: null },
    ]);
  });

  it("records its failure with the same reason", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(syncOrImportProject).mockResolvedValue({
      remote: REMOTE,
      error: new Error("Branch not found on the source"),
    } as Awaited<ReturnType<typeof syncOrImportProject>>);

    await deliver(message(syncMessage({ trigger: "auto", reason: "missed webhook" })));

    expect(historyWithReason()).toEqual([
      expect.objectContaining({ status: "failed", trigger: "auto", reason: "missed webhook" }),
    ]);
  });

  it("records the reason when the sync throws on its last delivery", async () => {
    await seedProject();
    await seedJob("imp_1");
    vi.mocked(syncOrImportProject).mockRejectedValue(new Error("connection reset"));

    await deliver(message(syncMessage({ trigger: "auto", reason: "missed webhook" }), 4));

    expect(historyWithReason()).toEqual([
      expect.objectContaining({ status: "failed", trigger: "auto", reason: "missed webhook" }),
    ]);
  });

  it("stores no reason for a message whose reason is not a known one", async () => {
    await seedProject();
    await seedJob("imp_1");
    stubHead("c0ffee");

    await deliver(
      message({ ...syncMessage({ trigger: "auto" }), reason: "<script>alert(1)</script>" }),
    );

    expect(historyWithReason()).toEqual([
      expect.objectContaining({ status: "success", trigger: "auto", reason: null }),
    ]);
  });

  it("stores no reason for a webhook sync", async () => {
    await seedProject();
    await seedJob("imp_1");
    stubHead("c0ffee");

    await deliver(message(syncMessage()));

    expect(historyWithReason()).toEqual([
      expect.objectContaining({ status: "success", trigger: "webhook", reason: null }),
    ]);
  });
});
