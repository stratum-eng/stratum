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
const SSO_SECRET = "test-sso-encryption-secret";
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

const PENDING_TOKEN = "ab".repeat(32);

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
    clientSecretCiphertext: await encryptToken("client-secret", SSO_SECRET, SSO_SECRET_SALT),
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
