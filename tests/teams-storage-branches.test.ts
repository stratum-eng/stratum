/**
 * Teams (SI-420): every branch of src/storage/teams.ts against a real SQLite
 * D1, and the membership rules that teams feed but do not decide themselves:
 *
 * - what a team grants is decided in `getOrgAccess` (src/storage/orgs.ts),
 *   which starts from the org's member list, so a team can only ever raise an
 *   org member's access inside that team's own org;
 * - which team an org admin may change is decided in the team routes
 *   (src/routes/orgs.ts), which refuse a team of another org with a 404;
 * - whether a read-only member may write is decided in `canWriteProject`
 *   (src/utils/authz.ts).
 */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { orgsRouter } from "../src/routes/orgs";
import { addOrgMember, createOrg, getOrgAccess } from "../src/storage/orgs";
import {
  addTeamMember,
  createTeam,
  deleteTeam,
  getTeam,
  listOrgTeamMembers,
  listTeamMembers,
  listTeams,
  removeTeamMember,
  type Team,
} from "../src/storage/teams";
import type { Env, ProjectEntry } from "../src/types";
import { canWriteProject, readOnlyMemberRefusal, UNBOUND } from "../src/utils/authz";
import type { Logger } from "../src/utils/logger";
import { makeThrowingD1 } from "./helpers/failing-d1";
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

const USERS = ["usr_olive", "usr_ada", "usr_dev", "usr_rita", "usr_out", "usr_bea"] as const;

afterEach(() => {
  vi.clearAllMocks();
});

/**
 * `acme`: olive owns it, ada is an admin, dev and rita are members. `beta`:
 * owned by olive too, bea a member. `usr_out` belongs to neither.
 */
async function seed(db: D1Database, raw: Raw): Promise<{ acme: string; beta: string }> {
  for (const id of USERS) {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(id, `${id.slice(4)}@example.com`, id.slice(4), `hash-${id}`);
  }
  const acme = await createOrg(db, logger, "usr_olive", "Acme", "acme");
  const beta = await createOrg(db, logger, "usr_olive", "Beta", "beta");
  if (!acme.success || !beta.success) throw new Error("org setup");
  await addOrgMember(db, logger, acme.data.id, "usr_olive", "admin");
  await addOrgMember(db, logger, acme.data.id, "usr_ada", "admin");
  await addOrgMember(db, logger, acme.data.id, "usr_dev", "member");
  await addOrgMember(db, logger, acme.data.id, "usr_rita", "member");
  await addOrgMember(db, logger, beta.data.id, "usr_olive", "admin");
  await addOrgMember(db, logger, beta.data.id, "usr_bea", "member");
  return { acme: acme.data.id, beta: beta.data.id };
}

async function team(
  db: D1Database,
  orgId: string,
  slug: string,
  permissions?: Team["permissions"],
): Promise<Team> {
  const made = await createTeam(db, logger, orgId, slug, slug, permissions);
  if (!made.success) throw made.error;
  return made.data;
}

describe("team storage", () => {
  let db: D1Database;
  let raw: Raw;
  let acme: string;
  let beta: string;

  beforeEach(async () => {
    ({ db, raw } = makeSqliteD1());
    ({ acme, beta } = await seed(db, raw));
  });

  it("creates a read-only team unless told otherwise, and reads it back", async () => {
    const readers = await team(db, acme, "readers");
    expect(readers).toMatchObject({ orgId: acme, slug: "readers", permissions: "read" });
    expect(readers.id).toMatch(/^team/);
    expect(await getTeam(db, logger, readers.id)).toEqual({ success: true, data: readers });
  });

  it("answers not found for a team that does not exist", async () => {
    const missing = await getTeam(db, logger, "team_missing");
    expect(missing.success).toBe(false);
    if (!missing.success) expect(missing.error.statusCode).toBe(404);
  });

  it("refuses a second team with the same slug in one org, but not across orgs", async () => {
    await team(db, acme, "eng", "write");
    const dup = await createTeam(db, logger, acme, "Eng again", "eng");
    expect(dup.success).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("Failed to create team", expect.any(Error), {
      orgId: acme,
      name: "Eng again",
      slug: "eng",
    });
    expect((await createTeam(db, logger, beta, "Eng", "eng")).success).toBe(true);
  });

  it("lists only the org's own teams", async () => {
    await team(db, acme, "eng", "write");
    await team(db, acme, "ops", "admin");
    await team(db, beta, "beta-eng");
    const listed = await listTeams(db, logger, acme);
    expect(listed.success && listed.data.map((t) => t.slug).sort()).toEqual(["eng", "ops"]);
    expect(await listTeams(db, logger, "org_none")).toEqual({ success: true, data: [] });
  });

  it("adds a member once however often it is asked, and removes them", async () => {
    const eng = await team(db, acme, "eng", "write");
    expect(await addTeamMember(db, logger, eng.id, "usr_dev")).toEqual({
      success: true,
      data: undefined,
    });
    expect((await addTeamMember(db, logger, eng.id, "usr_dev")).success).toBe(true);
    expect(await listTeamMembers(db, logger, eng.id)).toEqual({
      success: true,
      data: ["usr_dev"],
    });
    expect((await removeTeamMember(db, logger, eng.id, "usr_dev")).success).toBe(true);
    expect(await listTeamMembers(db, logger, eng.id)).toEqual({ success: true, data: [] });
  });

  it("removing the last member leaves an empty team; removing a non-member is a no-op", async () => {
    // A team has no maintainer role of its own: org admins manage every team,
    // and the org's last admin is guarded at the org level (see
    // tests/org-member-role.test.ts).
    const eng = await team(db, acme, "eng", "write");
    await addTeamMember(db, logger, eng.id, "usr_dev");
    expect((await removeTeamMember(db, logger, eng.id, "usr_dev")).success).toBe(true);
    expect((await removeTeamMember(db, logger, eng.id, "usr_rita")).success).toBe(true);
    expect((await getTeam(db, logger, eng.id)).success).toBe(true);
    expect(await listTeamMembers(db, logger, eng.id)).toEqual({ success: true, data: [] });
  });

  it("deletes a team with its memberships, leaving other teams alone", async () => {
    const eng = await team(db, acme, "eng", "write");
    const ops = await team(db, acme, "ops");
    await addTeamMember(db, logger, eng.id, "usr_dev");
    await addTeamMember(db, logger, ops.id, "usr_dev");
    expect(await deleteTeam(db, logger, eng.id)).toEqual({ success: true, data: undefined });
    expect((await getTeam(db, logger, eng.id)).success).toBe(false);
    expect(
      raw.prepare("SELECT COUNT(*) AS n FROM team_members WHERE team_id = ?").get(eng.id),
    ).toEqual({ n: 0 });
    expect(await listTeamMembers(db, logger, ops.id)).toEqual({
      success: true,
      data: ["usr_dev"],
    });
  });

  it("lists every team's members of one org in one read, and no other org's", async () => {
    const eng = await team(db, acme, "eng", "write");
    const ops = await team(db, acme, "ops");
    await team(db, acme, "empty");
    const betaEng = await team(db, beta, "beta-eng");
    await addTeamMember(db, logger, eng.id, "usr_dev");
    await addTeamMember(db, logger, eng.id, "usr_rita");
    await addTeamMember(db, logger, ops.id, "usr_dev");
    await addTeamMember(db, logger, betaEng.id, "usr_bea");
    const listed = await listOrgTeamMembers(db, logger, acme);
    expect(listed.success).toBe(true);
    if (!listed.success) return;
    // The same members, team by team, as asking each team on its own; a team
    // with nobody on it has no entry.
    expect([...listed.data.keys()].sort()).toEqual([eng.id, ops.id].sort());
    for (const id of [eng.id, ops.id]) {
      const one = await listTeamMembers(db, logger, id);
      expect(one.success && [...one.data].sort()).toEqual([...(listed.data.get(id) ?? [])].sort());
    }
    expect(await listOrgTeamMembers(db, logger, "org_none")).toEqual({
      success: true,
      data: new Map(),
    });
  });

  describe("when the database fails", () => {
    for (const [label, thrown] of [
      ["an Error", new Error("D1_ERROR: boom")],
      ["a non-Error value", "boom"],
    ] as const) {
      it(`returns an error, never data, on ${label}`, async () => {
        const broken = makeThrowingD1(thrown);
        const results = [
          await createTeam(broken, logger, acme, "x", "x"),
          await listTeams(broken, logger, acme),
          await addTeamMember(broken, logger, "team_1", "usr_dev"),
          await removeTeamMember(broken, logger, "team_1", "usr_dev"),
          await listTeamMembers(broken, logger, "team_1"),
          await listOrgTeamMembers(broken, logger, acme),
          await deleteTeam(broken, logger, "team_1"),
        ];
        for (const result of results) {
          expect(result.success).toBe(false);
          if (!result.success) {
            expect(result.error).toBeInstanceOf(Error);
            expect(result.error.message).toBe(thrown instanceof Error ? thrown.message : "boom");
          }
        }
        // A failed team lookup fails closed as "not found".
        const lookup = await getTeam(broken, logger, "team_1");
        expect(lookup.success).toBe(false);
        if (!lookup.success) expect(lookup.error.statusCode).toBe(404);
        expect(vi.mocked(logger.error).mock.calls.at(-1)?.[1]).toBe(
          thrown instanceof Error ? thrown : undefined,
        );
      });
    }
  });
});

describe("what a team grants (getOrgAccess, canWriteProject)", () => {
  let db: D1Database;
  let raw: Raw;
  let acme: string;
  let beta: string;

  beforeEach(async () => {
    ({ db, raw } = makeSqliteD1());
    ({ acme, beta } = await seed(db, raw));
  });

  function orgProject(orgId: string): ProjectEntry {
    return {
      id: "p1",
      name: "p",
      slug: "p",
      namespace: "@acme",
      ownerId: orgId,
      ownerType: "org",
      remote: "",
      createdAt: "",
      visibility: "private",
    } as ProjectEntry;
  }

  it("gives a member of a read-only team read, and refuses them a write", async () => {
    const readers = await team(db, acme, "readers", "read");
    await addTeamMember(db, logger, readers.id, "usr_dev");
    expect((await getOrgAccess(db, logger, acme, "usr_dev")).level).toBe("read");
    expect(await canWriteProject(db, orgProject(acme), UNBOUND, "usr_dev")).toBe(false);
    // The refusal says how to get write access, rather than a bare denial.
    const refusal = await readOnlyMemberRefusal(db, orgProject(acme), UNBOUND, "usr_dev");
    expect(refusal?.status).toBe(403);
    expect(await refusal?.json()).toMatchObject({ code: "PROJECT_READ_ONLY" });
  });

  it("gives write to a write or admin team's member, and the highest of several teams", async () => {
    const readers = await team(db, acme, "readers", "read");
    const writers = await team(db, acme, "writers", "write");
    const admins = await team(db, acme, "admins", "admin");
    await addTeamMember(db, logger, readers.id, "usr_dev");
    await addTeamMember(db, logger, writers.id, "usr_dev");
    await addTeamMember(db, logger, admins.id, "usr_rita");
    expect((await getOrgAccess(db, logger, acme, "usr_dev")).level).toBe("write");
    expect(await canWriteProject(db, orgProject(acme), UNBOUND, "usr_dev")).toBe(true);
    // An "admin" team still grants write only: org admin is an org role.
    expect((await getOrgAccess(db, logger, acme, "usr_rita")).level).toBe("write");
  });

  it("grants nothing to someone on a team who is not a member of the org", async () => {
    const writers = await team(db, acme, "writers", "admin");
    await addTeamMember(db, logger, writers.id, "usr_out");
    expect((await getOrgAccess(db, logger, acme, "usr_out")).level).toBe("none");
    expect(await canWriteProject(db, orgProject(acme), UNBOUND, "usr_out")).toBe(false);
    expect(await readOnlyMemberRefusal(db, orgProject(acme), UNBOUND, "usr_out")).toBeNull();
  });

  it("never lets a team of another org raise access in this one", async () => {
    // bea is a plain beta member on beta's write team. dev, a plain acme
    // member, is put on that beta team too: it must not count in acme.
    const betaWriters = await team(db, beta, "writers", "write");
    await addTeamMember(db, logger, betaWriters.id, "usr_bea");
    await addTeamMember(db, logger, betaWriters.id, "usr_dev");
    expect((await getOrgAccess(db, logger, beta, "usr_bea")).level).toBe("write");
    expect((await getOrgAccess(db, logger, acme, "usr_dev")).level).toBe("read");
    expect(await canWriteProject(db, orgProject(acme), UNBOUND, "usr_dev")).toBe(false);
    expect((await getOrgAccess(db, logger, acme, "usr_bea")).level).toBe("none");
  });

  it("drops a team's write the moment the member leaves the team", async () => {
    const writers = await team(db, acme, "writers", "write");
    await addTeamMember(db, logger, writers.id, "usr_dev");
    expect(await canWriteProject(db, orgProject(acme), UNBOUND, "usr_dev")).toBe(true);
    await removeTeamMember(db, logger, writers.id, "usr_dev");
    expect(await canWriteProject(db, orgProject(acme), UNBOUND, "usr_dev")).toBe(false);
  });
});

describe("team routes (which team an admin may change)", () => {
  let db: D1Database;
  let raw: Raw;
  let acme: string;
  let beta: string;
  let app: Hono<{ Bindings: Env }>;

  beforeEach(async () => {
    ({ db, raw } = makeSqliteD1());
    ({ acme, beta } = await seed(db, raw));
    app = new Hono<{ Bindings: Env }>();
    // Stands in for authMiddleware: the caller is whoever the header names.
    app.use("*", async (c, next) => {
      const as = c.req.header("X-Test-User");
      if (as) c.set("userId", as);
      await next();
    });
    app.route("/api/orgs", orgsRouter);
  });

  function call(as: string, method: string, path: string, json?: unknown): Promise<Response> {
    const headers = new Headers({ "X-Test-User": as });
    if (json !== undefined) headers.set("Content-Type", "application/json");
    return Promise.resolve(
      app.fetch(
        new Request(`https://stratum.test/api/orgs${path}`, {
          method,
          headers,
          ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
        }),
        { DB: db } as unknown as Env,
      ),
    );
  }

  it("refuses an acme admin any change to a beta team through acme's routes", async () => {
    const betaTeam = await team(db, beta, "writers", "write");
    await addTeamMember(db, logger, betaTeam.id, "usr_bea");

    const add = await call("usr_ada", "POST", `/acme/teams/${betaTeam.id}/members`, {
      userId: "usr_ada",
    });
    expect(add.status).toBe(404);
    const remove = await call("usr_ada", "DELETE", `/acme/teams/${betaTeam.id}/members/usr_bea`);
    expect(remove.status).toBe(404);
    const del = await call("usr_ada", "DELETE", `/acme/teams/${betaTeam.id}`);
    expect(del.status).toBe(404);

    expect(await listTeamMembers(db, logger, betaTeam.id)).toEqual({
      success: true,
      data: ["usr_bea"],
    });
    expect((await getOrgAccess(db, logger, beta, "usr_ada")).level).toBe("none");
    expect(
      raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'team.%'").get(),
    ).toEqual({ n: 0 });
  });

  it("refuses anyone who is not an acme admin, even with acme's own team id", async () => {
    const acmeTeam = await team(db, acme, "writers", "write");
    // bea belongs to beta only, so acme is hidden (SI-433); dev is a plain
    // acme member, told they aren't an admin.
    for (const [as, status] of [
      ["usr_bea", 404],
      ["usr_dev", 403],
    ] as const) {
      const add = await call(as, "POST", `/acme/teams/${acmeTeam.id}/members`, {
        userId: as,
      });
      expect(add.status).toBe(status);
    }
    expect(await listTeamMembers(db, logger, acmeTeam.id)).toEqual({ success: true, data: [] });
  });

  it("answers 404 for a team id that does not exist", async () => {
    expect(
      (await call("usr_ada", "POST", "/acme/teams/team_nope/members", { userId: "usr_dev" }))
        .status,
    ).toBe(404);
    expect((await call("usr_ada", "DELETE", "/acme/teams/team_nope/members/usr_dev")).status).toBe(
      404,
    );
    expect((await call("usr_ada", "DELETE", "/acme/teams/team_nope")).status).toBe(404);
  });

  it("lets an admin remove a team's last member, leaving the team in place", async () => {
    const writers = await team(db, acme, "writers", "write");
    await addTeamMember(db, logger, writers.id, "usr_dev");
    const res = await call("usr_ada", "DELETE", `/acme/teams/${writers.id}/members/usr_dev`);
    expect(res.status).toBe(200);
    expect(await listTeamMembers(db, logger, writers.id)).toEqual({ success: true, data: [] });
    expect((await getTeam(db, logger, writers.id)).success).toBe(true);
    const project = { id: "p", ownerId: acme, ownerType: "org", visibility: "private" };
    expect(await canWriteProject(db, project as ProjectEntry, UNBOUND, "usr_dev")).toBe(false);
  });

  it("an admin putting a non-member on a team still gives them no access to the org", async () => {
    const writers = await team(db, acme, "writers", "write");
    await call("usr_ada", "POST", `/acme/teams/${writers.id}/members`, { userId: "usr_out" });
    expect((await getOrgAccess(db, logger, acme, "usr_out")).level).toBe("none");
    // Nor can they list the org's teams.
    expect((await call("usr_out", "GET", "/acme/teams")).status).toBe(404);
  });
});
