/**
 * What a public project shows to someone who cannot write to it.
 *
 * On a public project `canReadProject` is true for everyone, so every
 * read-gated route answers the whole internet. Driven through the real
 * application (auth middleware, routers, SQLite with every migration, an
 * in-memory KV) for three viewers: signed out, signed in with no access
 * (an outsider), and the project's owner.
 *
 * - The Activity feed is keyed by project id: a same-named PRIVATE project in
 *   another namespace never shows up in it.
 * - Push-mirror events and raw failure text are for writers.
 * - Sync and import status show readers the state, not raw logs and errors.
 * - Workspaces (in-progress forks) are listed to writers only.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { syncManagementRouter } from "../src/routes/sync-management";
import { insertEvent } from "../src/storage/events";
import { createImportJob, updateImportProgress } from "../src/storage/imports";
import { createSession } from "../src/storage/sessions";
import type { Env, ProjectEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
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
} as unknown as Logger;

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const SYNC_ERROR = "Sync failed: fatal: unable to access upstream (internal detail)";
const DEPLOY_REASON = "Missing project secret: STRIPE_KEY";
const MIRROR_REASON = "remote rejected: token expired for org-mirror";
const PRIVATE_TITLE = "Private roadmap: acquisition talks";
const IMPORT_ERROR = "Import failed: upstream said something internal";

let env: Env;
const cookies = { owner: "", outsider: "" };

function project(overrides: Partial<ProjectEntry> & { id: string }): ProjectEntry {
  return {
    name: "api",
    slug: "api",
    namespace: "@alice",
    ownerId: "usr_alice",
    ownerType: "user",
    remote: `https://acct.artifacts.cloudflare.net/git/x/${overrides.id}.git`,
    createdAt: new Date().toISOString(),
    visibility: "public",
    ...overrides,
  };
}

beforeAll(async () => {
  const { db } = makeSqliteD1();
  env = { DB: db, STATE: makeFakeKV() } as unknown as Env;

  for (const [id, username] of [
    ["usr_alice", "alice"],
    ["usr_bob", "bob"],
    ["usr_carol", "carol"],
  ]) {
    await db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(`legacy-${id}`))
      .run();
  }

  // @alice/api is public; @bob/api is private and shares the bare name "api".
  const alice = project({
    id: "proj_alice_api",
    lastSyncStatus: "failed",
    lastSyncError: SYNC_ERROR,
    autoSyncEnabled: true,
  } as Partial<ProjectEntry> & { id: string });
  const bob = project({
    id: "proj_bob_api",
    namespace: "@bob",
    ownerId: "usr_bob",
    visibility: "private",
  });
  for (const entry of [alice, bob]) {
    await env.STATE.put(`project:${entry.namespace}:${entry.slug}`, JSON.stringify(entry));
    await env.STATE.put(`project-id:${entry.id}`, `${entry.namespace}:${entry.slug}`);
  }

  const events: Array<Parameters<typeof insertEvent>[2]> = [
    {
      type: "issue.opened",
      project: "api",
      projectId: "proj_alice_api",
      actorType: "user",
      actorId: "usr_alice",
      payload: { issueNumber: 1, title: "Public bug" },
    },
    {
      type: "issue.opened",
      project: "api",
      projectId: "proj_bob_api",
      actorType: "user",
      actorId: "usr_bob",
      payload: { issueNumber: 1, title: PRIVATE_TITLE },
    },
    {
      type: "mirror.failed",
      project: "api",
      projectId: "proj_alice_api",
      actorType: "system",
      payload: { repo: "alice/api-mirror", reason: MIRROR_REASON },
    },
    {
      type: "deployment.failed",
      project: "api",
      projectId: "proj_alice_api",
      actorType: "system",
      payload: { deploymentId: "dep_1", name: "production", reason: DEPLOY_REASON },
    },
  ];
  for (const event of events) {
    const inserted = await insertEvent(db, logger, event);
    if (!inserted.success) throw inserted.error;
  }

  const job = await createImportJob(
    db,
    {
      id: "imp_1",
      projectId: "proj_alice_api",
      namespace: "@alice",
      slug: "api",
      sourceUrl: "https://github.com/alice/api",
      branch: "main",
    },
    logger,
  );
  if (!job.success) throw job.error;
  const failed = await updateImportProgress(
    db,
    "@alice",
    "api",
    {
      status: "failed",
      errors: [{ file: "", error: IMPORT_ERROR, timestamp: new Date().toISOString() }],
      logs: [{ message: IMPORT_ERROR, level: "error", timestamp: new Date().toISOString() }],
    },
    logger,
  );
  if (!failed.success) throw failed.error;

  for (const [key, userId] of [
    ["owner", "usr_alice"],
    ["outsider", "usr_carol"],
  ] as const) {
    const session = await createSession(db, userId, logger);
    if (!session.success) throw session.error;
    cookies[key] = `stratum_session=${session.data.id}`;
  }
});

async function get(path: string, cookie = ""): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  return await app.fetch(new Request(`http://localhost${path}`, { headers }), env, ctx);
}

const viewers = [
  ["signed out", () => ""],
  ["an outsider", () => cookies.outsider],
] as const;

describe("Activity feed on a public project", () => {
  for (const [who, cookie] of viewers) {
    it(`shows ${who} only this project's public events`, async () => {
      const res = await get("/api/projects/@alice/api/activity", cookie());
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain("Public bug");
      expect(body).not.toContain(PRIVATE_TITLE);
      expect(body).not.toContain("mirror.failed");
      expect(body).not.toContain(MIRROR_REASON);
      expect(body).not.toContain(DEPLOY_REASON);
      expect(body).toContain("deployment.failed");
    });

    it(`keeps a same-named private project's events off the page for ${who}`, async () => {
      const res = await get("/@alice/api/activity", cookie());
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toContain(PRIVATE_TITLE);
      expect(html).not.toContain("api-mirror");
    });
  }

  it("gives the owner mirror events and failure reasons, still without the other project's", async () => {
    const res = await get("/api/projects/@alice/api/activity", cookies.owner);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(MIRROR_REASON);
    expect(body).toContain(DEPLOY_REASON);
    expect(body).not.toContain(PRIVATE_TITLE);
  });
});

describe("Sync and import status on a public project", () => {
  for (const [who, cookie] of viewers) {
    it(`shows ${who} the sync state without the raw error or settings`, async () => {
      const res = await get("/api/projects/@alice/api/sync/status", cookie());
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.lastSyncStatus).toBe("failed");
      expect(body).not.toHaveProperty("lastSyncError");
      expect(body).not.toHaveProperty("autoSyncEnabled");
      expect(JSON.stringify(body)).not.toContain(IMPORT_ERROR);
    });

    it(`shows ${who} the import state without its logs and errors`, async () => {
      const res = await get("/api/projects/@alice/api/import/status", cookie());
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; logs: unknown[]; errors: unknown[] };
      expect(body.status).toBe("failed");
      expect(body.logs).toEqual([]);
      expect(body.errors).toEqual([]);
    });
  }

  it("gives the owner the raw sync error, settings and import logs", async () => {
    const sync = (await (
      await get("/api/projects/@alice/api/sync/status", cookies.owner)
    ).json()) as Record<string, unknown>;
    expect(sync.lastSyncError).toBe(SYNC_ERROR);
    expect(sync.autoSyncEnabled).toBe(true);

    const imported = await (
      await get("/api/projects/@alice/api/import/status", cookies.owner)
    ).text();
    expect(imported).toContain(IMPORT_ERROR);
  });

  it("has one sync status handler, the one with the reader view (SI-140)", () => {
    // projects.ts serves GET .../sync/status; a second copy in the sync
    // management router would never run, and editing it would change nothing.
    const copies = syncManagementRouter.routes.filter(
      (route) => route.method === "GET" && route.path.endsWith("/sync/status"),
    );
    expect(copies).toEqual([]);
  });

  it("does not open the sync management page to an outsider", async () => {
    const res = await get("/@alice/api/sync", cookies.outsider);
    expect(res.status).toBe(404);
  });

  it("shows the owner past syncs with how each started, a missed push included (SI-380)", async () => {
    await env.DB.prepare(
      `INSERT INTO sync_history (namespace, slug, trigger, status, started_at, completed_at, reason)
       VALUES ('@alice', 'api', 'auto', 'success', '2026-12-22T10:30:00.000Z',
               '2026-12-22T10:30:09.000Z', 'missed webhook'),
              ('@alice', 'api', 'webhook', 'success', '2026-12-21T09:00:00.000Z',
               '2026-12-21T09:00:05.000Z', NULL)`,
    ).run();

    const res = await get("/@alice/api/sync", cookies.owner);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Auto (missed webhook)");
    expect(html).toContain(">Webhook<");
  });
});

describe("Workspaces on a public project", () => {
  for (const [who, cookie] of viewers) {
    it(`are not listed to ${who}`, async () => {
      expect((await get("/api/workspaces/@alice/api/workspaces", cookie())).status).toBe(404);
      expect((await get("/@alice/api/workspaces", cookie())).status).toBe(404);
    });
  }

  it("are listed to the owner", async () => {
    const res = await get("/api/workspaces/@alice/api/workspaces", cookies.owner);
    expect(res.status).toBe(200);
  });
});
