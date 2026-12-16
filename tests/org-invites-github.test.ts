import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkSignupAdmission,
  claimSignupAdmission,
  recordSignupAdmission,
} from "../src/beta/signup-access";
import {
  acceptOrgInvite,
  myOrgInvites,
  myRecentlyExpiredOrgInvites,
  orgInvitesRouter,
} from "../src/routes/org-invites";
import { isGithubLogin, resolveGithubLogin } from "../src/services/github-login";
import { addOrgMember, createOrg, getOrgMemberRole } from "../src/storage/orgs";
import { createSignupInvite, markSignupInviteAccepted } from "../src/storage/signup-invites";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

// Org invites by GitHub username (SI-250): matched on GitHub's numeric id only.

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

/** GitHub's users API as the test sees it: login (any case) to account. */
const GITHUB_USERS: Record<string, { id: number; login: string; type: string }> = {
  octocat: { id: 583231, login: "octocat", type: "User" },
  hubot: { id: 480938, login: "hubot", type: "User" },
  github: { id: 9919, login: "github", type: "Organization" },
};

const lookups: string[] = [];

function stubGithub(status?: number) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      lookups.push(url.toString());
      if (status !== undefined) return new Response("{}", { status });
      const login = decodeURIComponent(url.pathname.replace(/^\/users\//, "")).toLowerCase();
      const user = url.hostname === "api.github.com" ? GITHUB_USERS[login] : undefined;
      return user ? Response.json(user) : Response.json({ message: "Not Found" }, { status: 404 });
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  lookups.length = 0;
});

async function setup(overrides: Partial<Env> = {}) {
  const { db, raw } = makeSqliteD1();
  const sent: unknown[] = [];
  const env = {
    DB: db,
    STATE: makeFakeKV(),
    SIGNUP_MODE: "invite-only",
    EMAIL: { send: vi.fn(async (message: unknown) => void sent.push(message)) },
    EMAIL_FROM_ADDRESS: "noreply@stratum.test",
    APP_URL: "https://app.stratum.test",
    ...overrides,
  } as unknown as Env;
  for (const [id, username, email, githubId] of [
    ["usr_owner", "olive", "olive@acme.test", null],
    ["usr_admin", "ari", "ari@acme.test", null],
    // An existing account linked to octocat, with another email.
    ["usr_linked", "octo", "octo@elsewhere.test", "583231"],
  ] as const) {
    raw
      .prepare(
        "INSERT INTO users (id, email, username, token_hash, github_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, email, username, `hash-${id}`, githubId);
  }
  const org = await createOrg(db, logger, "usr_owner", "Acme", "acme");
  if (!org.success) throw org.error;
  await addOrgMember(db, logger, org.data.id, "usr_owner", "admin");
  await addOrgMember(db, logger, org.data.id, "usr_admin", "admin");
  const ownerInvite = await createSignupInvite(db, { email: "olive@acme.test" });
  await markSignupInviteAccepted(db, ownerInvite.id, "usr_owner");

  const app = new Hono<{ Bindings: Env }>();
  app.use("*", async (c, next) => {
    const as = c.req.header("X-Test-User");
    if (as) c.set("userId", as);
    await next();
  });
  app.route("/api/orgs", orgInvitesRouter);
  const call = (method: string, path: string, body?: unknown, as = "usr_admin") =>
    app.fetch(
      new Request(`https://stratum.test${path}`, {
        method,
        headers: { "Content-Type": "application/json", "X-Test-User": as },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    );
  return { env, raw, sent, call, orgId: org.data.id };
}

/** Sign up as the GitHub flow does: check, claim, create, record. */
async function githubSignUp(
  env: Env,
  raw: ReturnType<typeof makeSqliteD1>["raw"],
  identity: { email: string; githubLogin?: string; githubId?: string },
  userId: string,
) {
  const admission = await checkSignupAdmission(env, identity, undefined, logger);
  if (!admission.allowed) return { admitted: false as const, reason: admission.reason };
  const claim = await claimSignupAdmission(env, admission, logger);
  if (!claim.claimed) return { admitted: false as const, reason: claim.reason };
  raw
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .run(userId, identity.email, userId.replace("usr_", ""), `hash-${userId}`);
  await recordSignupAdmission(
    env,
    admission,
    {
      userId,
      email: identity.email,
      inviteCode: "",
      source: "github",
      githubId: identity.githubId,
    },
    logger,
  );
  return { admitted: true as const };
}

describe("org invites by GitHub username (SI-250)", () => {
  it("admits that GitHub account through the gate and adds it to the org", async () => {
    stubGithub();
    const { env, raw, sent, call, orgId } = await setup();
    const res = await call("POST", "/api/orgs/acme/invites", { github: "@OctoCat", role: "admin" });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      invite: { email: string | null; github: string; role: string; state: string };
      emailed: string;
    };
    expect(body.invite).toMatchObject({ email: null, github: "octocat", role: "admin" });
    // No email: the address isn't known.
    expect(body.emailed).toBe("none");
    expect(sent).toHaveLength(0);
    expect(lookups).toEqual(["https://api.github.com/users/OctoCat"]);
    const stored = raw.prepare("SELECT email, github_id, github_login FROM org_invites").get();
    expect(stored).toEqual({ email: null, github_id: "583231", github_login: "octocat" });

    const result = await githubSignUp(
      env,
      raw,
      { email: "any@mail.test", githubLogin: "octocat", githubId: "583231" },
      "usr_new",
    );
    expect(result).toEqual({ admitted: true });
    const role = await getOrgMemberRole(env.DB, logger, orgId, "usr_new");
    expect(role.success && role.data).toBe("admin");
  });

  it("refuses a different GitHub account, and an email sign-up", async () => {
    stubGithub();
    const { env, raw, call } = await setup();
    await call("POST", "/api/orgs/acme/invites", { github: "octocat" });
    expect(
      await githubSignUp(
        env,
        raw,
        { email: "hubot@mail.test", githubLogin: "hubot", githubId: "480938" },
        "usr_hubot",
      ),
    ).toMatchObject({ admitted: false, reason: "not_invited" });
    // The login alone is never enough: it is the id that matches.
    expect(
      await githubSignUp(
        env,
        raw,
        { email: "squatter@mail.test", githubLogin: "octocat", githubId: "999999" },
        "usr_squatter",
      ),
    ).toMatchObject({ admitted: false, reason: "not_invited" });
    expect(await githubSignUp(env, raw, { email: "octocat@mail.test" }, "usr_mail")).toMatchObject({
      admitted: false,
      reason: "not_invited",
    });
  });

  it("still matches an account renamed after the invite, by its id", async () => {
    stubGithub();
    const { env, raw, call } = await setup();
    await call("POST", "/api/orgs/acme/invites", { github: "octocat" });
    expect(
      await githubSignUp(
        env,
        raw,
        { email: "renamed@mail.test", githubLogin: "octo-renamed", githubId: "583231" },
        "usr_renamed",
      ),
    ).toEqual({ admitted: true });
  });

  it("counts email and GitHub invites toward the same cap", async () => {
    stubGithub();
    const { call } = await setup({ ORG_INVITE_LIMIT: "2" } as Partial<Env>);
    expect((await call("POST", "/api/orgs/acme/invites", { email: "a@acme.test" })).status).toBe(
      201,
    );
    expect((await call("POST", "/api/orgs/acme/invites", { github: "octocat" })).status).toBe(201);
    const third = await call("POST", "/api/orgs/acme/invites", { github: "hubot" });
    expect(third.status).toBe(429);
    const fourth = await call("POST", "/api/orgs/acme/invites", { email: "b@acme.test" });
    expect(fourth.status).toBe(429);
  });

  it("refuses a second open invite to the same GitHub account", async () => {
    stubGithub();
    const { call } = await setup();
    expect((await call("POST", "/api/orgs/acme/invites", { github: "octocat" })).status).toBe(201);
    const again = await call("POST", "/api/orgs/acme/invites", { github: "OCTOCAT" });
    expect(again.status).toBe(409);
  });

  it("asks for exactly one of email or github, and a real user account", async () => {
    stubGithub();
    const { call } = await setup();
    const both = await call("POST", "/api/orgs/acme/invites", {
      email: "a@acme.test",
      github: "octocat",
    });
    expect(both.status).toBe(400);
    expect((await call("POST", "/api/orgs/acme/invites", {})).status).toBe(400);
    expect((await call("POST", "/api/orgs/acme/invites", { github: "nobody-here" })).status).toBe(
      400,
    );
    expect((await call("POST", "/api/orgs/acme/invites", { github: "github" })).status).toBe(400);
    // Nothing that isn't a GitHub login reaches GitHub.
    const before = lookups.length;
    expect((await call("POST", "/api/orgs/acme/invites", { github: "../orgs/x" })).status).toBe(
      400,
    );
    expect(lookups.length).toBe(before);
  });

  it("says GitHub didn't answer rather than invite no one", async () => {
    stubGithub(502);
    const { call, raw } = await setup();
    const res = await call("POST", "/api/orgs/acme/invites", { github: "octocat" });
    expect(res.status).toBe(503);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM org_invites").get()).toEqual({ n: 0 });
  });

  it("shows the invite to an existing account linked to that GitHub account, which can accept", async () => {
    stubGithub();
    const { env, call, orgId } = await setup();
    await call("POST", "/api/orgs/acme/invites", { github: "octocat" });
    const mine = await myOrgInvites(env.DB, logger, {
      email: "octo@elsewhere.test",
      githubId: "583231",
    });
    expect(mine.map((invite) => invite.org)).toEqual(["acme"]);
    // The same email without the link sees nothing.
    expect(await myOrgInvites(env.DB, logger, { email: "octo@elsewhere.test" })).toEqual([]);

    const accepted = await call("POST", "/api/orgs/acme/invites/accept", undefined, "usr_linked");
    expect(accepted.status).toBe(200);
    const role = await getOrgMemberRole(env.DB, logger, orgId, "usr_linked");
    expect(role.success && role.data).toBe("member");
  });

  it("shows an expired GitHub invite only to the account linked to it (SI-274)", async () => {
    stubGithub();
    const { env, call, raw } = await setup();
    await call("POST", "/api/orgs/acme/invites", { github: "octocat" });
    raw
      .prepare("UPDATE org_invites SET expires_at = ?")
      .run(new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString());
    const linked = { email: "octo@elsewhere.test", githubId: "583231" };
    expect(await myOrgInvites(env.DB, logger, linked)).toEqual([]);
    const expired = await myRecentlyExpiredOrgInvites(env.DB, logger, linked);
    expect(expired.map((invite) => [invite.org, invite.invitedBy])).toEqual([["acme", "ari"]]);
    // The same email without the link, or another GitHub account, sees nothing.
    expect(
      await myRecentlyExpiredOrgInvites(env.DB, logger, { email: "octo@elsewhere.test" }),
    ).toEqual([]);
    expect(
      await myRecentlyExpiredOrgInvites(env.DB, logger, {
        email: "octo@elsewhere.test",
        githubId: "1",
      }),
    ).toEqual([]);
    // And it can't be accepted.
    const accepted = await call("POST", "/api/orgs/acme/invites/accept", undefined, "usr_linked");
    expect(accepted.status).toBe(404);
  });

  it("admits and joins no one on a GitHub invite whose sender left the org (SI-274)", async () => {
    stubGithub();
    const { env, raw, call, orgId } = await setup();
    expect((await call("POST", "/api/orgs/acme/invites", { github: "octocat" })).status).toBe(201);
    // The sender's membership is gone, the invite never withdrawn.
    raw.prepare("DELETE FROM org_members WHERE user_id = ?").run("usr_admin");

    const linked = { email: "octo@elsewhere.test", githubId: "583231" };
    expect(await myOrgInvites(env.DB, logger, linked)).toEqual([]);
    const accepted = await call("POST", "/api/orgs/acme/invites/accept", undefined, "usr_linked");
    expect(accepted.status).toBe(404);
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_linked").then((r) => r.success && r.data),
    ).toBeNull();
    expect(
      await githubSignUp(
        env,
        raw,
        { email: "any@mail.test", githubLogin: "hubot", githubId: "583231" },
        "usr_new",
      ),
    ).toEqual({ admitted: false, reason: "not_invited" });
    const stored = raw.prepare("SELECT accepted_at, withdrawn_at FROM org_invites").get();
    expect(stored).toEqual({ accepted_at: null, withdrawn_at: null });
  });

  it("joins through a GitHub invite when an instance invite admitted the sign-up", async () => {
    stubGithub();
    const { env, raw, call, orgId } = await setup();
    await call("POST", "/api/orgs/acme/invites", { github: "octocat" });
    // The instance invite to the address is found first and admits the sign-up.
    await createSignupInvite(env.DB, { email: "cat@new.test" });
    const result = await githubSignUp(
      env,
      raw,
      { email: "cat@new.test", githubLogin: "octocat", githubId: "583231" },
      "usr_cat",
    );
    expect(result.admitted).toBe(true);
    const role = await getOrgMemberRole(env.DB, logger, orgId, "usr_cat");
    expect(role.success && role.data).toBe("member");
    const open = raw
      .prepare("SELECT COUNT(*) AS n FROM org_invites WHERE accepted_at IS NULL")
      .get() as { n: number };
    expect(open.n).toBe(0);
  });

  it("accepts the invite the Join button names when an account holds two to one org", async () => {
    stubGithub();
    const { env, raw, call } = await setup();
    const byEmail = await call("POST", "/api/orgs/acme/invites", {
      email: "octo@elsewhere.test",
    });
    expect(byEmail.status).toBe(201);
    const byGithub = await call("POST", "/api/orgs/acme/invites", {
      github: "octocat",
      role: "admin",
    });
    const { invite } = (await byGithub.json()) as { invite: { id: string } };
    const org = raw.prepare("SELECT * FROM orgs WHERE slug = 'acme'").get() as Record<
      string,
      string
    >;
    const joined = await acceptOrgInvite(env.DB, logger, {
      org: { id: org.id, slug: org.slug } as never,
      userId: "usr_linked",
      via: "dashboard",
      inviteId: invite.id,
      email: "octo@elsewhere.test",
      githubId: "583231",
    });
    expect(joined.ok).toBe(true);
    const accepted = raw
      .prepare("SELECT id FROM org_invites WHERE accepted_at IS NOT NULL")
      .all() as { id: string }[];
    expect(accepted.map((row) => row.id)).toEqual([invite.id]);
  });

  it("has no email to resend for a GitHub invite", async () => {
    stubGithub();
    const { call } = await setup();
    const res = await call("POST", "/api/orgs/acme/invites", { github: "octocat" });
    const { invite } = (await res.json()) as { invite: { id: string } };
    const resend = await call("POST", `/api/orgs/acme/invites/${invite.id}/resend`);
    expect(resend.status).toBe(409);
  });
});

describe("resolveGithubLogin", () => {
  it("checks the login before asking GitHub", async () => {
    const fetcher = vi.fn();
    for (const bad of ["", "-lead", "trail-", "two--hyphens", "a".repeat(40), "a/b", "a b"]) {
      expect(isGithubLogin(bad)).toBe(false);
      expect(await resolveGithubLogin(bad, fetcher as unknown as typeof fetch)).toEqual({
        found: false,
        reason: "invalid",
      });
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect(isGithubLogin("a-b-c1")).toBe(true);
  });
});
