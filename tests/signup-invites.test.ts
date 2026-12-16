import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkSignupAdmission,
  claimSignupAdmission,
  recordSignupAdmission,
  releaseSignupAdmission,
} from "../src/beta/signup-access";
import { resendSignupInvite, signupInvitesRouter } from "../src/routes/signup-invites";
import {
  DuplicateInviteError,
  createSignupInvite,
  findSignupInvite,
  markSignupInviteAccepted,
} from "../src/storage/signup-invites";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

// Invite-only sign-up (SI-172).

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

function makeEnv(overrides: Partial<Env> = {}) {
  const { db, raw } = makeSqliteD1();
  const env = { DB: db, STATE: makeFakeKV(), ...overrides } as unknown as Env;
  return { env, raw };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("signup invite storage", () => {
  it("finds an invite by email or GitHub login, whatever the case", async () => {
    const { env } = makeEnv();
    await createSignupInvite(env.DB, { email: "Ada@Example.com" });
    await createSignupInvite(env.DB, { githubLogin: "Grace-H" });
    expect(await findSignupInvite(env.DB, { email: "ada@example.COM" })).not.toBeNull();
    expect(
      await findSignupInvite(env.DB, { email: "other@example.com", githubLogin: "grace-h" }),
    ).not.toBeNull();
    expect(await findSignupInvite(env.DB, { email: "grace-h" })).toBeNull();
    expect(await findSignupInvite(env.DB, { email: "nobody@example.com" })).toBeNull();
  });

  it("refuses a second invite for the same address", async () => {
    const { env } = makeEnv();
    await createSignupInvite(env.DB, { email: "ada@example.com" });
    await expect(createSignupInvite(env.DB, { email: "ADA@example.com" })).rejects.toBeInstanceOf(
      DuplicateInviteError,
    );
  });

  it("admits no one again once an account was created from the invite", async () => {
    const { env } = makeEnv();
    const invite = await createSignupInvite(env.DB, { email: "ada@example.com" });
    await markSignupInviteAccepted(env.DB, invite.id, "usr_1");
    expect(await findSignupInvite(env.DB, { email: "ada@example.com" })).toBeNull();
  });
});

describe("checkSignupAdmission", () => {
  it("lets anyone in with sign-up open", async () => {
    const { env } = makeEnv();
    expect(await checkSignupAdmission(env, { email: "a@example.com" }, "", logger)).toEqual({
      allowed: true,
      usedCode: false,
    });
  });

  it("admits only an invited identity when invite-only", async () => {
    const { env } = makeEnv({ SIGNUP_MODE: "invite-only" });
    const invite = await createSignupInvite(env.DB, { githubLogin: "ada" });
    expect(
      await checkSignupAdmission(env, { email: "a@example.com", githubLogin: "Ada" }, "", logger),
    ).toEqual({ allowed: true, inviteId: invite.id, usedCode: false });
    expect(await checkSignupAdmission(env, { email: "a@example.com" }, "", logger)).toEqual({
      allowed: false,
      reason: "not_invited",
    });
  });

  it("refuses when the invite list can't be read", async () => {
    const { env, raw } = makeEnv({ SIGNUP_MODE: "invite-only" });
    raw.exec("DROP TABLE signup_invites");
    expect(await checkSignupAdmission(env, { email: "a@example.com" }, "", logger)).toEqual({
      allowed: false,
      reason: "invite_check_failed",
    });
  });

  it("ignores a referral code unless the beta gate is on too", async () => {
    const fetchMock = vi.fn(async () => Response.json({ valid: true, referrerUserId: null }));
    vi.stubGlobal("fetch", fetchMock);
    const { env } = makeEnv({
      SIGNUP_MODE: "invite-only",
      REFERRAL_SERVICE_URL: "https://referral.test",
    });
    expect(await checkSignupAdmission(env, { email: "a@example.com" }, "CODE1", logger)).toEqual({
      allowed: false,
      reason: "not_invited",
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const gated = makeEnv({
      SIGNUP_MODE: "invite-only",
      BETA_GATE: "1",
      REFERRAL_SERVICE_URL: "https://referral.test",
    }).env;
    expect(await checkSignupAdmission(gated, { email: "a@example.com" }, "CODE1", logger)).toEqual({
      allowed: true,
      usedCode: true,
    });
  });

  it("keeps the beta gate's own answers with invite-only off", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ valid: false, referrerUserId: null })),
    );
    const { env } = makeEnv({ BETA_GATE: "1", REFERRAL_SERVICE_URL: "https://referral.test" });
    expect(await checkSignupAdmission(env, { email: "a@example.com" }, "", logger)).toEqual({
      allowed: false,
      reason: "invite_required",
    });
    expect(await checkSignupAdmission(env, { email: "a@example.com" }, "BAD", logger)).toEqual({
      allowed: false,
      reason: "invalid_invite",
    });
  });

  it("lets only one of two racing sign-ups take an invite, and takes it back on failure", async () => {
    const { env } = makeEnv({ SIGNUP_MODE: "invite-only" });
    const invite = await createSignupInvite(env.DB, { email: "a@example.com" });
    // Both pass the check before either creates its account.
    const first = await checkSignupAdmission(env, { email: "a@example.com" }, "", logger);
    const second = await checkSignupAdmission(env, { email: "a@example.com" }, "", logger);
    if (!first.allowed || !second.allowed) throw new Error("both should pass the check");
    expect(await claimSignupAdmission(env, first, logger)).toEqual({ claimed: true });
    expect(await claimSignupAdmission(env, second, logger)).toEqual({
      claimed: false,
      reason: "not_invited",
    });
    // The first account couldn't be created after all: the invite is free again.
    await releaseSignupAdmission(env, first);
    expect((await findSignupInvite(env.DB, { email: "a@example.com" }))?.id).toBe(invite.id);
  });

  it("refuses when the claim can't be written", async () => {
    const { env, raw } = makeEnv({ SIGNUP_MODE: "invite-only" });
    const invite = await createSignupInvite(env.DB, { email: "a@example.com" });
    raw.exec("DROP TABLE signup_invites");
    expect(await claimSignupAdmission(env, { inviteId: invite.id }, logger)).toEqual({
      claimed: false,
      reason: "invite_check_failed",
    });
  });

  it("keeps a claimed invite once its account is recorded", async () => {
    const { env, raw } = makeEnv({ SIGNUP_MODE: "invite-only" });
    const invite = await createSignupInvite(env.DB, { email: "a@example.com" });
    await claimSignupAdmission(env, { inviteId: invite.id }, logger);
    await recordSignupAdmission(
      env,
      { inviteId: invite.id, usedCode: false },
      { userId: "usr_1", email: "a@example.com", inviteCode: "", source: "email" },
      logger,
    );
    await releaseSignupAdmission(env, { inviteId: invite.id });
    const row = raw.prepare("SELECT accepted_at, accepted_user_id FROM signup_invites").get() as {
      accepted_at: string | null;
      accepted_user_id: string | null;
    };
    expect(row.accepted_user_id).toBe("usr_1");
    expect(row.accepted_at).not.toBeNull();
  });

  it("marks the invite used once the account exists", async () => {
    const { env } = makeEnv({ SIGNUP_MODE: "invite-only" });
    const invite = await createSignupInvite(env.DB, { email: "a@example.com" });
    await recordSignupAdmission(
      env,
      { inviteId: invite.id, usedCode: false },
      { userId: "usr_1", email: "a@example.com", inviteCode: "", source: "email" },
      logger,
    );
    expect(await findSignupInvite(env.DB, { email: "a@example.com" })).toBeNull();
  });
});

describe("/api/admin/signup-invites", () => {
  const KEY = "admin-key-for-tests";

  function setup(overrides: Partial<Env> = {}) {
    const { env, raw } = makeEnv({ ADMIN_API_KEY: KEY, SIGNUP_MODE: "invite-only", ...overrides });
    const app = new Hono<{ Bindings: Env }>();
    app.route("/api/admin/signup-invites", signupInvitesRouter);
    const call = (method: string, path = "", body?: unknown, key: string | null = KEY) =>
      app.fetch(
        new Request(`https://stratum.test/api/admin/signup-invites${path}`, {
          method,
          headers: {
            "Content-Type": "application/json",
            ...(key !== null ? { "X-Admin-API-Key": key } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        env,
      );
    return { env, raw, call };
  }

  it("refuses a caller without admin access", async () => {
    const { call } = setup();
    expect((await call("GET", "", undefined, null)).status).toBe(403);
    expect((await call("POST", "", { email: "a@example.com" }, "wrong")).status).toBe(403);
  });

  it("adds, lists and withdraws invites, and audits each change", async () => {
    const { env, raw, call } = setup();
    const created = await call("POST", "", { email: "A@Example.com", note: "design partner" });
    expect(created.status).toBe(201);
    const { invite } = (await created.json()) as { invite: { id: string; email: string } };
    expect(invite.email).toBe("a@example.com");
    expect((await call("POST", "", { github: "@grace-h" })).status).toBe(201);

    const listed = (await (await call("GET")).json()) as {
      inviteOnly: boolean;
      invites: unknown[];
    };
    expect(listed.inviteOnly).toBe(true);
    expect(listed.invites).toHaveLength(2);

    expect((await call("DELETE", `/${invite.id}`)).status).toBe(200);
    expect((await call("DELETE", `/${invite.id}`)).status).toBe(404);
    expect(await findSignupInvite(env.DB, { email: "a@example.com" })).toBeNull();

    const actions = raw
      .prepare("SELECT action, detail FROM audit_log ORDER BY created_at")
      .all() as { action: string; detail: string }[];
    expect(actions.map((a) => a.action)).toEqual([
      "signup_invite.created",
      "signup_invite.created",
      "signup_invite.deleted",
    ]);
    // The audit row names the invite, never the address.
    expect(JSON.stringify(actions)).not.toContain("a@example.com");
  });

  it("refuses bad input and a duplicate invite", async () => {
    const { call } = setup();
    expect((await call("POST", "", {})).status).toBe(400);
    expect((await call("POST", "", { email: "a@example.com", github: "ada" })).status).toBe(400);
    expect((await call("POST", "", { email: "not-an-email" })).status).toBe(400);
    expect((await call("POST", "", { github: "-bad-" })).status).toBe(400);
    expect((await call("POST", "", { email: "a@example.com", note: "x".repeat(201) })).status).toBe(
      400,
    );
    expect((await call("DELETE", "/not-an-id")).status).toBe(400);
    expect((await call("POST", "", { email: "a@example.com" })).status).toBe(201);
    const dup = await call("POST", "", { email: "A@example.com" });
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { code: string }).code).toBe("ALREADY_INVITED");
  });
});

describe("emailing a new invite (SI-222)", () => {
  const KEY = crypto.randomUUID();

  function setup(send: (message: unknown) => Promise<unknown> = async () => undefined) {
    const sent: Array<{ to: string; subject: string; text: string; html: string }> = [];
    const EMAIL = {
      send: vi.fn(async (message: { to: string; subject: string; text: string; html: string }) => {
        sent.push(message);
        return send(message);
      }),
    };
    const { env } = makeEnv({
      ADMIN_API_KEY: KEY,
      SIGNUP_MODE: "invite-only",
      EMAIL,
      EMAIL_FROM_ADDRESS: "noreply@stratum.test",
      APP_URL: "https://app.stratum.test",
    } as unknown as Partial<Env>);
    const app = new Hono<{ Bindings: Env }>();
    app.route("/api/admin/signup-invites", signupInvitesRouter);
    const add = (body: unknown) =>
      app.fetch(
        new Request("https://stratum.test/api/admin/signup-invites", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Admin-API-Key": KEY },
          body: JSON.stringify(body),
        }),
        env,
      );
    return { env, sent, add };
  }

  it("sends one email with the sign-up link and the quick start", async () => {
    const { sent, add } = setup();
    const res = await add({ email: "Ada@Example.com", note: "<b>design partner</b>" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { emailed: string }).emailed).toBe("sent");
    expect(sent).toHaveLength(1);
    const [mail] = sent;
    expect(mail?.to).toBe("ada@example.com");
    expect(mail?.subject).toBe("You're invited to Stratum");
    for (const body of [mail?.text, mail?.html]) {
      expect(body).toContain("https://app.stratum.test/auth/signup");
      expect(body).toContain("https://docs.usestratum.dev/guides/quick-start/");
      // The GitHub App setup page on the same instance (SI-227).
      expect(body).toContain("https://app.stratum.test/github/app/setup");
    }
    // The admin's note is for the admin: it is not sent.
    expect(`${mail?.text}${mail?.html}`).not.toContain("design partner");
  });

  it("sends nothing for a GitHub login, or with notify: false", async () => {
    const { sent, add } = setup();
    const github = await add({ github: "grace-h" });
    expect(((await github.json()) as { emailed: string }).emailed).toBe("skipped");
    const quiet = await add({ email: "quiet@example.com", notify: false });
    expect(quiet.status).toBe(201);
    expect(((await quiet.json()) as { emailed: string }).emailed).toBe("skipped");
    expect(sent).toHaveLength(0);
    expect((await add({ email: "x@example.com", notify: "no" })).status).toBe(400);
  });

  it("keeps the invite and says so when the email can't be sent", async () => {
    const { env, add } = setup(async () => {
      throw new Error("mail down");
    });
    const res = await add({ email: "ada@example.com" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { emailed: string }).emailed).toBe("failed");
    expect(await findSignupInvite(env.DB, { email: "ada@example.com" })).not.toBeNull();
  });

  it("says when this instance has no email set up", async () => {
    const { env } = makeEnv({ ADMIN_API_KEY: KEY });
    const app = new Hono<{ Bindings: Env }>();
    app.route("/api/admin/signup-invites", signupInvitesRouter);
    const res = await app.fetch(
      new Request("https://stratum.test/api/admin/signup-invites", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-API-Key": KEY },
        body: JSON.stringify({ email: "ada@example.com" }),
      }),
      env,
    );
    expect(((await res.json()) as { emailed: string }).emailed).toBe("not_configured");
  });

  it("does not email again when the address is added a second time", async () => {
    const { sent, add } = setup();
    expect((await add({ email: "ada@example.com" })).status).toBe(201);
    expect((await add({ email: "ADA@example.com" })).status).toBe(409);
    expect(sent).toHaveLength(1);
  });
});

describe("resending an invite (SI-275)", () => {
  const KEY = crypto.randomUUID();

  function setup(
    opts: {
      send?: (message: unknown) => Promise<unknown>;
      email?: boolean;
      as?: { userId?: string; agentId?: string };
    } = {},
  ) {
    const sent: Array<{ to: string; subject: string }> = [];
    const EMAIL = {
      send: vi.fn(async (message: { to: string; subject: string }) => {
        sent.push(message);
        return (opts.send ?? (async () => undefined))(message);
      }),
    };
    const { env, raw } = makeEnv({
      ADMIN_API_KEY: KEY,
      ADMIN_EMAIL: "admin@stratum.test",
      SIGNUP_MODE: "invite-only",
      ...(opts.email !== false
        ? { EMAIL, EMAIL_FROM_ADDRESS: "noreply@stratum.test", APP_URL: "https://app.stratum.test" }
        : {}),
    } as unknown as Partial<Env>);
    const app = new Hono<{ Bindings: Env }>();
    app.use("*", async (c, next) => {
      if (opts.as?.userId !== undefined) c.set("userId", opts.as.userId);
      if (opts.as?.agentId !== undefined) c.set("agentId", opts.as.agentId);
      await next();
    });
    app.route("/api/admin/signup-invites", signupInvitesRouter);
    const call = (method: string, path = "", body?: unknown, key: string | null = KEY) =>
      app.fetch(
        new Request(`https://stratum.test/api/admin/signup-invites${path}`, {
          method,
          headers: {
            "Content-Type": "application/json",
            ...(key !== null ? { "X-Admin-API-Key": key } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        env,
      );
    const audits = (action = "signup_invite.resent") =>
      raw
        .prepare("SELECT action, subject, actor_type, detail FROM audit_log WHERE action = ?")
        .all(action) as { action: string; subject: string; actor_type: string; detail: string }[];
    const outcomes = () => audits("signup_invite.resend_outcome");
    return { env, raw, call, sent, audits, outcomes };
  }

  async function addQuietly(
    call: ReturnType<typeof setup>["call"],
    body: Record<string, unknown>,
  ): Promise<string> {
    const res = await call("POST", "", { ...body, notify: false });
    expect(res.status).toBe(201);
    return ((await res.json()) as { invite: { id: string } }).invite.id;
  }

  it("emails an unused email invite once, to its own address, and records the outcome", async () => {
    const { call, sent, audits, outcomes } = setup();
    const id = await addQuietly(call, { email: "Ada@Example.com" });

    const res = await call("POST", `/${id}/resend`, { email: "someone-else@example.com" });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ resent: true, emailed: "sent" });
    expect(sent).toHaveLength(1);
    // The stored address, never one the request names.
    expect(sent[0]?.to).toBe("ada@example.com");

    // One reservation row, taken before the send, and one outcome row after.
    const rows = audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.subject).toBe(id);
    expect(rows[0]?.actor_type).toBe("system");
    expect(JSON.parse(rows[0]?.detail ?? "{}")).toEqual({ via: "api-key" });
    const outcome = outcomes();
    expect(outcome).toHaveLength(1);
    expect(outcome[0]?.subject).toBe(id);
    expect(JSON.parse(outcome[0]?.detail ?? "{}")).toEqual({ emailed: "sent", via: "api-key" });
    expect(JSON.stringify([...rows, ...outcome])).not.toContain("ada@example.com");
  });

  it("refuses a second resend within 10 minutes, then allows one once the window has passed", async () => {
    const { raw, call, sent, audits } = setup();
    const id = await addQuietly(call, { email: "ada@example.com" });
    expect((await call("POST", `/${id}/resend`)).status).toBe(200);

    const again = await call("POST", `/${id}/resend`);
    expect(again.status).toBe(429);
    expect(((await again.json()) as { code: string }).code).toBe("RESEND_TOO_SOON");
    const retryAfter = Number(again.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThan(540);
    expect(retryAfter).toBeLessThanOrEqual(600);
    expect(sent).toHaveLength(1);
    expect(audits()).toHaveLength(1);

    // Move that resend 11 minutes into the past. The trail is append-only, so
    // the trigger that guards it is set aside for this one rewrite.
    const eleven = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    raw.exec("DROP TRIGGER audit_log_no_update");
    raw
      .prepare("UPDATE audit_log SET created_at = ? WHERE action = ? AND subject = ?")
      .run(eleven, "signup_invite.resent", id);
    expect((await call("POST", `/${id}/resend`)).status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(audits()).toHaveLength(2);
  });

  it("sends exactly one email when two resends race", async () => {
    const { env, call, sent, audits, outcomes } = setup();
    const id = await addQuietly(call, { email: "ada@example.com" });
    // Called directly, the two run step for step, so both reach the limit
    // before either has sent: only the guarded insert keeps them apart.
    const resend = () =>
      resendSignupInvite(env, id, "https://stratum.test/", { via: "api-key" }, logger);
    const results = await Promise.all([resend(), resend()]);
    expect(results.map((r) => (r.ok ? "sent" : r.reason)).sort()).toEqual(["sent", "too_soon"]);
    expect(sent).toHaveLength(1);
    expect(audits()).toHaveLength(1);
    expect(outcomes()).toHaveLength(1);
  });

  it("records a failed send and still holds the limit", async () => {
    const { call, sent, outcomes } = setup({
      send: async () => {
        throw new Error("mail down");
      },
    });
    const id = await addQuietly(call, { email: "ada@example.com" });
    const res = await call("POST", `/${id}/resend`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { emailed: string }).emailed).toBe("failed");
    expect(JSON.parse(outcomes()[0]?.detail ?? "{}")).toMatchObject({ emailed: "failed" });
    expect((await call("POST", `/${id}/resend`)).status).toBe(429);
    expect(sent).toHaveLength(1);
  });

  it("says when this instance has no email set up, without taking the limit", async () => {
    const { call, audits, outcomes } = setup({ email: false });
    const id = await addQuietly(call, { email: "ada@example.com" });
    for (let i = 0; i < 2; i++) {
      const res = await call("POST", `/${id}/resend`);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { emailed: string }).emailed).toBe("not_configured");
    }
    expect(audits()).toHaveLength(0);
    expect(outcomes().map((row) => JSON.parse(row.detail))).toEqual([
      { emailed: "not_configured", via: "api-key" },
      { emailed: "not_configured", via: "api-key" },
    ]);
  });

  it("refuses with a 500 and sends nothing when the limit can't be taken", async () => {
    const { env, call, sent } = setup();
    const id = await addQuietly(call, { email: "ada@example.com" });
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("WHERE NOT EXISTS")) throw new Error("D1 unavailable");
      return prepare(sql);
    });
    const res = await call("POST", `/${id}/resend`);
    expect(res.status).toBe(500);
    expect(sent).toHaveLength(0);
  });

  it("refuses a used, withdrawn or GitHub invite, and sends nothing", async () => {
    const { env, call, sent, audits, outcomes } = setup();
    const used = await addQuietly(call, { email: "used@example.com" });
    await markSignupInviteAccepted(env.DB, used, "usr_someone");
    const usedRes = await call("POST", `/${used}/resend`);
    expect(usedRes.status).toBe(409);
    expect(((await usedRes.json()) as { code: string }).code).toBe("INVITE_USED");

    const withdrawn = await addQuietly(call, { email: "gone@example.com" });
    expect((await call("DELETE", `/${withdrawn}`)).status).toBe(200);
    expect((await call("POST", `/${withdrawn}/resend`)).status).toBe(404);

    const github = await addQuietly(call, { github: "grace-h" });
    const githubRes = await call("POST", `/${github}/resend`);
    expect(githubRes.status).toBe(409);
    expect(((await githubRes.json()) as { code: string }).code).toBe("INVITE_HAS_NO_EMAIL");

    expect((await call("POST", "/not-an-id/resend")).status).toBe(400);
    expect(sent).toHaveLength(0);
    expect(audits()).toHaveLength(0);
    expect(outcomes()).toHaveLength(0);
  });

  it("refuses a caller without admin access, a non-admin account and an agent", async () => {
    const admin = setup();
    const id = await addQuietly(admin.call, { email: "ada@example.com" });
    expect((await admin.call("POST", `/${id}/resend`, undefined, null)).status).toBe(403);
    expect((await admin.call("POST", `/${id}/resend`, undefined, crypto.randomUUID())).status).toBe(
      403,
    );
    expect(admin.sent).toHaveLength(0);

    // A signed-in account that is not ADMIN_EMAIL.
    const member = setup({ as: { userId: "usr_member" } });
    await member.env.DB.prepare(
      "INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)",
    )
      .bind("usr_member", "member@stratum.test", "member", crypto.randomUUID())
      .run();
    const memberInvite = (await createSignupInvite(member.env.DB, { email: "ada@example.com" })).id;
    expect((await member.call("POST", `/${memberInvite}/resend`, undefined, null)).status).toBe(
      403,
    );
    expect(member.sent).toHaveLength(0);

    // An agent is refused even when the admin key rides along.
    const agent = setup({ as: { agentId: "agt_test" } });
    const agentInvite = (await createSignupInvite(agent.env.DB, { email: "ada@example.com" })).id;
    const res = await agent.call("POST", `/${agentInvite}/resend`);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("AGENT_NOT_ALLOWED");
    expect(agent.sent).toHaveLength(0);
    expect(agent.audits()).toHaveLength(0);
  });
});
