/**
 * An org admin manages the org's teams on its members page (SI-281): create a
 * team, add and remove members, delete it, each audited like the team API.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { authMiddleware } from "../src/middleware/auth";
import { teamSlugFromName } from "../src/routes/org-invites-page";
import { orgsRouter } from "../src/routes/orgs";
import { createAgent } from "../src/storage/agents";
import { getOrgAccessLevel } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import { listTeamMembers, listTeams } from "../src/storage/teams";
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
let orgId: string;

function api(who: Who, method: string, path: string, body?: unknown): Promise<Response> {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", authMiddleware);
  app.route("/api/orgs", orgsRouter);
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

async function session(userId: string): Promise<string> {
  const s = await createSession(env.DB, userId, logger, true, {});
  if (!s.success) throw s.error;
  return `stratum_session=${s.data.id}`;
}

function page(
  method: string,
  path: string,
  auth: { cookie?: string; bearer?: string },
  form?: Record<string, string>,
  origin: string | null = ORIGIN,
) {
  const headers = new Headers({ Accept: "text/html" });
  if (auth.cookie) headers.set("Cookie", auth.cookie);
  if (auth.bearer) headers.set("Authorization", `Bearer ${auth.bearer}`);
  if (method === "POST") {
    if (origin !== null) headers.set("Origin", origin);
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

function audits(action: string): Array<{ actor_id: string; subject: string; detail: string }> {
  return raw
    .prepare("SELECT actor_id, subject, detail FROM audit_log WHERE action = ? ORDER BY rowid")
    .all(action) as Array<{ actor_id: string; subject: string; detail: string }>;
}

async function teamsOf(): Promise<Array<{ id: string; name: string; permissions: string }>> {
  const teams = await listTeams(env.DB, logger, orgId);
  if (!teams.success) throw teams.error;
  return teams.data;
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
  const res = await api("alice", "POST", "/api/orgs", { name: "Acme", slug: "acme" });
  expect(res.status).toBe(201);
  orgId = ((await res.json()) as { org: { id: string } }).org.id;
  for (const who of ["bob", "carol"] as const) {
    expect(
      (await api("alice", "POST", "/api/orgs/acme/members", { userId: `usr_${who}` })).status,
    ).toBe(200);
  }
});

describe("teams on the org's members page (SI-281)", () => {
  it("says what Member means on the members and invites pages", async () => {
    const admin = { cookie: await session("usr_alice") };
    const members = await (await page("GET", "/orgs/acme/members", admin)).text();
    expect(members).toContain("A Member can read every project.");
    expect(members).toContain("No teams yet.");
    const invites = await (await page("GET", "/orgs/acme/invites", admin)).text();
    expect(invites).toContain("A Member can read every project.");
  });

  it("lets an admin create a team, add and remove a member and delete it, each audited", async () => {
    const admin = { cookie: await session("usr_alice") };
    const created = await page("POST", "/orgs/acme/teams", admin, {
      name: "Platform Engineers",
      permissions: "write",
    });
    expect(created.status).toBe(303);
    const [team] = await teamsOf();
    expect(team).toMatchObject({ name: "Platform Engineers", permissions: "write" });
    if (!team) throw new Error("no team");
    expect(created.headers.get("Location")).toBe(
      `/orgs/acme/members?team_did=created&team=${team.id}#teams`,
    );
    const shown = await (
      await page("GET", `/orgs/acme/members?team_did=created&team=${team.id}`, admin)
    ).text();
    expect(shown).toContain("Team Platform Engineers created.");
    expect(
      audits("team.created").map((a) => [a.actor_id, a.subject, JSON.parse(a.detail)]),
    ).toEqual([["usr_alice", team.id, { slug: "platform-engineers", permissions: "write" }]]);

    // Bob is a plain member: read only until the team gives him write.
    expect(await getOrgAccessLevel(env.DB, logger, orgId, "usr_bob")).toBe("read");
    const added = await page("POST", `/orgs/acme/teams/${team.id}/members`, admin, {
      userId: "usr_bob",
    });
    expect(added.status).toBe(303);
    expect(added.headers.get("Location")).toBe(
      `/orgs/acme/members?team_did=added&team=${team.id}&user=bob#teams`,
    );
    const members = await listTeamMembers(env.DB, logger, team.id);
    expect(members.success && members.data).toEqual(["usr_bob"]);
    expect(await getOrgAccessLevel(env.DB, logger, orgId, "usr_bob")).toBe("write");
    const listed = await (
      await page("GET", `/orgs/acme/members?team_did=added&team=${team.id}&user=bob`, admin)
    ).text();
    expect(listed).toContain("@bob is now in Platform Engineers.");
    expect(listed).toContain(`action="/orgs/acme/teams/${team.id}/members/usr_bob/remove"`);

    const removed = await page(
      "POST",
      `/orgs/acme/teams/${team.id}/members/usr_bob/remove`,
      admin,
      {},
    );
    expect(removed.status).toBe(303);
    expect(await getOrgAccessLevel(env.DB, logger, orgId, "usr_bob")).toBe("read");

    const deleted = await page("POST", `/orgs/acme/teams/${team.id}/delete`, admin, {});
    expect(deleted.status).toBe(303);
    expect(deleted.headers.get("Location")).toBe(
      `/orgs/acme/members?team_did=deleted&team=${team.id}#teams`,
    );
    expect(await teamsOf()).toEqual([]);
    expect(
      await (
        await page("GET", `/orgs/acme/members?team_did=deleted&team=${team.id}`, admin)
      ).text(),
    ).toContain("Team deleted.");

    const detail = (action: string) => audits(action).map((a) => JSON.parse(a.detail));
    expect(detail("team.member.added")).toEqual([
      { userId: "usr_bob", teamId: team.id, teamSlug: "platform-engineers" },
    ]);
    expect(detail("team.member.removed")).toEqual([
      { userId: "usr_bob", teamId: team.id, teamSlug: "platform-engineers" },
    ]);
    expect(detail("team.deleted")).toEqual([{ slug: "platform-engineers" }]);
  });

  it("refuses a second team with the same name, and a name with no letters", async () => {
    const admin = { cookie: await session("usr_alice") };
    await page("POST", "/orgs/acme/teams", admin, { name: "Eng", permissions: "write" });
    const again = await page("POST", "/orgs/acme/teams", admin, {
      name: "eng",
      permissions: "read",
    });
    expect(again.status).toBe(409);
    expect(await again.text()).toContain("Acme already has a team called eng.");
    const blank = await page("POST", "/orgs/acme/teams", admin, {
      name: "!!",
      permissions: "read",
    });
    expect(blank.status).toBe(400);
    const badPermission = await page("POST", "/orgs/acme/teams", admin, {
      name: "Ops",
      permissions: "owner",
    });
    expect(badPermission.status).toBe(400);
    expect((await teamsOf()).map((t) => t.name)).toEqual(["Eng"]);
  });

  it("adds only people in the org to a team, and only to this org's teams", async () => {
    const admin = { cookie: await session("usr_alice") };
    await page("POST", "/orgs/acme/teams", admin, { name: "Eng", permissions: "write" });
    const [team] = await teamsOf();
    if (!team) throw new Error("no team");
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run("usr_dave", "dave@example.com", "dave", "hash-dave");
    const outsider = await page("POST", `/orgs/acme/teams/${team.id}/members`, admin, {
      userId: "usr_dave",
    });
    expect(outsider.status).toBe(404);
    const members = await listTeamMembers(env.DB, logger, team.id);
    expect(members.success && members.data).toEqual([]);

    // Another org's team can't be touched from this org's page.
    await api("bob", "POST", "/api/orgs", { name: "Other", slug: "other" });
    const other = await api("bob", "POST", "/api/orgs/other/teams", {
      name: "Theirs",
      slug: "theirs",
      permissions: "write",
    });
    const theirs = ((await other.json()) as { team: { id: string } }).team.id;
    expect((await page("POST", `/orgs/acme/teams/${theirs}/delete`, admin, {})).status).toBe(404);
    expect(
      (await page("POST", `/orgs/acme/teams/${theirs}/members`, admin, { userId: "usr_carol" }))
        .status,
    ).toBe(404);
  });

  it("is a 404 for a plain member, with no team controls", async () => {
    const admin = { cookie: await session("usr_alice") };
    await page("POST", "/orgs/acme/teams", admin, { name: "Eng", permissions: "write" });
    const [team] = await teamsOf();
    if (!team) throw new Error("no team");
    const member = { cookie: await session("usr_bob") };
    const res = await page("GET", "/orgs/acme/members", member);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("/teams");
    expect(
      (await page("POST", "/orgs/acme/teams", member, { name: "Mine", permissions: "admin" }))
        .status,
    ).toBe(404);
    expect(
      (await page("POST", `/orgs/acme/teams/${team.id}/members`, member, { userId: "usr_bob" }))
        .status,
    ).toBe(404);
    expect((await page("POST", `/orgs/acme/teams/${team.id}/delete`, member, {})).status).toBe(404);
    expect((await teamsOf()).map((t) => t.name)).toEqual(["Eng"]);
  });

  it("refuses a form from another site", async () => {
    const admin = { cookie: await session("usr_alice") };
    const res = await page(
      "POST",
      "/orgs/acme/teams",
      admin,
      { name: "Eng", permissions: "write" },
      "https://evil.example",
    );
    expect(res.status).toBe(403);
    expect(await teamsOf()).toEqual([]);
  });

  it("refuses an agent credential and a user token: the page is for a browser session", async () => {
    const agent = await createAgent(env.DB, "usr_alice", "bot", logger);
    if (!agent.success) throw agent.error;
    expect(
      (
        await page(
          "POST",
          "/orgs/acme/teams",
          { bearer: agent.data.plaintext },
          {
            name: "Eng",
            permissions: "write",
          },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await page(
          "POST",
          "/orgs/acme/teams",
          { bearer: tokenOf("alice") },
          {
            name: "Eng",
            permissions: "write",
          },
        )
      ).status,
    ).toBe(404);
    expect(await teamsOf()).toEqual([]);
  });

  it("only shows a notice the org's teams back up", async () => {
    const admin = { cookie: await session("usr_alice") };
    await page("POST", "/orgs/acme/teams", admin, { name: "Eng", permissions: "write" });
    const [team] = await teamsOf();
    if (!team) throw new Error("no team");
    const html = await (
      await page("GET", `/orgs/acme/members?team_did=added&team=${team.id}&user=carol`, admin)
    ).text();
    expect(html).not.toContain("is now in");
    const forged = await (
      await page("GET", "/orgs/acme/members?team_did=created&team=team_nope", admin)
    ).text();
    expect(forged).not.toContain("created.");
    // "Deleted" only for a team that was deleted, not one that still exists or never did.
    for (const id of [team.id, "team_nope", ""]) {
      const html = await (
        await page("GET", `/orgs/acme/members?team_did=deleted&team=${id}`, admin)
      ).text();
      expect(html, id).not.toContain("Team deleted.");
    }
  });
});

describe("teamSlugFromName", () => {
  it("makes a slug from a team's name", () => {
    expect(teamSlugFromName("Platform Engineers")).toBe("platform-engineers");
    expect(teamSlugFromName("  Ünïcödé — Team!  ")).toBe("unicode-team");
    expect(teamSlugFromName("!!")).toBe("");
  });
});
