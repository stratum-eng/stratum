/**
 * The org's owner holds every admin power, whatever their `org_members` row
 * says (SI-433). The owner here has had their row set to 'member' directly in
 * the database, a state older data can be in, and must still get in on a route
 * from each group: members and teams, invites, security and default policy, an
 * org page's form, and a project admin route. A plain member is refused on the
 * same routes, so each call shows the owner's standing, not an open route.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { createApiToken } from "../src/storage/api-tokens";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import { setProject } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const PROJECT_ID = "6f9619ff-8b86-4d01-b42d-00c04fc964ff";
const INVITE_IDS = [`oinv_${"b".repeat(32)}`, `oinv_${"c".repeat(32)}`];

const logger = createLogger({ component: "org-owner-admin" });
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;
const { db, raw } = makeSqliteD1();
const kv = makeFakeKV();
const env = (): Env => ({ DB: db, STATE: kv, ARTIFACTS: {} }) as unknown as Env;

const creds: Record<"owner" | "member", { token: string; cookie: string }> = {
  owner: { token: "", cookie: "" },
  member: { token: "", cookie: "" },
};

const originalFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeAll(async () => {
  // Nothing here should leave the process.
  globalThis.fetch = vi.fn(async () => new Response("unexpected", { status: 599 })) as never;
  for (const who of ["owner", "admin", "member"]) {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(`usr_${who}`, `${who}@example.com`, who, await hashToken(`legacy-${who}`));
  }
  const org = await createOrg(db, logger, "usr_owner", "Acme", "acme");
  if (!org.success) throw org.error;
  await addOrgMember(db, logger, org.data.id, "usr_owner", "admin");
  await addOrgMember(db, logger, org.data.id, "usr_admin", "admin");
  await addOrgMember(db, logger, org.data.id, "usr_member", "member");
  // The owner's own row says member; nothing in the app writes this for them.
  raw
    .prepare("UPDATE org_members SET role = 'member' WHERE org_id = ? AND user_id = 'usr_owner'")
    .run(org.data.id);

  for (const who of ["owner", "member"] as const) {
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

  for (const id of INVITE_IDS) {
    raw
      .prepare(
        `INSERT INTO org_invites (id, org_id, email, role, invited_by, created_at, expires_at)
         VALUES (?, ?, ?, 'member', 'usr_admin', '2026-12-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z')`,
      )
      .run(id, org.data.id, `${id}@example.com`);
  }

  const project: ProjectEntry = {
    id: PROJECT_ID,
    name: "app",
    slug: "app",
    namespace: "@acme",
    ownerId: org.data.id,
    ownerType: "org",
    remote: `https://acct.artifacts.cloudflare.net/git/x/${PROJECT_ID}.git`,
    createdAt: "2026-12-01T00:00:00.000Z",
    visibility: "private",
  };
  const stored = await setProject(kv, project, logger);
  if (!stored.success) throw stored.error;
});

async function api(who: "owner" | "member", method: string, path: string, body: unknown) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        Origin: "http://localhost",
        Authorization: `Bearer ${creds[who].token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    env(),
    ctx,
  );
}

async function form(who: "owner" | "member", path: string, fields: Record<string, string>) {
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

describe("the org's owner with a member row that says member", () => {
  it("creates a team (members and teams)", async () => {
    expect(
      (await api("member", "POST", "/api/orgs/acme/teams", { name: "A", slug: "a" })).status,
    ).toBe(403);
    expect(
      (await api("owner", "POST", "/api/orgs/acme/teams", { name: "A", slug: "a" })).status,
    ).toBe(201);
  });

  it("withdraws an invite (invites)", async () => {
    const path = `/api/orgs/acme/invites/${INVITE_IDS[0]}`;
    expect((await api("member", "DELETE", path, {})).status).toBe(403);
    expect((await api("owner", "DELETE", path, {})).status).toBe(200);
  });

  it("changes the security policy and the default policy", async () => {
    const policy = { requireSecondFactor: false };
    expect((await api("member", "PUT", "/api/orgs/acme/security", policy)).status).toBe(403);
    expect((await api("owner", "PUT", "/api/orgs/acme/security", policy)).status).toBe(200);
    expect((await api("member", "DELETE", "/api/orgs/acme/default-policy", {})).status).toBe(403);
    expect((await api("owner", "DELETE", "/api/orgs/acme/default-policy", {})).status).toBe(200);
  });

  it("uses an org page's form", async () => {
    const path = `/orgs/acme/invites/${INVITE_IDS[1]}/withdraw`;
    expect((await form("member", path, {})).status).toBe(404);
    const res = await form("owner", path, {});
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("/orgs/acme/invites");
  });

  it("freezes merges on an org project (project admin)", async () => {
    const path = "/api/projects/@acme/app/merge-freeze";
    expect((await api("member", "PUT", path, { frozen: true })).status).toBe(404);
    expect((await api("owner", "PUT", path, { frozen: true })).status).toBe(200);
  });

  it("sees the org's admin view", async () => {
    const res = await api("owner", "GET", "/api/orgs/acme", undefined);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { org: Record<string, unknown> };
    expect(body.org).toHaveProperty("ipAllowlist");
  });
});
