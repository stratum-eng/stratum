import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  checkSignupAdmission,
  claimSignupAdmission,
  recordSignupAdmission,
  releaseSignupAdmission,
} from "../src/beta/signup-access";
import { orgInvitesRouter } from "../src/routes/org-invites";
import { orgsRouter } from "../src/routes/orgs";
import { signupInvitesRouter } from "../src/routes/signup-invites";
import { queryAuditLog } from "../src/storage/audit";
import {
  claimOrgInvite,
  claimOrgInviteFor,
  createOrgInvite,
  findOpenOrgInvite,
  getOrgInvite,
  joinOrgOnInvite,
  ORG_INVITE_TTL_MS,
  OrgInviteLimitError,
  OrgInviteSenderGoneError,
  orgInviteLimit,
  orgInviteState,
  releaseOrgInvite,
} from "../src/storage/org-invites";
import { addOrgMember, createOrg, getOrgMemberRole } from "../src/storage/orgs";
import { createSignupInvite, markSignupInviteAccepted } from "../src/storage/signup-invites";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

// Org admins invite teammates through the sign-up gate (SI-239).

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const ADMIN_KEY = crypto.randomUUID();

interface Sent {
  to: string;
  subject: string;
  text: string;
  html: string;
}

async function setup(overrides: Partial<Env> = {}, opts: { ownerInvited?: boolean } = {}) {
  const { db, raw } = makeSqliteD1();
  const sent: Sent[] = [];
  const env = {
    DB: db,
    STATE: makeFakeKV(),
    SIGNUP_MODE: "invite-only",
    ADMIN_API_KEY: ADMIN_KEY,
    ADMIN_EMAIL: "root@stratum.test",
    EMAIL: { send: vi.fn(async (message: Sent) => void sent.push(message)) },
    EMAIL_FROM_ADDRESS: "noreply@stratum.test",
    APP_URL: "https://app.stratum.test",
    ...overrides,
  } as unknown as Env;

  for (const [id, username, email] of [
    ["usr_owner", "olive", "olive@acme.test"],
    ["usr_admin", "ari", "ari@acme.test"],
    ["usr_member", "mo", "mo@acme.test"],
    ["usr_existing", "eve", "eve@elsewhere.test"],
    ["usr_root", "root", "root@stratum.test"],
  ] as const) {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(id, email, username, `hash-${id}`);
  }
  const org = await createOrg(db, logger, "usr_owner", "Acme", "acme");
  if (!org.success) throw org.error;
  await addOrgMember(db, logger, org.data.id, "usr_owner", "admin");
  await addOrgMember(db, logger, org.data.id, "usr_admin", "admin");
  await addOrgMember(db, logger, org.data.id, "usr_member", "member");
  if (opts.ownerInvited !== false) {
    const invite = await createSignupInvite(db, { email: "olive@acme.test" });
    await markSignupInviteAccepted(db, invite.id, "usr_owner");
  }

  const app = new Hono<{ Bindings: Env }>();
  app.use("*", async (c, next) => {
    const as = c.req.header("X-Test-User");
    if (as) c.set("userId", as);
    const agentOwner = c.req.header("X-Test-Agent-Owner");
    if (agentOwner) c.set("agentOwnerId", agentOwner);
    await next();
  });
  app.route("/api/orgs", orgsRouter);
  app.route("/api/orgs", orgInvitesRouter);
  app.route("/api/admin/signup-invites", signupInvitesRouter);
  const call = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = { "X-Test-User": "usr_admin" },
  ) =>
    app.fetch(
      new Request(`https://stratum.test${path}`, {
        method,
        headers: { "Content-Type": "application/json", ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    );
  return { env, raw, sent, call, orgId: org.data.id };
}

type Admission = Awaited<ReturnType<typeof checkSignupAdmission>>;

/** Sign up as a mail flow does: check, claim, create, record. */
async function signUp(
  env: Env,
  raw: ReturnType<typeof makeSqliteD1>["raw"],
  email: string,
  userId: string,
) {
  const admission: Admission = await checkSignupAdmission(env, { email }, "", logger);
  if (!admission.allowed) return { admitted: false as const, reason: admission.reason };
  const claim = await claimSignupAdmission(env, admission, logger);
  if (!claim.claimed) return { admitted: false as const, reason: claim.reason };
  raw
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .run(userId, email, userId.replace("usr_", ""), `hash-${userId}`);
  await recordSignupAdmission(
    env,
    admission,
    { userId, email, inviteCode: "", source: "email" },
    logger,
  );
  return { admitted: true as const };
}

describe("POST /api/orgs/:slug/invites", () => {
  it("lets the invited email sign up and puts it in the org with the role", async () => {
    const { env, raw, sent, call, orgId } = await setup();
    const res = await call("POST", "/api/orgs/acme/invites", {
      email: "New.Person@Acme.test",
      role: "admin",
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      status: string;
      invite: { id: string; email: string; role: string; state: string; expiresAt: string };
      emailed: string;
    };
    expect(body.status).toBe("invited");
    expect(body.invite).toMatchObject({
      email: "new.person@acme.test",
      role: "admin",
      state: "open",
    });
    expect(body.emailed).toBe("queued");

    // One email, naming the org and who invited them, by name characters only.
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe("new.person@acme.test");
    expect(sent[0]?.subject).toBe("@ari invited you to acme on Stratum");
    expect(sent[0]?.text).toContain("https://app.stratum.test/auth/signup");

    expect(await signUp(env, raw, "new.person@acme.test", "usr_new")).toEqual({ admitted: true });
    const role = await getOrgMemberRole(env.DB, logger, orgId, "usr_new");
    expect(role.success && role.data).toBe("admin");

    // Used once: a second account for the same address is refused.
    expect(await signUp(env, raw, "new.person@acme.test", "usr_again")).toMatchObject({
      admitted: false,
      reason: "not_invited",
    });

    const audit = raw
      .prepare("SELECT action, org_id, detail FROM audit_log ORDER BY created_at")
      .all() as { action: string; org_id: string; detail: string }[];
    expect(audit.map((row) => row.action)).toEqual(["org_invite.sent", "org_invite.accepted"]);
    expect(audit.every((row) => row.org_id === orgId)).toBe(true);
    // The audit trail names the invite and the account, never the address.
    expect(JSON.stringify(audit)).not.toContain("new.person");
  });

  it("still refuses a different email at the gate", async () => {
    const { env, raw, call } = await setup();
    await call("POST", "/api/orgs/acme/invites", { email: "new@acme.test" });
    expect(await signUp(env, raw, "other@acme.test", "usr_other")).toMatchObject({
      admitted: false,
      reason: "not_invited",
    });
  });

  it("refuses a plain member, an outsider and an agent's credential", async () => {
    const { call } = await setup();
    const member = await call(
      "POST",
      "/api/orgs/acme/invites",
      { email: "x@acme.test" },
      {
        "X-Test-User": "usr_member",
      },
    );
    expect(member.status).toBe(403);
    const outsider = await call(
      "POST",
      "/api/orgs/acme/invites",
      { email: "x@acme.test" },
      {
        "X-Test-User": "usr_existing",
      },
    );
    expect(outsider.status).toBe(404);
    const agent = await call(
      "POST",
      "/api/orgs/acme/invites",
      { email: "x@acme.test" },
      {
        "X-Test-Agent-Owner": "usr_admin",
      },
    );
    expect(agent.status).toBe(401);
    expect((await call("POST", "/api/orgs/nope/invites", { email: "x@acme.test" })).status).toBe(
      404,
    );
  });

  it("refuses bad input", async () => {
    const { call } = await setup();
    expect((await call("POST", "/api/orgs/acme/invites", { email: "not an email" })).status).toBe(
      400,
    );
    expect(
      (await call("POST", "/api/orgs/acme/invites", { email: "a@acme.test", role: "owner" }))
        .status,
    ).toBe(400);
  });

  it("caps the org's open invites, counting a withdrawn one for a day", async () => {
    const { call } = await setup({ ORG_INVITE_LIMIT: "2" } as Partial<Env>);
    const first = (await (
      await call("POST", "/api/orgs/acme/invites", { email: "a@acme.test" })
    ).json()) as { invite: { id: string } };
    expect((await call("POST", "/api/orgs/acme/invites", { email: "b@acme.test" })).status).toBe(
      201,
    );
    const third = await call("POST", "/api/orgs/acme/invites", { email: "c@acme.test" });
    expect(third.status).toBe(429);
    expect(((await third.json()) as { code: string }).code).toBe("ORG_INVITE_LIMIT");

    // Withdrawing doesn't free the slot at once.
    expect((await call("DELETE", `/api/orgs/acme/invites/${first.invite.id}`)).status).toBe(200);
    expect((await call("POST", "/api/orgs/acme/invites", { email: "c@acme.test" })).status).toBe(
      429,
    );
  });

  it("doesn't count an expired invite against the cap when the address is invited again (SI-245)", async () => {
    const { env, call, orgId } = await setup({ ORG_INVITE_LIMIT: "1" } as Partial<Env>);
    await createOrgInvite(
      env.DB,
      { orgId, email: "a@acme.test", role: "member", invitedBy: "usr_admin", limit: 1 },
      new Date(Date.now() - ORG_INVITE_TTL_MS - 1000),
    );
    expect((await call("POST", "/api/orgs/acme/invites", { email: "a@acme.test" })).status).toBe(
      201,
    );

    // The old one reads as expired, not withdrawn, and the new one holds the only slot.
    const listed = (await (await call("GET", "/api/orgs/acme/invites")).json()) as {
      invites: { email: string; state: string }[];
    };
    expect(listed.invites.map((i) => i.state).sort()).toEqual(["expired", "open"]);
    expect((await call("POST", "/api/orgs/acme/invites", { email: "b@acme.test" })).status).toBe(
      429,
    );
  });

  it("refuses a second open invite to the same address", async () => {
    const { call } = await setup();
    expect((await call("POST", "/api/orgs/acme/invites", { email: "a@acme.test" })).status).toBe(
      201,
    );
    const again = await call("POST", "/api/orgs/acme/invites", { email: "A@acme.test" });
    expect(again.status).toBe(409);
  });

  it("answers the same whether or not the address has an account", async () => {
    const { call } = await setup();
    const shape = async (email: string) => {
      const res = await call("POST", "/api/orgs/acme/invites", { email });
      const body = (await res.json()) as {
        status: string;
        emailed: string;
        invite: Record<string, unknown>;
      };
      return {
        httpStatus: res.status,
        status: body.status,
        emailed: body.emailed,
        keys: Object.keys(body).sort(),
        inviteKeys: Object.keys(body.invite).sort(),
        state: body.invite.state,
        acceptedAt: body.invite.acceptedAt,
      };
    };
    const existing = await shape("Eve@Elsewhere.test");
    const fresh = await shape("nobody@elsewhere.test");
    const member = await shape("mo@acme.test");
    expect(existing).toEqual(fresh);
    expect(member).toEqual(fresh);
    expect(fresh).toMatchObject({ httpStatus: 201, status: "invited", state: "open" });
  });

  it("asks an existing account to accept, and adds nobody until it does", async () => {
    const { env, raw, sent, call, orgId } = await setup();
    const res = await call("POST", "/api/orgs/acme/invites", { email: "Eve@Elsewhere.test" });
    expect(res.status).toBe(201);
    let role = await getOrgMemberRole(env.DB, logger, orgId, "usr_existing");
    expect(role.success && role.data).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe("eve@elsewhere.test");
    expect(sent[0]?.subject).toBe("@ari invited you to acme on Stratum");
    expect(sent[0]?.text).toContain("stratum_accept_org_invite");
    expect(sent[0]?.text).not.toContain("/auth/signup");

    // Someone else can't take it.
    expect(
      (await call("POST", "/api/orgs/acme/invites/accept", {}, { "X-Test-User": "usr_root" }))
        .status,
    ).toBe(404);
    // Nor can an agent acting for the account.
    expect(
      (
        await call(
          "POST",
          "/api/orgs/acme/invites/accept",
          {},
          { "X-Test-Agent-Owner": "usr_existing" },
        )
      ).status,
    ).toBe(401);

    const accepted = await call(
      "POST",
      "/api/orgs/acme/invites/accept",
      {},
      { "X-Test-User": "usr_existing" },
    );
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ joined: true, org: "acme", role: "member" });
    role = await getOrgMemberRole(env.DB, logger, orgId, "usr_existing");
    expect(role.success && role.data).toBe("member");
    // Used once.
    expect(
      (await call("POST", "/api/orgs/acme/invites/accept", {}, { "X-Test-User": "usr_existing" }))
        .status,
    ).toBe(404);
    expect(await findOpenOrgInvite(env.DB, "eve@elsewhere.test")).toBeNull();

    const audit = raw.prepare("SELECT action, detail FROM audit_log ORDER BY created_at").all() as {
      action: string;
      detail: string;
    }[];
    expect(audit.map((row) => row.action)).toEqual(["org_invite.sent", "org_invite.accepted"]);
    expect(JSON.stringify(audit)).not.toContain("eve@");
  });

  it("keeps the invite open when the join fails, so accepting again works", async () => {
    const { env, raw, call, orgId } = await setup();
    await call("POST", "/api/orgs/acme/invites", { email: "eve@elsewhere.test" });
    raw
      .prepare(
        "CREATE TRIGGER no_join BEFORE INSERT ON org_members WHEN NEW.user_id = 'usr_existing' BEGIN SELECT RAISE(ABORT, 'boom'); END",
      )
      .run();
    const failed = await call(
      "POST",
      "/api/orgs/acme/invites/accept",
      {},
      { "X-Test-User": "usr_existing" },
    );
    expect(failed.status).toBe(500);
    const open = await findOpenOrgInvite(env.DB, "eve@elsewhere.test");
    expect(open?.acceptedAt).toBeNull();
    expect(open?.acceptedUserId).toBeNull();

    raw.prepare("DROP TRIGGER no_join").run();
    const accepted = await call(
      "POST",
      "/api/orgs/acme/invites/accept",
      {},
      { "X-Test-User": "usr_existing" },
    );
    expect(accepted.status).toBe(200);
    const role = await getOrgMemberRole(env.DB, logger, orgId, "usr_existing");
    expect(role.success && role.data).toBe("member");
  });

  it("sends nothing to someone already in the org, and their role stays", async () => {
    const { env, sent, call, orgId } = await setup();
    expect(
      (await call("POST", "/api/orgs/acme/invites", { email: "mo@acme.test", role: "admin" }))
        .status,
    ).toBe(201);
    expect(sent).toHaveLength(0);
    const accepted = await call(
      "POST",
      "/api/orgs/acme/invites/accept",
      {},
      { "X-Test-User": "usr_member" },
    );
    expect(await accepted.json()).toEqual({ joined: true, org: "acme", role: "member" });
    const role = await getOrgMemberRole(env.DB, logger, orgId, "usr_member");
    expect(role.success && role.data).toBe("member");
  });

  it("answers accept the same for an unknown org as for no invite", async () => {
    const { call } = await setup();
    const unknown = await call(
      "POST",
      "/api/orgs/nope/invites/accept",
      {},
      { "X-Test-User": "usr_existing" },
    );
    const none = await call(
      "POST",
      "/api/orgs/acme/invites/accept",
      {},
      { "X-Test-User": "usr_existing" },
    );
    expect(unknown.status).toBe(404);
    expect(none.status).toBe(404);
  });

  it("doesn't let an existing account accept an expired or withdrawn invite", async () => {
    const { env, call, orgId } = await setup();
    await createOrgInvite(
      env.DB,
      { orgId, email: "eve@elsewhere.test", role: "member", invitedBy: "usr_admin", limit: 10 },
      new Date(Date.now() - ORG_INVITE_TTL_MS - 1000),
    );
    expect(
      (await call("POST", "/api/orgs/acme/invites/accept", {}, { "X-Test-User": "usr_existing" }))
        .status,
    ).toBe(404);
    const sent = (await (
      await call("POST", "/api/orgs/acme/invites", { email: "eve@elsewhere.test" })
    ).json()) as { invite: { id: string } };
    expect((await call("DELETE", `/api/orgs/acme/invites/${sent.invite.id}`)).status).toBe(200);
    expect(
      (await call("POST", "/api/orgs/acme/invites/accept", {}, { "X-Test-User": "usr_existing" }))
        .status,
    ).toBe(404);
  });

  it("refuses an org whose owner didn't come in by invite, unless the instance admin is involved", async () => {
    const { call, env, orgId } = await setup({}, { ownerInvited: false });
    const res = await call("POST", "/api/orgs/acme/invites", { email: "a@acme.test" });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("ORG_INVITES_NOT_ALLOWED");

    // The instance administrator, as an admin of the org, may.
    await addOrgMember(env.DB, logger, orgId, "usr_root", "admin");
    const asRoot = await call(
      "POST",
      "/api/orgs/acme/invites",
      { email: "a@acme.test" },
      {
        "X-Test-User": "usr_root",
      },
    );
    expect(asRoot.status).toBe(201);
  });

  it("lets any org invite with sign-up open, and the new account still joins", async () => {
    const { env, raw, call, orgId } = await setup({ SIGNUP_MODE: undefined } as Partial<Env>, {
      ownerInvited: false,
    });
    expect((await call("POST", "/api/orgs/acme/invites", { email: "n@acme.test" })).status).toBe(
      201,
    );
    expect(await signUp(env, raw, "n@acme.test", "usr_n")).toEqual({ admitted: true });
    const role = await getOrgMemberRole(env.DB, logger, orgId, "usr_n");
    expect(role.success && role.data).toBe("member");
  });
});

describe("an org invite at the gate", () => {
  it("doesn't admit once expired", async () => {
    const { env, raw, orgId } = await setup();
    await createOrgInvite(
      env.DB,
      { orgId, email: "late@acme.test", role: "member", invitedBy: "usr_admin", limit: 10 },
      new Date(Date.now() - ORG_INVITE_TTL_MS - 1000),
    );
    expect(await signUp(env, raw, "late@acme.test", "usr_late")).toMatchObject({
      admitted: false,
      reason: "not_invited",
    });
  });

  it("doesn't admit once withdrawn, and the withdrawal is audited", async () => {
    const { env, raw, call } = await setup();
    const sent = (await (
      await call("POST", "/api/orgs/acme/invites", { email: "w@acme.test" })
    ).json()) as { invite: { id: string } };
    expect((await call("DELETE", `/api/orgs/acme/invites/${sent.invite.id}`)).status).toBe(200);
    expect((await call("DELETE", `/api/orgs/acme/invites/${sent.invite.id}`)).status).toBe(404);
    expect(await signUp(env, raw, "w@acme.test", "usr_w")).toMatchObject({ admitted: false });

    const listed = (await (await call("GET", "/api/orgs/acme/invites")).json()) as {
      limit: number;
      invites: { id: string; state: string }[];
    };
    expect(listed.limit).toBe(10);
    expect(listed.invites).toMatchObject([{ id: sent.invite.id, state: "withdrawn" }]);
    const actions = (raw.prepare("SELECT action FROM audit_log").all() as { action: string }[]).map(
      (row) => row.action,
    );
    expect(actions).toEqual(["org_invite.sent", "org_invite.withdrawn"]);
  });

  it("admits through the referral-code gate without a code", async () => {
    const { env, orgId } = await setup({
      SIGNUP_MODE: undefined,
      BETA_GATE: "1",
      REFERRAL_SERVICE_URL: "https://referrals.stratum.test",
    } as unknown as Partial<Env>);
    await createOrgInvite(env.DB, {
      orgId,
      email: "beta@acme.test",
      role: "member",
      invitedBy: "usr_admin",
      limit: 10,
    });
    const admission = await checkSignupAdmission(env, { email: "beta@acme.test" }, "", logger);
    expect(admission).toMatchObject({ allowed: true, usedCode: false });
    expect(admission.allowed && admission.inviteId?.startsWith("oinv_")).toBe(true);
    // Anyone else still needs a code.
    expect(await checkSignupAdmission(env, { email: "x@acme.test" }, "", logger)).toEqual({
      allowed: false,
      reason: "invite_required",
    });
  });

  it("lets only one of two racing sign-ups take it, and gives it back on failure", async () => {
    const { env, orgId } = await setup();
    const invite = await createOrgInvite(env.DB, {
      orgId,
      email: "race@acme.test",
      role: "member",
      invitedBy: "usr_admin",
      limit: 10,
    });
    const first = { inviteId: invite.id };
    const second = { inviteId: invite.id };
    expect(await claimSignupAdmission(env, first, logger)).toEqual({ claimed: true });
    expect(await claimSignupAdmission(env, second, logger)).toEqual({
      claimed: false,
      reason: "not_invited",
    });
    await releaseSignupAdmission(env, first);
    expect(await findOpenOrgInvite(env.DB, "race@acme.test")).not.toBeNull();
  });

  it("joins the org when the address also had an instance invite", async () => {
    const { env, raw, call, orgId } = await setup();
    await createSignupInvite(env.DB, { email: "both@acme.test" });
    expect((await call("POST", "/api/orgs/acme/invites", { email: "both@acme.test" })).status).toBe(
      201,
    );
    expect(await signUp(env, raw, "both@acme.test", "usr_both")).toEqual({ admitted: true });
    const role = await getOrgMemberRole(env.DB, logger, orgId, "usr_both");
    expect(role.success && role.data).toBe("member");
    expect(await findOpenOrgInvite(env.DB, "both@acme.test")).toBeNull();
  });

  it("retries a failed give-back once, and reports a second failure", async () => {
    let failures = 2;
    const run = vi.fn(async () => {
      if (failures-- > 0) throw new Error("d1 blip");
      return { meta: { changes: 1 } };
    });
    const db = {
      prepare: () => ({ bind: () => ({ run }) }),
    } as unknown as D1Database;
    await expect(releaseOrgInvite(db, "oinv_x")).rejects.toThrow("d1 blip");
    expect(run).toHaveBeenCalledTimes(2);
    failures = 1;
    run.mockClear();
    await expect(releaseOrgInvite(db, "oinv_x")).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("admits no one for a deleted org", async () => {
    const { env, raw, orgId } = await setup();
    await createOrgInvite(env.DB, {
      orgId,
      email: "gone@acme.test",
      role: "member",
      invitedBy: "usr_admin",
      limit: 10,
    });
    // Read while the org still existed: the claim still refuses once it's gone.
    const read = await findOpenOrgInvite(env.DB, "gone@acme.test");
    raw.prepare("PRAGMA foreign_keys = OFF").run();
    raw.prepare("DELETE FROM orgs WHERE id = ?").run(orgId);
    expect(await findOpenOrgInvite(env.DB, "gone@acme.test")).toBeNull();
    expect(read).not.toBeNull();
    expect(await claimOrgInvite(env.DB, read?.id ?? "")).toBe(false);
  });
});

describe("removing a member withdraws the invites they sent (SI-274)", () => {
  async function inviteFrom(
    env: Env,
    orgId: string,
    invitedBy: string,
    email: string,
    at: Date = new Date(),
  ) {
    return createOrgInvite(env.DB, { orgId, email, role: "admin", invitedBy, limit: 10 }, at);
  }

  function withdrawalAudits(raw: ReturnType<typeof makeSqliteD1>["raw"]) {
    return raw
      .prepare(
        `SELECT id, actor_type, actor_id, subject, org_id, project_id, detail, created_at
           FROM audit_log WHERE action = 'org_invite.withdrawn' ORDER BY subject`,
      )
      .all() as Array<{
      id: string;
      actor_type: string;
      actor_id: string;
      subject: string;
      org_id: string;
      project_id: string | null;
      detail: string;
      created_at: string;
    }>;
  }

  /** Every write to `audit_log` fails, as a full or broken audit table would. */
  function failAuditInserts(env: Env): () => void {
    const real = env.DB;
    env.DB = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "prepare") return Reflect.get(target, prop, receiver);
        return (sql: string) =>
          target.prepare(
            sql.replace(/^\s*INSERT INTO audit_log\b/, "INSERT INTO no_such_audit_log"),
          );
      },
    });
    return () => {
      env.DB = real;
    };
  }

  it("withdraws their unused invites for that org only, and audits each", async () => {
    const { env, raw, call, orgId } = await setup();
    const other = await createOrg(env.DB, logger, "usr_member", "Globex", "globex");
    if (!other.success) throw other.error;
    await addOrgMember(env.DB, logger, other.data.id, "usr_member", "admin");

    const open = await inviteFrom(env, orgId, "usr_member", "one@acme.test");
    const expired = await inviteFrom(
      env,
      orgId,
      "usr_member",
      "two@acme.test",
      new Date(Date.now() - ORG_INVITE_TTL_MS - 1000),
    );
    const accepted = await inviteFrom(env, orgId, "usr_member", "eve@elsewhere.test");
    raw
      .prepare("UPDATE org_invites SET accepted_at = ?, accepted_user_id = ? WHERE id = ?")
      .run(new Date().toISOString(), "usr_existing", accepted.id);
    const elsewhere = await inviteFrom(env, other.data.id, "usr_member", "three@globex.test");
    const byAnotherAdmin = await inviteFrom(env, orgId, "usr_admin", "four@acme.test");
    // Withdrawn before the removal: already audited then, so no second row.
    const earlier = await inviteFrom(env, orgId, "usr_member", "five@acme.test");
    raw
      .prepare("UPDATE org_invites SET withdrawn_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), earlier.id);

    const res = await call("DELETE", "/api/orgs/acme/members/usr_member");
    expect(res.status).toBe(200);
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_member").then((r) => r.success && r.data),
    ).toBeNull();

    for (const id of [open.id, expired.id]) {
      expect((await getOrgInvite(env.DB, id))?.withdrawnAt).not.toBeNull();
    }
    const stored = await getOrgInvite(env.DB, open.id);
    expect(stored && orgInviteState(stored)).toBe("withdrawn");
    for (const id of [accepted.id, elsewhere.id, byAnotherAdmin.id]) {
      expect((await getOrgInvite(env.DB, id))?.withdrawnAt).toBeNull();
    }
    expect((await getOrgInvite(env.DB, accepted.id))?.acceptedUserId).toBe("usr_existing");

    // Exactly one row per invite the removal withdrew, written with it.
    const audits = withdrawalAudits(raw);
    expect(audits.map((a) => a.subject).sort()).toEqual([open.id, expired.id].sort());
    for (const audit of audits) {
      expect(audit.id).toMatch(/^aud_[0-9a-f]{32}$/);
      expect(audit.actor_type).toBe("user");
      expect(audit.actor_id).toBe("usr_admin");
      expect(audit.org_id).toBe(orgId);
      expect(audit.project_id).toBeNull();
      expect(audit.detail).toBe(JSON.stringify({ via: "member_removed", invitedBy: "usr_member" }));
      expect(audit.created_at).toBe((await getOrgInvite(env.DB, audit.subject))?.withdrawnAt);
    }
    expect(new Set(audits.map((a) => a.id)).size).toBe(audits.length);
    // They read back through the org's audit trail like any other row.
    const page = await queryAuditLog(env.DB, logger, { orgId, action: "org_invite.withdrawn" });
    if (!page.success) throw page.error;
    expect(page.data.entries.map((e) => e.subject).sort()).toEqual([open.id, expired.id].sort());
    for (const entry of page.data.entries) {
      expect(entry).toMatchObject({
        actorType: "user",
        actorId: "usr_admin",
        orgId,
        detail: { via: "member_removed", invitedBy: "usr_member" },
      });
    }
  });

  it("withdraws them when the member leaves, too", async () => {
    const { env, raw, call, orgId } = await setup();
    const open = await inviteFrom(env, orgId, "usr_member", "one@acme.test");
    const res = await call("DELETE", "/api/orgs/acme/members/usr_member", undefined, {
      "X-Test-User": "usr_member",
    });
    expect(res.status).toBe(200);
    expect((await getOrgInvite(env.DB, open.id))?.withdrawnAt).not.toBeNull();
    expect(withdrawalAudits(raw).map((a) => [a.subject, a.actor_id])).toEqual([
      [open.id, "usr_member"],
    ]);
  });

  it("changes no invite when the removal is refused", async () => {
    const { env, raw, call, orgId } = await setup();
    const open = await inviteFrom(env, orgId, "usr_admin", "one@acme.test");
    const res = await call("DELETE", "/api/orgs/acme/members/usr_admin", undefined, {
      "X-Test-User": "usr_member",
    });
    expect(res.status).toBe(403);
    expect((await getOrgInvite(env.DB, open.id))?.withdrawnAt).toBeNull();
    expect(withdrawalAudits(raw)).toEqual([]);
  });

  it("leaves the member in place and every invite open when the batch fails", async () => {
    const { env, raw, call, orgId } = await setup();
    const open = await inviteFrom(env, orgId, "usr_member", "one@acme.test");
    const real = env.DB;
    env.DB = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "prepare") return Reflect.get(target, prop, receiver);
        return (sql: string) => {
          // Fails inside the batch, after the audit rows and the invites'
          // write ran in it.
          return target.prepare(
            sql.startsWith("DELETE FROM org_members")
              ? "DELETE FROM no_such_table WHERE org_id = ? AND user_id = ?"
              : sql,
          );
        };
      },
    });
    const res = await call("DELETE", "/api/orgs/acme/members/usr_member");
    env.DB = real;
    expect(res.status).toBe(500);
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_member").then((r) => r.success && r.data),
    ).toBe("member");
    expect((await getOrgInvite(env.DB, open.id))?.withdrawnAt).toBeNull();
    expect(withdrawalAudits(raw)).toEqual([]);
  });

  it("commits nothing when the audit rows can't be written: no removal, no withdrawal", async () => {
    const { env, raw, call, orgId } = await setup();
    const open = await inviteFrom(env, orgId, "usr_member", "one@acme.test");
    const restore = failAuditInserts(env);
    const res = await call("DELETE", "/api/orgs/acme/members/usr_member");
    restore();
    expect(res.status).toBe(500);
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_member").then((r) => r.success && r.data),
    ).toBe("member");
    expect((await getOrgInvite(env.DB, open.id))?.withdrawnAt).toBeNull();
    expect(withdrawalAudits(raw)).toEqual([]);

    // Asked again once auditing works, it withdraws and audits the invite.
    expect((await call("DELETE", "/api/orgs/acme/members/usr_member")).status).toBe(200);
    expect((await getOrgInvite(env.DB, open.id))?.withdrawnAt).not.toBeNull();
    expect(withdrawalAudits(raw).map((a) => a.subject)).toEqual([open.id]);
  });

  it("leaves no way to accept a withdrawn invite: not the API, not sign-up", async () => {
    const { env, raw, call, orgId } = await setup();
    const forAccount = await inviteFrom(env, orgId, "usr_member", "eve@elsewhere.test");
    const forNewcomer = await inviteFrom(env, orgId, "usr_member", "new@acme.test");
    expect((await call("DELETE", "/api/orgs/acme/members/usr_member")).status).toBe(200);

    const accept = await call(
      "POST",
      "/api/orgs/acme/invites/accept",
      {},
      { "X-Test-User": "usr_existing" },
    );
    expect(accept.status).toBe(404);
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_existing").then(
        (r) => r.success && r.data,
      ),
    ).toBeNull();
    expect(await signUp(env, raw, "new@acme.test", "usr_new")).toMatchObject({
      admitted: false,
      reason: "not_invited",
    });
    for (const id of [forAccount.id, forNewcomer.id]) {
      expect((await getOrgInvite(env.DB, id))?.acceptedAt).toBeNull();
    }
  });
});

describe("an invite whose sender is no longer in the org (SI-274)", () => {
  /** An admin's invite, then the admin's membership gone with the invite left open. */
  async function orphaned(email: string, overrides: Partial<Env> = {}) {
    const ctx = await setup(overrides);
    const invite = await createOrgInvite(ctx.env.DB, {
      orgId: ctx.orgId,
      email,
      role: "admin",
      invitedBy: "usr_member",
      limit: 10,
    });
    // As when an account deletion's withdrawal failed and its re-drive hasn't
    // run: the membership is gone, the invite never withdrawn.
    ctx.raw
      .prepare("DELETE FROM org_members WHERE org_id = ? AND user_id = ?")
      .run(ctx.orgId, "usr_member");
    expect((await getOrgInvite(ctx.env.DB, invite.id))?.withdrawnAt).toBeNull();
    return { ...ctx, invite };
  }

  it("can't be accepted by an existing account over the API", async () => {
    const { env, call, orgId, invite } = await orphaned("eve@elsewhere.test");
    const accept = await call(
      "POST",
      "/api/orgs/acme/invites/accept",
      {},
      { "X-Test-User": "usr_existing" },
    );
    expect(accept.status).toBe(404);
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_existing").then(
        (r) => r.success && r.data,
      ),
    ).toBeNull();
    expect((await getOrgInvite(env.DB, invite.id))?.acceptedAt).toBeNull();
  });

  it("admits no one at the invite-only gate, and isn't found or claimed", async () => {
    const { env, raw, invite } = await orphaned("new@acme.test");
    expect(await findOpenOrgInvite(env.DB, "new@acme.test")).toBeNull();
    expect(await claimOrgInvite(env.DB, invite.id)).toBe(false);
    expect(await signUp(env, raw, "new@acme.test", "usr_new")).toMatchObject({
      admitted: false,
      reason: "not_invited",
    });
  });

  it("doesn't bring a new account into the org when sign-up is open", async () => {
    const { env, raw, orgId } = await orphaned("new@acme.test", {
      SIGNUP_MODE: undefined,
    } as Partial<Env>);
    expect(await signUp(env, raw, "new@acme.test", "usr_new")).toEqual({ admitted: true });
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_new").then((r) => r.success && r.data),
    ).toBeNull();
  });

  it("still admits when the sender was only demoted to member", async () => {
    const { env, raw, orgId } = await setup();
    await createOrgInvite(env.DB, {
      orgId,
      email: "new@acme.test",
      role: "member",
      invitedBy: "usr_admin",
      limit: 10,
    });
    raw
      .prepare("UPDATE org_members SET role = 'member' WHERE org_id = ? AND user_id = ?")
      .run(orgId, "usr_admin");
    expect(await signUp(env, raw, "new@acme.test", "usr_new")).toEqual({ admitted: true });
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_new").then((r) => r.success && r.data),
    ).toBe("member");
  });

  it("stays refused when a join fails after the sender was removed and the claim is given back", async () => {
    const { env, raw, call, orgId } = await setup();
    const invite = await createOrgInvite(env.DB, {
      orgId,
      email: "eve@elsewhere.test",
      role: "admin",
      invitedBy: "usr_member",
      limit: 10,
    });
    raw
      .prepare(
        "CREATE TRIGGER no_join BEFORE INSERT ON org_members WHEN NEW.user_id = 'usr_existing' BEGIN SELECT RAISE(ABORT, 'boom'); END",
      )
      .run();
    // Right after the accept claims the invite, the sender is removed: the
    // removal's withdrawal skips the claimed invite. Then the join fails and
    // the claim is given back.
    const real = env.DB;
    let removal: Response | undefined;
    env.DB = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "prepare") return Reflect.get(target, prop, receiver);
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!sql.includes("SET accepted_at = ?, accepted_user_id = ?")) return stmt;
          return {
            bind: (...values: unknown[]) => {
              const bound = stmt.bind(...values);
              return {
                run: async () => {
                  const result = await bound.run();
                  env.DB = real;
                  removal = await call("DELETE", "/api/orgs/acme/members/usr_member");
                  return result;
                },
              };
            },
          };
        };
      },
    });
    const failed = await call(
      "POST",
      "/api/orgs/acme/invites/accept",
      {},
      { "X-Test-User": "usr_existing" },
    );
    env.DB = real;
    expect(removal?.status).toBe(200);
    // Since SI-280 the join's own write sees the sender gone and adds no one,
    // so the insert that would fail is never reached: refused, not an error.
    expect(failed.status).toBe(404);
    // Given back, and never withdrawn, since the removal found it claimed.
    const stored = await getOrgInvite(env.DB, invite.id);
    expect(stored?.acceptedAt).toBeNull();
    expect(stored?.acceptedUserId).toBeNull();
    expect(stored?.withdrawnAt).toBeNull();

    // Still nothing accepts it.
    raw.prepare("DROP TRIGGER no_join").run();
    expect(await findOpenOrgInvite(env.DB, "eve@elsewhere.test")).toBeNull();
    expect(await claimOrgInvite(env.DB, invite.id)).toBe(false);
    const again = await call(
      "POST",
      "/api/orgs/acme/invites/accept",
      {},
      { "X-Test-User": "usr_existing" },
    );
    expect(again.status).toBe(404);
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_existing").then(
        (r) => r.success && r.data,
      ),
    ).toBeNull();
  });

  it("doesn't join a new account whose sign-up claimed it before the sender was removed", async () => {
    const { env, raw, call, orgId } = await setup();
    await createOrgInvite(env.DB, {
      orgId,
      email: "new@acme.test",
      role: "admin",
      invitedBy: "usr_member",
      limit: 10,
    });
    const admission = await checkSignupAdmission(env, { email: "new@acme.test" }, "", logger);
    expect(admission.allowed).toBe(true);
    if (!admission.allowed) return;
    expect(await claimSignupAdmission(env, admission, logger)).toEqual({ claimed: true });
    // Removed between the claim and the account's creation: the withdrawal
    // skips the claimed invite.
    expect((await call("DELETE", "/api/orgs/acme/members/usr_member")).status).toBe(200);
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run("usr_new", "new@acme.test", "new", "hash-usr_new");
    await recordSignupAdmission(
      env,
      admission,
      { userId: "usr_new", email: "new@acme.test", inviteCode: "", source: "email" },
      logger,
    );
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_new").then((r) => r.success && r.data),
    ).toBeNull();
  });
});

describe("an invite whose sender's account is disabled (SI-428)", () => {
  /** An admin's open invite, then the admin's account disabled as SCIM does. */
  async function senderDisabled(email: string) {
    const ctx = await setup();
    const invite = await createOrgInvite(ctx.env.DB, {
      orgId: ctx.orgId,
      email,
      role: "member",
      invitedBy: "usr_admin",
      limit: 10,
    });
    // `deprovisionUser` sets this and keeps the org_members row.
    ctx.raw
      .prepare("UPDATE users SET disabled_at = ? WHERE id = ?")
      .run("2026-12-23T00:00:00.000Z", "usr_admin");
    return { ...ctx, invite };
  }

  it("can't be accepted by an existing account over the API", async () => {
    const { env, call, orgId, invite } = await senderDisabled("eve@elsewhere.test");
    const accept = await call(
      "POST",
      "/api/orgs/acme/invites/accept",
      {},
      { "X-Test-User": "usr_existing" },
    );
    expect(accept.status).toBe(404);
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_existing").then(
        (r) => r.success && r.data,
      ),
    ).toBeNull();
    expect((await getOrgInvite(env.DB, invite.id))?.acceptedAt).toBeNull();
  });

  it("admits no one at the invite-only gate, and isn't found or claimed", async () => {
    const { env, raw, invite } = await senderDisabled("new@acme.test");
    expect(await findOpenOrgInvite(env.DB, "new@acme.test")).toBeNull();
    expect(await claimOrgInvite(env.DB, invite.id)).toBe(false);
    expect(await signUp(env, raw, "new@acme.test", "usr_new")).toMatchObject({
      admitted: false,
      reason: "not_invited",
    });
  });

  it("admits again once the sender's account is enabled again", async () => {
    const { env, raw, orgId } = await senderDisabled("new@acme.test");
    raw.prepare("UPDATE users SET disabled_at = NULL WHERE id = ?").run("usr_admin");
    expect(await signUp(env, raw, "new@acme.test", "usr_new")).toEqual({ admitted: true });
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_new").then((r) => r.success && r.data),
    ).toBe("member");
  });
});

describe("an invite's sender checked in the same write as the join (SI-280)", () => {
  it("doesn't join an existing account when the sender is removed between the claim and the join", async () => {
    const { env, raw, call, orgId } = await setup();
    const invite = await createOrgInvite(env.DB, {
      orgId,
      email: "eve@elsewhere.test",
      role: "admin",
      invitedBy: "usr_member",
      limit: 10,
    });
    // Right after the accept claims the invite, the sender is removed (the
    // removal's withdrawal skips the claimed invite). The join itself works.
    const real = env.DB;
    let removal: Response | undefined;
    env.DB = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "prepare") return Reflect.get(target, prop, receiver);
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!sql.includes("SET accepted_at = ?, accepted_user_id = ?")) return stmt;
          return {
            bind: (...values: unknown[]) => {
              const bound = stmt.bind(...values);
              return {
                run: async () => {
                  const result = await bound.run();
                  env.DB = real;
                  removal = await call("DELETE", "/api/orgs/acme/members/usr_member");
                  return result;
                },
              };
            },
          };
        };
      },
    });
    const accept = await call(
      "POST",
      "/api/orgs/acme/invites/accept",
      {},
      { "X-Test-User": "usr_existing" },
    );
    env.DB = real;
    expect(removal?.status).toBe(200);
    expect(accept.status).toBe(404);
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_existing").then(
        (r) => r.success && r.data,
      ),
    ).toBeNull();
    // The claim was given back, and nothing accepts the invite now.
    const stored = await getOrgInvite(env.DB, invite.id);
    expect(stored?.acceptedAt).toBeNull();
    expect(stored?.acceptedUserId).toBeNull();
    expect(await claimOrgInvite(env.DB, invite.id)).toBe(false);
    expect(
      raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'org_invite.accepted'").get(),
    ).toEqual({ n: 0 });
  });

  it("gives a new account's claim back when its join fails, so it can still accept", async () => {
    const { env, raw, call, orgId } = await setup();
    const invite = await createOrgInvite(env.DB, {
      orgId,
      email: "new@acme.test",
      role: "member",
      invitedBy: "usr_admin",
      limit: 10,
    });
    raw
      .prepare(
        "CREATE TRIGGER no_join BEFORE INSERT ON org_members WHEN NEW.user_id = 'usr_new' BEGIN SELECT RAISE(ABORT, 'boom'); END",
      )
      .run();
    expect(await signUp(env, raw, "new@acme.test", "usr_new")).toEqual({ admitted: true });
    const stored = await getOrgInvite(env.DB, invite.id);
    expect(stored?.acceptedAt).toBeNull();
    expect(stored?.acceptedUserId).toBeNull();
    raw.prepare("DROP TRIGGER no_join").run();
    const accept = await call(
      "POST",
      "/api/orgs/acme/invites/accept",
      {},
      { "X-Test-User": "usr_new" },
    );
    expect(accept.status).toBe(200);
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_new").then((r) => r.success && r.data),
    ).toBe("member");
  });

  it("joins while the sender is in the org, and leaves an existing member's role alone", async () => {
    const { env, raw, orgId } = await setup();
    const forEve = await createOrgInvite(env.DB, {
      orgId,
      email: "eve@elsewhere.test",
      role: "admin",
      invitedBy: "usr_admin",
      limit: 10,
    });
    expect(await claimOrgInviteFor(env.DB, forEve.id, "usr_existing")).toBe(true);
    expect(await joinOrgOnInvite(env.DB, forEve.id, "usr_existing")).toBe("joined");
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_existing").then(
        (r) => r.success && r.data,
      ),
    ).toBe("admin");

    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run("usr_two", "two@acme.test", "two", "hash-usr_two");
    await addOrgMember(env.DB, logger, orgId, "usr_two", "member");
    const forTwo = await createOrgInvite(env.DB, {
      orgId,
      email: "two@acme.test",
      role: "admin",
      invitedBy: "usr_admin",
      limit: 10,
    });
    expect(await claimOrgInviteFor(env.DB, forTwo.id, "usr_two")).toBe(true);
    expect(await joinOrgOnInvite(env.DB, forTwo.id, "usr_two")).toBe("already_member");
    expect(
      await getOrgMemberRole(env.DB, logger, orgId, "usr_two").then((r) => r.success && r.data),
    ).toBe("member");
  });

  it("refuses a join on an invite claimed by another account", async () => {
    const { env, orgId } = await setup();
    const invite = await createOrgInvite(env.DB, {
      orgId,
      email: "eve@elsewhere.test",
      role: "admin",
      invitedBy: "usr_admin",
      limit: 10,
    });
    expect(await claimOrgInviteFor(env.DB, invite.id, "usr_existing")).toBe(true);
    expect(await joinOrgOnInvite(env.DB, invite.id, "usr_root")).toBe("refused");
  });

  it("writes no invite for a sender who has left the org", async () => {
    const { env, raw, call, orgId } = await setup();
    raw
      .prepare("DELETE FROM org_members WHERE org_id = ? AND user_id = ?")
      .run(orgId, "usr_member");
    await expect(
      createOrgInvite(env.DB, {
        orgId,
        email: "new@acme.test",
        role: "member",
        invitedBy: "usr_member",
        limit: 10,
      }),
    ).rejects.toBeInstanceOf(OrgInviteSenderGoneError);
    expect(
      raw.prepare("SELECT COUNT(*) AS n FROM org_invites WHERE invited_by = 'usr_member'").get(),
    ).toEqual({ n: 0 });
    // The org's cap still answers as the cap.
    await expect(
      createOrgInvite(env.DB, {
        orgId,
        email: "new@acme.test",
        role: "member",
        invitedBy: "usr_admin",
        limit: 0,
      }),
    ).rejects.toBeInstanceOf(OrgInviteLimitError);
    // The request's own check still refuses a former member first.
    const sent = await call(
      "POST",
      "/api/orgs/acme/invites",
      { email: "new@acme.test" },
      { "X-Test-User": "usr_member" },
    );
    expect(sent.status).toBe(404);
  });
});

describe("the instance administrator and org invites", () => {
  it("lists them with the instance's invites and can withdraw one", async () => {
    const { call } = await setup();
    const sent = (await (
      await call("POST", "/api/orgs/acme/invites", { email: "q@acme.test" })
    ).json()) as { invite: { id: string } };
    const admin = { "X-Admin-API-Key": ADMIN_KEY };
    const listed = (await (
      await call("GET", "/api/admin/signup-invites", undefined, admin)
    ).json()) as {
      orgInvites: { id: string; email: string; state: string }[];
    };
    expect(listed.orgInvites).toMatchObject([
      { id: sent.invite.id, email: "q@acme.test", state: "open" },
    ]);
    expect(
      (await call("DELETE", `/api/admin/signup-invites/${sent.invite.id}`, undefined, admin))
        .status,
    ).toBe(200);
    const after = (await (
      await call("GET", "/api/admin/signup-invites", undefined, admin)
    ).json()) as {
      orgInvites: { state: string }[];
    };
    expect(after.orgInvites[0]?.state).toBe("withdrawn");
  });
});

describe("orgInviteLimit", () => {
  it("reads a whole number from 0 to 100, else the default", () => {
    expect(orgInviteLimit(undefined)).toBe(10);
    expect(orgInviteLimit("3")).toBe(3);
    expect(orgInviteLimit("0")).toBe(0);
    expect(orgInviteLimit("101")).toBe(10);
    expect(orgInviteLimit("2.5")).toBe(10);
    expect(orgInviteLimit("lots")).toBe(10);
  });
});
