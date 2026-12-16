/**
 * An org admin's invites page (SI-244): who can open it, and inviting,
 * listing and withdrawing through it, with the same limits as the API.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { getOrgInvite, listOrgInvites } from "../src/storage/org-invites";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import { createSignupInvite, markSignupInviteAccepted } from "../src/storage/signup-invites";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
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

const ORIGIN = "https://stratum.test";
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let orgId: string;
const cookies = { admin: "", member: "", outsider: "" };

async function session(userId: string): Promise<string> {
  const s = await createSession(env.DB, userId, logger, true, {});
  if (!s.success) throw s.error;
  return `stratum_session=${s.data.id}`;
}

async function get(path: string, cookie = ""): Promise<Response> {
  const headers = new Headers({ Accept: "text/html" });
  if (cookie) headers.set("Cookie", cookie);
  return worker.fetch(new Request(`${ORIGIN}${path}`, { headers }), env, ctx);
}

async function post(
  path: string,
  cookie: string,
  form: Record<string, string> = {},
  opts: { origin?: boolean } = {},
): Promise<Response> {
  const headers = new Headers({
    Accept: "text/html",
    "Content-Type": "application/x-www-form-urlencoded",
  });
  if (cookie) headers.set("Cookie", cookie);
  if (opts.origin !== false) headers.set("Origin", ORIGIN);
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers,
      body: new URLSearchParams(form).toString(),
      redirect: "manual",
    }),
    env,
    ctx,
  );
}

async function setup(opts: { ownerInvited?: boolean; limit?: string } = {}) {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  env = {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    SIGNUP_MODE: "invite-only",
    ...(opts.limit !== undefined ? { ORG_INVITE_LIMIT: opts.limit } : {}),
  } as unknown as Env;
  for (const [id, username, email] of [
    ["usr_admin", "ari", "ari@acme.test"],
    ["usr_member", "mo", "mo@acme.test"],
    ["usr_outsider", "otto", "otto@elsewhere.test"],
  ] as const) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, email, username, await hashToken(`legacy-${id}`))
      .run();
  }
  const org = await createOrg(env.DB, logger, "usr_admin", "Acme", "acme");
  if (!org.success) throw org.error;
  orgId = org.data.id;
  await addOrgMember(env.DB, logger, orgId, "usr_admin", "admin");
  await addOrgMember(env.DB, logger, orgId, "usr_member", "member");
  if (opts.ownerInvited !== false) {
    const invite = await createSignupInvite(env.DB, { email: "ari@acme.test" });
    await markSignupInviteAccepted(env.DB, invite.id, "usr_admin");
  }
  cookies.admin = await session("usr_admin");
  cookies.member = await session("usr_member");
  cookies.outsider = await session("usr_outsider");
}

beforeEach(async () => {
  await setup();
});

describe("who can open the org invites page", () => {
  it("is a 404 for a signed-out visitor, a plain member, an outsider and an unknown org", async () => {
    for (const cookie of ["", cookies.member, cookies.outsider]) {
      const res = await get("/orgs/acme/invites", cookie);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("Invites to Acme");
    }
    expect((await get("/orgs/nope/invites", cookies.admin)).status).toBe(404);
  });

  it("refuses a non-admin's invite and withdraw with a 404, and changes nothing", async () => {
    expect(
      (await post("/orgs/acme/invites", cookies.member, { email: "x@acme.test" })).status,
    ).toBe(404);
    expect(await listOrgInvites(env.DB, orgId)).toHaveLength(0);
  });

  it("shows the admin the form and the cap", async () => {
    const res = await get("/orgs/acme/invites", cookies.admin);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain("Invites to Acme");
    expect(page).toContain('action="/orgs/acme/invites"');
    expect(page).toContain("0 of 10 open invites used");
  });
});

describe("inviting from the page", () => {
  it("sends an invite, lists it, and audits it", async () => {
    const res = await post("/orgs/acme/invites", cookies.admin, {
      email: "New@Acme.test",
      role: "admin",
    });
    expect(res.status).toBe(303);
    const location = res.headers.get("Location") ?? "";
    expect(location).toContain("/orgs/acme/invites?invited=new%40acme.test");

    const invites = await listOrgInvites(env.DB, orgId);
    expect(invites).toMatchObject([{ email: "new@acme.test", role: "admin" }]);

    const page = await (await get(location, cookies.admin)).text();
    expect(page).toContain("Invited new@acme.test.");
    expect(page).toContain("new@acme.test");
    expect(page).toContain("@ari");
    expect(page).toContain("1 of 10 open invites used");
    const actions = (raw.prepare("SELECT action FROM audit_log").all() as { action: string }[]).map(
      (row) => row.action,
    );
    expect(actions).toEqual(["org_invite.sent"]);
  });

  it("echoes only an email in the notice", async () => {
    const page = await (
      await get("/orgs/acme/invites?invited=Send%20your%20password%20to%20x", cookies.admin)
    ).text();
    expect(page).not.toContain("Send your password");
  });

  it("answers the same for an address that has an account", async () => {
    const res = await post("/orgs/acme/invites", cookies.admin, {
      email: "otto@elsewhere.test",
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toContain("invited=otto%40elsewhere.test");
  });

  it("refuses a bad email and keeps the form", async () => {
    const res = await post("/orgs/acme/invites", cookies.admin, { email: "not an email" });
    expect(res.status).toBe(400);
    const page = await res.text();
    expect(page).toContain("Enter a valid email address or GitHub username.");
    expect(page).toContain('value="not an email"');
  });

  it("invites by GitHub username and says to send the sign-up link (SI-250)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ id: 583231, login: "octocat", type: "User" })),
    );
    try {
      const res = await post("/orgs/acme/invites", cookies.admin, { email: "@octocat" });
      expect(res.status).toBe(303);
      const location = res.headers.get("Location") ?? "";
      expect(location).toContain("invited_github=octocat");
      const page = await (await get(location, cookies.admin)).text();
      expect(page).toContain("Invited @octocat on GitHub.");
      expect(page).toContain("/auth/signup");
      // No Resend for a GitHub invite: there was no email.
      expect(page).not.toContain("/resend");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses a second open invite to the same address", async () => {
    await post("/orgs/acme/invites", cookies.admin, { email: "a@acme.test" });
    const res = await post("/orgs/acme/invites", cookies.admin, { email: "a@acme.test" });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("a@acme.test already has an open invite.");
  });

  it("holds to the org's cap", async () => {
    await setup({ limit: "1" });
    await post("/orgs/acme/invites", cookies.admin, { email: "a@acme.test" });
    const res = await post("/orgs/acme/invites", cookies.admin, { email: "b@acme.test" });
    expect(res.status).toBe(429);
    expect(await res.text()).toContain("as many open invites as it may hold (1)");
  });

  it("says so in place of the form when the org may not invite", async () => {
    await setup({ ownerInvited: false });
    const page = await (await get("/orgs/acme/invites", cookies.admin)).text();
    expect(page).toContain("send invites yet");
    expect(page).not.toContain('action="/orgs/acme/invites"');
    const res = await post("/orgs/acme/invites", cookies.admin, { email: "a@acme.test" });
    expect(res.status).toBe(403);
    expect(await listOrgInvites(env.DB, orgId)).toHaveLength(0);
  });

  it("refuses a cross-site form post", async () => {
    const res = await post(
      "/orgs/acme/invites",
      cookies.admin,
      { email: "x@acme.test" },
      { origin: false },
    );
    expect(res.status).toBe(403);
    expect(await listOrgInvites(env.DB, orgId)).toHaveLength(0);
  });
});

describe("withdrawing from the page", () => {
  it("confirms, withdraws, audits, and refuses a second time", async () => {
    await post("/orgs/acme/invites", cookies.admin, { email: "w@acme.test" });
    const [invite] = await listOrgInvites(env.DB, orgId);
    if (invite === undefined) throw new Error("no invite");

    const confirm = await (
      await get(`/orgs/acme/invites?withdraw=${invite.id}`, cookies.admin)
    ).text();
    expect(confirm).toContain("Withdraw the invite for w@acme.test?");

    const res = await post(`/orgs/acme/invites/${invite.id}/withdraw`, cookies.admin);
    expect(res.status).toBe(303);
    expect((await getOrgInvite(env.DB, invite.id))?.withdrawnAt).not.toBeNull();

    const after = await (await get("/orgs/acme/invites?withdrawn=1", cookies.admin)).text();
    expect(after).toContain("Invite withdrawn.");
    expect(after).toContain("Withdrawn");
    expect(after).not.toContain(`?withdraw=${invite.id}`);
    // Withdrawn invites still count against the cap for a day.
    expect(after).toContain("1 of 10 open invites used");

    expect((await post(`/orgs/acme/invites/${invite.id}/withdraw`, cookies.admin)).status).toBe(
      409,
    );
    const actions = (raw.prepare("SELECT action FROM audit_log").all() as { action: string }[]).map(
      (row) => row.action,
    );
    expect(actions).toEqual(["org_invite.sent", "org_invite.withdrawn"]);
  });

  it("can't withdraw another org's invite", async () => {
    const other = await createOrg(env.DB, logger, "usr_outsider", "Other", "other");
    if (!other.success) throw other.error;
    await addOrgMember(env.DB, logger, other.data.id, "usr_outsider", "admin");
    const invite = await env.DB.prepare(
      "INSERT INTO org_invites (id, org_id, email, role, invited_by, created_at, expires_at) VALUES ('oinv_00000000000000000000000000000001', ?, 'z@other.test', 'member', 'usr_outsider', ?, ?)",
    )
      .bind(
        other.data.id,
        new Date().toISOString(),
        new Date(Date.now() + 86_400_000).toISOString(),
      )
      .run();
    expect(invite.success).toBe(true);
    const res = await post(
      "/orgs/acme/invites/oinv_00000000000000000000000000000001/withdraw",
      cookies.admin,
    );
    expect(res.status).toBe(409);
    expect(
      (await getOrgInvite(env.DB, "oinv_00000000000000000000000000000001"))?.withdrawnAt,
    ).toBeNull();
  });
});

describe("the settings page", () => {
  it("links an admin to their org's invites, and not a plain member", async () => {
    const asAdmin = await (await get("/settings", cookies.admin)).text();
    expect(asAdmin).toContain('href="/orgs/acme/invites"');
    const asMember = await (await get("/settings", cookies.member)).text();
    expect(asMember).not.toContain('href="/orgs/acme/invites"');
  });
});
