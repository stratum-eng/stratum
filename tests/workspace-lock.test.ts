/**
 * SI-142: a workspace whose work was turned down is locked. Once its newest
 * settled change is rejected and none is open, every way to write it is
 * refused: a git push (in-protocol, so `git push` prints why), a commit, an
 * update from the project, a push credential and a new change. Reads still
 * work for writers, and a workspace with an open change is never locked.
 *
 * Runs through the real application against SQLite with every migration
 * applied; only the git network steps are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "test-artifacts-token" })),
    updateWorkspaceFromProject: vi.fn(async () => ({
      success: true,
      data: { status: "up-to-date", head: "a".repeat(40), projectTip: "a".repeat(40) },
    })),
  };
});

import app from "../src/index";
import { readWorkspaceLock } from "../src/services/workspace-lock";
import { updateWorkspaceFromProject } from "../src/storage/git-ops";
import { getWorkspaceLock } from "../src/storage/workspace-lock";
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
const OWNER_TOKEN = fakeCredential("stratum_user_", "0123456789abcdef0123456789abcdef");
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const SCOPE = { id: PROJECT_ID, displayName: "@owner/mine" };
const update = vi.mocked(updateWorkspaceFromProject);

let env: Env;
let clock = Date.parse("2026-12-01T00:00:00Z");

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
    visibility: "private",
  };
}

async function putWorkspace(name: string): Promise<void> {
  const entry: WorkspaceEntry = {
    name,
    remote: `https://acct.artifacts.cloudflare.net/git/@owner/mine-${name}.git`,
    parent: PROJECT_ID,
    createdAt: new Date().toISOString(),
    branchName: name,
    createdByUserId: OWNER,
  };
  await env.STATE.put(`workspace:${PROJECT_ID}:${name}`, JSON.stringify(entry));
}

/** Each change is a second newer than the one before it. */
async function putChange(id: string, workspace: string, status: string): Promise<void> {
  clock += 1000;
  await env.DB.prepare(
    "INSERT INTO changes (id, project, project_id, workspace, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(id, "@owner/mine", PROJECT_ID, workspace, status, new Date(clock).toISOString())
    .run();
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return app.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: "POST",
      ...init,
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, ...(init.headers ?? {}) },
    }),
    env,
  );
}

/** pkt-line framing: 4-byte hex length prefix (inclusive) + payload. */
function pushBody(command: string): Uint8Array {
  const enc = new TextEncoder();
  const data = enc.encode(command);
  const header = enc.encode((data.byteLength + 4).toString(16).padStart(4, "0"));
  const parts = [header, data, enc.encode("0000"), enc.encode("PACKDATA")];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

async function gitPush(capabilities = "report-status side-band-64k"): Promise<Response> {
  return app.fetch(
    new Request(`${ORIGIN}/@owner/mine/workspaces/ws.git/git-receive-pack`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`x:${OWNER_TOKEN}`)}`,
        "Content-Type": "application/x-git-receive-pack-request",
      },
      body: pushBody(`${"a".repeat(40)} ${"b".repeat(40)} refs/heads/ws\0${capabilities}`),
    }),
    env,
  );
}

const realFetch = globalThis.fetch;
let upstream: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  const made = makeSqliteD1();
  env = {
    DB: made.db,
    STATE: makeFakeKV(),
    ARTIFACTS: { delete: vi.fn(async () => {}) },
  } as unknown as Env;
  await made.db
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .bind(OWNER, "owner@test", "owner", await hashToken(OWNER_TOKEN))
    .run();
  const entry = project();
  await env.STATE.put(`project:${entry.namespace}:${entry.slug}`, JSON.stringify(entry));
  await env.STATE.put(`project-id:${entry.id}`, JSON.stringify(entry));
  await putWorkspace("ws");
  upstream = vi.fn(
    async () =>
      new Response("000eunpack ok\n0000", {
        status: 200,
        headers: { "Content-Type": "application/x-git-receive-pack-result" },
      }),
  );
  globalThis.fetch = upstream as unknown as typeof fetch;
  vi.clearAllMocks();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("getWorkspaceLock", () => {
  it("is unlocked with no changes, and locked once the only change is rejected", async () => {
    expect(await getWorkspaceLock(env.DB, logger, SCOPE, "ws")).toEqual({
      success: true,
      data: null,
    });
    await putChange("chg_1", "ws", "rejected");
    expect(await getWorkspaceLock(env.DB, logger, SCOPE, "ws")).toEqual({
      success: true,
      data: { rejectedChangeId: "chg_1" },
    });
  });

  it("is unlocked while any change on the workspace is open, even an older one", async () => {
    await putChange("chg_open", "ws", "accepted");
    await putChange("chg_rejected", "ws", "rejected");
    const lock = await getWorkspaceLock(env.DB, logger, SCOPE, "ws");
    expect(lock.success && lock.data).toBeNull();
  });

  it("goes by the newest settled change", async () => {
    await putChange("chg_rejected", "ws", "rejected");
    await putChange("chg_merged", "ws", "merged");
    expect((await getWorkspaceLock(env.DB, logger, SCOPE, "ws")).success).toBe(true);
    const unlocked = await getWorkspaceLock(env.DB, logger, SCOPE, "ws");
    expect(unlocked.success && unlocked.data).toBeNull();

    await putChange("chg_rejected_again", "ws", "rejected");
    const locked = await getWorkspaceLock(env.DB, logger, SCOPE, "ws");
    expect(locked.success && locked.data).toEqual({ rejectedChangeId: "chg_rejected_again" });
  });

  it("ignores an unimported external pull request and other workspaces", async () => {
    await putChange("chg_rejected", "ws", "rejected");
    await putChange("chg_external", "ws", "external");
    await putChange("chg_elsewhere", "ws2", "accepted");
    const lock = await getWorkspaceLock(env.DB, logger, SCOPE, "ws");
    expect(lock.success && lock.data).toEqual({ rejectedChangeId: "chg_rejected" });
  });

  it("names the rejected change and says what to do", async () => {
    await putChange("chg_1", "ws", "rejected");
    const lock = await readWorkspaceLock(env.DB, logger, project(), "ws");
    expect(lock.success && lock.data?.message).toBe(
      "Workspace 'ws' is locked: its change chg_1 was rejected. Start a new workspace to continue the work.",
    );
  });
});

describe("a locked workspace refuses every write", () => {
  beforeEach(async () => {
    await putChange("chg_1", "ws", "rejected");
  });

  async function expectLocked(res: Response): Promise<void> {
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; error: string; rejectedChangeId: string };
    expect(body.code).toBe("WORKSPACE_LOCKED");
    expect(body.rejectedChangeId).toBe("chg_1");
    expect(body.error).toContain("Start a new workspace");
  }

  it("refuses a git push in-protocol and forwards nothing", async () => {
    const res = await gitPush();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("ng refs/heads/ws workspace locked");
    expect(text).toContain("Start a new workspace");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses a commit", async () => {
    await expectLocked(
      await call("/api/workspaces/ws/commit", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: PROJECT_ID, message: "m", files: { "a.txt": "hi" } }),
      }),
    );
  });

  it("refuses an update from the project, before any git work", async () => {
    await expectLocked(await call("/api/workspaces/@owner/mine/workspaces/ws/update"));
    expect(update).not.toHaveBeenCalled();
  });

  it("mints no push credential", async () => {
    await expectLocked(await call("/api/workspaces/@owner/mine/workspaces/ws/remote-credential"));
  });

  it("takes no new change", async () => {
    await expectLocked(
      await call("/api/projects/@owner/mine/changes", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace: "ws" }),
      }),
    );
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM changes WHERE workspace = 'ws'",
    ).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("still lets its writers read it", async () => {
    const res = await app.fetch(
      new Request(`${ORIGIN}/@owner/mine/workspaces/ws.git/git-upload-pack`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${btoa(`x:${OWNER_TOKEN}`)}`,
          "Content-Type": "application/x-git-upload-pack-request",
        },
        body: "0000",
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("leaves other workspaces of the project writable", async () => {
    await putWorkspace("ws2");
    const res = await call("/api/workspaces/@owner/mine/workspaces/ws2/update");
    expect(res.status).toBe(200);
    expect(update).toHaveBeenCalledTimes(1);
  });
});

describe("a workspace with an open change", () => {
  it("is not locked by an earlier rejected one", async () => {
    await putChange("chg_old", "ws", "rejected");
    await putChange("chg_new", "ws", "needs_changes");
    const res = await gitPush();
    expect(await res.text()).not.toContain("workspace locked");
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});

describe("a push to a promoted change's workspace (SI-100)", () => {
  async function promote(id: string): Promise<void> {
    await env.DB.prepare(
      "UPDATE changes SET github_pr_number = 742, promoted_at = '2026-12-13T01:02:00.000Z', promoted_by = ? WHERE id = ?",
    )
      .bind(OWNER, id)
      .run();
  }

  it("says the change is promoted, by whom and when, and what to do, before upstream's answer", async () => {
    await putChange("chg_p", "ws", "promoted");
    await promote("chg_p");
    const res = await gitPush();
    expect(upstream).toHaveBeenCalledTimes(1);
    const text = await res.text();
    expect(text).toContain(
      "Change chg_p is already promoted to pull request #742 by @owner at 2026-12-13 01:02 UTC.",
    );
    expect(text).toContain("promote it again (stratum_promote_change)");
    // Sent as side-band progress (band 2), then upstream's body untouched.
    expect(text.charCodeAt(4)).toBe(2);
    expect(text.endsWith("000eunpack ok\n0000")).toBe(true);
  });

  it("says nothing when the newest open change isn't promoted", async () => {
    await putChange("chg_p", "ws", "promoted");
    await promote("chg_p");
    await env.DB.prepare("UPDATE changes SET status = 'merged' WHERE id = 'chg_p'").run();
    await putChange("chg_open", "ws", "accepted");
    const res = await gitPush();
    expect(await res.text()).toBe("000eunpack ok\n0000");
  });

  it("leaves a compressed answer as it came, since plain bytes can't go in front of it", async () => {
    await putChange("chg_p", "ws", "promoted");
    await promote("chg_p");
    upstream.mockImplementationOnce(
      async () =>
        new Response("000eunpack ok\n0000", {
          status: 200,
          headers: {
            "Content-Type": "application/x-git-receive-pack-result",
            "Content-Encoding": "gzip",
          },
        }),
    );
    const res = await gitPush();
    expect(await res.text()).not.toContain("already promoted");
  });

  it("says nothing without side-band, where git has no channel for it", async () => {
    await putChange("chg_p", "ws", "promoted");
    await promote("chg_p");
    const res = await gitPush("report-status");
    expect(await res.text()).toBe("000eunpack ok\n0000");
  });
});
