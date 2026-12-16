import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkSignupAdmission,
  claimSignupAdmission,
  recordSignupAdmission,
  releaseSignupAdmission,
} from "../src/beta/signup-access";
import { signupInvitesRouter } from "../src/routes/signup-invites";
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
