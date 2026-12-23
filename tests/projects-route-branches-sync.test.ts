/**
 * SI-309, second half: the branches of `src/routes/projects.ts` that change a
 * project as a whole — sync (`POST .../sync`, this router's copy, which the
 * Worker serves ahead of the duplicate in routes/sync-management.ts), its
 * status, project creation, deletion and the move into an organization —
 * driven through the whole Worker with real auth, real SQLite and an in-memory
 * KV. Anything that reaches a git provider, Artifacts or a queue is stood in
 * for; storage runs for real unless a test makes one call fail.
 *
 * Deletion and the move are owner-only, and answer everyone else with the
 * same 404 a missing project gets.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/storage/git-ops", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/git-ops")>();
  // Pushes the new project's first commit to Artifacts: set per test.
  return { ...actual, initAndPush: vi.fn() };
});

vi.mock("../src/storage/state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/state")>();
  return {
    ...actual,
    getProjectByPath: vi.fn(actual.getProjectByPath),
    setProject: vi.fn(actual.setProject),
  };
});

vi.mock("../src/storage/imports", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/imports")>();
  return {
    ...actual,
    createImportJob: vi.fn(actual.createImportJob),
    getImportProgress: vi.fn(actual.getImportProgress),
  };
});

vi.mock("../src/storage/sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/sync")>();
  return {
    ...actual,
    // Reaches the git provider: set per test.
    checkForSyncUpdates: vi.fn(),
    getSyncStatus: vi.fn(actual.getSyncStatus),
  };
});

vi.mock("../src/storage/push-mirrors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/push-mirrors")>();
  return { ...actual, pushMirrorMode: vi.fn(actual.pushMirrorMode) };
});

vi.mock("../src/services/project-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/project-sync")>();
  return { ...actual, syncOrImportProject: vi.fn() };
});

vi.mock("../src/queue/import-queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/queue/import-queue")>();
  return { ...actual, queueImportJob: vi.fn(), queueSyncJob: vi.fn() };
});

vi.mock("../src/storage/deletion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/deletion")>();
  return { ...actual, captureDeletionTarget: vi.fn(actual.captureDeletionTarget) };
});

vi.mock("../src/storage/deletion-jobs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/deletion-jobs")>();
  return { ...actual, createDeletionJob: vi.fn(actual.createDeletionJob) };
});

vi.mock("../src/queue/deletion-runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/queue/deletion-runner")>();
  // The cascade itself is the deletion runner's own suite; here it is only started.
  return { ...actual, runDeletionJob: vi.fn() };
});

vi.mock("../src/services/project-move", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/project-move")>();
  return { ...actual, moveProjectToOrg: vi.fn(actual.moveProjectToOrg) };
});

vi.mock("../src/storage/project-namespace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/project-namespace")>();
  return { ...actual, claimNamespace: vi.fn(actual.claimNamespace) };
});

import app from "../src/index";
import { runDeletionJob } from "../src/queue/deletion-runner";
import { queueSyncJob } from "../src/queue/import-queue";
import { AGENT_CANNOT_DELETE_PROJECT_MESSAGE } from "../src/routes/projects";
import { moveProjectToOrg } from "../src/services/project-move";
import { syncOrImportProject } from "../src/services/project-sync";
import { captureDeletionTarget } from "../src/storage/deletion";
import { createDeletionJob } from "../src/storage/deletion-jobs";
import { initAndPush } from "../src/storage/git-ops";
import { createImportJob, getImportProgress } from "../src/storage/imports";
import { claimNamespace } from "../src/storage/project-namespace";
import { pushMirrorMode, upsertPushMirror } from "../src/storage/push-mirrors";
import { getProjectByPath, setProject } from "../src/storage/state";
import { checkForSyncUpdates, getSyncStatus } from "../src/storage/sync";
import type { ProjectEntry } from "../src/types";
import { AppError } from "../src/utils/errors";
import { createLogger } from "../src/utils/logger";
import { err, ok } from "../src/utils/result";
import { makeFakeKV } from "./helpers/fake-kv";
import {
  type BodyOptions,
  backgroundContext,
  buildRequest,
  type Caller,
  errorOf,
  expectInternalError,
  expectProjectNotFound,
  OTHER,
  orgProject,
  PERSONAL,
  PUBLIC,
  project,
  seedImport as seedImportRow,
  seedPeople,
  storageError,
  type TestEnv,
  type Tokens,
} from "./helpers/projects-route-harness";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const realState =
  await vi.importActual<typeof import("../src/storage/state")>("../src/storage/state");

const logger = createLogger({ component: "projects-route-branches-sync-test" });
const background = backgroundContext();

let env: TestEnv;
let tokens: Tokens;
let ORG_PROJECT: ProjectEntry;

/** A stand-in Artifacts binding: creates hand back a remote, nothing is stored. */
function fakeArtifacts() {
  return {
    create: vi.fn(async (name: string) => ({
      remote: `https://acct.artifacts.cloudflare.net/git/x/${name}.git`,
      token: "artifacts-capability",
    })),
    delete: vi.fn(async () => {}),
  };
}

beforeAll(async () => {
  const { db } = makeSqliteD1();
  env = { DB: db, STATE: makeFakeKV() } as unknown as TestEnv;
  const people = await seedPeople(env, logger);
  tokens = people.tokens;
  ORG_PROJECT = orgProject(people.orgId);
});

let originalFetch: typeof fetch;
beforeAll(() => {
  originalFetch = globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

/** The sync claim D1 holds for a project path (SI-377), or null. */
async function claimOn(entry: { namespace: string; slug: string }): Promise<string | null> {
  const row = await env.DB.prepare(
    "SELECT claimed_by FROM sync_claims WHERE namespace = ? AND slug = ?",
  )
    .bind(entry.namespace, entry.slug)
    .first<{ claimed_by: string }>();
  return row?.claimed_by ?? null;
}

beforeEach(async () => {
  // Back to each wrapper's real implementation (or none, for the stand-ins).
  vi.resetAllMocks();
  // Nothing here should reach the network; fail loudly if a route does.
  globalThis.fetch = vi.fn(async () => new Response("unexpected", { status: 599 })) as never;
  vi.mocked(runDeletionJob).mockResolvedValue(ok(undefined) as never);
  background.reset();
  env.STATE.store.clear();
  // Sync claims live in D1 (SI-377); a queued sync's stays, as its mocked job
  // never runs, so each test starts with none.
  await env.DB.prepare("DELETE FROM sync_claims").run();
  for (const entry of [PERSONAL, OTHER, PUBLIC, ORG_PROJECT]) {
    const saved = await realState.setProject(env.STATE, entry, logger);
    if (!saved.success) throw saved.error;
  }
  for (const table of ["import_jobs", "deletion_jobs", "push_mirrors", "namespace_claims"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  // Bindings the individual tests switch on.
  env.IMPORT_QUEUE = undefined as never;
  env.ARTIFACTS = undefined as never;
});

afterEach(async () => {
  await background.settle();
});

/** Through the whole Worker, as a client would. */
async function call(
  method: string,
  path: string,
  who: Caller,
  body?: unknown,
  opts: BodyOptions = {},
): Promise<Response> {
  return await app.fetch(buildRequest(method, path, tokens[who], body, opts), env, background.ctx);
}

type Target = "personal" | "org" | "public" | "missing";

function entryFor(target: Exclude<Target, "missing">): ProjectEntry {
  if (target === "org") return ORG_PROJECT;
  if (target === "public") return PUBLIC;
  return PERSONAL;
}

function pathFor(target: Target, suffix = ""): string {
  const base =
    target === "missing"
      ? "/api/projects/@owner/no-such-project"
      : `/api/projects/${entryFor(target).namespace}/${entryFor(target).slug}`;
  return suffix === "" ? base : `${base}/${suffix}`;
}

/** A storage failure on one project's KV read; every other read runs for real. */
function failProjectReadFor(entry: ProjectEntry): void {
  vi.mocked(getProjectByPath).mockImplementation(async (kv, namespace, slug, lg) =>
    namespace === entry.namespace && slug === entry.slug
      ? err(new AppError("KV is unavailable", "STORAGE_ERROR", 500))
      : realState.getProjectByPath(kv, namespace, slug, lg),
  );
}

async function storedProject(namespace: string, slug: string): Promise<ProjectEntry | undefined> {
  const found = await realState.getProjectByPath(env.STATE, namespace, slug, logger);
  return found.success ? found.data : undefined;
}

const seedImport = (
  entry: { id: string; namespace: string; slug: string },
  status: string,
  opts?: { updatedAt?: string; depth?: number },
) => seedImportRow(env, logger, entry, status, opts);

/** Callers a READ route must answer exactly as it answers a missing project. */
const unreadable: Array<[string, Caller, Target]> = [
  ["an outsider, on a private personal project", "outsider", "personal"],
  ["an outsider, on a private org project", "outsider", "org"],
  ["the owner's token bound to another project", "boundElsewhere", "personal"],
  ["anyone, on a project that does not exist", "owner", "missing"],
];

// ---------------------------------------------------------------------------
// POST .../sync (this router's copy, which the Worker serves) and GET .../sync/status
// ---------------------------------------------------------------------------

async function putProject(entry: ProjectEntry): Promise<ProjectEntry> {
  const saved = await realState.setProject(env.STATE, entry, logger);
  if (!saved.success) throw saved.error;
  return entry;
}

const NEEDS_SYNC = {
  hasUpdates: true,
  commitsBehind: 2,
  latestCommit: "e".repeat(40),
};

describe("POST .../sync", () => {
  const form = { form: {} as Record<string, string> };

  it("answers an agent with 401: a sync is a person's", async () => {
    const res = await call("POST", pathFor("personal", "sync"), "agent", {});
    expect(res.status).toBe(401);
    expect(checkForSyncUpdates).not.toHaveBeenCalled();
  });

  it.each([
    ["an org member with read only", "reader", "org"],
    ["an outsider", "outsider", "personal"],
  ] as const)("refuses %s with the namespace 403", async (_label, who, target) => {
    const res = await call("POST", pathFor(target, "sync"), who, {});
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe(
      "You can only sync projects in your own namespace or in an organization you have write access to",
    );
  });

  it("gives an outsider the same 403 for a project that does not exist", async () => {
    const res = await call("POST", "/api/projects/@owner/no-such-project/sync", "outsider", {});
    expect(res.status).toBe(403);
  });

  it("answers a token bound to another project with the missing-project 404", async () => {
    await expectProjectNotFound(
      await call("POST", pathFor("personal", "sync"), "boundElsewhere", {}),
    );
  });

  it("answers 404 for a project of the caller's own that does not exist", async () => {
    await expectProjectNotFound(await call("POST", pathFor("missing", "sync"), "owner", {}));
  });

  it("answers 500 when the project entry can't be read", async () => {
    failProjectReadFor(PERSONAL);
    await expectInternalError(await call("POST", pathFor("personal", "sync"), "owner", {}));
  });

  it("syncs nothing when it can't tell whether the project mirrors to GitHub", async () => {
    vi.mocked(pushMirrorMode).mockResolvedValue("unknown");
    const json = await call("POST", pathFor("personal", "sync"), "owner", {});
    expect(json.status).toBe(503);
    expect(((await json.json()) as { code: string }).code).toBe("PUSH_MIRROR_UNKNOWN");
    const page = await call("POST", pathFor("personal", "sync"), "owner", undefined, form);
    expect(page.status).toBe(302);
    expect(page.headers.get("Location")).toBe("/@owner/repo?sync=error&reason=mirror-unknown");
    expect(checkForSyncUpdates).not.toHaveBeenCalled();
  });

  it("refuses to pull into a project that pushes to its GitHub mirror", async () => {
    vi.mocked(pushMirrorMode).mockResolvedValue("forge");
    const json = await call("POST", pathFor("personal", "sync"), "owner", {});
    expect(json.status).toBe(409);
    expect(((await json.json()) as { code: string }).code).toBe("PUSH_MIRROR_ENABLED");
    const page = await call("POST", pathFor("personal", "sync"), "owner", undefined, form);
    expect(page.headers.get("Location")).toBe("/@owner/repo?sync=error&reason=push-mirror");
  });

  it("refuses a project with no source, as JSON and as a page", async () => {
    await putProject(project({ id: "proj_blank", slug: "blank", sourceUrl: undefined }));
    const json = await call("POST", "/api/projects/@owner/blank/sync", "owner", {});
    expect(json.status).toBe(400);
    expect(await errorOf(json)).toBe("Project is not connected to a remote repository");
    const page = await call("POST", "/api/projects/@owner/blank/sync", "owner", undefined, form);
    expect(page.headers.get("Location")).toBe("/@owner/blank?sync=error&reason=no-source-url");
  });

  it("refuses a source on a provider it can't sync from", async () => {
    await putProject(
      project({
        id: "proj_elsewhere",
        slug: "elsewhere",
        sourceUrl: "https://git.example.org/a/b",
      }),
    );
    const json = await call("POST", "/api/projects/@owner/elsewhere/sync", "owner", {});
    expect(json.status).toBe(400);
    expect(await errorOf(json)).toMatch(/not from a supported provider/);
    const page = await call(
      "POST",
      "/api/projects/@owner/elsewhere/sync",
      "owner",
      undefined,
      form,
    );
    expect(page.headers.get("Location")).toBe(
      "/@owner/elsewhere?sync=error&reason=unsupported-provider",
    );
  });

  it("refuses a second sync while one is running", async () => {
    // Another job's live claim (SI-377: the claim lives in D1).
    await env.DB.prepare(
      "INSERT INTO sync_claims (namespace, slug, claimed_by, claimed_at_ms) VALUES (?, ?, 'other-job', ?)",
    )
      .bind(PERSONAL.namespace, PERSONAL.slug, Date.now())
      .run();
    const json = await call("POST", pathFor("personal", "sync"), "owner", {});
    expect(json.status).toBe(400);
    expect(await errorOf(json)).toBe("A sync is already in progress for this project");
    const page = await call("POST", pathFor("personal", "sync"), "owner", undefined, form);
    expect(page.headers.get("Location")).toBe("/@owner/repo?sync=error&reason=sync-in-progress");
    expect(checkForSyncUpdates).not.toHaveBeenCalled();
    // The other job's claim is left as it was.
    expect(await claimOn(PERSONAL)).toBe("other-job");
  });

  it("records a failed update check on the project", async () => {
    vi.mocked(checkForSyncUpdates).mockResolvedValue(storageError("GitHub said no"));
    await expectInternalError(await call("POST", pathFor("personal", "sync"), "owner", {}));
    const stored = await realState.getProjectByPath(env.STATE, "@owner", "repo", logger);
    expect(stored.success && stored.data.lastSyncError).toBe("GitHub said no");
    // The claim taken for the sync is given back.
    expect(await claimOn(PERSONAL)).toBeNull();
    const page = await call("POST", pathFor("personal", "sync"), "owner", undefined, form);
    expect(page.headers.get("Location")).toBe("/@owner/repo?sync=error&reason=check-failed");
  });

  it("uses the static credential for a source URL it can't parse into owner and repo", async () => {
    await putProject(
      project({
        id: "proj_odd",
        slug: "odd",
        sourceUrl: "https://github.com/only-owner",
        sourceProvider: "github",
      }),
    );
    vi.mocked(checkForSyncUpdates).mockResolvedValue(ok({ hasUpdates: false } as never));
    const res = await call("POST", "/api/projects/@owner/odd/sync", "owner", {});
    expect(res.status).toBe(200);
    expect(checkForSyncUpdates).toHaveBeenCalledOnce();
  });

  it("starts nothing when the source has no new commits", async () => {
    vi.mocked(checkForSyncUpdates).mockResolvedValue(ok({ hasUpdates: false } as never));
    const json = await call("POST", pathFor("personal", "sync"), "owner", {});
    expect(json.status).toBe(200);
    expect(await json.json()).toMatchObject({ hasUpdates: false, message: "No updates available" });
    // The claim is given back, so the page's sync right after is not refused,
    // even though the stand-in check leaves the "syncing" status record.
    expect(await claimOn(PERSONAL)).toBeNull();
    const page = await call("POST", pathFor("personal", "sync"), "owner", undefined, form);
    expect(page.headers.get("Location")).toBe("/@owner/repo");
    const jobs = await env.DB.prepare("SELECT COUNT(*) AS n FROM import_jobs").first<{
      n: number;
    }>();
    expect(jobs?.n).toBe(0);
  });

  it("answers 500 when the sync job can't be created", async () => {
    vi.mocked(checkForSyncUpdates).mockResolvedValue(ok(NEEDS_SYNC as never));
    vi.mocked(createImportJob).mockResolvedValue(storageError());
    await expectInternalError(await call("POST", pathFor("personal", "sync"), "owner", {}));
    const page = await call("POST", pathFor("personal", "sync"), "owner", undefined, form);
    expect(page.headers.get("Location")).toBe("/@owner/repo?sync=error&reason=job-create-failed");
    expect(await claimOn(PERSONAL)).toBeNull();
  });

  it("queues the sync for an org writer, inheriting the import's depth", async () => {
    env.IMPORT_QUEUE = {} as never;
    vi.mocked(checkForSyncUpdates).mockResolvedValue(ok(NEEDS_SYNC as never));
    await seedImport(ORG_PROJECT, "completed", { depth: 0 });
    const res = await call("POST", pathFor("org", "sync"), "writer", {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "queued", commitsBehind: 2 });
    expect(vi.mocked(queueSyncJob).mock.calls[0]?.[1]).toMatchObject({
      namespace: "@acme",
      slug: "app",
      depth: 0,
      provider: "github",
    });
  });

  it("redirects a page's sync to the project once queued", async () => {
    env.IMPORT_QUEUE = {} as never;
    vi.mocked(checkForSyncUpdates).mockResolvedValue(ok(NEEDS_SYNC as never));
    const page = await call("POST", pathFor("personal", "sync"), "owner", undefined, form);
    expect(page.headers.get("Location")).toBe("/@owner/repo?sync=queued");
    // A queued sync keeps its claim, named for its job, for the job to release.
    const job = await env.DB.prepare("SELECT id FROM import_jobs LIMIT 1").first<{ id: string }>();
    expect(await claimOn(PERSONAL)).toBe(job?.id);
  });

  it("marks the job failed and fails the request when the queue refuses the sync", async () => {
    env.IMPORT_QUEUE = {} as never;
    vi.mocked(checkForSyncUpdates).mockResolvedValue(ok(NEEDS_SYNC as never));
    vi.mocked(queueSyncJob).mockRejectedValue(new Error("queue full"));
    const res = await call("POST", pathFor("personal", "sync"), "owner", {});
    expect(res.status).toBe(500);
    const job = await env.DB.prepare("SELECT status FROM import_jobs LIMIT 1").first<{
      status: string;
    }>();
    expect(job?.status).toBe("failed");
    expect(await claimOn(PERSONAL)).toBeNull();
  });

  describe("without a queue, the sync runs in the request's background", () => {
    beforeEach(() => {
      vi.mocked(checkForSyncUpdates).mockResolvedValue(ok(NEEDS_SYNC as never));
    });

    async function syncAndSettle(): Promise<string | undefined> {
      const res = await call("POST", pathFor("personal", "sync"), "owner", {});
      expect(res.status).toBe(200);
      await background.settle();
      const job = await env.DB.prepare("SELECT status FROM import_jobs LIMIT 1").first<{
        status: string;
      }>();
      // However the background sync ended, it gave its claim back.
      expect(await claimOn(PERSONAL)).toBeNull();
      return job?.status;
    }

    it("records an incremental fetch that failed", async () => {
      vi.mocked(syncOrImportProject).mockResolvedValue({
        remote: PERSONAL.remote,
        error: new Error("diverged"),
      } as never);
      expect(await syncAndSettle()).toBe("failed");
      const stored = await realState.getProjectByPath(env.STATE, "@owner", "repo", logger);
      expect(stored.success && stored.data.lastSyncError).toBe("Sync failed: diverged");
    });

    it("records a sync that threw", async () => {
      vi.mocked(syncOrImportProject).mockRejectedValue(new Error("worker crashed"));
      expect(await syncAndSettle()).toBe("failed");
    });

    it("completes a sync and keeps the last synced commit when the provider can't be asked", async () => {
      vi.mocked(syncOrImportProject).mockResolvedValue({ remote: PERSONAL.remote } as never);
      env.ARTIFACTS = {} as never;
      expect(await syncAndSettle()).toBe("completed");
      const stored = await realState.getProjectByPath(env.STATE, "@owner", "repo", logger);
      expect(stored.success && stored.data.lastSyncedCommit).toBe("unknown");
    });
  });
});

describe("GET .../sync/status", () => {
  it.each(unreadable)("answers %s with the missing-project 404", async (_label, who, target) => {
    await expectProjectNotFound(await call("GET", pathFor(target, "sync/status"), who));
  });

  it("answers 500 when the project entry can't be read", async () => {
    failProjectReadFor(PERSONAL);
    await expectInternalError(await call("GET", pathFor("personal", "sync/status"), "owner"));
  });

  it("still answers when the sync status and import job can't be read", async () => {
    vi.mocked(getSyncStatus).mockResolvedValue(storageError());
    vi.mocked(getImportProgress).mockResolvedValue(storageError());
    const res = await call("GET", pathFor("personal", "sync/status"), "owner");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.importProgress).toBeUndefined();
    expect(body.hasUpdates).toBeUndefined();
  });

  it("shows a mirror's failure detail to a writer and only its state to a reader", async () => {
    const saved = await upsertPushMirror(env.DB, logger, {
      projectId: PUBLIC.id,
      namespace: PUBLIC.namespace,
      slug: PUBLIC.slug,
      repoOwner: "example",
      repoName: "open",
      enabled: false,
      configuredBy: "usr_owner",
    });
    if (!saved.success) throw saved.error;
    await env.DB.prepare("UPDATE push_mirrors SET last_error = ? WHERE project_id = ?")
      .bind("push refused by the remote", PUBLIC.id)
      .run();

    const owner = (await (await call("GET", pathFor("public", "sync/status"), "owner")).json()) as {
      mirror: Record<string, unknown>;
    };
    expect(owner.mirror.lastError).toBe("push refused by the remote");

    const reader = (await (
      await call("GET", pathFor("public", "sync/status"), "outsider")
    ).json()) as { mirror: Record<string, unknown>; lastSyncError?: unknown };
    expect(reader.mirror.repo).toBe("example/open");
    expect(reader.mirror).not.toHaveProperty("lastError");
    expect(reader.mirror).not.toHaveProperty("attempts");
    expect(reader).not.toHaveProperty("lastSyncError");
  });

  it("shows a writer the import job's last logs and its errors", async () => {
    const id = await seedImport(PERSONAL, "failed");
    await env.DB.prepare("UPDATE import_jobs SET errors = ? WHERE id = ?")
      .bind(JSON.stringify(["clone failed"]), id)
      .run();
    const res = await call("GET", pathFor("personal", "sync/status"), "owner");
    const body = (await res.json()) as { importProgress: { errors?: string[] } };
    expect(body.importProgress.errors).toEqual(["clone failed"]);
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/projects/:namespace/:slug and its form alias POST .../delete
// ---------------------------------------------------------------------------

describe("project deletion", () => {
  const confirm = { confirm: "@owner/repo" };

  async function deletionJobs(): Promise<number> {
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM deletion_jobs").first<{
      n: number;
    }>();
    return row?.n ?? 0;
  }

  it.each([
    ["an org member with read only, on an org project", "reader", "org"],
    ["an outsider", "outsider", "personal"],
    ["an outsider, on a public project", "outsider", "public"],
    ["the owner's token bound to another project", "boundElsewhere", "personal"],
    ["anyone, on a project that does not exist", "owner", "missing"],
  ] as const)("answers %s with the missing-project 404", async (_label, who, target) => {
    const path = pathFor(target);
    const res = await call("DELETE", path, who, { confirm: path.replace("/api/projects/", "") });
    await expectProjectNotFound(res);
    expect(await deletionJobs()).toBe(0);
  });

  it("tells an org writer, who isn't an org admin, that they lack the role", async () => {
    const path = pathFor("org");
    const res = await call("DELETE", path, "writer", {
      confirm: path.replace("/api/projects/", ""),
    });
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe("Project access denied");
    expect(await deletionJobs()).toBe(0);
  });

  it("starts the deletion of an org project for an org admin, and audits who and as what", async () => {
    const path = pathFor("org");
    const confirmation = path.replace("/api/projects/", "");
    // The same confirmation step as for an owner.
    const wrong = await call("DELETE", path, "owner", { confirm: confirmation.toUpperCase() });
    expect(wrong.status).toBe(400);
    expect(await deletionJobs()).toBe(0);

    const res = await call("DELETE", path, "owner", { confirm: confirmation });
    expect(res.status).toBe(202);
    expect(await deletionJobs()).toBe(1);
    await background.settle();
    const audit = await env.DB.prepare(
      "SELECT actor_type, actor_id, org_id, detail FROM audit_log WHERE action = 'deletion.requested' ORDER BY rowid DESC LIMIT 1",
    ).first<{ actor_type: string; actor_id: string; org_id: string | null; detail: string }>();
    expect(audit).toMatchObject({
      actor_type: "user",
      actor_id: "usr_owner",
      org_id: ORG_PROJECT.ownerId,
    });
    expect(JSON.parse(audit?.detail ?? "{}")).toMatchObject({ deletedAs: "org_admin" });
  });

  it("refuses a confirmation that isn't the exact path", async () => {
    const res = await call("DELETE", pathFor("personal"), "owner", { confirm: "@owner/REPO" });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe('Confirmation must exactly equal "@owner/repo"');
    expect(await deletionJobs()).toBe(0);
  });

  it("reads a body that isn't JSON as no confirmation", async () => {
    const res = await call("DELETE", pathFor("personal"), "owner", undefined, {
      rawBody: "{not json",
    });
    expect(res.status).toBe(400);
  });

  it("starts the deletion for the owner and answers 202 with the job", async () => {
    const res = await call("DELETE", pathFor("personal"), "owner", confirm);
    expect(res.status).toBe(202);
    const body = (await res.json()) as { status: string; jobId: string };
    expect(body.status).toBe("deleting");
    expect(await deletionJobs()).toBe(1);
    await background.settle();
    expect(runDeletionJob).toHaveBeenCalledOnce();
    const audit = await env.DB.prepare(
      "SELECT actor_type, actor_id, detail FROM audit_log WHERE action = 'deletion.requested' ORDER BY rowid DESC LIMIT 1",
    ).first<{ actor_type: string; actor_id: string; detail: string }>();
    expect(audit).toMatchObject({ actor_type: "user", actor_id: "usr_owner" });
    expect(JSON.parse(audit?.detail ?? "{}")).toMatchObject({ deletedAs: "owner" });
  });

  it("answers a second delete with the job already running, starting no other", async () => {
    const first = (await (await call("DELETE", pathFor("personal"), "owner", confirm)).json()) as {
      jobId: string;
    };
    const again = await call("DELETE", pathFor("personal"), "owner", confirm);
    expect(again.status).toBe(202);
    expect(((await again.json()) as { jobId: string }).jobId).toBe(first.jobId);
    expect(await deletionJobs()).toBe(1);
    const page = await call("POST", pathFor("personal", "delete"), "owner", undefined, {
      form: confirm,
    });
    expect(page.status).toBe(302);
    expect(page.headers.get("Location")).toBe("/");
  });

  it("takes the confirmation from the settings page's form and sends it home", async () => {
    const res = await call("POST", pathFor("personal", "delete"), "owner", undefined, {
      form: confirm,
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");
    expect(await deletionJobs()).toBe(1);
  });

  it("still answers 202 when the immediate drive fails; the sweep finishes it", async () => {
    vi.mocked(runDeletionJob).mockResolvedValue(storageError("cascade failed") as never);
    const res = await call("DELETE", pathFor("personal"), "owner", confirm);
    expect(res.status).toBe(202);
    await background.settle();
    expect(runDeletionJob).toHaveBeenCalledOnce();
  });

  it("answers 500 and starts nothing when the deletion target can't be captured", async () => {
    vi.mocked(captureDeletionTarget).mockResolvedValue(storageError("KV list failed"));
    await expectInternalError(await call("DELETE", pathFor("personal"), "owner", confirm));
    expect(await deletionJobs()).toBe(0);
  });

  it("answers 500 when the deletion job can't be recorded", async () => {
    vi.mocked(createDeletionJob).mockResolvedValue(storageError());
    await expectInternalError(await call("DELETE", pathFor("personal"), "owner", confirm));
    expect(runDeletionJob).not.toHaveBeenCalled();
  });

  it("refuses the owner's agent with 403: a signed-in owner deletes a project", async () => {
    const before = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'deletion.requested'",
    ).first<{ n: number }>();
    const res = await call("DELETE", pathFor("personal"), "agent", confirm);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: AGENT_CANNOT_DELETE_PROJECT_MESSAGE,
      code: "AGENT_NOT_ALLOWED",
    });
    const after = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'deletion.requested'",
    ).first<{ n: number }>();
    expect(after?.n).toBe(before?.n);
  });
});

// ---------------------------------------------------------------------------
// POST .../move
// ---------------------------------------------------------------------------

describe("POST .../move", () => {
  const moveOther = { org: "acme", confirm: "@owner/other" };
  const otherPath = "/api/projects/@owner/other/move";

  it("moves the owner's project into an org they administer", async () => {
    const res = await call("POST", otherPath, "owner", moveOther);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ from: "@owner/other", to: "@acme/other" });
    expect((await storedProject("@acme", "other"))?.ownerType).toBe("org");
  });

  it("sends the settings form to the moved project's settings", async () => {
    const res = await call("POST", otherPath, "owner", undefined, { form: moveOther });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/@acme/other/settings");
  });

  it("answers an agent with 401: a person moves a project", async () => {
    const res = await call("POST", otherPath, "agent", moveOther);
    expect(res.status).toBe(401);
    expect(moveProjectToOrg).not.toHaveBeenCalled();
  });

  it.each([
    ["an org writer, on someone else's project", "writer", "personal"],
    ["an outsider", "outsider", "personal"],
    ["the owner's token bound to another project", "boundElsewhere", "personal"],
    ["anyone, on a project that does not exist", "owner", "missing"],
  ] as const)("answers %s with the missing-project 404", async (_label, who, target) => {
    const res = await call("POST", pathFor(target, "move"), who, {
      org: "acme",
      confirm: "@owner/repo",
    });
    await expectProjectNotFound(res);
    expect(moveProjectToOrg).not.toHaveBeenCalled();
  });

  it.each([
    ["no org", { confirm: "@owner/other" }, /^org must be/],
    ["an empty org", { org: "", confirm: "@owner/other" }, /^org must be/],
    ["a wrong confirmation", { org: "acme", confirm: "@owner/OTHER" }, /^Confirmation must/],
  ])("refuses %s with a 400 over the API", async (_label, body, message) => {
    const res = await call("POST", otherPath, "owner", body);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatch(message);
    expect(moveProjectToOrg).not.toHaveBeenCalled();
  });

  it.each([
    ["no org", { confirm: "@owner/other" }, "ORG_NOT_FOUND"],
    ["a wrong confirmation", { org: "acme", confirm: "nope" }, "CONFIRM"],
  ])("sends the form back to settings for %s", async (_label, form, code) => {
    const res = await call("POST", otherPath, "owner", undefined, { form });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(`/@owner/other/settings?move_error=${code}#move`);
  });

  it("reads a body that isn't JSON as no org", async () => {
    const res = await call("POST", otherPath, "owner", undefined, { rawBody: "{not json" });
    expect(res.status).toBe(400);
  });

  it("refuses a move into an org the owner isn't an admin of, as JSON and as a page", async () => {
    const json = await call("POST", otherPath, "owner", { ...moveOther, org: "nope" });
    expect(json.status).toBe(404);
    expect(((await json.json()) as { code: string }).code).toBe("ORG_NOT_FOUND");
    const page = await call("POST", otherPath, "owner", undefined, {
      form: { ...moveOther, org: "nope" },
    });
    expect(page.headers.get("Location")).toBe(
      "/@owner/other/settings?move_error=ORG_NOT_FOUND#move",
    );
    expect(await storedProject("@owner", "other")).toBeDefined();
  });

  it("answers a failure on the server's side as an error, even from the form", async () => {
    vi.mocked(moveProjectToOrg).mockResolvedValue(
      err(new AppError("Move unavailable", "MOVE_UNAVAILABLE", 503)),
    );
    const page = await call("POST", otherPath, "owner", undefined, { form: moveOther });
    expect(page.status).toBe(503);
  });
});

// ---------------------------------------------------------------------------
// POST /api/projects (create)
// ---------------------------------------------------------------------------

describe("POST /api/projects", () => {
  let artifacts: ReturnType<typeof fakeArtifacts>;
  beforeEach(() => {
    artifacts = fakeArtifacts();
    env.ARTIFACTS = artifacts as never;
    vi.mocked(initAndPush).mockResolvedValue(ok("f".repeat(40)));
  });

  const create = (who: Caller, body: Record<string, unknown>) =>
    call("POST", "/api/projects", who, body);

  it("creates a public project with the files given", async () => {
    const res = await create("owner", {
      name: "fresh",
      visibility: "public",
      files: { "a.txt": "a" },
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ path: "/@owner/fresh", visibility: "public" });
    expect(vi.mocked(initAndPush).mock.calls[0]?.[2]).toEqual({ "a.txt": "a" });
  });

  it.each([
    ["seed in the body", { seed: true }, ""],
    ["seed in the query", {}, "?seed=true"],
  ])("seeds the starter files with %s", async (_label, extra, query) => {
    const res = await call("POST", `/api/projects${query}`, "owner", {
      name: "seeded",
      visibility: "public",
      ...extra,
    });
    expect(res.status).toBe(201);
    expect(Object.keys(vi.mocked(initAndPush).mock.calls[0]?.[2] ?? {})).toContain("README.md");
  });

  it("answers an agent with 401", async () => {
    const res = await create("agent", { name: "botmade", visibility: "public" });
    expect(res.status).toBe(401);
  });

  it("refuses a project-bound token", async () => {
    const res = await create("boundElsewhere", { name: "sneaky", visibility: "public" });
    expect(res.status).toBe(403);
    expect(artifacts.create).not.toHaveBeenCalled();
  });

  it.each([
    ["an org given as a number", { org: 5 }, 400],
    ["an org that does not exist", { org: "nope" }, 404],
    ["files that aren't strings", { files: { "a.txt": 1 } }, 400],
    ["an unknown visibility", { visibility: "internal" }, 400],
  ])("refuses %s", async (_label, extra, status) => {
    const res = await create("owner", { name: "bad", visibility: "public", ...extra });
    expect(res.status).toBe(status);
    expect(artifacts.create).not.toHaveBeenCalled();
  });

  it("refuses an org member with read only", async () => {
    const res = await create("reader", { name: "nope", visibility: "public", org: "acme" });
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe("Creating projects in this organization requires write access");
  });

  it("lets an org writer create in the org", async () => {
    const res = await create("writer", { name: "team-made", visibility: "public", org: "acme" });
    expect(res.status).toBe(201);
    expect((await storedProject("@acme", "team-made"))?.ownerType).toBe("org");
  });

  it("refuses a name already taken, as JSON and back on the form", async () => {
    const json = await create("owner", { name: "repo", visibility: "public" });
    expect(json.status).toBe(400);
    expect(await errorOf(json)).toMatch(/already exists/);
    const page = await call("POST", "/api/projects", "owner", undefined, {
      form: { name: "repo", visibility: "public", org: "" },
    });
    expect(page.status).toBe(409);
    expect(page.headers.get("Content-Type")).toMatch(/text\/html/);
  });

  it("returns the form, not JSON, for an invalid name", async () => {
    const page = await call("POST", "/api/projects", "owner", undefined, {
      form: { name: "not a slug!", org: "acme" },
    });
    expect(page.status).toBe(400);
    expect(page.headers.get("Content-Type")).toMatch(/text\/html/);
  });

  it("sends a created project's form to the new project", async () => {
    const page = await call("POST", "/api/projects", "owner", undefined, {
      form: { name: "from-form", visibility: "public" },
    });
    expect(page.status).toBe(303);
    expect(page.headers.get("Location")).toBe("/@owner/from-form");
  });

  it("replaces an orphaned repository left by an earlier failed attempt", async () => {
    artifacts.create.mockRejectedValueOnce(new Error("repository already exists"));
    const res = await create("owner", { name: "retry-me", visibility: "public" });
    expect(res.status).toBe(201);
    expect(artifacts.delete).toHaveBeenCalledOnce();
    expect(artifacts.create).toHaveBeenCalledTimes(2);
  });

  it("answers 500 when the orphaned repository can't be replaced", async () => {
    artifacts.create.mockRejectedValueOnce(new Error("repository already exists"));
    artifacts.delete.mockRejectedValueOnce(new Error("delete refused"));
    await expectInternalError(await create("owner", { name: "stuck", visibility: "public" }));
  });

  it("answers 500 when the repository can't be created", async () => {
    artifacts.create.mockRejectedValueOnce(new Error("quota exceeded"));
    await expectInternalError(await create("owner", { name: "noroom", visibility: "public" }));
    expect(await storedProject("@owner", "noroom")).toBeUndefined();
  });

  it("answers 500 when the first commit can't be pushed", async () => {
    vi.mocked(initAndPush).mockResolvedValue(storageError("push refused"));
    await expectInternalError(await create("owner", { name: "nopush", visibility: "public" }));
    expect(await storedProject("@owner", "nopush")).toBeUndefined();
  });

  it("refuses when the name can't be claimed in the owner's namespace", async () => {
    vi.mocked(claimNamespace).mockResolvedValue(
      err(new AppError("Namespace is changing", "CONFLICT", 409)),
    );
    const res = await create("owner", { name: "claimed", visibility: "public" });
    expect(res.status).toBe(409);
    expect(await storedProject("@owner", "claimed")).toBeUndefined();
  });

  it("gives back the name's claim when the project entry can't be written", async () => {
    vi.mocked(setProject).mockResolvedValue(storageError("KV write failed"));
    await expectInternalError(await create("owner", { name: "unsaved", visibility: "public" }));
    const claim = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM namespace_claims WHERE slug = 'unsaved'",
    ).first<{ n: number }>();
    expect(claim?.n).toBe(0);
  });
});
