/**
 * Resending an open org invite and renewing an expired one (SI-248), over the
 * API and from the org invites page.
 */
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { orgInvitesRouter } from "../src/routes/org-invites";
import {
  ORG_INVITE_TTL_MS,
  createOrgInvite,
  getOrgInvite,
  orgInviteState,
  withdrawOrgInvite,
} from "../src/storage/org-invites";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import { createSignupInvite, markSignupInviteAccepted } from "../src/storage/signup-invites";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const ORIGIN = "https://stratum.test";
const DAY_MS = 24 * 60 * 60 * 1000;

interface Sent {
  to: string;
  subject: string;
  text: string;
}

async function setup(overrides: Partial<Env> = {}) {
  const { db, raw } = makeSqliteD1();
  const sent: Sent[] = [];
  const env = {
    DB: db,
    STATE: makeFakeKV(),
    SIGNUP_MODE: "invite-only",
    EMAIL: { send: vi.fn(async (message: Sent) => void sent.push(message)) },
    EMAIL_FROM_ADDRESS: "noreply@stratum.test",
    APP_URL: "https://app.stratum.test",
    ...overrides,
  } as unknown as Env;
  for (const [id, username, email] of [
    ["usr_admin", "ari", "ari@acme.test"],
    ["usr_member", "mo", "mo@acme.test"],
  ] as const) {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(id, email, username, `hash-${id}`);
  }
  const org = await createOrg(db, logger, "usr_admin", "Acme", "acme");
  if (!org.success) throw org.error;
  const orgId = org.data.id;
  await addOrgMember(db, logger, orgId, "usr_admin", "admin");
  await addOrgMember(db, logger, orgId, "usr_member", "member");
  const signup = await createSignupInvite(db, { email: "ari@acme.test" });
  await markSignupInviteAccepted(db, signup.id, "usr_admin");

  const app = new Hono<{ Bindings: Env }>();
  app.use("*", async (c, next) => {
    const as = c.req.header("X-Test-User");
    if (as) c.set("userId", as);
    const agentOwner = c.req.header("X-Test-Agent-Owner");
    if (agentOwner) c.set("agentOwnerId", agentOwner);
    await next();
  });
  app.route("/api/orgs", orgInvitesRouter);
  const call = (path: string, headers: Record<string, string> = { "X-Test-User": "usr_admin" }) =>
    app.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: "{}",
      }),
      env,
    );
  const invite = (email: string, at: Date = new Date()) =>
    createOrgInvite(db, { orgId, email, role: "member", invitedBy: "usr_admin", limit: 100 }, at);
  const audits = (action: string) =>
    raw.prepare("SELECT detail FROM audit_log WHERE action = ?").all(action) as {
      detail: string;
    }[];
  return { env, raw, sent, call, invite, audits, orgId };
}

const expiredAt = () => new Date(Date.now() - ORG_INVITE_TTL_MS - 1000);

describe("POST /api/orgs/:slug/invites/:id/resend", () => {
  it("sends the same invite's email again, once in 24 hours, with no new row", async () => {
    const { call, invite, sent, raw, audits } = await setup();
    const open = await invite("new@elsewhere.test");
    const first = await call(`/api/orgs/acme/invites/${open.id}/resend`);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ resent: true, emailed: "queued" });
    expect(sent.map((m) => m.to)).toEqual(["new@elsewhere.test"]);

    const second = await call(`/api/orgs/acme/invites/${open.id}/resend`);
    expect(second.status).toBe(429);
    expect(((await second.json()) as { code: string }).code).toBe("RESEND_TOO_SOON");
    expect(sent).toHaveLength(1);

    expect(raw.prepare("SELECT COUNT(*) AS n FROM org_invites").get()).toEqual({ n: 1 });
    const rows = audits("org_invite.resent");
    expect(rows).toHaveLength(1);
    // Never the address.
    expect(rows[0]?.detail).not.toContain("new@elsewhere.test");
  });

  it("allows another resend once 24 hours have passed", async () => {
    const { call, invite, sent } = await setup();
    const open = await invite("new@elsewhere.test");
    expect((await call(`/api/orgs/acme/invites/${open.id}/resend`)).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + DAY_MS + 1000);
      expect((await call(`/api/orgs/acme/invites/${open.id}/resend`)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
    expect(sent).toHaveLength(2);
  });

  it("refuses an expired, withdrawn or used invite", async () => {
    const { call, invite, env, sent } = await setup();
    const expired = await invite("late@elsewhere.test", expiredAt());
    const withdrawn = await invite("gone@elsewhere.test");
    await withdrawOrgInvite(env.DB, withdrawn.id);
    const used = await invite("used@elsewhere.test");
    await env.DB.prepare("UPDATE org_invites SET accepted_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), used.id)
      .run();
    for (const id of [expired.id, withdrawn.id, used.id]) {
      const res = await call(`/api/orgs/acme/invites/${id}/resend`);
      expect(res.status).toBe(409);
    }
    expect(sent).toHaveLength(0);
  });
});

describe("POST /api/orgs/:slug/invites/:id/renew", () => {
  it("gives an expired invite a fresh 14 days on the same row and sends its email", async () => {
    const { call, invite, env, sent, audits } = await setup();
    const expired = await invite("late@elsewhere.test", expiredAt());
    const res = await call(`/api/orgs/acme/invites/${expired.id}/renew`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { renewed: boolean; invite: { id: string; state: string } };
    expect(body).toMatchObject({ renewed: true, invite: { id: expired.id, state: "open" } });
    const stored = await getOrgInvite(env.DB, expired.id);
    expect(stored && orgInviteState(stored)).toBe("open");
    const left = Date.parse(stored?.expiresAt ?? "") - Date.now();
    expect(left).toBeGreaterThan(ORG_INVITE_TTL_MS - 60_000);
    expect(stored?.email).toBe("late@elsewhere.test");
    expect(stored?.role).toBe("member");
    expect(sent.map((m) => m.to)).toEqual(["late@elsewhere.test"]);
    expect(audits("org_invite.renewed")).toHaveLength(1);
  });

  it("refuses at the org's cap, with the cap message", async () => {
    const { call, invite, sent } = await setup({ ORG_INVITE_LIMIT: "1" } as Partial<Env>);
    const expired = await invite("late@elsewhere.test", expiredAt());
    await invite("open@elsewhere.test");
    const res = await call(`/api/orgs/acme/invites/${expired.id}/renew`);
    expect(res.status).toBe(429);
    expect(((await res.json()) as { code: string }).code).toBe("ORG_INVITE_LIMIT");
    expect(sent).toHaveLength(0);
  });

  it("refuses an open, withdrawn or used invite", async () => {
    const { call, invite, env } = await setup();
    const open = await invite("open@elsewhere.test");
    const withdrawn = await invite("gone@elsewhere.test", expiredAt());
    await env.DB.prepare("UPDATE org_invites SET withdrawn_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - ORG_INVITE_TTL_MS - 2000).toISOString(), withdrawn.id)
      .run();
    const used = await invite("used@elsewhere.test", expiredAt());
    await env.DB.prepare("UPDATE org_invites SET accepted_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), used.id)
      .run();
    expect((await call(`/api/orgs/acme/invites/${open.id}/renew`)).status).toBe(409);
    expect((await call(`/api/orgs/acme/invites/${withdrawn.id}/renew`)).status).toBe(409);
    expect((await call(`/api/orgs/acme/invites/${used.id}/renew`)).status).toBe(409);
  });
});

describe("who may resend or renew", () => {
  it("refuses a plain member and an agent credential, and changes nothing", async () => {
    const { call, invite, sent, env } = await setup();
    const open = await invite("new@elsewhere.test");
    const expired = await invite("late@elsewhere.test", expiredAt());
    const member = { "X-Test-User": "usr_member" };
    const agent = { "X-Test-User": "usr_admin", "X-Test-Agent-Owner": "usr_admin" };
    expect((await call(`/api/orgs/acme/invites/${open.id}/resend`, member)).status).toBe(403);
    expect((await call(`/api/orgs/acme/invites/${expired.id}/renew`, member)).status).toBe(403);
    expect((await call(`/api/orgs/acme/invites/${open.id}/resend`, agent)).status).toBe(401);
    expect((await call(`/api/orgs/acme/invites/${expired.id}/renew`, agent)).status).toBe(401);
    expect(sent).toHaveLength(0);
    const stored = await getOrgInvite(env.DB, expired.id);
    expect(stored && orgInviteState(stored)).toBe("expired");
  });
});

describe("the org invites page", () => {
  const ctx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;

  async function page(env: Env, method: string, path: string) {
    const s = await createSession(env.DB, "usr_admin", logger, true, {});
    if (!s.success) throw s.error;
    const headers = new Headers({ Accept: "text/html", Cookie: `stratum_session=${s.data.id}` });
    if (method === "POST") {
      headers.set("Origin", ORIGIN);
      headers.set("Content-Type", "application/x-www-form-urlencoded");
    }
    return worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        ...(method === "POST" ? { body: "" } : {}),
        redirect: "manual",
      }),
      env,
      ctx,
    );
  }

  it("offers Resend on open invites and Renew on expired ones, and both work", async () => {
    const { env, invite, sent } = await setup();
    const open = await invite("new@elsewhere.test");
    const expired = await invite("late@elsewhere.test", expiredAt());
    const html = await (await page(env, "GET", "/orgs/acme/invites")).text();
    expect(html).toContain(`action="/orgs/acme/invites/${open.id}/resend"`);
    expect(html).toContain(`action="/orgs/acme/invites/${expired.id}/renew"`);
    expect(html).not.toContain(`action="/orgs/acme/invites/${open.id}/renew"`);

    const resend = await page(env, "POST", `/orgs/acme/invites/${open.id}/resend`);
    expect(resend.status).toBe(303);
    expect(resend.headers.get("Location")).toBe("/orgs/acme/invites?resent=1");
    const again = await page(env, "POST", `/orgs/acme/invites/${open.id}/resend`);
    expect(again.status).toBe(429);
    expect(await again.text()).toContain("already resent in the last 24 hours");

    const renew = await page(env, "POST", `/orgs/acme/invites/${expired.id}/renew`);
    expect(renew.status).toBe(303);
    expect(renew.headers.get("Location")).toBe("/orgs/acme/invites?renewed=1");
    expect(sent.map((m) => m.to).sort()).toEqual(["late@elsewhere.test", "new@elsewhere.test"]);
  });
});
