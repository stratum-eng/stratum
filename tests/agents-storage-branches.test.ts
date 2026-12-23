/**
 * Agents (SI-420): every branch of src/storage/agents.ts against a real SQLite
 * D1, and the agent rules decided outside storage:
 *
 * - an agent of a deactivated (or deleting) owner is refused in
 *   `authMiddleware` (src/middleware/auth.ts), which looks the owner up after
 *   `getAgentByToken` resolves the token;
 * - an agent reaches an org project only through its owner's membership of
 *   the org that owns the project NOW, decided in `canReadProject` /
 *   `canWriteProject` (src/utils/authz.ts), so moving a project to another org
 *   takes it out of the agent's reach;
 * - revoking (deleting) an agent, or an agent whose only credential is an
 *   OAuth grant, leaves no token that authenticates.
 */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authMiddleware } from "../src/middleware/auth";
import {
  createAgent,
  createGrantAgent,
  deleteAgent,
  getAgent,
  getAgentByToken,
  listAgents,
} from "../src/storage/agents";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { disableUser } from "../src/storage/users";
import type { Env, ProjectEntry } from "../src/types";
import { canReadProject, canWriteProject, UNBOUND } from "../src/utils/authz";
import { hashToken } from "../src/utils/crypto";
import { AppError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { makeThrowingD1 } from "./helpers/failing-d1";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

const OWNER = "usr_olive";
const OTHER = "usr_ola";

afterEach(() => {
  vi.clearAllMocks();
});

async function seedUsers(raw: Raw): Promise<void> {
  for (const id of [OWNER, OTHER, "usr_bea"]) {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(id, `${id.slice(4)}@example.com`, id.slice(4), `hash-${id}`);
  }
}

describe("agent storage", () => {
  let db: D1Database;
  let raw: Raw;

  beforeEach(async () => {
    ({ db, raw } = makeSqliteD1());
    await seedUsers(raw);
  });

  it("returns the token once and stores only its hash, with how it was minted", async () => {
    const made = await createAgent(db, OWNER, "ci-bot", logger, "gpt-6", "Runs CI", "ph_1", {
      secondFactor: "passkey",
    });
    expect(made.success).toBe(true);
    if (!made.success) return;
    const { agent, plaintext } = made.data;
    expect(plaintext.startsWith("stratum_agent_")).toBe(true);
    expect(agent).toMatchObject({
      ownerId: OWNER,
      name: "ci-bot",
      model: "gpt-6",
      description: "Runs CI",
      promptHash: "ph_1",
      tokenHash: await hashToken(plaintext),
    });
    const row = raw
      .prepare("SELECT token_hash, minted_second_factor FROM agents WHERE id = ?")
      .get(agent.id) as { token_hash: string; minted_second_factor: string };
    expect(row.token_hash).not.toContain(plaintext);
    expect(row.minted_second_factor).toBe("passkey");

    const read = await getAgent(db, agent.id, logger);
    expect(read.success && read.data).toMatchObject({
      id: agent.id,
      model: "gpt-6",
      description: "Runs CI",
      promptHash: "ph_1",
      credential: "token",
    });
  });

  it("leaves unset details off the agent rather than null", async () => {
    const made = await createAgent(db, OWNER, "bare", logger);
    if (!made.success) throw made.error;
    expect(made.data.agent).not.toHaveProperty("model");
    const read = await getAgent(db, made.data.agent.id, logger);
    expect(read.success).toBe(true);
    if (!read.success) return;
    expect(read.data).not.toHaveProperty("model");
    expect(read.data).not.toHaveProperty("description");
    expect(read.data).not.toHaveProperty("promptHash");
  });

  it("resolves a live token to its agent with the agent's policy", async () => {
    const made = await createAgent(db, OWNER, "bot", logger);
    if (!made.success) throw made.error;
    const byToken = await getAgentByToken(db, made.data.plaintext, logger);
    expect(byToken.success).toBe(true);
    if (!byToken.success) return;
    expect(byToken.data.id).toBe(made.data.agent.id);
    expect(byToken.data.policy).toEqual({ factors: {}, unmetOrgs: [] });
  });

  it("names the owner's orgs whose second-factor policy the agent's minting falls short of", async () => {
    const org = await createOrg(db, logger, "usr_bea", "Strict", "strict");
    if (!org.success) throw org.error;
    raw.prepare("UPDATE orgs SET require_second_factor = 1 WHERE id = ?").run(org.data.id);
    await addOrgMember(db, logger, org.data.id, OWNER, "member");
    const plain = await createAgent(db, OWNER, "plain", logger);
    const strong = await createAgent(db, OWNER, "strong", logger, undefined, undefined, undefined, {
      secondFactor: "passkey",
    });
    if (!plain.success || !strong.success) throw new Error("agent setup");
    const weak = await getAgentByToken(db, plain.data.plaintext, logger);
    expect(weak.success && weak.data.policy?.unmetOrgs.map((o) => o.slug)).toEqual(["strict"]);
    const ok = await getAgentByToken(db, strong.data.plaintext, logger);
    expect(ok.success && ok.data.policy?.unmetOrgs).toEqual([]);
  });

  it("refuses a token it never issued", async () => {
    const res = await getAgentByToken(db, "stratum_agent_not_a_real_token", logger);
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.statusCode).toBe(404);
  });

  it("refuses a revoked (deleted) agent's token, and cannot delete it twice", async () => {
    const made = await createAgent(db, OWNER, "bot", logger);
    if (!made.success) throw made.error;
    expect(await deleteAgent(db, made.data.agent.id, logger)).toEqual({
      success: true,
      data: undefined,
    });
    const after = await getAgentByToken(db, made.data.plaintext, logger);
    expect(after.success).toBe(false);
    const again = await deleteAgent(db, made.data.agent.id, logger);
    expect(again.success).toBe(false);
    if (!again.success) expect(again.error.statusCode).toBe(404);
    const missing = await getAgent(db, made.data.agent.id, logger);
    expect(missing.success).toBe(false);
    if (!missing.success) expect(missing.error.statusCode).toBe(404);
  });

  it("never authenticates a grant-only agent by token, even one whose hash matches", async () => {
    const grant = await createGrantAgent(db, OWNER, "mcp-client", logger);
    expect(grant.success).toBe(true);
    if (!grant.success) return;
    expect(grant.data.credential).toBe("oauth_grant");
    const read = await getAgent(db, grant.data.id, logger);
    expect(read.success && read.data.credential).toBe("oauth_grant");
    // Nobody can know its token; simulate one that somehow matched.
    raw
      .prepare("UPDATE agents SET token_hash = ? WHERE id = ?")
      .run(await hashToken("stratum_agent_leaked"), grant.data.id);
    const res = await getAgentByToken(db, "stratum_agent_leaked", logger);
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.statusCode).toBe(404);
    expect(logger.warn).toHaveBeenCalledWith("Refused an agent token for a grant-only agent", {
      agentId: grant.data.id,
    });
  });

  it("lists only the owner's agents", async () => {
    await createAgent(db, OWNER, "a", logger);
    await createGrantAgent(db, OWNER, "b", logger);
    await createAgent(db, OTHER, "c", logger);
    const listed = await listAgents(db, OWNER, logger);
    expect(listed.success && listed.data.map((a) => a.name).sort()).toEqual(["a", "b"]);
    expect(await listAgents(db, "usr_nobody", logger)).toEqual({ success: true, data: [] });
  });

  it("reads a row from a pre-067 database (no credential column) as a token agent", async () => {
    const legacyRow = {
      id: "agt_old",
      name: "old",
      owner_id: OWNER,
      model: null,
      description: null,
      prompt_hash: null,
      token_hash: "h",
      created_at: "2026-01-01",
    };
    const stmt = { bind: () => stmt, first: async () => legacyRow };
    const legacy = { prepare: () => stmt } as unknown as D1Database;
    const read = await getAgent(legacy, "agt_old", logger);
    expect(read.success).toBe(true);
    if (read.success) expect(read.data).not.toHaveProperty("credential");
  });

  describe("when the database fails", () => {
    const appError = new AppError("quota", "D1_QUOTA", 503);
    for (const [label, thrown, message] of [
      ["an Error", new Error("D1_ERROR: boom"), "D1_ERROR: boom"],
      ["a non-Error value", "boom", undefined],
      ["an AppError", appError, "quota"],
    ] as const) {
      it(`returns an error, never an agent, on ${label}`, async () => {
        const broken = makeThrowingD1(thrown);
        const results = [
          ["Failed to create agent", await createAgent(broken, OWNER, "x", logger)],
          ["Failed to create agent", await createGrantAgent(broken, OWNER, "x", logger)],
          ["Failed to get agent", await getAgent(broken, "agt_1", logger)],
          ["Failed to get agent by token", await getAgentByToken(broken, "t", logger)],
          ["Failed to list agents", await listAgents(broken, OWNER, logger)],
          ["Failed to delete agent", await deleteAgent(broken, "agt_1", logger)],
        ] as const;
        for (const [fallback, result] of results) {
          expect(result.success).toBe(false);
          if (result.success) continue;
          if (thrown instanceof AppError) {
            // Passed through as-is, status and all.
            expect(result.error).toBe(appError);
          } else {
            expect(result.error.code).toBe("DATABASE_ERROR");
            expect(result.error.statusCode).toBe(500);
            expect(result.error.message).toBe(message ?? fallback);
          }
        }
        expect(logger.error).toHaveBeenCalledTimes(results.length);
      });
    }
  });
});

describe("agent rules decided outside storage", () => {
  let db: D1Database;
  let raw: Raw;
  let env: Env;
  let app: Hono<{ Bindings: Env }>;

  beforeEach(async () => {
    ({ db, raw } = makeSqliteD1());
    await seedUsers(raw);
    env = { DB: db, STATE: makeFakeKV() } as unknown as Env;
    app = new Hono<{ Bindings: Env }>();
    app.use("*", authMiddleware);
    app.get("/whoami", (c) =>
      c.json({ agentId: c.get("agentId") ?? null, owner: c.get("agentOwnerId") ?? null }),
    );
  });

  function whoami(token: string): Promise<Response> {
    return Promise.resolve(
      app.fetch(
        new Request("https://stratum.test/whoami", {
          headers: { Authorization: `Bearer ${token}` },
        }),
        env,
      ),
    );
  }

  async function mint(ownerId = OWNER): Promise<{ id: string; plaintext: string }> {
    const made = await createAgent(db, ownerId, "bot", logger);
    if (!made.success) throw made.error;
    return { id: made.data.agent.id, plaintext: made.data.plaintext };
  }

  it("authenticates a live agent token as the agent, acting for its owner", async () => {
    const agent = await mint();
    const res = await whoami(agent.plaintext);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ agentId: agent.id, owner: OWNER });
  });

  it("refuses the agent of a deactivated owner, and audits why", async () => {
    const agent = await mint();
    expect((await disableUser(db, OWNER, logger)).success).toBe(true);
    const res = await whoami(agent.plaintext);
    expect(res.status).toBe(401);
    const failure = raw
      .prepare("SELECT actor_id, detail FROM audit_log WHERE action = 'auth.failed'")
      .get() as { actor_id: string; detail: string };
    expect(failure.actor_id).toBe(agent.id);
    expect(JSON.parse(failure.detail)).toMatchObject({
      method: "agent_token",
      reason: "owner-disabled",
    });
  });

  it("refuses the agent of an owner whose account is being deleted", async () => {
    const agent = await mint();
    raw.prepare("UPDATE users SET deleting_at = ? WHERE id = ?").run("2026-12-01", OWNER);
    expect((await whoami(agent.plaintext)).status).toBe(401);
  });

  it("refuses a revoked agent's token and a grant-only agent's leaked one", async () => {
    const agent = await mint();
    await deleteAgent(db, agent.id, logger);
    expect((await whoami(agent.plaintext)).status).toBe(401);

    const grant = await createGrantAgent(db, OWNER, "mcp", logger);
    if (!grant.success) throw grant.error;
    raw
      .prepare("UPDATE agents SET token_hash = ? WHERE id = ?")
      .run(await hashToken("stratum_agent_leaked"), grant.data.id);
    expect((await whoami("stratum_agent_leaked")).status).toBe(401);
  });

  it("loses an org project once the project moves to an org its owner is not in", async () => {
    const acme = await createOrg(db, logger, OWNER, "Acme", "acme");
    const beta = await createOrg(db, logger, "usr_bea", "Beta", "beta");
    if (!acme.success || !beta.success) throw new Error("org setup");
    await addOrgMember(db, logger, acme.data.id, OWNER, "admin");
    await addOrgMember(db, logger, beta.data.id, "usr_bea", "admin");
    const project = {
      id: "p1",
      name: "repo",
      slug: "repo",
      namespace: "@acme",
      ownerId: acme.data.id,
      ownerType: "org",
      remote: "",
      createdAt: "",
      visibility: "private",
    } as ProjectEntry;

    // The agent acts for its owner: no user id, only the agent's owner id.
    expect(await canReadProject(db, project, UNBOUND, undefined, OWNER)).toBe(true);
    expect(await canWriteProject(db, project, UNBOUND, undefined, OWNER)).toBe(true);

    const moved = { ...project, ownerId: beta.data.id, namespace: "@beta" };
    expect(await canReadProject(db, moved, UNBOUND, undefined, OWNER)).toBe(false);
    expect(await canWriteProject(db, moved, UNBOUND, undefined, OWNER)).toBe(false);
    // Beta's own members are unaffected.
    expect(await canWriteProject(db, moved, UNBOUND, "usr_bea")).toBe(true);
  });
});
