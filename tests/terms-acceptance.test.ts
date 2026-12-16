/**
 * SI-262: which version of the Terms of Service each account accepted.
 *
 * With `LEGAL_PAGES_ENABLED = "true"`, every sign-up form that names the Terms
 * records the terms file's `last_updated` date and the time on the new
 * account. A signed-in person whose account accepted no version, or an older
 * one, sees a notice on the app's pages; its OK records the current version
 * and the notice goes. With the variable unset, nothing is recorded, nothing
 * shows and the OK route answers 404.
 *
 * These run the whole Worker against a real SQLite D1, as
 * tests/telemetry-consent-at-signup.test.ts does for the same sign-up doors.
 */
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A fixed version, so the tests do not move when the real terms are edited.
vi.mock("../src/ui/legal-text", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ui/legal-text")>()),
  TERMS_MARKDOWN: [
    "---",
    'title: "Terms of Service"',
    "last_updated: 2026-12-01",
    "---",
    "",
    "Hi.",
  ].join("\n"),
}));

import app from "../src/index";
import { createSession } from "../src/storage/sessions";
import {
  rotateScimToken,
  setSsoConnectionEnabled,
  setSsoDomainsVerified,
  upsertSsoConnection,
} from "../src/storage/sso";
import { createUser } from "../src/storage/users";
import type { Env } from "../src/types";
import { safeReturnPath, termsAcceptanceDue, termsVersionAtSignup } from "../src/ui/legal";
import { SSO_SECRET_SALT, encryptToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeMagicLinkLimiters } from "./helpers/magic-link-limiter";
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
const VERSION = "2026-12-01";
const LEGAL_ON = { LEGAL_PAGES_ENABLED: "true" } as const;
const ISSUER = "https://idp.example.com";
const TOKEN_ENDPOINT = `${ISSUER}/oauth2/token`;
const JWKS_URI = `${ISSUER}/oauth2/jwks`;
const CLIENT_ID = "stratum-client";
// Made per run, so the file carries no key material.
const SSO_SECRET = crypto.randomUUID();
const SSO_DOMAIN = "corp.example.com";
const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const ACCEPT = "/settings/terms/accept";
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const keys = await generateKeyPair("ES256");
const publicJwk = { ...(await exportJWK(keys.publicKey)), kid: "test-key", alg: "ES256" };

interface SentEmail {
  to: string;
  text: string;
}

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let sent: SentEmail[];
let background: Promise<unknown>[];
let idToken = "";

const ctx = {
  waitUntil: (promise: Promise<unknown>) => {
    background.push(promise);
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function makeEnv(overrides: Partial<Env> = {}): Env {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  sent = [];
  background = [];
  return {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    MAGIC_LINK_LIMITER: makeMagicLinkLimiters().namespace,
    EMAIL: {
      send: vi.fn(async (message: SentEmail) => {
        sent.push(message);
        return { messageId: "m" };
      }),
    },
    EMAIL_FROM_ADDRESS: "noreply@stratum.test",
    SSO_ENCRYPTION_SECRET: SSO_SECRET,
    ...overrides,
  } as unknown as Env;
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(JWKS_URI)) return Response.json({ keys: [publicJwk] });
      if (url.startsWith(TOKEN_ENDPOINT)) {
        return Response.json({ id_token: idToken, token_type: "Bearer" });
      }
      return new Response("unexpected", { status: 599 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function call(path: string, init: RequestInit = {}, e: Env = env): Promise<Response> {
  const res = await app.fetch(new Request(`${ORIGIN}${path}`, init), e, ctx);
  await Promise.all(background.splice(0));
  return res;
}

function post(
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
  e: Env = env,
): Promise<Response> {
  return call(
    path,
    {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        "Content-Type": "application/x-www-form-urlencoded",
        "CF-Connecting-IP": "203.0.113.7",
        ...headers,
      },
      body: new URLSearchParams(fields).toString(),
    },
    e,
  );
}

interface TermsRecord {
  terms_version: string | null;
  terms_accepted_at: string | null;
}

/** The terms columns of an account, or undefined when there is no such account. */
function termsOf(email: string): TermsRecord | undefined {
  return raw
    .prepare("SELECT terms_version, terms_accepted_at FROM users WHERE email = ?")
    .get(email) as TermsRecord | undefined;
}

function expectRecorded(email: string): void {
  const row = termsOf(email);
  expect(row?.terms_version).toBe(VERSION);
  expect(row?.terms_accepted_at).toMatch(ISO);
}

function expectNotRecorded(email: string): void {
  const row = termsOf(email);
  expect(row).toBeDefined();
  expect(row).toEqual({ terms_version: null, terms_accepted_at: null });
}

function linkTokenFromEmail(): string {
  const match = sent.at(-1)?.text.match(/verify\?token=([0-9a-f]+)/);
  if (!match?.[1]) throw new Error("no magic link in email");
  return match[1];
}

async function magicLinkSignup(email: string, username: string): Promise<void> {
  const send = await post("/auth/email/send-signup", { email, username });
  expect(send.headers.get("Location")).toContain("success=email_sent");
  const verify = await post("/auth/email/verify", { token: linkTokenFromEmail() });
  expect(verify.status).toBe(302);
  expect(verify.headers.get("Location")).not.toContain("error=");
}

const PENDING_TOKEN = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
  b.toString(16).padStart(2, "0"),
).join("");

async function oauthSignup(email: string, username: string): Promise<void> {
  await env.STATE.put(
    `pending_signup:${PENDING_TOKEN}`,
    JSON.stringify({ provider: "google", email, suggestedUsername: null, createdAt: Date.now() }),
  );
  const res = await post(
    "/auth/signup/complete",
    { username },
    { Cookie: `stratum_pending_signup=${PENDING_TOKEN}` },
  );
  expect(res.status).toBe(302);
  expect(res.headers.get("Location")).not.toContain("error=");
}

async function requestAgentSignup(email: string, username: string): Promise<string> {
  const requested = await call("/api/agent-signup", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.7" },
    body: JSON.stringify({ email, username, agentName: "Claude Code" }),
  });
  expect(requested.status).toBe(202);
  return ((await requested.json()) as { userCode: string }).userCode;
}

async function agentSignup(email: string, username: string): Promise<void> {
  const userCode = await requestAgentSignup(email, username);
  const approved = await post("/auth/email/verify", { token: linkTokenFromEmail(), userCode });
  expect(approved.headers.get("Location")).toContain("agent-approved");
}

async function seedSso(e: Env): Promise<string> {
  raw
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .run("usr_owner", "owner@example.com", "owner-user", "hash_owner");
  raw
    .prepare("INSERT INTO orgs (id, name, slug, owner_id) VALUES (?, ?, ?, ?)")
    .run("org_acme", "Acme", "acme", "usr_owner");
  const upserted = await upsertSsoConnection(e.DB, logger, {
    orgId: "org_acme",
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecretCiphertext: await encryptToken(crypto.randomUUID(), SSO_SECRET, SSO_SECRET_SALT),
    authorizationEndpoint: `${ISSUER}/oauth2/authorize`,
    tokenEndpoint: TOKEN_ENDPOINT,
    jwksUri: JWKS_URI,
    emailDomains: [SSO_DOMAIN],
  });
  if (!upserted.success) throw new Error("seed: connection");
  const id = upserted.data.connection.id;
  const verified = await setSsoDomainsVerified(e.DB, logger, id, [SSO_DOMAIN]);
  const enabled = await setSsoConnectionEnabled(e.DB, logger, id, true);
  if (!verified.success || !enabled.success) throw new Error("seed: enable");
  return id;
}

async function ssoJitSignIn(email: string): Promise<void> {
  await seedSso(env);
  const start = await call("/auth/sso/acme/start");
  expect(start.status).toBe(302);
  const location = new URL(start.headers.get("Location") ?? "");
  const cookie = /stratum_sso_state=([^;]+)/.exec(start.headers.get("Set-Cookie") ?? "")?.[1];
  idToken = await new SignJWT({ nonce: location.searchParams.get("nonce"), email })
    .setProtectedHeader({ alg: "ES256", kid: "test-key" })
    .setIssuer(ISSUER)
    .setAudience(CLIENT_ID)
    .setSubject("idp-subject-1")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);
  const callback = await call(
    `/auth/sso/callback?code=authcode-1&state=${location.searchParams.get("state")}`,
    { headers: { Cookie: `stratum_sso_state=${cookie}` } },
  );
  expect(callback.status).toBe(302);
  expect(callback.headers.get("Location")).not.toContain("error");
}

async function scimProvision(email: string): Promise<void> {
  const connectionId = await seedSso(env);
  const rotated = await rotateScimToken(env.DB, logger, connectionId);
  if (!rotated.success) throw new Error("seed: scim token");
  const res = await call("/scim/v2/Users", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${rotated.data}`,
      "Content-Type": "application/scim+json",
    },
    body: JSON.stringify({ schemas: [USER_SCHEMA], userName: email }),
  });
  expect(res.status).toBe(201);
}

/** An existing account with the given recorded version, and a session cookie for it. */
async function existingAccount(
  version: string | null,
): Promise<{ id: string; cookie: Record<string, string> }> {
  raw
    .prepare(
      "INSERT INTO users (id, email, username, token_hash, terms_version, terms_accepted_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(
      "usr_old",
      "old@example.com",
      "oldperson",
      "hash_old",
      version,
      version === null ? null : "2026-01-01T00:00:00.000Z",
    );
  const session = await createSession(env.DB, "usr_old", logger);
  if (!session.success) throw session.error;
  return { id: "usr_old", cookie: { Cookie: `stratum_session=${session.data.id}` } };
}

/** The notice's markup in a page, or null when the page has none. */
function noticeIn(html: string): string | null {
  return /<section class="terms-notice"[\s\S]*?<\/section>/.exec(html)?.[0] ?? null;
}

async function settingsPage(cookie: Record<string, string>): Promise<string> {
  const res = await call("/settings", { headers: { Accept: "text/html", ...cookie } });
  expect(res.status).toBe(200);
  return res.text();
}

describe("the helpers", () => {
  it("record a version only while the legal pages are on", () => {
    expect(termsVersionAtSignup({ LEGAL_PAGES_ENABLED: "true" })).toBe(VERSION);
    expect(termsVersionAtSignup({})).toBeUndefined();
    expect(termsVersionAtSignup({ LEGAL_PAGES_ENABLED: "1" })).toBeUndefined();
  });

  it("ask for acceptance when nothing or an older version was accepted", () => {
    expect(termsAcceptanceDue(LEGAL_ON, null)).toBe(true);
    expect(termsAcceptanceDue(LEGAL_ON, undefined)).toBe(true);
    expect(termsAcceptanceDue(LEGAL_ON, "2026-11-30")).toBe(true);
    expect(termsAcceptanceDue(LEGAL_ON, VERSION)).toBe(false);
    expect(termsAcceptanceDue(LEGAL_ON, "2027-01-01")).toBe(false);
    expect(termsAcceptanceDue({}, null)).toBe(false);
  });

  it("follow only a same-site path back", () => {
    expect(safeReturnPath("/settings?tab=1")).toBe("/settings?tab=1");
    for (const bad of [
      undefined,
      "",
      "https://evil.test/",
      "//evil.test/",
      "/\\evil.test",
      "/a\\b",
      "/a\nb",
      "javascript:alert(1)",
      "settings",
    ]) {
      expect(safeReturnPath(bad), String(bad)).toBe("/");
    }
  });
});

describe('with LEGAL_PAGES_ENABLED = "true"', () => {
  beforeEach(() => {
    env = makeEnv(LEGAL_ON);
  });

  describe("sign-up records the version and the time", () => {
    it("through a magic-link sign-up", async () => {
      await magicLinkSignup("m@example.com", "magicperson");
      expectRecorded("m@example.com");
    });

    it("through the GitHub or Google username step", async () => {
      await oauthSignup("o@example.com", "oauthperson");
      expectRecorded("o@example.com");
    });

    it("through an agent-requested sign-up, whose approval page names the Terms", async () => {
      await requestAgentSignup("a@example.com", "agenthuman");
      const page = await (await call(`/auth/email/verify?token=${linkTokenFromEmail()}`)).text();
      expect(page).toContain('name="userCode"');
      expect(page).toContain('href="/terms"');

      env = makeEnv(LEGAL_ON);
      await agentSignup("a@example.com", "agenthuman");
      expectRecorded("a@example.com");
    });

    it("from the version the form showed, not from anything in the request", async () => {
      await post("/auth/email/send-signup", {
        email: "m@example.com",
        username: "magicperson",
        termsVersion: "2099-01-01",
      });
      await post("/auth/email/verify", { token: linkTokenFromEmail(), termsVersion: "2099-01-01" });
      expectRecorded("m@example.com");
    });

    it("from the link even if the legal pages were turned off before it was used", async () => {
      await post("/auth/email/send-signup", { email: "m@example.com", username: "magicperson" });
      const token = linkTokenFromEmail();
      const off = { ...env, LEGAL_PAGES_ENABLED: undefined } as unknown as Env;
      const verify = await post("/auth/email/verify", { token }, {}, off);
      expect(verify.headers.get("Location")).not.toContain("error=");
      expectRecorded("m@example.com");
    });

    it("and the new account sees no notice", async () => {
      await magicLinkSignup("m@example.com", "magicperson");
      const id = (
        raw.prepare("SELECT id FROM users WHERE email = ?").get("m@example.com") as { id: string }
      ).id;
      const session = await createSession(env.DB, id, logger);
      if (!session.success) throw session.error;
      const html = await settingsPage({ Cookie: `stratum_session=${session.data.id}` });
      expect(noticeIn(html)).toBeNull();
    });
  });

  describe("paths where nobody is shown the Terms record nothing", () => {
    it("the legacy one-field magic-link form", async () => {
      await post("/auth/email/send", { email: "legacy@example.com" });
      await post("/auth/email/verify", { token: linkTokenFromEmail() });
      expectNotRecorded("legacy@example.com");
    });

    it("an SSO just-in-time account", async () => {
      await ssoJitSignIn(`jit@${SSO_DOMAIN}`);
      expectNotRecorded(`jit@${SSO_DOMAIN}`);
    });

    it("a SCIM-provisioned account", async () => {
      await scimProvision(`scim@${SSO_DOMAIN}`);
      expectNotRecorded(`scim@${SSO_DOMAIN}`);
    });
  });

  describe("an account that has not accepted the current version", () => {
    it.each([
      ["no version", null],
      ["an older version", "2026-06-01"],
    ])("with %s sees the notice, and OK records the current one", async (_label, version) => {
      const { cookie } = await existingAccount(version);

      const before = noticeIn(await settingsPage(cookie));
      expect(before).not.toBeNull();
      expect(before).toContain('href="/terms"');
      expect(before).toContain(`action="${ACCEPT}"`);
      expect(before).toContain('name="return_to" value="/settings"');
      expect(before).toContain(">OK<");
      expect(before?.includes("have changed")).toBe(version !== null);

      const ok = await post(ACCEPT, { return_to: "/settings" }, cookie);
      expect(ok.status).toBe(303);
      expect(ok.headers.get("Location")).toBe("/settings");
      expectRecorded("old@example.com");
      const recorded = termsOf("old@example.com")?.terms_accepted_at;
      expect(recorded).not.toBe("2026-01-01T00:00:00.000Z");

      expect(noticeIn(await settingsPage(cookie))).toBeNull();

      const audit = raw
        .prepare("SELECT actor_id, detail FROM audit_log WHERE action = 'user.terms_accepted'")
        .all() as Array<{ actor_id: string; detail: string }>;
      expect(audit).toEqual([
        { actor_id: "usr_old", detail: JSON.stringify({ termsVersion: VERSION }) },
      ]);
    });

    it("is not blocked: the page renders in full under the notice", async () => {
      const { cookie } = await existingAccount(null);
      const html = await settingsPage(cookie);
      expect(noticeIn(html)).not.toBeNull();
      expect(html).toContain('name="analytics"');
    });

    it("never goes back off-site, and ignores a version in the form", async () => {
      const { cookie } = await existingAccount(null);
      const ok = await post(
        ACCEPT,
        { return_to: "//evil.test/x", termsVersion: "2099-01-01", userId: "usr_owner" },
        cookie,
      );
      expect(ok.headers.get("Location")).toBe("/");
      expectRecorded("old@example.com");
    });

    it("does not record again once accepted", async () => {
      const { cookie } = await existingAccount(VERSION);
      expect(noticeIn(await settingsPage(cookie))).toBeNull();
      const ok = await post(ACCEPT, {}, cookie);
      expect(ok.status).toBe(303);
      expect(termsOf("old@example.com")?.terms_accepted_at).toBe("2026-01-01T00:00:00.000Z");
    });
  });

  describe("the accept route refuses", () => {
    it("an oversized form, recording nothing", async () => {
      const { cookie } = await existingAccount(null);
      const res = await post(ACCEPT, { return_to: "/settings", pad: "x".repeat(9000) }, cookie);
      expect(res.status).toBe(413);
      expectNotRecorded("old@example.com");
    });

    it("a request with no session, recording nothing", async () => {
      await existingAccount(null);
      const res = await post(ACCEPT, {});
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("/auth/login");
      expectNotRecorded("old@example.com");
    });

    it("a cross-site form post", async () => {
      const { cookie } = await existingAccount(null);
      const res = await post(ACCEPT, {}, { ...cookie, Origin: "https://evil.test" });
      expect(res.status).toBe(403);
      expectNotRecorded("old@example.com");
    });

    it("an API token", async () => {
      const created = await createUser(env.DB, "tok@example.com", logger, "tokenperson");
      if (!created.success) throw created.error;
      const res = await call(ACCEPT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${created.data.plaintext}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "",
      });
      expect(res.status).toBe(403);
      expectNotRecorded("tok@example.com");
    });
  });
});

describe("with LEGAL_PAGES_ENABLED unset", () => {
  beforeEach(() => {
    env = makeEnv();
  });

  it("records nothing at sign-up", async () => {
    await magicLinkSignup("m@example.com", "magicperson");
    expectNotRecorded("m@example.com");

    await oauthSignup("o@example.com", "oauthperson");
    expectNotRecorded("o@example.com");

    await agentSignup("a@example.com", "agenthuman");
    expectNotRecorded("a@example.com");
  });

  it("shows no notice and no Terms line on the agent approval page", async () => {
    const { cookie } = await existingAccount(null);
    expect(noticeIn(await settingsPage(cookie))).toBeNull();

    await requestAgentSignup("a@example.com", "agenthuman");
    const page = await (await call(`/auth/email/verify?token=${linkTokenFromEmail()}`)).text();
    expect(page).not.toContain('href="/terms"');
  });

  it("answers 404 on the accept route, recording nothing", async () => {
    const { cookie } = await existingAccount(null);
    const res = await post(ACCEPT, {}, cookie);
    expect(res.status).toBe(404);
    expectNotRecorded("old@example.com");
  });
});
