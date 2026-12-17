/**
 * A project's merge freeze (SI-293), end to end.
 *
 * The whole Worker (`src/index.ts`, every middleware included) against a real
 * SQLite D1 and the real policy parser. Only the edges are faked: the
 * Artifacts git reads and the merge backend, whose `transitioned: false`
 * answer keeps git out of these tests. Reaching it at all is what proves the
 * freeze let a merge through.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { MergeQueue } from "../src/queue/merge-queue";
import { RepoDO } from "../src/queue/repo-do";
import { SETTLE_TIMEOUT_MS, settleAfterFreeze } from "../src/routes/merge-freeze";
import { createAgent } from "../src/storage/agents";
import { BACKUP_TABLES } from "../src/storage/d1-backup";
import {
  MERGE_FREEZE_REASON_MAX,
  freezeMerges,
  frozenMergeOutcome,
  getMergeFreeze,
  normalizeFreezeReason,
  unfreezeMerges,
} from "../src/storage/merge-freezes";
import { issueTokens, registerClient } from "../src/storage/oauth";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import { setProject } from "../src/storage/state";
import { addTeamMember, createTeam } from "../src/storage/teams";
import type { Env, ProjectEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeDoState } from "./helpers/fake-do-state";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "tok" })),
    getDiffBetweenRepos: vi.fn(),
    readFileFromRepo: vi.fn(),
    mergeWorkspaceIntoProject: vi.fn(),
  };
});

vi.mock("../src/storage/artifacts-reads", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/artifacts-reads")>();
  return { ...actual, getCommitLogPreferNative: vi.fn() };
});

vi.mock("../src/storage/repo-snapshot", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/repo-snapshot")>();
  return { ...actual, readRepoSnapshot: vi.fn(async () => ({ success: true, data: null })) };
});

import { getCommitLogPreferNative } from "../src/storage/artifacts-reads";
import {
  freshRepoToken,
  getDiffBetweenRepos,
  mergeWorkspaceIntoProject,
  readFileFromRepo,
} from "../src/storage/git-ops";
import { fakeCredential } from "./helpers/fake-credential";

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
const ADMIN_TOKEN = fakeCredential("stratum_user_", "a".repeat(32));
const WRITER_TOKEN = fakeCredential("stratum_user_", "b".repeat(32));
const PROJECT_REMOTE = "https://acct.artifacts.cloudflare.net/git/x/prj-app.git";
const WORKSPACE_REMOTE = "https://acct.artifacts.cloudflare.net/git/x/ws-feature.git";
const FREEZE_PATH = "/api/projects/@acme/app/merge-freeze";

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let project: ProjectEntry;
/** The project's RepoDO: its landing leases and the merge barrier (SI-300). */
let repo: RepoDO;
/** How many merges reached the merge backend. */
let backendMerges: number;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function api<T>(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        ...headers,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
  );
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}

interface FreezeBody {
  frozen?: boolean;
  settled?: boolean;
  landedWhileFreezing?: Array<{ changeId: string; title: string | null }> | null;
  landedTruncated?: boolean;
  message?: string;
  reason?: string | null;
  frozenBy?: string | null;
  frozenAt?: string | null;
  error?: string;
  code?: string;
}

const freeze = (headers: Record<string, string>, body: unknown) =>
  api<FreezeBody>("PUT", FREEZE_PATH, headers, body);

/** An accepted change, ready to merge. */
async function acceptedChange(): Promise<string> {
  const res = await api<{ change: { id: string; status: string } }>(
    "POST",
    "/api/projects/@acme/app/changes",
    bearer(ADMIN_TOKEN),
    { workspace: "feature" },
  );
  expect([201, 202]).toContain(res.status);
  expect(res.body.change.status).toBe("accepted");
  return res.body.change.id;
}

const merge = (id: string, headers: Record<string, string> = bearer(ADMIN_TOKEN), query = "") =>
  api<{ merged?: boolean; error?: string; code?: string; reason?: string; frozenBy?: string }>(
    "POST",
    `/api/changes/${id}/merge${query}`,
    headers,
  );

function audits(action: string): Array<{ actor_id: string; detail: Record<string, unknown> }> {
  return (
    raw
      .prepare("SELECT actor_id, detail FROM audit_log WHERE action = ? ORDER BY rowid")
      .all(action) as Array<{ actor_id: string; detail: string }>
  ).map((row) => ({ actor_id: row.actor_id, detail: JSON.parse(row.detail) }));
}

async function oauthToken(userId: string): Promise<string> {
  const client = await registerClient(env.DB, logger, {
    clientName: "Editor",
    redirectUris: ["http://127.0.0.1:9000/cb"],
  });
  if (!client.success) throw client.error;
  const grant = await issueTokens(env.DB, logger, {
    clientId: client.data.client.id,
    userId,
    scope: "mcp:read mcp:write",
  });
  if (!grant.success) throw grant.error;
  return grant.data.accessToken;
}

async function sessionCookie(userId: string): Promise<string> {
  const s = await createSession(env.DB, userId, logger, true, {});
  if (!s.success) throw s.error;
  return `stratum_session=${s.data.id}`;
}

beforeEach(async () => {
  vi.clearAllMocks();
  backendMerges = 0;
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  env = {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    ARTIFACTS: {} as Env["ARTIFACTS"],
    APP_URL: ORIGIN,
    MERGE_QUEUE: {
      idFromName: () => "do-id",
      get: () => ({
        merge: async () => {
          backendMerges++;
          return { success: true, transitioned: false };
        },
      }),
    },
  } as unknown as Env;
  // Bound for leases and the barrier only: merges route through RepoDO when
  // the repo-do-enabled flag is on, and it is off here.
  repo = new RepoDO(makeDoState().ctx, env);
  env.REPO_DO = {
    idFromName: (name: string) => name,
    get: () => repo,
  } as unknown as Env["REPO_DO"];

  for (const [id, username, token] of [
    ["usr_admin", "admin", ADMIN_TOKEN],
    ["usr_writer", "writer", WRITER_TOKEN],
  ] as const) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(token))
      .run();
  }
  const org = await createOrg(env.DB, logger, "usr_admin", "Acme", "acme");
  if (!org.success) throw org.error;
  await addOrgMember(env.DB, logger, org.data.id, "usr_admin", "admin");
  await addOrgMember(env.DB, logger, org.data.id, "usr_writer", "member");
  const team = await createTeam(env.DB, logger, org.data.id, "Builders", "builders", "write");
  if (!team.success) throw team.error;
  await addTeamMember(env.DB, logger, team.data.id, "usr_writer");

  project = {
    id: "prj_app",
    name: "app",
    slug: "app",
    namespace: "@acme",
    ownerId: org.data.id,
    ownerType: "org",
    remote: PROJECT_REMOTE,
    createdAt: "2026-01-01T00:00:00.000Z",
    visibility: "private",
  };
  const stored = await setProject(env.STATE, project, logger);
  if (!stored.success) throw stored.error;
  await env.STATE.put(
    `workspace:${project.id}:feature`,
    JSON.stringify({
      name: "feature",
      remote: WORKSPACE_REMOTE,
      parent: project.id,
      createdAt: "2026-01-01T00:00:00.000Z",
      createdByUserId: "usr_admin",
    }),
  );

  vi.mocked(readFileFromRepo).mockImplementation((async (
    _remote: string,
    _token: string,
    path: string,
  ) => ({
    success: true,
    data: path === ".stratum/policy.yaml" ? "evaluators: []\n" : null,
  })) as unknown as typeof readFileFromRepo);
  vi.mocked(getDiffBetweenRepos).mockImplementation(async () => ({
    success: true,
    data: {
      diff: "diff --git a/x b/x\n+hello\n",
      workspaceOid: "tip-1",
      workspaceTreeOid: "tree-tip-1",
      workspaceSha: "tip-1",
      baseOid: "base-1",
      mergeBaseOid: "base-1",
      behindBy: 0,
      commits: [],
    },
  }));
  vi.mocked(getCommitLogPreferNative).mockImplementation((async (
    _artifacts: unknown,
    remote: string,
  ) => ({
    success: true,
    data: [{ sha: remote === WORKSPACE_REMOTE ? "tip-1" : "base-1" }],
  })) as unknown as typeof getCommitLogPreferNative);
});

describe("freezing and lifting", () => {
  it("leaves a freeze set after the lift read it, and doesn't audit a lift that didn't happen", async () => {
    const first = await freezeMerges(env.DB, logger, {
      project,
      reason: "First",
      userId: "usr_admin",
      wasFrozen: false,
    });
    if (!first.success) throw first.error;
    // A second freeze lands between the lift's read and its write.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await freezeMerges(env.DB, logger, {
      project,
      reason: "Second",
      userId: "usr_admin",
      wasFrozen: true,
    });
    if (!second.success) throw second.error;

    const stale = await unfreezeMerges(env.DB, logger, {
      project,
      userId: "usr_admin",
      current: first.data,
    });
    expect(stale.success && stale.data).toBe("changed");
    const still = await getMergeFreeze(env.DB, logger, project.id);
    expect(still.success && still.data?.reason).toBe("Second");
    expect(audits("project.merge_unfrozen")).toEqual([]);

    const fresh = await unfreezeMerges(env.DB, logger, {
      project,
      userId: "usr_admin",
      current: second.data,
    });
    expect(fresh.success && fresh.data).toBe("lifted");
    const open = await getMergeFreeze(env.DB, logger, project.id);
    expect(open.success && open.data).toBeNull();
    expect(audits("project.merge_unfrozen")).toHaveLength(1);
  });

  it("keeps a refreeze made in the same millisecond as the freeze a lift read (SI-300)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-17T05:00:00.000Z"));
    try {
      const first = await freezeMerges(env.DB, logger, {
        project,
        reason: "First",
        userId: "usr_admin",
        wasFrozen: false,
      });
      const second = await freezeMerges(env.DB, logger, {
        project,
        reason: "Second",
        userId: "usr_admin",
        wasFrozen: true,
      });
      if (!first.success || !second.success) throw new Error("freeze failed");
      expect(first.data.frozenAt).toBe(second.data.frozenAt);
      expect(first.data.freezeId).not.toBe(second.data.freezeId);

      const read = await getMergeFreeze(env.DB, logger, project.id);
      expect(read.success && read.data?.freezeId).toBe(second.data.freezeId);

      const stale = await unfreezeMerges(env.DB, logger, {
        project,
        userId: "usr_admin",
        current: first.data,
      });
      expect(stale.success && stale.data).toBe("changed");
      const still = await getMergeFreeze(env.DB, logger, project.id);
      expect(still.success && still.data?.reason).toBe("Second");
      expect(audits("project.merge_unfrozen")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a refreeze written without a new id, as a Worker from before the migration writes it", async () => {
    const first = await freezeMerges(env.DB, logger, {
      project,
      reason: "First",
      userId: "usr_admin",
      wasFrozen: false,
    });
    if (!first.success) throw first.error;
    // The old upsert: reason, by-line and time change, the id stays.
    await env.DB.prepare(
      "UPDATE project_merge_freezes SET reason = ?, frozen_at = ? WHERE project_id = ?",
    )
      .bind("Second", "2099-01-01T00:00:00.000Z", project.id)
      .run();
    const stale = await unfreezeMerges(env.DB, logger, {
      project,
      userId: "usr_admin",
      current: first.data,
    });
    expect(stale.success && stale.data).toBe("changed");
    const still = await getMergeFreeze(env.DB, logger, project.id);
    expect(still.success && still.data?.reason).toBe("Second");
  });

  it("lifts a freeze written before freeze ids by who set it and when", async () => {
    await env.DB.prepare(
      "INSERT INTO project_merge_freezes (project_id, reason, frozen_by, frozen_at) VALUES (?, ?, ?, ?)",
    )
      .bind(project.id, "Old", "usr_admin", "2026-12-16T00:00:00.000Z")
      .run();
    const read = await getMergeFreeze(env.DB, logger, project.id);
    if (!read.success || !read.data) throw new Error("no freeze read");
    expect(read.data.freezeId).toBeUndefined();

    const stale = await unfreezeMerges(env.DB, logger, {
      project,
      userId: "usr_admin",
      current: { ...read.data, frozenAt: "2026-12-16T00:00:00.001Z" },
    });
    expect(stale.success && stale.data).toBe("changed");

    const lifted = await unfreezeMerges(env.DB, logger, {
      project,
      userId: "usr_admin",
      current: read.data,
    });
    expect(lifted.success && lifted.data).toBe("lifted");
    const open = await getMergeFreeze(env.DB, logger, project.id);
    expect(open.success && open.data).toBeNull();
  });

  it("lets a project admin freeze and lift merges, and audits both flips", async () => {
    const open = await api<FreezeBody>("GET", FREEZE_PATH, bearer(ADMIN_TOKEN));
    expect(open.status).toBe(200);
    expect(open.body).toEqual({ frozen: false, reason: null, frozenBy: null, frozenAt: null });

    const frozen = await freeze(bearer(ADMIN_TOKEN), {
      frozen: true,
      reason: "Forge mode cutover",
    });
    expect(frozen.status).toBe(200);
    expect(frozen.body).toMatchObject({
      frozen: true,
      reason: "Forge mode cutover",
      frozenBy: "admin",
    });
    expect(typeof frozen.body.frozenAt).toBe("string");

    // A writer can read it, so they can see why their merge is refused.
    const read = await api<FreezeBody>("GET", FREEZE_PATH, bearer(WRITER_TOKEN));
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ frozen: true, reason: "Forge mode cutover" });

    const lifted = await freeze(bearer(ADMIN_TOKEN), { frozen: false });
    expect(lifted.status).toBe(200);
    expect(lifted.body).toEqual({ frozen: false, reason: null, frozenBy: null, frozenAt: null });

    expect(audits("project.merge_frozen")).toEqual([
      {
        actor_id: "usr_admin",
        detail: { reason: "Forge mode cutover", wasFrozen: false },
      },
    ]);
    expect(audits("project.merge_unfrozen")).toEqual([
      {
        actor_id: "usr_admin",
        detail: {
          reason: "Forge mode cutover",
          frozenBy: "usr_admin",
          frozenAt: frozen.body.frozenAt,
        },
      },
    ]);
    // Scoped to the project and its org, so the org's audit log shows them.
    const row = raw
      .prepare("SELECT org_id, project_id FROM audit_log WHERE action = 'project.merge_frozen'")
      .get() as { org_id: string; project_id: string };
    expect(row).toEqual({ org_id: project.ownerId, project_id: project.id });

    // Lifting a freeze that is not on changes nothing and records nothing.
    expect((await freeze(bearer(ADMIN_TOKEN), { frozen: false })).status).toBe(200);
    expect(audits("project.merge_unfrozen")).toHaveLength(1);
  });

  it("refuses a writer who is not an admin, an agent and an OAuth grant, and changes nothing", async () => {
    const writer = await freeze(bearer(WRITER_TOKEN), { frozen: true });
    expect(writer.status).toBe(403);

    const agent = await createAgent(env.DB, "usr_admin", "bot", logger);
    if (!agent.success) throw agent.error;
    const asAgent = await freeze(bearer(agent.data.plaintext), { frozen: true });
    expect(asAgent.status).toBe(401);

    // Even a grant the admin holds: an editor must not be able to lift it.
    const grant = await freeze(bearer(await oauthToken("usr_admin")), { frozen: true });
    expect(grant.status).toBe(403);
    expect(grant.body.code).toBe("ADMIN_REQUIRES_DIRECT_CREDENTIAL");

    expect(raw.prepare("SELECT COUNT(*) AS n FROM project_merge_freezes").get()).toEqual({ n: 0 });
    expect(audits("project.merge_frozen")).toEqual([]);

    // The same refusals hold for lifting a freeze.
    await freeze(bearer(ADMIN_TOKEN), { frozen: true });
    expect((await freeze(bearer(WRITER_TOKEN), { frozen: false })).status).toBe(403);
    expect((await freeze(bearer(agent.data.plaintext), { frozen: false })).status).toBe(401);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM project_merge_freezes").get()).toEqual({ n: 1 });
    expect(audits("project.merge_unfrozen")).toEqual([]);
  });

  it("hides the project from someone who cannot write to it, on both methods", async () => {
    const OUTSIDER = fakeCredential("stratum_user_", "c".repeat(32));
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind("usr_out", "out@test", "out", await hashToken(OUTSIDER))
      .run();
    expect((await api("GET", FREEZE_PATH, bearer(OUTSIDER))).status).toBe(404);
    expect((await freeze(bearer(OUTSIDER), { frozen: true })).status).toBe(404);
    // Another project's path does not reach this one's freeze.
    expect((await freeze(bearer(ADMIN_TOKEN), { frozen: true })).status).toBe(200);
    expect(
      (await api("GET", "/api/projects/@acme/other/merge-freeze", bearer(ADMIN_TOKEN))).status,
    ).toBe(404);
  });

  it("validates the body and the reason", async () => {
    expect((await freeze(bearer(ADMIN_TOKEN), { frozen: "yes" })).status).toBe(400);
    expect((await freeze(bearer(ADMIN_TOKEN), [true])).status).toBe(400);
    expect((await freeze(bearer(ADMIN_TOKEN), { frozen: true, reason: 7 })).status).toBe(400);
    expect(
      (
        await freeze(bearer(ADMIN_TOKEN), {
          frozen: true,
          reason: "x".repeat(MERGE_FREEZE_REASON_MAX + 1),
        })
      ).status,
    ).toBe(400);
    expect((await freeze(bearer(ADMIN_TOKEN), { frozen: false, reason: "why" })).status).toBe(400);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM project_merge_freezes").get()).toEqual({ n: 0 });

    // Control and direction characters never reach storage; a blank reason is none.
    const stored = await freeze(bearer(ADMIN_TOKEN), {
      frozen: true,
      reason: " Roll\nback‮ in\tprogress ",
    });
    expect(stored.body.reason).toBe("Roll back in progress");
    expect((await freeze(bearer(ADMIN_TOKEN), { frozen: true, reason: "   " })).body.reason).toBe(
      null,
    );
    expect(normalizeFreezeReason("\u0000\u001b[31m")).toBe("[31m");
  });

  it("is in every backup", () => {
    expect(BACKUP_TABLES).toContain("project_merge_freezes");
  });
});

describe("merging while frozen", () => {
  it("refuses a person's merge with MERGE_FROZEN, forced or not, and merges once lifted", async () => {
    const id = await acceptedChange();
    await freeze(bearer(ADMIN_TOKEN), { frozen: true, reason: "Rollback in progress" });

    const refused = await merge(id);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: "MERGE_FROZEN",
      error:
        "Merges are frozen on this project: Rollback in progress. A project admin can lift the freeze.",
      reason: "Rollback in progress",
      frozenBy: "admin",
    });
    // Force never gets past it, even where the policy would allow force.
    vi.mocked(readFileFromRepo).mockImplementation((async (
      _remote: string,
      _token: string,
      path: string,
    ) => ({
      success: true,
      data: path === ".stratum/policy.yaml" ? "evaluators: []\nmerge:\n  allowForce: true\n" : null,
    })) as unknown as typeof readFileFromRepo);
    expect((await merge(id, bearer(ADMIN_TOKEN), "?force=true")).body.code).toBe("MERGE_FROZEN");
    // Nor does another writer.
    expect((await merge(id, bearer(WRITER_TOKEN))).body.code).toBe("MERGE_FROZEN");
    expect(backendMerges).toBe(0);
    expect(
      (raw.prepare("SELECT status FROM changes WHERE id = ?").get(id) as { status: string }).status,
    ).toBe("accepted");

    await freeze(bearer(ADMIN_TOKEN), { frozen: false });
    const merged = await merge(id);
    expect(merged.status).toBe(200);
    expect(merged.body.merged).toBe(true);
    expect(backendMerges).toBe(1);
  });

  it("refuses an agent: its token cannot merge, and its MCP tool gets the freeze's message", async () => {
    const id = await acceptedChange();
    await freeze(bearer(ADMIN_TOKEN), { frozen: true, reason: "Cutover" });

    const agent = await createAgent(env.DB, "usr_admin", "bot", logger);
    if (!agent.success) throw agent.error;
    expect((await merge(id, bearer(agent.data.plaintext))).status).toBe(401);

    // An editor connected as the admin, through the MCP tool an agent calls.
    const grant = await oauthToken("usr_admin");
    const call = async () => {
      const res = await worker.fetch(
        new Request(`${ORIGIN}/mcp`, {
          method: "POST",
          headers: { ...bearer(grant), "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "stratum_merge_change", arguments: { change_id: id } },
          }),
        }),
        env,
      );
      const reply = (await res.json()) as {
        result?: { content?: Array<{ text: string }>; isError?: boolean };
      };
      return {
        isError: reply.result?.isError === true,
        text: reply.result?.content?.map((part) => part.text).join("\n") ?? "",
      };
    };
    const refused = await call();
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(
      "Merges are frozen on this project: Cutover. A project admin can lift the freeze.",
    );
    expect(backendMerges).toBe(0);

    await freeze(bearer(ADMIN_TOKEN), { frozen: false });
    const allowed = await call();
    expect(allowed.isError).toBe(false);
    expect(backendMerges).toBe(1);
  });

  it("refuses the batch merge path too", async () => {
    const id = await acceptedChange();
    await freeze(bearer(ADMIN_TOKEN), { frozen: true });
    const res = await api<{ code?: string; error?: string }>(
      "POST",
      "/api/projects/@acme%2Fapp/changes/merge-batch",
      bearer(ADMIN_TOKEN),
      { changeIds: [id] },
    );
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "MERGE_FROZEN",
      error: "Merges are frozen on this project. A project admin can lift the freeze.",
    });
  });

  it("refuses when the freeze cannot be read, rather than reading that as open", async () => {
    const id = await acceptedChange();
    raw.exec("DROP TABLE project_merge_freezes");
    const res = await merge(id);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("MERGE_FREEZE_UNVERIFIABLE");
    expect(backendMerges).toBe(0);
  });

  it("stops a merge already queued in the merge backend when the freeze lands first", async () => {
    const id = await acceptedChange();
    await freeze(bearer(ADMIN_TOKEN), { frozen: true, reason: "Cutover" });
    const queue = new MergeQueue({} as DurableObjectState, env);
    const outcome = await queue.merge(id);
    expect(outcome).toEqual({
      success: false,
      code: "MERGE_FROZEN",
      error: "Merges are frozen on this project: Cutover. A project admin can lift the freeze.",
    });
    expect(mergeWorkspaceIntoProject).not.toHaveBeenCalled();
    expect(await frozenMergeOutcome(env.DB, logger, "prj_other")).toBeNull();
  });

  it("passes the backend's refusal on as the route's own", async () => {
    const id = await acceptedChange();
    // The freeze lands while the merge waits its turn: the route saw it open.
    env.MERGE_QUEUE = {
      idFromName: () => "do-id",
      get: () => ({
        merge: async () => {
          await freeze(bearer(ADMIN_TOKEN), { frozen: true, reason: "Late" });
          return frozenMergeOutcome(env.DB, logger, project.id);
        },
      }),
    } as unknown as Env["MERGE_QUEUE"];
    const res = await merge(id);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "MERGE_FROZEN", reason: "Late", frozenBy: "admin" });
  });
});

describe("a merge already landing when the freeze is written (SI-300)", () => {
  /** A promise and the function that settles it. */
  function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  async function pending(promise: Promise<unknown>): Promise<boolean> {
    let done = false;
    void promise.then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    return !done;
  }

  /** A change recorded as merged now, as a merge in flight would record it. */
  function markMerged(id: string, title: string | null): void {
    raw
      .prepare(
        "INSERT INTO changes (id, project, project_id, workspace, status, merged_at, title) VALUES (?, ?, ?, ?, 'merged', ?, ?)",
      )
      .run(id, project.id, project.id, "feature", new Date().toISOString(), title);
  }

  it("answers that merges have settled when nothing was landing", async () => {
    const res = await freeze(bearer(ADMIN_TOKEN), { frozen: true, reason: "Cutover" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      frozen: true,
      reason: "Cutover",
      settled: true,
      landedWhileFreezing: [],
    });
    expect(res.body.message).toBe(
      "Merges are frozen: any merge that was already landing has finished, and no new merge can start. None merged while the freeze was being set.",
    );
  });

  it("waits for a squash merge that is pushing, names it, and stops every merge after it", async () => {
    const id = await acceptedChange();
    const push = deferred<{ success: true; data: string }>();
    vi.mocked(mergeWorkspaceIntoProject).mockImplementationOnce(() => push.promise);

    const merging = merge(id, bearer(ADMIN_TOKEN), "?strategy=squash");
    await vi.waitFor(() => expect(mergeWorkspaceIntoProject).toHaveBeenCalledTimes(1));

    // The freeze is written while that push runs, and waits for it.
    const freezing = freeze(bearer(ADMIN_TOKEN), { frozen: true, reason: "Cutover" });
    expect(await pending(freezing)).toBe(true);
    expect((await api<FreezeBody>("GET", FREEZE_PATH, bearer(ADMIN_TOKEN))).body.frozen).toBe(true);

    push.resolve({ success: true, data: "squash-commit" });
    const merged = await merging;
    expect(merged.status).toBe(200);
    expect(merged.body.merged).toBe(true);

    const frozen = await freezing;
    expect(frozen.status).toBe(200);
    expect(frozen.body.settled).toBe(true);
    expect(frozen.body.landedWhileFreezing?.map((change) => change.changeId)).toEqual([id]);
    expect(frozen.body.message).toContain(
      `1 change merged while the freeze was being set, and is on main: ${id}.`,
    );

    // No merge can start now: the next one stops at its lease.
    expect(await repo.beginLanding(project.id)).toMatchObject({ code: "MERGE_FROZEN" });
  });

  it("keeps a squash merge's lease when it pushed but was not recorded, and ends it when the push fails", async () => {
    const id = await acceptedChange();

    // The push fails: nothing moved, so the lease ends.
    vi.mocked(mergeWorkspaceIntoProject).mockResolvedValueOnce({
      success: false,
      error: Object.assign(new Error("push rejected"), { code: "PUSH_FAILED" }),
      // biome-ignore lint/suspicious/noExplicitAny: minimal error stub
    } as any);
    expect((await merge(id, bearer(ADMIN_TOKEN), "?strategy=squash")).status).toBe(400);
    expect(await repo.settleMerges(0)).toEqual({ settled: true, pending: 0 });

    // The push lands, then the status write fails: main moved, but the change
    // is not recorded, so the lease stays until its TTL and a freeze meanwhile
    // answers settled: false.
    const db = env.DB;
    env.DB = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.startsWith("UPDATE changes SET status = 'merged'")) {
              throw new Error("D1 unavailable");
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    vi.mocked(mergeWorkspaceIntoProject).mockResolvedValueOnce({
      success: true,
      data: "squash-commit",
    });
    const failed = await merge(id, bearer(ADMIN_TOKEN), "?strategy=squash");
    env.DB = db;
    expect(failed.status).toBe(400);
    expect(failed.body.error).toBe("D1 unavailable");
    expect(await repo.settleMerges(0)).toEqual({ settled: false, pending: 1 });
  });

  it("stops a squash merge at its lease when the freeze lands after the route's own check", async () => {
    const id = await acceptedChange();
    // The project's write token is minted just before the lease is taken.
    vi.mocked(freshRepoToken).mockImplementation(async (_artifacts, remote, access) => {
      if (remote === PROJECT_REMOTE && access === "write") {
        await freeze(bearer(ADMIN_TOKEN), { frozen: true, reason: "Late" });
      }
      return { success: true, data: "tok" };
    });
    const res = await merge(id, bearer(ADMIN_TOKEN), "?strategy=squash");
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "MERGE_FROZEN", reason: "Late", frozenBy: "admin" });
    expect(mergeWorkspaceIntoProject).not.toHaveBeenCalled();
  });

  it("keeps the freeze and says it could not confirm when the barrier fails", async () => {
    env.REPO_DO = {
      idFromName: (name: string) => name,
      get: () => ({
        settleMerges: async () => {
          throw new Error("RepoDO unreachable");
        },
      }),
    } as unknown as Env["REPO_DO"];
    const res = await freeze(bearer(ADMIN_TOKEN), { frozen: true, reason: "Cutover" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ frozen: true, settled: false, landedWhileFreezing: [] });
    expect(res.body.message).toContain(
      "could not confirm that a merge already landing has finished",
    );
    expect(res.body.message).toContain("Read main now, wait a minute, and read it again");
    expect((await api<FreezeBody>("GET", FREEZE_PATH, bearer(ADMIN_TOKEN))).body.frozen).toBe(true);
    expect(audits("project.merge_frozen")).toHaveLength(1);
    expect(audits("project.merge_unfrozen")).toEqual([]);
  });

  it("answers not settled when merges are still landing at the barrier's limit", async () => {
    env.REPO_DO = {
      idFromName: (name: string) => name,
      get: () => ({ settleMerges: async () => ({ settled: false, pending: 2 }) }),
    } as unknown as Env["REPO_DO"];
    const res = await freeze(bearer(ADMIN_TOKEN), { frozen: true });
    expect(res.body).toMatchObject({ frozen: true, settled: false });
  });

  it("stops waiting on a barrier that never answers, and the freeze stands", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stuck = {
        ...env,
        REPO_DO: {
          idFromName: (name: string) => name,
          get: () => ({ settleMerges: () => new Promise(() => {}) }),
        },
      } as unknown as Env;
      const settling = settleAfterFreeze(stuck, logger, project.id, new Date().toISOString());
      await vi.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS);
      expect(await settling).toMatchObject({ settled: false, landedWhileFreezing: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("names every change that merged while freezing, and says when it could not read them", async () => {
    env.REPO_DO = {
      idFromName: (name: string) => name,
      get: () => ({
        settleMerges: async () => {
          markMerged("chg_late_1", "First");
          markMerged("chg_late_2", null);
          return { settled: true, pending: 0 };
        },
      }),
    } as unknown as Env["REPO_DO"];
    const two = await freeze(bearer(ADMIN_TOKEN), { frozen: true });
    expect(two.body.landedWhileFreezing).toEqual([
      { changeId: "chg_late_1", title: "First" },
      { changeId: "chg_late_2", title: null },
    ]);
    expect(two.body.landedTruncated).toBe(false);
    expect(two.body.message).toContain(
      "2 changes merged while the freeze was being set, and are on main: chg_late_1, chg_late_2.",
    );

    env.REPO_DO = {
      idFromName: (name: string) => name,
      get: () => ({
        settleMerges: async () => {
          raw.exec("ALTER TABLE changes RENAME TO changes_elsewhere");
          return { settled: true, pending: 0 };
        },
      }),
    } as unknown as Env["REPO_DO"];
    const unread = await freeze(bearer(ADMIN_TOKEN), { frozen: true });
    expect(unread.status).toBe(200);
    expect(unread.body).toMatchObject({ settled: true, landedWhileFreezing: null });
    expect(unread.body.message).toContain("could not read which changes merged");
  });

  it("names the first 20 merged changes and says when more merged", async () => {
    const ids = Array.from({ length: 21 }, (_, i) => `chg_many_${String(i).padStart(2, "0")}`);
    env.REPO_DO = {
      idFromName: (name: string) => name,
      get: () => ({
        settleMerges: async () => {
          for (const id of ids) markMerged(id, null);
          return { settled: true, pending: 0 };
        },
      }),
    } as unknown as Env["REPO_DO"];
    const many = await freeze(bearer(ADMIN_TOKEN), { frozen: true });
    expect(many.status).toBe(200);
    expect(many.body.landedTruncated).toBe(true);
    expect(many.body.landedWhileFreezing?.map((change) => change.changeId)).toEqual(
      ids.slice(0, 20),
    );
    expect(many.body.message).toContain(
      "More than 20 changes merged while the freeze was being set, and are on main. The first 20:",
    );
    expect(many.body.message).not.toContain("chg_many_20");
  });

  it("names exactly 20 merged changes without saying more merged", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `chg_twenty_${String(i).padStart(2, "0")}`);
    env.REPO_DO = {
      idFromName: (name: string) => name,
      get: () => ({
        settleMerges: async () => {
          for (const id of ids) markMerged(id, null);
          return { settled: true, pending: 0 };
        },
      }),
    } as unknown as Env["REPO_DO"];
    const twenty = await freeze(bearer(ADMIN_TOKEN), { frozen: true });
    expect(twenty.body.landedTruncated).toBe(false);
    expect(twenty.body.landedWhileFreezing).toHaveLength(20);
    expect(twenty.body.message).toContain("20 changes merged while the freeze was being set");
  });

  it("tells the settings page whether merges settled", async () => {
    const admin = await sessionCookie("usr_admin");
    const post = async () => {
      const res = await worker.fetch(
        new Request(`${ORIGIN}${FREEZE_PATH}`, {
          method: "POST",
          headers: {
            Cookie: admin,
            Origin: ORIGIN,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: "frozen=true",
          redirect: "manual",
        }),
        env,
      );
      return res.headers.get("Location");
    };
    const settingsPage = async (location: string | null) => {
      const res = await worker.fetch(
        new Request(`${ORIGIN}${location}`, { headers: { Cookie: admin, Accept: "text/html" } }),
        env,
      );
      return res.text();
    };

    env.REPO_DO = {
      idFromName: (name: string) => name,
      get: () => ({
        settleMerges: async () => {
          markMerged("chg_late", "Late");
          return { settled: true, pending: 0 };
        },
      }),
    } as unknown as Env["REPO_DO"];
    const landed = await post();
    expect(landed).toBe("/@acme/app/settings?merges=frozen-landed#merge-freeze");
    expect(await settingsPage(landed)).toContain("Changes merged while the freeze was being set");

    // No RepoDO to wait on: nothing can say a merge in flight has finished.
    env.REPO_DO = undefined as unknown as Env["REPO_DO"];
    const unsettled = await post();
    expect(unsettled).toBe("/@acme/app/settings?merges=frozen-unsettled#merge-freeze");
    expect(await settingsPage(unsettled)).toContain(
      "could not confirm that a merge already landing has finished",
    );
  });
});

describe("pages", () => {
  async function page(path: string, cookie: string): Promise<string> {
    const res = await worker.fetch(
      new Request(`${ORIGIN}${path}`, { headers: { Cookie: cookie, Accept: "text/html" } }),
      env,
    );
    expect(res.status).toBe(200);
    return res.text();
  }

  it("says on the change page who froze merges and when, in place of Merge", async () => {
    const id = await acceptedChange();
    const cookie = await sessionCookie("usr_writer");
    expect(await page(`/changes/${id}`, cookie)).toContain(`action="/api/changes/${id}/merge"`);

    await freeze(bearer(ADMIN_TOKEN), { frozen: true, reason: "<b>Cutover</b>" });
    const html = await page(`/changes/${id}`, cookie);
    expect(html).not.toContain(`action="/api/changes/${id}/merge"`);
    expect(html).toContain("Merges are frozen on this project");
    expect(html).toContain("@admin froze merges");
    expect(html).toContain('href="/@acme/app/settings#merge-freeze"');
    // The admin's words are text, never markup.
    expect(html).toContain("Reason: &lt;b&gt;Cutover&lt;/b&gt;");
    expect(html).not.toContain("<b>Cutover</b>");
  });

  it("gives admins a card to freeze and lift from settings, and writers none", async () => {
    const admin = await sessionCookie("usr_admin");
    const writer = await sessionCookie("usr_writer");
    expect(await page("/@acme/app/settings", writer)).not.toContain('id="merge-freeze"');

    const openCard = await page("/@acme/app/settings", admin);
    expect(openCard).toContain(`action="${FREEZE_PATH}"`);
    expect(openCard).toContain("Freeze merges");

    const post = (body: string) =>
      worker.fetch(
        new Request(`${ORIGIN}${FREEZE_PATH}`, {
          method: "POST",
          headers: {
            Cookie: admin,
            Origin: ORIGIN,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body,
          redirect: "manual",
        }),
        env,
      );
    const frozen = await post("frozen=true&reason=Cutover");
    expect(frozen.status).toBe(302);
    expect(frozen.headers.get("Location")).toBe("/@acme/app/settings?merges=frozen#merge-freeze");
    const frozenCard = await page("/@acme/app/settings?merges=frozen", admin);
    expect(frozenCard).toContain("Merges are frozen. Nothing merges into this project");
    expect(frozenCard).toContain("Lift the freeze");
    expect(frozenCard).toContain("Cutover");

    const tooLong = await post(`frozen=true&reason=${"x".repeat(MERGE_FREEZE_REASON_MAX + 1)}`);
    expect(tooLong.headers.get("Location")).toBe(
      "/@acme/app/settings?merges=too-long#merge-freeze",
    );

    const lifted = await post("frozen=false");
    expect(lifted.headers.get("Location")).toBe("/@acme/app/settings?merges=lifted#merge-freeze");
    expect(audits("project.merge_frozen")).toHaveLength(1);
    expect(audits("project.merge_unfrozen")).toHaveLength(1);
  });
});
