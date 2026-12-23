/**
 * "Require SSO for verified domains" (SI-411), end to end.
 *
 * Runs the whole Worker (`src/index.ts`) against a real SQLite D1 and a fake
 * KV, with the IdP, GitHub and Google stubbed at `fetch` (the IdP signs real
 * ES256 id_tokens, so jose verifies them for real). `acme` (owned by olive,
 * ada an admin, dev and cora (a contractor on a personal address) members)
 * has an enabled OIDC connection with `acme.example` verified; `beta` has an
 * unverified one. Olive has a passkey: requiring SSO needs the owner to have
 * one, and break-glass asks for it (SI-440). Each test names the rule it pins.
 */
import { Hono } from "hono";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { notifyOrgAdminsOfBreakGlass } from "../src/services/org-sso-required";
import { issueRecoveryCodes, mintBrowserSession } from "../src/services/second-factor";
import { createAgentSignup } from "../src/storage/agent-signups";
import { createApiToken } from "../src/storage/api-tokens";
import { createMagicLink } from "../src/storage/magic-links";
import { issueTokens, registerClient } from "../src/storage/oauth";
import {
  breakGlassSessionKey,
  emailDomainOf,
  needsDomainNormalising,
  orgSsoRequiredKey,
  sqlEmailDomainOf,
} from "../src/storage/org-sso-required";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import {
  setSsoConnectionEnabled,
  setSsoDomainsVerified,
  upsertSsoConnection,
} from "../src/storage/sso";
import { insertPasskey } from "../src/storage/webauthn";
import type { Env } from "../src/types";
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
const ISSUER = "https://idp.acme.example";
const CLIENT_ID = "stratum-client";
const CLIENT_SECRET = "idp-client-secret";
const TOKEN_ENDPOINT = `${ISSUER}/token`;
const JWKS_URI = `${ISSUER}/jwks`;
const SSO_SECRET = "test-sso-encryption-secret";
const FROM = "noreply@stratum.test";

const keys = await generateKeyPair("ES256");
const publicJwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "ES256" };

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let kv: ReturnType<typeof makeFakeKV>;
let acmeId = "";
let betaId = "";
let acmeConnectionId = "";
const sent: Array<{ to: string; subject: string; text: string }> = [];

/** What the stubbed GitHub, Google and IdP endpoints answer, set per test. */
const stub = {
  githubEmails: [] as Array<{ email: string; primary: boolean; verified: boolean }>,
  githubId: 1,
  google: { sub: "g-1", email: "", email_verified: true },
  idToken: "",
};

const USERS: Array<[string, string, string]> = [
  ["usr_olive", "olive@acme.example", "olive"],
  ["usr_ada", "ada@acme.example", "ada"],
  ["usr_dev", "dev@acme.example", "dev"],
  ["usr_cora", "cora@gmail.com", "cora"],
  ["usr_eve", "eve@evilacme.example", "eve"],
  ["usr_sub", "sam@sub.acme.example", "sam"],
];

beforeAll(async () => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  kv = makeFakeKV();
  env = {
    DB: sqlite.db,
    STATE: kv,
    SSO_ENCRYPTION_SECRET: SSO_SECRET,
    GITHUB_CLIENT_ID: "gh-client",
    GITHUB_CLIENT_SECRET: "gh-secret",
    OAUTH_REDIRECT_URI: `${ORIGIN}/auth/github/callback`,
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "google-secret",
    GOOGLE_REDIRECT_URI: `${ORIGIN}/auth/google/callback`,
    EMAIL: {
      send: vi.fn(async (message: { to: string; subject: string; text: string }) => {
        sent.push(message);
      }),
    },
    EMAIL_FROM_ADDRESS: FROM,
  } as unknown as Env;

  for (const [id, email, username] of USERS) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, email, username, await hashToken(`legacy-${id}`))
      .run();
  }
  const acme = await createOrg(env.DB, logger, "usr_olive", "Acme", "acme");
  const beta = await createOrg(env.DB, logger, "usr_olive", "Beta", "beta");
  if (!acme.success || !beta.success) throw new Error("org setup");
  acmeId = acme.data.id;
  betaId = beta.data.id;
  await addOrgMember(env.DB, logger, acmeId, "usr_ada", "admin");
  await addOrgMember(env.DB, logger, acmeId, "usr_dev", "member");
  await addOrgMember(env.DB, logger, acmeId, "usr_cora", "member");
  await addOrgMember(env.DB, logger, betaId, "usr_ada", "admin");

  const ciphertext = await encryptToken(CLIENT_SECRET, SSO_SECRET, SSO_SECRET_SALT);
  const connection = {
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecretCiphertext: ciphertext,
    authorizationEndpoint: `${ISSUER}/authorize`,
    tokenEndpoint: TOKEN_ENDPOINT,
    jwksUri: JWKS_URI,
  };
  const acmeConnection = await upsertSsoConnection(env.DB, logger, {
    ...connection,
    orgId: acmeId,
    emailDomains: ["acme.example"],
  });
  if (!acmeConnection.success) throw new Error("connection setup");
  acmeConnectionId = acmeConnection.data.connection.id;
  await setSsoDomainsVerified(env.DB, logger, acmeConnectionId, ["acme.example"]);
  await setSsoConnectionEnabled(env.DB, logger, acmeConnectionId, true);
  const betaConnection = await upsertSsoConnection(env.DB, logger, {
    ...connection,
    issuer: "https://idp.beta.example",
    orgId: betaId,
    emailDomains: ["beta.example"],
  });
  if (!betaConnection.success) throw new Error("connection setup");
  // Requiring SSO needs the owner to have a second factor (SI-440).
  const passkey = await insertPasskey(env.DB, logger, {
    userId: "usr_olive",
    name: "laptop",
    credentialId: "cred-olive",
    publicKey: "pk-olive",
    counter: 0,
    transports: [],
  });
  if (!passkey.success) throw new Error("passkey setup");
});

let originalFetch: typeof fetch;
beforeAll(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.startsWith("https://github.com/login/oauth/access_token")) {
      return json({ access_token: "gh-token" });
    }
    if (url === "https://api.github.com/user") return json({ id: stub.githubId, login: "octo" });
    if (url === "https://api.github.com/user/emails") return json(stub.githubEmails);
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return json({ access_token: "google-token" });
    }
    if (url.startsWith("https://www.googleapis.com/oauth2/v3/userinfo")) return json(stub.google);
    if (url.startsWith(JWKS_URI)) return json({ keys: [publicJwk] });
    if (url.startsWith(TOKEN_ENDPOINT)) return json({ id_token: stub.idToken });
    throw new Error(`unexpected fetch: ${url}`);
  }) as never;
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
    accept?: string;
    origin?: string;
    cookie?: string;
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
    new Request(`${ORIGIN}${path}`, { method: opts.method ?? "GET", headers, body }),
    env,
  );
}

async function sessionFor(userId: string, factors: { ssoOrgId?: string } = {}): Promise<string> {
  const s = await createSession(env.DB, userId, logger, true, factors);
  if (!s.success) throw new Error("session setup");
  return `stratum_session=${s.data.id}`;
}

/** The session cookie a response set, or undefined. */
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

function auditRows(action: string): Array<{ detail: string; actor_id: string; org_id: string }> {
  return raw
    .prepare("SELECT detail, actor_id, org_id FROM audit_log WHERE action = ? ORDER BY rowid")
    .all(action) as Array<{ detail: string; actor_id: string; org_id: string }>;
}

async function magicLinkSignIn(
  email: string,
  intent: "login" | "signup" = "login",
  username?: string,
): Promise<Response> {
  const token = `ml-${crypto.randomUUID()}`;
  const made = await createMagicLink(
    env.DB,
    token,
    { email, intent, ...(username !== undefined ? { username } : {}) },
    900,
    logger,
  );
  if (!made.success) throw new Error("magic link setup");
  return call("/auth/email/verify", { method: "POST", form: { token } });
}

/**
 * The owner's break-glass sign-in, all the way: the magic link parks it behind
 * the second factor (SI-440), and a recovery code (the no-script half of
 * /auth/2fa) finishes it. Returns /auth/2fa's answer.
 */
async function breakGlassSignIn(): Promise<Response> {
  const first = await magicLinkSignIn("olive@acme.example");
  expect(first.headers.get("Location")).toBe("/auth/2fa");
  expect(sessionCookie(first)).toBeUndefined();
  const pending = /stratum_2fa=([^;]+)/.exec(first.headers.get("Set-Cookie") ?? "")?.[1];
  const codes = await issueRecoveryCodes(env.DB, logger, "usr_olive");
  if (!codes.success || pending === undefined) throw new Error("second factor setup");
  return call("/auth/2fa/recovery", {
    method: "POST",
    form: { code: codes.data[0] ?? "" },
    cookie: `stratum_2fa=${pending}`,
  });
}

async function oauthCallback(provider: "github" | "google"): Promise<Response> {
  const state = `st${crypto.randomUUID().replace(/-/g, "")}`;
  await kv.put(`oauth_state:${state}`, "1");
  return call(`/auth/${provider}/callback?code=c1&state=${state}`, {
    cookie: `stratum_oauth_state=${state}`,
  });
}

/** A full OIDC sign-in through acme's connection, as `email`. */
async function ssoSignIn(email: string, sub = `sub-${email}`): Promise<Response> {
  const start = await call("/auth/sso/acme/start");
  expect(start.status).toBe(302);
  const location = new URL(start.headers.get("Location") ?? "");
  const state = location.searchParams.get("state") ?? "";
  const nonce = location.searchParams.get("nonce") ?? "";
  const cookie = /stratum_sso_state=([^;]+)/.exec(start.headers.get("Set-Cookie") ?? "")?.[1];
  stub.idToken = await new SignJWT({ nonce, email, email_verified: true })
    .setProtectedHeader({ alg: "ES256", kid: "k1" })
    .setIssuer(ISSUER)
    .setAudience(CLIENT_ID)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);
  return call(`/auth/sso/callback?code=c1&state=${state}`, {
    cookie: `stratum_sso_state=${cookie}`,
  });
}

/** The acme connection's current version, as a stored setting binds it. */
function acmeConnectionVersion(): {
  connectionId: string;
  domainsVerifiedAt: string;
  updatedAt: string;
} {
  const row = raw
    .prepare("SELECT id, domains_verified_at, updated_at FROM org_sso_connections WHERE id = ?")
    .get(acmeConnectionId) as { id: string; domains_verified_at: string; updated_at: string };
  return {
    connectionId: row.id,
    domainsVerifiedAt: row.domains_verified_at,
    updatedAt: row.updated_at,
  };
}

/** Store acme's setting as on, bound to the connection as it is now. */
async function storeAcmeRequired(): Promise<void> {
  await kv.put(
    orgSsoRequiredKey(acmeId),
    JSON.stringify({
      setBy: "usr_ada",
      setAt: new Date().toISOString(),
      connection: acmeConnectionVersion(),
    }),
  );
}

/** Let the clock move, so two connection writes get different `updated_at` stamps. */
async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

async function setRequired(session: string, value: boolean, slug = "acme"): Promise<Response> {
  return call(`/api/orgs/${slug}/security`, {
    session,
    method: "PUT",
    json: { requireSsoForVerifiedDomains: value },
  });
}

// --- tests --------------------------------------------------------------------

describe("emailDomainOf", () => {
  it("takes the part after the last @, trimmed and lowercased, ignoring plus-addressing", () => {
    expect(emailDomainOf(" Dev+tag@ACME.example ")).toBe("acme.example");
    expect(emailDomainOf('"a@b"@acme.example')).toBe("acme.example");
    expect(emailDomainOf("no-at-sign")).toBe("");
  });

  it("drops one trailing dot and converts a Unicode domain to its ASCII form", () => {
    expect(emailDomainOf("x@acme.example.")).toBe("acme.example");
    expect(emailDomainOf("x@b\u00fccher.example")).toBe("xn--bcher-kva.example");
    expect(emailDomainOf("x@B\u00dcCHER.example.")).toBe("xn--bcher-kva.example");
    expect(emailDomainOf("x@acme\u3002example")).toBe("acme.example");
  });

  it("compares a domain that is not a bare host name as it is", () => {
    expect(emailDomainOf("x@acme.example/evil")).toBe("acme.example/evil");
    expect(emailDomainOf("x@acme.example:443")).toBe("acme.example:443");
    expect(emailDomainOf("x@[::1]")).toBe("[::1]");
  });
});

describe("the session query's reading of a domain", () => {
  it("reads the domain as SQLite's lower(trim()) does: spaces and ASCII only", () => {
    expect(sqlEmailDomainOf(" Dev@ACME.example ")).toBe("acme.example");
    expect(sqlEmailDomainOf("x@acme.example.")).toBe("acme.example.");
    expect(sqlEmailDomainOf("x@B\u00dcCHER.example")).toBe("b\u00dccher.example");
    expect(sqlEmailDomainOf("x@acme.example\t")).toBe("acme.example\t");
    expect(sqlEmailDomainOf("no-at-sign")).toBe("");
  });

  it("asks for a normalised lookup only when normalising changes the domain", () => {
    expect(needsDomainNormalising("dev@acme.example")).toBe(false);
    expect(needsDomainNormalising(" Dev@ACME.example ")).toBe(false);
    expect(needsDomainNormalising("no-at-sign")).toBe(false);
    expect(needsDomainNormalising("x@acme.example.")).toBe(true);
    expect(needsDomainNormalising("x@b\u00fccher.example")).toBe(true);
    expect(needsDomainNormalising("x@acme.example\t")).toBe(true);
    // The Kelvin sign lowercases to an ASCII "k" in JavaScript but not in SQLite.
    expect(needsDomainNormalising("x@\u212Aacme.example")).toBe(true);
  });
});

describe("the setting", () => {
  it("is off by default and readable by any member", async () => {
    const res = await call("/api/orgs/acme/security", { session: await sessionFor("usr_cora") });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, unknown>).requireSsoForVerifiedDomains).toBe(
      false,
    );
  });

  it("can't be turned on without an enabled connection with verified domains", async () => {
    const ada = await sessionFor("usr_ada");
    const res = await setRequired(ada, true, "beta");
    expect(res.status).toBe(409);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("SSO_CONNECTION_NOT_ACTIVE");
    expect(body.connection).toBe("unverified");
    expect(kv.store.has(orgSsoRequiredKey(betaId))).toBe(false);

    // The page refuses it the same way.
    const page = await call("/orgs/beta/settings/sso-required", {
      session: ada,
      method: "POST",
      form: { required: "on" },
    });
    expect(page.status).toBe(409);
    expect(await page.text()).toContain("Verify the SSO connection");
    expect(kv.store.has(orgSsoRequiredKey(betaId))).toBe(false);
  });

  it("can't be changed by a member who is not an admin", async () => {
    const dev = await sessionFor("usr_cora");
    expect((await setRequired(dev, true)).status).toBe(403);
    const page = await call("/orgs/acme/settings/sso-required", {
      session: dev,
      method: "POST",
      form: { required: "on" },
    });
    expect(page.status).toBe(404);
    expect(kv.store.has(orgSsoRequiredKey(acmeId))).toBe(false);
  });

  it("refuses a cross-site form post (CSRF)", async () => {
    const res = await call("/orgs/acme/settings/sso-required", {
      session: await sessionFor("usr_ada"),
      method: "POST",
      form: { required: "on" },
      origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
    expect(kv.store.has(orgSsoRequiredKey(acmeId))).toBe(false);
  });

  it("is turned on by an admin, audited with actor and old and new value, and shown", async () => {
    const ada = await sessionFor("usr_ada");
    const page = await call("/orgs/acme/settings", { session: ada });
    expect(await page.text()).toContain("Break-glass");

    const res = await call("/orgs/acme/settings/sso-required", {
      session: ada,
      method: "POST",
      form: { required: "on" },
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/orgs/acme/settings?sso=on#sso-required");
    expect(kv.store.has(orgSsoRequiredKey(acmeId))).toBe(true);
    const rows = auditRows("org.sso_required_changed");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor_id).toBe("usr_ada");
    expect(rows[0]?.org_id).toBe(acmeId);
    expect(JSON.parse(rows[0]?.detail ?? "{}")).toMatchObject({
      requireSso: true,
      previous: false,
      via: "page",
    });

    // Ada signed in by magic link, so that session has just ended: from now
    // on she uses an SSO session. Saving it again changes nothing and writes
    // no entry.
    expect((await call("/api/users/me", { session: ada })).status).toBe(401);
    const sso = await sessionFor("usr_ada", { ssoOrgId: acmeId });
    const again = await setRequired(sso, true);
    expect(again.status).toBe(200);
    expect(((await again.json()) as Record<string, unknown>).requireSsoForVerifiedDomains).toBe(
      true,
    );
    expect(auditRows("org.sso_required_changed")).toHaveLength(1);

    // The org activity page shows who turned it on.
    const activity = await call("/orgs/acme/activity", { session: sso });
    const html = await activity.text();
    expect(html).toContain("required single sign-on for the verified domains");
  });
});

describe("with the setting on", () => {
  it("refuses a magic link for a verified-domain address, with the SSO page", async () => {
    const res = await magicLinkSignIn("dev@acme.example");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/auth/sso/acme/required");
    expect(sessionCookie(res)).toBeUndefined();
    expect(sessionCount("usr_dev")).toBe(0);
    const refused = auditRows("auth.failed").filter((row) => row.detail.includes('"sso_required"'));
    expect(refused.some((row) => row.actor_id === "usr_dev" && row.org_id === acmeId)).toBe(true);
  });

  it("refuses a magic link for an org admin: break-glass is the owner's alone", async () => {
    const res = await magicLinkSignIn("ada@acme.example");
    expect(res.headers.get("Location")).toBe("/auth/sso/acme/required");
    expect(sessionCookie(res)).toBeUndefined();
  });

  it("refuses a sign-up by magic link before any account exists", async () => {
    const res = await magicLinkSignIn("newbie@acme.example", "signup", "newbie");
    expect(res.headers.get("Location")).toBe("/auth/sso/acme/required");
    const row = raw.prepare("SELECT id FROM users WHERE email = ?").get("newbie@acme.example");
    expect(row).toBeUndefined();
  });

  it("leaves other domains alone, matching the domain exactly", async () => {
    for (const email of ["cora@gmail.com", "eve@evilacme.example", "sam@sub.acme.example"]) {
      const res = await magicLinkSignIn(email);
      expect(sessionCookie(res), email).toBeDefined();
    }
  });

  it("refuses GitHub sign-in for a verified-domain address and links nothing", async () => {
    stub.githubId = 4242;
    stub.githubEmails = [{ email: "dev@acme.example", primary: true, verified: true }];
    const res = await oauthCallback("github");
    expect(res.headers.get("Location")).toBe("/auth/sso/acme/required");
    expect(sessionCookie(res)).toBeUndefined();
    const dev = raw.prepare("SELECT github_id FROM users WHERE id = ?").get("usr_dev") as {
      github_id: string | null;
    };
    expect(dev.github_id).toBeNull();
  });

  it("refuses GitHub sign-in to an off-domain account when GitHub asserts a verified-domain address", async () => {
    raw.prepare("UPDATE users SET github_id = ? WHERE id = ?").run("777", "usr_cora");
    stub.githubId = 777;
    stub.githubEmails = [{ email: "cora@acme.example", primary: true, verified: true }];
    const res = await oauthCallback("github");
    expect(res.headers.get("Location")).toBe("/auth/sso/acme/required");
    expect(sessionCookie(res)).toBeUndefined();

    // With her personal address as GitHub's, the same account signs in.
    stub.githubEmails = [{ email: "cora@gmail.com", primary: true, verified: true }];
    expect(sessionCookie(await oauthCallback("github"))).toBeDefined();
  });

  it("refuses Google sign-in for a verified-domain address", async () => {
    stub.google = { sub: "g-dev", email: "dev@acme.example", email_verified: true };
    const res = await oauthCallback("google");
    expect(res.headers.get("Location")).toBe("/auth/sso/acme/required");
    expect(sessionCookie(res)).toBeUndefined();
    const identity = raw.prepare("SELECT id FROM identities WHERE subject = ?").get("g-dev");
    expect(identity).toBeUndefined();
  });

  it("lets SSO sign-in through, and the SSO session keeps working", async () => {
    const res = await ssoSignIn("dev@acme.example");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");
    const cookie = sessionCookie(res);
    expect(cookie).toBeDefined();
    const me = await call("/api/users/me", { session: cookie });
    expect(me.status).toBe(200);
  });

  it("ends an existing web session of a verified-domain member on its next use", async () => {
    const session = await sessionFor("usr_dev");
    const before = sessionCount("usr_dev");
    const page = await call("/settings", { session, accept: "text/html" });
    expect(page.status).toBe(302);
    expect(page.headers.get("Location")).toBe("/auth/sso/acme/required");
    expect(page.headers.get("Set-Cookie") ?? "").toContain("stratum_session=;");
    expect(sessionCount("usr_dev")).toBe(before - 1);

    // A script riding the cookie gets a 401 naming where to sign in.
    const api = await call("/api/users/me", { session: await sessionFor("usr_dev") });
    expect(api.status).toBe(401);
    expect(await api.json()).toMatchObject({
      code: "SSO_REQUIRED",
      org: "acme",
      signIn: "/auth/sso/acme/required",
    });

    // A contractor's session on a personal address is not touched.
    const cora = await call("/api/users/me", { session: await sessionFor("usr_cora") });
    expect(cora.status).toBe(200);
  });

  it("lets the owner sign in by magic link (break-glass), audited and emailed each time", async () => {
    const sentBefore = sent.length;
    const auditBefore = auditRows("org.sso_break_glass_sign_in").length;

    const first = await breakGlassSignIn();
    const cookie = sessionCookie(first);
    expect(cookie).toBeDefined();
    const second = await breakGlassSignIn();
    expect(sessionCookie(second)).toBeDefined();

    const rows = auditRows("org.sso_break_glass_sign_in");
    expect(rows).toHaveLength(auditBefore + 2);
    expect(rows.at(-1)).toMatchObject({ actor_id: "usr_olive", org_id: acmeId });
    // The owner is emailed each time, and so is every other admin (ada); the
    // members (dev, cora) are not.
    const mails = sent.slice(sentBefore);
    expect(mails).toHaveLength(4);
    const toOwner = mails.filter((mail) => mail.to === "olive@acme.example");
    const toAdmin = mails.filter((mail) => mail.to === "ada@acme.example");
    expect(toOwner).toHaveLength(2);
    expect(toAdmin).toHaveLength(2);
    expect(toOwner[0]?.subject).toContain("without single sign-on");
    expect(toAdmin[0]?.subject).toBe("Your organization's owner signed in without single sign-on");
    // The admin's email names the owner and the time, and links only to the
    // org's activity page.
    expect(toAdmin[0]?.text).toContain("Owner: olive");
    expect(toAdmin[0]?.text).toContain("Organization: acme");
    expect(toAdmin[0]?.text).toMatch(/When: \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
    const links = toAdmin[0]?.text.match(/https?:\/\/\S+/g) ?? [];
    expect(links).toEqual([`${ORIGIN}/orgs/acme/activity`]);

    // The break-glass session keeps working.
    expect((await call("/api/users/me", { session: cookie })).status).toBe(200);
    expect((await call("/api/users/me", { session: cookie })).status).toBe(200);
  });

  it("ends the owner's sessions that did not come from break-glass", async () => {
    const res = await call("/api/users/me", { session: await sessionFor("usr_olive") });
    expect(res.status).toBe(401);
  });

  it("does not let a break-glass marker keep a non-owner's session alive", async () => {
    const s = await createSession(env.DB, "usr_ada", logger, true, {});
    if (!s.success) throw new Error("session setup");
    await kv.put(
      breakGlassSessionKey(await hashToken(s.data.id)),
      JSON.stringify({ orgId: acmeId, userId: "usr_ada" }),
    );
    const res = await call("/api/users/me", { session: `stratum_session=${s.data.id}` });
    expect(res.status).toBe(401);
  });

  it("keeps API tokens and existing MCP OAuth grants working", async () => {
    const minted = await createApiToken(env.DB, logger, {
      userId: "usr_dev",
      name: "ci",
      scope: "read",
    });
    if (!minted.success) throw new Error("token setup");
    const token = await call("/api/users/me", { bearer: minted.data.plaintext });
    expect(token.status).toBe(200);

    const client = await registerClient(env.DB, logger, {
      clientName: "Editor",
      redirectUris: ["http://127.0.0.1:9000/cb"],
    });
    if (!client.success) throw new Error("client setup");
    const grant = await issueTokens(env.DB, logger, {
      clientId: client.data.client.id,
      userId: "usr_dev",
      scope: "mcp:read",
    });
    if (!grant.success) throw new Error("grant setup");
    const oauth = await call("/api/users/me", { bearer: grant.data.accessToken });
    expect(oauth.status).toBe(200);
  });

  it("checks again when a parked sign-in finishes its passkey step", async () => {
    // `mintBrowserSession` is what /auth/2fa calls once the passkey or a
    // recovery code passes: the org may have turned the rule on since.
    const mini = new Hono<{ Bindings: Env }>();
    mini.get("/finish/:who", async (c) => {
      const userId = c.req.param("who");
      const minted = await mintBrowserSession(
        c,
        logger,
        { userId, method: "magic-link", rememberMe: true, redirectTo: "/" },
        "passkey",
      );
      return c.json(minted.success ? { to: minted.data } : { error: true });
    });
    const before = sessionCount("usr_dev");
    const dev = await mini.fetch(new Request(`${ORIGIN}/finish/usr_dev`), env);
    expect(await dev.json()).toEqual({ to: "/auth/sso/acme/required" });
    expect(dev.headers.get("Set-Cookie")).toBeNull();
    expect(sessionCount("usr_dev")).toBe(before);
    const cora = await mini.fetch(new Request(`${ORIGIN}/finish/usr_cora`), env);
    expect(await cora.json()).toEqual({ to: "/" });
  });

  it("serves the SSO page for a usable connection only, built from the stored slug", async () => {
    const page = await call("/auth/sso/acme/required");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('href="/auth/sso/acme/start"');
    // Unknown, or a connection that can't sign in: the same 404 /start gives.
    expect((await call("/auth/sso/nobody/required")).status).toBe(404);
    expect((await call("/auth/sso/beta/required")).status).toBe(404);
  });
});

describe("break-glass, hardened", () => {
  it("lives 12 hours whatever remember-me said, and can't be refreshed", async () => {
    const puts: Array<{ key: string; ttl: number | undefined }> = [];
    const put = kv.put.bind(kv);
    kv.put = (async (key: string, value: string, opts?: { expirationTtl?: number }) => {
      puts.push({ key, ttl: opts?.expirationTtl });
      return put(key, value, opts as never);
    }) as typeof kv.put;
    let res: Response;
    try {
      // The magic link asked to be remembered (30 days).
      res = await breakGlassSignIn();
    } finally {
      kv.put = put as typeof kv.put;
    }
    const cookie = sessionCookie(res);
    expect(cookie).toBeDefined();
    expect(res.headers.get("Set-Cookie") ?? "").toMatch(/Max-Age=43200/);
    const rawId = cookie?.slice("stratum_session=".length) ?? "";
    const row = raw
      .prepare("SELECT expires_at FROM sessions WHERE id = ?")
      .get(await hashToken(rawId)) as { expires_at: string };
    const left = Date.parse(row.expires_at) - Date.now();
    expect(left).toBeGreaterThan(12 * 60 * 60 * 1000 - 60_000);
    expect(left).toBeLessThanOrEqual(12 * 60 * 60 * 1000);
    // The marker lives exactly as long as the session.
    const marker = puts.find((entry) => entry.key.startsWith("org-sso-break-glass:"));
    expect(marker?.ttl).toBeGreaterThan(43200 - 60);
    expect(marker?.ttl).toBeLessThanOrEqual(43200);

    for (const path of ["/auth/sessions/refresh", "/auth/sessions/refresh?rememberMe=false"]) {
      const refresh = await call(path, { session: cookie, method: "POST" });
      expect(refresh.status).toBe(403);
      expect(await refresh.json()).toMatchObject({ code: "SESSION_NOT_EXTENDABLE" });
      // Refused, not ended: the cookie stays and the session keeps working.
      expect(refresh.headers.get("Set-Cookie")).toBeNull();
    }
    const after = raw
      .prepare("SELECT expires_at FROM sessions WHERE id = ?")
      .get(await hashToken(rawId)) as { expires_at: string };
    expect(after.expires_at).toBe(row.expires_at);
    expect((await call("/api/users/me", { session: cookie })).status).toBe(200);

    // An SSO session of the same account still refreshes as before.
    const sso = await sessionFor("usr_dev", { ssoOrgId: acmeId });
    expect((await call("/auth/sessions/refresh", { session: sso, method: "POST" })).status).toBe(
      200,
    );
  });

  it("asks the owner for their passkey, like any other sign-in", async () => {
    const before = sessionCount("usr_olive");
    const res = await magicLinkSignIn("olive@acme.example");
    expect(res.headers.get("Location")).toBe("/auth/2fa");
    expect(sessionCookie(res)).toBeUndefined();
    expect(sessionCount("usr_olive")).toBe(before);
  });

  it("ends a break-glass session once ownership moves away", async () => {
    const cookie = sessionCookie(await breakGlassSignIn());
    expect((await call("/api/users/me", { session: cookie })).status).toBe(200);
    raw.prepare("UPDATE orgs SET owner_id = ? WHERE id = ?").run("usr_ada", acmeId);
    try {
      const res = await call("/api/users/me", { session: cookie });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: "SSO_REQUIRED" });
    } finally {
      raw.prepare("UPDATE orgs SET owner_id = ? WHERE id = ?").run("usr_olive", acmeId);
    }
  });

  it("answers 503 and keeps the session when the marker can't be read; tokens still work", async () => {
    const cookie = sessionCookie(await breakGlassSignIn());
    const rawId = cookie?.slice("stratum_session=".length) ?? "";
    const minted = await createApiToken(env.DB, logger, {
      userId: "usr_olive",
      name: "ops",
      scope: "read",
    });
    if (!minted.success) throw new Error("token setup");
    const get = kv.get.bind(kv);
    kv.get = (async (key: string, ...rest: unknown[]) => {
      if (key.startsWith("org-sso-break-glass:")) throw new Error("KV down");
      return (get as (...args: unknown[]) => Promise<unknown>)(key, ...rest);
    }) as typeof kv.get;
    try {
      const res = await call("/api/users/me", { session: cookie });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: "SSO_CHECK_UNAVAILABLE" });
      expect(res.headers.get("Set-Cookie")).toBeNull();
      expect(
        raw.prepare("SELECT 1 AS n FROM sessions WHERE id = ?").get(await hashToken(rawId)),
      ).toBeDefined();
      const token = await call("/api/users/me", { bearer: minted.data.plaintext });
      expect(token.status).toBe(200);
    } finally {
      kv.get = get as typeof kv.get;
    }
    expect((await call("/api/users/me", { session: cookie })).status).toBe(200);
  });

  it("ends a covered account's SSO session from a different org on its next use", async () => {
    const res = await call("/api/users/me", {
      session: await sessionFor("usr_dev", { ssoOrgId: betaId }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "SSO_REQUIRED", org: "acme" });
  });
});

describe("other ways in, with the setting on", () => {
  it("refuses completing a parked OAuth sign-up for a covered address", async () => {
    const token = "ab".repeat(32);
    await kv.put(
      `pending_signup:${token}`,
      JSON.stringify({
        provider: "google",
        email: "parked@acme.example",
        suggestedUsername: "parked",
        createdAt: Date.now(),
      }),
    );
    const res = await call("/auth/signup/complete", {
      method: "POST",
      form: { username: "parked" },
      cookie: `stratum_pending_signup=${token}`,
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/auth/sso/acme/required");
    expect(sessionCookie(res)).toBeUndefined();
    expect(raw.prepare("SELECT id FROM users WHERE email = ?").get("parked@acme.example")).toBe(
      undefined,
    );
    expect(kv.store.has(`pending_signup:${token}`)).toBe(false);
  });

  it("refuses an agent sign-up for a covered address", async () => {
    const userCode = "ABCD-EFGH";
    const signup = await createAgentSignup(
      env.DB,
      { email: "agentic@acme.example", username: "agentic", agentName: "Helper" },
      { pollToken: `poll-${crypto.randomUUID()}`, userCode },
      logger,
    );
    if (!signup.success) throw new Error("agent signup setup");
    const token = `ml-${crypto.randomUUID()}`;
    const made = await createMagicLink(
      env.DB,
      token,
      {
        email: "agentic@acme.example",
        intent: "agent-signup",
        username: "agentic",
        agentSignupId: signup.data.id,
      },
      900,
      logger,
    );
    if (!made.success) throw new Error("magic link setup");
    const res = await call("/auth/email/verify", { method: "POST", form: { token, userCode } });
    expect(res.headers.get("Location")).toBe("/auth/sso/acme/required");
    expect(sessionCookie(res)).toBeUndefined();
    expect(raw.prepare("SELECT id FROM users WHERE email = ?").get("agentic@acme.example")).toBe(
      undefined,
    );
  });

  it("refuses a sign-up on a covered domain written with a trailing dot", async () => {
    const res = await magicLinkSignIn("dotted@acme.example.", "signup", "dotted");
    expect(res.headers.get("Location")).toBe("/auth/sso/acme/required");
    expect(raw.prepare("SELECT id FROM users WHERE username = ?").get("dotted")).toBeUndefined();
  });

  it("refuses GitHub asserting a covered address with a trailing dot", async () => {
    stub.githubId = 9191;
    stub.githubEmails = [{ email: "dev@acme.example.", primary: true, verified: true }];
    const res = await oauthCallback("github");
    expect(res.headers.get("Location")).toBe("/auth/sso/acme/required");
    expect(sessionCookie(res)).toBeUndefined();
  });

  it("refuses the Unicode form of a verified punycode domain", async () => {
    // gamma verifies `xn--bcher-kva.example` (bücher.example) and requires SSO.
    const gamma = await createOrg(env.DB, logger, "usr_olive", "Gamma", "gamma");
    if (!gamma.success) throw new Error("org setup");
    const ciphertext = await encryptToken(CLIENT_SECRET, SSO_SECRET, SSO_SECRET_SALT);
    const made = await upsertSsoConnection(env.DB, logger, {
      orgId: gamma.data.id,
      issuer: "https://idp.gamma.example",
      clientId: CLIENT_ID,
      clientSecretCiphertext: ciphertext,
      authorizationEndpoint: "https://idp.gamma.example/authorize",
      tokenEndpoint: "https://idp.gamma.example/token",
      jwksUri: "https://idp.gamma.example/jwks",
      emailDomains: ["xn--bcher-kva.example"],
    });
    if (!made.success) throw new Error("connection setup");
    const id = made.data.connection.id;
    await setSsoDomainsVerified(env.DB, logger, id, ["xn--bcher-kva.example"]);
    await setSsoConnectionEnabled(env.DB, logger, id, true);
    const row = raw
      .prepare("SELECT domains_verified_at, updated_at FROM org_sso_connections WHERE id = ?")
      .get(id) as { domains_verified_at: string; updated_at: string };
    await kv.put(
      orgSsoRequiredKey(gamma.data.id),
      JSON.stringify({
        setBy: "usr_olive",
        setAt: new Date().toISOString(),
        connection: {
          connectionId: id,
          domainsVerifiedAt: row.domains_verified_at,
          updatedAt: row.updated_at,
        },
      }),
    );

    const res = await magicLinkSignIn("reader@b\u00fccher.example", "signup", "reader");
    expect(res.headers.get("Location")).toBe("/auth/sso/gamma/required");
    expect(raw.prepare("SELECT id FROM users WHERE username = ?").get("reader")).toBeUndefined();
  });

  it("audits refusals of different addresses apart, without writing the address", async () => {
    const before = auditRows("auth.failed").length;
    await magicLinkSignIn("first-new@acme.example", "signup", "firstnew");
    await magicLinkSignIn("second-new@acme.example", "signup", "secondnew");
    const rows = raw
      .prepare("SELECT subject, detail FROM audit_log WHERE action = 'auth.failed' ORDER BY rowid")
      .all()
      .slice(before) as Array<{ subject: string; detail: string }>;
    const refused = rows.filter((row) => row.detail.includes('"sso_required"'));
    expect(refused).toHaveLength(2);
    const subjects = refused.map((row) => row.subject);
    expect(new Set(subjects).size).toBe(2);
    for (const row of refused) {
      expect(row.subject).toMatch(new RegExp(`^${acmeId}:[0-9a-f]{64}$`));
      expect(row.subject).not.toContain("new@");
      expect(row.detail).not.toContain("@acme.example");
    }
  });

  it("refuses /dev-login for a covered account", async () => {
    const res = await app.fetch(new Request("http://localhost/dev-login?email=dev@acme.example"), {
      ...env,
      DEV_LOGIN_ENABLED: "true",
    } as Env);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/auth/sso/acme/required");
    expect(sessionCookie(res)).toBeUndefined();
  });

  it("keeps the setting on when the SCIM token is rotated", async () => {
    const ada = await sessionFor("usr_ada", { ssoOrgId: acmeId });
    const rotated = await call("/api/orgs/acme/sso/scim-token", { session: ada, method: "POST" });
    expect(rotated.status).toBe(200);
    expect(sessionCookie(await magicLinkSignIn("dev@acme.example"))).toBeUndefined();
    const read = await call("/api/orgs/acme/security", { session: ada });
    expect(((await read.json()) as Record<string, unknown>).requireSsoForVerifiedDomains).toBe(
      true,
    );
  });
});

describe("PUT /api/orgs/:slug/security with the SSO requirement", () => {
  it("writes nothing else when the SSO write fails", async () => {
    const ada = await sessionFor("usr_ada", { ssoOrgId: acmeId });
    expect((await setRequired(ada, false)).status).toBe(200);
    const before = raw
      .prepare("SELECT ip_allowlist, require_second_factor FROM orgs WHERE id = ?")
      .get(acmeId);
    const put = kv.put.bind(kv);
    kv.put = (async (key: string, ...rest: unknown[]) => {
      if (key === orgSsoRequiredKey(acmeId)) throw new Error("KV down");
      return (put as (...args: unknown[]) => Promise<void>)(key, ...rest);
    }) as typeof kv.put;
    let res: Response;
    try {
      res = await call("/api/orgs/acme/security", {
        session: ada,
        method: "PUT",
        json: {
          requireSsoForVerifiedDomains: true,
          ipAllowlist: ["0.0.0.0/0"],
          allowSelfLockout: true,
          requireSecondFactor: true,
        },
      });
    } finally {
      kv.put = put as typeof kv.put;
    }
    expect(res.status).toBe(500);
    expect(
      raw.prepare("SELECT ip_allowlist, require_second_factor FROM orgs WHERE id = ?").get(acmeId),
    ).toEqual(before);
    expect(kv.store.has(orgSsoRequiredKey(acmeId))).toBe(false);
    expect((await setRequired(ada, true)).status).toBe(200);
  });

  it("writes nothing when the connection is not active", async () => {
    const ada = await sessionFor("usr_ada", { ssoOrgId: acmeId });
    const before = raw.prepare("SELECT ip_allowlist FROM orgs WHERE id = ?").get(betaId);
    const res = await call("/api/orgs/beta/security", {
      session: ada,
      method: "PUT",
      json: {
        requireSsoForVerifiedDomains: true,
        ipAllowlist: ["0.0.0.0/0"],
        allowSelfLockout: true,
      },
    });
    expect(res.status).toBe(409);
    expect(raw.prepare("SELECT ip_allowlist FROM orgs WHERE id = ?").get(betaId)).toEqual(before);
  });
});

describe("when the connection stops being active", () => {
  it("turns the requirement off with an audit entry, and sign-in opens again", async () => {
    const ada = await sessionFor("usr_ada", { ssoOrgId: acmeId });
    const disabled = await call("/api/orgs/acme/sso/disable", { session: ada, method: "POST" });
    expect(disabled.status).toBe(200);
    expect(kv.store.has(orgSsoRequiredKey(acmeId))).toBe(false);
    const last = auditRows("org.sso_required_changed").at(-1);
    expect(JSON.parse(last?.detail ?? "{}")).toMatchObject({
      requireSso: false,
      previous: true,
      via: "connection",
      reason: "connection_disabled",
    });
    expect(sessionCookie(await magicLinkSignIn("dev@acme.example"))).toBeDefined();

    // Enabling the connection again does not bring the requirement back.
    await setSsoConnectionEnabled(env.DB, logger, acmeConnectionId, true);
    expect(sessionCookie(await magicLinkSignIn("dev@acme.example"))).toBeDefined();
  });

  it("stops enforcing at once even if the setting is still stored", async () => {
    await storeAcmeRequired();
    expect(sessionCookie(await magicLinkSignIn("dev@acme.example"))).toBeUndefined();
    await tick();
    await setSsoConnectionEnabled(env.DB, logger, acmeConnectionId, false);
    expect(sessionCookie(await magicLinkSignIn("dev@acme.example"))).toBeDefined();
    await tick();
    await setSsoConnectionEnabled(env.DB, logger, acmeConnectionId, true);
  });

  it("does not bring a stored setting back when the connection is disabled then re-enabled (race)", async () => {
    // The admin's "on" landed in KV after the disable had cleared it: the
    // record is still there, bound to the connection as it was.
    await storeAcmeRequired();
    const ada = await sessionFor("usr_ada", { ssoOrgId: acmeId });
    expect(sessionCookie(await magicLinkSignIn("dev@acme.example"))).toBeUndefined();
    await tick();
    await setSsoConnectionEnabled(env.DB, logger, acmeConnectionId, false);
    await tick();
    await setSsoConnectionEnabled(env.DB, logger, acmeConnectionId, true);

    const auditBefore = auditRows("org.sso_required_changed").length;
    // The connection is active again, and enforcement stays off.
    expect(sessionCookie(await magicLinkSignIn("dev@acme.example"))).toBeDefined();
    const devSession = await sessionFor("usr_dev");
    expect((await call("/api/users/me", { session: devSession })).status).toBe(200);
    // The stale record was removed and the stop audited, once.
    expect(kv.store.has(orgSsoRequiredKey(acmeId))).toBe(false);
    const stops = auditRows("org.sso_required_changed").slice(auditBefore);
    expect(stops).toHaveLength(1);
    expect(JSON.parse(stops[0]?.detail ?? "{}")).toMatchObject({
      requireSso: false,
      reason: "connection_changed",
    });
    const read = await call("/api/orgs/acme/security", { session: ada });
    expect(((await read.json()) as Record<string, unknown>).requireSsoForVerifiedDomains).toBe(
      false,
    );
    const activity = await (await call("/orgs/acme/activity", { session: ada })).text();
    expect(activity).toContain(
      "Stratum stopped requiring single sign-on because the SSO connection changed",
    );

    // Until an admin turns it on again.
    expect((await setRequired(ada, true)).status).toBe(200);
    expect(sessionCookie(await magicLinkSignIn("dev@acme.example"))).toBeUndefined();
  });

  it("shows a stored setting bound to an earlier connection as off", async () => {
    await kv.put(
      orgSsoRequiredKey(acmeId),
      JSON.stringify({
        setBy: "usr_ada",
        setAt: new Date().toISOString(),
        connection: { ...acmeConnectionVersion(), updatedAt: "2000-01-01T00:00:00.000Z" },
      }),
    );
    const ada = await sessionFor("usr_ada", { ssoOrgId: acmeId });
    const read = await call("/api/orgs/acme/security", { session: ada });
    expect(((await read.json()) as Record<string, unknown>).requireSsoForVerifiedDomains).toBe(
      false,
    );
    await kv.delete(orgSsoRequiredKey(acmeId));
  });

  it("fails closed when the setting can't be read", async () => {
    await kv.put(orgSsoRequiredKey(acmeId), "not json");
    const res = await magicLinkSignIn("dev@acme.example");
    expect(sessionCookie(res)).toBeUndefined();
    expect(res.headers.get("Location")).toBe("/auth/login?error=sso_check_unavailable");
    // An off-domain address is unaffected.
    expect(sessionCookie(await magicLinkSignIn("cora@gmail.com"))).toBeDefined();
    await kv.delete(orgSsoRequiredKey(acmeId));
  });
});

describe("sessions of addresses whose domain needs normalising", () => {
  /** Turn on the requirement for `orgId`, bound to `connectionId` as it is now. */
  async function storeRequired(orgId: string, connectionId: string): Promise<void> {
    const row = raw
      .prepare("SELECT domains_verified_at, updated_at FROM org_sso_connections WHERE id = ?")
      .get(connectionId) as { domains_verified_at: string; updated_at: string };
    await kv.put(
      orgSsoRequiredKey(orgId),
      JSON.stringify({
        setBy: "usr_olive",
        setAt: new Date().toISOString(),
        connection: {
          connectionId,
          domainsVerifiedAt: row.domains_verified_at,
          updatedAt: row.updated_at,
        },
      }),
    );
  }

  /** Whether any SQL prepared while `run` ran lists the active SSO connections. */
  async function listsActiveConnections(run: () => Promise<void>): Promise<boolean> {
    const prepare = vi.spyOn(env.DB, "prepare");
    try {
      await run();
      return prepare.mock.calls.some(([sql]) =>
        /SELECT id, org_id, email_domains, domains_verified_at/.test(String(sql)),
      );
    } finally {
      prepare.mockRestore();
    }
  }

  const PUNY = emailDomainOf("x@m\u00fcnchen.example");
  let deltaId = "";
  let deltaConnectionId = "";

  beforeAll(async () => {
    expect(PUNY).toBe("xn--mnchen-3ya.example");
    for (const [id, email, username] of [
      ["usr_trail", "trail@acme.example.", "trail"],
      ["usr_uni", "uni@M\u00dcNCHEN.example", "uni"],
      ["usr_plain", "plain@elsewhere.example", "plain"],
    ] as const) {
      await env.DB.prepare(
        "INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)",
      )
        .bind(id, email, username, await hashToken(`legacy-${id}`))
        .run();
    }
    const delta = await createOrg(env.DB, logger, "usr_olive", "Delta", "delta");
    if (!delta.success) throw new Error("org setup");
    deltaId = delta.data.id;
    const ciphertext = await encryptToken(CLIENT_SECRET, SSO_SECRET, SSO_SECRET_SALT);
    const made = await upsertSsoConnection(env.DB, logger, {
      orgId: deltaId,
      issuer: "https://idp.delta.example",
      clientId: CLIENT_ID,
      clientSecretCiphertext: ciphertext,
      authorizationEndpoint: "https://idp.delta.example/authorize",
      tokenEndpoint: "https://idp.delta.example/token",
      jwksUri: "https://idp.delta.example/jwks",
      emailDomains: [PUNY],
    });
    if (!made.success) throw new Error("connection setup");
    deltaConnectionId = made.data.connection.id;
    await setSsoDomainsVerified(env.DB, logger, deltaConnectionId, [PUNY]);
    await setSsoConnectionEnabled(env.DB, logger, deltaConnectionId, true);
  });

  it("ends a trailing-dot or Unicode-domain session made before the setting was turned on", async () => {
    await kv.delete(orgSsoRequiredKey(acmeId));
    await kv.delete(orgSsoRequiredKey(deltaId));
    const trail = await sessionFor("usr_trail");
    const uni = await sessionFor("usr_uni");
    const plain = await sessionFor("usr_plain");
    for (const session of [trail, uni, plain]) {
      expect((await call("/api/users/me", { session })).status).toBe(200);
    }

    await storeAcmeRequired();
    await storeRequired(deltaId, deltaConnectionId);
    const trailBefore = sessionCount("usr_trail");
    const uniBefore = sessionCount("usr_uni");

    const trailRes = await call("/api/users/me", { session: trail });
    expect(trailRes.status).toBe(401);
    expect(await trailRes.json()).toMatchObject({ code: "SSO_REQUIRED", org: "acme" });
    expect(sessionCount("usr_trail")).toBe(trailBefore - 1);

    const uniPage = await call("/settings", { session: uni, accept: "text/html" });
    expect(uniPage.status).toBe(302);
    expect(uniPage.headers.get("Location")).toBe("/auth/sso/delta/required");
    expect(uniPage.headers.get("Set-Cookie") ?? "").toContain("stratum_session=;");
    expect(sessionCount("usr_uni")).toBe(uniBefore - 1);

    // A plain off-domain address is untouched, and its check lists no connections.
    let plainStatus = 0;
    expect(
      await listsActiveConnections(async () => {
        plainStatus = (await call("/api/users/me", { session: plain })).status;
      }),
    ).toBe(false);
    expect(plainStatus).toBe(200);
  });

  it("keeps a normalised-domain session through its org's SSO", async () => {
    await storeAcmeRequired();
    const session = await sessionFor("usr_trail", { ssoOrgId: acmeId });
    expect((await call("/api/users/me", { session })).status).toBe(200);
  });

  it("answers 503 and keeps the session when the normalised lookup fails", async () => {
    await storeAcmeRequired();
    const session = await sessionFor("usr_trail");
    const before = sessionCount("usr_trail");
    const original = env.DB.prepare.bind(env.DB);
    const prepare = vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (/SELECT id, org_id, email_domains, domains_verified_at/.test(sql)) {
        throw new Error("D1 down");
      }
      return original(sql);
    });
    try {
      const res = await call("/api/users/me", { session });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: "SSO_CHECK_UNAVAILABLE" });
    } finally {
      prepare.mockRestore();
    }
    expect(sessionCount("usr_trail")).toBe(before);
    await kv.delete(orgSsoRequiredKey(acmeId));
    await kv.delete(orgSsoRequiredKey(deltaId));
  });
});

describe("break-glass notices to many admins", () => {
  it("tells every other admin, a page at a time", async () => {
    const many = await createOrg(env.DB, logger, "usr_olive", "Many", "many");
    if (!many.success) throw new Error("org setup");
    const admins: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const id = `usr_admin${i}`;
      await env.DB.prepare(
        "INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)",
      )
        .bind(id, `admin${i}@many.example`, `admin${i}`, await hashToken(`legacy-${id}`))
        .run();
      await addOrgMember(env.DB, logger, many.data.id, id, "admin");
      admins.push(`admin${i}@many.example`);
    }
    await addOrgMember(env.DB, logger, many.data.id, "usr_cora", "member");

    const org = { id: many.data.id, slug: "many", ownerId: "usr_olive" };
    const mini = new Hono<{ Bindings: Env }>();
    mini.get("/notify/:size", async (c) => {
      await notifyOrgAdminsOfBreakGlass(c, logger, org, "usr_olive", Number(c.req.param("size")));
      return c.json({ ok: true });
    });

    // A short last page (5 admins, pages of 2) and an exact one (pages of 5).
    for (const size of [2, 5]) {
      const before = sent.length;
      const res = await mini.fetch(new Request(`${ORIGIN}/notify/${size}`), env);
      expect(res.status).toBe(200);
      const to = sent.slice(before).map((mail) => mail.to);
      expect([...to].sort()).toEqual(admins);
      expect(to).not.toContain("olive@acme.example");
      expect(to).not.toContain("cora@gmail.com");
    }
  });
});
