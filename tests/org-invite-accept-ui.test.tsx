/**
 * Joining or declining an org invite from the dashboard (SI-246), and the
 * signed-in person's own invites over the API.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getOrgInviteForAccountEmail } from "../src/email/templates";
import worker from "../src/index";
import { createAgent } from "../src/storage/agents";
import {
  createOrgInvite,
  getOrgInvite,
  ORG_INVITE_TTL_MS,
  orgInviteState,
  withdrawOrgInvite,
} from "../src/storage/org-invites";
import { addOrgMember, createOrg, getOrgMemberRole } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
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
let otherOrgId: string;
const cookies = { eve: "", otto: "" };

async function session(userId: string): Promise<string> {
  const s = await createSession(env.DB, userId, logger, true, {});
  if (!s.success) throw s.error;
  return `stratum_session=${s.data.id}`;
}

async function request(
  method: string,
  path: string,
  opts: { cookie?: string; bearer?: string; origin?: boolean; accept?: string } = {},
): Promise<Response> {
  const headers = new Headers({ Accept: opts.accept ?? "text/html" });
  if (opts.cookie) headers.set("Cookie", opts.cookie);
  if (opts.bearer) headers.set("Authorization", `Bearer ${opts.bearer}`);
  if (method !== "GET" && opts.origin !== false) headers.set("Origin", ORIGIN);
  if (method !== "GET") headers.set("Content-Type", "application/x-www-form-urlencoded");
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      ...(method !== "GET" ? { body: "" } : {}),
      redirect: "manual",
    }),
    env,
    ctx,
  );
}

async function invite(
  email: string,
  opts: { org?: string; role?: "member" | "admin"; at?: Date } = {},
) {
  return createOrgInvite(
    env.DB,
    {
      orgId: opts.org ?? orgId,
      email,
      role: opts.role ?? "member",
      invitedBy: "usr_admin",
      limit: 10,
    },
    opts.at ?? new Date(),
  );
}

async function auditActions(): Promise<string[]> {
  const rows = raw.prepare("SELECT action FROM audit_log ORDER BY rowid").all() as {
    action: string;
  }[];
  return rows.map((row) => row.action);
}

beforeEach(async () => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  env = { DB: sqlite.db, STATE: makeFakeKV() } as unknown as Env;
  for (const [id, username, email] of [
    ["usr_admin", "ari", "ari@acme.test"],
    ["usr_eve", "eve", "eve@elsewhere.test"],
    ["usr_otto", "otto", "otto@elsewhere.test"],
  ] as const) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, email, username, await hashToken(`legacy-${id}`))
      .run();
  }
  const org = await createOrg(env.DB, logger, "usr_admin", "Acme", "acme");
  const other = await createOrg(env.DB, logger, "usr_admin", "Globex", "globex");
  if (!org.success || !other.success) throw new Error("org setup");
  orgId = org.data.id;
  otherOrgId = other.data.id;
  await addOrgMember(env.DB, logger, orgId, "usr_admin", "admin");
  // The sender of every invite here; an invite admits only while its sender
  // is in the org (SI-274).
  await addOrgMember(env.DB, logger, otherOrgId, "usr_admin", "admin");
  cookies.eve = await session("usr_eve");
  cookies.otto = await session("usr_otto");
});

describe("the dashboard's org invite notice", () => {
  it("shows an open invite to the person's own email, with Join and Decline", async () => {
    const sent = await invite("eve@elsewhere.test", { role: "admin" });
    const page = await (await request("GET", "/", { cookie: cookies.eve })).text();
    expect(page).toContain("@ari invited you to join <strong>acme</strong> as an admin.");
    expect(page).toContain(`action="/orgs/acme/invites/${sent.id}/join"`);
    expect(page).toContain(`action="/orgs/acme/invites/${sent.id}/decline"`);
  });

  it("doesn't offer an invite to another email, or one expired, used or withdrawn", async () => {
    await invite("otto@elsewhere.test");
    // Expired: listed as expired (SI-274), but never as one to join.
    await invite("eve@elsewhere.test", { at: new Date(Date.now() - ORG_INVITE_TTL_MS - 1000) });
    const withdrawn = await invite("eve@elsewhere.test", { org: otherOrgId });
    await withdrawOrgInvite(env.DB, withdrawn.id);
    const page = await (await request("GET", "/", { cookie: cookies.eve })).text();
    expect(page).not.toContain("invited you to join");

    // Used: joined, then the dashboard no longer offers it.
    const used = await invite("eve@elsewhere.test");
    const join = await request("POST", `/orgs/acme/invites/${used.id}/join`, {
      cookie: cookies.eve,
    });
    expect(join.status).toBe(303);
    const after = await (await request("GET", "/", { cookie: cookies.eve })).text();
    expect(after).not.toContain("invited you to join");
  });
});

describe("the dashboard's expired invites (SI-274)", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const expiredDaysAgo = (days: number) => new Date(Date.now() - ORG_INVITE_TTL_MS - days * DAY);

  it("shows an invite expired 3 days ago as expired, with no Join or Decline", async () => {
    const expired = await invite("eve@elsewhere.test", { at: expiredDaysAgo(3) });
    const page = await (await request("GET", "/", { cookie: cookies.eve })).text();
    expect(page).toContain("Your invite to join <strong>acme</strong> as a member expired");
    expect(page).toContain("Expired: ask @ari to send it again.");
    expect(page).not.toContain(`/invites/${expired.id}/join`);
    expect(page).not.toContain(`/invites/${expired.id}/decline`);
    expect(page).not.toContain("Join acme");
  });

  it("lists it after the open invites, each with its own buttons", async () => {
    await invite("eve@elsewhere.test", { at: expiredDaysAgo(3) });
    const open = await invite("eve@elsewhere.test", { org: otherOrgId });
    const page = await (await request("GET", "/", { cookie: cookies.eve })).text();
    expect(page).toContain(`action="/orgs/globex/invites/${open.id}/join"`);
    expect(page.indexOf("invited you to join <strong>globex</strong>")).toBeLessThan(
      page.indexOf("Expired: ask @ari"),
    );
  });

  it("still shows the open invites, with Join, when the expired read fails", async () => {
    await invite("eve@elsewhere.test", { at: expiredDaysAgo(3) });
    const open = await invite("eve@elsewhere.test", { org: otherOrgId });
    const real = env.DB;
    env.DB = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "prepare") return Reflect.get(target, prop, receiver);
        return (sql: string) => {
          if (sql.includes("FROM org_invites") && sql.includes("expires_at <= ?")) {
            throw new Error("D1 is down");
          }
          return target.prepare(sql);
        };
      },
    });
    const res = await request("GET", "/", { cookie: cookies.eve });
    env.DB = real;
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain("@ari invited you to join <strong>globex</strong> as a member.");
    expect(page).toContain(`action="/orgs/globex/invites/${open.id}/join"`);
    expect(page).toContain("Join globex");
    expect(page).not.toContain("Expired: ask @ari");
  });

  it("doesn't show one expired 40 days ago, a withdrawn one, or another person's", async () => {
    await invite("eve@elsewhere.test", { at: expiredDaysAgo(40) });
    const withdrawn = await invite("eve@elsewhere.test", {
      org: otherOrgId,
      at: expiredDaysAgo(3),
    });
    await withdrawOrgInvite(env.DB, withdrawn.id);
    await invite("otto@elsewhere.test", { at: expiredDaysAgo(3) });
    const page = await (await request("GET", "/", { cookie: cookies.eve })).text();
    expect(page).not.toContain("Expired: ask");
    expect(page).not.toContain("Your invite to join");
  });

  it("doesn't show one withdrawn before it expired", async () => {
    const withdrawn = await invite("eve@elsewhere.test", {
      at: new Date(Date.now() - ORG_INVITE_TTL_MS + DAY),
    });
    await withdrawOrgInvite(env.DB, withdrawn.id);
    raw
      .prepare("UPDATE org_invites SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 3 * DAY).toISOString(), withdrawn.id);
    const page = await (await request("GET", "/", { cookie: cookies.eve })).text();
    expect(page).not.toContain("Expired: ask");
  });

  it("can't be joined by posting to its Join route anyway", async () => {
    const expired = await invite("eve@elsewhere.test", { at: expiredDaysAgo(3) });
    const res = await request("POST", `/orgs/acme/invites/${expired.id}/join`, {
      cookie: cookies.eve,
    });
    expect(res.headers.get("Location")).toBe("/?invite=gone");
    const role = await getOrgMemberRole(env.DB, logger, orgId, "usr_eve");
    expect(role.success && role.data).toBeNull();
  });

  it("isn't listed by the API, which lists only invites that can be accepted", async () => {
    await invite("eve@elsewhere.test", { at: expiredDaysAgo(3) });
    const res = await request("GET", "/api/me/org-invites", {
      cookie: cookies.eve,
      accept: "application/json",
    });
    expect(((await res.json()) as { invites: unknown[] }).invites).toEqual([]);
  });
});

describe("Join", () => {
  it("makes the person a member with the invite's role and says so", async () => {
    const sent = await invite("eve@elsewhere.test", { role: "admin" });
    const res = await request("POST", `/orgs/acme/invites/${sent.id}/join`, {
      cookie: cookies.eve,
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/?joined=acme");
    const role = await getOrgMemberRole(env.DB, logger, orgId, "usr_eve");
    expect(role.success && role.data).toBe("admin");
    expect(await auditActions()).toContain("org_invite.accepted");
    const page = await (await request("GET", "/?joined=acme", { cookie: cookies.eve })).text();
    expect(page).toContain("You joined acme.");
  });

  it("accepts only the invite the card showed, not a newer one with another role", async () => {
    const shown = await invite("eve@elsewhere.test");
    await withdrawOrgInvite(env.DB, shown.id);
    await invite("eve@elsewhere.test", { role: "admin" });
    const res = await request("POST", `/orgs/acme/invites/${shown.id}/join`, {
      cookie: cookies.eve,
    });
    expect(res.headers.get("Location")).toBe("/?invite=gone");
    const role = await getOrgMemberRole(env.DB, logger, orgId, "usr_eve");
    expect(role.success && role.data).toBeNull();
  });

  it("says a failed lookup is an error, not that the invite is gone", async () => {
    const sent = await invite("eve@elsewhere.test");
    const real = env.DB;
    env.DB = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "prepare") return Reflect.get(target, prop, receiver);
        return (sql: string) => {
          if (sql.includes("FROM orgs WHERE slug")) throw new Error("D1 is down");
          return target.prepare(sql);
        };
      },
    });
    const res = await request("POST", `/orgs/acme/invites/${sent.id}/join`, {
      cookie: cookies.eve,
    });
    env.DB = real;
    // The org's IP allowlist check reads the org first and fails closed (503).
    expect(res.status).toBe(503);
    const stored = await getOrgInvite(env.DB, sent.id);
    expect(stored && orgInviteState(stored)).toBe("open");
  });

  it("doesn't let someone join on another person's invite", async () => {
    const sent = await invite("eve@elsewhere.test");
    const res = await request("POST", `/orgs/acme/invites/${sent.id}/join`, {
      cookie: cookies.otto,
    });
    expect(res.headers.get("Location")).toBe("/?invite=gone");
    const role = await getOrgMemberRole(env.DB, logger, orgId, "usr_otto");
    expect(role.success && role.data).toBeNull();
  });

  it("refuses, and the dashboard doesn't offer, an invite whose sender left the org (SI-274)", async () => {
    const sent = await invite("eve@elsewhere.test", { role: "admin" });
    const expired = await invite("eve@elsewhere.test", {
      org: otherOrgId,
      at: new Date(Date.now() - ORG_INVITE_TTL_MS - 3 * 24 * 60 * 60 * 1000),
    });
    const before = await (await request("GET", "/", { cookie: cookies.eve })).text();
    expect(before).toContain(`action="/orgs/acme/invites/${sent.id}/join"`);
    expect(before).toContain("Expired: ask @ari");
    // The sender's memberships are gone, the invites never withdrawn. They no
    // longer own the orgs either: an owner counts as in the org with or
    // without a member row (SI-436).
    raw.prepare("DELETE FROM org_members WHERE user_id = ?").run("usr_admin");
    raw.prepare("UPDATE orgs SET owner_id = ? WHERE owner_id = ?").run("usr_otto", "usr_admin");

    const page = await (await request("GET", "/", { cookie: cookies.eve })).text();
    expect(page).not.toContain("invited you to join");
    expect(page).not.toContain("Expired: ask @ari");
    const listed = await request("GET", "/api/me/org-invites", {
      cookie: cookies.eve,
      accept: "application/json",
    });
    expect(((await listed.json()) as { invites: unknown[] }).invites).toEqual([]);

    const res = await request("POST", `/orgs/acme/invites/${sent.id}/join`, {
      cookie: cookies.eve,
    });
    expect(res.headers.get("Location")).toBe("/?invite=gone");
    const role = await getOrgMemberRole(env.DB, logger, orgId, "usr_eve");
    expect(role.success && role.data).toBeNull();
    for (const id of [sent.id, expired.id]) {
      const stored = await getOrgInvite(env.DB, id);
      expect(stored?.acceptedAt).toBeNull();
      expect(stored?.withdrawnAt).toBeNull();
    }
  });

  it("won't say 'You joined' from a crafted link for an org the person isn't in", async () => {
    const page = await (await request("GET", "/?joined=acme", { cookie: cookies.otto })).text();
    expect(page).not.toContain("You joined");
  });
});

describe("Decline", () => {
  it("closes the invite, audits it as declined and hides the notice", async () => {
    const sent = await invite("eve@elsewhere.test");
    const res = await request("POST", `/orgs/acme/invites/${sent.id}/decline`, {
      cookie: cookies.eve,
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/?declined=1");
    const stored = await getOrgInvite(env.DB, sent.id);
    expect(stored && orgInviteState(stored)).toBe("withdrawn");
    const actions = await auditActions();
    expect(actions).toContain("org_invite.declined");
    expect(actions).not.toContain("org_invite.withdrawn");
    const page = await (await request("GET", "/?declined=1", { cookie: cookies.eve })).text();
    expect(page).toContain("You declined the invite.");
    expect(page).not.toContain("invited you to join");
  });

  it("can't decline another person's invite, or one through the wrong org", async () => {
    const sent = await invite("eve@elsewhere.test");
    expect(
      (
        await request("POST", `/orgs/acme/invites/${sent.id}/decline`, { cookie: cookies.otto })
      ).headers.get("Location"),
    ).toBe("/?invite=gone");
    expect(
      (
        await request("POST", `/orgs/globex/invites/${sent.id}/decline`, { cookie: cookies.eve })
      ).headers.get("Location"),
    ).toBe("/?invite=gone");
    const stored = await getOrgInvite(env.DB, sent.id);
    expect(stored && orgInviteState(stored)).toBe("open");
  });

  it("refuses a cross-site post and changes nothing", async () => {
    const sent = await invite("eve@elsewhere.test");
    const decline = await request("POST", `/orgs/acme/invites/${sent.id}/decline`, {
      cookie: cookies.eve,
      origin: false,
    });
    expect(decline.status).toBe(403);
    const join = await request("POST", `/orgs/acme/invites/${sent.id}/join`, {
      cookie: cookies.eve,
      origin: false,
    });
    expect(join.status).toBe(403);
    const stored = await getOrgInvite(env.DB, sent.id);
    expect(stored && orgInviteState(stored)).toBe("open");
  });

  it("refuses an agent credential", async () => {
    const sent = await invite("eve@elsewhere.test");
    const agent = await createAgent(env.DB, "usr_eve", "bot", logger);
    if (!agent.success) throw agent.error;
    const res = await request("POST", `/orgs/acme/invites/${sent.id}/decline`, {
      bearer: agent.data.plaintext,
      origin: false,
    });
    expect(res.status).toBe(404);
    const stored = await getOrgInvite(env.DB, sent.id);
    expect(stored && orgInviteState(stored)).toBe("open");
  });
});

describe("GET /api/me/org-invites", () => {
  it("lists only the signed-in account's own open invites", async () => {
    const sent = await invite("eve@elsewhere.test", { role: "admin" });
    await invite("otto@elsewhere.test");
    const res = await request("GET", "/api/me/org-invites", {
      cookie: cookies.eve,
      accept: "application/json",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      invites: { id: string; org: string; role: string; invitedBy: string }[];
    };
    expect(body.invites).toEqual([
      expect.objectContaining({ id: sent.id, org: "acme", role: "admin", invitedBy: "ari" }),
    ]);
  });

  it("refuses an agent credential", async () => {
    await invite("eve@elsewhere.test");
    const agent = await createAgent(env.DB, "usr_eve", "bot", logger);
    if (!agent.success) throw agent.error;
    const res = await request("GET", "/api/me/org-invites", {
      bearer: agent.data.plaintext,
      accept: "application/json",
    });
    expect(res.status).toBe(401);
  });
});

describe("the invite email for an existing account", () => {
  it("links to the dashboard and keeps the MCP tool as a second way", () => {
    const email = getOrgInviteForAccountEmail({
      orgSlug: "acme",
      invitedBy: "ari",
      dashboardUrl: "https://stratum.test/",
    });
    expect(email.text).toContain("choose Join on your dashboard: https://stratum.test/");
    expect(email.text).toContain("stratum_accept_org_invite");
    expect(email.html).toContain('href="https://stratum.test/"');
  });
});
