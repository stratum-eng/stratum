/**
 * Requiring SSO, hardened (SI-440), end to end.
 *
 * Runs the whole Worker (`src/index.ts`) against a real SQLite D1 and a fake
 * KV. `acme` is owned by olive; ada is an admin; dev and cora are members on
 * a read team; eve is in no org. acme's OIDC connection is enabled with
 * `acme.example` verified, so olive, ada and dev are covered and cora (a
 * personal address) is not. People call with sessions that signed in through
 * acme's SSO, which requiring it leaves alone. Each test names the rule it
 * pins:
 *
 * - turning the setting on shows how many credentials covered members made,
 *   per kind and never by name, with "Revoke them" unchecked;
 * - left unchecked nothing is revoked; chosen, those credentials stop working
 *   on the org's projects and each owner gets one email; the same action
 *   stays available afterwards;
 * - every covered member's legacy account key is counted and refused with the
 *   rest, and the owner's own credentials are left for the owner when an
 *   admin who is not the owner asks (SI-443);
 * - the setting is refused while the owner has no passkey;
 * - the owner's break-glass magic link asks for the second factor, and fails
 *   without one, with no session, still audited and emailed;
 * - a non-admin can do none of it.
 */
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { revokeSsoCoveredCredentials } from "../src/services/org-sso-credentials";
import { issueRecoveryCodes, mintBrowserSession } from "../src/services/second-factor";
import { createAgent } from "../src/storage/agents";
import { createApiToken } from "../src/storage/api-tokens";
import { createMagicLink } from "../src/storage/magic-links";
import { issueTokens, registerClient } from "../src/storage/oauth";
import { orgSsoRequiredKey } from "../src/storage/org-sso-required";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import {
  setSsoConnectionEnabled,
  setSsoDomainsVerified,
  upsertSsoConnection,
} from "../src/storage/sso";
import { addTeamMember, createTeam } from "../src/storage/teams";
import { insertPasskey } from "../src/storage/webauthn";
import type { BoundCredentialBinding, Env } from "../src/types";
import { encryptToken, hashToken, SSO_SECRET_SALT } from "../src/utils/crypto";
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
} as unknown as Logger;

const ORIGIN = "https://stratum.test";
const SSO_SECRET = "test-sso-encryption-secret";

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let kv: ReturnType<typeof makeFakeKV>;
let acmeId = "";
const sent: Array<{ to: string; subject: string; text: string }> = [];

interface Minted {
  id: string;
  plaintext: string;
}

const USERS: Array<[string, string, string]> = [
  ["usr_olive", "olive@acme.example", "olive"],
  ["usr_ada", "ada@acme.example", "ada"],
  ["usr_dev", "dev@acme.example", "dev"],
  ["usr_cora", "cora@gmail.com", "cora"],
  ["usr_eve", "eve@elsewhere.example", "eve"],
];

beforeAll(async () => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  kv = makeFakeKV();
  env = {
    DB: sqlite.db,
    STATE: kv,
    SSO_ENCRYPTION_SECRET: SSO_SECRET,
    EMAIL: {
      send: vi.fn(async (message: { to: string; subject: string; text: string }) => {
        sent.push(message);
        return { messageId: "m" };
      }),
    },
    EMAIL_FROM_ADDRESS: "noreply@stratum.test",
  } as unknown as Env;

  for (const [id, email, username] of USERS) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, email, username, await hashToken(`legacy-${id}`))
      .run();
  }
  const acme = await createOrg(env.DB, logger, "usr_olive", "Acme", "acme");
  if (!acme.success) throw new Error("org setup");
  acmeId = acme.data.id;
  await addOrgMember(env.DB, logger, acmeId, "usr_ada", "admin");
  await addOrgMember(env.DB, logger, acmeId, "usr_dev", "member");
  await addOrgMember(env.DB, logger, acmeId, "usr_cora", "member");
  const readers = await createTeam(env.DB, logger, acmeId, "Readers", "readers", "read");
  if (!readers.success) throw new Error("team setup");
  await addTeamMember(env.DB, logger, readers.data.id, "usr_dev");
  await addTeamMember(env.DB, logger, readers.data.id, "usr_cora");

  await kv.put(
    "project:@acme:app",
    JSON.stringify({
      id: "proj_app",
      slug: "app",
      name: "app",
      namespace: "@acme",
      ownerId: acmeId,
      ownerType: "org",
      visibility: "private",
      remote: "https://acct.artifacts.cloudflare.net/git/x/proj_app.git",
      createdAt: new Date().toISOString(),
    }),
  );

  const connection = await upsertSsoConnection(env.DB, logger, {
    orgId: acmeId,
    issuer: "https://idp.acme.example",
    clientId: "stratum-client",
    clientSecretCiphertext: await encryptToken("secret", SSO_SECRET, SSO_SECRET_SALT),
    authorizationEndpoint: "https://idp.acme.example/authorize",
    tokenEndpoint: "https://idp.acme.example/token",
    jwksUri: "https://idp.acme.example/jwks",
    emailDomains: ["acme.example"],
  });
  if (!connection.success) throw new Error("connection setup");
  await setSsoDomainsVerified(env.DB, logger, connection.data.connection.id, ["acme.example"]);
  await setSsoConnectionEnabled(env.DB, logger, connection.data.connection.id, true);
});

let originalFetch: typeof fetch;
beforeAll(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async () => new Response("unexpected", { status: 599 })) as never;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

// --- helpers ------------------------------------------------------------------

async function call(
  path: string,
  opts: {
    session?: string;
    bearer?: string;
    method?: string;
    json?: unknown;
    form?: Record<string, string>;
    origin?: string;
    cookie?: string;
    accept?: string;
  } = {},
): Promise<Response> {
  const headers = new Headers();
  const cookies = [opts.session, opts.cookie].filter((v): v is string => v !== undefined);
  if (cookies.length > 0) headers.set("Cookie", cookies.join("; "));
  if (opts.session !== undefined || opts.form !== undefined) {
    headers.set("Origin", opts.origin ?? ORIGIN);
  }
  if (opts.bearer !== undefined) headers.set("Authorization", `Bearer ${opts.bearer}`);
  if (opts.accept !== undefined) headers.set("Accept", opts.accept);
  let body: BodyInit | undefined;
  if (opts.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(opts.json);
  } else if (opts.form !== undefined) {
    headers.set("Content-Type", "application/x-www-form-urlencoded");
    body = new URLSearchParams(opts.form).toString();
  }
  return app.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: opts.method ?? "GET",
      headers,
      body,
      redirect: "manual",
    }),
    env,
  );
}

/** A session that signed in through acme's SSO, which requiring it leaves alone. */
async function ssoSession(userId: string): Promise<string> {
  const s = await createSession(env.DB, userId, logger, true, { ssoOrgId: acmeId });
  if (!s.success) throw new Error("session setup");
  return `stratum_session=${s.data.id}`;
}

/** An ordinary session (cora's address is not covered, so hers keeps working). */
async function plainSession(userId: string): Promise<string> {
  const s = await createSession(env.DB, userId, logger, true, {});
  if (!s.success) throw new Error("session setup");
  return `stratum_session=${s.data.id}`;
}

async function mintToken(userId: string, binding?: BoundCredentialBinding): Promise<Minted> {
  const minted = await createApiToken(env.DB, logger, {
    userId,
    name: `secret-name-${userId}-${binding?.kind ?? "wide"}`,
    scope: "read",
    ...(binding !== undefined ? { binding } : {}),
  });
  if (!minted.success) throw new Error("token setup");
  return { id: minted.data.token.id, plaintext: minted.data.plaintext };
}

async function mintAgent(userId: string): Promise<Minted> {
  const agent = await createAgent(env.DB, userId, `secret-agent-${userId}`, logger);
  if (!agent.success) throw new Error("agent setup");
  return { id: agent.data.agent.id, plaintext: agent.data.plaintext };
}

async function mintGrant(userId: string): Promise<string> {
  const client = await registerClient(env.DB, logger, {
    clientName: `Secret Editor of ${userId}`,
    redirectUris: ["http://127.0.0.1:9000/cb"],
  });
  if (!client.success) throw new Error("client setup");
  const grant = await issueTokens(env.DB, logger, {
    clientId: client.data.client.id,
    userId,
    scope: "mcp:read",
  });
  if (!grant.success) throw new Error("grant setup");
  return grant.data.accessToken;
}

async function addOwnerPasskey(): Promise<void> {
  const saved = await insertPasskey(env.DB, logger, {
    userId: "usr_olive",
    name: "laptop",
    credentialId: `cred-olive-${crypto.randomUUID()}`,
    publicKey: "pk-olive",
    counter: 0,
    transports: [],
  });
  if (!saved.success) throw new Error("passkey setup");
}

function removeOwnerPasskeys(): void {
  raw.prepare("DELETE FROM webauthn_credentials WHERE user_id = ?").run("usr_olive");
}

function auditRows(action: string): Array<{ detail: string; actor_id: string; org_id: string }> {
  return raw
    .prepare("SELECT detail, actor_id, org_id FROM audit_log WHERE action = ? ORDER BY rowid")
    .all(action) as Array<{ detail: string; actor_id: string; org_id: string }>;
}

function sessionCookie(res: Response): string | undefined {
  const match = /stratum_session=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "");
  return match?.[1] !== undefined && match[1] !== "" ? `stratum_session=${match[1]}` : undefined;
}

function sessionCount(userId: string): number {
  const row = raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").get(userId) as {
    n: number;
  };
  return row.n;
}

async function makeMagicLink(email: string): Promise<string> {
  const token = `ml-${crypto.randomUUID()}`;
  const made = await createMagicLink(env.DB, token, { email, intent: "login" }, 900, logger);
  if (!made.success) throw new Error("magic link setup");
  return token;
}

function useMagicLink(token: string): Promise<Response> {
  return call("/auth/email/verify", { method: "POST", form: { token } });
}

async function security(session: string): Promise<Record<string, unknown>> {
  const res = await call("/api/orgs/acme/security", { session });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

/** Whether a token reaches the org's project: 200, 401 (revoked) or 403 (refused here). */
async function projectStatus(token: string): Promise<number> {
  return (await call("/api/projects/@acme/app", { bearer: token })).status;
}

/** Nothing about any person or credential: no username, address or credential name. */
function expectNoNames(text: string): void {
  for (const word of ["olive", "ada", "dev@", "cora", "secret-name", "secret-agent", "Secret"]) {
    expect(text).not.toContain(word);
  }
}

// --- the fixture's credentials ------------------------------------------------

const creds = {} as {
  devOrg: Minted;
  devWide: Minted;
  devAgent: Minted;
  devGrant: string;
  oliveWide: Minted;
  coraWide: Minted;
};

beforeAll(async () => {
  creds.devOrg = await mintToken("usr_dev", { kind: "org", orgId: acmeId });
  creds.devWide = await mintToken("usr_dev");
  creds.devAgent = await mintAgent("usr_dev");
  creds.devGrant = await mintGrant("usr_dev");
  creds.oliveWide = await mintToken("usr_olive");
  // Cora's address is not on a verified domain: never counted, never revoked.
  creds.coraWide = await mintToken("usr_cora");
});

// --- tests --------------------------------------------------------------------

describe("the owner's second factor", () => {
  it("refuses to turn the setting on while the owner has no passkey, whoever asks", async () => {
    // Ada (the admin asking) has a passkey; the owner has none: the rule is the owner's.
    await insertPasskey(env.DB, logger, {
      userId: "usr_ada",
      name: "ada-key",
      credentialId: "cred-ada",
      publicKey: "pk-ada",
      counter: 0,
      transports: [],
    });
    const ada = await ssoSession("usr_ada");
    expect(await security(ada)).toMatchObject({ ssoOwnerHasSecondFactor: false });

    const res = await call("/api/orgs/acme/security", {
      session: ada,
      method: "PUT",
      json: { requireSsoForVerifiedDomains: true, revokeExistingCredentials: true },
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("SSO_OWNER_SECOND_FACTOR_REQUIRED");
    expect(String(body.error)).toContain("owner needs a passkey");
    expect(kv.store.has(orgSsoRequiredKey(acmeId))).toBe(false);
    // Refused before anything: nothing was revoked either.
    expect(auditRows("org.credential_revoked")).toHaveLength(0);
    expect(await projectStatus(creds.devWide.plaintext)).toBe(200);

    // The owner asking is refused the same way.
    const olive = await ssoSession("usr_olive");
    const own = await call("/api/orgs/acme/security", {
      session: olive,
      method: "PUT",
      json: { requireSsoForVerifiedDomains: true },
    });
    expect(own.status).toBe(409);

    // The page says so, refuses it, and stores nothing.
    const html = await (await call("/orgs/acme/settings", { session: ada })).text();
    expect(html).toContain("owner has no passkey");
    const page = await call("/orgs/acme/settings/sso-required", {
      session: ada,
      method: "POST",
      form: { required: "on" },
    });
    expect(page.status).toBe(409);
    expect(await page.text()).toContain("owner needs a passkey");
    expect(kv.store.has(orgSsoRequiredKey(acmeId))).toBe(false);
    expect(auditRows("org.sso_required_changed")).toHaveLength(0);
  });
});

describe("turning it on shows the counts", () => {
  it("counts covered members' credentials per kind, never by name, for admins only", async () => {
    await addOwnerPasskey();
    const ada = await ssoSession("usr_ada");
    const res = await call("/api/orgs/acme/security", { session: ada });
    const text = await res.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body.ssoOwnerHasSecondFactor).toBe(true);
    // dev: an org-limited token, a wide token, an agent and an OAuth grant;
    // olive: a wide token; olive, ada and dev: a legacy key each (SI-443).
    // Cora's (personal address) are not counted.
    expect(body.ssoCredentialImpact).toEqual({
      apiTokens: 3,
      agents: 1,
      oauthGrants: 1,
      legacyKeys: 3,
    });
    expectNoNames(text);

    // A member who is not an admin sees the policy, not the counts.
    const member = await security(await ssoSession("usr_dev"));
    expect(member.ssoCredentialImpact).toBeUndefined();
    expect(member.ssoOwnerHasSecondFactor).toBeUndefined();
  });

  it("shows the counts on the settings page, with 'Revoke them' unchecked", async () => {
    const html = await (
      await call("/orgs/acme/settings", { session: await ssoSession("usr_ada") })
    ).text();
    expect(html).toContain("3 API tokens, 1 agent, 1 connected app and 3 legacy API keys");
    const checkbox = /<input[^>]*name="revokeExistingCredentials"[^>]*>/.exec(html)?.[0];
    expect(checkbox).toBeDefined();
    expect(checkbox).not.toContain("checked");
    expect(html).not.toContain("owner has no passkey");
    // Not on yet: no separate revoke button.
    expect(html).not.toContain("/settings/sso-credentials/revoke");
  });
});

describe("turning it on with 'Revoke them' left unchecked", () => {
  it("revokes nothing, and answers what is left", async () => {
    const sentBefore = sent.length;
    const ada = await ssoSession("usr_ada");
    const res = await call("/api/orgs/acme/security", {
      session: ada,
      method: "PUT",
      json: { requireSsoForVerifiedDomains: true },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.requireSsoForVerifiedDomains).toBe(true);
    expect(body.ssoCredentialImpact).toEqual({
      apiTokens: 3,
      agents: 1,
      oauthGrants: 1,
      legacyKeys: 3,
    });
    expect(body.ssoCredentialRevocation).toBeUndefined();
    expect(auditRows("org.credential_revoked")).toHaveLength(0);
    expect(sent.slice(sentBefore)).toEqual([]);
    expect(await projectStatus(creds.devOrg.plaintext)).toBe(200);
    expect(await projectStatus(creds.devWide.plaintext)).toBe(200);
  });

  it("does the same from the page", async () => {
    const ada = await ssoSession("usr_ada");
    const res = await call("/orgs/acme/settings/sso-required", {
      session: ada,
      method: "POST",
      form: { required: "on" },
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/orgs/acme/settings?sso=unchanged#sso-required");
    expect(auditRows("org.credential_revoked")).toHaveLength(0);
  });

  it("refuses revokeExistingCredentials without turning the setting on", async () => {
    const ada = await ssoSession("usr_ada");
    for (const json of [
      { revokeExistingCredentials: true },
      { requireSsoForVerifiedDomains: false, revokeExistingCredentials: true },
      { requireSsoForVerifiedDomains: true, revokeExistingCredentials: "yes" },
    ]) {
      const res = await call("/api/orgs/acme/security", { session: ada, method: "PUT", json });
      expect(res.status).toBe(400);
    }
    expect(auditRows("org.credential_revoked")).toHaveLength(0);
  });
});

describe("a non-admin", () => {
  it("can't turn it on, revoke, or see the counts, by the API or the page", async () => {
    // Turn it off first, so a refused turn-on would show.
    const ada = await ssoSession("usr_ada");
    const off = await call("/api/orgs/acme/security", {
      session: ada,
      method: "PUT",
      json: { requireSsoForVerifiedDomains: false },
    });
    expect(off.status).toBe(200);

    const dev = await ssoSession("usr_dev");
    const cora = await plainSession("usr_cora");
    const eve = await plainSession("usr_eve");
    const put = { requireSsoForVerifiedDomains: true, revokeExistingCredentials: true };
    for (const [session, api, page] of [
      [dev, 403, 404],
      [cora, 403, 404],
      [eve, 404, 404],
    ] as const) {
      expect(
        (await call("/api/orgs/acme/security", { session, method: "PUT", json: put })).status,
      ).toBe(api);
      expect(
        (
          await call("/api/orgs/acme/security/sso-credentials/revoke", {
            session,
            method: "POST",
          })
        ).status,
      ).toBe(api);
      expect(
        (
          await call("/orgs/acme/settings/sso-required", {
            session,
            method: "POST",
            form: { required: "on", revokeExistingCredentials: "on" },
          })
        ).status,
      ).toBe(page);
      expect(
        (await call("/orgs/acme/settings/sso-credentials/revoke", { session, method: "POST" }))
          .status,
      ).toBe(page);
    }
    // An agent, even the owner's admin's, is not a person.
    const agent = await mintAgent("usr_ada");
    expect(
      (
        await call("/api/orgs/acme/security/sso-credentials/revoke", {
          bearer: agent.plaintext,
          method: "POST",
        })
      ).status,
    ).toBe(401);
    // A cross-site form post is refused (CSRF).
    expect(
      (
        await call("/orgs/acme/settings/sso-credentials/revoke", {
          session: ada,
          method: "POST",
          origin: "https://evil.example",
        })
      ).status,
    ).toBe(403);
    expect(kv.store.has(orgSsoRequiredKey(acmeId))).toBe(false);
    expect(auditRows("org.credential_revoked")).toHaveLength(0);
    expect(await projectStatus(creds.devWide.plaintext)).toBe(200);
    raw.prepare("DELETE FROM agents WHERE id = ?").run(agent.id);
  });
});

describe("turning it on with 'Revoke them' chosen", () => {
  it("stops those credentials on the org's projects and emails each owner once, leaving the owner's to the owner", async () => {
    const sentBefore = sent.length;
    const ada = await ssoSession("usr_ada");
    const res = await call("/api/orgs/acme/security", {
      session: ada,
      method: "PUT",
      json: { requireSsoForVerifiedDomains: true, revokeExistingCredentials: true },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expectNoNames(text);
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body.requireSsoForVerifiedDomains).toBe(true);
    // Ada is not the owner (SI-443): olive's wide token and legacy key are
    // left, counted as remaining and as the owner's alone.
    expect(body.ssoCredentialRevocation).toEqual({
      revoked: { apiTokens: 2, agents: 1, oauthGrants: 1, legacyKeys: 2 },
      remaining: { apiTokens: 1, agents: 0, oauthGrants: 0, legacyKeys: 1 },
      ownerOnly: { apiTokens: 1, agents: 0, oauthGrants: 0, legacyKeys: 1 },
      complete: false,
    });
    expect(body.ssoCredentialImpact).toEqual({
      apiTokens: 1,
      agents: 0,
      oauthGrants: 0,
      legacyKeys: 1,
    });

    // The org-limited token is revoked everywhere; the wider ones are refused
    // on the org's projects only and keep working elsewhere.
    expect(await projectStatus(creds.devOrg.plaintext)).toBe(401);
    expect(await projectStatus(creds.devWide.plaintext)).toBe(403);
    expect(await projectStatus(creds.oliveWide.plaintext)).toBe(200);
    expect(await projectStatus(creds.devGrant)).toBe(403);
    expect((await call("/api/users/me", { bearer: creds.devWide.plaintext })).status).toBe(200);
    // Cora's credential is not covered: untouched.
    expect(await projectStatus(creds.coraWide.plaintext)).toBe(200);
    const listed = (await (await call("/api/orgs/acme/credentials", { session: ada })).json()) as {
      credentials: Array<{ kind: string; id: string; refusedForOrg: boolean }>;
    };
    expect(listed.credentials.find((c) => c.id === creds.devAgent.id)?.refusedForOrg).toBe(true);

    // One audit entry per credential, saying why.
    const rows = auditRows("org.credential_revoked");
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      expect(row.actor_id).toBe("usr_ada");
      expect(row.org_id).toBe(acmeId);
      expect(JSON.parse(row.detail)).toMatchObject({ reason: "sso_required", via: "api" });
    }

    // One email per owner, counting by kind; none to cora, none to olive
    // (nothing of hers was revoked); ada's legacy key was refused.
    const mails = sent.slice(sentBefore);
    expect(mails.map((mail) => mail.to).sort()).toEqual(["ada@acme.example", "dev@acme.example"]);
    const toDev = mails.find((mail) => mail.to === "dev@acme.example");
    expect(toDev?.subject).toBe(
      "An organization now requires single sign-on and stopped your Stratum credentials",
    );
    expect(toDev?.text).toContain("API tokens: 2");
    expect(toDev?.text).toContain("Agents: 1");
    expect(toDev?.text).toContain("Connected applications: 1");
    expect(toDev?.text).toContain("Legacy API key: Refused on the organization's projects");
  });

  it("keeps the count and the action on the settings page afterwards", async () => {
    // A covered member makes a new token outside the IdP (say, before their
    // old session ended).
    const late = await mintToken("usr_dev");
    const ada = await ssoSession("usr_ada");
    const html = await (await call("/orgs/acme/settings", { session: ada })).text();
    // dev's new token, and olive's wide token and legacy key (hers to revoke).
    expect(html).toContain("2 API tokens, 0 agents, 0 connected apps and 1 legacy API key");
    expect(html).toContain('action="/orgs/acme/settings/sso-credentials/revoke"');

    const sentBefore = sent.length;
    const res = await call("/orgs/acme/settings/sso-credentials/revoke", {
      session: ada,
      method: "POST",
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(
      "/orgs/acme/settings?ssoCredentials=owner_only#sso-required",
    );
    expect(await projectStatus(late.plaintext)).toBe(403);
    expect(sent.slice(sentBefore).map((mail) => mail.to)).toEqual(["dev@acme.example"]);
    const notice = await (
      await call("/orgs/acme/settings?ssoCredentials=owner_only", { session: ada })
    ).text();
    expect(notice).toContain("each owner was emailed once");
    expect(notice).toContain("only the owner can revoke those");

    // Only the owner's are left: the API answers so and revokes nothing.
    const again = await call("/api/orgs/acme/security/sso-credentials/revoke", {
      session: ada,
      method: "POST",
    });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({
      org: "acme",
      revoked: { apiTokens: 0, agents: 0, oauthGrants: 0, legacyKeys: 0 },
      remaining: { apiTokens: 1, agents: 0, oauthGrants: 0, legacyKeys: 1 },
      ownerOnly: { apiTokens: 1, agents: 0, oauthGrants: 0, legacyKeys: 1 },
      complete: false,
    });
    expect(sent.length).toBe(sentBefore + 1);
  });

  it("revokes from the page's save too, when 'Revoke them' is ticked, the owner's for the owner", async () => {
    const late = await mintToken("usr_olive", { kind: "org", orgId: acmeId });
    const sentBefore = sent.length;
    const res = await call("/orgs/acme/settings/sso-required", {
      session: await ssoSession("usr_olive"),
      method: "POST",
      form: { required: "on", revokeExistingCredentials: "on" },
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(
      "/orgs/acme/settings?sso=unchanged&ssoCredentials=revoked#sso-required",
    );
    expect(await projectStatus(late.plaintext)).toBe(401);
    expect(await projectStatus(creds.oliveWide.plaintext)).toBe(403);
    expect(sent.slice(sentBefore).map((mail) => mail.to)).toEqual(["olive@acme.example"]);
  });

  it("revokes at most a batch at a time and says how many remain", async () => {
    await mintToken("usr_dev");
    await mintToken("usr_ada");
    const mini = new Hono<{ Bindings: Env }>();
    mini.get("/", async (c) =>
      c.json(
        await revokeSsoCoveredCredentials(c, logger, {
          org: { id: acmeId, slug: "acme", ownerId: "usr_olive" },
          actorId: "usr_ada",
          via: "api",
          batch: 1,
        }),
      ),
    );
    const first = (await (await mini.fetch(new Request(`${ORIGIN}/`), env)).json()) as Record<
      string,
      unknown
    >;
    expect(first).toMatchObject({
      outcome: "done",
      revoked: { apiTokens: 1, agents: 0, oauthGrants: 0, legacyKeys: 0 },
      remaining: { apiTokens: 1, agents: 0, oauthGrants: 0, legacyKeys: 0 },
    });
    const second = (await (await mini.fetch(new Request(`${ORIGIN}/`), env)).json()) as Record<
      string,
      unknown
    >;
    expect(second).toMatchObject({
      remaining: { apiTokens: 0, agents: 0, oauthGrants: 0, legacyKeys: 0 },
    });
  });
});

describe("re-saving it on when the owner has lost their passkey", () => {
  it("is refused, but a setting already on stays on, and turning it off still works", async () => {
    removeOwnerPasskeys();
    const ada = await ssoSession("usr_ada");
    const res = await call("/api/orgs/acme/security", {
      session: ada,
      method: "PUT",
      json: { requireSsoForVerifiedDomains: true },
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Record<string, unknown>).code).toBe(
      "SSO_OWNER_SECOND_FACTOR_REQUIRED",
    );
    expect(kv.store.has(orgSsoRequiredKey(acmeId))).toBe(true);
    expect((await security(ada)).requireSsoForVerifiedDomains).toBe(true);
  });
});

describe("break-glass needs the owner's second factor", () => {
  it("refuses the owner's magic link without a passkey: no session, audited and emailed", async () => {
    // The setting is on (the owner had a passkey then) and the owner has none now.
    expect(kv.store.has(orgSsoRequiredKey(acmeId))).toBe(true);
    const sentBefore = sent.length;
    const sessionsBefore = sessionCount("usr_olive");
    const link = await makeMagicLink("olive@acme.example");
    const res = await useMagicLink(link);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/auth/login?error=break_glass_second_factor");
    expect(sessionCookie(res)).toBeUndefined();
    expect(res.headers.get("Set-Cookie") ?? "").not.toContain("stratum_2fa=");
    expect(sessionCount("usr_olive")).toBe(sessionsBefore);

    // The attempt is recorded and told, but no break-glass sign-in happened.
    expect(auditRows("org.sso_break_glass_sign_in")).toHaveLength(0);
    const refused = auditRows("org.sso_break_glass_refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ actor_id: "usr_olive", org_id: acmeId });
    expect(JSON.parse(refused[0]?.detail ?? "{}")).toMatchObject({ reason: "no_second_factor" });
    const mails = sent.slice(sentBefore);
    expect(mails.map((mail) => mail.to).sort()).toEqual(["ada@acme.example", "olive@acme.example"]);
    expect(mails.find((mail) => mail.to === "olive@acme.example")?.subject).toBe(
      "A sign-in to your Stratum account without single sign-on was refused",
    );
    expect(mails.find((mail) => mail.to === "ada@acme.example")?.subject).toBe(
      "A sign-in as your organization's owner without single sign-on was refused",
    );

    // Replaying the link gets nothing either.
    const replay = await useMagicLink(link);
    expect(sessionCookie(replay)).toBeUndefined();
    expect(sessionCount("usr_olive")).toBe(sessionsBefore);

    // The login page says what to do.
    const login = await call("/auth/login?error=break_glass_second_factor");
    expect(await login.text()).toContain("needs a passkey on your account");

    // The org's activity page shows the refused attempt.
    const activity = await (
      await call("/orgs/acme/activity", { session: await ssoSession("usr_ada") })
    ).text();
    expect(activity).toContain("break-glass needs a passkey");
  });

  it("never mints a break-glass session without a second factor, however it is asked", async () => {
    // `mintBrowserSession` is the one place a browser session is minted; a
    // break-glass sign-in that reached it without passing a second factor is
    // refused there too.
    await addOwnerPasskey();
    const mini = new Hono<{ Bindings: Env }>();
    mini.get("/", async (c) => {
      const minted = await mintBrowserSession(c, logger, {
        userId: "usr_olive",
        method: "magic-link",
        rememberMe: true,
        redirectTo: "/",
      });
      return c.json(minted.success ? { to: minted.data } : { error: true });
    });
    const before = sessionCount("usr_olive");
    const res = await mini.fetch(new Request(`${ORIGIN}/`), env);
    expect(await res.json()).toEqual({ to: "/auth/login?error=break_glass_second_factor" });
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(sessionCount("usr_olive")).toBe(before);
  });

  it("asks an owner with a passkey for it, and the half-signed-in state opens nothing", async () => {
    const before = sessionCount("usr_olive");
    const res = await useMagicLink(await makeMagicLink("olive@acme.example"));
    expect(res.headers.get("Location")).toBe("/auth/2fa");
    expect(sessionCookie(res)).toBeUndefined();
    expect(sessionCount("usr_olive")).toBe(before);
    const pending = /stratum_2fa=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "")?.[1];
    expect(pending).toBeDefined();

    // Going straight to another page with the pending cookie is not signed in.
    const cookie = `stratum_2fa=${pending}`;
    expect((await call("/api/users/me", { cookie })).status).toBe(401);
    expect((await call("/api/orgs/acme/security", { cookie })).status).toBe(401);
    const settings = await call("/orgs/acme/settings", { cookie, accept: "text/html" });
    expect(settings.status).not.toBe(200);
    expect(sessionCount("usr_olive")).toBe(before);

    // A wrong recovery code mints nothing.
    const wrong = await call("/auth/2fa/recovery", {
      method: "POST",
      form: { code: "aaaa-bbbb-cccc" },
      cookie,
    });
    expect(sessionCookie(wrong)).toBeUndefined();

    // The second factor passed: the break-glass session, audited and emailed as before.
    const codes = await issueRecoveryCodes(env.DB, logger, "usr_olive");
    if (!codes.success) throw new Error("recovery codes");
    const sentBefore = sent.length;
    const done = await call("/auth/2fa/recovery", {
      method: "POST",
      form: { code: codes.data[0] ?? "" },
      cookie,
    });
    const session = sessionCookie(done);
    expect(session).toBeDefined();
    expect(auditRows("org.sso_break_glass_sign_in")).toHaveLength(1);
    expect(
      sent
        .slice(sentBefore)
        .map((mail) => mail.to)
        .sort(),
    ).toEqual(["ada@acme.example", "olive@acme.example"]);
    expect((await call("/api/users/me", { session })).status).toBe(200);

    // The pending sign-in was single use.
    const reuse = await call("/auth/2fa/recovery", {
      method: "POST",
      form: { code: codes.data[1] ?? "" },
      cookie,
    });
    expect(sessionCookie(reuse)).toBeUndefined();
  });
});
