/**
 * Removing people from an org and changing roles keeps the owner and at least
 * one admin, removal takes the person off the org's teams, and only members of
 * the org can be put on its teams. Runs the org routes against SQLite.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { authMiddleware } from "../src/middleware/auth";
import { orgsRouter } from "../src/routes/orgs";
import { getOrgAccessLevel, getOrgMemberRole } from "../src/storage/orgs";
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

// olive owns the org, ada is a second admin, max a plain member, otto outside.
const USERS = ["olive", "ada", "max", "otto"] as const;
type Who = (typeof USERS)[number];
const tokenOf = (who: Who) => `stratum_user_${who}_token`;

let raw: ReturnType<typeof makeSqliteD1>["raw"];
let env: Env;
let app: Hono<{ Bindings: Env }>;
let orgId: string;

async function call(who: Who, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${tokenOf(who)}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
  );
}

async function roleOf(userId: string): Promise<string | null> {
  const role = await getOrgMemberRole(env.DB, logger, orgId, userId);
  if (!role.success) throw role.error;
  return role.data;
}

async function makeTeam(permissions: "read" | "write"): Promise<string> {
  const res = await call("olive", "POST", "/api/orgs/acme/teams", {
    name: "Eng",
    slug: "eng",
    permissions,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { team: { id: string } }).team.id;
}

function countRows(sql: string, ...params: string[]): number {
  return (raw.prepare(sql).get(...params) as { n: number }).n;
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
  const res = await call("olive", "POST", "/api/orgs", { name: "Acme", slug: "acme" });
  expect(res.status).toBe(201);
  orgId = ((await res.json()) as { org: { id: string } }).org.id;
  expect(
    (await call("olive", "POST", "/api/orgs/acme/members", { userId: "usr_ada", role: "admin" }))
      .status,
  ).toBe(200);
  expect(
    (await call("olive", "POST", "/api/orgs/acme/members", { userId: "usr_max" })).status,
  ).toBe(200);
});

describe("the org's owner", () => {
  it("can't be removed by another admin, and keeps their access", async () => {
    const res = await call("ada", "DELETE", "/api/orgs/acme/members/usr_olive");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "OWNER_CANNOT_BE_REMOVED" });
    expect(await roleOf("usr_olive")).toBe("admin");
    expect(await getOrgAccessLevel(env.DB, logger, orgId, "usr_olive")).toBe("admin");
    // Nothing about it was audited as a removal.
    expect(
      countRows("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'org.member.removed'"),
    ).toBe(0);
  });

  it("can't be removed by username either", async () => {
    const res = await call("ada", "DELETE", "/api/orgs/acme/members/by-username/olive");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "OWNER_CANNOT_BE_REMOVED" });
    expect(await roleOf("usr_olive")).toBe("admin");
  });

  it("still can't leave", async () => {
    const res = await call("olive", "DELETE", "/api/orgs/acme/members/usr_olive");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "OWNER_CANNOT_LEAVE" });
    expect(await roleOf("usr_olive")).toBe("admin");
  });

  it("is a 403 for a plain member, who learns nothing about ownership", async () => {
    const res = await call("max", "DELETE", "/api/orgs/acme/members/usr_olive");
    expect(res.status).toBe(403);
    expect(await roleOf("usr_olive")).toBe("admin");
  });

  it("can't be made a member by another admin, through PATCH or POST /members", async () => {
    const patch = await call("ada", "PATCH", "/api/orgs/acme/members/usr_olive", {
      role: "member",
    });
    expect(patch.status).toBe(409);
    expect(await patch.json()).toMatchObject({ code: "OWNER_CANNOT_BE_DEMOTED" });

    const post = await call("ada", "POST", "/api/orgs/acme/members", {
      userId: "usr_olive",
      role: "member",
    });
    expect(post.status).toBe(409);
    expect(await post.json()).toMatchObject({ code: "OWNER_CANNOT_BE_DEMOTED" });
    expect(await roleOf("usr_olive")).toBe("admin");
  });

  it("may make themselves a member while another admin remains, and be made an admin again", async () => {
    const down = await call("olive", "PATCH", "/api/orgs/acme/members/usr_olive", {
      role: "member",
    });
    expect(down.status).toBe(200);
    expect(await roleOf("usr_olive")).toBe("member");

    // Still can't be removed while a member.
    const removed = await call("ada", "DELETE", "/api/orgs/acme/members/usr_olive");
    expect(removed.status).toBe(409);
    expect(await removed.json()).toMatchObject({ code: "OWNER_CANNOT_BE_REMOVED" });

    const up = await call("ada", "PATCH", "/api/orgs/acme/members/usr_olive", { role: "admin" });
    expect(up.status).toBe(200);
    expect(await roleOf("usr_olive")).toBe("admin");
  });
});

describe("the org's last admin", () => {
  beforeEach(async () => {
    // Make ada the only admin: the owner steps down to member.
    expect(
      (await call("olive", "PATCH", "/api/orgs/acme/members/usr_olive", { role: "member" })).status,
    ).toBe(200);
  });

  it("can't leave", async () => {
    const res = await call("ada", "DELETE", "/api/orgs/acme/members/usr_ada");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "LAST_ORG_ADMIN" });
    expect(await roleOf("usr_ada")).toBe("admin");
  });

  it("keeps their unused invites when the removal is refused", async () => {
    raw
      .prepare(
        `INSERT INTO org_invites (id, org_id, email, role, invited_by, created_at, expires_at)
         VALUES ('inv_1', ?, 'new@example.com', 'member', 'usr_ada', '2026-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z')`,
      )
      .run(orgId);
    expect((await call("ada", "DELETE", "/api/orgs/acme/members/usr_ada")).status).toBe(409);
    expect(
      countRows(
        "SELECT COUNT(*) AS n FROM org_invites WHERE id = 'inv_1' AND withdrawn_at IS NULL",
      ),
    ).toBe(1);
    expect(
      countRows("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'org_invite.withdrawn'"),
    ).toBe(0);
  });
});

describe("with two admins", () => {
  it("one admin may remove the other, then can't leave", async () => {
    expect((await call("olive", "DELETE", "/api/orgs/acme/members/usr_ada")).status).toBe(200);
    expect(await roleOf("usr_ada")).toBeNull();
    // olive is now the only admin, and the owner too.
    const res = await call("olive", "DELETE", "/api/orgs/acme/members/usr_olive");
    expect(res.status).toBe(409);
  });

  it("an admin may leave while another admin remains", async () => {
    expect((await call("ada", "DELETE", "/api/orgs/acme/members/usr_ada")).status).toBe(200);
    expect(await roleOf("usr_ada")).toBeNull();
  });

  it("a member may still leave", async () => {
    expect((await call("max", "DELETE", "/api/orgs/acme/members/usr_max")).status).toBe(200);
    expect(await roleOf("usr_max")).toBeNull();
  });
});

describe("team places on removal", () => {
  it("go with the membership, so a re-added member gets only member access", async () => {
    const teamId = await makeTeam("write");
    expect(
      (await call("olive", "POST", `/api/orgs/acme/teams/${teamId}/members`, { userId: "usr_max" }))
        .status,
    ).toBe(200);
    expect(await getOrgAccessLevel(env.DB, logger, orgId, "usr_max")).toBe("write");

    expect((await call("ada", "DELETE", "/api/orgs/acme/members/usr_max")).status).toBe(200);
    const left = await listTeamMembers(env.DB, logger, teamId);
    expect(left.success && left.data).toEqual([]);
    expect(await getOrgAccessLevel(env.DB, logger, orgId, "usr_max")).toBe("none");

    expect(
      (await call("ada", "POST", "/api/orgs/acme/members", { userId: "usr_max" })).status,
    ).toBe(200);
    expect(await getOrgAccessLevel(env.DB, logger, orgId, "usr_max")).toBe("read");
  });

  it("are left alone when the removal is refused", async () => {
    const teamId = await makeTeam("write");
    await call("olive", "POST", `/api/orgs/acme/teams/${teamId}/members`, { userId: "usr_olive" });
    expect((await call("ada", "DELETE", "/api/orgs/acme/members/usr_olive")).status).toBe(409);
    const members = await listTeamMembers(env.DB, logger, teamId);
    expect(members.success && members.data).toEqual(["usr_olive"]);
  });

  it("on another org's teams are untouched", async () => {
    const other = await call("max", "POST", "/api/orgs", { name: "Other", slug: "other" });
    expect(other.status).toBe(201);
    const team = await call("max", "POST", "/api/orgs/other/teams", {
      name: "Ops",
      slug: "ops",
      permissions: "write",
    });
    const otherTeam = ((await team.json()) as { team: { id: string } }).team.id;
    expect(
      (
        await call("max", "POST", `/api/orgs/other/teams/${otherTeam}/members`, {
          userId: "usr_max",
        })
      ).status,
    ).toBe(200);

    expect((await call("ada", "DELETE", "/api/orgs/acme/members/usr_max")).status).toBe(200);
    const members = await listTeamMembers(env.DB, logger, otherTeam);
    expect(members.success && members.data).toEqual(["usr_max"]);
  });

  it("left over from before are ignored by access checks", async () => {
    const teamId = await makeTeam("write");
    // A team row with no org membership behind it, as an older removal left.
    raw
      .prepare("INSERT INTO team_members (team_id, user_id, added_at) VALUES (?, 'usr_otto', ?)")
      .run(teamId, "2026-01-01T00:00:00.000Z");
    expect(await getOrgAccessLevel(env.DB, logger, orgId, "usr_otto")).toBe("none");

    // Joining the org doesn't bring the old team place back.
    expect(
      (await call("olive", "POST", "/api/orgs/acme/members", { userId: "usr_otto" })).status,
    ).toBe(200);
    expect(await getOrgAccessLevel(env.DB, logger, orgId, "usr_otto")).toBe("read");
    const members = await listTeamMembers(env.DB, logger, teamId);
    expect(members.success && members.data).toEqual([]);
  });

  it("of a current member are kept when they are added again or change role", async () => {
    const teamId = await makeTeam("write");
    await call("olive", "POST", `/api/orgs/acme/teams/${teamId}/members`, { userId: "usr_max" });
    expect(
      (await call("olive", "POST", "/api/orgs/acme/members", { userId: "usr_max" })).status,
    ).toBe(200);
    const members = await listTeamMembers(env.DB, logger, teamId);
    expect(members.success && members.data).toEqual(["usr_max"]);
    expect(await getOrgAccessLevel(env.DB, logger, orgId, "usr_max")).toBe("write");
  });
});

describe("POST /api/orgs/:slug/teams/:id/members", () => {
  it("refuses someone outside the org, the same as an unknown id", async () => {
    const teamId = await makeTeam("write");
    const outsider = await call("olive", "POST", `/api/orgs/acme/teams/${teamId}/members`, {
      userId: "usr_otto",
    });
    expect(outsider.status).toBe(400);
    const outsiderBody = await outsider.json();
    expect(outsiderBody).toMatchObject({ code: "NOT_ORG_MEMBER" });

    const unknown = await call("olive", "POST", `/api/orgs/acme/teams/${teamId}/members`, {
      userId: "usr_nobody",
    });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual(outsiderBody);

    const members = await listTeamMembers(env.DB, logger, teamId);
    expect(members.success && members.data).toEqual([]);
    expect(
      countRows("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'team.member.added'"),
    ).toBe(0);
  });

  it("adds a member of the org", async () => {
    const teamId = await makeTeam("write");
    const res = await call("olive", "POST", `/api/orgs/acme/teams/${teamId}/members`, {
      userId: "usr_max",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ added: true, userId: "usr_max" });
    const members = await listTeamMembers(env.DB, logger, teamId);
    expect(members.success && members.data).toEqual(["usr_max"]);
    // Adding again is still fine.
    expect(
      (await call("olive", "POST", `/api/orgs/acme/teams/${teamId}/members`, { userId: "usr_max" }))
        .status,
    ).toBe(200);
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

  it("shows another admin no role control for the owner, and refuses the form", async () => {
    const ada = await session("usr_ada");
    const html = await (await page("GET", "/orgs/acme/members", ada)).text();
    expect(html).not.toContain('action="/orgs/acme/members/usr_olive/role"');
    expect(html).toContain('action="/orgs/acme/members/usr_max/role"');

    const res = await page("POST", "/orgs/acme/members/usr_olive/role", ada, { role: "member" });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("Only the organization&#39;s owner");
    expect(await roleOf("usr_olive")).toBe("admin");
  });

  it("shows the owner their own role control", async () => {
    const olive = await session("usr_olive");
    const html = await (await page("GET", "/orgs/acme/members", olive)).text();
    expect(html).toContain('action="/orgs/acme/members/usr_olive/role"');
  });
});
