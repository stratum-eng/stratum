/**
 * The sign-up invites page for the instance admin (SI-221): who can open it,
 * and listing, adding and withdrawing invites through it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { createOrgInvite, getOrgInvite } from "../src/storage/org-invites";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import {
  createSignupInvite,
  listSignupInvites,
  markSignupInviteAccepted,
} from "../src/storage/signup-invites";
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
const ADMIN_EMAIL = "admin@stratum.test";
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
const cookies = { admin: "", member: "" };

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

beforeEach(async () => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  env = {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    ADMIN_EMAIL,
    SIGNUP_MODE: "invite-only",
  } as unknown as Env;
  for (const [id, username, email] of [
    ["usr_admin", "boss", ADMIN_EMAIL],
    ["usr_member", "member", "member@stratum.test"],
  ] as const) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, email, username, await hashToken(`legacy-${id}`))
      .run();
  }
  cookies.admin = await session("usr_admin");
  cookies.member = await session("usr_member");
});

describe("who can open the invites page", () => {
  it("is a 404 for a signed-out visitor and a signed-in non-admin", async () => {
    for (const cookie of ["", cookies.member]) {
      const res = await get("/admin/invites", cookie);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("Sign-up invites");
    }
  });

  it("refuses a non-admin's add and withdraw with a 404, and changes nothing", async () => {
    const invite = await createSignupInvite(env.DB, { email: "keep@example.com" });
    expect(
      (await post("/admin/invites", cookies.member, { invitee: "x@example.com" })).status,
    ).toBe(404);
    expect((await post(`/admin/invites/${invite.id}/withdraw`, "")).status).toBe(404);
    const left = await listSignupInvites(env.DB);
    expect(left.map((row) => row.email)).toEqual(["keep@example.com"]);
  });

  it("refuses a form post that is not same-origin", async () => {
    const res = await post(
      "/admin/invites",
      cookies.admin,
      { invitee: "x@example.com" },
      { origin: false },
    );
    expect(res.status).toBe(403);
    expect(await listSignupInvites(env.DB)).toEqual([]);
  });
});

describe("the admin's invites page", () => {
  it("lists used and unused invites, newest first, with who added them", async () => {
    const used = await createSignupInvite(
      env.DB,
      { email: "used@example.com", note: "first team", invitedBy: "usr_admin" },
      new Date("2026-12-01T10:00:00.000Z"),
    );
    await markSignupInviteAccepted(env.DB, used.id, "usr_member");
    await createSignupInvite(
      env.DB,
      { githubLogin: "grace-h", invitedBy: "admin-api-key" },
      new Date("2026-12-02T10:00:00.000Z"),
    );

    const res = await get("/admin/invites", cookies.admin);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Sign-up invites");
    expect(html.indexOf("@grace-h")).toBeLessThan(html.indexOf("used@example.com"));
    expect(html).toContain("first team");
    expect(html).toContain("@boss");
    expect(html).toContain("Admin API key");
    expect(html).toContain("Not used");
    // Only the unused invite can be withdrawn.
    expect(html.match(/>Withdraw</g)?.length).toBe(1);
  });

  it("adds an email invite and shows it in the list", async () => {
    const res = await post("/admin/invites", cookies.admin, {
      invitee: " New@Example.com ",
      note: "design partner",
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(
      "/admin/invites?added=new%40example.com&emailed=skipped",
    );

    const [invite] = await listSignupInvites(env.DB);
    expect(invite).toMatchObject({
      email: "new@example.com",
      note: "design partner",
      invitedBy: "usr_admin",
    });
    const audit = raw
      .prepare("SELECT action, actor_id FROM audit_log WHERE subject = ?")
      .all(invite?.id ?? "");
    expect(audit).toEqual([{ action: "signup_invite.created", actor_id: "usr_admin" }]);

    const page = await (
      await get("/admin/invites?added=new%40example.com&emailed=skipped", cookies.admin)
    ).text();
    expect(page).toContain("Invited new@example.com.");
    expect(page).toContain("design partner");
  });

  it("adds a GitHub login with or without its @", async () => {
    expect((await post("/admin/invites", cookies.admin, { invitee: "@Ada-L" })).status).toBe(303);
    const [invite] = await listSignupInvites(env.DB);
    expect(invite).toMatchObject({ email: null, githubLogin: "ada-l" });
  });

  it("re-renders with the reason and the typed value when the invite is refused", async () => {
    const bad = await post("/admin/invites", cookies.admin, { invitee: "not an email@" });
    expect(bad.status).toBe(400);
    const html = await bad.text();
    expect(html).toContain("Not a valid email address.");
    expect(html).toContain('value="not an email@"');
    const login = await post("/admin/invites", cookies.admin, { invitee: "bad_login" });
    expect(login.status).toBe(400);
    expect(await login.text()).toContain("Not a valid GitHub login.");
    const empty = await post("/admin/invites", cookies.admin, { invitee: "  " });
    expect(await empty.text()).toContain("Enter an email address or a GitHub login.");

    await createSignupInvite(env.DB, { email: "dup@example.com" });
    const dup = await post("/admin/invites", cookies.admin, { invitee: "DUP@example.com" });
    expect(dup.status).toBe(409);
    expect(await dup.text()).toContain("DUP@example.com is already invited.");
    expect(await listSignupInvites(env.DB)).toHaveLength(1);
  });

  it("asks before withdrawing, then removes the invite", async () => {
    const invite = await createSignupInvite(env.DB, { email: "gone@example.com" });
    const confirm = await (await get(`/admin/invites?withdraw=${invite.id}`, cookies.admin)).text();
    expect(confirm).toContain("Withdraw the invite for gone@example.com?");
    expect(confirm).toContain(`action="/admin/invites/${invite.id}/withdraw"`);

    const res = await post(`/admin/invites/${invite.id}/withdraw`, cookies.admin);
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/admin/invites?withdrawn=1");
    expect(await listSignupInvites(env.DB)).toEqual([]);
    const page = await (await get("/admin/invites?withdrawn=1", cookies.admin)).text();
    expect(page).toContain("Invite withdrawn.");
    expect(page).not.toContain("gone@example.com");
  });

  it("keeps an invite that is used between the check and the delete", async () => {
    const invite = await createSignupInvite(env.DB, { email: "race@example.com" });
    // The sign-up takes the invite after the page has read it as unused.
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("DELETE FROM signup_invites")) {
        raw
          .prepare("UPDATE signup_invites SET accepted_at = ?, accepted_user_id = ? WHERE id = ?")
          .run(new Date().toISOString(), "usr_member", invite.id);
      }
      return prepare(sql);
    });
    const res = await post(`/admin/invites/${invite.id}/withdraw`, cookies.admin);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("was used or closed just now, so it stays.");
    expect(await listSignupInvites(env.DB)).toHaveLength(1);
  });

  it("keeps a used invite: no confirm card, and a withdraw post is refused", async () => {
    const invite = await createSignupInvite(env.DB, { email: "used@example.com" });
    await markSignupInviteAccepted(env.DB, invite.id, "usr_member");
    const page = await (await get(`/admin/invites?withdraw=${invite.id}`, cookies.admin)).text();
    expect(page).not.toContain("Withdraw the invite for");

    const res = await post(`/admin/invites/${invite.id}/withdraw`, cookies.admin);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("was already used, so it stays.");
    expect(await listSignupInvites(env.DB)).toHaveLength(1);
  });
});

describe("emailing from the invites page (SI-222)", () => {
  it("emails the person when the box is ticked, and says so", async () => {
    const send = vi.fn(async () => undefined);
    Object.assign(env, { EMAIL: { send }, EMAIL_FROM_ADDRESS: "noreply@stratum.test" });
    const res = await post("/admin/invites", cookies.admin, {
      invitee: "ada@example.com",
      notify: "on",
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/admin/invites?added=ada%40example.com&emailed=sent");
    expect(send).toHaveBeenCalledTimes(1);
    const page = await (await get(res.headers.get("Location") ?? "", cookies.admin)).text();
    expect(page).toContain("Invited ada@example.com and emailed them the sign-up link.");
  });

  it("sends nothing with the box cleared, and says when sending failed", async () => {
    const send = vi.fn(async () => {
      throw new Error("mail down");
    });
    Object.assign(env, { EMAIL: { send }, EMAIL_FROM_ADDRESS: "noreply@stratum.test" });
    await post("/admin/invites", cookies.admin, { invitee: "quiet@example.com" });
    expect(send).not.toHaveBeenCalled();

    const res = await post("/admin/invites", cookies.admin, {
      invitee: "ada@example.com",
      notify: "on",
    });
    expect(res.headers.get("Location")).toContain("emailed=failed");
    expect(await listSignupInvites(env.DB)).toHaveLength(2);
    const page = await (await get(res.headers.get("Location") ?? "", cookies.admin)).text();
    expect(page).toContain("but the email could not be sent. Tell them yourself.");
  });
});

describe("org invites on the page (SI-239)", () => {
  it("lists an org's invite with its org and role, and withdraws it", async () => {
    const org = await createOrg(env.DB, logger, "usr_member", "Acme", "acme");
    if (!org.success) throw org.error;
    // An invite's sender has to be in the org (SI-280).
    await addOrgMember(env.DB, logger, org.data.id, "usr_member", "admin");
    const invite = await createOrgInvite(env.DB, {
      orgId: org.data.id,
      email: "teammate@acme.test",
      role: "admin",
      invitedBy: "usr_member",
      limit: 10,
    });
    const page = await (await get("/admin/invites", cookies.admin)).text();
    expect(page).toContain("teammate@acme.test");
    expect(page).toContain("Org acme, as admin");
    expect(page).toContain("@member");

    const confirm = await (await get(`/admin/invites?withdraw=${invite.id}`, cookies.admin)).text();
    expect(confirm).toContain("Withdraw the invite for teammate@acme.test?");
    const res = await post(`/admin/invites/${invite.id}/withdraw`, cookies.admin);
    expect(res.status).toBe(303);
    expect((await getOrgInvite(env.DB, invite.id))?.withdrawnAt).not.toBeNull();

    const after = await (await get("/admin/invites", cookies.admin)).text();
    expect(after).toContain("Withdrawn");
    // A withdrawn invite has no withdraw link and can't be withdrawn again.
    expect(after).not.toContain(`?withdraw=${invite.id}`);
    expect((await post(`/admin/invites/${invite.id}/withdraw`, cookies.admin)).status).toBe(409);
    const actions = (raw.prepare("SELECT action FROM audit_log").all() as { action: string }[]).map(
      (row) => row.action,
    );
    expect(actions).toContain("org_invite.withdrawn");
  });
});

describe("resending from the invites page (SI-275)", () => {
  it("shows Resend only on unused email invites", async () => {
    const open = await createSignupInvite(env.DB, { email: "open@example.com" });
    const used = await createSignupInvite(env.DB, { email: "used@example.com" });
    await markSignupInviteAccepted(env.DB, used.id, "usr_member");
    const github = await createSignupInvite(env.DB, { githubLogin: "grace-h" });
    const org = await createOrg(env.DB, logger, "usr_member", "Acme", "acme");
    if (!org.success) throw org.error;
    // An invite's sender has to be in the org (SI-280).
    await addOrgMember(env.DB, logger, org.data.id, "usr_member", "admin");
    const orgInvite = await createOrgInvite(env.DB, {
      orgId: org.data.id,
      email: "teammate@acme.test",
      role: "member",
      invitedBy: "usr_member",
      limit: 10,
    });

    const html = await (await get("/admin/invites", cookies.admin)).text();
    expect(html.match(/>Resend</g)?.length).toBe(1);
    expect(html).toContain(`action="/admin/invites/${open.id}/resend"`);
    for (const id of [used.id, github.id, orgInvite.id]) {
      expect(html).not.toContain(`/admin/invites/${id}/resend`);
    }
  });

  it("resends, says so, and refuses a second resend within 10 minutes", async () => {
    const send = vi.fn(async () => undefined);
    Object.assign(env, { EMAIL: { send }, EMAIL_FROM_ADDRESS: "noreply@stratum.test" });
    const invite = await createSignupInvite(env.DB, { email: "ada@example.com" });

    const res = await post(`/admin/invites/${invite.id}/resend`, cookies.admin);
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(
      "/admin/invites?resent=ada%40example.com&emailed=sent",
    );
    expect(send).toHaveBeenCalledTimes(1);
    const page = await (await get(res.headers.get("Location") ?? "", cookies.admin)).text();
    expect(page).toContain("Emailed ada@example.com the sign-up link again.");
    const audit = raw
      .prepare("SELECT action, actor_id, detail FROM audit_log WHERE subject = ? ORDER BY rowid")
      .all(invite.id) as { action: string; actor_id: string; detail: string }[];
    expect(audit).toEqual([
      {
        action: "signup_invite.resent",
        actor_id: "usr_admin",
        detail: JSON.stringify({ via: "page" }),
      },
      {
        action: "signup_invite.resend_outcome",
        actor_id: "usr_admin",
        detail: JSON.stringify({ emailed: "sent", via: "page" }),
      },
    ]);

    const again = await post(`/admin/invites/${invite.id}/resend`, cookies.admin);
    expect(again.status).toBe(429);
    expect(await again.text()).toContain("That invite was emailed in the last 10 minutes.");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("resends again once 10 minutes have passed, and sends one email for two racing posts", async () => {
    const send = vi.fn(async () => undefined);
    Object.assign(env, { EMAIL: { send }, EMAIL_FROM_ADDRESS: "noreply@stratum.test" });
    const invite = await createSignupInvite(env.DB, { email: "ada@example.com" });

    const racing = await Promise.all([
      post(`/admin/invites/${invite.id}/resend`, cookies.admin),
      post(`/admin/invites/${invite.id}/resend`, cookies.admin),
    ]);
    expect(racing.map((r) => r.status).sort()).toEqual([303, 429]);
    expect(send).toHaveBeenCalledTimes(1);

    // Move that resend 11 minutes into the past; the append-only trigger is
    // set aside for this one rewrite.
    raw.exec("DROP TRIGGER audit_log_no_update");
    raw
      .prepare("UPDATE audit_log SET created_at = ? WHERE action = ? AND subject = ?")
      .run(new Date(Date.now() - 11 * 60 * 1000).toISOString(), "signup_invite.resent", invite.id);
    expect((await post(`/admin/invites/${invite.id}/resend`, cookies.admin)).status).toBe(303);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("takes no limit when this instance has no email set up", async () => {
    const invite = await createSignupInvite(env.DB, { email: "ada@example.com" });
    for (let i = 0; i < 2; i++) {
      const res = await post(`/admin/invites/${invite.id}/resend`, cookies.admin);
      expect(res.status).toBe(303);
      expect(res.headers.get("Location")).toContain("emailed=not_configured");
    }
    const reserved = raw
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ? AND subject = ?")
      .get("signup_invite.resent", invite.id) as { n: number };
    expect(reserved.n).toBe(0);
  });

  it("refuses a used invite with a plain message", async () => {
    const invite = await createSignupInvite(env.DB, { email: "used@example.com" });
    await markSignupInviteAccepted(env.DB, invite.id, "usr_member");
    const res = await post(`/admin/invites/${invite.id}/resend`, cookies.admin);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("That invite was already used");
  });

  it("is a 404 for a non-admin and refuses a post that is not same-origin", async () => {
    const send = vi.fn(async () => undefined);
    Object.assign(env, { EMAIL: { send }, EMAIL_FROM_ADDRESS: "noreply@stratum.test" });
    const invite = await createSignupInvite(env.DB, { email: "ada@example.com" });
    expect((await post(`/admin/invites/${invite.id}/resend`, cookies.member)).status).toBe(404);
    expect((await post(`/admin/invites/${invite.id}/resend`, "")).status).toBe(404);
    expect(
      (await post(`/admin/invites/${invite.id}/resend`, cookies.admin, {}, { origin: false }))
        .status,
    ).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });
});
