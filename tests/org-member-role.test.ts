/**
 * Changing an org member's role between member and admin (SI-247), through
 * the API and the org's members page, never leaving the org with no admin.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { authMiddleware } from "../src/middleware/auth";
import { orgsRouter } from "../src/routes/orgs";
import { createAgent } from "../src/storage/agents";
import { getOrgMemberRole } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import { listTeamMembers } from "../src/storage/teams";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ component: "Test" });
const ORIGIN = "https://stratum.test";
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const USERS = ["alice", "bob", "carol"] as const;
type Who = (typeof USERS)[number];
const tokenOf = (who: Who) => `stratum_user_${who}_token`;

let raw: ReturnType<typeof makeSqliteD1>["raw"];
let env: Env;
let app: Hono<{ Bindings: Env }>;
let orgId: string;

function call(who: Who, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${tokenOf(who)}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return Promise.resolve(
    app.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    ),
  );
}

async function roleOf(userId: string): Promise<string | null> {
  const role = await getOrgMemberRole(env.DB, logger, orgId, userId);
  if (!role.success) throw role.error;
  return role.data;
}

function roleAudits(): Array<{ actor_id: string; detail: string }> {
  return raw
    .prepare(
      "SELECT actor_id, detail FROM audit_log WHERE action = 'org.member.role_changed' ORDER BY rowid",
    )
    .all() as Array<{ actor_id: string; detail: string }>;
}

beforeEach(async () => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  env = { ARTIFACTS: {} as Env["ARTIFACTS"], STATE: makeFakeKV(), DB: sqlite.db };
  for (const who of USERS) {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(`usr_${who}`, `${who}@example.com`, who, await hashToken(tokenOf(who)));
  }
  app = new Hono<{ Bindings: Env }>();
  app.use("*", authMiddleware);
  app.route("/api/orgs", orgsRouter);
  const res = await call("alice", "POST", "/api/orgs", { name: "Acme", slug: "acme" });
  expect(res.status).toBe(201);
  orgId = ((await res.json()) as { org: { id: string } }).org.id;
  for (const who of ["bob", "carol"] as const) {
    expect(
      (await call("alice", "POST", "/api/orgs/acme/members", { userId: `usr_${who}` })).status,
    ).toBe(200);
  }
});

describe("PATCH /api/orgs/:slug/members/:uid", () => {
  it("lets an admin promote a member and demote another admin, auditing old and new role", async () => {
    const up = await call("alice", "PATCH", "/api/orgs/acme/members/usr_bob", { role: "admin" });
    expect(up.status).toBe(200);
    expect(await up.json()).toMatchObject({ userId: "usr_bob", role: "admin", changed: true });
    expect(await roleOf("usr_bob")).toBe("admin");

    const down = await call("alice", "PATCH", "/api/orgs/acme/members/usr_bob", { role: "member" });
    expect(down.status).toBe(200);
    expect(await roleOf("usr_bob")).toBe("member");

    const audits = roleAudits();
    expect(audits.map((a) => JSON.parse(a.detail))).toEqual([
      { userId: "usr_bob", role: "admin", previousRole: "member" },
      { userId: "usr_bob", role: "member", previousRole: "admin" },
    ]);
    expect(audits.every((a) => a.actor_id === "usr_alice")).toBe(true);
  });

  it("refuses to demote the last admin, even themselves, and lets them once another admin exists", async () => {
    const res = await call("alice", "PATCH", "/api/orgs/acme/members/usr_alice", {
      role: "member",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "LAST_ORG_ADMIN" });
    expect(await roleOf("usr_alice")).toBe("admin");

    await call("alice", "PATCH", "/api/orgs/acme/members/usr_bob", { role: "admin" });
    expect(
      (await call("alice", "PATCH", "/api/orgs/acme/members/usr_alice", { role: "member" })).status,
    ).toBe(200);
    expect(await roleOf("usr_alice")).toBe("member");
    // Bob is now the only admin.
    expect(
      (await call("bob", "PATCH", "/api/orgs/acme/members/usr_bob", { role: "member" })).status,
    ).toBe(409);
  });

  it("closes the same hole in POST /members: it can't demote the last admin either", async () => {
    const res = await call("alice", "POST", "/api/orgs/acme/members", {
      userId: "usr_alice",
      role: "member",
    });
    expect(res.status).toBe(409);
    expect(await roleOf("usr_alice")).toBe("admin");
  });

  it("doesn't let a plain member change roles", async () => {
    const res = await call("bob", "PATCH", "/api/orgs/acme/members/usr_bob", { role: "admin" });
    expect(res.status).toBe(403);
    expect(await roleOf("usr_bob")).toBe("member");
  });

  it("refuses an agent credential", async () => {
    const agent = await createAgent(env.DB, "usr_alice", "bot", logger);
    if (!agent.success) throw agent.error;
    const res = await app.fetch(
      new Request("http://localhost/api/orgs/acme/members/usr_bob", {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${agent.data.plaintext}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ role: "admin" }),
      }),
      env,
    );
    expect(res.status).toBe(401);
    expect(await roleOf("usr_bob")).toBe("member");
  });

  it("answers 404 for someone not in the org and 400 for a role it doesn't know", async () => {
    expect(
      (await call("alice", "PATCH", "/api/orgs/acme/members/usr_nobody", { role: "admin" })).status,
    ).toBe(404);
    expect(
      (await call("alice", "PATCH", "/api/orgs/acme/members/usr_bob", { role: "owner" })).status,
    ).toBe(400);
  });

  it("leaves team memberships as they were", async () => {
    const team = await call("alice", "POST", "/api/orgs/acme/teams", {
      name: "Eng",
      slug: "eng",
      permissions: "write",
    });
    const teamId = ((await team.json()) as { team: { id: string } }).team.id;
    await call("alice", "POST", `/api/orgs/acme/teams/${teamId}/members`, { userId: "usr_bob" });
    await call("alice", "PATCH", "/api/orgs/acme/members/usr_bob", { role: "admin" });
    await call("alice", "PATCH", "/api/orgs/acme/members/usr_bob", { role: "member" });
    const members = await listTeamMembers(env.DB, logger, teamId);
    expect(members.success && members.data).toEqual(["usr_bob"]);
  });
});

describe("the org's members page", () => {
  async function session(userId: string): Promise<string> {
    const s = await createSession(env.DB, userId, logger, true, {});
    if (!s.success) throw s.error;
    return `stratum_session=${s.data.id}`;
  }

  function page(method: string, path: string, cookie: string, form?: Record<string, string>) {
    const headers = new Headers({ Accept: "text/html", Cookie: cookie });
    if (method === "POST") {
      headers.set("Origin", ORIGIN);
      headers.set("Content-Type", "application/x-www-form-urlencoded");
    }
    return worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        ...(form !== undefined ? { body: new URLSearchParams(form).toString() } : {}),
        redirect: "manual",
      }),
      env,
      ctx,
    );
  }

  it("lists members with a role control for an admin, and is a 404 for a plain member", async () => {
    const admin = await session("usr_alice");
    const res = await page("GET", "/orgs/acme/members", admin);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Members of Acme");
    expect(html).toContain('action="/orgs/acme/members/usr_bob/role"');
    // The last admin's row has no control.
    expect(html).not.toContain('action="/orgs/acme/members/usr_alice/role"');
    expect(html).toContain("Admin (last admin)");

    const member = await session("usr_bob");
    expect((await page("GET", "/orgs/acme/members", member)).status).toBe(404);
    expect(
      (await page("POST", "/orgs/acme/members/usr_bob/role", member, { role: "admin" })).status,
    ).toBe(404);
    expect(await roleOf("usr_bob")).toBe("member");
  });

  it("changes a role from the form, says so, and audits it", async () => {
    const admin = await session("usr_alice");
    const res = await page("POST", "/orgs/acme/members/usr_bob/role", admin, { role: "admin" });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/orgs/acme/members?changed=bob&role=admin");
    expect(await roleOf("usr_bob")).toBe("admin");
    expect(roleAudits()).toHaveLength(1);
    const after = await (
      await page("GET", "/orgs/acme/members?changed=bob&role=admin", admin)
    ).text();
    expect(after).toContain("@bob is now an admin.");
    // A crafted link that doesn't match a member's role shows nothing.
    const crafted = await (
      await page("GET", "/orgs/acme/members?changed=carol&role=admin", admin)
    ).text();
    expect(crafted).not.toContain("is now");
  });

  it("refuses demoting the last admin from the form with the reason", async () => {
    const admin = await session("usr_alice");
    const res = await page("POST", "/orgs/acme/members/usr_alice/role", admin, { role: "member" });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("Make someone else an admin first.");
    expect(await roleOf("usr_alice")).toBe("admin");
  });
});
