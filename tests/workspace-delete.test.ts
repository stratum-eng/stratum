/**
 * SI-154: `stratum_delete_workspace` and the delete routes behind it.
 *
 * Driven through the real application (auth middleware, the MCP endpoint and
 * its dispatcher, the workspaces router) against real SQLite with every
 * migration applied, so the open-change refusal and the audit row are checked
 * against the real tables. Only the Artifacts side is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { createAgent } from "../src/storage/agents";
import { createApiToken } from "../src/storage/api-tokens";
import { issueTokens, registerClient } from "../src/storage/oauth";
import type { Env, ProjectEntry, WorkspaceEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";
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

const ORIGIN = "https://stratum.test";
const OWNER = "usr_owner";
const OTHER = "usr_other";
const OWNER_TOKEN = fakeCredential("stratum_user_", "0123456789abcdef0123456789abcdef");
const OTHER_TOKEN = fakeCredential("stratum_user_", "f".repeat(32));
const PROJECT_ID = "0f1e2d3c-4b5a-4978-8765-43210fedcba9";

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let artifactsDelete: ReturnType<typeof vi.fn>;
let artifactsGet: ReturnType<typeof vi.fn>;
let store: Map<string, string>;

function project(): ProjectEntry {
  return {
    id: PROJECT_ID,
    name: "mine",
    slug: "mine",
    namespace: "@owner",
    ownerId: OWNER,
    ownerType: "user",
    remote: "https://acct.artifacts.cloudflare.net/git/@owner/mine.git",
    createdAt: new Date().toISOString(),
    visibility: "public",
  };
}

function workspace(name: string, createdBy = OWNER): WorkspaceEntry {
  return {
    name,
    remote: `https://acct.artifacts.cloudflare.net/git/@owner/repo-${name}.git`,
    parent: PROJECT_ID,
    createdAt: "2026-12-01T00:00:00.000Z",
    branchName: name,
    createdByUserId: createdBy,
  };
}

const wsKey = (name: string) => `workspace:${PROJECT_ID}:${name}`;

async function addChange(id: string, ws: string, status: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO changes (id, project, project_id, workspace, status) VALUES (?, '@owner/mine', ?, ?, ?)",
  )
    .bind(id, PROJECT_ID, ws, status)
    .run();
}

function auditRows(): Array<{
  actor_type: string;
  actor_id: string;
  subject: string;
  detail: string;
  project_id: string;
}> {
  return raw
    .prepare(
      "SELECT actor_type, actor_id, subject, detail, project_id FROM audit_log WHERE action = 'workspace.deleted'",
    )
    .all() as Array<{
    actor_type: string;
    actor_id: string;
    subject: string;
    detail: string;
    project_id: string;
  }>;
}

beforeEach(async () => {
  const made = makeSqliteD1();
  raw = made.raw;
  const kv = makeFakeKV();
  store = kv.store;
  artifactsDelete = vi.fn(async () => {});
  artifactsGet = vi.fn(async () => ({}));
  env = {
    DB: made.db,
    STATE: kv,
    ARTIFACTS: { delete: artifactsDelete, get: artifactsGet },
  } as unknown as Env;

  for (const [id, username, token] of [
    [OWNER, "owner", OWNER_TOKEN],
    [OTHER, "other", OTHER_TOKEN],
  ] as const) {
    await made.db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(token))
      .run();
  }
  const entry = project();
  await env.STATE.put(`project:${entry.namespace}:${entry.slug}`, JSON.stringify(entry));
  await env.STATE.put(`project-id:${entry.id}`, JSON.stringify(entry));
  for (const name of ["ws", "busy", "done"]) {
    await env.STATE.put(wsKey(name), JSON.stringify(workspace(name)));
  }
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface RpcReply {
  result?: { isError?: boolean; content?: Array<{ text: string }> };
  error?: { code: number; message: string };
}

async function callTool(bearer: string, args: Record<string, unknown>): Promise<RpcReply> {
  const res = await app.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "stratum_delete_workspace", arguments: args },
      }),
    }),
    env,
  );
  return (await res.json()) as RpcReply;
}

function toolText(reply: RpcReply): string {
  return reply.result?.content?.[0]?.text ?? reply.error?.message ?? "";
}

async function del(
  bearer: string,
  path = "/api/workspaces/@owner/mine/workspaces/ws",
): Promise<Response> {
  return await app.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${bearer}` },
    }),
    env,
  );
}

async function oauthGrant(scope: "mcp:read" | "mcp:write"): Promise<string> {
  const client = await registerClient(env.DB, logger, {
    clientName: "Test Editor",
    redirectUris: ["http://127.0.0.1:9000/callback"],
  });
  if (!client.success) throw client.error;
  const tokens = await issueTokens(env.DB, logger, {
    clientId: client.data.client.id,
    userId: OWNER,
    scope,
  });
  if (!tokens.success) throw tokens.error;
  return tokens.data.accessToken;
}

describe("stratum_delete_workspace (SI-154)", () => {
  it("deletes the workspace, its repository, and writes an audit row", async () => {
    const reply = await callTool(OWNER_TOKEN, { project: "@owner/mine", workspace: "ws" });
    expect(reply.result?.isError).toBeFalsy();
    expect(JSON.parse(toolText(reply))).toEqual({ deleted: true, workspace: "ws" });
    expect(store.has(wsKey("ws"))).toBe(false);
    expect(artifactsDelete).toHaveBeenCalledWith("repo-ws");
    const rows = auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_type: "user",
      actor_id: OWNER,
      subject: "ws",
      project_id: PROJECT_ID,
    });
    expect(JSON.parse(rows[0]?.detail ?? "{}")).toMatchObject({
      workspace: "ws",
      createdAt: "2026-12-01T00:00:00.000Z",
      repositoryDeleted: true,
    });
  });

  it("is idempotent: a second delete answers deleted: false and writes nothing", async () => {
    await callTool(OWNER_TOKEN, { project: "@owner/mine", workspace: "ws" });
    artifactsDelete.mockClear();
    const reply = await callTool(OWNER_TOKEN, { project: "@owner/mine", workspace: "ws" });
    expect(reply.result?.isError).toBeFalsy();
    expect(JSON.parse(toolText(reply))).toEqual({
      deleted: false,
      alreadyDeleted: true,
      workspace: "ws",
    });
    expect(artifactsDelete).not.toHaveBeenCalled();
    expect(auditRows()).toHaveLength(1);
  });

  it("refuses while a change from the workspace is open, and keeps everything", async () => {
    await addChange("chg_open", "busy", "accepted");
    const reply = await callTool(OWNER_TOKEN, { project: "@owner/mine", workspace: "busy" });
    expect(reply.result?.isError).toBe(true);
    expect(toolText(reply)).toContain("WORKSPACE_HAS_OPEN_CHANGE");
    expect(toolText(reply)).toContain("chg_open");
    expect(store.has(wsKey("busy"))).toBe(true);
    expect(artifactsDelete).not.toHaveBeenCalled();
    expect(auditRows()).toHaveLength(0);
  });

  it("counts every unsettled status as open, and allows merged, rejected and reverted", async () => {
    await addChange("chg_merged", "done", "merged");
    await addChange("chg_rejected", "done", "rejected");
    await addChange("chg_reverted", "done", "reverted");
    const ok = await callTool(OWNER_TOKEN, { project: "@owner/mine", workspace: "done" });
    expect(ok.result?.isError).toBeFalsy();
    expect(store.has(wsKey("done"))).toBe(false);

    for (const status of ["open", "evaluating", "rejected_by_gates", "promoted"]) {
      await env.STATE.put(wsKey("busy"), JSON.stringify(workspace("busy")));
      await env.DB.prepare("DELETE FROM changes WHERE workspace = 'busy'").run();
      await addChange(`chg_${status}`, "busy", status);
      const reply = await callTool(OWNER_TOKEN, { project: "@owner/mine", workspace: "busy" });
      expect(toolText(reply), status).toContain("WORKSPACE_HAS_OPEN_CHANGE");
    }
  });

  it("puts the entry back when a change is opened between the check and the delete", async () => {
    // The first open-change read finds nothing; the change lands right after
    // the entry is removed, so the second read finds it.
    const realDelete = env.STATE.delete.bind(env.STATE);
    env.STATE.delete = vi.fn(async (key: string) => {
      await realDelete(key);
      await addChange("chg_late", "ws", "evaluating");
    }) as KVNamespace["delete"];
    const res = await del(OWNER_TOKEN);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("WORKSPACE_HAS_OPEN_CHANGE");
    expect(JSON.parse(store.get(wsKey("ws")) ?? "{}")).toMatchObject({ name: "ws" });
    expect(artifactsDelete).not.toHaveBeenCalled();
  });

  it("marks the workspace in D1 before its entry goes, and clears the mark when it keeps it (SI-147)", async () => {
    const marks = () => raw.prepare("SELECT workspace_key FROM workspace_deletions").all();
    let markedAtKvDelete = false;
    const realDelete = env.STATE.delete.bind(env.STATE);
    env.STATE.delete = vi.fn(async (key: string) => {
      markedAtKvDelete = marks().length === 1;
      await realDelete(key);
      await addChange("chg_late", "ws", "evaluating");
    }) as KVNamespace["delete"];
    const res = await del(OWNER_TOKEN);
    expect(res.status).toBe(409);
    expect(markedAtKvDelete).toBe(true);
    expect(marks()).toEqual([]);
  });

  it("leaves the mark after a delete, and refuses when the mark can't be written (SI-147)", async () => {
    const done = await del(OWNER_TOKEN);
    expect(done.status).toBe(200);
    expect(raw.prepare("SELECT workspace_key FROM workspace_deletions").all()).toEqual([
      { workspace_key: wsKey("ws") },
    ]);

    await env.STATE.put(wsKey("other"), JSON.stringify(workspace("other")));
    raw.exec("DROP TABLE workspace_deletions");
    const res = await del(OWNER_TOKEN, "/api/workspaces/@owner/mine/workspaces/other");
    expect(res.status).toBe(503);
    expect(store.has(wsKey("other"))).toBe(true);
  });

  it("keeps the workspace when the repository delete fails, and deletes when it is already gone", async () => {
    artifactsDelete.mockRejectedValueOnce(new Error("upstream timeout"));
    const failed = await del(OWNER_TOKEN);
    expect(failed.status).toBe(503);
    expect(((await failed.json()) as { code: string }).code).toBe("WORKSPACE_DELETE_UNAVAILABLE");
    expect(store.has(wsKey("ws"))).toBe(true);
    expect(auditRows()).toHaveLength(0);

    artifactsDelete.mockRejectedValueOnce(new Error("Repository not found"));
    const gone = await del(OWNER_TOKEN);
    expect(gone.status).toBe(200);
    expect(store.has(wsKey("ws"))).toBe(false);
    expect(auditRows()).toHaveLength(1);
  });

  it("deletes the workspace when a failed repository delete in fact went through", async () => {
    artifactsDelete.mockRejectedValueOnce(new Error("upstream timeout"));
    artifactsGet.mockRejectedValueOnce(new Error("Repository not found"));
    const res = await del(OWNER_TOKEN);
    expect(res.status).toBe(200);
    expect(store.has(wsKey("ws"))).toBe(false);
    expect(auditRows()).toHaveLength(1);
  });

  it("says so when a stopped delete cannot put the workspace's record back", async () => {
    artifactsDelete.mockRejectedValueOnce(new Error("upstream timeout"));
    env.STATE.put = vi.fn(async () => {
      throw new Error("KV write failed");
    }) as KVNamespace["put"];
    const res = await del(OWNER_TOKEN);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe("WORKSPACE_DELETE_INCOMPLETE");
    expect(body.error).toContain("repository was kept");
  });

  it("still answers a delete that went through when its audit row cannot be written", async () => {
    const realPrepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = ((sql: string) => {
      if (sql.includes("INSERT INTO audit_log")) throw new Error("D1 down");
      return realPrepare(sql);
    }) as D1Database["prepare"];
    const res = await del(OWNER_TOKEN);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true, workspace: "ws", auditRecorded: false });
    expect(store.has(wsKey("ws"))).toBe(false);
  });

  it("refuses rather than deletes when the open-change check cannot run", async () => {
    const realPrepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = ((sql: string) => {
      if (sql.includes("FROM changes WHERE workspace")) throw new Error("D1 down");
      return realPrepare(sql);
    }) as D1Database["prepare"];
    const res = await del(OWNER_TOKEN);
    expect(res.status).toBe(503);
    expect(store.has(wsKey("ws"))).toBe(true);
    expect(artifactsDelete).not.toHaveBeenCalled();
  });

  it("a caller who cannot write the project gets 404, for a real and a missing workspace alike", async () => {
    for (const name of ["ws", "nope"]) {
      const res = await del(OTHER_TOKEN, `/api/workspaces/@owner/mine/workspaces/${name}`);
      expect(res.status).toBe(404);
    }
    expect(store.has(wsKey("ws"))).toBe(true);
    expect(artifactsDelete).not.toHaveBeenCalled();
  });

  it("a project writer who is not the workspace's creator or an admin gets 404", async () => {
    // An agent of another user cannot write this user-owned project either;
    // the workspace-write rule is what refuses a non-creator.
    await env.STATE.put(wsKey("theirs"), JSON.stringify(workspace("theirs", "usr_someone_else")));
    const made = await createAgent(env.DB, OTHER, "bot", logger);
    if (!made.success) throw made.error;
    const res = await del(made.data.plaintext, "/api/workspaces/@owner/mine/workspaces/theirs");
    expect(res.status).toBe(404);
    expect(store.has(wsKey("theirs"))).toBe(true);
  });

  it("an agent of the owner may delete, recorded as the agent", async () => {
    const made = await createAgent(env.DB, OWNER, "bot", logger);
    if (!made.success) throw made.error;
    const reply = await callTool(made.data.plaintext, { project: "@owner/mine", workspace: "ws" });
    expect(reply.result?.isError).toBeFalsy();
    expect(auditRows()[0]).toMatchObject({ actor_type: "agent", actor_id: made.data.agent.id });
  });

  it("refuses a read-only API token and an mcp:read grant", async () => {
    const readToken = await createApiToken(env.DB, logger, {
      userId: OWNER,
      name: "r",
      scope: "read",
    });
    if (!readToken.success) throw readToken.error;
    const rest = await del(readToken.data.plaintext);
    expect(rest.status).toBe(403);

    const grant = await oauthGrant("mcp:read");
    const reply = await callTool(grant, { project: "@owner/mine", workspace: "ws" });
    expect(reply.result?.isError ?? reply.error !== undefined).toBe(true);
    expect(store.has(wsKey("ws"))).toBe(true);
    expect(artifactsDelete).not.toHaveBeenCalled();
  });

  it("an mcp:write grant may delete", async () => {
    const grant = await oauthGrant("mcp:write");
    const reply = await callTool(grant, { project: "@owner/mine", workspace: "ws" });
    expect(reply.result?.isError).toBeFalsy();
    expect(store.has(wsKey("ws"))).toBe(false);
  });
});

describe("DELETE /api/workspaces/:name?projectId= (SI-154)", () => {
  it("applies the same open-change refusal and audit row", async () => {
    await addChange("chg_open", "busy", "open");
    const refused = await del(OWNER_TOKEN, `/api/workspaces/busy?projectId=${PROJECT_ID}`);
    expect(refused.status).toBe(409);
    expect(store.has(wsKey("busy"))).toBe(true);

    const deleted = await del(OWNER_TOKEN, `/api/workspaces/ws?projectId=${PROJECT_ID}`);
    expect(deleted.status).toBe(200);
    expect(store.has(wsKey("ws"))).toBe(false);
    expect(auditRows()).toHaveLength(1);
  });
});
