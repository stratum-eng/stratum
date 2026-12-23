import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/server";
/**
 * SI-387: security notices. An email to the account's own address whenever a
 * credential is added to it or a security setting is turned off.
 *
 * The helper is driven against real SQLite (the user's address comes from the
 * `users` row) and an in-memory KV (the per-kind limiter). The hooks are driven
 * through the real routers: token creation and key rotation, OAuth consent, and
 * passkey enrollment and removal with genuine WebAuthn ceremonies.
 */
import { Hono } from "hono";
import { contextStorage } from "hono/context-storage";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getSecurityNoticeEmail, type SecurityNoticeEvent } from "../src/email/templates";
import { authMiddleware } from "../src/middleware/auth";
import { csrfMiddleware } from "../src/middleware/csrf";
import { orgSecondFactorMiddleware } from "../src/middleware/org-second-factor";
import { securityHeadersMiddleware } from "../src/middleware/security-headers";
import { mcpOAuthRouter } from "../src/routes/mcp-oauth";
import { passkeysRouter } from "../src/routes/passkeys";
import { usersRouter } from "../src/routes/users";
import {
  browserFamily,
  countryCode,
  SECURITY_NOTICE_WINDOW_MS,
  securityNoticeLimitKey,
  securityNoticeRequest,
  sendSecurityNotice,
} from "../src/services/security-notices";
import { createSession } from "../src/storage/sessions";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSoftAuthenticator } from "./helpers/soft-authenticator";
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
const USER = "usr_alice";
const ADDRESS = "alice@example.com";
const FROM = "noreply@stratum.test";
/** A full IP the request carries; no email may contain it. */
const CALLER_IP = "203.0.113.77";
const CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

interface SentEmail {
  to: string;
  from: { email: string; name: string };
  subject: string;
  text: string;
  html: string;
}

/** The n-th sent email, failing the test when there is none. */
function nth<T>(list: T[], index: number): T {
  const item = list[index];
  if (item === undefined) throw new Error(`no email at ${index}`);
  return item;
}

function makeMail() {
  const sent: SentEmail[] = [];
  const send = vi.fn(async (message: SentEmail) => {
    sent.push(message);
  });
  return { sent, send, binding: { send } as unknown as NonNullable<Env["EMAIL"]> };
}

/** Every part of an email a reader could see. */
function whole(email: SentEmail): string {
  return `${email.subject}\n${email.text}\n${email.html}`;
}

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

async function seedUser(raw: Raw, id = USER, email = ADDRESS, legacy = "legacy"): Promise<void> {
  raw
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .run(id, email, id.replace("usr_", ""), await hashToken(legacy));
}

const REQUEST = { origin: ORIGIN, country: "DE", browser: "Firefox" as const };
const TOKEN_EVENT: SecurityNoticeEvent = {
  kind: "api_token",
  tokenName: "ci",
  scope: "read_write",
  expiresAt: "2027-03-01T12:00:00.000Z",
};

describe("sendSecurityNotice", () => {
  let db: D1Database;
  let raw: Raw;
  let kv: ReturnType<typeof makeFakeKV>;
  let mail: ReturnType<typeof makeMail>;
  let env: Env;

  beforeEach(async () => {
    vi.clearAllMocks();
    ({ db, raw } = makeSqliteD1());
    kv = makeFakeKV();
    mail = makeMail();
    env = { DB: db, STATE: kv, EMAIL: mail.binding, EMAIL_FROM_ADDRESS: FROM } as unknown as Env;
    await seedUser(raw);
  });

  it("sends one email to the account's own address with what, when, where and a link", async () => {
    const now = new Date("2026-12-22T10:04:30.000Z");
    const outcome = await sendSecurityNotice(env, logger, USER, TOKEN_EVENT, REQUEST, now);
    expect(outcome).toBe("sent");
    expect(mail.sent).toHaveLength(1);
    const email = nth(mail.sent, 0);
    expect(email.to).toBe(ADDRESS);
    expect(email.from).toEqual({ email: FROM, name: "Stratum" });
    expect(email.subject).toBe("A new API token was created on your Stratum account");
    expect(email.text).toContain("Token name: ci");
    expect(email.text).toContain("Access: Read and write");
    expect(email.text).toContain("Expires: 2027-03-01");
    expect(email.text).toContain("When: 2026-12-22 10:04 UTC");
    expect(email.text).toContain("Country (from the IP address): DE");
    expect(email.text).toContain("Browser: Firefox");
    expect(email.text).toContain(`${ORIGIN}/settings#tokens`);
    expect(email.text).toContain(`${ORIGIN}/settings/security`);
    // Always sent, so no unsubscribe link, but it says why.
    expect(whole(email).toLowerCase()).not.toContain("unsubscribe");
    expect(email.text).toContain("cannot be turned off");
  });

  it("links each kind to the page where it is revoked", async () => {
    const cases: Array<[SecurityNoticeEvent, string]> = [
      [{ kind: "account_key" }, "/settings#legacy-key"],
      [{ kind: "oauth_app", clientName: "Editor", scope: "mcp:read" }, "/settings#connections"],
      [{ kind: "passkey_added", passkeyName: "Laptop" }, "/settings/security#passkeys"],
      [{ kind: "passkey_removed", passkeyName: "Laptop" }, "/settings/security#passkeys"],
      [{ kind: "two_factor_off" }, "/settings/security#passkeys"],
      [{ kind: "recovery_codes" }, "/settings/security#recovery"],
    ];
    for (const [event, path] of cases) {
      expect(await sendSecurityNotice(env, logger, USER, event, REQUEST)).toBe("sent");
      expect(mail.sent.at(-1)?.text).toContain(`${ORIGIN}${path}`);
    }
    expect(mail.sent).toHaveLength(cases.length);
  });

  it("holds a second notice of the same kind inside 10 minutes and counts it in the next", async () => {
    const t0 = new Date("2026-12-22T10:00:00.000Z");
    expect(await sendSecurityNotice(env, logger, USER, TOKEN_EVENT, REQUEST, t0)).toBe("sent");
    const t1 = new Date(t0.getTime() + 60_000);
    expect(await sendSecurityNotice(env, logger, USER, TOKEN_EVENT, REQUEST, t1)).toBe("held");
    expect(mail.sent).toHaveLength(1);

    // Another kind has its own window.
    expect(
      await sendSecurityNotice(env, logger, USER, { kind: "recovery_codes" }, REQUEST, t1),
    ).toBe("sent");
    expect(mail.sent).toHaveLength(2);

    const t2 = new Date(t0.getTime() + SECURITY_NOTICE_WINDOW_MS + 1);
    expect(await sendSecurityNotice(env, logger, USER, TOKEN_EVENT, REQUEST, t2)).toBe("sent");
    expect(mail.sent).toHaveLength(3);
    expect(nth(mail.sent, 2).text).toContain("1 more API token was created as well");
    // The count was spent: the email after that one mentions none.
    const t3 = new Date(t2.getTime() + SECURITY_NOTICE_WINDOW_MS + 1);
    await sendSecurityNotice(env, logger, USER, TOKEN_EVENT, REQUEST, t3);
    expect(nth(mail.sent, 3).text).not.toContain("more API token");
  });

  it("counts every held notice, in the plural", async () => {
    const t0 = new Date("2026-12-22T10:00:00.000Z");
    await sendSecurityNotice(env, logger, USER, TOKEN_EVENT, REQUEST, t0);
    for (let i = 1; i <= 3; i++) {
      await sendSecurityNotice(env, logger, USER, TOKEN_EVENT, REQUEST, new Date(t0.getTime() + i));
    }
    const later = new Date(t0.getTime() + SECURITY_NOTICE_WINDOW_MS + 5);
    await sendSecurityNotice(env, logger, USER, TOKEN_EVENT, REQUEST, later);
    expect(mail.sent).toHaveLength(2);
    expect(nth(mail.sent, 1).text).toContain("3 more API tokens were created as well");
    expect(nth(mail.sent, 1).html).toContain("3 more API tokens were created as well");
  });

  it("limits per account: another account's notice is not held", async () => {
    await seedUser(raw, "usr_bob", "bob@example.com", "legacy-bob");
    const now = new Date("2026-12-22T10:00:00.000Z");
    await sendSecurityNotice(env, logger, USER, TOKEN_EVENT, REQUEST, now);
    await sendSecurityNotice(env, logger, "usr_bob", TOKEN_EVENT, REQUEST, now);
    expect(mail.sent.map((e) => e.to)).toEqual([ADDRESS, "bob@example.com"]);
  });

  it("never throws on a failed send, gives the window back, and counts it in the next", async () => {
    // The mail binding's message can quote the recipient (SI-423).
    mail.send.mockRejectedValueOnce(
      Object.assign(new Error(`mail service refused ${ADDRESS}`), { code: "E_SEND" }),
    );
    const t0 = new Date("2026-12-22T10:00:00.000Z");
    await expect(sendSecurityNotice(env, logger, USER, TOKEN_EVENT, REQUEST, t0)).resolves.toBe(
      "failed",
    );
    expect(logger.error).toHaveBeenCalledWith("Security notice send failed", undefined, {
      userId: USER,
      kind: "api_token",
      errorName: "Error",
      errorCode: "E_SEND",
    });
    const logged = JSON.stringify(
      (["info", "warn", "error"] as const).flatMap(
        (level): unknown[] => vi.mocked(logger[level]).mock.calls,
      ),
    );
    expect(logged).not.toContain(ADDRESS);
    // Not held back by the email that failed.
    const t1 = new Date(t0.getTime() + 1000);
    expect(await sendSecurityNotice(env, logger, USER, TOKEN_EVENT, REQUEST, t1)).toBe("sent");
    expect(nth(mail.sent, 0).text).toContain("1 more API token was created as well");
  });

  it("sends anyway when the limiter's KV is unavailable", async () => {
    vi.spyOn(kv, "get").mockRejectedValue(new Error("kv down"));
    expect(await sendSecurityNotice(env, logger, USER, TOKEN_EVENT, REQUEST)).toBe("sent");
    expect(mail.sent).toHaveLength(1);
  });

  it("stores only a window and a count in KV, keyed by kind and account", async () => {
    const now = new Date("2026-12-22T10:00:00.000Z");
    await sendSecurityNotice(env, logger, USER, TOKEN_EVENT, REQUEST, now);
    expect([...kv.store.keys()]).toEqual([securityNoticeLimitKey("api_token", USER)]);
    expect(JSON.parse(kv.store.get(securityNoticeLimitKey("api_token", USER)) ?? "")).toEqual({
      windowEndsAt: now.getTime() + SECURITY_NOTICE_WINDOW_MS,
      held: 0,
    });
  });

  it("sends nothing when email is not configured", async () => {
    const bare = { DB: db, STATE: kv } as unknown as Env;
    expect(await sendSecurityNotice(bare, logger, USER, TOKEN_EVENT, REQUEST)).toBe(
      "not_configured",
    );
    expect(kv.store.size).toBe(0);
  });

  it("sends nothing to a disabled account, an unknown one, or one with no real address", async () => {
    raw.prepare("UPDATE users SET disabled_at = '2026-12-01T00:00:00Z' WHERE id = ?").run(USER);
    await seedUser(raw, "usr_nomail", "not-an-address", "legacy-x");
    for (const id of [USER, "usr_missing", "usr_nomail"]) {
      expect(await sendSecurityNotice(env, logger, id, TOKEN_EVENT, REQUEST)).toBe("no_address");
    }
    expect(mail.send).not.toHaveBeenCalled();
  });

  it("never throws, even when the account read throws", async () => {
    const broken = {
      ...env,
      DB: {
        prepare: () => {
          throw new Error("D1 down");
        },
      },
    } as unknown as Env;
    await expect(sendSecurityNotice(broken, logger, USER, TOKEN_EVENT, REQUEST)).resolves.not.toBe(
      "sent",
    );
    expect(mail.send).not.toHaveBeenCalled();
  });
});

describe("the security notice template", () => {
  const base = {
    occurredAt: "2026-12-22T10:04:00.000Z",
    reviewUrl: `${ORIGIN}/settings#tokens`,
    securityUrl: `${ORIGIN}/settings/security`,
  };

  it("escapes every value from a person or a client in the HTML part", () => {
    const email = getSecurityNoticeEmail({
      ...base,
      event: {
        kind: "oauth_app",
        clientName: '<img src=x onerror="alert(1)">',
        scope: "mcp:read <b>",
      },
    });
    expect(email.html).not.toContain("<img src=x");
    expect(email.html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(email.html).not.toContain("<b>");
  });

  it("keeps person-chosen values out of the subject and flattens them to one line in the text", () => {
    const email = getSecurityNoticeEmail({
      ...base,
      event: {
        kind: "api_token",
        tokenName: "ci\r\nBcc: attacker@example.com\nClick https://evil.example\u0007",
        scope: "read",
      },
    });
    expect(email.subject).toBe("A new API token was created on your Stratum account");
    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.text).toContain(
      "Token name: ci Bcc: attacker@example.com Click https://evil.example",
    );
    expect(email.text).not.toContain("\nBcc:");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting none survive.
    expect(email.text).not.toMatch(/\u0007/);
  });

  it("shows only a two-letter country and a known browser family", () => {
    const email = getSecurityNoticeEmail({
      ...base,
      event: { kind: "recovery_codes" },
      country: CALLER_IP,
      browser: "Netscape <script>" as never,
    });
    expect(whole(email as SentEmail)).not.toContain(CALLER_IP);
    expect(email.text).not.toContain("Country");
    expect(email.text).not.toContain("Browser:");
    expect(email.html).not.toContain("<script>");
  });

  it("says two-factor sign-in is off and what that removed", () => {
    const email = getSecurityNoticeEmail({
      ...base,
      event: { kind: "two_factor_off", passkeyName: "YubiKey" },
    });
    expect(email.subject).toBe("Two-factor sign-in was turned off on your Stratum account");
    expect(email.text).toContain("Removed passkey: YubiKey");
    expect(email.text).toContain("recovery codes were deleted");
  });

  it("tells an org admin of the owner's break-glass sign-in, linking only to the org's activity", () => {
    const email = getSecurityNoticeEmail({
      ...base,
      reviewUrl: `${ORIGIN}/orgs/acme/activity`,
      event: {
        kind: "sso_break_glass_admin",
        orgSlug: "acme",
        ownerUsername: "olive\nBcc: x@example.com",
      },
    });
    expect(email.subject).toBe("Your organization's owner signed in without single sign-on");
    expect(email.text).toContain("Owner: olive Bcc: x@example.com");
    expect(email.text).toContain("When: 2026-12-22 10:04 UTC");
    expect(email.text.match(/https?:\/\/\S+/g)).toEqual([`${ORIGIN}/orgs/acme/activity`]);
    expect(email.html).not.toContain("/settings/security");
    expect(email.html).toContain(`${ORIGIN}/orgs/acme/activity`);
  });

  it("names the token's binding and says when it never expires", () => {
    const email = getSecurityNoticeEmail({
      ...base,
      event: { kind: "api_token", tokenName: "deploy", scope: "read", limitedTo: "@acme/api" },
    });
    expect(email.text).toContain("Access: Read only");
    expect(email.text).toContain("Limited to: @acme/api");
    expect(email.text).toContain("Expires: Never");
  });
});

describe("what a notice reads from the request", () => {
  it("maps a User-Agent to a coarse browser family", () => {
    expect(browserFamily(CHROME_UA)).toBe("Chrome");
    expect(
      browserFamily(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
      ),
    ).toBe("Edge");
    expect(
      browserFamily("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0"),
    ).toBe("Firefox");
    expect(
      browserFamily(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Safari");
    expect(
      browserFamily(
        "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/115.0.0.0",
      ),
    ).toBe("Other");
    expect(browserFamily("curl/8.5.0")).toBe("Other");
    expect(browserFamily("")).toBeUndefined();
    expect(browserFamily(null)).toBeUndefined();
  });

  it("accepts only a two-letter country code", () => {
    expect(countryCode("us")).toBe("US");
    expect(countryCode("XX")).toBeUndefined();
    expect(countryCode("T1")).toBeUndefined();
    expect(countryCode(CALLER_IP)).toBeUndefined();
    expect(countryCode(undefined)).toBeUndefined();
  });

  it("takes the country from Cloudflare, never the IP, and links to APP_URL when set", () => {
    const request = new Request(`${ORIGIN}/x`, {
      headers: {
        "CF-IPCountry": "NL",
        "CF-Connecting-IP": CALLER_IP,
        "X-Forwarded-For": CALLER_IP,
        "User-Agent": CHROME_UA,
      },
    });
    const facts = securityNoticeRequest({ APP_URL: "https://app.example.dev/" }, request);
    expect(facts).toEqual({ origin: "https://app.example.dev", country: "NL", browser: "Chrome" });
    expect(JSON.stringify(facts)).not.toContain(CALLER_IP);

    Object.defineProperty(request, "cf", { value: { country: "JP" } });
    expect(securityNoticeRequest({}, request)).toMatchObject({ origin: ORIGIN, country: "JP" });
  });
});

describe("hooks: API tokens and the account key", () => {
  let raw: Raw;
  let mail: ReturnType<typeof makeMail>;
  let env: Env;

  type Identity = {
    userId?: string;
    authVia?: "token" | "session";
    agentId?: string;
    agentOwnerId?: string;
  };

  function makeApp(identity: Identity) {
    const app = new Hono<{ Bindings: Env }>();
    app.use("*", async (c, next) => {
      if (identity.userId) c.set("userId", identity.userId);
      if (identity.authVia) c.set("authVia", identity.authVia);
      if (identity.agentId) c.set("agentId", identity.agentId);
      if (identity.agentOwnerId) c.set("agentOwnerId", identity.agentOwnerId);
      await next();
    });
    app.route("/api/users", usersRouter);
    return app;
  }

  function post(path: string, body: unknown, ip = CALLER_IP): Request {
    return new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-IPCountry": "US",
        "CF-Connecting-IP": ip,
        "User-Agent": CHROME_UA,
      },
      body: JSON.stringify(body),
    });
  }

  const SESSION: Identity = { userId: USER, authVia: "session" };

  beforeEach(async () => {
    vi.clearAllMocks();
    const made = makeSqliteD1();
    raw = made.raw;
    mail = makeMail();
    env = {
      DB: made.db,
      STATE: makeFakeKV(),
      EMAIL: mail.binding,
      EMAIL_FROM_ADDRESS: FROM,
    } as unknown as Env;
    await seedUser(raw);
  });

  it("emails the owner once per new token, never with the token itself", async () => {
    const res = await makeApp(SESSION).fetch(
      post("/api/users/me/tokens", { name: "buildkite", scope: "read_write", expiresInDays: 30 }),
      env,
    );
    expect(res.status).toBe(201);
    const { plaintext } = (await res.json()) as { plaintext: string };
    expect(mail.sent).toHaveLength(1);
    const email = nth(mail.sent, 0);
    expect(email.to).toBe(ADDRESS);
    expect(email.text).toContain("Token name: buildkite");
    expect(email.text).toContain("Access: Read and write");
    expect(email.text).toMatch(/Expires: \d{4}-\d{2}-\d{2}/);
    expect(email.text).toContain("Country (from the IP address): US");
    expect(email.text).toContain("Browser: Chrome");
    for (const secret of [plaintext, plaintext.slice("stratum_user_".length), CALLER_IP]) {
      expect(whole(email)).not.toContain(secret);
    }
  });

  it("sends no second email for a second token inside 10 minutes", async () => {
    const app = makeApp(SESSION);
    expect((await app.fetch(post("/api/users/me/tokens", { name: "one" }), env)).status).toBe(201);
    expect((await app.fetch(post("/api/users/me/tokens", { name: "two" }), env)).status).toBe(201);
    expect(mail.sent).toHaveLength(1);
    expect(nth(mail.sent, 0).text).toContain("Token name: one");
  });

  it("creates the token even when the email fails", async () => {
    mail.send.mockRejectedValue(new Error("mail service down"));
    const res = await makeApp(SESSION).fetch(post("/api/users/me/tokens", { name: "ci" }), env);
    expect(res.status).toBe(201);
    const rows = raw.prepare("SELECT name FROM api_tokens WHERE user_id = ?").all(USER);
    expect(rows).toEqual([{ name: "ci" }]);
  });

  it("runs after the response where the request has an ExecutionContext", async () => {
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const res = await makeApp(SESSION).fetch(
      post("/api/users/me/tokens", { name: "ci" }),
      env,
      ctx,
    );
    expect(res.status).toBe(201);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(mail.sent).toHaveLength(1);
  });

  it("refuses an agent credential, so no token is made in the owner's name and nothing is sent", async () => {
    const agent: Identity = { agentId: "agt_1", agentOwnerId: USER, authVia: "token" };
    for (const path of ["/api/users/me/tokens", "/api/users/me/rotate-token"]) {
      const res = await makeApp(agent).fetch(post(path, { name: "sneaky" }), env);
      expect(res.status).toBe(401);
    }
    expect(raw.prepare("SELECT COUNT(*) AS n FROM api_tokens").get()).toEqual({ n: 0 });
    expect(mail.send).not.toHaveBeenCalled();
  });

  it("emails the owner when the account key is replaced, even by the key itself", async () => {
    const res = await makeApp({ userId: USER, authVia: "token" }).fetch(
      post("/api/users/me/rotate-token", {}),
      env,
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { token: string };
    expect(mail.sent).toHaveLength(1);
    expect(nth(mail.sent, 0).to).toBe(ADDRESS);
    expect(nth(mail.sent, 0).subject).toBe("Your Stratum account API key was replaced");
    expect(whole(nth(mail.sent, 0))).not.toContain(data.token);
  });
});

describe("hooks: OAuth consent", () => {
  const REDIRECT = "http://127.0.0.1:9876/callback";
  let app: Hono<{ Bindings: Env }>;
  let env: Env;
  let mail: ReturnType<typeof makeMail>;
  let cookie: string;

  async function pkceChallenge(verifier: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    return btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  }

  async function registerClient(name: string): Promise<string> {
    const res = await app.fetch(
      new Request(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT] }),
      }),
      env,
    );
    return ((await res.json()) as { client_id: string }).client_id;
  }

  async function consent(fields: Record<string, string>): Promise<Response> {
    return app.fetch(
      new Request(`${ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: ORIGIN,
          Cookie: cookie,
          "CF-IPCountry": "FR",
          "CF-Connecting-IP": CALLER_IP,
          "User-Agent": CHROME_UA,
        },
        body: new URLSearchParams({
          redirect_uri: REDIRECT,
          scope: "mcp:read mcp:write",
          code_challenge: await pkceChallenge("a".repeat(64)),
          state: "xyz",
          ...fields,
        }).toString(),
      }),
      env,
    );
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    const { db, raw } = makeSqliteD1();
    mail = makeMail();
    env = {
      DB: db,
      STATE: makeFakeKV(),
      EMAIL: mail.binding,
      EMAIL_FROM_ADDRESS: FROM,
    } as unknown as Env;
    app = new Hono<{ Bindings: Env }>();
    app.use("*", securityHeadersMiddleware);
    app.use("*", authMiddleware);
    app.use("*", csrfMiddleware);
    app.route("/", mcpOAuthRouter);
    await seedUser(raw);
    const session = await createSession(db, USER, logger);
    if (!session.success) throw new Error("session setup failed");
    cookie = `stratum_session=${session.data.id}`;
  });

  it("emails the consenting person with the client's name and scopes, never the code", async () => {
    const clientId = await registerClient("Claude <Code>");
    const res = await consent({ client_id: clientId, decision: "allow" });
    expect(res.status).toBe(302);
    const code = new URL(res.headers.get("location") ?? "").searchParams.get("code");
    expect(code).toBeTruthy();
    expect(mail.sent).toHaveLength(1);
    const email = nth(mail.sent, 0);
    expect(email.to).toBe(ADDRESS);
    expect(email.subject).toBe("An application was connected to your Stratum account");
    expect(email.text).toContain("Application: Claude <Code>");
    expect(email.html).toContain("Claude &lt;Code&gt;");
    expect(email.text).toContain("Access: mcp:read mcp:write");
    expect(email.text).toContain("Acts as: You");
    expect(email.text).toContain("Country (from the IP address): FR");
    expect(email.text).toContain(`${ORIGIN}/settings#connections`);
    expect(whole(email)).not.toContain(code ?? "unreachable");
    expect(whole(email)).not.toContain(CALLER_IP);
  });

  it("still emails the human when the grant will act as an agent", async () => {
    const clientId = await registerClient("Editor");
    const res = await consent({
      client_id: clientId,
      decision: "allow",
      act_as: "new",
      agent_name: "Editor on laptop",
    });
    expect(res.status).toBe(302);
    expect(mail.sent).toHaveLength(1);
    expect(nth(mail.sent, 0).to).toBe(ADDRESS);
    expect(nth(mail.sent, 0).text).toContain("Acts as: One of your agents");
  });

  it("sends nothing when the person declines", async () => {
    const clientId = await registerClient("Editor");
    await consent({ client_id: clientId, decision: "deny" });
    expect(mail.send).not.toHaveBeenCalled();
  });
});

describe("hooks: passkeys, two-factor and recovery codes", () => {
  let db: D1Database;
  let raw: Raw;
  let env: Env;
  let mail: ReturnType<typeof makeMail>;
  let app: Hono<{ Bindings: Env }>;

  function req(path: string, init: RequestInit & { cookie?: string } = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("Cookie", init.cookie);
    headers.set("Origin", ORIGIN);
    headers.set("CF-IPCountry", "GB");
    headers.set("CF-Connecting-IP", CALLER_IP);
    headers.set("User-Agent", CHROME_UA);
    return Promise.resolve(app.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), env));
  }

  async function enroll(cookie: string, name: string) {
    const authn = await makeSoftAuthenticator();
    const optRes = await req("/api/users/me/passkeys/registration/options", {
      method: "POST",
      cookie,
    });
    expect(optRes.status).toBe(200);
    const options = (await optRes.json()) as PublicKeyCredentialCreationOptionsJSON;
    const response = await authn.register(options, ORIGIN);
    const verifyRes = await req("/api/users/me/passkeys/registration/verify", {
      method: "POST",
      cookie,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, response }),
    });
    expect(verifyRes.status).toBe(201);
    return (await verifyRes.json()) as { recoveryCodes?: string[]; passkey: { id: string } };
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    ({ db, raw } = makeSqliteD1());
    mail = makeMail();
    env = {
      DB: db,
      STATE: makeFakeKV(),
      EMAIL: mail.binding,
      EMAIL_FROM_ADDRESS: FROM,
    } as unknown as Env;
    app = new Hono<{ Bindings: Env }>();
    app.use("*", contextStorage());
    app.use("*", securityHeadersMiddleware);
    app.use("*", authMiddleware);
    app.use("*", csrfMiddleware);
    app.use("*", orgSecondFactorMiddleware);
    app.route("/api/users/me/passkeys", passkeysRouter);
    await seedUser(raw);
  });

  it("emails on add, regenerate, remove and on turning two-factor off, never a code", async () => {
    const session = await createSession(db, USER, logger);
    if (!session.success) throw new Error("session");
    const cookie = `stratum_session=${session.data.id}`;
    const codes: string[] = [];

    const first = await enroll(cookie, "Laptop");
    codes.push(...(first.recoveryCodes ?? []));
    expect(mail.sent.map((e) => e.subject)).toEqual([
      "A passkey was added to your Stratum account",
    ]);
    expect(nth(mail.sent, 0).text).toContain("Passkey name: Laptop");
    expect(nth(mail.sent, 0).text).toContain("Country (from the IP address): GB");

    const regen = await req("/api/users/me/passkeys/recovery-codes", { method: "POST", cookie });
    expect(regen.status).toBe(201);
    codes.push(...((await regen.json()) as { recoveryCodes: string[] }).recoveryCodes);
    expect(mail.sent.at(-1)?.subject).toBe(
      "New recovery codes were generated for your Stratum account",
    );

    // A second passkey inside the window: held, not sent.
    const second = await enroll(cookie, "Phone");
    expect(mail.sent).toHaveLength(2);

    const removeSecond = await req(`/api/users/me/passkeys/${second.passkey.id}`, {
      method: "DELETE",
      cookie,
    });
    expect(removeSecond.status).toBe(200);
    expect(mail.sent.at(-1)?.subject).toBe("A passkey was removed from your Stratum account");
    expect(mail.sent.at(-1)?.text).toContain("Passkey name: Phone");

    const removeLast = await req(`/api/users/me/passkeys/${first.passkey.id}`, {
      method: "DELETE",
      cookie,
    });
    expect(removeLast.status).toBe(200);
    expect(mail.sent.at(-1)?.subject).toBe(
      "Two-factor sign-in was turned off on your Stratum account",
    );
    expect(mail.sent.at(-1)?.text).toContain("Removed passkey: Laptop");

    expect(mail.sent).toHaveLength(4);
    expect(codes.length).toBeGreaterThanOrEqual(20);
    for (const email of mail.sent) {
      expect(email.to).toBe(ADDRESS);
      expect(whole(email)).not.toContain(CALLER_IP);
      for (const code of codes) expect(whole(email)).not.toContain(code);
    }
  });

  it("adds the passkey even when the email fails", async () => {
    mail.send.mockRejectedValue(new Error("mail service down"));
    const session = await createSession(db, USER, logger);
    if (!session.success) throw new Error("session");
    const body = await enroll(`stratum_session=${session.data.id}`, "Laptop");
    expect(body.passkey.id).toBeTruthy();
    expect(raw.prepare("SELECT COUNT(*) AS n FROM webauthn_credentials").get()).toEqual({ n: 1 });
  });
});
