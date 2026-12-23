/**
 * An org's owner always has a member row, and an owner without one (older
 * data) is still treated as the admin they are (SI-436):
 * - creating an org writes the org and the owner's admin row together, so a
 *   failed member write leaves no org behind;
 * - the GitHub App setup page's owner picker and the settings org list offer
 *   the org to its owner even with no member row;
 * - that owner can send an invite over the API and the org's invites page,
 *   and an invite they sent can be accepted;
 * - a plain member still sees neither picker entry and can't invite.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { createOrgForUser } from "../src/routes/orgs";
import { createApiToken } from "../src/storage/api-tokens";
import {
  addOrgMember,
  createOrg,
  listAdminOrgsForUser,
  listOrgsForUser,
  removeOrgMember,
} from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ component: "org-owner-member-row" });
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;
const { db, raw } = makeSqliteD1();
const kv = makeFakeKV();
const env = (): Env =>
  ({
    DB: db,
    STATE: kv,
    ARTIFACTS: {},
    GITHUB_APP_CLIENT_ID: "Iv1.stub",
    GITHUB_APP_CLIENT_SECRET: "stub-secret",
  }) as unknown as Env;

type Who = "owner" | "member" | "invitee";
const creds: Record<Who, { token: string; cookie: string }> = {
  owner: { token: "", cookie: "" },
  member: { token: "", cookie: "" },
  invitee: { token: "", cookie: "" },
};
let orgId = "";

const originalFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeAll(async () => {
  // Nothing here should leave the process.
  globalThis.fetch = vi.fn(async () => new Response("unexpected", { status: 599 })) as never;
  const githubIds: Record<Who, string> = { owner: "1001", member: "1002", invitee: "1003" };
  for (const who of ["owner", "member", "invitee"] as const) {
    raw
      .prepare(
        "INSERT INTO users (id, email, username, token_hash, github_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        `usr_${who}`,
        `${who}@example.com`,
        who,
        await hashToken(`legacy-${who}`),
        githubIds[who],
      );
  }
  const org = await createOrg(db, logger, "usr_owner", "Acme", "acme");
  if (!org.success) throw org.error;
  orgId = org.data.id;
  await addOrgMember(db, logger, orgId, "usr_member", "member");
  // The owner's member row is gone, the state SI-436 found older orgs in.
  raw.prepare("DELETE FROM org_members WHERE org_id = ? AND user_id = 'usr_owner'").run(orgId);

  // An installation the GitHub webhook recorded, so the setup page shows its
  // link form (and with it the owner picker) when asked for it by number.
  raw
    .prepare(
      `INSERT INTO github_app_installations
         (installation_id, account_login, account_id, account_type, installer_github_id)
       VALUES (777, 'acme', '99', 'Organization', '4242')`,
    )
    .run();

  for (const who of ["owner", "member", "invitee"] as const) {
    const token = await createApiToken(db, logger, {
      userId: `usr_${who}`,
      name: `t-${who}`,
      scope: "read_write",
    });
    if (!token.success) throw token.error;
    const session = await createSession(db, `usr_${who}`, logger);
    if (!session.success) throw session.error;
    creds[who] = { token: token.data.plaintext, cookie: `stratum_session=${session.data.id}` };
  }
});

function api(who: Who, method: string, path: string, body?: unknown) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        Origin: "http://localhost",
        Authorization: `Bearer ${creds[who].token}`,
        "Content-Type": "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env(),
    ctx,
  );
}

function page(who: Who, path: string) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      headers: { Cookie: creds[who].cookie, Accept: "text/html" },
    }),
    env(),
    ctx,
  );
}

function form(who: Who, path: string, fields: Record<string, string>) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: {
        Origin: "http://localhost",
        Cookie: creds[who].cookie,
        Accept: "text/html",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
      redirect: "manual",
    }),
    env(),
    ctx,
  );
}

function openInviteCount(email: string): number {
  const row = raw
    .prepare(
      `SELECT COUNT(*) AS n FROM org_invites
        WHERE org_id = ? AND email = ? AND accepted_at IS NULL AND withdrawn_at IS NULL`,
    )
    .get(orgId, email) as { n: number };
  return Number(row.n);
}

describe("creating an org", () => {
  it("writes the owner's admin member row with the org", async () => {
    const created = await createOrg(db, logger, "usr_member", "Globex", "globex");
    if (!created.success) throw created.error;
    const row = raw
      .prepare("SELECT role FROM org_members WHERE org_id = ? AND user_id = 'usr_member'")
      .get(created.data.id) as { role: string } | undefined;
    expect(row?.role).toBe("admin");
  });

  it("leaves no org behind when the member write fails", async () => {
    // The owner's member insert fails inside the database; anything else runs.
    const failing = {
      ...db,
      batch: db.batch.bind(db),
      prepare: (sql: string) => {
        if (!/INSERT INTO org_members/i.test(sql)) return db.prepare(sql);
        const fail = () => {
          throw new Error("member write failed");
        };
        const stmt = { batchResult: fail, run: fail, all: fail, first: fail };
        return { ...stmt, bind: () => stmt };
      },
    } as unknown as D1Database;

    const outcome = await createOrgForUser({ DB: failing, STATE: kv }, logger, "usr_member", {
      name: "Initech",
      slug: "initech",
    });
    expect(outcome).toEqual({ ok: false, reason: "create_failed" });
    expect(raw.prepare("SELECT id FROM orgs WHERE slug = 'initech'").get()).toBeUndefined();
  });
});

describe("an owner with no member row", () => {
  it("is offered the org by the admin org list, and a plain member is not", async () => {
    const owner = await listAdminOrgsForUser(db, logger, "usr_owner");
    if (!owner.success) throw owner.error;
    expect(owner.data.map((o) => o.slug)).toEqual(["acme"]);
    const member = await listAdminOrgsForUser(db, logger, "usr_member");
    if (!member.success) throw member.error;
    // Globex (from the test above) is the member's own org, as its admin.
    expect(member.data.map((o) => o.slug)).toEqual(["globex"]);
    // Membership-only listing is unchanged for its other callers.
    const memberships = await listOrgsForUser(db, logger, "usr_owner");
    if (!memberships.success) throw memberships.error;
    expect(memberships.data).toEqual([]);
  });

  it("lists each org once for an owner who is also an admin member", async () => {
    await addOrgMember(db, logger, orgId, "usr_owner", "admin");
    try {
      const owner = await listAdminOrgsForUser(db, logger, "usr_owner");
      if (!owner.success) throw owner.error;
      expect(owner.data.map((o) => o.slug)).toEqual(["acme"]);
    } finally {
      raw.prepare("DELETE FROM org_members WHERE org_id = ? AND user_id = 'usr_owner'").run(orgId);
    }
  });

  it("can pick the org on the GitHub App setup page; a plain member can't", async () => {
    const path = "/github/app/setup?installation_id=777";
    const owner = await page("owner", path);
    expect(owner.status).toBe(200);
    const ownerHtml = await owner.text();
    expect(ownerHtml).toContain("Link installation 777 to:");
    expect(ownerHtml).toContain('<option value="acme">@acme</option>');

    const member = await page("member", path);
    expect(member.status).toBe(200);
    const memberHtml = await member.text();
    expect(memberHtml).toContain("Link installation 777 to:");
    expect(memberHtml).not.toContain('value="acme"');
  });

  it("sees the org in the settings org list; a plain member doesn't", async () => {
    const owner = await page("owner", "/settings");
    expect(owner.status).toBe(200);
    expect(await owner.text()).toContain('href="/orgs/acme/invites"');

    const member = await page("member", "/settings");
    expect(member.status).toBe(200);
    expect(await member.text()).not.toContain('href="/orgs/acme/invites"');
  });

  it("sends an invite over the API; a plain member can't", async () => {
    const refused = await api("member", "POST", "/api/orgs/acme/invites", {
      email: "refused@example.com",
    });
    expect(refused.status).toBe(403);
    expect(openInviteCount("refused@example.com")).toBe(0);

    const sent = await api("owner", "POST", "/api/orgs/acme/invites", {
      email: "invitee@example.com",
    });
    expect(sent.status).toBe(201);
    expect(openInviteCount("invitee@example.com")).toBe(1);
  });

  it("sends an invite from the org's invites page; a plain member can't", async () => {
    const refused = await form("member", "/orgs/acme/invites", { email: "nope@example.com" });
    expect(refused.status).toBe(404);
    expect(openInviteCount("nope@example.com")).toBe(0);

    const sent = await form("owner", "/orgs/acme/invites", { email: "browser@example.com" });
    expect(sent.status).toBe(303);
    expect(sent.headers.get("location")).toContain("/orgs/acme/invites?invited=");
    expect(openInviteCount("browser@example.com")).toBe(1);
  });

  it("has their invite accepted, and the invitee joins the org", async () => {
    const res = await api("invitee", "POST", "/api/orgs/acme/invites/accept", {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ joined: true, org: "acme" });
    const row = raw
      .prepare("SELECT role FROM org_members WHERE org_id = ? AND user_id = 'usr_invitee'")
      .get(orgId) as { role: string } | undefined;
    expect(row?.role).toBe("member");
  });

  it("has an invite they sent earlier accepted (the accept-side sender rule)", async () => {
    // Written directly, so this checks the accept path on its own.
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run("usr_late", "late@example.com", "late", await hashToken("legacy-late"));
    raw
      .prepare(
        `INSERT INTO org_invites (id, org_id, email, role, invited_by, created_at, expires_at)
         VALUES (?, ?, 'late@example.com', 'member', 'usr_owner', ?, '2999-01-01T00:00:00.000Z')`,
      )
      .run(`oinv_${"d".repeat(32)}`, orgId, new Date().toISOString());
    const token = await createApiToken(db, logger, {
      userId: "usr_late",
      name: "t-late",
      scope: "read_write",
    });
    if (!token.success) throw token.error;
    const res = await app.fetch(
      new Request("http://localhost/api/orgs/acme/invites/accept", {
        method: "POST",
        headers: {
          Origin: "http://localhost",
          Authorization: `Bearer ${token.data.plaintext}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      env(),
      ctx,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ joined: true, org: "acme" });
  });

  it("keeps their org-bound tokens when a removal finds no member row to remove", async () => {
    const bound = await createApiToken(db, logger, {
      userId: "usr_owner",
      name: "t-owner-bound",
      scope: "read_write",
      binding: { kind: "org", orgId },
    });
    if (!bound.success) throw bound.error;
    const removed = await removeOrgMember(db, logger, orgId, "usr_owner", {
      actorType: "user",
      actorId: "usr_member",
      detail: { reason: "test" },
    });
    if (!removed.success) throw removed.error;
    expect(removed.data.revokedTokenIds).toEqual([]);
    const row = raw
      .prepare("SELECT revoked_at FROM api_tokens WHERE name = 't-owner-bound'")
      .get() as { revoked_at: string | null };
    expect(row.revoked_at).toBeNull();
  });

  it("keeps their open invites when a removal finds no member row to remove", async () => {
    raw
      .prepare(
        `INSERT INTO org_invites (id, org_id, email, role, invited_by, created_at, expires_at)
         VALUES (?, ?, 'kept@example.com', 'member', 'usr_owner', ?, '2999-01-01T00:00:00.000Z')`,
      )
      .run(`oinv_${"e".repeat(32)}`, orgId, new Date().toISOString());
    const removed = await removeOrgMember(db, logger, orgId, "usr_owner", {
      actorType: "user",
      actorId: "usr_member",
      detail: { reason: "test" },
    });
    if (!removed.success) throw removed.error;
    expect(removed.data.withdrawnInvites).toEqual([]);
    expect(openInviteCount("kept@example.com")).toBe(1);
  });
});
