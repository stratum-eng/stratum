/**
 * SI-307: the sync management routes (`src/routes/sync-management.ts`) end to
 * end — the real `authMiddleware`, real SQLite with every migration applied, an
 * in-memory KV holding the projects, and API tokens minted at runtime.
 *
 * Who may use each route: the owner and an org writer may; an org reader, an
 * outsider, a token bound to a different project and an agent may not. A
 * refusal is a uniform 403 whether or not the project exists, so it tells an
 * outsider nothing about which private projects are there. The conflict route
 * answers the same refusal with a 404, as its own comment says.
 *
 * `POST /api/projects/:namespace/:slug/sync` is ALSO served by routes/projects.ts,
 * which is mounted first, so through the Worker this router's copy never runs.
 * Its tests drive the router directly to keep it honest while it exists.
 */
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const syncMocks = vi.hoisted(() => ({
  checkForSyncUpdates: vi.fn(),
  updateProjectAfterSync: vi.fn(),
}));

vi.mock("../src/storage/sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/sync")>();
  // Each wrapper runs the real storage unless a test steers it; only the two
  // that reach a git provider have no real default (they are set per test).
  syncMocks.checkForSyncUpdates.mockImplementation(actual.checkForSyncUpdates);
  return {
    ...actual,
    checkForSyncUpdates: (...args: Parameters<typeof actual.checkForSyncUpdates>) =>
      syncMocks.checkForSyncUpdates(...args),
    updateProjectAfterSync: (...args: Parameters<typeof actual.updateProjectAfterSync>) =>
      syncMocks.updateProjectAfterSync(...args),
    setSyncSettings: vi.fn(actual.setSyncSettings),
    getSyncStatus: vi.fn(actual.getSyncStatus),
  };
});

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    resolveConflict: vi.fn(),
    freshRepoToken: vi.fn(),
    buildManualResolutionDiff: vi.fn(),
  };
});

vi.mock("../src/evaluation/policy-loader", async (importActual) => {
  const actual = await importActual<typeof import("../src/evaluation/policy-loader")>();
  return {
    ...actual,
    // The real loader clones the repo; the permissive no-policy shape instead.
    loadPolicy: vi.fn(async () => ({ evaluators: [], requireAll: true, minScore: 0.7 })),
  };
});

vi.mock("../src/merge/protection", async (importActual) => {
  const actual = await importActual<typeof import("../src/merge/protection")>();
  return {
    ...actual,
    checkResolutionMergeProtection: vi.fn(actual.checkResolutionMergeProtection),
  };
});

vi.mock("../src/storage/changes", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/changes")>();
  return { ...actual, getChange: vi.fn(actual.getChange) };
});

import app from "../src/index";
import { checkResolutionMergeProtection } from "../src/merge/protection";
import { syncManagementRouter } from "../src/routes/sync-management";
import { createAgent } from "../src/storage/agents";
import { createApiToken } from "../src/storage/api-tokens";
import { getChange } from "../src/storage/changes";
import { buildManualResolutionDiff, freshRepoToken, resolveConflict } from "../src/storage/git-ops";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { getProjectByPath, setProject, setWorkspace } from "../src/storage/state";
import { getSyncStatus, recordSyncHistory, setSyncSettings } from "../src/storage/sync";
import { addTeamMember, createTeam } from "../src/storage/teams";
import type { BoundCredentialBinding, Env, ProjectEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { AppError } from "../src/utils/errors";
import { createLogger } from "../src/utils/logger";
import { err, ok } from "../src/utils/result";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ component: "sync-management-routes-test" });

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let env: Env & { STATE: ReturnType<typeof makeFakeKV> };
let orgId = "";

const tokens = {
  owner: "",
  writer: "",
  reader: "",
  outsider: "",
  boundElsewhere: "",
  agent: "",
};

function project(overrides: Partial<ProjectEntry> & { id: string; slug: string }): ProjectEntry {
  return {
    name: overrides.slug,
    namespace: "@owner",
    ownerId: "usr_owner",
    ownerType: "user",
    remote: `https://acct.artifacts.cloudflare.net/git/x/${overrides.id}.git`,
    sourceUrl: "https://github.com/example/repo",
    sourceDefaultBranch: "main",
    createdAt: "2026-12-01T00:00:00.000Z",
    visibility: "private",
    ...overrides,
  };
}

const PERSONAL = project({ id: "proj_repo", slug: "repo" });
const OTHER = project({ id: "proj_other", slug: "other" });
// A blank project: never imported from anywhere, so nothing to sync from.
const BLANK = project({ id: "proj_blank", slug: "blank", sourceUrl: undefined });
let ORG_PROJECT: ProjectEntry;

async function mint(userId: string, binding?: BoundCredentialBinding): Promise<string> {
  const created = await createApiToken(env.DB, logger, {
    userId,
    name: `t-${crypto.randomUUID()}`,
    scope: "read_write",
    ...(binding !== undefined ? { binding } : {}),
  });
  if (!created.success) throw created.error;
  return created.data.plaintext;
}

async function resetProjects(): Promise<void> {
  env.STATE.store.clear();
  for (const entry of [PERSONAL, OTHER, BLANK, ORG_PROJECT]) {
    const saved = await setProject(env.STATE, entry, logger);
    if (!saved.success) throw saved.error;
  }
}

beforeAll(async () => {
  const { db } = makeSqliteD1();
  env = { DB: db, STATE: makeFakeKV() } as unknown as typeof env;

  for (const [id, username] of [
    ["usr_owner", "owner"],
    ["usr_writer", "writer"],
    ["usr_reader", "reader"],
    ["usr_outsider", "outsider"],
  ]) {
    await db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(`legacy-${id}`))
      .run();
  }

  // An org the owner administers, with one member on a write team and one
  // member with no team (read only).
  const org = await createOrg(db, logger, "usr_owner", "acme", "acme");
  if (!org.success) throw org.error;
  orgId = org.data.id;
  await addOrgMember(db, logger, orgId, "usr_owner", "admin");
  await addOrgMember(db, logger, orgId, "usr_writer", "member");
  await addOrgMember(db, logger, orgId, "usr_reader", "member");
  const team = await createTeam(db, logger, orgId, "Writers", "writers", "write");
  if (!team.success) throw team.error;
  await addTeamMember(db, logger, team.data.id, "usr_writer");

  ORG_PROJECT = project({
    id: "proj_acme",
    slug: "app",
    namespace: "@acme",
    ownerId: orgId,
    ownerType: "org",
  });

  tokens.owner = await mint("usr_owner");
  tokens.writer = await mint("usr_writer");
  tokens.reader = await mint("usr_reader");
  tokens.outsider = await mint("usr_outsider");
  // The owner's own token, bound to a different project of theirs.
  tokens.boundElsewhere = await mint("usr_owner", { kind: "project", projectId: OTHER.id });
  const agent = await createAgent(db, "usr_owner", "sync-agent", logger);
  if (!agent.success) throw agent.error;
  tokens.agent = agent.data.plaintext;
});

let originalFetch: typeof fetch;
beforeAll(() => {
  // Nothing here should reach the network; fail loudly if a route does.
  originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async () => new Response("unexpected", { status: 599 })) as never;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(async () => {
  vi.clearAllMocks();
  await resetProjects();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Caller = keyof typeof tokens;

function request(
  method: string,
  path: string,
  token: string,
  body?: unknown,
  rawBody?: string,
): Request {
  const headers: Record<string, string> = {
    Origin: "http://localhost",
    Authorization: `Bearer ${token}`,
  };
  if (body !== undefined || rawBody !== undefined) headers["Content-Type"] = "application/json";
  const payload = rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined);
  return new Request(`http://localhost${path}`, {
    method,
    headers,
    ...(payload !== undefined ? { body: payload } : {}),
  });
}

/** Through the whole Worker, as a client would. */
async function call(
  method: string,
  path: string,
  who: Caller,
  body?: unknown,
  rawBody?: string,
): Promise<Response> {
  return await app.fetch(request(method, path, tokens[who], body, rawBody), env, ctx);
}

/** The router alone, mounted where index.ts mounts it — for its shadowed POST /sync. */
async function callRouter(method: string, path: string, who: Caller): Promise<Response> {
  const router = new Hono<{ Bindings: Env }>();
  router.route("/api", syncManagementRouter);
  return await router.fetch(request(method, path, tokens[who]), env, ctx);
}

async function storedProject(entry: ProjectEntry): Promise<ProjectEntry> {
  const result = await getProjectByPath(env.STATE, entry.namespace, entry.slug, logger);
  if (!result.success) throw result.error;
  return result.data;
}

const FORBIDDEN_BODY = { error: "Forbidden - You do not have access to this project" };

type Target = "personal" | "org" | "blank" | "missing";

/** Every caller the routes must refuse, and the project each one asks about. */
const refused: Array<[string, Caller, Target]> = [
  ["an org member with read only", "reader", "org"],
  ["an outsider", "outsider", "personal"],
  ["an outsider, on a project that does not exist", "outsider", "missing"],
  ["the owner's token bound to another project", "boundElsewhere", "personal"],
  ["a bound token, on a project that does not exist", "boundElsewhere", "missing"],
];

function entryFor(target: Exclude<Target, "missing">): ProjectEntry {
  return target === "org" ? ORG_PROJECT : target === "blank" ? BLANK : PERSONAL;
}

function pathFor(target: Target, suffix: string): string {
  if (target === "missing") return `/api/projects/@owner/no-such-project/${suffix}`;
  const entry = entryFor(target);
  return `/api/projects/${entry.namespace}/${entry.slug}/${suffix}`;
}

// ---------------------------------------------------------------------------
// POST /api/projects/:namespace/:slug/sync/settings
// ---------------------------------------------------------------------------

describe("POST .../sync/settings", () => {
  it("saves both settings for the owner and turns auto-sync on for the scheduled runner", async () => {
    const res = await call("POST", pathFor("personal", "sync/settings"), "owner", {
      autoSyncEnabled: true,
      syncFrequency: 60,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, autoSyncEnabled: true, syncFrequency: 60 });

    const status = await getSyncStatus(env.STATE, PERSONAL.namespace, PERSONAL.slug, logger);
    expect(status.success && status.data).toMatchObject({
      autoSyncEnabled: true,
      syncFrequency: 60,
    });
    // The runner reads autoSyncEnabled off the project entry, not the blob.
    expect((await storedProject(PERSONAL)).autoSyncEnabled).toBe(true);
  });

  it("lets an org admin change an org project's settings", async () => {
    const res = await call("POST", pathFor("org", "sync/settings"), "owner", {
      autoSyncEnabled: false,
    });
    expect(res.status).toBe(200);
    expect((await storedProject(ORG_PROJECT)).autoSyncEnabled).toBe(false);
  });

  // Sync settings are a project setting, for its admins, as the other project
  // settings are (SI-427): a writer who isn't one is told so.
  it("tells an org writer, who isn't an org admin, that they lack the role", async () => {
    const res = await call("POST", pathFor("org", "sync/settings"), "writer", {
      autoSyncEnabled: false,
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("Project access denied");
    expect(setSyncSettings).not.toHaveBeenCalled();
    expect((await storedProject(ORG_PROJECT)).autoSyncEnabled).toBeUndefined();
  });

  it("leaves the project entry alone when only the frequency changes", async () => {
    await setProject(env.STATE, { ...PERSONAL, autoSyncEnabled: true }, logger);
    const res = await call("POST", pathFor("personal", "sync/settings"), "owner", {
      syncFrequency: 15,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, syncFrequency: 15 });
    expect((await storedProject(PERSONAL)).autoSyncEnabled).toBe(true);
  });

  it("keeps a running sync's status when the settings change mid-sync", async () => {
    await env.STATE.put(
      `sync-status:${PERSONAL.namespace}:${PERSONAL.slug}`,
      JSON.stringify({
        namespace: PERSONAL.namespace,
        slug: PERSONAL.slug,
        lastCheckedAt: "2026-12-01T00:00:00.000Z",
        lastSyncStatus: "syncing",
        hasUpdates: true,
        autoSyncEnabled: false,
      }),
    );
    const res = await call("POST", pathFor("personal", "sync/settings"), "owner", {
      autoSyncEnabled: true,
    });
    expect(res.status).toBe(200);
    const status = await getSyncStatus(env.STATE, PERSONAL.namespace, PERSONAL.slug, logger);
    expect(status.success && status.data).toMatchObject({
      lastSyncStatus: "syncing",
      autoSyncEnabled: true,
    });
  });

  // Anyone else who can't administer the project gets the missing-project 404.
  it.each(refused)("refuses %s with a 404 and writes nothing", async (_label, who, target) => {
    const res = await call("POST", pathFor(target, "sync/settings"), who, {
      autoSyncEnabled: true,
    });
    expect(res.status).toBe(404);
    expect([...env.STATE.store.keys()].some((k) => k.startsWith("sync-status:"))).toBe(false);
    expect(setSyncSettings).not.toHaveBeenCalled();
  });

  it("answers an agent token with 401: the route takes a person's credential", async () => {
    const res = await call("POST", pathFor("personal", "sync/settings"), "agent", {
      autoSyncEnabled: true,
    });
    expect(res.status).toBe(401);
    expect(setSyncSettings).not.toHaveBeenCalled();
  });

  it.each([
    ["autoSyncEnabled as a string", { autoSyncEnabled: "false" }],
    ["autoSyncEnabled as a number", { autoSyncEnabled: 1 }],
    ["syncFrequency as a string", { syncFrequency: "60" }],
    ["syncFrequency of zero", { syncFrequency: 0 }],
    ["a negative syncFrequency", { syncFrequency: -5 }],
    ["a fractional syncFrequency", { syncFrequency: 1.5 }],
  ])("rejects %s with a 400 and saves nothing", async (_label, body) => {
    const res = await call("POST", pathFor("personal", "sync/settings"), "owner", body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code?: string }).code).toBe("INVALID_INPUT");
    expect(setSyncSettings).not.toHaveBeenCalled();
    // A string "false" is truthy: saved, it would have switched auto-sync ON.
    expect((await storedProject(PERSONAL)).autoSyncEnabled).toBeUndefined();
  });

  it.each([
    ["malformed JSON", "{not json"],
    ["a JSON null", "null"],
    ["a JSON array", "[true]"],
  ])("rejects %s with a 400, not a 500", async (_label, raw) => {
    const res = await call("POST", pathFor("personal", "sync/settings"), "owner", undefined, raw);
    expect(res.status).toBe(400);
    expect(setSyncSettings).not.toHaveBeenCalled();
  });

  it("refuses an oversized body with a 413", async () => {
    const res = await call(
      "POST",
      pathFor("personal", "sync/settings"),
      "owner",
      undefined,
      JSON.stringify({ autoSyncEnabled: true, pad: "x".repeat(1024 * 1024) }),
    );
    expect(res.status).toBe(413);
    expect(setSyncSettings).not.toHaveBeenCalled();
  });

  it("answers a storage failure with a 500 and leaves auto-sync as it was", async () => {
    vi.mocked(setSyncSettings).mockResolvedValueOnce(
      err(new AppError("Failed to set sync settings", "STORAGE_ERROR", 500)),
    );
    const res = await call("POST", pathFor("personal", "sync/settings"), "owner", {
      autoSyncEnabled: true,
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to save sync settings" });
    expect((await storedProject(PERSONAL)).autoSyncEnabled).toBeUndefined();
  });

  it("still answers 200 when the project vanished between the settings write and the mirror", async () => {
    vi.mocked(setSyncSettings).mockImplementationOnce(async () => {
      await env.STATE.delete(`project:${PERSONAL.namespace}:${PERSONAL.slug}`);
      return ok(undefined);
    });
    const res = await call("POST", pathFor("personal", "sync/settings"), "owner", {
      autoSyncEnabled: true,
    });
    expect(res.status).toBe(200);
    expect(env.STATE.store.has(`project:${PERSONAL.namespace}:${PERSONAL.slug}`)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// GET /api/projects/:namespace/:slug/sync/history
// ---------------------------------------------------------------------------

describe("GET .../sync/history", () => {
  async function seedHistory(entry: ProjectEntry, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      await recordSyncHistory(
        env.DB,
        {
          namespace: entry.namespace,
          slug: entry.slug,
          trigger: "manual",
          status: "success",
          syncedCommit: `commit${i}`,
          startedAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
        },
        logger,
      );
    }
  }

  beforeAll(async () => {
    await seedHistory(PERSONAL, 3);
    await seedHistory(OTHER, 1);
  });

  it("lists the owner's history newest first, and only this project's", async () => {
    const res = await call("GET", pathFor("personal", "sync/history"), "owner");
    expect(res.status).toBe(200);
    const { history } = (await res.json()) as {
      history: Array<{ slug: string; syncedCommit: string }>;
    };
    expect(history.map((h) => h.syncedCommit)).toEqual(["commit2", "commit1", "commit0"]);
    expect(history.every((h) => h.slug === PERSONAL.slug)).toBe(true);
  });

  it("pages with limit and offset", async () => {
    const res = await call(
      "GET",
      `${pathFor("personal", "sync/history")}?limit=1&offset=1`,
      "owner",
    );
    const { history } = (await res.json()) as { history: Array<{ syncedCommit: string }> };
    expect(history.map((h) => h.syncedCommit)).toEqual(["commit1"]);
  });

  it("falls back to the defaults for a limit and offset that are not numbers", async () => {
    const res = await call(
      "GET",
      `${pathFor("personal", "sync/history")}?limit=lots&offset=later`,
      "owner",
    );
    expect(res.status).toBe(200);
    const { history } = (await res.json()) as { history: unknown[] };
    expect(history).toHaveLength(3);
  });

  it("is empty for a project that has never synced", async () => {
    const res = await call("GET", pathFor("blank", "sync/history"), "owner");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ history: [] });
  });

  it("says which run caught up after a missed push webhook (SI-380)", async () => {
    await recordSyncHistory(
      env.DB,
      {
        namespace: OTHER.namespace,
        slug: OTHER.slug,
        trigger: "auto",
        reason: "missed webhook",
        status: "success",
        syncedCommit: "caughtup",
        startedAt: new Date(Date.UTC(2026, 11, 22, 10, 30)).toISOString(),
      },
      logger,
    );
    const res = await call(
      "GET",
      `/api/projects/${OTHER.namespace}/${OTHER.slug}/sync/history`,
      "owner",
    );
    expect(res.status).toBe(200);
    const { history } = (await res.json()) as {
      history: Array<{ syncedCommit: string; trigger: string; reason?: string }>;
    };
    expect(history[0]).toMatchObject({
      syncedCommit: "caughtup",
      trigger: "auto",
      reason: "missed webhook",
    });
    expect(history[1]?.trigger).toBe("manual");
    expect(history[1]).not.toHaveProperty("reason");
  });

  it("lets an org writer read an org project's history", async () => {
    const res = await call("GET", pathFor("org", "sync/history"), "writer");
    expect(res.status).toBe(200);
  });

  it.each(refused)("refuses %s with a 403", async (_label, who, target) => {
    const res = await call("GET", pathFor(target, "sync/history"), who);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(FORBIDDEN_BODY);
  });

  it("answers an agent token with 401", async () => {
    expect((await call("GET", pathFor("personal", "sync/history"), "agent")).status).toBe(401);
  });

  it("answers an empty history, not an error, when the history table cannot be read", async () => {
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("FROM sync_history")) throw new Error("no such table: sync_history");
      return prepare(sql);
    });
    const res = await call("GET", pathFor("personal", "sync/history"), "owner");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ history: [] });
  });
});

// ---------------------------------------------------------------------------
// GET /api/projects/:namespace/:slug/sync/stream
// ---------------------------------------------------------------------------

describe("GET .../sync/stream", () => {
  const statusKey = `sync-status:${PERSONAL.namespace}:${PERSONAL.slug}`;

  function statusBlob(lastSyncStatus: string): string {
    return JSON.stringify({
      namespace: PERSONAL.namespace,
      slug: PERSONAL.slug,
      lastCheckedAt: "2026-12-01T00:00:00.000Z",
      lastSyncStatus,
      hasUpdates: false,
      autoSyncEnabled: false,
    });
  }

  /** Every SSE `data:` payload until the server closes the stream. */
  async function readEvents(res: Response): Promise<unknown[]> {
    const text = await res.text();
    return text
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: "))
      .map((chunk) => JSON.parse(chunk.slice("data: ".length)));
  }

  it("sends the status once and closes when the last sync has finished", async () => {
    await env.STATE.put(statusKey, statusBlob("success"));
    const res = await call("GET", pathFor("personal", "sync/stream"), "owner");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(await readEvents(res)).toEqual([
      expect.objectContaining({ slug: PERSONAL.slug, lastSyncStatus: "success" }),
    ]);
  });

  it("closes on a failed sync too", async () => {
    await env.STATE.put(statusKey, statusBlob("failed"));
    const res = await call("GET", pathFor("personal", "sync/stream"), "owner");
    expect(await readEvents(res)).toEqual([expect.objectContaining({ lastSyncStatus: "failed" })]);
  });

  it("keeps polling while a sync is running, then closes when it finishes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await env.STATE.put(statusKey, statusBlob("syncing"));
    const res = await call("GET", pathFor("personal", "sync/stream"), "owner");
    const reader = res.body?.getReader();
    if (!reader) throw new Error("no stream");
    const decoder = new TextDecoder();

    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain('"lastSyncStatus":"syncing"');

    await env.STATE.put(statusKey, statusBlob("success"));
    await vi.advanceTimersByTimeAsync(2000);
    const second = await reader.read();
    expect(decoder.decode(second.value)).toContain('"lastSyncStatus":"success"');
    expect((await reader.read()).done).toBe(true);
  });

  it("closes a stream that is still running after five minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await env.STATE.put(statusKey, statusBlob("syncing"));
    const res = await call("GET", pathFor("personal", "sync/stream"), "owner");
    const reader = res.body?.getReader();
    if (!reader) throw new Error("no stream");
    await reader.read();

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    let done = false;
    for (let i = 0; i < 1000 && !done; i++) done = (await reader.read()).done;
    expect(done).toBe(true);
  });

  it("stops polling when the client disconnects", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await env.STATE.put(statusKey, statusBlob("syncing"));
    const res = await call("GET", pathFor("personal", "sync/stream"), "owner");
    const reader = res.body?.getReader();
    if (!reader) throw new Error("no stream");
    await reader.read();
    await reader.cancel();

    vi.mocked(getSyncStatus).mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(getSyncStatus).not.toHaveBeenCalled();
  });

  it("sends one 'not found' event and closes for a project that has never synced", async () => {
    const res = await call("GET", pathFor("blank", "sync/stream"), "owner");
    expect(res.status).toBe(200);
    expect(await readEvents(res)).toEqual([{ error: "Sync status not found" }]);
  });

  it("sends one error event and closes when the status cannot be read", async () => {
    vi.mocked(getSyncStatus).mockResolvedValueOnce(
      err(new AppError("Failed to get sync status", "STORAGE_ERROR", 500)),
    );
    const res = await call("GET", pathFor("personal", "sync/stream"), "owner");
    expect(await readEvents(res)).toEqual([
      { error: "Failed to get sync status", message: "Failed to get sync status" },
    ]);
  });

  it("lets an org writer watch an org project", async () => {
    const res = await call("GET", pathFor("org", "sync/stream"), "writer");
    expect(res.status).toBe(200);
    expect(await readEvents(res)).toEqual([{ error: "Sync status not found" }]);
  });

  it.each(refused)("refuses %s with a 403 and opens no stream", async (_label, who, target) => {
    const res = await call("GET", pathFor(target, "sync/stream"), who);
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual(FORBIDDEN_BODY);
    expect(getSyncStatus).not.toHaveBeenCalled();
  });

  it("answers an agent token with 401", async () => {
    expect((await call("GET", pathFor("personal", "sync/stream"), "agent")).status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// POST /api/projects/:namespace/:slug/sync — this router's (shadowed) copy
// ---------------------------------------------------------------------------

describe("POST .../sync (the router's own handler)", () => {
  const UPDATES = {
    hasUpdates: true,
    commitsBehind: 2,
    currentCommit: "old0000",
    latestCommit: "new1111",
  };

  it("pulls the new commits for the owner", async () => {
    syncMocks.checkForSyncUpdates.mockResolvedValueOnce(ok(UPDATES));
    syncMocks.updateProjectAfterSync.mockResolvedValueOnce(ok(PERSONAL));
    const res = await callRouter("POST", pathFor("personal", "sync"), "owner");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      synced: true,
      commitsBehind: 2,
      latestCommit: "new1111",
    });
    expect(syncMocks.updateProjectAfterSync).toHaveBeenCalledWith(
      env.STATE,
      expect.objectContaining({ id: PERSONAL.id }),
      "new1111",
      expect.anything(),
    );
  });

  it("reports up to date, and syncs nothing, when there is nothing new", async () => {
    syncMocks.checkForSyncUpdates.mockResolvedValueOnce(
      ok({ hasUpdates: false, currentCommit: "old0000" }),
    );
    const res = await callRouter("POST", pathFor("org", "sync"), "writer");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ upToDate: true, lastSyncedCommit: "old0000" });
    expect(syncMocks.updateProjectAfterSync).not.toHaveBeenCalled();
  });

  it("answers a project with nothing to sync from with the check's own 400", async () => {
    // The real check: BLANK has no source URL, so it never reaches a provider.
    const res = await callRouter("POST", pathFor("blank", "sync"), "owner");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "Failed to check for updates",
      code: "INVALID_STATE",
    });
    expect(syncMocks.updateProjectAfterSync).not.toHaveBeenCalled();
  });

  it("answers a provider failure during the check with a 500", async () => {
    syncMocks.checkForSyncUpdates.mockResolvedValueOnce(
      err(new AppError("Failed to check for updates: boom", "SYNC_ERROR", 500)),
    );
    const res = await callRouter("POST", pathFor("personal", "sync"), "owner");
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "SYNC_ERROR" });
  });

  it("answers a failed write after the pull with a 500", async () => {
    syncMocks.checkForSyncUpdates.mockResolvedValueOnce(
      ok({ hasUpdates: true, currentCommit: "old0000" }),
    );
    syncMocks.updateProjectAfterSync.mockResolvedValueOnce(
      err(new AppError("KV write failed", "STORAGE_ERROR", 500)),
    );
    const res = await callRouter("POST", pathFor("personal", "sync"), "owner");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Sync failed", message: "KV write failed" });
    // No latest commit reported: it syncs to the empty string rather than skipping.
    expect(syncMocks.updateProjectAfterSync.mock.calls[0]?.[2]).toBe("");
  });

  it("404s a project that disappears after the access check", async () => {
    const store = env.STATE.store;
    let reads = 0;
    // The access check reads the project; the handler's own read finds it gone.
    vi.spyOn(env.STATE, "get").mockImplementation((async (key: string) => {
      if (key === `project:${PERSONAL.namespace}:${PERSONAL.slug}` && ++reads > 1) return null;
      return store.get(key) ?? null;
    }) as never);
    vi.spyOn(env.STATE, "list").mockResolvedValue({
      keys: [],
      list_complete: true,
      cacheStatus: null,
    } as never);
    const res = await callRouter("POST", pathFor("personal", "sync"), "owner");
    expect(res.status).toBe(404);
    expect(syncMocks.checkForSyncUpdates).not.toHaveBeenCalled();
  });

  it.each(refused)("refuses %s with a 403 and checks nothing", async (_label, who, target) => {
    const res = await callRouter("POST", pathFor(target, "sync"), who);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(FORBIDDEN_BODY);
    expect(syncMocks.checkForSyncUpdates).not.toHaveBeenCalled();
  });

  it("answers an agent token with 401", async () => {
    expect((await callRouter("POST", pathFor("personal", "sync"), "agent")).status).toBe(401);
    expect(syncMocks.checkForSyncUpdates).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// POST /api/projects/conflicts/:id/resolve
// ---------------------------------------------------------------------------

describe("POST /api/projects/conflicts/:id/resolve", () => {
  const CONFLICT_ID = "conflict-si307";
  const WORKSPACE = {
    name: "ws-si307",
    branchName: "ws-si307",
    remote: "https://acct.artifacts.cloudflare.net/git/x/ws-si307.git",
    parent: PERSONAL.id,
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  const path = `/api/projects/conflicts/${CONFLICT_ID}/resolve`;

  async function seedConflict(
    overrides: Record<string, unknown> = {},
    target: ProjectEntry = PERSONAL,
  ): Promise<void> {
    await env.STATE.put(
      `conflict:${CONFLICT_ID}`,
      JSON.stringify({
        conflictId: CONFLICT_ID,
        namespace: target.namespace,
        slug: target.slug,
        workspaceName: WORKSPACE.name,
        conflictingFiles: ["src/a.ts"],
        detectedAt: "2026-12-01T00:00:00.000Z",
        ...overrides,
      }),
    );
    await setWorkspace(env.STATE, target.id, { ...WORKSPACE, parent: target.id }, logger);
  }

  const MANUAL = { strategy: "manual", resolutions: [{ file: "src/a.ts", content: "merged\n" }] };

  beforeEach(() => {
    vi.mocked(freshRepoToken).mockResolvedValue(ok("minted"));
    vi.mocked(buildManualResolutionDiff).mockResolvedValue(
      ok({ diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+merged\n", baseSha: "base1" }),
    );
    vi.mocked(resolveConflict).mockResolvedValue(ok({ commitSha: "resolved1" }));
  });

  async function auditRows(): Promise<
    Array<{ action: string; actor_id: string; subject: string }>
  > {
    const rows = await env.DB.prepare("SELECT action, actor_id, subject FROM audit_log").all<{
      action: string;
      actor_id: string;
      subject: string;
    }>();
    return rows.results;
  }

  it("resolves a manual conflict for an org writer, records history and the audit, and clears the conflict", async () => {
    await seedConflict({ changeId: "chg_missing" }, ORG_PROJECT);
    const res = await call("POST", path, "writer", MANUAL);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "resolved", commitSha: "resolved1" });

    expect(env.STATE.store.has(`conflict:${CONFLICT_ID}`)).toBe(false);
    // The originating change could not be loaded: best effort, not a crash.
    expect(getChange).toHaveBeenCalledWith(env.DB, expect.anything(), "chg_missing");
    expect(vi.mocked(resolveConflict).mock.calls[0]?.[0]).toMatchObject({
      strategy: "manual",
      expectedBaseSha: "base1",
    });
    const rows = await auditRows();
    expect(rows).toContainEqual(
      expect.objectContaining({
        action: "conflict.resolved_manually",
        actor_id: "usr_writer",
        subject: "resolved1",
      }),
    );
    const history = await call("GET", pathFor("org", "sync/history"), "writer");
    const { history: entries } = (await history.json()) as {
      history: Array<{ syncedCommit: string }>;
    };
    expect(entries.map((h) => h.syncedCommit)).toContain("resolved1");
  });

  it("re-stages the workspace side for accept-workspace, with no evaluator run or audit row", async () => {
    await seedConflict();
    vi.mocked(resolveConflict).mockResolvedValueOnce(ok({ commitSha: "workspace1" }));
    const res = await call("POST", path, "owner", { strategy: "accept-workspace" });
    expect(res.status).toBe(200);
    expect(buildManualResolutionDiff).not.toHaveBeenCalled();
    expect(vi.mocked(resolveConflict).mock.calls[0]?.[0]).toMatchObject({
      strategy: "accept-workspace",
    });
    expect(vi.mocked(resolveConflict).mock.calls[0]?.[0]).not.toHaveProperty("expectedBaseSha");
    expect((await auditRows()).filter((r) => r.subject === "workspace1")).toEqual([]);
  });

  it.each(refused.filter(([, , target]) => target !== "missing"))(
    "404s %s and never mints a token",
    async (_label, who, target) => {
      await seedConflict({}, entryFor(target as Exclude<Target, "missing">));
      const res = await call("POST", path, who, MANUAL);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Project not found" });
      expect(freshRepoToken).not.toHaveBeenCalled();
      expect(resolveConflict).not.toHaveBeenCalled();
      expect(env.STATE.store.has(`conflict:${CONFLICT_ID}`)).toBe(true);
    },
  );

  it("answers an agent token with 401", async () => {
    await seedConflict();
    expect((await call("POST", path, "agent", MANUAL)).status).toBe(401);
    expect(resolveConflict).not.toHaveBeenCalled();
  });

  it("answers a corrupt conflict record with a 500", async () => {
    await env.STATE.put(`conflict:${CONFLICT_ID}`, "{not json");
    const res = await call("POST", path, "owner", MANUAL);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Corrupt conflict context" });
  });

  it.each([
    ["a body that is not JSON", undefined, "{oops", "not valid JSON"],
    [
      "manual with no resolutions array",
      { strategy: "manual", resolutions: "x" },
      undefined,
      "non-empty",
    ],
    [
      "manual with an empty resolutions array",
      { strategy: "manual", resolutions: [] },
      undefined,
      "non-empty",
    ],
    [
      "a resolution whose content is not a string",
      { strategy: "manual", resolutions: [{ file: "a.ts", content: 7 }] },
      undefined,
      "string 'file' and 'content'",
    ],
  ])("rejects %s with a 400", async (_label, body, raw, message) => {
    await seedConflict();
    const res = await call("POST", path, "owner", body, raw);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(message);
    expect(freshRepoToken).not.toHaveBeenCalled();
  });

  it("404s when the conflict's project no longer exists", async () => {
    await seedConflict({ slug: "deleted-since" });
    const res = await call("POST", path, "owner", { strategy: "accept-project" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Project not found" });
  });

  it("404s when the conflict's workspace no longer exists", async () => {
    await seedConflict({ workspaceName: "gone" });
    const res = await call("POST", path, "owner", { strategy: "accept-project" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Workspace not found" });
  });

  it.each([
    ["the project's write token", 0],
    ["the workspace's read token", 1],
  ])("answers a failure to mint %s with a 502", async (_label, failing) => {
    await seedConflict();
    vi.mocked(freshRepoToken).mockImplementation(async (_artifacts, remote) =>
      remote === (failing === 0 ? PERSONAL.remote : WORKSPACE.remote)
        ? err(new AppError("Artifacts unavailable", "UPSTREAM_ERROR", 502))
        : ok("minted"),
    );
    const res = await call("POST", path, "owner", { strategy: "accept-project" });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Artifacts unavailable" });
    expect(resolveConflict).not.toHaveBeenCalled();
  });

  it("answers a manual resolution whose diff cannot be built with a 502", async () => {
    await seedConflict();
    vi.mocked(buildManualResolutionDiff).mockResolvedValueOnce(
      err(new AppError("clone failed", "GIT_ERROR", 502)),
    );
    const res = await call("POST", path, "owner", MANUAL);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "EVAL_PREP_FAILED" });
    expect(resolveConflict).not.toHaveBeenCalled();
  });

  it("answers a merge-protection read failure with a 500 and never pushes", async () => {
    await seedConflict();
    vi.mocked(checkResolutionMergeProtection).mockResolvedValueOnce(
      err(new AppError("approvals unreadable", "DB_ERROR", 500)),
    );
    const res = await call("POST", path, "owner", MANUAL);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "approvals unreadable" });
    expect(resolveConflict).not.toHaveBeenCalled();
  });

  it.each([
    [401, 401],
    [409, 409],
    [502, 502],
    [503, 500],
    [400, 422],
  ])("maps a %s from the resolve step to %s and keeps the conflict", async (from, to) => {
    await seedConflict();
    vi.mocked(resolveConflict).mockResolvedValueOnce(
      err(new AppError(`failed ${from}`, "RESOLVE_FAILED", from)),
    );
    const res = await call("POST", path, "owner", { strategy: "accept-project" });
    expect(res.status).toBe(to);
    expect(await res.json()).toEqual({ error: `failed ${from}`, code: "RESOLVE_FAILED" });
    expect(env.STATE.store.has(`conflict:${CONFLICT_ID}`)).toBe(true);
  });
});
